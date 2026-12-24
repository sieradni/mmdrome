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
  /** Every source is read before any target is written. No source is silence. */
  | { kind: 'copy'; outputs: { to: number; from: { channel: number; gain: number }[] }[] }

export const STEREO = [0, 1]

/** The ten bands are one curve through their knobs. */
export function bandsOps(gains: number[]): EqOp[] {
  if (gains.every((g) => g === 0)) return []
  const points = BAND_FREQUENCIES.map((frequency, i) => ({ frequency, gainDb: gains[i] ?? 0 }))
  return [{ kind: 'graphic', channels: STEREO, points }]
}

/** Only `Copy` makes one side depend on the other. */
export function mixesChannels(ops: EqOp[]): boolean {
  return ops.some((op) => op.kind === 'copy')
}

/** True when left and right go through the same steps and never mix. */
export function treatsSidesAlike(ops: EqOp[]): boolean {
  return ops.every((op) => op.kind !== 'copy' && op.channels.includes(0) === op.channels.includes(1))
}
