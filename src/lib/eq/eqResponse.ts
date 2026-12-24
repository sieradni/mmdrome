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
  const steps = stepsOf(ops, channel)
  return frequencies.map((f) => levelDb(steps, sampleRate, f))
}

type Step = Exclude<EqOp, { kind: 'copy' | 'impulse' }> | { kind: 'file'; side: Side }

/** What happens to one channel, with every file as its spectrum. */
function stepsOf(ops: EqOp[], channel: number): Step[] {
  const steps: Step[] = []
  for (const op of ops) {
    if (op.kind === 'copy' || !op.channels.includes(channel)) continue
    if (op.kind === 'impulse') steps.push({ kind: 'file', side: fileSide(op.responses[op.channels.indexOf(channel)]) })
    else steps.push(op)
  }
  return steps
}

/** The sum of the steps in dB. */
function levelDb(steps: Step[], sampleRate: number, frequency: number): number {
  const w = (2 * Math.PI * frequency) / sampleRate
  let db = 0
  for (const step of steps) {
    if (step.kind === 'gain') db += step.db
    else if (step.kind === 'graphic') db += graphicGainDb(step.points, frequency)
    else if (step.kind === 'iir') db += toDb(iirLevel(step, w))
    else if (step.kind === 'file') db += sideLevelDb(step.side, sampleRate, frequency)
  }
  return Math.max(SILENCE_DB, db)
}

const toDb = (level: number) => (level > 0 ? Math.max(SILENCE_DB, 20 * Math.log10(level)) : SILENCE_DB)

/** The curve of a finished impulse response: what an engine really plays. */
export function measureImpulse(impulse: EqImpulse, frequencies: Float64Array): EqResponse {
  const [left, right] = sidesOf(impulse).map((side) => frequencies.map((f) => sideLevelDb(side, impulse.sampleRate, f)))
  return { left, right: right ?? left }
}

function sideLevelDb({ size, re, im }: Side, sampleRate: number, frequency: number): number {
  const at = (frequency / sampleRate) * size
  const k = Math.min(size / 2 - 1, Math.floor(at))
  const t = Math.min(1, at - k)
  return toDb(Math.hypot(re[k] + t * (re[k + 1] - re[k]), im[k] + t * (im[k + 1] - im[k])))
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

const files = new WeakMap<Float64Array, Side>()

/** Remembered: a file takes long to transform, and stays the same while the lines around it change. */
function fileSide(response: Float64Array): Side {
  const known = files.get(response) ?? transformSide(response)
  files.set(response, known)
  return known
}

/** Longer than any response without a file, which takes its time to transform. */
const LONG = 66_000

type Samples = Float32Array | Float64Array

function loudest(response: Samples): number {
  let best = 0
  for (let i = 1; i < response.length; i++) if (Math.abs(response[i]) > Math.abs(response[best])) best = i
  return best
}

function transformSide(own: Samples, other?: Samples): Side {
  // Finer than the response is long, so that reading between two bins is exact enough.
  const size = powerOfTwo(own.length) * (own.length > LONG ? 2 : 4)
  // When it sounds does not change its level. With the loudest moment first, the bins differ least.
  const start = Math.max(loudest(own), other ? loudest(other) : 0)
  // Two real signals fit in one complex transform.
  const x = new Float64Array(size)
  const y = new Float64Array(size)
  for (let i = 0; i < own.length; i++) x[(i - start) & (size - 1)] = own[i]
  if (other) for (let i = 0; i < other.length; i++) y[(i - start) & (size - 1)] = other[i]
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
  if (mixesChannels(ops)) return measuredPeakDb(compileEq(ops, sampleRate))
  const sides = treatsSidesAlike(ops) ? [0] : [0, 1]
  return Math.max(
    ...sides.map((channel) => {
      const steps = stepsOf(ops, channel)
      return highest((f) => levelDb(steps, sampleRate, f), likelyPeaks(steps, sampleRate))
    })
  )
}

/** How far the level has to come down so that no sound can clip. */
export function headroomDb(ops: EqOp[], sampleRate: number): number {
  return Math.max(0, peakDb(ops, sampleRate))
}

/** A grid, and every place a narrow filter or a file could rise between two of its lines. */
function likelyPeaks(steps: Step[], sampleRate: number): number[] {
  const grid = [...logFrequencies(240)]
  const places = [...grid]
  for (const step of steps) {
    if (step.kind === 'graphic') places.push(...step.points.map((p) => p.frequency))
    if (step.kind === 'file') places.push(...filePeaks(step.side, sampleRate, grid))
    const angle = step.kind === 'iir' ? poleAngle(step) : null
    if (angle !== null) places.push((angle / (2 * Math.PI)) * sampleRate)
  }
  return places.filter((f) => f >= MIN_FREQUENCY && f <= MAX_FREQUENCY).sort((a, b) => a - b)
}

const peaks = new WeakMap<Side, number[]>()

/** Where a file is loudest between each two lines of the grid. A response belongs to one sample rate. */
function filePeaks(side: Side, sampleRate: number, grid: number[]): number[] {
  const known = peaks.get(side)
  if (known) return known
  const { size, most } = side
  const found = grid.slice(1).flatMap((to, i) => {
    let best = Math.ceil((grid[i] / sampleRate) * size)
    const last = Math.min(size / 2, Math.floor((to / sampleRate) * size))
    for (let k = best + 1; k <= last; k++) if (most[k] > most[best]) best = k
    return best <= last ? [(best / size) * sampleRate] : []
  })
  peaks.set(side, found)
  return found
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

function measuredPeakDb(impulse: EqImpulse): number {
  let peak = 0
  for (const { size, most } of sidesOf(impulse)) {
    const binAt = (frequency: number) => (frequency / impulse.sampleRate) * size
    const last = Math.min(size / 2, binAt(MAX_FREQUENCY))
    for (let k = Math.ceil(binAt(MIN_FREQUENCY)); k <= last; k++) peak = Math.max(peak, most[k])
  }
  return toDb(peak)
}
