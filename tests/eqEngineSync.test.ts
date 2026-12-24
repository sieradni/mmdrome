// Pins the ONE path from the equalizer's settings to the engine (eqEngineSync +
// engineFacade.applyEq) against the REAL store. The 2026-10 audit's worst
// defect lived here: a preset switch moved the sliders and never reached the
// audio. After each change these cases take what the web engine was asked to
// play and measure its response.
//
// The fade between two responses is pinned in webEqNode.test.ts, and the sound
// in a browser in tests/e2e/eqengine.spec.ts.

import './stub-audio-worklet-node'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { get } from 'svelte/store'
import { db } from '../src/lib/db'
import { audioManager } from '../src/lib/audioManager'
import { startEqEngineSync } from '../src/lib/eq/eqEngineSync'
import { BAND_FREQUENCIES } from '../src/lib/eq/eqBands'
import type { EqImpulse } from '../src/lib/eq/eqCompile'
import { BUILTIN_PRESETS, FLAT_PRESET, textConfig } from '../src/lib/eq/eqModel'
import { NEW_SESSION } from '../src/lib/eq/eqSession'
import { describeImpulse } from '../src/lib/eq/eqSound'
import {
  applyEq,
  deleteEqPreset,
  editEq,
  eqBypassed,
  eqHeadroom,
  eqSession,
  flushEqSession,
  openEqMode,
  resetEq,
  savedPresets,
  saveEqAs,
} from '../src/lib/eq/eqStore'

const table = Object.getPrototypeOf(db.userSettings)
table.put = async () => {}
table.delete = async () => {}

/** What the engine was asked to play, and how many times it was asked. */
let make: (sampleRate: number) => EqImpulse | null = () => null
let asked = 0
audioManager.setEq = (next) => {
  make = next
  asked++
}
const played = () => describeImpulse(make(48000))

function assertPlays(levels: number[], note?: string): void {
  const now = played()
  assert.ok(now.on, note)
  BAND_FREQUENCIES.forEach((f, i) => {
    assert.ok(Math.abs(now.left[i] - levels[i]) < 0.1, `${note ?? ''} ${f} Hz: ${now.left[i]}, not ${levels[i]}`)
  })
}

const [, BASS, TREBLE] = BUILTIN_PRESETS
/** Headroom takes the 6 dB both presets raise. */
const lowered = (gains: number[]) => gains.map((g) => g - 6)
const LOUDER = textConfig('', 'Pasted config', 'Preamp: -4 dB\n')
const everywhere = (db: number) => BAND_FREQUENCIES.map(() => db)

/** A flat session and a started sync, for one test. */
function boot(): () => void {
  flushEqSession()
  savedPresets.set([])
  eqBypassed.set(false)
  eqHeadroom.set(true)
  eqSession.set(NEW_SESSION)
  return startEqEngineSync()
}

test('the restored setting reaches the engine at the start', (t) => {
  flushEqSession()
  eqHeadroom.set(true)
  eqSession.set({ ...NEW_SESSION, bands: { base: BASS, state: BASS } })
  t.after(startEqEngineSync())
  assertPlays(lowered(BASS.gains))
})

test('a preset switch reaches the engine', (t) => {
  t.after(boot())
  assert.deepEqual(played(), { on: false }, 'a flat setting needs no equalizer')
  void applyEq(BASS)
  assertPlays(lowered(BASS.gains))
  void applyEq(TREBLE)
  assertPlays(lowered(TREBLE.gains))
})

test('an edit and its reset reach the engine at once', (t) => {
  t.after(boot())
  void applyEq(BASS)
  void editEq({ ...BASS, gains: everywhere(-3) })
  assertPlays(everywhere(-3))
  void resetEq()
  assertPlays(lowered(BASS.gains))
})

test('the open mode is the one that is heard', (t) => {
  t.after(boot())
  void applyEq(BASS)
  void applyEq(LOUDER)
  assertPlays(everywhere(-4))
  void openEqMode('bands')
  assertPlays(lowered(BASS.gains))
  void openEqMode('config')
  assertPlays(everywhere(-4))
})

test('deleting the open preset reaches the engine', async (t) => {
  t.after(boot())
  void applyEq(LOUDER)
  await saveEqAs('config', 'Mine')
  assertPlays(everywhere(-4))
  await deleteEqPreset(get(savedPresets)[0].id)
  assert.deepEqual(played(), { on: false })
})

test('the switch takes the whole equalizer out, headroom only its own part', (t) => {
  t.after(boot())
  void applyEq(BASS)
  eqBypassed.set(true)
  assert.deepEqual(played(), { on: false })
  eqBypassed.set(false)
  assertPlays(lowered(BASS.gains))
  eqHeadroom.set(false)
  assertPlays(BASS.gains)
})

test('a new name for the same setting leaves the engine alone', async (t) => {
  t.after(boot())
  void applyEq(BASS)
  const before = asked
  await saveEqAs('bands', 'Copy')
  void applyEq(BASS)
  assert.equal(asked, before)
})

test('a flat setting takes the equalizer out again', (t) => {
  t.after(boot())
  void applyEq(BASS)
  void applyEq(FLAT_PRESET)
  assert.deepEqual(played(), { on: false })
})
