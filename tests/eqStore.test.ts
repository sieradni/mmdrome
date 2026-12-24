// Pins what the equalizer's store writes to the database and when, how it
// starts from what is there, and the move from the rows of the old equalizer.
// Dexie's tables share one prototype, so its methods are replaced once.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { get } from 'svelte/store'
import { db } from '../src/lib/db'
import { BUILTIN_PRESETS, FLAT_PRESET, NO_CONFIG, textConfig, type BandsPreset } from '../src/lib/eq/eqModel'
import { isEdited, NEW_SESSION, openDraft, type EqSession } from '../src/lib/eq/eqSession'
import {
  applyEq,
  deleteEqPreset,
  editEq,
  eqBypassed,
  eqHeadroom,
  eqSession,
  flushEqSession,
  initEqStore,
  openEqMode,
  resetEq,
  savedPresets,
  saveEq,
  saveEqAs,
} from '../src/lib/eq/eqStore'

interface Row {
  key: string
  value: unknown
}

const rows = new Map<string, unknown>()
/** The keys in the order they were written. */
let written: string[] = []
let refuse = false

const table = Object.getPrototypeOf(db.userSettings)
const put = async ({ key, value }: Row) => {
  if (refuse) throw new Error('The disk is full.')
  written.push(key)
  // What a real database hands back is a copy.
  rows.set(key, structuredClone(value))
}
table.get = async (key: string) => (rows.has(key) ? { key, value: rows.get(key) } : undefined)
table.put = put
table.bulkPut = async (entries: Row[]) => {
  for (const entry of entries) await put(entry)
}
table.delete = async (key: string) => void rows.delete(key)
table.filter = (wanted: (row: Row) => boolean) => ({
  toArray: async () => [...rows].map(([key, value]) => ({ key, value })).filter(wanted),
})

const [, BASS, TREBLE] = BUILTIN_PRESETS
const PASTED = textConfig('', 'Pasted config', 'Preamp: -3 dB\n')
const louder = (preset: BandsPreset): BandsPreset => ({ ...preset, gains: preset.gains.map((g, i) => (i ? g : 9)) })
const saved = () => rows.get('eq_session') as EqSession
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms))

/** An app start: whatever was in memory is gone, the rows stay. */
async function start(): Promise<void> {
  flushEqSession()
  savedPresets.set([])
  eqSession.set(NEW_SESSION)
  await initEqStore()
  written = []
}

async function firstStart(): Promise<void> {
  flushEqSession()
  rows.clear()
  await start()
}

test('the switch and headroom come back, and headroom starts on', async () => {
  assert.equal(get(eqHeadroom), true)
  rows.set('eq_bypassed', true)
  rows.set('eq_headroom', false)
  await start()
  assert.deepEqual([get(eqBypassed), get(eqHeadroom)], [true, false])
  eqBypassed.set(false)
  eqHeadroom.set(true)
})

test('the first start is flat, in the Bands mode', async () => {
  await firstStart()
  assert.deepEqual(get(eqSession), NEW_SESSION)
  assert.deepEqual(saved(), NEW_SESSION, 'and is written, so that old rows are read only once')
})

test('a preset, a pasted config and the open mode are written at once and survive a restart', async () => {
  await firstStart()
  await applyEq(BASS)
  await applyEq(PASTED)
  assert.equal(written.length, 2)
  await start()
  assert.equal(openDraft(get(eqSession)).state.name, 'Pasted config')
  assert.equal(get(eqSession).bands.base.id, 'bass_boost')
  await openEqMode('bands')
  await start()
  assert.equal(get(eqSession).mode, 'bands')
})

test('edits are written once the last one is a moment ago', async () => {
  await firstStart()
  await applyEq(BASS)
  written = []
  void editEq(louder(BASS))
  void editEq({ ...BASS, gains: BASS.gains.map(() => 3) })
  assert.deepEqual(written, [])
  assert.equal(get(eqSession).bands.state.gains[0], 3, 'but they count at once')
  await sleep(700)
  assert.deepEqual(written, ['eq_session'])
  assert.equal(saved().bands.state.gains[0], 3)
})

test('leaving the page writes a waiting edit, once', async () => {
  await firstStart()
  void editEq(louder(FLAT_PRESET))
  flushEqSession()
  flushEqSession()
  await sleep(700)
  assert.deepEqual(written, ['eq_session'])
  await start()
  assert.equal(get(eqSession).bands.state.gains[0], 9)
  assert.equal(isEdited(get(eqSession).bands), true)
})

test('a new preset or a reset takes the place of a waiting edit', async () => {
  await firstStart()
  void editEq(louder(FLAT_PRESET))
  await applyEq(TREBLE)
  await sleep(700)
  assert.deepEqual(written, ['eq_session'])
  assert.equal(saved().bands.base.id, 'treble_boost')

  void editEq(louder(TREBLE))
  await resetEq()
  assert.equal(isEdited(get(eqSession).bands), false)
  assert.deepEqual(saved().bands.state, TREBLE)
})

