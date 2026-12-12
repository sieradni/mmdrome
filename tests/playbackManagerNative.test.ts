// Manager-level glue tests for the native transport wiring (TODO 1.0 step 4d).
// The PlaybackManager's injectable deps (queueManager/sleepTimerManager/
// nativeTransport/isNative) are replaced with fakes so the engage routing, the
// A4 decideAdvance chain, and the retry validity guard can be exercised in Node
// — no DOM, no Dexie, no Capacitor. `isNative: () => true` forces the native
// branch through `_loadAndPlay` (the real dispatcher is Capacitor-gated).

import './stub-audio-worklet-node'
import { test } from 'node:test'

// The wrap/re-anchor paths persist the queue via setActiveQueueIndex/advanceTo
// → saveQueue → Dexie. There's no IndexedDB in Node; the persistence isn't
// under test here, so the table write is stubbed (otherwise the rejected open
// lands as an unhandledRejection and fails the suite).
import { db } from '../src/lib/db'
Object.getPrototypeOf(db.playQueue).put = (async () => undefined) as never
import assert from 'node:assert/strict'
import {
  currentTrack,
  playbackState,
  queue,
  library,
  currentTime,
  loopMode,
  sleepTimer,
  setCurrentTrack,
  setPlaybackState,
  engineUnavailable,
  type Track,
} from '../src/stores/appState'
import { PlaybackManager } from '../src/lib/playbackManager'
import { queueManager } from '../src/lib/queueManager'
import { sleepTimerManager } from '../src/lib/sleepTimer'
import { get } from 'svelte/store'
import { setCachedConfig } from '../src/lib/navidromeApi'
import { emitPreloadEvent, preloadEntries, resetLoadStatusForTests } from '../src/stores/loadStatus'
import type { NativeTransport } from '../src/lib/playbackCore/nativeTransport'
import type { TransportEndedEvent } from '../src/lib/playbackCore/types'
import { __setNetworkStatus } from '../src/lib/networkMode'
import { offlineNotice, offlineRows } from '../src/stores/offlineDownloads'
import { playableOfflineIds, probedOfflineIds, proveLocalPlayability } from '../src/lib/offlineAvailability'
import { disprovedOfflineIds } from '../src/lib/offlineAvailability'

// --- fakes -----------------------------------------------------------------

class FakeNativeTransport {
  engagedValue = false
  engageOk = true
  /** When true, engage() returns a deferred promise resolved via engageResolvers. */
  manualEngage = false
  engageResolvers: Array<(ok: boolean) => void> = []
  calls: string[] = []
  lastEngage: { snapshot: unknown[]; activeIndex: number; loopMode: string } | null = null
  getStateResult: { trackId: string; position: number; playing: boolean } | null = null
  getStateError = false
  adopted: string[] = []
  lastTrackIdValue: string | null = null
  seeks: Array<{ position: number; trackId: string | null }> = []

  get engaged(): boolean {
    return this.engagedValue
  }

  get lastTrackId(): string | null {
    return this.lastTrackIdValue
  }

  async engage(snapshot: unknown[], activeIndex: number, loopMode: string): Promise<boolean> {
    this.calls.push(`engage:${activeIndex}:${loopMode}`)
    this.lastEngage = { snapshot, activeIndex, loopMode }
    if (this.manualEngage) {
      return new Promise<boolean>((resolve) => {
        this.engageResolvers.push(resolve)
      })
    }
    return this.engageOk
  }

  scheduleSync(): void {
    this.calls.push('scheduleSync')
  }

  play(): Promise<void> {
    this.calls.push('play')
    return Promise.resolve()
  }

  pause(): Promise<void> {
    this.calls.push('pause')
    return Promise.resolve()
  }

  seek(position: number, trackId: string | null = null): Promise<void> {
    this.seeks.push({ position, trackId })
    this.calls.push(`seek:${position}`)
    return Promise.resolve()
  }

  setLoopMode(mode: string): Promise<void> {
    this.calls.push(`setLoopMode:${mode}`)
    return Promise.resolve()
  }

  disengage(): void {
    this.calls.push('disengage')
  }

  async destroy(): Promise<void> {
    this.calls.push('destroy')
  }

  async init(): Promise<void> {
    this.calls.push('init')
  }

  async getState(): Promise<{ trackId: string; position: number; playing: boolean } | null> {
    if (this.getStateError) throw new Error('getState rejected')
    return this.getStateResult
  }

  adopt(trackId: string): void {
    this.adopted.push(trackId)
    this.engagedValue = true
  }

  onTrackChanged: ((trackId: string) => void) | null = null
  onTrackEnded: ((event: TransportEndedEvent) => void) | null = null
  onRetry: ((trackId: string) => void) | null = null
  onPlaybackState: ((state: 'playing' | 'paused') => void) | null = null
  onTick: ((position: number) => void) | null = null
}

class FakeQueueManager {
  tracks: Track[] = []
  combined: string[] = []
  nextTrack: Track | null = null
  calls: string[] = []

  getCombinedQueue(): string[] {
    return this.combined
  }

