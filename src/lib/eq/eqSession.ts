/**
 * What the equalizer is set to: one draft for each mode, and the mode that is
 * open. A draft is a preset and what became of it, and only saving changes the
 * preset. All values here are replaced and never changed in place, because the
 * compiled sound is remembered for each of them.
 */

import {
  FLAT_PRESET,
  NO_CONFIG,
  readPreset,
  sameSetting,
  withKnownSounds,
  type BandsPreset,
  type ConfigPreset,
  type EqMode,
  type EqPreset,
} from './eqModel'

export interface EqDraft<P extends EqPreset = EqPreset> {
  /** The preset as it was picked, or the config as it was loaded. */
  base: P
  /** The setting now. Its id and name are those of the base. */
  state: P
}

export interface EqSession {
  /** The open mode. This is the one that is heard. */
  mode: EqMode
  bands: EqDraft<BandsPreset>
  config: EqDraft<ConfigPreset>
}

export const startDraft = <P extends EqPreset>(preset: P): EqDraft<P> => ({ base: preset, state: preset })

export const NEW_SESSION: EqSession = {
  mode: 'bands',
  bands: startDraft(FLAT_PRESET),
  config: startDraft(NO_CONFIG),
}

export const openDraft = (session: EqSession): EqDraft => session[session.mode]

/** Pick a preset or load a config. This opens its mode and drops the draft that was there. */
export function withPreset(session: EqSession, preset: EqPreset): EqSession {
  return preset.mode === 'bands'
    ? { ...session, mode: 'bands', bands: startDraft(preset) }
    : { ...session, mode: 'config', config: startDraft(preset) }
}

export function withState(session: EqSession, state: EqPreset): EqSession {
  return state.mode === 'bands'
    ? { ...session, bands: { ...session.bands, state } }
    : { ...session, config: { ...session.config, state } }
}

export const isEdited = ({ base, state }: EqDraft): boolean => !sameSetting(base, state)

/** Whether picking something else would lose work. */
export function hasUnsavedWork(draft: EqDraft): boolean {
  const { base, state } = draft
  if (base.id) return isEdited(draft)
  return state.mode === 'config' && state.files.some((f) => f.text.trim())
}

/**
 * An edit is one of many while something is dragged or typed, so writing it can
 * wait for the last one. Anything else is written at once: another preset or
 * mode, and going back to how the preset was.
 */
export function canWait(before: EqSession, after: EqSession): boolean {
  return (
    before.mode === after.mode &&
    before.bands.base === after.bands.base &&
    before.config.base === after.config.base &&
    isEdited(openDraft(after))
  )
}

/** The session as it was saved. `presets` are all there are, the built-in ones included. */
export function readSession(value: unknown, presets: EqPreset[]): EqSession {
  const row = value as Partial<EqSession> | null
  return {
    mode: row?.mode === 'config' ? 'config' : 'bands',
    bands: readDraft(row?.bands, NEW_SESSION.bands, presets),
    config: readDraft(row?.config, NEW_SESSION.config, presets),
  }
}

function readDraft<P extends EqPreset>(value: Partial<EqDraft> | undefined, fallback: EqDraft<P>, presets: EqPreset[]): EqDraft<P> {
  const isOfMode = (preset: EqPreset | null | undefined): preset is P => preset?.mode === fallback.base.mode
  const base = readPreset(value?.base)
  const state = readPreset(value?.state)
  if (!isOfMode(base) || !isOfMode(state)) return fallback
  const preset = presets.find((p) => p.id === base.id)
  if (isOfMode(preset)) {
    // An update of the app may have changed a built-in preset. A draft without edits follows it.
    if (sameSetting(base, state)) return startDraft(preset)
    return { base: preset, state: withKnownSounds({ ...state, id: preset.id, name: preset.name }, preset) }
  }
  if (base.mode === 'bands') return { base: fallback.base, state: { ...state, id: fallback.base.id, name: fallback.base.name } }
  return { base: { ...base, id: '' }, state: { ...state, id: '' } }
}
