// Manager-level integration tests for the 2.4 option-b interplay with the
import { sortOf } from '../src/lib/sortCore'
// advance chain. After removing the ACTIVE row the playing track is no longer
// in the queue, so `_hasNextQueued`/`advanceQueue`/`next` must target the row
// AT activeIndex (the highlighted next row) instead of `activeIndex + 1` —
// otherwise end-of-track STOPS (or wraps to the predecessor) and `next()`
// no-ops even though the next track is queued. This file pins that regression
// end-to-end with the REAL queueManager (stores + advanceQueue), unlike the bg
// glue suite's fake queue manager.
//
// TODO 2.4 option b: https://github.com/user/mmdrome — queue semantics.
// `decideAdvance` consumes the playing-track-aware `hasNext` (see
// `advanceTargetIndex` in queueMutation.ts).

import './stub-audio-worklet-node'
import { test } from 'node:test'

// advanceQueue → advanceTo → saveQueue → Dexie; there's no IndexedDB in Node,
// so the table write is stubbed (see F3: patch the real db's table directly).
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
  autoQueueSort,
  setCurrentTrack,
  setPlaybackState,
  type Track,
} from '../src/stores/appState'
import { PlaybackManager } from '../src/lib/playbackManager'
import { audioManager } from '../src/lib/audioManager'
import { queueManager } from '../src/lib/queueManager'
import { sleepTimerManager } from '../src/lib/sleepTimer'
import { get } from 'svelte/store'
import { setCachedConfig } from '../src/lib/navidromeApi'
import { offlineNotice, offlineRows } from '../src/stores/offlineDownloads'
import { preloadEntries } from '../src/stores/loadStatus'
import { __setNetworkStatus } from '../src/lib/networkMode'
import type { WebTransport } from '../src/lib/playbackCore/webTransport'
import type { WebBgTransport } from '../src/lib/playbackCore/webBgTransport'

// --- fakes ---------------------------------------------------------------

class FakeEl {
  src = ''
  removeAttribute(): void { this.src = '' }
  load(): void { this.paused = true }
  currentTime = 0
  duration = 300
  paused = false
  async play(): Promise<void> {
    this.paused = false
  }
  pause(): void {
    this.paused = true
  }
}

class FakeAudioManager {
  activeElement = new FakeEl() as unknown as HTMLAudioElement
  a = new FakeEl() as unknown as HTMLAudioElement
  b = new FakeEl() as unknown as HTMLAudioElement
  preamp: GainNode | null = null
  async confirmAudible(): Promise<boolean> { return true }
  async ensureWebAudioReady(): Promise<void> {}
  finishCrossfade(): void {}
  pause(): void { this.activeElement.pause() }
  setMasterVolume(): void {}
  setReplayGainMode(): void {}
  applyReplayGain(): void {}
}

class FakeWebTransport {
  calls: string[] = []
  cancelNext(): void {
    this.calls.push('cancelNext')
  }
  prepareNext(targetId: string | null): void {
    this.calls.push(`prepareNext:${targetId}`)
  }
  async playLoaded(): Promise<{ started: boolean; errorName: string | null }> {
    this.calls.push('playLoaded')
    return { started: true, errorName: null }
  }
}

class FakeBgTransport {
  engagedValue = false
  get engaged(): boolean {
    return this.engagedValue
  }
  get sessionElement(): HTMLAudioElement {
    return null as unknown as HTMLAudioElement
  }
  syncSource(): void {}
  init(): void {}
  teardown(): void {}
}

class FakeSleepTimer {
  armed = false
  stopPending = false
  isEndOfTrackArmed(): boolean {
    return this.armed
  }
  consumePendingStop(): boolean {
    const v = this.stopPending
    this.stopPending = false
    return v
  }
  clearPendingStop(): void {}
  parkAtEnd(): void {}
  isParkedAtEnd(): boolean {
    return false
  }
  parkedTrackId(): string | null {
    return null
  }
}

// --- harness -------------------------------------------------------------

type PrivatePM = {
  _onTrackEnded(fromError?: boolean): Promise<void>
  _handleCrossfadeEnd(targetId: string | null): Promise<void>
  next(): Promise<void>
  handleQueueRowRemoved(removedId: string, removedWasActive?: boolean): Promise<void>
  _setupNextTrack(): Promise<void>
  _rearmCrossfadeTarget(): void
  playTrackById(trackId: string): Promise<void>
  playTrackAt(index: number): Promise<void>
  _initialized: boolean
  _armedTargetEntryId: string | null
}

function makeHarness(isNative: () => boolean = () => false) {
  const am = new FakeAudioManager()
  const stm = new FakeSleepTimer()
  const web = new FakeWebTransport()
  const bg = new FakeBgTransport()
  const m = new PlaybackManager({
    audioManager: am as unknown as typeof audioManager,
    sleepTimerManager: stm as unknown as typeof sleepTimerManager,
    webTransport: web as unknown as WebTransport,
    bgTransport: bg as unknown as WebBgTransport,
    isNative,
  }) as unknown as PrivatePM
  return { am, stm, web, bg, m }
}

const t0: Track = { trackId: 't0', title: 'T0', artist: 'A', album: 'AL', duration: 300, fileType: 'mp3' }
const t1: Track = { trackId: 'navidrome-t1', title: 'T1', artist: 'A', album: 'AL', duration: 300, fileType: 'mp3' }
const t2: Track = { trackId: 'navidrome-t2', title: 'T2', artist: 'A', album: 'AL', duration: 300, fileType: 'mp3' }

function resetStores(): void {
  queue.set({ userQueue: [], autoQueue: [], recentTrackIds: [], activeIndex: -1 })
  library.set([])
  setCurrentTrack(null)
  setPlaybackState('stopped')
  currentTime.set(0)
  loopMode.set('none')
  sleepTimer.set({ active: false, mode: 'minutes', minutes: 30, endsAt: 0, remainingSeconds: 0 })
  setCachedConfig({ baseUrl: 'https://srv.example', username: 'u', password: 'p' })
}