  findTrack(id: string): Track | null {
    return this.tracks.find((t) => t.trackId === id) ?? null
  }

  advanceTo(index: number): void {
    this.calls.push(`advanceTo:${index}`)
    queue.update((q) => ({ ...q, activeIndex: index }))
  }

  /** The press write: appends the occurrence and anchors it (the real
   *  `selectTrack` runs `pressTrack`; the fake keeps `combined` in step so
   *  `_nativeLoadPlay` builds a snapshot that contains the new row). */
  selectTrack(trackId: string): void {
    this.calls.push(`selectTrack:${trackId}`)
    this.combined = [...this.combined, trackId]
    queue.update((q) => {
      const userQueue = [...q.userQueue, trackId]
      return { ...q, userQueue, activeIndex: userQueue.length - 1 }
    })
  }

  /** When true, `advanceQueue` walks the combined queue (returns the row at
   *  the new index) instead of returning the canned `nextTrack` — the offline
   *  skip loop reads each row it lands on, so it needs a real walk. */
  advanceWalks = false

  advanceQueue(): Track | null {
    this.calls.push('advanceQueue')
    if (this.advanceWalks) {
      const nextIndex = get(queue).activeIndex + 1
      if (nextIndex >= this.combined.length) return null
      queue.update((q) => ({ ...q, activeIndex: nextIndex }))
      return this.tracks.find((t) => t.trackId === this.combined[nextIndex]) ?? null
    }
    queue.update((q) => ({ ...q, activeIndex: Math.min(q.activeIndex + 1, this.combined.length - 1) }))
    return this.nextTrack
  }

  promoteActiveTrack(): void {
    this.calls.push('promoteActiveTrack')
  }

  replenishAutoQueue(): void {
    this.calls.push('replenishAutoQueue')
  }

  /** The repeat-all wrap hooks (2026-11-14); the switch is off by default. */
  reshuffleForWrap(): boolean {
    this.calls.push('reshuffleForWrap')
    return false
  }

  shuffleUserQueue(): void {
    this.calls.push('shuffleUserQueue')
  }
}

class FakeSleepTimer {
  calls: string[] = []

  async rearmAfterSnapshot(): Promise<void> {
    this.calls.push('rearmAfterSnapshot')
  }

  isEndOfTrackArmed(): boolean {
    return false
  }

  consumePendingStop(): boolean {
    return false
  }

  clearPendingStop(): void {
    this.calls.push('clearPendingStop')
  }

  parkAtEnd(): void {}
}

// --- harness ---------------------------------------------------------------

type PrivatePM = {
  play(): Promise<void>
  seek(time: number, opts?: { live?: boolean }): void
  playTrackById(trackId: string): Promise<void>
  playTrackAt(index: number): Promise<void>
  _nativeLoadPlay(track: Track): Promise<void>
  _onNativeTrackEnded(fromError?: boolean): Promise<void>
  _onNativeRetry(trackId: string): Promise<void>
  _onNativeTrackChanged(trackId: string): void
  _reconcileNativeReload(): Promise<void>
  next(): Promise<void>
  prev(): Promise<void>
}

function makeHarness(opts: { engageOk?: boolean; engaged?: boolean } = {}) {
  const qm = new FakeQueueManager()
  const stm = new FakeSleepTimer()
  const nt = new FakeNativeTransport()
  nt.engageOk = opts.engageOk ?? true
  nt.engagedValue = opts.engaged ?? false
  const m = new PlaybackManager({
    queueManager: qm as unknown as typeof queueManager,
    sleepTimerManager: stm as unknown as typeof sleepTimerManager,
    nativeTransport: nt as unknown as NativeTransport,
    isNative: () => true,
  }) as unknown as PrivatePM
  return { qm, stm, nt, m }
}

const t1: Track = { trackId: 't1', title: 'T1', artist: 'A', album: 'AL', duration: 300, fileType: 'mp3' }
const t2: Track = { trackId: 't2', title: 'T2', artist: 'A', album: 'AL', duration: 300, fileType: 'mp3' }
const t3: Track = { trackId: 't3', title: 'T3', artist: 'A', album: 'AL', duration: 300, fileType: 'mp3' }

function seed(h: ReturnType<typeof makeHarness>, ids: string[], tracks: Track[], active: number): void {
  queue.set({ userQueue: ids, autoQueue: [], recentTrackIds: [], activeIndex: active })
  library.set(tracks)
  h.qm.tracks = tracks
  h.qm.combined = ids
  setCachedConfig({ baseUrl: 'https://srv.example', username: 'u', password: 'p' })
}

function resetStores(): void {
  resetLoadStatusForTests()
  queue.set({ userQueue: [], autoQueue: [], recentTrackIds: [], activeIndex: -1 })
  library.set([])
  setCurrentTrack(null)
  setPlaybackState('stopped')
  currentTime.set(0)
  loopMode.set('none')
  sleepTimer.set({ active: false, mode: 'minutes', minutes: 30, endsAt: 0, remainingSeconds: 0 })
  setCachedConfig(null)
}

