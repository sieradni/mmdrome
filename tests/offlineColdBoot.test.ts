// Pins the COLD OFFLINE BOOT orchestration (2026-12-12).
//
// The live `preloadEntries` store is fed by engine/preloader EVENTS, so a cold
// start (or a webview reload onto a running engine) has it EMPTY while bytes
// sit on disk. The boot probe is what makes "playable offline" true from the
// first press, and the queue floor is what stops a restored queue from being a
// list of streams that cannot open.
//
// What a future change can silently break:
//  1. the probe must read BOTH storage shapes (downloads and preload) and must
//     answer UNKNOWN (never "empty") when it cannot read;
//  2. the floor must NOT run online, and must NOT run on an unknown probe;
//  3. nothing playable = an empty queue plus ONE notice, never a silent blank.

import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { get } from 'svelte/store'
import { queue, library } from '../src/stores/appState'
import { offlineNotice, offlineRows } from '../src/stores/offlineDownloads'
import { emitPreloadEvent, preloadEntries } from '../src/stores/loadStatus'
import {
  adoptStoredDownloads,
  disproveLocalPlayability,
  disprovedOfflineIds,
  probedOfflineIds,
  playableOfflineIds,
  proveLocalPlayability,
  setProbedOfflineIds,
} from '../src/lib/offlineAvailability'
import { applyOfflineQueueFloorAtBoot, primeOfflineAvailability } from '../src/lib/offlineManager'
import type { OfflineRow } from '../src/lib/offline/types'
import { __setNetworkStatus } from '../src/lib/networkMode'

/** Minimal Cache Storage: two named buckets answering their own entry URLs. */
function stubCaches(buckets: Record<string, string[]>): () => void {
  const open = async (name: string) => {
    const urls = buckets[name] ?? []
    return {
      async keys() {
        return urls.map((url) => ({ url }))
      },
      async match(request: string | { url: string }) {
        const url = typeof request === 'string' ? request : request.url
        return urls.includes(url) ? { bodyUsed: false, async blob() { return new Blob(['audio']) } } : undefined
      },
    }
  }
  const holder = globalThis as unknown as { caches?: unknown }
  const previous = holder.caches
  holder.caches = { open, keys: async () => Object.keys(buckets), delete: async () => true }
  return () => {
    if (previous === undefined) delete holder.caches
    else holder.caches = previous
  }
}

function readyRow(trackId: string): OfflineRow {
  return { trackId, state: 'ready', title: trackId, artist: '', album: '', duration: 1, variant: 'raw', serverBaseKey: 'srv', attempts: 0, addedAt: 0 }
}

function seedQueue(userQueue: string[], autoQueue: string[] = [], activeIndex = 0): void {
  queue.set({ userQueue, autoQueue, recentTrackIds: [], activeIndex })
}

beforeEach(() => {
  offlineRows.set({})
  preloadEntries.set({})
  // `null` = not probed yet (the module's real cold-start state).
  probedOfflineIds.set(null)
  library.set([])
  queue.set({ userQueue: [], autoQueue: [], recentTrackIds: [], activeIndex: -1 })
  offlineNotice.set(null)
  __setNetworkStatus({ isOnline: true })
})

test('the boot probe adopts download AND preload bytes, so a press is not refused', async () => {
  const restore = stubCaches({
    'mmdrome-offline-v1': ['http://localhost/__offline/navidrome-s1'],
    'mmdrome-preload-cache': [
      'https://srv.test/rest/stream.view?u=u&id=s2',
      'https://srv.test/rest/stream.view?u=u&id=s3&format=opus',
    ],
  })
  try {
    const known = await primeOfflineAvailability()
    assert.equal(known, true, 'a readable scan is a known answer')
    const playable = get(playableOfflineIds)
    assert.equal(playable.has('navidrome-s1'), true, 'a durable download')
    assert.equal(playable.has('navidrome-s2'), true, 'a preloaded row with an EMPTY live store')
    assert.equal(playable.has('navidrome-s3'), true, 'a cached transcode variant is still the song')
    assert.equal(playable.has('navidrome-s4'), false, 'nothing is invented')
  } finally {
    restore()
  }
})

test('cold offline boot trims the restored queue to playable rows (anchor by occurrence)', async () => {
  const restore = stubCaches({
    'mmdrome-offline-v1': [],
    'mmdrome-preload-cache': ['https://srv.test/rest/stream.view?id=s2'],
  })
  try {
    __setNetworkStatus({ isOnline: false })
    seedQueue(['navidrome-s1', 'navidrome-s2', 'navidrome-s3'], ['navidrome-s4'], 2)
    await primeOfflineAvailability()
    const result = applyOfflineQueueFloorAtBoot()

    assert.deepEqual(result, { removed: 3, remaining: 1 })
    assert.deepEqual(get(queue).userQueue, ['navidrome-s2'])
    assert.deepEqual(get(queue).autoQueue, [])
    assert.equal(get(queue).activeIndex, 0, 'the surviving row is the anchor')
    assert.equal(get(offlineNotice), null, 'a trimmed queue with something left needs no alarm')
  } finally {
    restore()
  }
})

