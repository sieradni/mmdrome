// Pins what becomes of settings saved before the two modes. The levels are
// what the old web engine played.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { legacySetting, migrateLegacy, readLegacyPreset, type LegacyPreset } from '../src/lib/eq/eqLegacy'
import { isEdited, NEW_SESSION } from '../src/lib/eq/eqSession'
import { settingOps } from '../src/lib/eq/eqSound'
import { responseDb } from '../src/lib/eq/eqResponse'
import { BAND_FREQUENCIES } from '../src/lib/eq/eqBands'
import { BUILTIN_PRESETS, type EqPreset } from '../src/lib/eq/eqModel'

type Filter = LegacyPreset['filters'][number]

const peak = (frequency: number, gain: number, more: Partial<Filter> = {}): Filter => ({
  type: 'peaking',
  frequency,
  gain,
  q: Math.SQRT1_2,
  enabled: true,
  ...more,
})

const preset = (more: Partial<LegacyPreset>): LegacyPreset => ({
  id: 'user_1',
  name: 'Mine',
  mode: 'parametric',
  preampDb: 0,
  filters: [],
  ...more,
})

const textOf = (setting: EqPreset) => (setting.mode === 'config' ? setting.files[0].text : assert.fail('not a config'))

const LEVELS_AT = Float64Array.of(40, 150, 600, 1500, 4000, 11000)
const OLD_LEVELS: [Filter['type'], number, number, number, number[]][] = [
  ['peaking', 1200, 5, 1.3, [0, 0.05, 1.06, 3.69, 0.3, 0.03]],
  ['lowshelf', 150, 6, 0.8, [6.06, 3, -0.06, -0.01, 0, 0]],
  ['highshelf', 5000, -4, 0.6, [0, 0, -0.02, -0.15, -1.35, -3.71]],
  ['lowpass', 9000, 0, 0.9, [0, 0, 0.01, 0.07, 0.44, -4.23]],
  ['highpass', 60, 0, 1.1, [-5.34, 0.77, 0.05, 0.01, 0, 0]],
  ['bandpass', 1000, 0, 0.5, [-21.96, -10.66, -1.09, -0.7, -6.71, -16.56]],
  ['notch', 700, 0, 2, [0, -0.05, -5.57, -0.37, -0.03, 0]],
]

for (const [type, frequency, gain, q, levels] of OLD_LEVELS) {
  test(`a saved ${type} filter keeps its sound`, () => {
    const setting = legacySetting(preset({ preampDb: -2, filters: [{ type, frequency, gain, q, enabled: true }] }))
    const { left } = responseDb(settingOps(setting, 48000), 48000, LEVELS_AT)
    levels.forEach((level, i) => assert.ok(Math.abs(left[i] - (level - 2)) < 0.02, `${LEVELS_AT[i]} Hz: ${left[i]}`))
  })
}

test('a preset of separate filters becomes one line each, and a band that was off stays off', () => {
  const setting = legacySetting(preset({ preampDb: -3.5, filters: [peak(31, 6), peak(62.5, -2, { q: 4, enabled: false })] }))
  assert.deepEqual([setting.id, setting.name], ['user_1', 'Mine'])
  assert.equal(
    textOf(setting),
    'Preamp: -3.5 dB\nFilter: ON PK Fc 31 Hz Gain 6 dB Q 0.707\n# Filter: ON PK Fc 62.5 Hz Gain -2 dB Q 4\n'
  )
})

test('one curve band made the whole preset one curve', () => {
  const setting = legacySetting(
    preset({ filters: [peak(1000, 3, { curve: 'graphic' }), peak(100, -1), peak(500, 9, { enabled: false })] })
  )
  assert.equal(textOf(setting), 'GraphicEQ: 100 -1; 1000 3\n')
})

test('an imported curve is kept as it was, whatever its bands say', () => {
  const graphicEqCurves = [
    [{ frequency: 20, gainDb: -1.25 }, { frequency: 20000, gainDb: 2 }],
    [{ frequency: 100, gainDb: 1 }],
  ]
  const setting = legacySetting(preset({ mode: 'graphic', preampDb: -4, filters: [peak(20, -1.25)], graphicEqCurves }))
  assert.equal(textOf(setting), 'Preamp: -4 dB\nGraphicEQ: 20 -1.25; 20000 2\nGraphicEQ: 100 1\n')
})