// --- tests -----------------------------------------------------------------

test('_nativeLoadPlay success: engages the snapshot and promotes', async () => {
  const h = makeHarness()
  resetStores()
  seed(h, ['t1'], [t1], 0)
  await h.m._nativeLoadPlay(t1)

  assert.equal(get(currentTrack)?.trackId, 't1')
  assert.equal(get(playbackState), 'playing')
  assert.equal(get(currentTime), 0)
  assert.equal(h.nt.lastEngage?.activeIndex, 0)
  assert.equal(h.nt.lastEngage?.loopMode, 'none')
  assert.equal(h.nt.lastEngage?.snapshot.length, 1)
  assert.ok(h.qm.calls.includes('promoteActiveTrack'))
  assert.ok(h.qm.calls.includes('replenishAutoQueue'))
  assert.ok(h.stm.calls.includes('rearmAfterSnapshot'))
})

test('public playTrackById uses native transport without a WebBgTransport', async () => {
  const h = makeHarness()
  resetStores()
  seed(h, ['t1'], [t1], 0)
  await h.m.playTrackById('t1')

  assert.equal(get(currentTrack)?.trackId, 't1')
  assert.equal(get(playbackState), 'playing')
  assert.equal(h.nt.lastEngage?.activeIndex, 0)
})

test('_nativeLoadPlay failure: reports stopped and never promotes', async () => {
  const h = makeHarness({ engageOk: false })
  resetStores()
  seed(h, ['t1'], [t1], 0)
  await h.m._nativeLoadPlay(t1)

  assert.equal(get(currentTrack), null)
  assert.equal(get(playbackState), 'stopped')
  assert.ok(!h.qm.calls.includes('promoteActiveTrack'))
  assert.ok(!h.stm.calls.includes('rearmAfterSnapshot'))
})

test('play while the engine is surfaced reaches native but never claims playback', async () => {
  // 2026-11-17: the recovery banner used to clear on an interruption edge, and
  // a surfaced engine swallowed Play. Now the Play must reach native (the
  // fresh-ladder run starts there), but JS must NOT optimistically report
  // "playing" over a banner that says playback stopped — a failed start emits
  // no native state edge (the engine was already not playing) to correct it.
  const h = makeHarness({ engaged: true })
  resetStores()
  seed(h, ['t1'], [t1], 0)
  setCurrentTrack(t1)
  setPlaybackState('paused')
  engineUnavailable.set(true)
  try {
    await h.m.play()
    assert.ok(h.nt.calls.includes('play'), 'the Play must still reach the native engine')
    assert.equal(get(playbackState), 'paused', 'a surfaced engine must not be claimed as playing')
  } finally {
    engineUnavailable.set(false)
  }
})

// --- Phase 1 (2026-10-07): parked seek intent -------------------------------
// The reported bug: seek into an unloaded region, press play → back to 0:00.
// The load paths must consume the parked intent instead of hard-writing 0:00,
// and a scrub issued DURING an engage must survive the settle untouched.

test('a seek before the row loads survives it — _nativeLoadPlay starts at the parked position', async () => {
  const h = makeHarness()
  resetStores()
  seed(h, ['t1'], [t1], 0)
  setCurrentTrack(t1)

  h.m.seek(180) // the row is not engaged yet — the intent parks
  assert.equal(get(currentTime), 180)
  assert.deepEqual(h.nt.seeks, [{ position: 180, trackId: 't1' }])

  await h.m._nativeLoadPlay(t1)

  // The load CONSUMED the intent — never rewritten to 0.
  assert.equal(get(currentTime), 180)
  assert.equal(get(currentTrack)?.trackId, 't1')
  assert.equal(get(playbackState), 'playing')
})

test('a seek during the engage never rewrites the position to 0 (the reported bug)', async () => {
  const h = makeHarness()
  resetStores()
  seed(h, ['t1'], [t1], 0)
  h.nt.manualEngage = true

  const load = h.m._nativeLoadPlay(t1)
  // The load path ran BEFORE the scrub: its 0:00 write is already on the clock.
  assert.equal(get(currentTime), 0)

  h.m.seek(200) // scrub while the engage is in flight
  assert.equal(get(currentTime), 200)

  h.nt.engageResolvers.shift()!(true)
  await load

  // Nothing after the scrub rewrote the position, and the transport got the
  // row identity it needs to hold + replay the seek.
  assert.equal(get(currentTime), 200)
  assert.deepEqual(h.nt.seeks, [{ position: 200, trackId: 't1' }])
  assert.equal(get(playbackState), 'playing')
})

test('a parked intent is spent by its own row, never applied to another', async () => {
  const h = makeHarness()
  resetStores()
  seed(h, ['t1', 't2'], [t1, t2], 0)
  setCurrentTrack(t1)

  h.m.seek(180) // parked for t1
  await h.m._nativeLoadPlay(t2) // the app moved on

  assert.equal(get(currentTime), 0)
})

