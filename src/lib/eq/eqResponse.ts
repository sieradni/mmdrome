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
  const [left, right] = sidesOf(impulse).map(({ size, re, im }) =>
    frequencies.map((f) => {
      const at = (f / impulse.sampleRate) * size
      const k = Math.min(size / 2 - 1, Math.floor(at))
      const t = Math.min(1, at - k)
      return toDb(Math.hypot(re[k] + t * (re[k + 1] - re[k]), im[k] + t * (im[k + 1] - im[k])))
    })
  )
  return { left, right: right ?? left }
}

/** One output side in the frequency domain, up to half of `size`. */
interface Side {
  size: number
  /** For a sound that is the same on both inputs. */
  re: Float64Array
  im: Float64Array
  /** The most that any sound can reach: both inputs at full level, adding up. */
  most: Float64Array
}

const measured = new WeakMap<EqImpulse, Side[]>()

/** One entry when both sides are alike. */
function sidesOf(impulse: EqImpulse): Side[] {
  const known = measured.get(impulse)
  if (known) return known
  const { channels } = impulse
  const inputs = channels.length === 4 ? [[channels[0], channels[2]], [channels[1], channels[3]]] : channels.map((c) => [c])
  const sides = inputs.map(([own, other]) => transformSide(own, other))
  measured.set(impulse, sides)
  return sides
}

function transformSide(own: Float32Array, other?: Float32Array): Side {
  // Finer than the response is long, so that reading between two bins is exact enough.
  const size = powerOfTwo(own.length) * 4
  // Two real signals fit in one complex transform.
  const x = new Float64Array(size)
  const y = new Float64Array(size)
  x.set(own)
  if (other) y.set(other)
  fft(x, y)
  const half = size / 2 + 1
  const [re, im, most] = [new Float64Array(half), new Float64Array(half), new Float64Array(half)]
  for (let k = 0; k < half; k++) {
    const m = (size - k) & (size - 1)
    const ownRe = (x[k] + x[m]) / 2
    const ownIm = (y[k] - y[m]) / 2
    const otherRe = (y[k] + y[m]) / 2
    const otherIm = (x[m] - x[k]) / 2
    re[k] = ownRe + otherRe
    im[k] = ownIm + otherIm
    most[k] = Math.sqrt(ownRe ** 2 + ownIm ** 2) + Math.sqrt(otherRe ** 2 + otherIm ** 2)
  }
  return { size, re, im, most }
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
  let peak = 0
  for (const { size, most } of sidesOf(impulse)) {
    const binAt = (frequency: number) => (frequency / impulse.sampleRate) * size
    const last = Math.min(size / 2, binAt(MAX_FREQUENCY))
    for (let k = Math.ceil(binAt(MIN_FREQUENCY)); k <= last; k++) peak = Math.max(peak, most[k])
  }
  return toDb(peak)
}