test('an untouched built-in preset stays a preset, a changed one keeps its sound', () => {
  const gains = [6, 5, 4, 2, 0, 0, 0, 0, 0, 0]
  const boost = (more: Partial<LegacyPreset> = {}) =>
    preset({ id: 'bass_boost', name: 'Bass Boost', preampDb: -3, filters: BAND_FREQUENCIES.map((f, i) => peak(f, gains[i])), ...more })
  const untouched = legacySetting(boost())
  assert.deepEqual([untouched.mode, untouched.id], ['bands', 'bass_boost'])
  assert.equal(legacySetting(boost({ preampDb: 0 })).mode, 'config')
  assert.equal(legacySetting(boost({ filters: boost().filters.map((f, i) => (i ? f : { ...f, gain: 7 })) })).mode, 'config')
})

const BASS = BUILTIN_PRESETS[1]
const bassBoost = (more: Partial<LegacyPreset> = {}) =>
  preset({ id: BASS.id, name: BASS.name, preampDb: -3, filters: BAND_FREQUENCIES.map((f, i) => peak(f, BASS.gains[i])), ...more })
const mine = preset({ preampDb: -5, filters: [peak(100, 4)] })
const NOTHING = { presets: [], state: undefined, activeId: undefined }

test('without old rows the equalizer starts flat', () => {
  assert.deepEqual(migrateLegacy(NOTHING), { presets: [], session: NEW_SESSION })
})

test('an untouched built-in preset stays picked in the Bands mode', () => {
  for (const state of [bassBoost(), undefined]) {
    const { session } = migrateLegacy({ ...NOTHING, state, activeId: BASS.id })
    assert.deepEqual([session.mode, session.bands.state, session.config], ['bands', BASS, NEW_SESSION.config])
  }
})

test('an edited built-in preset opens as a config that is not saved, with the preset one tab away', () => {
  const { session } = migrateLegacy({ ...NOTHING, state: bassBoost({ preampDb: 0 }), activeId: BASS.id })
  assert.equal(session.mode, 'config')
  assert.deepEqual([session.config.state.id, session.config.state.name], ['', 'Bass Boost (edited)'])
  assert.equal(session.bands.state, BASS)
})

test('a saved preset stays picked, and what was edited on it stays an edit', () => {
  const clean = migrateLegacy({ presets: [mine], state: mine, activeId: 'user_1' })
  assert.equal(clean.session.config.base, clean.presets[0])
  assert.equal(isEdited(clean.session.config), false)
  const { session, presets } = migrateLegacy({ presets: [mine], state: { ...mine, preampDb: -1 }, activeId: 'user_1' })
  assert.equal(session.config.base, presets[0])
  assert.equal(isEdited(session.config), true)
  assert.match(textOf(session.config.state), /^Preamp: -1 dB/)
  assert.equal(migrateLegacy({ presets: [mine], state: undefined, activeId: 'user_1' }).session.config.state.name, 'Mine')
})

test('an import that was never saved stays loaded', () => {
  const imported = { ...mine, id: 'imported', name: 'Imported' }
  for (const activeId of ['imported', undefined, 'user_gone']) {
    const { session } = migrateLegacy({ presets: [], state: imported, activeId })
    assert.deepEqual([session.mode, session.config.base.id, session.config.state.name], ['config', '', 'Imported'])
    assert.match(textOf(session.config.state), /^Preamp: -5 dB/)
  }
})

test('a damaged row is read as far as possible or not at all', () => {
  assert.equal(readLegacyPreset(null), null)
  assert.equal(readLegacyPreset('flat'), null)
  assert.equal(readLegacyPreset({ id: 'x' }), null)
  const read = readLegacyPreset({ id: 'x', filters: [peak(100, 1), { type: 'other' }, null, peak(Number.NaN, 1)] })
  assert.deepEqual([read?.name, read?.preampDb, read?.filters.length], ['Preset', 0, 1])
  // One bad row must not keep all the others from being read.
  const point = { frequency: 100, gainDb: 1 }
  const curvesOf = (graphicEqCurves: unknown) => readLegacyPreset({ id: 'x', filters: [], graphicEqCurves })?.graphicEqCurves
  assert.deepEqual([curvesOf('x'), curvesOf([null, [], [point, null]])], [[], [[point]]])
})