test('_onNativeTrackEnded advances to the next row through decideAdvance', async () => {
  const h = makeHarness()
  resetStores()
  seed(h, ['t1', 't2'], [t1, t2], 0)
  h.qm.nextTrack = t2
  await h.m._onNativeTrackEnded(false)

  assert.ok(h.qm.calls.includes('advanceQueue'))
  assert.equal(h.nt.lastEngage?.activeIndex, 1)
  assert.equal(get(currentTrack)?.trackId, 't2')
  assert.equal(get(playbackState), 'playing')
})

test('_onNativeTrackEnded stops at the tail with no wrap (uniform A4 stop)', async () => {
  const h = makeHarness()
  resetStores()
  seed(h, ['t1'], [t1], 0)
  h.qm.nextTrack = null
  await h.m._onNativeTrackEnded(false)

  assert.equal(get(playbackState), 'stopped')
  assert.equal(get(currentTrack), null)
  assert.ok(h.nt.calls.includes('disengage'))
})

test('_onNativeTrackEnded wraps to the first user row under loop-all', async () => {
  const h = makeHarness()
  resetStores()
  seed(h, ['t1', 't2'], [t1, t2], 1)
  loopMode.set('all')
  await h.m._onNativeTrackEnded(false)

  assert.equal(get(queue).activeIndex, 0)
  assert.equal(get(currentTrack)?.trackId, 't1')
  assert.equal(get(playbackState), 'playing')
})

test('_onNativeTrackEnded hands the repeat-all wrap to the shuffle hook', async () => {
  const h = makeHarness()
  resetStores()
  seed(h, ['t1', 't2'], [t1, t2], 1)
  loopMode.set('all')
  setCurrentTrack(t2)
  await h.m._onNativeTrackEnded(false)

  assert.ok(h.qm.calls.includes('reshuffleForWrap'))
  assert.equal(get(queue).activeIndex, 0)
})

// The native engine wraps its OWN snapshot under loop-all, so the pass boundary
// is only observable as a last-row → first-row `trackChanged` (2026-11-14).
test('_onNativeTrackChanged reshuffles the wrapped pass, and nothing else', async () => {
  const h = makeHarness()
  resetStores()
  seed(h, ['t1', 't2'], [t1, t2], 1)
  loopMode.set('all')
  setCurrentTrack(t2)
  h.m._onNativeTrackChanged('t1')

  assert.equal(get(queue).activeIndex, 0)
  assert.ok(h.qm.calls.includes('shuffleUserQueue'))

  // Control: an ordinary forward advance is NOT a pass boundary.
  resetStores()
  const plain = makeHarness()
  seed(plain, ['t1', 't2'], [t1, t2], 0)
  loopMode.set('all')
  setCurrentTrack(t1)
  plain.m._onNativeTrackChanged('t2')

  assert.ok(!plain.qm.calls.includes('shuffleUserQueue'))
})

test('_onNativeTrackEnded restarts the current track under loop-one', async () => {
  const h = makeHarness()
  resetStores()
  seed(h, ['t1'], [t1], 0)
  loopMode.set('one')
  setCurrentTrack(t1)
  await h.m._onNativeTrackEnded(false)

  assert.equal(get(currentTrack)?.trackId, 't1')
  assert.equal(get(playbackState), 'playing')
  assert.ok(h.nt.calls.some((c) => c.startsWith('engage:')))
})

test('_onNativeTrackEnded loop-one stops when the current track left the queue (2.7)', async () => {
  const h = makeHarness()
  resetStores()
  seed(h, ['t1'], [t1], 0)
  loopMode.set('one')
  setCurrentTrack(t1)
  // The playing track was removed and played out — it is no longer queued and
  // its index is out of range, so a loop-one restart cannot re-engage it.
  h.qm.combined = []
  await h.m._onNativeTrackEnded(false)

  assert.equal(get(currentTrack), null)
  assert.equal(get(playbackState), 'stopped')
  assert.ok(h.nt.calls.includes('disengage'))
  assert.equal(h.nt.lastEngage, null)
})

test('_onNativeRetry reloads the matching current track', async () => {
  const h = makeHarness()
  resetStores()
  seed(h, ['t1'], [t1], 0)
  setCurrentTrack(t1)
  await h.m._onNativeRetry('t1')

  assert.equal(h.nt.lastEngage?.activeIndex, 0)
  assert.equal(get(currentTrack)?.trackId, 't1')
})

test('_onNativeRetry ignores a stale track id (track-keyed validity)', async () => {
  const h = makeHarness()
  resetStores()
  seed(h, ['t1'], [t1], 0)
  setCurrentTrack(t1)
  await h.m._onNativeRetry('t2')

  assert.equal(h.nt.lastEngage, null)
})

test('_onNativeTrackChanged re-anchors the active index and promotes', async () => {
  const h = makeHarness()
  resetStores()
  seed(h, ['t1', 't2'], [t1, t2], 0)
  await h.m._onNativeTrackChanged('t2')

  assert.equal(get(queue).activeIndex, 1)
  assert.equal(get(currentTrack)?.trackId, 't2')
  assert.ok(h.qm.calls.includes('promoteActiveTrack'))
})

