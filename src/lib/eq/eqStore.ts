/**
 * The equalizer's state and its rows in the database.
 *
 * `eqSession` is the only place that says what the equalizer is set to. The
 * screen changes it through the functions here, and the engine follows it by
 * itself (eqEngineSync).
 */

import { get, writable } from 'svelte/store'
import { db, deleteSetting, setSetting } from '../db'
import { persisted } from '../persistedStore'
import { migrateLegacy } from './eqLegacy'
import { BUILTIN_PRESETS, FLAT_PRESET, NO_CONFIG, readPreset, type EqMode, type EqPreset } from './eqModel'
import { canWait, NEW_SESSION, openDraft, readSession, startDraft, withPreset, withState, type EqSession } from './eqSession'

const SESSION_KEY = 'eq_session'
const PRESET_PREFIX = 'eq_preset_'
/** The rows of the equalizer before it had two modes. They are read once and left where they are. */
const LEGACY_PRESET_PREFIX = 'eq_user_preset_'
const LEGACY_STATE_KEY = 'current_eq_state'
const LEGACY_ACTIVE_KEY = 'active_eq_preset'

const WRITE_DELAY_MS = 600

export const eqSession = writable<EqSession>(NEW_SESSION)
/** What the user has saved, oldest first. */
export const savedPresets = writable<EqPreset[]>([])

const bypassed = persisted<boolean>('eq_bypassed', false)
const headroom = persisted<boolean>('eq_headroom', true)
/** The switch of the whole equalizer. */
export const eqBypassed = bypassed.store
/** Whether the level is lowered to leave room for the boosts. */
export const eqHeadroom = headroom.store

let waiting: ReturnType<typeof setTimeout> | null = null

async function writeSession(): Promise<void> {
  if (waiting !== null) clearTimeout(waiting)
  waiting = null
  try {
    await setSetting(SESSION_KEY, get(eqSession))
  } catch (err) {
    console.warn('[eq] failed to save the session:', err)
  }
}

/** Write an edit that is still waiting. The page may not live long enough for it. */
export function flushEqSession(): void {
  if (waiting !== null) void writeSession()
}

async function change(next: EqSession): Promise<void> {
  const before = get(eqSession)
  eqSession.set(next)
  if (!canWait(before, next)) return writeSession()
  if (waiting !== null) clearTimeout(waiting)
  waiting = setTimeout(() => void writeSession(), WRITE_DELAY_MS)
}

if (typeof document !== 'undefined') {
  // iOS ends a page without `beforeunload`.
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') flushEqSession()
  })
  window.addEventListener('pagehide', flushEqSession)
  window.addEventListener('beforeunload', flushEqSession)
}

export async function initEqStore(): Promise<void> {
  try {
    await Promise.all([bypassed.restore(), headroom.restore()])
    const known = [SESSION_KEY, LEGACY_STATE_KEY, LEGACY_ACTIVE_KEY]
    const rows = await db.userSettings
      .filter(({ key }) => known.includes(key) || key.startsWith(PRESET_PREFIX) || key.startsWith(LEGACY_PRESET_PREFIX))
      .toArray()
    const row = (wanted: string) => rows.find(({ key }) => key === wanted)?.value
    const rowsWith = (prefix: string) => rows.filter(({ key }) => key.startsWith(prefix)).map(({ value }) => value)

    if (row(SESSION_KEY) !== undefined) {
      const presets = rowsWith(PRESET_PREFIX).map(readPreset).filter((p) => p !== null)
      savedPresets.set(presets)
      eqSession.set(readSession(row(SESSION_KEY), [...BUILTIN_PRESETS, ...presets]))
      return
    }
    const { presets, session } = migrateLegacy({
      presets: rowsWith(LEGACY_PRESET_PREFIX),
      state: row(LEGACY_STATE_KEY),
      activeId: row(LEGACY_ACTIVE_KEY),
    })
    savedPresets.set(presets)
    eqSession.set(session)
    // Together, so that a stop half way leaves everything for the next start.
    await db.userSettings.bulkPut([
      ...presets.map((preset) => ({ key: `${PRESET_PREFIX}${preset.id}`, value: preset })),
      { key: SESSION_KEY, value: session },
    ])
  } catch (err) {
    console.error('Failed to initialize EQ store:', err)
  }
}

/** Open a mode with the setting it was left with. */
export function openEqMode(mode: EqMode): Promise<void> {
  return change({ ...get(eqSession), mode })
}

/** Change the setting. The preset it came from stays as it is. */
export function editEq(state: EqPreset): Promise<void> {
  return change(withState(get(eqSession), state))
}

/** Pick a preset or load a config. What was there before is dropped, so ask first. */
export function applyEq(preset: EqPreset): Promise<void> {
  return change(withPreset(get(eqSession), preset))
}

/** Back to the preset as it was picked, or the config as it was loaded. */
export function resetEq(): Promise<void> {
  return editEq(openDraft(get(eqSession)).base)
}

/** Save a mode's setting into the preset it came from. Rejects when it cannot be written. */
export function saveEq(mode: EqMode): Promise<void> {
  return savePreset(get(eqSession)[mode].state)
}

/** Save a mode's setting as a new preset and carry on from that one. */
export function saveEqAs(mode: EqMode, name: string): Promise<void> {
  return savePreset({ ...get(eqSession)[mode].state, id: `user_${Date.now()}`, name })
}

async function savePreset(preset: EqPreset): Promise<void> {
  // The stores first: a change made while this is written has to count as one.
  savedPresets.update((list) =>
    list.some((p) => p.id === preset.id) ? list.map((p) => (p.id === preset.id ? preset : p)) : [...list, preset]
  )
  await Promise.all([setSetting(`${PRESET_PREFIX}${preset.id}`, preset), applyEq(preset)])
}

/** Delete a saved preset. A mode that was on it starts over. */
export async function deleteEqPreset(id: string): Promise<void> {
  savedPresets.update((list) => list.filter((p) => p.id !== id))
  const session = get(eqSession)
  const bands = session.bands.base.id === id ? startDraft(FLAT_PRESET) : session.bands
  const config = session.config.base.id === id ? startDraft(NO_CONFIG) : session.config
  await Promise.all([deleteSetting(`${PRESET_PREFIX}${id}`), change({ ...session, bands, config })])
}
