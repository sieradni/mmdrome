// Pins the NATIVE RELAUNCH contract (2026-12-13).
//
// The boot availability probe used to depend on the loader's IN-MEMORY cache
// map, so a real iOS PROCESS relaunch (not just a webview reload) saw no
// evidence that a preloaded track's file was on disk — and the queue floor then
// trimmed a row the device could actually play. The native side keeps that
// evidence now: `PreloadIndex` (BackgroundAudioCore) validates a durable
// cache-key → file index at launch, and `TrackFileLoader.cachedTrackIds()`
// rehydrates the cache from it (pinned by `PreloadIndexTests.swift` in CI).
//
// THIS test pins the JS half across a relaunch: it throws away every bit of
// session state between boots, the way a cold start does, and checks what the
// app concludes from the bridge's answer:
//  1. a preloaded-only track is STILL known-playable and stays in the queue;
//  2. an index row whose file was deleted is trimmed, never claimed;
//  3. an UNREADABLE index is UNKNOWN — no trim and no false notice;
//  4. durable downloads survive the same relaunch (both storage shapes).

import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { get } from 'svelte/store'
import { queue, library } from '../src/stores/appState'
import { offlineNotice, offlineRows } from '../src/stores/offlineDownloads'
import { preloadEntries } from '../src/stores/loadStatus'
import { probedOfflineIds, playableOfflineIds } from '../src/lib/offlineAvailability'
import { applyOfflineQueueFloorAtBoot, primeOfflineAvailability } from '../src/lib/offlineManager'
import { __setNetworkStatus } from '../src/lib/networkMode'

const MINIMUM_BYTES = 4096

/**
 * The device's durable state, as the Swift loader sees it.
 *
 * `index` is the durable preload index (cache key → file name); `null` models
 * an index file that EXISTS but cannot be read. `files` are the rolling-cache
 * audio files; `downloads` are the durable user downloads.
 */
class NativeDisk {
  index: Map<string, string> | null = new Map()
  files = new Map<string, number>()
  downloads = new Map<string, number>()

  /** A completed preload: the loader stores the file AND records the row. */
  storePreload(trackId: string, variant: string, bytes: number): void {
    const key = `${trackId}|${variant}`
    const file = `f-${key}`
    this.files.set(file, bytes)
    if (this.index) this.index.set(key, file)
  }

  /** A user download promoted into Application Support. */
  storeDownload(trackId: string, bytes: number): void {
    this.downloads.set(trackId, bytes)
  }

  /**
   * `TrackFileLoader.restorePreloadIndex()`: drop every row whose file is
   * missing or too small, AND the row itself (a stale row is never trusted
   * twice). Runs at every launch, before the bridge answers anything.
   */
  prune(): void {
    if (!this.index) return
    for (const [key, file] of [...this.index]) {
      if ((this.files.get(file) ?? 0) < MINIMUM_BYTES) this.index.delete(key)
    }
  }

  /** `getCachedTrackIds`: ids, or undefined for the UNKNOWN answer. */
  cachedTrackIds(): string[] | undefined {
    if (this.index === null) return undefined
    const ids = new Set<string>()
    for (const [key, file] of this.index) {
      if ((this.files.get(file) ?? 0) >= MINIMUM_BYTES) {
        ids.add(key.slice(0, key.lastIndexOf('|')))
      }
    }
    for (const [trackId, bytes] of this.downloads) {
      if (bytes >= MINIMUM_BYTES) ids.add(trackId)
    }
    return [...ids].sort()
  }
}

/** One boot's probe against the native bridge. */
async function nativeBoot(disk: NativeDisk): Promise<boolean> {
  return primeOfflineAvailability({
    isNative: () => true,
    readNativeCached: async () => disk.cachedTrackIds() ?? null,
  })
}

/**
 * A process relaunch: the OS killed the app, so every session-only store is
 * gone and the queue comes back from Dexie exactly as the last session left it.
 * The disk is untouched.
 */
function relaunch(disk: NativeDisk, restored: { userQueue: string[]; autoQueue: string[]; activeIndex: number }): void {
  probedOfflineIds.set(null)
  preloadEntries.set({})
  offlineRows.set({})
  library.set([])
  offlineNotice.set(null)
  // The durable index is re-validated at launch, before any probe.
  disk.prune()
  queue.set({ ...restored, recentTrackIds: [] })
  __setNetworkStatus({ isOnline: false })
}

beforeEach(() => {
  probedOfflineIds.set(null)
  preloadEntries.set({})
  offlineRows.set({})
  library.set([])
  offlineNotice.set(null)
  queue.set({ userQueue: [], autoQueue: [], recentTrackIds: [], activeIndex: -1 })
  __setNetworkStatus({ isOnline: true })
})

