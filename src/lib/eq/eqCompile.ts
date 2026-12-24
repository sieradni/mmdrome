/**
 * Steps to impulse response. Every step is linear, so sending one single
 * sample through all of them gives a response that does the whole job. The
 * engines on web and iOS only play it back.
 */

import { decayPerSample, iirLevel, poleAngle, type IirCoefficients } from './eqBiquad'
import { convolve } from './eqFft'
import { graphicImpulse } from './eqGraphic'
import { mixesChannels, treatsSidesAlike, waitsOf, type EqOp } from './eqOps'
import type { EqPoint } from './eqTypes'

export interface EqImpulse {
  sampleRate: number
  /**
   * One response when both sides are treated alike. Two for left and right.
   * Four when `Copy` mixes them: left to left, left to right, right to left,
   * right to right, which is the order a ConvolverNode reads.
   */
  channels: Float32Array<ArrayBuffer>[]
}

/** 341 ms at 48 kHz. The length Equalizer APO uses for a GraphicEQ line. */
const BASE_LENGTH = 16384
/** Narrow bass filters ring for longer. This is the most a response may grow. */
const MAX_GROWTH = 4
/** Cutting the ringing off may move the level by this much, in dB. */
const CUT_ERROR_DB = 0.1
/** What the engine on iOS has room for (kLongestSeconds in EqConvolverUnit.m). The browser gets the same. */
const LONGEST_SECONDS = 2.5
/** What of it delays and files can take together. The rest is for the filters. */
export const LONGEST_WAIT_SECONDS = 2.1

/** The base length covers the same time at any rate, as a power of two. */
export function baseLength(sampleRate: number): number {
  let length = BASE_LENGTH
  for (let rate = 50_000; rate < sampleRate; rate *= 2) length *= 2
  return length
}

/**
 * How long the response has to be. Cutting a filter off after n samples leaves
 * out r^n of its ringing, which moves the level at its centre by about
 * |g − 1| / g · r^n for a filter with the gain g there.
 */
export function impulseLength(ops: EqOp[], sampleRate: number): number {
  const base = baseLength(sampleRate)
  let length = base
  while (length < base * MAX_GROWTH && cutErrorDb(ops, length) > CUT_ERROR_DB) length *= 2
  const [left, right] = waitsOf(ops)
  return Math.min(length + Math.max(left, right), Math.floor(LONGEST_SECONDS * sampleRate))
}

function cutErrorDb(ops: EqOp[], length: number): number {
  let error = 0
  for (const op of ops) {
    if (op.kind !== 'iir') continue
    const decay = decayPerSample(op)
    if (decay === null) return Number.POSITIVE_INFINITY
    error += 20 * Math.log10(1 + ringing(op) * decay ** length)
  }
  return error
}

/** |g − 1| / g at the frequency the poles sit on, or 1 where that is less. */
function ringing(filter: IirCoefficients): number {
  const angle = poleAngle(filter)
  const gain = angle === null ? 1 : iirLevel(filter, angle)
  return gain > 1e-3 ? Math.max(1, Math.abs(gain - 1) / gain) : 1
}

/**
 * One channel while the steps run. Until its sound is needed the steps only
 * pile up: their order makes no difference, and so they can run in the order
 * that is quickest.
 */
interface Lane {
  /** Null is silence, and a number one single sample of that size. */
  signal: Float64Array | number | null
  gain: number
  delay: number
  filters: IirCoefficients[]
  curves: EqPoint[][]
  files: Float64Array[]
}

const newLane = (signal: Lane['signal']): Lane => ({ signal, gain: 1, delay: 0, filters: [], curves: [], files: [] })

/** The sound of a channel after all its steps. */
function settled({ signal, gain, delay, filters, curves, files }: Lane, sampleRate: number, length: number) {
  if (signal === null) return null
  const responses = curves.length ? [...files, sharedCurve(curves, sampleRate)] : [...files]
  // One sample through a response is that response, so the first of them needs no convolution.
  const start = typeof signal === 'number' ? (responses.shift() ?? Float64Array.of(1)) : signal
  const sound = new Float64Array(length)
  if (delay < length) sound.set(start.subarray(0, length - delay), delay)
  const level = gain * (typeof signal === 'number' ? signal : 1)
  if (level !== 1) for (let i = delay; i < length; i++) sound[i] *= level
  for (const { b, a } of filters) filterInPlace(sound, b, a, delay)
  return responses.reduce((all, response) => convolve(all, response, length), sound)
}

/**
 * Run the steps on one sample of 1 at each of `inputs`, and return what comes
 * out on the left and on the right.
 */