test('_onNativeTrackChanged ignores an unknown track', async () => {
  const h = makeHarness()
  resetStores()
  seed(h, ['t1'], [t1], 0)
  await h.m._onNativeTrackChanged('missing')

  assert.equal(get(currentTrack), null)
  assert.ok(!h.qm.calls.includes('promoteActiveTrack'))
})

test('_onNativeTrackChanged re-adopts a track that left the combined queue', async () => {
  const h = makeHarness()
  resetStores()
  seed(h, ['t1'], [t1], 0)
  // t2 is findable in the library but not in the combined queue.
  h.qm.tracks = [t1, t2]
  await h.m._onNativeTrackChanged('t2')

  assert.equal(get(currentTrack)?.trackId, 't2')
  assert.equal(get(queue).userQueue.length, 2)
  assert.equal(get(queue).userQueue[1], 't2')
})

test("_onNativeTrackChanged keeps the previous track's preload tint — the engine owns terminal states", async () => {
  const h = makeHarness()
  resetStores()
  seed(h, ['t1', 't2'], [t1, t2], 0)
  // The engine's instant completion hook (or the outgoing-row announcement)
  // already put the played row's terminal state in the store. trackChanged
  // must NOT evict it: the 2026-09-15 report — autoplayed songs never showed
  // as preloaded while manual skips did — traced to this evict racing the
  // engine's terminal announcement and deleting the entry after it.
  emitPreloadEvent({ type: 'done', trackId: 't1' })
  emitPreloadEvent({ type: 'start', trackId: 't2' })
  emitPreloadEvent({ type: 'progress', trackId: 't2', progress: 0.4 })

  await h.m._onNativeTrackChanged('t2')

  assert.equal(get(preloadEntries)['t1']?.state, 'cached', 'the played row keeps its cached tint')
  assert.equal(get(preloadEntries)['t2']?.state, 'fetching', 'the incoming row\'s in-flight entry is untouched')
  assert.equal(get(currentTrack)?.trackId, 't2')
})

test('_nativeLoadPlay skips post-work when a newer load superseded it', async () => {
  const h = makeHarness()
  h.nt.manualEngage = true
  resetStores()
  seed(h, ['t1'], [t1], 0)

  const p = h.m._nativeLoadPlay(t1)
  // A newer load moved the current track while t1's engage was in flight.
  setCurrentTrack(t2)
  h.nt.engageResolvers[0](true)
  await p

  // The stale success must not promote/rearm/play — it no longer owns the slot.
  assert.ok(!h.qm.calls.includes('promoteActiveTrack'))
  assert.ok(!h.stm.calls.includes('rearmAfterSnapshot'))
  assert.equal(get(playbackState), 'stopped')
  assert.equal(get(currentTrack)?.trackId, 't2')
})

test('_reconcileNativeReload resyncs a known playing track', async () => {
  const h = makeHarness()
  resetStores()
  seed(h, ['t1', 't2'], [t1, t2], 0)
  h.nt.getStateResult = { trackId: 't2', position: 77, playing: true }
  await h.m._reconcileNativeReload()

  assert.equal(get(currentTrack)?.trackId, 't2')
  assert.equal(get(playbackState), 'playing')
  assert.equal(get(currentTime), 77)
  assert.equal(get(queue).activeIndex, 1)
  assert.deepEqual(h.nt.adopted, ['t2'])
})

test('_reconcileNativeReload re-adopts a track that left the combined queue', async () => {
  const h = makeHarness()
  resetStores()
  seed(h, ['t1'], [t1, t2], 0)
  h.nt.getStateResult = { trackId: 't2', position: 5, playing: true }
  await h.m._reconcileNativeReload()

  assert.equal(get(currentTrack)?.trackId, 't2')
  assert.equal(get(queue).userQueue.length, 2)
  assert.equal(get(queue).userQueue[1], 't2')
  assert.deepEqual(h.nt.adopted, ['t2'])
})

test('_reconcileNativeReload is a no-op when the engine is idle', async () => {
  const h = makeHarness()
  resetStores()
  seed(h, ['t1'], [t1], 0)
  h.nt.getStateResult = { trackId: '', position: 0, playing: false }
  await h.m._reconcileNativeReload()

  assert.equal(get(currentTrack), null)
  assert.equal(get(playbackState), 'stopped')
  assert.deepEqual(h.nt.adopted, [])
})

test('_reconcileNativeReload stops on an unknown trackId', async () => {
  const h = makeHarness()
  resetStores()
  seed(h, ['t1'], [t1], 0)
  h.nt.getStateResult = { trackId: 'foreign', position: 0, playing: true }
  await h.m._reconcileNativeReload()

  assert.equal(get(currentTrack), null)
  assert.equal(get(playbackState), 'stopped')
  // The engine is audibly playing the unknown track: it must be paused, not
  // merely disengaged (disengage stops the poll but not the audio).
  assert.ok(h.nt.calls.includes('pause'))
  assert.ok(h.nt.calls.includes('disengage'))
  assert.ok(h.nt.calls.indexOf('pause') < h.nt.calls.indexOf('disengage'))
})

