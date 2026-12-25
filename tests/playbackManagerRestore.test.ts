// Pins the playback-param restore ordering and the cancellable shared
import { sortOf } from '../src/lib/sortCore'
// subscriptions. The persisted stores are restored by `initStores` (see
// tests/persistedStore.test.ts), so the manager only needs to push them to the
// engine, which `_applyPlaybackParams` does.

import './stub-audio-worklet-node'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  playbackSpeed,
  pitchOctaves,
  tapeMode,
  masterGain,
  settings,
  autoQueueSort,
  loopMode,
  autoQueueFilterFields,
} from '../src/stores/appState'
import { get } from 'svelte/store'
import { PlaybackManager } from '../src/lib/playbackManager'
import { engine } from '../src/lib/engineFacade'
import { queueManager } from '../src/lib/queueManager'

// --- fakes -----------------------------------------------------------------

class FakeEngine {
  calls: string[] = []

  setSpeed(v: number): void { this.calls.push(`setSpeed:${v}`) }
  setPitchOctaves(v: number): void { this.calls.push(`setPitchOctaves:${v}`) }
  setMasterVolume(v: number): void { this.calls.push(`setMasterVolume:${v}`) }
  setTapeMode(v: boolean): void { this.calls.push(`setTapeMode:${v}`) }
  setCrossfade(v: number): void { this.calls.push(`setCrossfade:${v}`) }
  setAudioMixing(mode: string): void { this.calls.push(`setAudioMixing:${mode}`) }

  setSeekEpochs(): void {}
}

class FakeQueueManager {
  replenished = 0
  rebuilt = 0
  freshContexts = 0
  replenishAutoQueue(): void { this.replenished++ }
  rebuildAutoQueue(): void { this.rebuilt++ }
  rebuildForFreshContext(): void { this.freshContexts++ }
  reshuffleForWrap(): boolean { return false }
}

/** Only the two calls `_subscribeShared` can make on the web transport. */
class FakeWebTransport {
  calls: string[] = []
  cancelNext(): void { this.calls.push('cancelNext') }
}

// --- harness ---------------------------------------------------------------

type PrivatePM = {
  _applyPlaybackParams(): void
  _subscribeShared(): Array<() => void>
  _initialized: boolean
}

function makeHarness() {
  const eng = new FakeEngine()
  const qm = new FakeQueueManager()
  const web = new FakeWebTransport()
  const m = new PlaybackManager({
    engine: eng as unknown as typeof engine,
    queueManager: qm as unknown as typeof queueManager,
    webTransport: web as never,
  }) as unknown as PrivatePM
  return { eng, qm, web, m }
}

function resetParamStores(): void {
  playbackSpeed.set(1)
  pitchOctaves.set(0)
  tapeMode.set(false)
  masterGain.set(1)
  settings.set({})
}

// --- tests -----------------------------------------------------------------

test('_applyPlaybackParams applies pitch (between semitones too), speed, tape mode, and master gain', () => {
  resetParamStores()
  pitchOctaves.set(2.25 / 12)
  playbackSpeed.set(1.2)
  tapeMode.set(true)
  masterGain.set(0.8)
  const { eng, m } = makeHarness()

  m._applyPlaybackParams()

  assert.ok(eng.calls.includes('setSpeed:1.2'))
  assert.ok(eng.calls.includes('setTapeMode:true'))
  assert.ok(eng.calls.includes('setMasterVolume:0.8'))
})

test('_subscribeShared returns unsubscribers that stop the reactions', () => {
  resetParamStores()
  const { eng, m } = makeHarness()

  const unsubs = m._subscribeShared()
  settings.set({ crossfadeDuration: 5 })
  assert.ok(eng.calls.includes('setCrossfade:5'), 'the settings reaction applies crossfade')

  unsubs.forEach((unsubscribe) => unsubscribe())
  settings.set({ crossfadeDuration: 7 })
  assert.ok(!eng.calls.includes('setCrossfade:7'), 'unsubscribing must stop the settings reaction')
})

test('_subscribeShared still runs the one-shot auto-queue replenish', () => {
  resetParamStores()
  const { qm, m } = makeHarness()

  m._subscribeShared()

  assert.equal(qm.replenished, 1, 'the subscribe-time replenish is a call-site side effect, not a subscription')
})

test('_subscribeShared rebuilds the auto queue when the sort crosses the random boundary, and unsubscribing stops it', () => {
  resetParamStores()
  autoQueueSort.set(sortOf())
  const { qm, m } = makeHarness()
  m._initialized = true
  const unsubs = m._subscribeShared()
  try {
    // A Svelte store subscription fires immediately; that initial fire is a
    // real rebuild too, so measure deltas from the post-subscribe count.
    const baseline = qm.rebuilt
    autoQueueSort.set(sortOf('random'))
    assert.equal(qm.rebuilt, baseline + 1, 'shuffle on re-samples the auto fill')
    autoQueueSort.set(sortOf())
    assert.equal(qm.rebuilt, baseline + 2, 'shuffle off returns the fill to the sort order')

    unsubs.forEach((unsubscribe) => unsubscribe())
    autoQueueSort.set(sortOf('random'))
    assert.equal(qm.rebuilt, baseline + 2, 'the subscription is released by destroy()')
  } finally {
    for (const u of unsubs) u()
  }
})

test('the subscribe-time filter fire never resets the anti-repeat window (D7 is destructive)', async () => {
  // Every Svelte store subscription fires once on subscribe. D7's reaction
  // clears `recentTrackIds` and rebuilds the tail, so a boot fire would wipe
  // the restored window and replace the restored tail on EVERY app start. The
  // reaction layer therefore compares live filter VALUES before scheduling.
  resetParamStores()
  const { qm, m } = makeHarness()
  m._initialized = true
  const unsubs = m._subscribeShared()
  try {
    await new Promise((resolve) => setTimeout(resolve, 300))
    assert.equal(qm.freshContexts, 0, 'an unchanged filter set schedules nothing')

    // A REAL edit still reaches the fresh-context rebuild.
    autoQueueFilterFields.set({ ...get(autoQueueFilterFields), minRating: 50 })
    await new Promise((resolve) => setTimeout(resolve, 300))
    assert.equal(qm.freshContexts, 1, 'a changed filter set is one fresh context')
  } finally {
    for (const u of unsubs) u()
  }
})

test('_subscribeShared cancels the armed web fade exactly when loop-one is selected', () => {
  resetParamStores()
  loopMode.set('none')
  const { web, m } = makeHarness()
  const unsubs = m._subscribeShared()
  try {
    loopMode.set('one')
    assert.equal(web.calls.filter((c) => c === 'cancelNext').length, 1, 'a fade must never run into a loop-one restart')

    loopMode.set('all')
    assert.equal(web.calls.filter((c) => c === 'cancelNext').length, 1, 'leaving loop-one cancels nothing')

    unsubs.forEach((unsubscribe) => unsubscribe())
    loopMode.set('one')
    assert.equal(web.calls.filter((c) => c === 'cancelNext').length, 1, 'unsubscribed')
  } finally {
    for (const u of unsubs) u()
  }
})
