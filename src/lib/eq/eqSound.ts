/**
 * What a setting sounds like. The screen and the engine both ask here, so the
 * curve that is drawn and the response that is played come from the same steps.
 */

import { runApoConfig, type ApoProgram } from './apoProgram'
import { BAND_FREQUENCIES } from './eqBands'
import { compileEq, type EqImpulse } from './eqCompile'
import type { ConfigPreset, EqPreset } from './eqModel'
import { bandsOps, isNeutral, type EqOp } from './eqOps'
import { headroomDb, measureImpulse } from './eqResponse'
import type { EqFile } from './eqTypes'

const programs = new WeakMap<EqFile[], Map<string, ApoProgram>>()
const bands = new WeakMap<number[], EqOp[]>()

/** Remembered for as long as the files are the same. */
export function configProgram({ files, device }: ConfigPreset, sampleRate: number): ApoProgram {
  const known = programs.get(files) ?? new Map<string, ApoProgram>()
  programs.set(files, known)
  const key = `${sampleRate}|${device ?? ''}`
  const program = known.get(key) ?? runApoConfig(files, { sampleRate, device })
  known.set(key, program)
  return program
}

export function settingOps(setting: EqPreset, sampleRate: number): EqOp[] {
  if (setting.mode === 'config') return configProgram(setting, sampleRate).ops
  const ops = bands.get(setting.gains) ?? bandsOps(setting.gains)
  bands.set(setting.gains, ops)
  return ops
}

/** How far the level is lowered to leave room for the boosts. */
export function settingHeadroomDb(setting: EqPreset, sampleRate: number): number {
  return headroomDb(settingOps(setting, sampleRate), sampleRate)
}

/** The response the engine plays, or null when the setting changes nothing. */
export function settingImpulse(setting: EqPreset, sampleRate: number, headroom: boolean): EqImpulse | null {
  const ops = settingOps(setting, sampleRate)
  if (ops.every(isNeutral)) return null
  return compileEq(ops, sampleRate, headroom ? -headroomDb(ops, sampleRate) : 0)
}

/** What an engine holds, for the debug panel and the browser tests. */
export function describeImpulse(impulse: EqImpulse | null) {
  if (!impulse) return { on: false as const }
  const { left, right } = measureImpulse(impulse, Float64Array.from(BAND_FREQUENCIES))
  const rounded = (levels: Float64Array) => Array.from(levels, (db) => Number(db.toFixed(2)))
  return {
    on: true as const,
    sampleRate: impulse.sampleRate,
    samples: impulse.channels[0].length,
    paths: impulse.channels.length,
    /** dB at the ten band frequencies, headroom included. */
    left: rounded(left),
    right: rounded(right),
  }
}