test('_reconcileNativeReload skips when getState rejects', async () => {
  const h = makeHarness()
  resetStores()
  seed(h, ['t1'], [t1], 0)
  h.nt.getStateError = true
  await h.m._reconcileNativeReload()

  assert.equal(get(currentTrack), null)
  assert.equal(get(playbackState), 'stopped')
  assert.deepEqual(h.nt.adopted, [])
})

// ── refreshQueue divergence → ended chain (ledger #4) ──────────────────────
// The native engine's refreshQueue DIVERGENT branch stops playback and fires
// `onQueueEnded`; NativeTransport maps it to onTrackEnded(natural, fromError:
// false) so the manager's A4 chain advances from JS's own authoritative queue.
// The predicate is pinned in QueueDivergenceTests.swift and the transport
// mapping in nativeTransport.test.ts — these pin the MANAGER-level outcome.

test('divergence-ended advances from the JS-authoritative queue (1.4 chain)', async () => {
  const h = makeHarness()
  resetStores()
  seed(h, ['t1', 't2'], [t1, t2], 0)
  h.qm.nextTrack = t2
  // The engine fires onQueueEnded (its refreshQueue saw a divergent snapshot);
  // NativeTransport maps it to onTrackEnded(natural) → _onNativeTrackEnded is
  // the manager entry (the transport→manager mapping is pinned in
  // nativeTransport.test.ts) — the manager advances from ITS OWN queue.
  await h.m._onNativeTrackEnded(false)

  assert.ok(h.qm.calls.includes('advanceQueue'))
  assert.equal(get(currentTrack)?.trackId, 't2')
  assert.equal(get(playbackState), 'playing')
})

test('divergence-ended at the tail stops cleanly (no phantom rows)', async () => {
  const h = makeHarness()
  resetStores()
  seed(h, ['t1'], [t1], 0)
  h.qm.nextTrack = null
  await h.m._onNativeTrackEnded(false)

  assert.equal(get(playbackState), 'stopped')
  assert.ok(h.nt.calls.includes('disengage'))
})

// ── Confirmed-offline native advance (2026-12-11 field dump) ───────────────
// The engine owns the clock and cannot refuse a stream itself: while the
// connection is down it fails EVERY undownloaded row. The manager must apply
// the SAME skip the web chain uses — one write that lands on a playable row,
// or a stop — never one failed engage per row.

function downloadedRow(trackId: string) {
  return {
    trackId, state: 'ready' as const, title: trackId, artist: 'A', album: 'AL', duration: 300,
    variant: 'raw' as const, serverBaseKey: 'base', bytes: 4096, attempts: 0, addedAt: 1,
  }
}

function offlineCleanup(): void {
  offlineRows.set({})
  preloadEntries.set({})
  offlineNotice.set(null)
  // A KNOWN, empty probe plus no disproofs: every offline test must name the
  // EVIDENCE it relies on (2026-12-12i). A `ready` download row alone is not a
  // claim, so a test that seeded only the record would be lying about the app.
  probedOfflineIds.set(new Set())
  disprovedOfflineIds.set(new Set())
  __setNetworkStatus({ isOnline: true })
}

test('confirmed offline: a native retry give-up skips undownloaded rows to a downloaded one', async () => {
  const h = makeHarness()
  try {
    resetStores()
    __setNetworkStatus({ isOnline: false })
    offlineRows.set({ t3: downloadedRow('t3') })
    preloadEntries.set({})
    seed(h, ['t1', 't2', 't3'], [t1, t2, t3], 0)
    h.qm.advanceWalks = true
    setCurrentTrack(t1)
    setPlaybackState('playing')

    await h.m._onNativeTrackEnded(true)

    assert.equal(get(currentTrack)?.trackId, 't3', 'the downloaded row plays')
    assert.equal(h.nt.lastEngage?.activeIndex, 2, 'ONE engage lands on the last row (no per-row attempts)')
    assert.equal(get(queue).activeIndex, 2)
    assert.match(get(offlineNotice) ?? '', /Skipped 1 song/)
  } finally {
    offlineCleanup()
  }
})

test('confirmed offline: the native advance stops when nothing in the queue is playable', async () => {
  const h = makeHarness()
  try {
    resetStores()
    __setNetworkStatus({ isOnline: false })
    offlineRows.set({})
    preloadEntries.set({})
    seed(h, ['t1', 't2', 't3'], [t1, t2, t3], 0)
    h.qm.advanceWalks = true
    setCurrentTrack(t1)
    setPlaybackState('playing')

    await h.m._onNativeTrackEnded(true)

    assert.equal(get(playbackState), 'stopped')
    assert.equal(get(currentTrack), null)
    assert.ok(h.nt.calls.includes('disengage'), 'the engine is released, not left churning')
    assert.match(get(offlineNotice) ?? '', /nothing left to play offline/)
    assert.equal(h.nt.calls.filter((c) => c.startsWith('engage')).length, 0, 'no doomed engage was sent')
  } finally {
    offlineCleanup()
  }
})

