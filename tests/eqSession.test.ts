// Pins the equalizer's session: a draft for each mode, what counts as an edit,
// which changes may wait to be written, and how a saved session is read back.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { BUILTIN_PRESETS, FLAT_PRESET, NO_CONFIG, textConfig, type BandsPreset, type EqPreset } from '../src/lib/eq/eqModel'
import {
  canWait,
  hasUnsavedWork,
  isEdited,
  NEW_SESSION,
  openDraft,
  readSession,
  withPreset,
  withState,
  type EqSession,
} from '../src/lib/eq/eqSession'

const [, BASS, TREBLE] = BUILTIN_PRESETS
const SAVED = textConfig('user_1', 'Headphones', 'Preamp: -6 dB\n')
const PASTED = textConfig('', 'Pasted config', 'Preamp: -3 dB\n')

const withGain = (preset: BandsPreset, band: number, db: number): BandsPreset => ({
  ...preset,
  gains: preset.gains.map((g, i) => (i === band ? db : g)),
})
const withText = (preset: typeof SAVED, text: string) => ({ ...preset, files: [{ ...preset.files[0], text }] })
const throughDatabase = (session: EqSession, presets: EqPreset[]) =>
  readSession(structuredClone(session), [...BUILTIN_PRESETS, ...presets])

test('each mode keeps its own setting while the other one is open', () => {
  const bands = withState(withPreset(NEW_SESSION, BASS), withGain(BASS, 0, 9))
  const config = withPreset(bands, SAVED)
  assert.equal(config.mode, 'config')
  assert.equal(openDraft(config).state, SAVED)
  const back = { ...config, mode: 'bands' as const }
  assert.deepEqual(openDraft(back).state, withGain(BASS, 0, 9))
})

test('picking a preset drops the edits of its own mode only', () => {
  const edited = withState(withPreset(withPreset(NEW_SESSION, SAVED), BASS), withGain(BASS, 0, 9))
  const switched = withPreset(edited, TREBLE)
  assert.equal(isEdited(switched.bands), false)
  assert.equal(switched.config, edited.config)
})

test('a setting that is back at its preset is not edited', () => {
  const session = withPreset(NEW_SESSION, BASS)
  assert.equal(isEdited(openDraft(withState(session, withGain(BASS, 3, 0)))), true)
  assert.equal(isEdited(openDraft(withState(session, { ...BASS, gains: [...BASS.gains] }))), false)
})

test('only unsaved work is worth a question', () => {
  const drafts = (session: EqSession) => hasUnsavedWork(openDraft(session))
  assert.equal(drafts(withPreset(NEW_SESSION, SAVED)), false)
  assert.equal(drafts(withState(withPreset(NEW_SESSION, SAVED), withText(SAVED, 'Preamp: 0 dB\n'))), true)
  assert.equal(drafts(withPreset(NEW_SESSION, PASTED)), true, 'a pasted config is nowhere else')
  assert.equal(drafts(withPreset(NEW_SESSION, NO_CONFIG)), false)
  assert.equal(drafts(withPreset(NEW_SESSION, withText(PASTED, ' \n'))), false)
})

test('an edit may wait to be written, anything else is written at once', () => {
  const session = withPreset(NEW_SESSION, BASS)
  const edited = withState(session, withGain(BASS, 0, 9))
  assert.equal(canWait(session, edited), true)
  assert.equal(canWait(edited, withState(edited, BASS)), false, 'back to the preset')
  assert.equal(canWait(edited, withPreset(edited, BASS)), false, 'the same preset again')
  assert.equal(canWait(session, withPreset(session, TREBLE)), false, 'another preset')
  assert.equal(canWait(edited, { ...edited, mode: 'config' }), false, 'another mode')
  // A copy saved under a new name has the same values and is still a new preset.
  assert.equal(canWait(edited, withPreset(edited, { ...withGain(BASS, 0, 9), id: 'user_2' })), false)
})