// `_setupNextTrack` awaits resolveSrc (a caches lookup that resolves
// immediately in Node), so the deferred prepareNext lands after one tick.
async function flush(): Promise<void> {
  await new Promise((r) => setTimeout(r, 0))
}

// --- tests ---------------------------------------------------------------

test('web crossfade completion of a recycled AUTO occurrence keeps audible identity and continuation', async () => {
  const h = makeHarness()
  resetStores()
  library.set([t0, t1, t2])
  queue.set({ userQueue: [t1.trackId, t0.trackId], autoQueue: [t1.trackId, t2.trackId], recentTrackIds: [], activeIndex: 1 })
  setCurrentTrack(t0)
  setPlaybackState('playing')
  await h.m._handleCrossfadeEnd(t1.trackId)
  const q = get(queue)
  // D5: the played auto occurrence is APPENDED — the history copy at user[0]
  // stays where it is (the old move collapsed the log row into the tail).
  assert.deepEqual(q.userQueue, [t1.trackId, t0.trackId, t1.trackId])
  assert.equal(q.activeIndex, 2)
  assert.equal(get(currentTrack)?.trackId, t1.trackId)
  assert.equal(q.autoQueue[0], t2.trackId)
  assert.ok(h.web.calls.includes(`prepareNext:${t2.trackId}`))
})

test('end-of-track after removing the ACTIVE row advances to the next row (not stop/wrap)', async () => {
  const h = makeHarness()
  resetStores()
  library.set([t0, t1, t2])
  // t1 (playing) was removed from the queue — the highlight sits on t2.
  queue.set({ userQueue: ['t0', 'navidrome-t2'], autoQueue: [], recentTrackIds: ['navidrome-t1'], activeIndex: 1 })
  setCurrentTrack(t1)
  setPlaybackState('playing')

  await h.m._onTrackEnded()

  // The chain must ADVANCE to t2 — never stop, never wrap back to t0.
  assert.equal(get(currentTrack)?.trackId, 'navidrome-t2')
  assert.equal(get(playbackState), 'playing')
  const q = get(queue)
  assert.equal(q.activeIndex, 1)
  assert.equal([...q.userQueue, ...q.autoQueue][q.activeIndex], 'navidrome-t2')
  // The next row was NOT pre-marked in the recency window (it is about to play).
  assert.ok(!q.recentTrackIds.includes('navidrome-t2'))
})

test('next() after removing the ACTIVE row plays the highlighted row (not a no-op)', async () => {
  const h = makeHarness()
  resetStores()
  library.set([t0, t1, t2])
  queue.set({ userQueue: ['t0', 'navidrome-t2'], autoQueue: [], recentTrackIds: ['navidrome-t1'], activeIndex: 1 })
  setCurrentTrack(t1)
  setPlaybackState('playing')

  await h.m.next()

  assert.equal(get(currentTrack)?.trackId, 'navidrome-t2')
  assert.equal(get(playbackState), 'playing')
})

test('removing the PLAYING row skips to the next track immediately (2.7)', async () => {
  const h = makeHarness()
  resetStores()
  library.set([t0, t1, t2])
  queue.set({ userQueue: ['navidrome-t1', 'navidrome-t2'], autoQueue: [], recentTrackIds: [], activeIndex: 0 })
  setCurrentTrack(t1)
  setPlaybackState('playing')

  const removedId = queueManager.removeFromUserQueue(0)
  assert.equal(removedId, 'navidrome-t1')
  await h.m.handleQueueRowRemoved(removedId)

  // The skip happened NOW — not at the removed track's natural end.
  assert.equal(get(currentTrack)?.trackId, 'navidrome-t2')
  assert.equal(get(playbackState), 'playing')
  const q = get(queue)
  assert.equal(q.activeIndex, 0)
  assert.equal([...q.userQueue, ...q.autoQueue][q.activeIndex], 'navidrome-t2')
  // The removed track entered the recency window (removal = "not now"); the
  // next row was NOT pre-marked (it is about to play).
  assert.ok(q.recentTrackIds.includes('navidrome-t1'))
  assert.ok(!q.recentTrackIds.includes('navidrome-t2'))
})

test('removing a DUPLICATE of the playing row never skips playback (occurrence identity)', async () => {
  const h = makeHarness()
  resetStores()
  library.set([t0, t1, t2])
  // Two copies of the playing song, the audible one first, then a successor.
  queue.set({
    userQueue: ['navidrome-t1', 'navidrome-t1', 'navidrome-t2'],
    autoQueue: [],
    recentTrackIds: [],
    activeIndex: 0,
  })
  setCurrentTrack(t1)
  setPlaybackState('playing')

  // Remove the SECOND copy. The id matches the playing track, but the audible
  // OCCURRENCE is untouched — an id-equality skip would cut the song here.
  const wasActive = 1 === get(queue).activeIndex
  assert.equal(wasActive, false)
  const removedId = queueManager.removeFromUserQueue(1)
  assert.equal(removedId, 'navidrome-t1')
  await h.m.handleQueueRowRemoved(removedId, wasActive)

  assert.equal(get(currentTrack)?.trackId, 'navidrome-t1', 'the audible copy keeps playing')
  assert.equal(get(playbackState), 'playing')
  const q = get(queue)
  assert.equal(q.activeIndex, 0)
  assert.deepEqual(q.userQueue, ['navidrome-t1', 'navidrome-t2'])
})

test('removal skip ignores loop-one — the removed track never restarts', async () => {
  const h = makeHarness()
  resetStores()
  loopMode.set('one')
  library.set([t0, t1, t2])
  queue.set({ userQueue: ['navidrome-t1', 'navidrome-t2'], autoQueue: [], recentTrackIds: [], activeIndex: 0 })
  setCurrentTrack(t1)
  setPlaybackState('playing')

  const removedId = queueManager.removeFromUserQueue(0)
  assert.ok(removedId)
  await h.m.handleQueueRowRemoved(removedId)

  // The removed track is unloopable — the chain must ADVANCE, not restart it.
  assert.equal(get(currentTrack)?.trackId, 'navidrome-t2')
  assert.equal(get(playbackState), 'playing')
})