test('confirmed offline: a native press on a track with no local bytes keeps playback and explains', async () => {
  const h = makeHarness()
  try {
    resetStores()
    __setNetworkStatus({ isOnline: false })
    offlineRows.set({})
    preloadEntries.set({})
    seed(h, ['t1', 't2'], [t1, t2], 0)
    setCurrentTrack(t1)
    setPlaybackState('playing')

    await h.m.playTrackById('t2')

    assert.equal(get(currentTrack)?.trackId, 't1', 'the audible row is untouched')
    assert.deepEqual(get(queue).userQueue, ['t1', 't2'], 'the refused press never appends a clone')
    assert.equal(get(queue).activeIndex, 0, 'the anchor never moved')
    assert.match(get(offlineNotice) ?? '', /is not downloaded/)
  } finally {
    offlineCleanup()
  }
})

test('confirmed offline: a press on a BOOT-PROBED cached row plays (no refusal)', async () => {
  const h = makeHarness()
  try {
    resetStores()
    __setNetworkStatus({ isOnline: false })
    // The live preload store is EMPTY (cold start); only the boot probe knows
    // the loader still has t2. That evidence must be enough to play it.
    preloadEntries.set({})
    offlineRows.set({})
    probedOfflineIds.set(new Set(['t2']))
    seed(h, ['t1', 't2'], [t1, t2], 0)
    setCurrentTrack(t1)
    setPlaybackState('playing')

    await h.m.playTrackById('t2')

    assert.equal(get(currentTrack)?.trackId, 't2', 'the cached row plays')
    assert.equal(h.nt.lastEngage?.activeIndex, 2, 'the press engaged the appended occurrence')
    assert.equal(get(offlineNotice), null, 'no refusal notice')
  } finally {
    probedOfflineIds.set(new Set())
    offlineCleanup()
  }
})

// ── False availability evidence (2026-12-12 field dump) ────────────────────
// The boot probe claimed 168 tracks and EVERY one the engine engaged opened a
// NETWORK writer and died with `notConnected` — the probe names any readable
// cache file, while the engine serves only a variant that covers the request.
// The skip therefore landed on "playable" rows that could not play, row after
// row. Rule: a failed offline load disproves that row's claim, and the skip
// must not hand it back.

test('confirmed offline: a failed PROBED row is withdrawn, and the skip lands on a real download', async () => {
  const h = makeHarness()
  try {
    resetStores()
    __setNetworkStatus({ isOnline: false })
    offlineRows.set({ t3: downloadedRow('t3') })
    preloadEntries.set({})
    // t3 is a REAL download, so the boot probe names it (it names durable
    // files). t1 is the dump's false claim, a row with nothing usable behind it
    // (2026-12-12i: a `ready` row alone is not evidence).
    probedOfflineIds.set(new Set(['t1', 't3']))
    seed(h, ['t1', 't2', 't3'], [t1, t2, t3], 0)
    h.qm.advanceWalks = true
    setCurrentTrack(t1)
    setPlaybackState('playing')

    await h.m._onNativeTrackEnded(true)

    // The probe stays a record of what boot proved; the DISPROOF is the fact
    // that withdraws the claim (2026-12-12i), so the playable set is the read.
    assert.equal(get(probedOfflineIds)?.has('t1'), true, 'the probe record is untouched')
    assert.equal(get(playableOfflineIds).has('t1'), false, 'the failed claim is withdrawn')
    assert.equal(h.nt.lastEngage?.activeIndex, 2, 'the skip lands on the downloaded row')
    assert.equal(get(currentTrack)?.trackId, 't3')
  } finally {
    probedOfflineIds.set(new Set())
    offlineCleanup()
  }
})

test('confirmed offline: a COMPLETED download clears the disproof; a ready record alone does not', async () => {
  const h = makeHarness()
  try {
    resetStores()
    __setNetworkStatus({ isOnline: false })
    offlineRows.set({})
    preloadEntries.set({})
    probedOfflineIds.set(new Set(['t1']))
    seed(h, ['t1', 't2'], [t1, t2], 0)
    h.qm.advanceWalks = true
    setCurrentTrack(t1)
    setPlaybackState('playing')

    await h.m._onNativeTrackEnded(true) // the claim failed: t1 is disproven
    assert.equal(get(playableOfflineIds).has('t1'), false, 'the failed claim is withdrawn')

    // The download table flipping to `ready` is a RECORD, not evidence: it must
    // not revive a row this device already refused (2026-12-12i) — that is the
    // precedence that cost a -1009, a pause and a skip on every queue pass.
    offlineRows.set({ t1: downloadedRow('t1') })
    assert.equal(get(playableOfflineIds).has('t1'), false, 'a ready row alone is not a claim')

    // Completion is the ONE event that makes it true again.
    proveLocalPlayability('t1')
    assert.equal(get(playableOfflineIds).has('t1'), true, 'a completed download proves the row')
    const engagesBefore = h.nt.calls.filter((c) => c.startsWith('engage')).length
    await h.m.playTrackById('t1')

    assert.equal(get(currentTrack)?.trackId, 't1', 'the proved row engages')
    assert.ok(
      h.nt.calls.filter((c) => c.startsWith('engage')).length > engagesBefore,
      'a real engage is issued',
    )
  } finally {
    probedOfflineIds.set(new Set())
    offlineCleanup()
  }
})