test('cold offline boot with nothing playable empties the queue and says so ONCE', async () => {
  const restore = stubCaches({ 'mmdrome-offline-v1': [], 'mmdrome-preload-cache': [] })
  try {
    __setNetworkStatus({ isOnline: false })
    seedQueue(['navidrome-s1'], ['navidrome-s2'], 0)
    await primeOfflineAvailability()
    const result = applyOfflineQueueFloorAtBoot()

    assert.deepEqual(result, { removed: 2, remaining: 0 })
    assert.deepEqual(get(queue).userQueue, [])
    assert.deepEqual(get(queue).autoQueue, [])
    assert.equal(get(queue).activeIndex, -1)
    assert.match(String(get(offlineNotice)), /nothing on this device is downloaded/)
  } finally {
    restore()
  }
})

test('an already-empty restored queue gets no alarm', async () => {
  const restore = stubCaches({ 'mmdrome-offline-v1': [], 'mmdrome-preload-cache': [] })
  try {
    __setNetworkStatus({ isOnline: false })
    seedQueue([], [], -1)
    await primeOfflineAvailability()
    assert.deepEqual(applyOfflineQueueFloorAtBoot(), { removed: 0, remaining: 0 })
    // Nothing was lost, so nothing is announced (the idle player already says
    // "Queue is empty"); a notice here would read as data loss.
    assert.equal(get(offlineNotice), null)
  } finally {
    restore()
  }
})

test('the floor NEVER runs online — the restored queue is the listening log', async () => {
  const restore = stubCaches({ 'mmdrome-offline-v1': [], 'mmdrome-preload-cache': [] })
  try {
    __setNetworkStatus({ isOnline: true })
    seedQueue(['navidrome-s1', 'navidrome-s2'], [], 0)
    await primeOfflineAvailability()
    assert.equal(applyOfflineQueueFloorAtBoot(), null)
    assert.deepEqual(get(queue).userQueue, ['navidrome-s1', 'navidrome-s2'])
    assert.equal(get(offlineNotice), null)
  } finally {
    restore()
  }
})

test('an UNKNOWN native probe (older build) leaves the restored queue alone', async () => {
  __setNetworkStatus({ isOnline: false })
  seedQueue(['navidrome-s1', 'navidrome-s2'], [], 0)
  const known = await primeOfflineAvailability({
    isNative: () => true,
    // The bridge method is absent in an older build, or the read failed:
    // UNKNOWN is not "nothing is cached".
    readNativeCached: async () => null,
  })
  assert.equal(known, false)
  assert.equal(applyOfflineQueueFloorAtBoot(), null)
  assert.deepEqual(get(queue).userQueue, ['navidrome-s1', 'navidrome-s2'], 'never trim on a guess')
  assert.equal(get(offlineNotice), null)
})

test('a native probe that answers trims like the web one', async () => {
  __setNetworkStatus({ isOnline: false })
  seedQueue(['navidrome-s1', 'navidrome-s2'], [], 1)
  const known = await primeOfflineAvailability({
    isNative: () => true,
    // The engine still holds s2's file in memory after a webview reload.
    readNativeCached: async () => ['navidrome-s2'],
  })
  assert.equal(known, true)
  assert.equal(get(playableOfflineIds).has('navidrome-s2'), true)
  assert.deepEqual(applyOfflineQueueFloorAtBoot(), { removed: 1, remaining: 1 })
  assert.deepEqual(get(queue).userQueue, ['navidrome-s2'])
})

test('a web browser without Cache Storage is a KNOWN empty answer', async () => {
  const holder = globalThis as unknown as { caches?: unknown }
  const previous = holder.caches
  delete holder.caches
  try {
    __setNetworkStatus({ isOnline: false })
    seedQueue(['navidrome-s1'], [], 0)
    const known = await primeOfflineAvailability()
    assert.equal(known, true)
    assert.deepEqual(applyOfflineQueueFloorAtBoot(), { removed: 1, remaining: 0 })
  } finally {
    if (previous === undefined) delete holder.caches
    else holder.caches = previous
  }
})