test('a PRELOADED-ONLY track survives a native relaunch and stays playable', async () => {
  const disk = new NativeDisk()
  disk.storePreload('navidrome-s2', 'raw', 90_000)

  relaunch(disk, { userQueue: ['navidrome-s2', 'navidrome-s3'], autoQueue: [], activeIndex: 0 })

  const known = await nativeBoot(disk)
  assert.equal(known, true, 'the durable index answers, so the boot has evidence')
  assert.equal(get(playableOfflineIds).has('navidrome-s2'), true, 'the preloaded row is playable after a relaunch')

  // The row stays; only the track with no bytes anywhere is trimmed.
  assert.deepEqual(applyOfflineQueueFloorAtBoot(), { removed: 1, remaining: 1 })
  assert.deepEqual(get(queue).userQueue, ['navidrome-s2'])
  assert.equal(get(queue).activeIndex, 0, 'the surviving row is the anchor')
  assert.equal(get(offlineNotice), null)
})

test('an index row whose FILE was deleted is trimmed, never claimed', async () => {
  const disk = new NativeDisk()
  disk.storePreload('navidrome-s2', 'raw', 90_000)
  // The OS purged the file (or a cleanup deleted it) — the row still names it.
  disk.files.clear()

  relaunch(disk, { userQueue: ['navidrome-s2'], autoQueue: [], activeIndex: 0 })

  const known = await nativeBoot(disk)
  assert.equal(known, true, 'the index itself is readable — the answer is a KNOWN empty set')
  assert.equal(get(playableOfflineIds).has('navidrome-s2'), false, 'no bytes, no playable claim')
  assert.equal(disk.index?.has('navidrome-s2|raw'), false, 'the stale row is dropped with the file')

  assert.deepEqual(applyOfflineQueueFloorAtBoot(), { removed: 1, remaining: 0 })
  assert.deepEqual(get(queue).userQueue, [])
  assert.match(String(get(offlineNotice)), /nothing on this device is downloaded/)
})

test('a zero-length / undersized file is dropped at launch instead of claimed', async () => {
  const disk = new NativeDisk()
  disk.storePreload('navidrome-s2', 'raw', 0)
  disk.storePreload('navidrome-s3', 'raw', MINIMUM_BYTES - 1)

  relaunch(disk, { userQueue: ['navidrome-s2', 'navidrome-s3'], autoQueue: [], activeIndex: 0 })

  await nativeBoot(disk)
  assert.equal(get(playableOfflineIds).has('navidrome-s2'), false)
  assert.equal(get(playableOfflineIds).has('navidrome-s3'), false)
  assert.equal(disk.index?.size, 0, 'both rows are dropped with their unusable files')
  assert.deepEqual(applyOfflineQueueFloorAtBoot(), { removed: 2, remaining: 0 })
})

test('an UNREADABLE index is UNKNOWN — no trim and no false notice', async () => {
  const disk = new NativeDisk()
  disk.storePreload('navidrome-s2', 'raw', 90_000)
  disk.index = null // the file exists but cannot be read or decoded

  relaunch(disk, { userQueue: ['navidrome-s2', 'navidrome-s3'], autoQueue: [], activeIndex: 0 })

  const known = await nativeBoot(disk)
  assert.equal(known, false, 'an unreadable index cannot prove anything')
  assert.equal(applyOfflineQueueFloorAtBoot(), null)
  assert.deepEqual(
    get(queue).userQueue,
    ['navidrome-s2', 'navidrome-s3'],
    'the restored queue is left alone rather than wiped',
  )
  assert.equal(get(offlineNotice), null, 'and the app does not claim nothing is downloaded')
})

test('durable DOWNLOADS survive the same relaunch alongside a preload', async () => {
  const disk = new NativeDisk()
  disk.storeDownload('navidrome-s4', 123_456)
  disk.storePreload('navidrome-s2', 'mp3@64', 90_000)

  relaunch(disk, { userQueue: ['navidrome-s2', 'navidrome-s4', 'navidrome-s5'], autoQueue: [], activeIndex: 2 })

  const known = await nativeBoot(disk)
  assert.equal(known, true)
  const playable = get(playableOfflineIds)
  assert.equal(playable.has('navidrome-s2'), true, 'a preloaded track (transcode variant) survives')
  assert.equal(playable.has('navidrome-s4'), true, 'a downloaded track survives')
  assert.equal(playable.has('navidrome-s5'), false)

  assert.deepEqual(applyOfflineQueueFloorAtBoot(), { removed: 1, remaining: 2 })
  assert.deepEqual(get(queue).userQueue, ['navidrome-s2', 'navidrome-s4'])
  // The audible row (s5) lost its bytes, so the anchor lands on the FIRST
  // surviving row — never on a row that cannot play.
  assert.equal(get(queue).activeIndex, 0)
})