test('removing a non-playing row leaves playback untouched', async () => {
  const h = makeHarness()
  resetStores()
  library.set([t0, t1, t2])
  queue.set({ userQueue: ['navidrome-t1', 'navidrome-t2'], autoQueue: [], recentTrackIds: [], activeIndex: 0 })
  setCurrentTrack(t1)
  setPlaybackState('playing')

  const removedId = queueManager.removeFromUserQueue(1) // t2, the NEXT row
  assert.equal(removedId, 'navidrome-t2')
  await h.m.handleQueueRowRemoved(removedId)

  assert.equal(get(currentTrack)?.trackId, 'navidrome-t1')
  assert.equal(get(playbackState), 'playing')
})

test('native: the removal handler is a no-op — the engine drives the skip', async () => {
  const h = makeHarness(() => true)
  resetStores()
  library.set([t0, t1, t2])
  queue.set({ userQueue: ['navidrome-t1', 'navidrome-t2'], autoQueue: [], recentTrackIds: [], activeIndex: 0 })
  setCurrentTrack(t1)
  setPlaybackState('playing')

  const removedId = queueManager.removeFromUserQueue(0)
  assert.ok(removedId)
  await h.m.handleQueueRowRemoved(removedId)

  // The divergent tail sync → engine `ended` (1.4) owns the skip natively.
  assert.equal(get(currentTrack)?.trackId, 'navidrome-t1')
  assert.equal(get(playbackState), 'playing')
})

test('removing the active LAST row lets it play out (native parity, 2.7)', async () => {
  const h = makeHarness()
  resetStores()
  library.set([t0, t1, t2])
  queue.set({ userQueue: ['navidrome-t1', 'navidrome-t2'], autoQueue: [], recentTrackIds: [], activeIndex: 1 })
  setCurrentTrack(t2)
  setPlaybackState('playing')

  const removedId = queueManager.removeFromUserQueue(1) // the PLAYING, LAST row
  assert.equal(removedId, 'navidrome-t2')
  await h.m.handleQueueRowRemoved(removedId)

  // No successor exists — the native sync guard bails on the out-of-range
  // index, so the engine plays the track out; web must not cut the audio.
  assert.equal(get(currentTrack)?.trackId, 'navidrome-t2')
  assert.equal(get(playbackState), 'playing')
})

test('loop-one stops instead of restarting a removed track at its natural end (2.7)', async () => {
  const h = makeHarness()
  resetStores()
  loopMode.set('one')
  library.set([t0, t1, t2])
  // The playing track was removed — it is not in the queue anymore.
  queue.set({ userQueue: [], autoQueue: [], recentTrackIds: [], activeIndex: -1 })
  setCurrentTrack(t1)
  setPlaybackState('playing')

  await h.m._onTrackEnded(false)

  // A removed track is unloopable: the natural-end restart must STOP, never
  // replay the row that left the queue (native's engage also can't re-target
  // its out-of-range index).
  assert.equal(get(currentTrack), null)
  assert.equal(get(playbackState), 'stopped')
})

test('control: end-of-track advance is unchanged when the active row is queued', async () => {
  const h = makeHarness()
  resetStores()
  library.set([t0, t1, t2])
  queue.set({ userQueue: ['t0', 'navidrome-t1', 'navidrome-t2'], autoQueue: [], recentTrackIds: [], activeIndex: 1 })
  setCurrentTrack(t1)
  setPlaybackState('playing')

  await h.m._onTrackEnded()

  assert.equal(get(currentTrack)?.trackId, 'navidrome-t2')
  assert.equal(get(playbackState), 'playing')
  const q = get(queue)
  assert.equal(q.activeIndex, 2)
  // The ended track leaves the active slot and enters the recency window.
  assert.ok(q.recentTrackIds.includes('navidrome-t1'))
})

// --- stale crossfade-arm regression (queue mutation must re-arm the target) --

test('removing the ARMED next row re-arms the crossfade target past the removal', async () => {
  const h = makeHarness()
  resetStores()
  library.set([t0, t1, t2])
  queue.set({ userQueue: ['t0', 'navidrome-t1', 'navidrome-t2'], autoQueue: [], recentTrackIds: [], activeIndex: 0 })
  setCurrentTrack(t0)
  setPlaybackState('playing')
  h.m._initialized = true

  // The playing track's arm targets the next row (t1).
  h.web.calls = []
  h.m._rearmCrossfadeTarget()
  await flush()
  assert.ok(h.web.calls.includes('prepareNext:navidrome-t1'))

  // The user removes that ARMED row — the re-arm must now target the NEW next
  // row (t2), never the removed t1 (which would autoplay at the transition
  // point and then be rescued back into the queue).
  h.web.calls = []
  const removedId = queueManager.removeFromUserQueue(1)
  assert.equal(removedId, 'navidrome-t1')
  await h.m.handleQueueRowRemoved(removedId)
  h.m._rearmCrossfadeTarget()
  await flush()

  assert.ok(h.web.calls.includes('prepareNext:navidrome-t2'))
  assert.ok(!h.web.calls.includes('prepareNext:navidrome-t1'))
})

test('removing the tail next row disarms the arm (no stale fade into a removed row)', async () => {
  const h = makeHarness()
  resetStores()
  library.set([t0, t1])
  queue.set({ userQueue: ['t0', 'navidrome-t1'], autoQueue: [], recentTrackIds: [], activeIndex: 0 })
  setCurrentTrack(t0)
  setPlaybackState('playing')
  h.m._initialized = true

  const removedId = queueManager.removeFromUserQueue(1)
  assert.equal(removedId, 'navidrome-t1')
  await h.m.handleQueueRowRemoved(removedId)
  h.web.calls = []
  h.m._rearmCrossfadeTarget()
  await flush()

  // Nothing follows — the arm must be disarmed, not left pointing at the
  // removed row.
  assert.ok(h.web.calls.includes('prepareNext:null'))
})

