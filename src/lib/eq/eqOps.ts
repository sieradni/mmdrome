/**
 * What an equalizer does to a stereo signal, step by step. Both modes end up
 * here: `apoProgram` turns a config into this list, `bandsOps` the ten bands.
 * `eqResponse` draws it and `eqCompile` turns it into the impulse response.
 *
 * Channel 0 is left and 1 is right. Higher numbers are helper channels made by
 * `Copy`; they are heard only once a later `Copy` brings them back.
 */

import { BAND_FREQUENCIES } from './eqBands'
import type { EqPoint } from './eqTypes'

export type EqOp =
  | { kind: 'gain'; channels: number[]; db: number }
  /** a[0] is 1. */
  | { kind: 'iir'; channels: number[]; b: number[]; a: number[] }
  | { kind: 'graphic'; channels: number[]; points: EqPoint[] }
  | { kind: 'delay'; channels: number[]; samples: number }
  /** A file: one response for each of `channels`. Their start is `lead` samples in, so all other channels wait that long. */
  | { kind: 'impulse'; channels: number[]; responses: Float64Array[]; lead: number }
  /** Every source is read before any target is written. No source is silence. */
  | { kind: 'copy'; outputs: { to: number; from: { channel: number; gain: number }[] }[] }

export const STEREO = [0, 1]

/** The ten bands are one curve through their knobs. */
export function bandsOps(gains: number[]): EqOp[] {
  if (gains.every((g) => g === 0)) return []
  const points = BAND_FREQUENCIES.map((frequency, i) => ({ frequency, gainDb: gains[i] ?? 0 }))
  return [{ kind: 'graphic', channels: STEREO, points }]
}

/** True for a step that leaves the sound as it is, like a filter with a gain of 0 dB. */
export function isNeutral(op: EqOp): boolean {
  if (op.kind === 'gain') return op.db === 0
  if (op.kind === 'graphic') return op.points.every((p) => p.gainDb === 0)
  if (op.kind === 'iir') return op.b.every((b, i) => b === op.a[i])
  return op.kind === 'delay' && op.samples === 0
}

/** Only `Copy` makes one side depend on the other. Without it, the curve is the sum of the curves of the steps. */
export function mixesChannels(ops: EqOp[]): boolean {
  return ops.some((op) => op.kind === 'copy')
}

/**
 * How long after the sound itself each channel still gives something because of
 * its delays and files, in samples.
 */
export function waitsOf(ops: EqOp[]): number[] {
  const waits = [0, 0]
  for (const op of ops) {
    if (op.kind === 'delay') for (const channel of op.channels) waits[channel] += op.samples
    if (op.kind === 'impulse') {
      waits.forEach((_, channel) => {
        const i = op.channels.indexOf(channel)
        waits[channel] += i < 0 ? op.lead : op.responses[i].length
      })
    }
    if (op.kind === 'copy') {
      const longest = op.outputs.map(({ from }) => Math.max(0, ...from.map(({ channel }) => waits[channel])))
      op.outputs.forEach(({ to }, i) => (waits[to] = longest[i]))
    }
  }
  return waits
}

/** True when left and right go through the same steps and never mix. */
export function treatsSidesAlike(ops: EqOp[]): boolean {
  return ops.every((op) => {
    if (op.kind === 'copy') return false
    const [left, right] = [op.channels.indexOf(0), op.channels.indexOf(1)]
    if (op.kind === 'impulse') return op.responses[left] === op.responses[right]
    return left < 0 === right < 0
  })
}
