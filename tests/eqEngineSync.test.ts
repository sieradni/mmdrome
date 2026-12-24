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
import {
  applyPreset,
  cancelPendingWorkingCommit,
  deleteUserPreset,
  editWorkingEq,
  eqBypassed,
  initEqStore,
  resetWorkingEq,
  userPresets,
  workingEq,
} from '../src/lib/eq/eqStore'
import { startEqEngineSync } from '../src/lib/eq/eqEngineSync'
import { BAND_FREQUENCIES } from '../src/lib/eq/eqBands'
import type { EqImpulse } from '../src/lib/eq/eqCompile'
import { describeImpulse } from '../src/lib/eq/eqSound'
import { startSession } from '../src/lib/eq/eqSession'
import { BUILTIN_PRESETS } from '../src/lib/eq/builtInPresets'
import { calculateTotalResponse } from '../src/lib/eq/eqResponseCalculator'
import type { EqPreset } from '../src/lib/eq/eqTypes'

// Dexie is patched once per table prototype (the shape eqStore.test.ts uses):
// a `put`/`get`/`delete` map, and the preset scan's filter().toArray().
const rows = new Map<string, unknown>()
Object.getPrototypeOf(db.userSettings).get = (async function (this: { name: string }, key: string) {
  if (this.name === 'playQueue') return undefined
  const value = rows.get(key)
  return value === undefined ? undefined : { key, value }
}) as never
Object.getPrototypeOf(db.userSettings).put = (async (entry: { key: string; value: unknown }) => {
  rows.set(entry.key, entry.value)
}) as never
Object.getPrototypeOf(db.userSettings).delete = (async (key: string) => {
  rows.delete(key)
}) as never
Object.getPrototypeOf(db.userSettings).filter = (() => ({ toArray: async () => [] })) as never

/** The response the engine was last asked to play, measured at the ten bands. */
let make: (sampleRate: number) => EqImpulse | null = () => null
audioManager.setEq = (next) => {
  make = next
}
const played = () => describeImpulse(make(48000))

function assertPlays(expected: (frequency: number) => number, note?: string): void {
  const now = played()
  assert.ok(now.on, note)
  BAND_FREQUENCIES.forEach((f, i) => {
    assert.ok(Math.abs(now.left[i] - expected(f)) < 0.15, `${note ?? ''} ${f} Hz: ${now.left[i]}, not ${expected(f)}`)
  })
}

/** What the old bands add up to: the curve the screen draws. */
const drawn = (preset: EqPreset) => {
  const curve = calculateTotalResponse(preset.preampDb, preset.filters, 2001)
  return (frequency: number) => curve.find((p) => p.frequency >= frequency * 0.999)!.gainDb
}

/** A fresh flat session + a started sync, torn down by the caller. */
function bootEq(): () => void {
  cancelPendingWorkingCommit()
  userPresets.set([])
  eqBypassed.set(false)
  workingEq.set(startSession(BUILTIN_PRESETS[0]))
  return startEqEngineSync()
}

const FLAT = BUILTIN_PRESETS[0]
const BASS = BUILTIN_PRESETS.find((p) => p.id === 'bass_boost')!
const V_SHAPE = BUILTIN_PRESETS.find((p) => p.id === 'v_shape')!
const IMPORTED: EqPreset = {
  id: 'imported',
  name: 'Imported',
  mode: 'parametric',
  preampDb: -5,
  filters: [
    { type: 'peaking', frequency: 500, gain: 4, q: 1, enabled: true },
    { type: 'peaking', frequency: 4000, gain: -6, q: 1, enabled: true },
  ],
}

test('a preset switch reaches the engine', async (t) => {
  t.after(bootEq())
  assert.deepEqual(played(), { on: false }, 'a flat setting needs no equalizer')
  await applyPreset('bass_boost')
  assertPlays(drawn(BASS))
  await applyPreset('v_shape')
  assertPlays(drawn(V_SHAPE))
})

test('an edit reaches the engine at once', async (t) => {
  t.after(bootEq())
  await applyPreset('bass_boost')
  editWorkingEq((st) => {
    st.filters[2].gain = 5
    st.preampDb = -1
    return st
  })
  assertPlays(drawn(get(workingEq).state))
})

test('an import reaches the engine, its curve included', async (t) => {
  t.after(bootEq())
  await resetWorkingEq(IMPORTED)
  assertPlays(drawn(IMPORTED))
  const curve = [{ frequency: 62, gainDb: 6 }, { frequency: 8000, gainDb: -6 }]
  await resetWorkingEq({ ...IMPORTED, mode: 'graphic', graphicEqCurves: [curve] })
  const line = (f: number) => 6 - 12 * Math.min(1, Math.max(0, Math.log(f / 62) / Math.log(8000 / 62)))
  assertPlays((f) => line(f) - 5)
})

test('Reset All and deleting the active preset both reach the engine', async (t) => {
  t.after(bootEq())
  await resetWorkingEq(IMPORTED)
  await resetWorkingEq(FLAT)
  assert.deepEqual(played(), { on: false })

  userPresets.set([{ ...IMPORTED, id: 'user_mine', name: 'Mine' }])
  await applyPreset('user_mine')
  assertPlays(drawn(IMPORTED))
  await deleteUserPreset('user_mine')
  assert.equal(get(workingEq).base.id, 'flat', 'the session fell back to flat')
  assert.deepEqual(played(), { on: false })
})

test('bypass takes the whole equalizer out, preamp included', async (t) => {
  t.after(bootEq())
  await applyPreset('bass_boost')
  eqBypassed.set(true)
  assert.deepEqual(played(), { on: false })
  eqBypassed.set(false)
  assertPlays(drawn(BASS))
})

test('a first start without any saved row plays flat', async (t) => {
  rows.clear()
  t.after(bootEq())
  await initEqStore()
  assert.equal(get(workingEq).base.id, FLAT.id)
  assert.deepEqual(played(), { on: false })
})