test('removing the active LAST row plays it out and disarms the arm', async () => {
  const h = makeHarness()
  resetStores()
  library.set([t0, t1])
  queue.set({ userQueue: ['t0', 'navidrome-t1'], autoQueue: [], recentTrackIds: [], activeIndex: 1 })
  setCurrentTrack(t1)
  setPlaybackState('playing')
  h.m._initialized = true

  const removedId = queueManager.removeFromUserQueue(1)
  assert.equal(removedId, 'navidrome-t1')
  await h.m.handleQueueRowRemoved(removedId)

  // No successor — the track plays out (no immediate skip, 2.7 parity).
  assert.equal(get(currentTrack)?.trackId, 'navidrome-t1')
  assert.equal(get(playbackState), 'playing')
  // And the arm is disarmed: nothing follows the playing track.
  h.web.calls = []
  h.m._rearmCrossfadeTarget()
  await flush()
  assert.ok(h.web.calls.includes('prepareNext:null'))
})

test('queue re-arm still runs while bg-engaged (a hidden fill must not leave the fg target stale)', async () => {
  const h = makeHarness()
  resetStores()
  library.set([t0, t1, t2])
  queue.set({ userQueue: ['t0', 'navidrome-t1', 'navidrome-t2'], autoQueue: [], recentTrackIds: [], activeIndex: 0 })
  setCurrentTrack(t0)
  setPlaybackState('playing')
  h.m._initialized = true
  h.bg.engagedValue = true

  // The armed next row (t1) is removed while backgrounded (scan-complete
  // fill re-rank) — the fg target must move to t2 so a plain-resume exit
  // never fades into the removed row.
  const removedId = queueManager.removeFromUserQueue(1)
  assert.equal(removedId, 'navidrome-t1')
  h.web.calls = []
  h.m._rearmCrossfadeTarget()
  await flush()

  assert.ok(h.web.calls.includes('prepareNext:navidrome-t2'))
  assert.ok(!h.web.calls.includes('prepareNext:navidrome-t1'))
})

test('queue-write bursts coalesce into ONE re-arm reading the final snapshot', async () => {
  const h = makeHarness()
  resetStores()
  library.set([t0, t1, t2])
  queue.set({ userQueue: ['t0', 'navidrome-t1', 'navidrome-t2'], autoQueue: [], recentTrackIds: [], activeIndex: 0 })
  setCurrentTrack(t0)
  setPlaybackState('playing')
  h.m._initialized = true

  // A single flow fires several writes (advance → advanceTo + promote +
  // replenish): remove t1 then re-add it, both in the same task. Only ONE
  // re-arm may run, reading the FINAL queue (t2 is next).
  queueManager.removeFromUserQueue(1)
  h.m._rearmCrossfadeTarget()
  queueManager.addToUserQueue('navidrome-t1')
  h.m._rearmCrossfadeTarget()
  h.web.calls = []
  await flush()

  const arms = h.web.calls.filter((c) => c.startsWith('prepareNext:'))
  assert.equal(arms.length, 1)
  assert.equal(arms[0], 'prepareNext:navidrome-t2')
})

test('a stale re-arm whose target was removed mid-resolve is dropped (the removal re-arms the new next)', async () => {
  const h = makeHarness()
  resetStores()
  library.set([t0, t1, t2])
  queue.set({ userQueue: ['t0', 'navidrome-t1', 'navidrome-t2'], autoQueue: [], recentTrackIds: [], activeIndex: 0 })
  setCurrentTrack(t0)
  h.m._initialized = true

  // Start the arm against t1, then remove t1 BEFORE the URL resolve lands —
  // the late arm must be dropped (the removal's re-arm owns the new target).
  // The index stays 1 after the removal, so this pins the ID-based check.
  h.web.calls = []
  const p = h.m._setupNextTrack()
  const removedId = queueManager.removeFromUserQueue(1)
  assert.equal(removedId, 'navidrome-t1')
  await p
  h.m._rearmCrossfadeTarget()
  await flush()

  assert.ok(!h.web.calls.includes('prepareNext:navidrome-t1'))
  assert.ok(h.web.calls.includes('prepareNext:navidrome-t2'))
})

test('the re-arm is skipped under loop-one (the arm is always cancelled there)', async () => {
  const h = makeHarness()
  resetStores()
  loopMode.set('one')
  library.set([t0, t1, t2])
  queue.set({ userQueue: ['t0', 'navidrome-t1', 'navidrome-t2'], autoQueue: [], recentTrackIds: [], activeIndex: 0 })
  setCurrentTrack(t0)
  h.m._initialized = true

  h.web.calls = []
  h.m._rearmCrossfadeTarget()
  await flush()

  // No arm may be established under loop-one.
  assert.ok(!h.web.calls.some((c) => c.startsWith('prepareNext:')))
})

test('_setupNextTrack after an active-row removal arms the highlighted row, not activeIndex + 1', async () => {
  const h = makeHarness()
  resetStores()
  library.set([t0, t1, t2])
  // t1 (playing) was removed — the highlight sits on t2 at activeIndex 0.
  queue.set({ userQueue: ['navidrome-t2'], autoQueue: [], recentTrackIds: ['navidrome-t1'], activeIndex: 0 })
  setCurrentTrack(t1)
  h.m._initialized = true

  h.web.calls = []
  await h.m._setupNextTrack()

  // The target must be the row AT activeIndex (the next playable row) — never
  // activeIndex + 1 (out of range, which would disarm and lose the fade).
  assert.ok(h.web.calls.includes('prepareNext:navidrome-t2'))
})

test('a queue drag that moves the next row re-arms onto the NEW next row', async () => {
  const h = makeHarness()
  resetStores()
  library.set([t0, t1, t2])
  queue.set({ userQueue: ['t0', 'navidrome-t1', 'navidrome-t2'], autoQueue: [], recentTrackIds: [], activeIndex: 0 })
  setCurrentTrack(t0)
  setPlaybackState('playing')
  h.m._initialized = true

  // Drag t1 to the end through the real drop path: the armed next row must
  // become t2, not the moved t1.
  queueManager.applyDragDrop('user:navidrome-t1', 3, ['t0', 'navidrome-t1', 'navidrome-t2'], [])
  assert.deepEqual(get(queue).userQueue, ['t0', 'navidrome-t2', 'navidrome-t1'], 'the drag moved t1')
  h.web.calls = []
  h.m._rearmCrossfadeTarget()
  await flush()

  assert.ok(h.web.calls.includes('prepareNext:navidrome-t2'))
  assert.ok(!h.web.calls.includes('prepareNext:navidrome-t1'))
})

