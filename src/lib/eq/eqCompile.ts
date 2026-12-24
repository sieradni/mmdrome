/**
 * Steps to impulse response. Every step is linear, so sending one single
 * sample through all of them gives a response that does the whole job. The
 * engines on web and iOS only play it back.
 */

import { decayPerSample, iirLevel, poleAngle, type IirCoefficients } from './eqBiquad'
import { convolve } from './eqFft'
import { graphicImpulse } from './eqGraphic'
import { mixesChannels, treatsSidesAlike, type EqOp } from './eqOps'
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
  return length + longestDelay(ops)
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

function longestDelay(ops: EqOp[]): number {
  return ops.reduce((sum, op) => sum + (op.kind === 'delay' ? op.samples : 0), 0)
}

/** One channel while the steps run. Curves wait, so that they share one filter. */
interface Lane {
  /** Null is silence. */
  signal: Float64Array | null
  curves: EqPoint[][]
}

/**
 * Run the steps on one sample of 1 at each of `inputs`, and return what comes
 * out on the left and on the right.
 */
function run(ops: EqOp[], inputs: number[], sampleRate: number, length: number): (Float64Array | null)[] {
  const lanes: Lane[] = []
  const lane = (channel: number) => (lanes[channel] ??= { signal: null, curves: [] })
  for (const channel of inputs) {
    const signal = new Float64Array(length)
    signal[0] = 1
    lanes[channel] = { signal, curves: [] }
  }
  const settle = (channel: number) => {
    const { signal, curves } = lane(channel)
    if (!signal || !curves.length) return signal
    lanes[channel] = { signal: convolve(signal, sharedCurve(curves, sampleRate), length), curves: [] }
    return lanes[channel].signal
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
      for (const { to, signal } of written) lanes[to] = { signal, curves: [] }
      continue
    }
    for (const channel of op.channels) {
      const { signal, curves } = lane(channel)
      if (!signal) continue
      if (op.kind === 'graphic') curves.push(op.points)
      else if (op.kind === 'gain') scale(signal, 10 ** (op.db / 20))
      else if (op.kind === 'iir') filterInPlace(signal, op.b, op.a)
      else signal.copyWithin(op.samples, 0).fill(0, 0, op.samples)
    }
  }
  return [settle(0), settle(1)]
}

function scale(signal: Float64Array, factor: number): void {
  for (let i = 0; i < signal.length; i++) signal[i] *= factor
}

function filterInPlace(signal: Float64Array, b: number[], a: number[]): void {
  if (a.length === 3) {
    const [b0, b1, b2] = b
    const [, a1, a2] = a
    let s1 = 0
    let s2 = 0
    for (let i = 0; i < signal.length; i++) {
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
  for (let i = 0; i < signal.length; i++) {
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
    signal ? Float32Array.from(signal) : new Float32Array(length)
  if (mixesChannels(ops)) {
    return [0, 1].flatMap((input) => run(ops, [input], sampleRate, length)).map(finish)
  }
  const alike = treatsSidesAlike(ops)
  const [left, right] = run(ops, alike ? [0] : [0, 1], sampleRate, length)
  return (alike ? [left] : [left, right]).map(finish)
}
