/** The two kinds of equalizer setting, and the presets that come with the app. */

import { graphicLine } from './apoLineEdit'
import { BAND_FREQUENCIES, clampBandGain, FLAT_BANDS } from './eqBands'
import type { EqFile } from './eqTypes'

export type EqMode = 'bands' | 'config'

interface Identity {
  /** Empty for a config that is not saved as a preset. */
  id: string
  name: string
}

export interface BandsPreset extends Identity {
  mode: 'bands'
  /** One gain in dB for each of `BAND_FREQUENCIES`. */
  gains: number[]
}

export interface ConfigPreset extends Identity {
  mode: 'config'
  /** The config, then the files it includes. Empty while nothing is loaded. */
  files: EqFile[]
  /** The chosen device, for a config that tells several apart. */
  device?: string
}

export type EqPreset = BandsPreset | ConfigPreset

const builtin = (id: string, name: string, gains: number[]): BandsPreset => ({ id, name, mode: 'bands', gains })

export const FLAT_PRESET = builtin('flat', 'Flat', FLAT_BANDS)

export const BUILTIN_PRESETS: BandsPreset[] = [
  FLAT_PRESET,
  builtin('bass_boost', 'Bass Boost', [6, 5, 4, 2, 0, 0, 0, 0, 0, 0]),
  builtin('treble_boost', 'Treble Boost', [0, 0, 0, 0, 0, 1, 2.5, 4, 5, 6]),
  builtin('mid_boost', 'Mid Range Boost', [-2, -1, 1, 2.5, 4, 3.5, 2, 0, -1, -2]),
  builtin('v_shape', 'V Shape', [5, 4, 2, -1, -3, -3, -1, 2, 4.5, 6]),
]

export const NO_CONFIG: ConfigPreset = { id: '', name: '', mode: 'config', files: [] }

/** The name of the one file of a config that was typed, pasted or made here. */
export const CONFIG_FILE_NAME = 'config.txt'

export function textConfig(id: string, name: string, text: string): ConfigPreset {
  return { id, name, mode: 'config', files: [{ name: CONFIG_FILE_NAME, text }] }
}

/** The ten bands as a config that sounds the same. */
export function bandsConfig(name: string, gains: number[]): ConfigPreset {
  const points = BAND_FREQUENCIES.map((frequency, i) => ({ frequency, gainDb: gains[i] }))
  return textConfig('', name, `${graphicLine(points)}\n`)
}

/** A preset as it is in the database, or null when it is not one. */
export function readPreset(value: unknown): EqPreset | null {
  const row = value as EqPreset | null
  if (!row || typeof row !== 'object' || typeof row.id !== 'string' || typeof row.name !== 'string') return null
  const { id, name } = row
  if (row.mode === 'bands') {
    const { gains } = row
    const usable = Array.isArray(gains) && gains.length === BAND_FREQUENCIES.length && gains.every(Number.isFinite)
    return usable ? { id, name, mode: 'bands', gains: gains.map(clampBandGain) } : null
  }
  if (row.mode !== 'config' || !Array.isArray(row.files)) return null
  const files = row.files.filter((f) => typeof f?.name === 'string' && typeof f.text === 'string')
  const device = typeof row.device === 'string' ? { device: row.device } : {}
  return { id, name, mode: 'config', files, ...device }
}

/** Whether two settings are the same apart from their id and name. */
export function sameSetting(a: EqPreset, b: EqPreset): boolean {
  if (a.mode === 'bands') return b.mode === 'bands' && a.gains.every((g, i) => g === b.gains[i])
  if (b.mode !== 'config' || a.device !== b.device) return false
  if (a.files === b.files) return true
  return (
    a.files.length === b.files.length &&
    a.files.every((f, i) => f.name === b.files[i].name && f.text === b.files[i].text)
  )
}