// --- composition gaps (2026-09-12): move-playing-row + advance interplay ---
// No existing test composed (arm-next → drag-playing-row → natural end) or
// (tap-auto-row → promote → refill → advance) — the stale-advance bug lived
// in exactly those gaps.

test('end-of-track after moving the PLAYING row down advances to the NEW next row (stale-preload regression)', async () => {
  const h = makeHarness()
  resetStores()
  const a1: Track = { trackId: 'navidrome-a1', title: 'A1', artist: 'A', album: 'AL', duration: 300, fileType: 'mp3' }
  library.set([t0, t1, t2, a1])
  // Playing t1 at combined idx 1 — the preloaded/armed row is t2 (its OLD
  // next slot). The user drags t1 past t2 to the end of the user section.
  queue.set({ userQueue: ['t0', 'navidrome-t1', 'navidrome-t2'], autoQueue: ['navidrome-a1'], recentTrackIds: [], activeIndex: 1 })
  setCurrentTrack(t1)
  setPlaybackState('playing')
  h.m._initialized = true

  queueManager.applyDragDrop('user:navidrome-t1', 3, ['t0', 'navidrome-t1', 'navidrome-t2'], ['navidrome-a1'])
  await flush()
  const qAfterDrag = get(queue)
  assert.deepEqual(qAfterDrag.userQueue, ['t0', 'navidrome-t2', 'navidrome-t1'])
  assert.deepEqual(qAfterDrag.autoQueue, ['navidrome-a1'])
  assert.equal(qAfterDrag.activeIndex, 2) // anchor followed the dragged occurrence

  // Natural end: from the LIVE anchor the next row is the auto tail a1 —
  // never t2 ("the preloaded song in the previous position").
  await h.m._onTrackEnded()

  assert.equal(get(currentTrack)?.trackId, 'navidrome-a1')
  assert.equal(get(playbackState), 'playing')
})

test('moving the playing row re-arms the web crossfade target onto the NEW next row', async () => {
  const h = makeHarness()
  resetStores()
  const a1: Track = { trackId: 'navidrome-a1', title: 'A1', artist: 'A', album: 'AL', duration: 300, fileType: 'mp3' }
  library.set([t0, t1, t2, a1])
  queue.set({ userQueue: ['t0', 'navidrome-t1', 'navidrome-t2'], autoQueue: ['navidrome-a1'], recentTrackIds: [], activeIndex: 1 })
  setCurrentTrack(t1)
  setPlaybackState('playing')
  h.m._initialized = true

  queueManager.applyDragDrop('user:navidrome-t1', 3, ['t0', 'navidrome-t1', 'navidrome-t2'], ['navidrome-a1'])
  await flush()
  h.web.calls = []
  h.m._rearmCrossfadeTarget()
  await flush()

  // The arm must follow t1's NEW position (auto tail a1), not the stale
  // old-slot preloaded t2.
  assert.ok(h.web.calls.includes('prepareNext:navidrome-a1'))
  assert.ok(!h.web.calls.includes('prepareNext:navidrome-t2'))
})

test('a library press starts a NEW occurrence instead of jumping to a history copy (D1)', async () => {
  const h = makeHarness()
  resetStores()
  library.set([t0, t1, t2])
  // t1 was played earlier and sits in the history pile; t0 is audible.
  queue.set({ userQueue: ['navidrome-t1', 't0'], autoQueue: ['navidrome-t2'], recentTrackIds: [], activeIndex: 1 })
  setCurrentTrack(t0)
  setPlaybackState('playing')

  await h.m.playTrackById('navidrome-t1')

  const q = get(queue)
  assert.deepEqual(q.userQueue, ['navidrome-t1', 't0', 'navidrome-t1'], 'the history row stays; a new one is appended')
  assert.equal(q.activeIndex, 2, 'the press anchors its OWN row')
  assert.equal(get(currentTrack)?.trackId, 'navidrome-t1')
  assert.ok(q.recentTrackIds.includes('t0'), 'the previous audible row cools')
})

test("a library press drops the id's auto occurrence (explicit play supersedes a suggestion)", async () => {
  const h = makeHarness()
  resetStores()
  library.set([t0, t1, t2])
  queue.set({ userQueue: ['t0'], autoQueue: ['navidrome-t2', 'navidrome-t1', 'navidrome-t2'], recentTrackIds: [], activeIndex: 0 })
  setCurrentTrack(t0)
  setPlaybackState('playing')

  await h.m.playTrackById('navidrome-t1')

  const q = get(queue)
  assert.deepEqual(q.userQueue, ['t0', 'navidrome-t1'])
  assert.ok(!q.autoQueue.includes('navidrome-t1'), "the pressed id's suggestions are gone")
  // The tail is re-derived around the new anchor (2026-10-24, ordered fill):
  // the press makes t1 the queue tail, so the continuation is t2 and then the
  // recycled t0 (tier 3 admits the user-queued track). Suggestions are not
  // LOST — they are re-ordered to follow the pressed row, which is the point.
  // D6: the unique continuation is t2 then the recycled t0; with the pool
  // exhausted the tail then cycles those two to the fill target.
  assert.deepEqual([...new Set(q.autoQueue)], ['navidrome-t2', 't0'], 'the tail continues from the pressed row')
  assert.deepEqual(q.autoQueue.slice(0, 2), ['navidrome-t2', 't0'])
  assert.equal(q.activeIndex, 1)
})

