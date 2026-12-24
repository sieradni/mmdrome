/**
 * The curve an equalizer draws and how loud it can get. This is the level
 * before headroom: headroom moves the whole curve and has its own number.
 */

import { iirLevel, poleAngle } from './eqBiquad'
import { compileEq, type EqImpulse } from './eqCompile'
import { fft, powerOfTwo } from './eqFft'
import { graphicGainDb } from './eqGraphic'
import { mixesChannels, treatsSidesAlike, type EqOp } from './eqOps'

export const MIN_FREQUENCY = 20
export const MAX_FREQUENCY = 20000

/** Silence, as a number a graph can draw. */
const SILENCE_DB = -200

export interface EqResponse {
  /** dB for each frequency asked for. */
  left: Float64Array
  /** The same array as `left` when both sides are treated alike. */
  right: Float64Array
}

/** Evenly spaced on a log axis, both ends included. */
export function logFrequencies(count: number, from = MIN_FREQUENCY, to = MAX_FREQUENCY): Float64Array {
  return Float64Array.from({ length: count }, (_, i) => from * (to / from) ** (i / (count - 1)))
}

/** What each side makes of a sound that is the same on both. */
export function responseDb(ops: EqOp[], sampleRate: number, frequencies: Float64Array): EqResponse {
  if (mixesChannels(ops)) return measureImpulse(compileEq(ops, sampleRate), frequencies)
  const left = sideDb(ops, 0, sampleRate, frequencies)
  return { left, right: treatsSidesAlike(ops) ? left : sideDb(ops, 1, sampleRate, frequencies) }
}

function sideDb(ops: EqOp[], channel: number, sampleRate: number, frequencies: Float64Array): Float64Array {
  const own = ops.filter((op) => op.kind !== 'copy' && op.channels.includes(channel))
  return frequencies.map((f) => levelDb(own, sampleRate, f))
}

/** The sum of the steps in dB. Only right while no channels are mixed. */
function levelDb(ops: EqOp[], sampleRate: number, frequency: number): number {
  const w = (2 * Math.PI * frequency) / sampleRate
  let db = 0
  for (const op of ops) {
    if (op.kind === 'gain') db += op.db
    else if (op.kind === 'graphic') db += graphicGainDb(op.points, frequency)
    else if (op.kind === 'iir') db += toDb(iirLevel(op, w))
  }
  return Math.max(SILENCE_DB, db)
}

const toDb = (level: number) => (level > 0 ? Math.max(SILENCE_DB, 20 * Math.log10(level)) : SILENCE_DB)

/** The curve of a finished impulse response: what an engine really plays. */
export function measureImpulse(impulse: EqImpulse, frequencies: Float64Array): EqResponse {
  const [left, right] = spectraPerSide(impulse).map((spectrum) =>
    frequencies.map((f) => {
      const at = (f / impulse.sampleRate) * spectrum.size
      const k = Math.min(spectrum.size / 2 - 1, Math.floor(at))
      const t = Math.min(1, at - k)
      const re = spectrum.re[k] + t * (spectrum.re[k + 1] - spectrum.re[k])
      const im = spectrum.im[k] + t * (spectrum.im[k + 1] - spectrum.im[k])
      return toDb(Math.hypot(re, im))
    })
  )
  return { left, right: right ?? left }
}

interface Spectrum {
  size: number
  re: Float64Array
  im: Float64Array
}

/** Per output side, with both inputs added up. One entry when the sides are alike. */
function spectraPerSide({ channels }: EqImpulse): Spectrum[] {
  const perSide = channels.length === 4 ? [[0, 2], [1, 3]] : channels.map((_, i) => [i])
  return perSide.map((inputs) => {
    // Finer than the response is long, so that reading between two bins is exact enough.
    const size = powerOfTwo(channels[0].length) * 4
    const re = new Float64Array(size)
    for (const i of inputs) channels[i].forEach((v, n) => (re[n] += v))
    const im = new Float64Array(size)
    fft(re, im)
    return { size, re, im }
  })
}

/**
 * The highest level the equalizer can give any sound between 20 Hz and 20 kHz,
 * in dB. When sides are mixed this is for the worst sound: both at full level
 * and adding up.
 */
export function peakDb(ops: EqOp[], sampleRate: number): number {
  if (mixesChannels(ops)) return mixedPeakDb(compileEq(ops, sampleRate))
  const sides = treatsSidesAlike(ops) ? [0] : [0, 1]
  return Math.max(
    ...sides.map((channel) => {
      const own = ops.filter((op) => op.kind !== 'copy' && op.channels.includes(channel))
      return highest((f) => levelDb(own, sampleRate, f), likelyPeaks(own, sampleRate))
    })
  )
}

/** How far the level has to come down so that no sound can clip. */
export function headroomDb(ops: EqOp[], sampleRate: number): number {
  return Math.max(0, peakDb(ops, sampleRate))
}

/** A grid, and every place a narrow filter could rise between two of its lines. */
function likelyPeaks(ops: EqOp[], sampleRate: number): number[] {
  const places = [...logFrequencies(240)]
  for (const op of ops) {
    if (op.kind === 'graphic') places.push(...op.points.map((p) => p.frequency))
    const angle = op.kind === 'iir' ? poleAngle(op) : null
    if (angle !== null) places.push((angle / (2 * Math.PI)) * sampleRate)
  }
  return places.filter((f) => f >= MIN_FREQUENCY && f <= MAX_FREQUENCY).sort((a, b) => a - b)
}

function highest(level: (frequency: number) => number, places: number[]): number {
  const levels = places.map(level)
  const top = Math.max(...levels)
  let best = top
  places.forEach((_, i) => {
    // Two filters side by side can peak between their centres.
    if (levels[i] < top - 1 || levels[i] < (levels[i - 1] ?? -Infinity) || levels[i] < (levels[i + 1] ?? -Infinity)) return
    let from = places[i - 1] ?? places[i]
    let to = places[i + 1] ?? places[i]
    for (let step = 0; step < 24; step++) {
      const third = (to - from) / 3
      if (level(from + third) < level(to - third)) from += third
      else to -= third
    }
    best = Math.max(best, level((from + to) / 2))
  })
  return best
}

function mixedPeakDb(impulse: EqImpulse): number {
  const [ll, lr, rl, rr] = impulse.channels
  const from = MIN_FREQUENCY / impulse.sampleRate
  const to = MAX_FREQUENCY / impulse.sampleRate
  let peak = 0
  for (const [a, b] of [[ll, rl], [lr, rr]]) {
    const { size, re, im } = spectraPerSide({ sampleRate: impulse.sampleRate, channels: [a] })[0]
    const other = spectraPerSide({ sampleRate: impulse.sampleRate, channels: [b] })[0]
    for (let k = Math.ceil(from * size); k <= Math.min(size / 2, to * size); k++) {
      peak = Math.max(peak, Math.hypot(re[k], im[k]) + Math.hypot(other.re[k], other.im[k]))
    }
  }
  return toDb(peak)
}
