/**
 * The files of `Convolution` lines: read from WAV, and brought to the sample
 * rate the app plays at.
 *
 * Equalizer APO leaves a file out when its rate is not the one of the device.
 * Nobody can choose the rate of a phone, so here the file is converted.
 */

export interface ImpulseFile {
  sampleRate: number
  /** One response for each channel of the file. */
  channels: Float64Array[]
  /** The file goes on for longer than it is used. */
  cut: boolean
}

/** Room corrections are shorter than this. */
export const LONGEST_FILE_SECONDS = 2

const NOT_WAV = 'This is not a WAV file.'
const UNREADABLE = 'This WAV file cannot be read. Save it with 16, 24 or 32 bits.'

// ── Reading ─────────────────────────────────────────────────────────────

interface SampleFormat {
  bytes: number
  /** A sample as a number from -1 to 1. */
  read: (view: DataView, at: number) => number
}

/** By the format tag and the bits per sample of a WAV file. */
const FORMATS = new Map<string, SampleFormat>([
  ['1/8', { bytes: 1, read: (view, at) => (view.getUint8(at) - 128) / 2 ** 7 }],
  ['1/16', { bytes: 2, read: (view, at) => view.getInt16(at, true) / 2 ** 15 }],
  ['1/24', { bytes: 3, read: (view, at) => (view.getInt8(at + 2) * 2 ** 16 + view.getUint16(at, true)) / 2 ** 23 }],
  ['1/32', { bytes: 4, read: (view, at) => view.getInt32(at, true) / 2 ** 31 }],
  ['3/32', { bytes: 4, read: (view, at) => view.getFloat32(at, true) }],
  ['3/64', { bytes: 8, read: (view, at) => view.getFloat64(at, true) }],
])
/** The tag of a longer header, which has the real one further in. */
const EXTENSIBLE = 0xfffe

interface WavHeader {
  sampleRate: number
  channelCount: number
  format: SampleFormat
}

function readHeader(view: DataView, start: number, end: number): WavHeader | null {
  if (end - start < 16) return null
  const tag = view.getUint16(start, true)
  const channelCount = view.getUint16(start + 2, true)
  const sampleRate = view.getUint32(start + 4, true)
  const bits = view.getUint16(start + 14, true)
  const format = FORMATS.get(`${tag === EXTENSIBLE && end - start >= 26 ? view.getUint16(start + 24, true) : tag}/${bits}`)
  const usable = channelCount > 0 && sampleRate >= 1000 && sampleRate <= 768_000
  return format && usable ? { sampleRate, channelCount, format } : null
}

function readWav(bytes: Uint8Array): ImpulseFile | string {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const word = (at: number) => String.fromCharCode(...bytes.subarray(at, at + 4))
  if (word(0) !== 'RIFF' || word(8) !== 'WAVE') return NOT_WAV
  let header: WavHeader | null = null
  for (let at = 12; at + 8 <= bytes.length; ) {
    const size = view.getUint32(at + 4, true)
    const start = at + 8
    if (word(at) === 'fmt ') header = readHeader(view, start, Math.min(bytes.length, start + size))
    if (word(at) === 'data') {
      // A program that writes while it records may leave a wrong size.
      return header ? readSamples(view, start, Math.min(bytes.length, start + (size || bytes.length)), header) : UNREADABLE
    }
    at = start + size + (size % 2)
  }
  return UNREADABLE
}

function readSamples(view: DataView, start: number, end: number, header: WavHeader): ImpulseFile | string {
  const { sampleRate, channelCount, format } = header
  const frame = format.bytes * channelCount
  const longest = LONGEST_FILE_SECONDS * sampleRate
  const whole = Array.from({ length: channelCount }, (_, c) =>
    Float64Array.from({ length: Math.floor((end - start) / frame) }, (_, i) =>
      format.read(view, start + i * frame + c * format.bytes)
    )
  )
  if (!whole.every((sound) => sound.every(Number.isFinite))) return UNREADABLE
  if (!whole.some((sound) => sound.some((v) => v !== 0))) return 'This file is silent.'
  const channels = whole.map(trimmed)
  return {
    sampleRate,
    channels: channels.map((sound) => sound.slice(0, longest)),
    cut: channels.some((sound) => sound.length > longest),
  }
}