test('a library press on the AUDIBLE row resumes it without cloning (D1 exemption)', async () => {
  const h = makeHarness()
  resetStores()
  library.set([t0, t1, t2])
  queue.set({ userQueue: ['t0', 'navidrome-t1'], autoQueue: [], recentTrackIds: [], activeIndex: 0 })
  setCurrentTrack(t0)
  setPlaybackState('playing')

  await h.m.playTrackById('t0')

  const q = get(queue)
  assert.deepEqual(q.userQueue, ['t0', 'navidrome-t1'], 'no new occurrence')
  assert.equal(q.activeIndex, 0)
  assert.equal(get(currentTrack)?.trackId, 't0')
})

test('crossfade reconcile uses the ARMED occurrence, not the first copy of the song', async () => {
  const h = makeHarness()
  resetStores()
  library.set([t0, t1, t2])
  // t0 plays; the next row is the USER copy of t1, and an AUTO copy of t1 sits
  // later (a tier-3 cross-section duplicate).
  queue.set({ userQueue: ['t0', 'navidrome-t1', 'navidrome-t2'], autoQueue: ['navidrome-t1'], recentTrackIds: [], activeIndex: 0 })
  setCurrentTrack(t0)
  setPlaybackState('playing')

  await h.m._setupNextTrack()
  await flush()
  assert.equal(h.m._armedTargetEntryId, 'user:navidrome-t1', 'the arm carries the row identity')

  // Mid-fade the user drags that armed row to the top (a real queue edit).
  queue.set({ userQueue: ['navidrome-t1', 't0', 'navidrome-t2'], autoQueue: ['navidrome-t1'], recentTrackIds: [], activeIndex: 1 })

  await h.m._handleCrossfadeEnd('navidrome-t1')

  // The fade played the USER occurrence at index 0. Resolving by id alone would
  // scan forward from the advanced anchor and land on the AUTO copy instead.
  const q = get(queue)
  assert.equal(q.activeIndex, 0, 'repointed to the occurrence that actually played')
  assert.equal([...q.userQueue, ...q.autoQueue][q.activeIndex], 'navidrome-t1')
  assert.equal(get(currentTrack)?.trackId, 'navidrome-t1')
  // D6 may repeat the auto copy into several rows; the point is that the
  // occurrence the fade actually played was NOT consumed from auto.
  assert.ok(q.autoQueue.includes('navidrome-t1'), 'the untouched auto copy stays queued')
})

test('auto-row promotion cools the consumed skipped prefix so the refill cannot replay it', () => {
  resetStores()
  const mk = (id: string): Track => ({ trackId: `navidrome-${id}`, title: id, artist: 'A', album: 'AL', duration: 300, fileType: 'mp3' })
  const a1 = mk('a1')
  const a2 = mk('a2')
  const a3 = mk('a3')
  // The auto-queue target is the default 50 here: the refill needs 49 slots, so the fresh pool must
  // be able to cover the whole window — otherwise tier-2 anti-starvation
  // (B4, deliberate) re-admits cooled tracks by design and there is nothing
  // to pin. 55 fresh matching tracks guarantee tier 1 fills alone.
  const fresh = Array.from({ length: 55 }, (_, i) => mk(`f${i}`))
  library.set([t0, a1, a2, a3, ...fresh])

  // user [t0], auto [a1,a2,a3], playing t0 (user head).
  queue.set({ userQueue: ['t0'], autoQueue: ['navidrome-a1', 'navidrome-a2', 'navidrome-a3'], recentTrackIds: [], activeIndex: 0 })
  setCurrentTrack(t0)
  setPlaybackState('playing')

  // The user taps auto[2] (a3) — advanceTo the combined idx + promote: a1,a2
  // are consumed unheard. A subsequent refill must NOT re-add them (they are
  // cooled now and plenty of fresh candidates exist); otherwise the "songs
  // afterward keep changing order" churn returns.
  queueManager.advanceTo(3, 't0')
  queueManager.promoteActiveTrack()
  queueManager.replenishAutoQueue()

  const qAfter = get(queue)
  assert.ok(qAfter.userQueue.includes('navidrome-a3'))
  for (const skipped of ['navidrome-a1', 'navidrome-a2']) {
    assert.ok(
      qAfter.recentTrackIds.includes(skipped),
      `${skipped} must cool down after the skipped-prefix consumption`,
    )
    assert.ok(
      !qAfter.autoQueue.includes(skipped),
      `${skipped} must not re-enter the auto queue immediately`,
    )
  }
})

test('control: promote with NO skipped prefix still promotes and refills cleanly', () => {
  resetStores()
  const a1: Track = { trackId: 'navidrome-a1', title: 'A1', artist: 'A', album: 'AL', duration: 300, fileType: 'mp3' }
  library.set([t0, t1, t2, a1])
  // a1 (auto head) is the ACTIVE track — promote consumes nothing.
  queue.set({ userQueue: ['t0'], autoQueue: ['navidrome-a1'], recentTrackIds: [], activeIndex: 1 })
  setCurrentTrack(a1)
  setPlaybackState('playing')

  queueManager.promoteActiveTrack()
  queueManager.replenishAutoQueue()

  const qAfter = get(queue)
  assert.ok(qAfter.userQueue.includes('navidrome-a1'))
  assert.ok(qAfter.autoQueue.includes('navidrome-t1') || qAfter.autoQueue.includes('navidrome-t2'))
  assert.deepEqual(qAfter.recentTrackIds, [])
})

// The loop-one bound (2026-09-20 ledger item 1): a track that starts
// successfully then dies (the truncated-stream cycle) must STOP after
// LOOP_ONE_ERROR_CYCLE_LIMIT give-ups instead of restarting forever.
// Note a successful same-track start does NOT reset the counter — resetting
// on success would make the bound unreachable for exactly this cycle.
test('loop-one bounds the restart cycle of a track that starts then errors', async () => {
  const h = makeHarness()
  resetStores()
  loopMode.set('one')
  library.set([t1])
  queue.set({ userQueue: ['navidrome-t1'], autoQueue: [], recentTrackIds: [], activeIndex: 0 })
  setCurrentTrack(t1)
  setPlaybackState('playing')

  // The fake transport models the truncated stream: every playLoaded "starts"
  // (the element plays), so the manager's success path runs, but the track
  // then errors out — the fromError end fires again and again.
  await h.m._onTrackEnded(true) // cycle 1: restart
  assert.equal(get(playbackState), 'playing')
  await h.m._onTrackEnded(true) // cycle 2: restart
  assert.equal(get(playbackState), 'playing')
  await h.m._onTrackEnded(true) // cycle 3: AT the limit → stop
  assert.equal(get(playbackState), 'stopped')
  assert.equal(get(currentTrack), null)
})