test('an UNREADABLE Cache Storage is UNKNOWN — no trim, no false "nothing downloaded"', async () => {
  const holder = globalThis as unknown as { caches?: unknown }
  const previous = holder.caches
  // A quota/security blip: the API exists, the read fails.
  holder.caches = {
    open: async () => {
      throw new Error('QuotaExceededError')
    },
    keys: async () => ['mmdrome-offline-v1'],
  }
  try {
    __setNetworkStatus({ isOnline: false })
    seedQueue(['navidrome-s1', 'navidrome-s2'], [], 0)
    const known = await primeOfflineAvailability()
    assert.equal(known, false, 'a failed read is not evidence that the files were deleted')
    assert.equal(applyOfflineQueueFloorAtBoot(), null)
    assert.deepEqual(
      get(queue).userQueue,
      ['navidrome-s1', 'navidrome-s2'],
      'the restored queue is left alone rather than wiped',
    )
    assert.equal(get(offlineNotice), null, 'and no false claim that nothing is downloaded')
  } finally {
    if (previous === undefined) delete holder.caches
    else holder.caches = previous
  }
})

test('an evicted preload drops its boot claim (the predicate follows the bytes)', async () => {
  const restore = stubCaches({
    'mmdrome-offline-v1': [],
    'mmdrome-preload-cache': ['https://srv.test/rest/stream.view?id=s2'],
  })
  try {
    await primeOfflineAvailability()
    assert.equal(get(playableOfflineIds).has('navidrome-s2'), true, 'the probe proved the bytes')

    // The preloader fills the row, then the FIFO trim / cleanup / transcode
    // sweep deletes it. The boot evidence must go with the bytes, or a press
    // is attempted against a URL with nothing behind it.
    emitPreloadEvent({ type: 'done', trackId: 'navidrome-s2' })
    emitPreloadEvent({ type: 'evict', trackId: 'navidrome-s2' })
    assert.equal(get(playableOfflineIds).has('navidrome-s2'), false, 'evicted means not playable any more')

    // A re-fetch in flight KEEPS the claim: the bytes may still be there, and a
    // false refusal is the worse error.
    setProbedOfflineIds(['navidrome-s3'])
    emitPreloadEvent({ type: 'done', trackId: 'navidrome-s3' })
    emitPreloadEvent({ type: 'start', trackId: 'navidrome-s3' })
    assert.equal(get(playableOfflineIds).has('navidrome-s3'), true, 'a fetching row is not a gone row')
  } finally {
    restore()
  }
})

test('a DOWNLOADED song stays playable when its preload copy is evicted', () => {
  // Every song that plays is preloaded first and evicted afterwards. Dropping
  // the claim of a download here is what dimmed the songs the user had saved.
  setProbedOfflineIds(['navidrome-d1'])
  offlineRows.set({ 'navidrome-d1': readyRow('navidrome-d1') })
  emitPreloadEvent({ type: 'done', trackId: 'navidrome-d1' })
  emitPreloadEvent({ type: 'evict', trackId: 'navidrome-d1' })
  assert.equal(get(playableOfflineIds).has('navidrome-d1'), true)

  emitPreloadEvent({ type: 'done', trackId: 'navidrome-d1' })
  emitPreloadEvent({ type: 'reset' })
  assert.equal(get(playableOfflineIds).has('navidrome-d1'), true, 'nor by a sweep')
})

test('the device listing adds to a known probe, and never to an unknown one', () => {
  adoptStoredDownloads(['navidrome-d1'])
  assert.equal(get(probedOfflineIds), null, 'unknown stays unknown')
  setProbedOfflineIds(['navidrome-d2'])
  disproveLocalPlayability('navidrome-d3')
  adoptStoredDownloads(['navidrome-d1', 'navidrome-d3'])
  assert.deepEqual([...get(playableOfflineIds)].sort(), ['navidrome-d1', 'navidrome-d2'])
  disprovedOfflineIds.set(new Set())
})

test('a disproof beats every claim, and only a COMPLETED download clears it', async () => {
  const restore = stubCaches({
    'mmdrome-offline-v1': [],
    'mmdrome-preload-cache': [],
  })
  try {
    setProbedOfflineIds(['navidrome-guess', 'navidrome-live'])
    emitPreloadEvent({ type: 'done', trackId: 'navidrome-live' })

    // EVIDENCE BEATS EVERY CLAIM (2026-12-12i): a failed load disproves the
    // boot probe AND a live cached preload. Letting either keep its claim is
    // what made a dead row cost a -1009, a pause and a skip on every pass.
    disproveLocalPlayability('navidrome-guess')
    disproveLocalPlayability('navidrome-live')

    assert.equal(get(playableOfflineIds).has('navidrome-guess'), false, 'the probed claim is gone')
    assert.equal(
      get(playableOfflineIds).has('navidrome-live'),
      false,
      'a cached preload is disproven too — a failed load is evidence',
    )

    // The ONE event that makes a row true again: its bytes landed.
    proveLocalPlayability('navidrome-live')
    assert.equal(
      get(playableOfflineIds).has('navidrome-live'),
      true,
      'a completed download clears the disproof',
    )
    assert.equal(
      get(playableOfflineIds).has('navidrome-guess'),
      false,
      'and only for the row that completed',
    )
  } finally {
    restore()
    probedOfflineIds.set(null)
    disprovedOfflineIds.set(new Set())
  }
})