function run(ops: EqOp[], inputs: number[], sampleRate: number, length: number): (Float64Array | null)[] {
  const lanes: Lane[] = []
  const lane = (channel: number) => (lanes[channel] ??= newLane(null))
  for (const channel of inputs) lanes[channel] = newLane(1)
  const settle = (channel: number) => {
    const sound = settled(lane(channel), sampleRate, length)
    lanes[channel] = newLane(sound)
    return sound
  }

  for (const op of ops) {
    if (op.kind === 'copy') {
      const written = op.outputs.map(({ to, from }) => {
        let sum: Float64Array | null = null
        for (const { channel, gain } of from) {
          const source = settle(channel)
          if (!source || gain === 0) continue
          sum ??= new Float64Array(length)
          for (let i = 0; i < length; i++) sum[i] += source[i] * gain
        }
        return { to, signal: sum }
      })
      for (const { to, signal } of written) lanes[to] = newLane(signal)
      continue
    }
    if (op.kind === 'impulse') {
      op.channels.forEach((channel, i) => lane(channel).files.push(op.responses[i]))
      lanes.forEach((other, channel) => {
        if (!op.channels.includes(channel)) other.delay += op.lead
      })
      continue
    }
    for (const channel of op.channels) {
      const steps = lane(channel)
      if (op.kind === 'graphic') steps.curves.push(op.points)
      else if (op.kind === 'gain') steps.gain *= 10 ** (op.db / 20)
      else if (op.kind === 'iir') steps.filters.push(op)
      else steps.delay += op.samples
    }
  }
  return [settle(0), settle(1)]
}

/** Everything before `start` is silent. */
function filterInPlace(signal: Float64Array, b: number[], a: number[], start: number): void {
  if (a.length === 3) {
    const [b0, b1, b2] = b
    const [, a1, a2] = a
    let s1 = 0
    let s2 = 0
    for (let i = start; i < signal.length; i++) {
      const x = signal[i]
      const y = b0 * x + s1
      s1 = b1 * x - a1 * y + s2
      s2 = b2 * x - a2 * y
      signal[i] = y
    }
    return
  }
  const order = a.length - 1
  const state = new Float64Array(order + 1)
  for (let i = start; i < signal.length; i++) {
    const x = signal[i]
    const y = b[0] * x + state[0]
    for (let k = 1; k <= order; k++) state[k - 1] = b[k] * x - a[k] * y + (k < order ? state[k] : 0)
    signal[i] = y
  }
}

/**
 * The last few curve filters. Dragging one filter of a config leaves its
 * GraphicEQ lines alone, and they are the slow part.
 */
const curveCache = new Map<string, Float64Array>()
const CURVE_CACHE_SIZE = 8

function sharedCurve(curves: EqPoint[][], sampleRate: number): Float64Array {
  const key = `${sampleRate}|${curves.map((c) => c.map((p) => `${p.frequency},${p.gainDb}`).join(';')).join('|')}`
  const known = curveCache.get(key)
  const impulse = known ?? graphicImpulse(curves, sampleRate, baseLength(sampleRate))
  curveCache.delete(key)
  curveCache.set(key, impulse)
  if (curveCache.size > CURVE_CACHE_SIZE) curveCache.delete(curveCache.keys().next().value!)
  return impulse
}

/** The graph, the headroom and the engine ask for the same steps in one update. */
const compiled = new WeakMap<EqOp[], EqImpulse>()

/** The response that does all of `ops` and then changes the level by `gainDb`. */
export function compileEq(ops: EqOp[], sampleRate: number, gainDb = 0): EqImpulse {
  let impulse = compiled.get(ops)
  if (impulse?.sampleRate !== sampleRate) {
    impulse = { sampleRate, channels: build(ops, sampleRate) }
    compiled.set(ops, impulse)
  }
  if (gainDb === 0) return impulse
  const factor = 10 ** (gainDb / 20)
  return { sampleRate, channels: impulse.channels.map((c) => c.map((v) => v * factor)) }
}

function build(ops: EqOp[], sampleRate: number): Float32Array<ArrayBuffer>[] {
  const length = impulseLength(ops, sampleRate)
  const finish = (signal: Float64Array | null) =>
    signal ? new Float32Array(signal) : new Float32Array(length)
  if (mixesChannels(ops)) {
    return [0, 1].flatMap((input) => run(ops, [input], sampleRate, length)).map(finish)
  }
  const alike = treatsSidesAlike(ops)
  const [left, right] = run(ops, alike ? [0] : [0, 1], sampleRate, length)
  return (alike ? [left] : [left, right]).map(finish)
}
