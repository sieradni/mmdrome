/**
 * Settings saved before the equalizer had two modes. They become configs that
 * sound the way they did on the web. Only an untouched built-in preset stays
 * a preset, now one of the Bands mode.
 */

import type { FilterShape } from './apoLine'
import { graphicLine, newFilterLine, setFilterFrequency, setFilterGain, setFilterShape, setFilterWidth, switchLine, writeGain } from './apoLineEdit'
import { BAND_FREQUENCIES } from './eqBands'
import { BUILTIN_PRESETS, FLAT_PRESET, textConfig, type BandsPreset, type ConfigPreset } from './eqModel'
import { NEW_SESSION, startDraft, withPreset, type EqSession } from './eqSession'
import type { EqPoint } from './eqTypes'

interface LegacyFilter {
  type: 'peaking' | 'lowshelf' | 'highshelf' | 'lowpass' | 'highpass' | 'bandpass' | 'notch'
  frequency: number
  gain: number
  q: number
  enabled: boolean
  /** Absent is 'parametric'. */
  curve?: 'parametric' | 'graphic'
}

export interface LegacyPreset {
  id: string
  name: string
  isBuiltin?: boolean
  mode: 'graphic' | 'parametric'
  preampDb: number
  filters: LegacyFilter[]
  graphicEqCurves?: EqPoint[][]
}

const SHAPES: Record<LegacyFilter['type'], FilterShape> = {
  peaking: 'peak',
  lowshelf: 'lowshelf',
  highshelf: 'highshelf',
  lowpass: 'lowpass',
  highpass: 'highpass',
  bandpass: 'bandpass',
  notch: 'notch',
}

const LEGACY_Q = Math.SQRT1_2
const LEGACY_PREAMPS: Record<string, number> = { flat: 0, bass_boost: -3, treble_boost: -3, mid_boost: -2, v_shape: -3 }

function isPoint(value: unknown): value is EqPoint {
  const point = value as EqPoint | null
  return Number.isFinite(point?.frequency) && Number.isFinite(point?.gainDb)
}

function isFilter(value: unknown): value is LegacyFilter {
  const filter = value as LegacyFilter | null
  return !!filter && Object.hasOwn(SHAPES, filter.type) && [filter.frequency, filter.gain, filter.q].every(Number.isFinite)
}

/** A row as it is in the database, or null when it is not a preset. */
export function readLegacyPreset(value: unknown): LegacyPreset | null {
  const row = value as LegacyPreset | null
  if (!row || typeof row !== 'object' || typeof row.id !== 'string' || !Array.isArray(row.filters)) return null
  const curves: unknown[] = Array.isArray(row.graphicEqCurves) ? row.graphicEqCurves : []
  return {
    ...row,
    name: typeof row.name === 'string' && row.name ? row.name : 'Preset',
    preampDb: Number.isFinite(row.preampDb) ? row.preampDb : 0,
    filters: row.filters.filter(isFilter),
    graphicEqCurves: curves.map((curve) => (Array.isArray(curve) ? curve.filter(isPoint) : [])).filter((curve) => curve.length),
  }
}

/** The built-in preset, when nothing of it was changed. */
function untouchedBuiltin(preset: LegacyPreset): BandsPreset | null {
  const builtin = BUILTIN_PRESETS.find((p) => p.id === preset.id)
  if (!builtin || preset.preampDb !== LEGACY_PREAMPS[builtin.id] || preset.filters.length !== BAND_FREQUENCIES.length) return null
  const same = preset.filters.every(
    (f, i) =>
      f.type === 'peaking' &&
      f.enabled &&
      f.curve !== 'graphic' &&
      f.q === LEGACY_Q &&
      f.frequency === BAND_FREQUENCIES[i] &&
      f.gain === builtin.gains[i]
  )
  return same ? builtin : null
}

function filterLine({ type, frequency, gain, q, enabled }: LegacyFilter): string {
  let line = setFilterShape(newFilterLine(frequency), SHAPES[type])
  line = setFilterWidth(setFilterGain(setFilterFrequency(line, frequency), gain), q)
  return switchLine(line, enabled)
}

/** The lines that sound like the preset did on the web. */
function legacyText(preset: LegacyPreset): string {
  const { filters, graphicEqCurves, preampDb } = preset
  const lines = preampDb ? [`Preamp: ${writeGain(preampDb)} dB`] : []
  const drawn = filters.filter((f) => f.enabled)
  if (preset.mode === 'graphic' && !preset.isBuiltin && graphicEqCurves?.length) {
    lines.push(...graphicEqCurves.map(graphicLine))
  } else if (drawn.some((f) => f.curve === 'graphic')) {
    // One curve band used to turn all of them into points of one curve.
    lines.push(graphicLine(drawn.map((f) => ({ frequency: f.frequency, gainDb: f.gain }))))
  } else {
    lines.push(...filters.map(filterLine))
  }
  return `${lines.join('\n')}\n`
}

export function legacyConfig(preset: LegacyPreset): ConfigPreset {
  return textConfig(preset.id, preset.name, legacyText(preset))
}

export function legacySetting(preset: LegacyPreset): BandsPreset | ConfigPreset {
  return untouchedBuiltin(preset) ?? legacyConfig(preset)
}

/** The rows of the old equalizer, as they are in the database. */
export interface LegacyRows {
  presets: unknown[]
  /** What was playing, edits included. */
  state: unknown
  /** The preset it was based on. */
  activeId: unknown
}

export function migrateLegacy(rows: LegacyRows): { presets: ConfigPreset[]; session: EqSession } {
  const presets = rows.presets.map(readLegacyPreset).filter((p) => p !== null).map(legacyConfig)
  const state = readLegacyPreset(rows.state)
  const baseId = typeof rows.activeId === 'string' ? rows.activeId : state?.id
  const saved = presets.find((p) => p.id === baseId)
  const builtin = BUILTIN_PRESETS.find((p) => p.id === baseId)
  if (!state) return { presets, session: withPreset(NEW_SESSION, saved ?? builtin ?? FLAT_PRESET) }

  if (saved) {
    const config = { base: saved, state: { ...legacyConfig(state), id: saved.id, name: saved.name } }
    return { presets, session: { ...NEW_SESSION, mode: 'config', config } }
  }
  if (!builtin) {
    return { presets, session: withPreset(NEW_SESSION, { ...legacyConfig(state), id: '' }) }
  }
  // Its edits are separate filters, which only a config can hold.
  const bands = { ...NEW_SESSION, bands: startDraft(builtin) }
  const edited = { ...legacyConfig(state), id: '', name: `${builtin.name} (edited)` }
  return { presets, session: untouchedBuiltin({ ...state, id: builtin.id }) ? bands : withPreset(bands, edited) }
}