test('a session comes back from the database as it was', () => {
  const edited = withState(withPreset(withPreset(NEW_SESSION, SAVED), BASS), withGain(BASS, 0, 9))
  assert.deepEqual(throughDatabase(edited, [SAVED]), edited)
  const pasted = withState(withPreset(NEW_SESSION, PASTED), withText(PASTED, 'Preamp: 0 dB\n'))
  assert.deepEqual(throughDatabase(pasted, []), pasted, 'with the text to go back to')
})

test('a draft without edits follows its preset, an edited one keeps its edits', () => {
  const renamed = { ...withText(SAVED, 'Preamp: -9 dB\n'), name: 'Renamed' }
  assert.equal(throughDatabase(withPreset(NEW_SESSION, SAVED), [renamed]).config.state, renamed)
  const edited = withState(withPreset(NEW_SESSION, SAVED), withText(SAVED, 'Preamp: 0 dB\n'))
  const { base, state } = throughDatabase(edited, [renamed]).config
  assert.equal(base, renamed)
  assert.deepEqual([state.name, state.files[0].text], ['Renamed', 'Preamp: 0 dB\n'])
})

test('a preset that is gone leaves its sound behind', () => {
  const config = throughDatabase(withPreset(NEW_SESSION, SAVED), []).config
  assert.deepEqual(config, { base: { ...SAVED, id: '' }, state: { ...SAVED, id: '' } })
  const mine: BandsPreset = { ...BASS, id: 'user_3', name: 'Mine' }
  const { base, state } = throughDatabase(withPreset(NEW_SESSION, mine), []).bands
  assert.equal(base, FLAT_PRESET)
  assert.deepEqual([state.name, state.gains], ['Flat', BASS.gains])
})

test('a sound file is kept once for a preset and its edits, and counts as part of the setting', () => {
  const audio = Uint8Array.of(82, 73, 70, 70)
  const room = { ...SAVED, files: [...SAVED.files, { name: 'room.wav', text: '', audio }] }
  const edited = withState(withPreset(NEW_SESSION, room), { ...room, files: [{ ...room.files[0], text: 'x' }, room.files[1]] })
  // The preset is another row, so its sound file comes back as another object.
  const { base, state } = throughDatabase(edited, [structuredClone(room)]).config
  assert.deepEqual([base, state], [room, edited.config.state])
  assert.equal(state.files[1].audio, base.files[1].audio)

  const other = { ...room, files: [room.files[0], { ...room.files[1], audio: Uint8Array.of(82, 73, 70, 71) }] }
  assert.equal(isEdited({ base: room, state: other }), true)
  assert.equal(isEdited({ base: room, state: structuredClone(room) }), false)
})

test('a damaged row falls back to flat instead of failing', () => {
  for (const row of [null, 3, 'x', {}, { mode: 'config' }, { mode: 'bands', bands: { base: BASS } }]) {
    const { bands, config } = readSession(row, BUILTIN_PRESETS)
    assert.deepEqual([bands, config], [NEW_SESSION.bands, NEW_SESSION.config])
  }
  const swapped = { mode: 'config', bands: { base: SAVED, state: SAVED }, config: { base: BASS, state: BASS } }
  assert.deepEqual(readSession(swapped, BUILTIN_PRESETS), { ...NEW_SESSION, mode: 'config' })
  const wild = { ...BASS, gains: [99, Number.NaN, 0, 0, 0, 0, 0, 0, 0, 0] }
  assert.deepEqual(readSession({ bands: { base: wild, state: wild } }, BUILTIN_PRESETS).bands, NEW_SESSION.bands)
  const loud = { ...FLAT_PRESET, gains: [99, 0, 0, 0, 0, 0, 0, 0, 0, 0] }
  assert.equal(readSession({ bands: { base: FLAT_PRESET, state: loud } }, BUILTIN_PRESETS).bands.state.gains[0], 12)
})