/** Without its end, from where all the rest is 100 dB quieter than the whole. Many programs add seconds of nothing. */
function trimmed(sound: Float64Array): Float64Array {
  const quiet = 1e-10 * sound.reduce((sum, v) => sum + v * v, 0)
  let length = sound.length
  for (let rest = 0; length > 1; length--) {
    rest += sound[length - 1] ** 2
    if (rest > quiet) break
  }
  return sound.subarray(0, length)
}

const files = new WeakMap<Uint8Array, ImpulseFile | string>()

/** What is in a file, or why it cannot be used. Remembered, because every change of a config asks for it. */
export function readImpulseFile(bytes: Uint8Array | undefined): ImpulseFile | string {
  if (!bytes) return NOT_WAV
  const file = files.get(bytes) ?? readWav(bytes)
  files.set(bytes, file)
  return file
}

// ── Another sample rate ─────────────────────────────────────────────────

/** How far a sample reaches to each side, in samples of the lower rate. Exact up to 20 kHz at 44.1 kHz. */
const REACH = 32
const KAISER = 9
/** Places between two samples for which the kernel is worked out. */
const STEPS = 512

function bessel(x: number): number {
  let sum = 1
  for (let k = 1, term = 1; term > 1e-12 * sum; k++) {
    term *= (x / (2 * k)) ** 2
    sum += term
  }
  return sum
}

let kernelTable: Float64Array | null = null

/** One side of a windowed sinc. */
function kernel(): Float64Array {
  kernelTable ??= Float64Array.from({ length: REACH * STEPS + 2 }, (_, i) => {
    const x = Math.min(REACH, i / STEPS)
    const sinc = x === 0 ? 1 : Math.sin(Math.PI * x) / (Math.PI * x)
    return (sinc * bessel(KAISER * Math.sqrt(1 - (x / REACH) ** 2))) / bessel(KAISER)
  })
  return kernelTable
}

export interface Response {
  sound: Float64Array
  /** Its start is this many samples in: a converted sound rings a little before it as well. */
  lead: number
}

/** Every frequency that both rates have keeps its level. */
function resample(sound: Float64Array, from: number, to: number): Response {
  const step = from / to
  // Going down, the kernel gets wider and takes away what the lower rate cannot hold.
  const width = Math.max(1, step)
  const reach = REACH * width
  const lead = Math.ceil(reach / step)
  const table = kernel()
  const converted = Float64Array.from({ length: lead + Math.ceil((sound.length - 1 + reach) / step) }, (_, n) => {
    const at = (n - lead) * step
    const last = Math.min(sound.length - 1, Math.floor(at + reach))
    let sum = 0
    for (let k = Math.max(0, Math.ceil(at - reach)); k <= last; k++) {
      const place = (Math.abs(k - at) / width) * STEPS
      const i = Math.floor(place)
      sum += sound[k] * (table[i] + (place - i) * (table[i + 1] - table[i]))
    }
    return (sum * step) / width
  })
  return { sound: converted, lead }
}

const converted = new WeakMap<Float64Array, Map<string, Response>>()

/** A response of a file at the rate it is played at. The same one gives the same answer. */
export function responseAt(sound: Float64Array, from: number, to: number): Response {
  const known = converted.get(sound) ?? new Map<string, Response>()
  converted.set(sound, known)
  const key = `${from}|${to}`
  const response = known.get(key) ?? (from === to ? { sound, lead: 0 } : resample(sound, from, to))
  known.set(key, response)
  return response
}