test('loop-one healthy loop is never affected by the bound (natural ends reset)', async () => {
  const h = makeHarness()
  resetStores()
  loopMode.set('one')
  library.set([t1])
  queue.set({ userQueue: ['navidrome-t1'], autoQueue: [], recentTrackIds: [], activeIndex: 0 })
  setCurrentTrack(t1)
  setPlaybackState('playing')

  // Alternate: an error cycle (restart), then a natural end (reset), repeat —
  // the bound must never trip because each natural end clears the count.
  await h.m._onTrackEnded(true)
  assert.equal(get(playbackState), 'playing')
  await h.m._onTrackEnded(false)
  assert.equal(get(playbackState), 'playing')
  await h.m._onTrackEnded(true)
  assert.equal(get(playbackState), 'playing')
  await h.m._onTrackEnded(false)
  assert.equal(get(playbackState), 'playing')
  await h.m._onTrackEnded(true)
  assert.equal(get(playbackState), 'playing')
})

test('an error advance outside loop-one is not blocked by a stale cycle count', async () => {
  const h = makeHarness()
  resetStores()
  library.set([t1, t2])
  queue.set({ userQueue: ['navidrome-t1', 'navidrome-t2'], autoQueue: [], recentTrackIds: [], activeIndex: 0 })

  // First track dies with error (cycle counts), the advance moves to t2 —
  // a different track, so the next error cycle starts fresh and advances.
  await h.m._onTrackEnded(true)
  assert.equal(get(currentTrack)?.trackId, 'navidrome-t2')
  assert.equal(get(playbackState), 'playing')
})

// --- the hand-order intent × the queue-row tap (2026-10-24e) --------------
// The intent's lifetime is decided by the queue state (rule change, replaced
// or emptied tail) EXCEPT for the one thing data cannot see: the user picking
// a position. The library press pinned that; a queue-row TAP is the other
// anchor-moving path, and it goes through `playTrackAt` — the path this pins.
test('picking a queue row ends a hand-ordered auto tail', async () => {
  const h = makeHarness()
  resetStores()
  const mk = (id: string, n: number): Track => ({
    trackId: id, title: id, artist: 'A', album: 'AL', duration: 300, fileType: 'mp3',
    createdAt: Date.parse(`2023-0${n}-01T00:00:00Z`),
  })
  const ts = [mk('a1', 1), mk('a2', 2), mk('a3', 3), mk('a4', 4), mk('a5', 5), mk('a6', 6)]
  try {
    library.set(ts)
    autoQueueSort.set(sortOf('added', true)) // Added ↑ = a1 … a6
    queue.set({ userQueue: ['a1'], autoQueue: ['a2', 'a3', 'a4', 'a5', 'a6'], recentTrackIds: [], activeIndex: 0 })
    setCurrentTrack(ts[0])
    setPlaybackState('playing')

    // A hand order: drag a6 up to the second auto slot → a1 | a2, a6, a3, a4, a5.
    queueManager.applyDragDrop('auto:a6', 2, ['a1'], ['a2', 'a3', 'a4', 'a5', 'a6'])
    assert.deepEqual(get(queue).autoQueue, ['a2', 'a6', 'a3', 'a4', 'a5'], 'the drop hand-ordered the tail')

    // The user taps the a2 row (combined index 1) — "play this now".
    await h.m.playTrackAt(1)
    // The post-load success path promotes the picked row out of auto.
    queueManager.promoteActiveTrack()
    queueManager.replenishAutoQueue()

    const q = get(queue)
    assert.deepEqual(q.userQueue, ['a1', 'a2'], 'the tap anchors its own row')
    // The tap ENDS the hand order, so the tail is the Added ↑ continuation from
    // a2: a3, a4, a5, a6, then the tier-3 recycle of the user row a1 (B4).
    // Keeping the drag would have continued the hand order instead (a6 first) —
    // asserted as the negative result below.
    assert.deepEqual(q.autoQueue.slice(0, 5), ['a3', 'a4', 'a5', 'a6', 'a1'], 'the sorted continuation wins')
    assert.deepEqual([...new Set(q.autoQueue)], ['a3', 'a4', 'a5', 'a6', 'a1'], 'the tail is exactly the continuation, cycled (D6)')
    assert.notEqual(q.autoQueue[0], 'a6', 'the hand-ordered tail must not survive a tap')
  } finally {
    autoQueueSort.set(sortOf(null, true))
  }
})

// ── Confirmed-offline advance (2026-12-11) ──────────────────────────────────
// "Playable offline" is download OR completed preload (the shared
// `playableOfflineIds`), the SAME rule a manual press resolves through. The
// skip must never walk past a row the user could have heard, and it must be
// unchanged while the connection is up.

/** Minimal Cache Storage stub: the offline bucket answers only its synthetic
 *  `/__offline/<trackId>` keys, the preload bucket answers everything when
 *  `preload` is on (its keys are credential-bearing stream URLs). */
function stubCaches(opts: { offline?: string[]; preload?: boolean }): () => void {
  const offlineKeys = new Set((opts.offline ?? []).map((id) => `http://localhost/__offline/${encodeURIComponent(id)}`))
  const open = async (name: string) => ({
    async match(url: string) {
      const hit = name === 'mmdrome-offline-v1'
        ? offlineKeys.has(url)
        : name === 'mmdrome-preload-cache' && opts.preload === true
      if (!hit) return undefined
      return { bodyUsed: false, async blob() { return new Blob(['audio-bytes']) } }
    },
  })
  const holder = globalThis as unknown as { caches?: unknown }
  const previous = holder.caches
  holder.caches = { open }
  return () => {
    if (previous === undefined) delete holder.caches
    else holder.caches = previous
  }
}