test('confirmed offline: pressing play on a row this session proved dead is refused, not re-attempted', async () => {
  const h = makeHarness()
  try {
    resetStores()
    __setNetworkStatus({ isOnline: false })
    offlineRows.set({})
    preloadEntries.set({})
    probedOfflineIds.set(new Set(['t2']))
    seed(h, ['t1', 't2'], [t1, t2], 1)
    h.qm.advanceWalks = true
    setCurrentTrack(t2)
    setPlaybackState('playing')

    await h.m._onNativeTrackEnded(true) // the load failed: t2 is now disproven
    const engagesBefore = h.nt.calls.filter((c) => c.startsWith('engage')).length

    // A same-index press is normally a resume and never refused. Once the row
    // is proven unplayable offline it must report that instead of engaging a
    // stream that can only fail again (the dump's own resume walked four rows).
    await h.m.playTrackAt(1)

    assert.equal(h.nt.calls.filter((c) => c.startsWith('engage')).length, engagesBefore, 'no doomed engage')
    assert.equal(get(playbackState), 'paused')
    assert.match(get(offlineNotice) ?? '', /is not downloaded/)
  } finally {
    probedOfflineIds.set(new Set())
    offlineCleanup()
  }
})

test('confirmed offline: Previous walks back past 100 rows to the nearest playable one', async () => {
  const h = makeHarness()
  try {
    resetStores()
    __setNetworkStatus({ isOnline: false })
    offlineRows.set({ t0: downloadedRow('t0') })
    preloadEntries.set({})
    probedOfflineIds.set(null)
    const ids = Array.from({ length: 150 }, (_, i) => `t${i}`)
    const tracks = ids.map((id) => ({ trackId: id, title: id, artist: 'A', album: 'AL', duration: 300, fileType: 'mp3' as const }))
    seed(h, ids, tracks, 149)
    currentTime.set(0)
    setCurrentTrack(tracks[149])
    setPlaybackState('playing')

    await h.m.prev()

    // The old fixed bound of 100 left the user on an unplayable row in the
    // middle of a long restored queue — the skip must cover the live queue.
    assert.match(get(offlineNotice) ?? '', /Skipped 148 songs/)
    assert.equal(get(queue).activeIndex, 0)
  } finally {
    probedOfflineIds.set(null)
    offlineCleanup()
  }
})

test('online: a native retry still reloads the SAME row (the skip is offline-only)', async () => {
  const h = makeHarness()
  try {
    resetStores()
    __setNetworkStatus({ isOnline: true })
    offlineRows.set({})
    preloadEntries.set({})
    seed(h, ['t1', 't2'], [t1, t2], 0)
    setCurrentTrack(t1)
    setPlaybackState('playing')

    await h.m._onNativeRetry('t1')

    assert.ok(h.nt.calls.includes('engage:0:none'))
    assert.ok(!h.qm.calls.includes('advanceQueue'), 'no skip while the connection is up')
    assert.equal(get(currentTrack)?.trackId, 't1')
  } finally {
    offlineCleanup()
  }
})

test('confirmed offline: repeat-all wrap starts the new pass on a playable row', async () => {
  const h = makeHarness()
  try {
    resetStores()
    __setNetworkStatus({ isOnline: false })
    offlineRows.set({ t1: downloadedRow('t1') })
    preloadEntries.set({})
    // The download's bytes are boot evidence; the `ready` record only draws the
    // badge (2026-12-12i).
    probedOfflineIds.set(new Set(['t1']))
    seed(h, ['t1', 't2'], [t1, t2], 1)
    setCurrentTrack(t2)
    setPlaybackState('playing')
    loopMode.set('all')

    await h.m.next()

    assert.equal(get(currentTrack)?.trackId, 't1')
    assert.equal(get(queue).activeIndex, 0)
    assert.equal(get(playbackState), 'playing')
  } finally {
    offlineCleanup()
  }
})

test('divergence-ended resets the loop-one error cycle counter (healthy signal)', async () => {
  // A divergence stop is a natural end — it must reset the track-keyed retry
  // cycle count, not accumulate toward the loop-one bound (loop-one restart
  // cycles from REAL errors are the accumulation path; this is not one).
  const h = makeHarness()
  resetStores()
  seed(h, ['t1', 't2'], [t1, t2], 0)
  h.qm.nextTrack = t2
  ;(h.m as any)._errorRestartCycles = 2
  ;(h.m as any)._errorRestartTrackId = 't1'
  await h.m._onNativeTrackEnded(false)

  assert.equal(get(currentTrack)?.trackId, 't2')
  assert.equal((h.m as any)._errorRestartCycles, 0)
  assert.equal((h.m as any)._errorRestartTrackId, null)
})