test('Reset on a pasted config goes back to what was pasted', async () => {
  await firstStart()
  await applyEq(PASTED)
  void editEq(textConfig('', PASTED.name, ''))
  flushEqSession()
  await start()
  await resetEq()
  assert.deepEqual(get(eqSession).config.state, PASTED)
})

test('a setting saved under a name is a new preset, and the old one is as it was', async () => {
  await firstStart()
  await applyEq(BASS)
  void editEq(louder(BASS))
  await saveEqAs('bands', 'My bass')
  const [mine] = get(savedPresets)
  assert.deepEqual([mine.name, mine.mode === 'bands' && mine.gains[0]], ['My bass', 9])
  assert.equal(openDraft(get(eqSession)).base, mine)
  await start()
  assert.deepEqual(get(savedPresets), [mine])
  assert.equal(openDraft(get(eqSession)).state.name, 'My bass')
  assert.equal(isEdited(openDraft(get(eqSession))), false)
  assert.equal(BUILTIN_PRESETS[1].gains[0], 6)
})

test('saving into the preset it came from replaces that preset in place', async () => {
  await firstStart()
  await applyEq(PASTED)
  await saveEqAs('config', 'One')
  await sleep(2)
  await saveEqAs('config', 'Two')
  const [one, two] = get(savedPresets)
  assert.notEqual(one.id, two.id, 'a copy is always possible')
  await applyEq(one)
  void editEq({ ...textConfig(one.id, one.name, 'Preamp: -9 dB\n') })
  await saveEq('config')
  assert.deepEqual(get(savedPresets).map((p) => p.name), ['One', 'Two'])
  await start()
  const [first] = get(savedPresets)
  assert.equal(first.mode === 'config' && first.files[0].text, 'Preamp: -9 dB\n')
  assert.deepEqual(get(savedPresets)[1], two)
})

test('a change made while a preset is being saved is kept as an edit', async () => {
  await firstStart()
  const saving = saveEqAs('bands', 'Mine')
  void editEq({ ...get(eqSession).bands.state, gains: louder(FLAT_PRESET).gains })
  await saving
  const draft = openDraft(get(eqSession))
  assert.equal(isEdited(draft), true)
  assert.equal(draft.base.name, 'Mine')
})

test('a preset that cannot be written is reported', async (t) => {
  await firstStart()
  t.mock.method(console, 'warn', () => {})
  refuse = true
  await assert.rejects(saveEqAs('bands', 'Mine'), /disk is full/)
  refuse = false
})

test('deleting the open preset starts its mode over and leaves the other one alone', async () => {
  await firstStart()
  await applyEq(BASS)
  await applyEq(PASTED)
  await saveEqAs('config', 'Mine')
  const { id } = get(savedPresets)[0]
  await deleteEqPreset(id)
  assert.deepEqual(get(eqSession), { ...NEW_SESSION, mode: 'config', bands: { base: BASS, state: BASS } })
  await start()
  assert.deepEqual(get(savedPresets), [])
  assert.deepEqual(get(eqSession).config.state, NO_CONFIG)
  assert.equal(rows.has(`eq_preset_${id}`), false)
})

test('deleting another preset changes nothing that is heard', async () => {
  await firstStart()
  await saveEqAs('bands', 'One')
  const { id } = get(savedPresets)[0]
  await applyEq(BASS)
  const before = get(eqSession)
  await deleteEqPreset(id)
  assert.deepEqual(get(eqSession), before)
})

test('the rows of the old equalizer are moved over once and kept', async () => {
  flushEqSession()
  rows.clear()
  const filters = [{ type: 'peaking', frequency: 100, gain: 6, q: 0.7, enabled: true }]
  const old = { id: 'user_1', name: 'Mine', mode: 'parametric', preampDb: -5, filters }
  rows.set('eq_user_preset_user_1', old)
  rows.set('eq_user_preset_broken', 'x')
  rows.set('current_eq_state', { ...old, preampDb: -4 })
  rows.set('active_eq_preset', 'user_1')
  await start()
  assert.deepEqual(get(savedPresets).map(({ id, name }) => [id, name]), [['user_1', 'Mine']])
  const { config, mode } = get(eqSession)
  assert.deepEqual([mode, config.base.files[0].text], ['config', 'Preamp: -5 dB\nFilter: ON PK Fc 100 Hz Gain 6 dB Q 0.7\n'])
  assert.match(config.state.files[0].text, /^Preamp: -4 dB/)
  assert.deepEqual(rows.get('eq_user_preset_user_1'), old)

  await deleteEqPreset('user_1')
  await start()
  assert.deepEqual(get(savedPresets), [], 'a deleted preset does not come back')
})