const t3: Track = { trackId: 'navidrome-t3', title: 'T3', artist: 'A', album: 'AL', duration: 300, fileType: 'mp3' }
const t4: Track = { trackId: 'navidrome-t4', title: 'T4', artist: 'A', album: 'AL', duration: 300, fileType: 'mp3' }

function downloadedRow(trackId: string) {
  return {
    trackId, state: 'ready' as const, title: trackId, artist: 'A', album: 'AL', duration: 300,
    variant: 'raw' as const, serverBaseKey: 'base', bytes: 4096, attempts: 0, addedAt: 1,
  }
}

test('confirmed offline: the natural end PLAYS a preloaded row instead of skipping it', async () => {
  const restore = stubCaches({ preload: true })
  try {
    const h = makeHarness()
    resetStores()
    __setNetworkStatus({ isOnline: false })
    offlineRows.set({})
    preloadEntries.set({ 'navidrome-t2': { state: 'cached', progress: 1 } })
    library.set([t0, t1, t3, t2])
    queue.set({
      userQueue: ['navidrome-t1', 'navidrome-t3', 'navidrome-t2'],
      autoQueue: [], recentTrackIds: [], activeIndex: 0,
    })
    setCurrentTrack(t1)
    setPlaybackState('playing')

    await h.m._onTrackEnded()
    await flush()

    const q = get(queue)
    assert.equal(get(currentTrack)?.trackId, 'navidrome-t2', 'the completed preload was not skipped')
    assert.equal(get(playbackState), 'playing')
    assert.equal([...q.userQueue, ...q.autoQueue][q.activeIndex], 'navidrome-t2')
    assert.match(String(h.am.activeElement.src), /^blob:/, 'it played the preloaded bytes, not a stream')
    assert.match(get(offlineNotice) ?? '', /Skipped 1 song/)
  } finally {
    restore()
    preloadEntries.set({})
    offlineRows.set({})
    offlineNotice.set(null)
    __setNetworkStatus({ isOnline: true })
  }
})

test('confirmed offline: the natural end lands on a DOWNLOADED row (durable bytes)', async () => {
  const restore = stubCaches({ offline: ['navidrome-t4'] })
  try {
    const h = makeHarness()
    resetStores()
    __setNetworkStatus({ isOnline: false })
    preloadEntries.set({})
    offlineRows.set({ 'navidrome-t4': downloadedRow('navidrome-t4') })
    library.set([t0, t1, t3, t4])
    queue.set({
      userQueue: ['navidrome-t1', 'navidrome-t3', 'navidrome-t4'],
      autoQueue: [], recentTrackIds: [], activeIndex: 0,
    })
    setCurrentTrack(t1)
    setPlaybackState('playing')

    await h.m._onTrackEnded()
    await flush()

    const q = get(queue)
    assert.equal(get(currentTrack)?.trackId, 'navidrome-t4', 'the download was not skipped')
    assert.equal([...q.userQueue, ...q.autoQueue][q.activeIndex], 'navidrome-t4')
    assert.match(String(h.am.activeElement.src), /^blob:/, 'it played the stored bytes')
  } finally {
    restore()
    preloadEntries.set({})
    offlineRows.set({})
    offlineNotice.set(null)
    __setNetworkStatus({ isOnline: true })
  }
})

test('online: the natural end takes the very next row even with no local bytes (unchanged)', async () => {
  const h = makeHarness()
  resetStores()
  __setNetworkStatus({ isOnline: true })
  preloadEntries.set({})
  offlineRows.set({})
  library.set([t0, t1, t3, t2])
  queue.set({
    userQueue: ['navidrome-t1', 'navidrome-t3', 'navidrome-t2'],
    autoQueue: [], recentTrackIds: [], activeIndex: 0,
  })
  setCurrentTrack(t1)
  setPlaybackState('playing')

  await h.m._onTrackEnded()
  await flush()

  const q = get(queue)
  assert.equal(get(currentTrack)?.trackId, 'navidrome-t3', 'no offline skip while online')
  assert.equal([...q.userQueue, ...q.autoQueue][q.activeIndex], 'navidrome-t3')
  assert.equal(get(offlineNotice), null, 'no skip notice online')
  assert.doesNotMatch(String(h.am.activeElement.src), /^blob:/, 'it streamed, exactly as before')
})

// ── When the web crossfade may be armed ────────────────────────────────────

function armHarness() {
  const h = makeHarness()
  resetStores()
  library.set([t0, t1, t2])
  queue.set({ userQueue: ['t0', 'navidrome-t1', 'navidrome-t2'], autoQueue: [], recentTrackIds: [], activeIndex: 0 })
  setCurrentTrack(t0)
  setPlaybackState('playing')
  h.m._initialized = true
  h.web.calls = []
  return h
}

test('an end-of-track sleep is never faded over, and the arm returns when it is off', async () => {
  const h = armHarness()
  h.stm.armed = true
  await h.m._setupNextTrack()
  assert.deepEqual(h.web.calls, ['cancelNext'])
  h.stm.armed = false
  await h.m._setupNextTrack()
  assert.equal(h.web.calls.at(-1), 'prepareNext:navidrome-t1')
})

test('offline no fade is armed into a song that is only a stream', async () => {
  const h = armHarness()
  try {
    __setNetworkStatus({ isOnline: false })
    // Availability is unknown here, so the row may be tried; its bytes are not
    // on the device, so it must not be faded into.
    await h.m._setupNextTrack()
    assert.ok(!h.web.calls.some((c) => c.startsWith('prepareNext:navidrome')))
  } finally {
    __setNetworkStatus({ isOnline: true })
  }
})

test('of two overlapping arms only the newest lands', async () => {
  const h = armHarness()
  await Promise.all([h.m._setupNextTrack(), h.m._setupNextTrack()])
  assert.equal(h.web.calls.filter((c) => c.startsWith('prepareNext:')).length, 1)
})
