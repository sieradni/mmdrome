// Pins the OFFLINE DOWNLOAD policy core (2026-12-07). The invariants a future
// change can silently break:
//  1. a selection never duplicates and never re-enqueues a ready/active row;
//  2. capacity is decided BEFORE bytes move, with an honest refusal;
//  3. only a CONFIRMED offline signal may skip queue rows, and skips are
//     bounded by the queue;
//  4. reconcile KEEPS bytes (ready → stale, stale → ready on return) — a
//     library refresh must never delete a user download.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  applyOfflineEvent,
  capacityDecision,
  estimateSelectionBytes,
  formatBytes,
  nextQueued,
  offlineReadyCount,
  offlineReservedBytes,
  offlineUsedBytes,
  planDownloadSelection,
  planLocalCacheProbe,
  planOfflineAdvance,
  planOfflineQueueFloor,
  planResumeFailed,
  trackIdFromOfflineCacheKey,
  trackIdFromStreamCacheKey,
  reconcileOfflineRows,
  reconcileStoredFiles,
  OFFLINE_AUTO_RETRY_MAX_ATTEMPTS,
  FALLBACK_TRACK_BYTES,
  type DownloadPlan,
} from '../src/lib/offline/offlineCore'
import type { OfflineRow, OfflineTrackRequest } from '../src/lib/offline/types'

function row(trackId: string, overrides: Partial<OfflineRow> = {}): OfflineRow {
  return {
    trackId,
    state: 'ready',
    title: trackId,
    artist: 'artist',
    album: 'album',
    duration: 200,
    variant: 'raw',
    serverBaseKey: 'https://srv|user',
    bytes: 1000,
    attempts: 0,
    addedAt: 1,
    ...overrides,
  }
}

function track(trackId: string, size?: number): OfflineTrackRequest {
  return { trackId, title: trackId, artist: 'artist', album: 'album', duration: 200, size }
}

test('capacityDecision: ok below 90 %, warn at 90 %, refuse past the cap', () => {
  assert.equal(capacityDecision(0, 100, 1000), 'ok')
  assert.equal(capacityDecision(800, 99, 1000), 'ok')
  assert.equal(capacityDecision(800, 100, 1000), 'warn')
  assert.equal(capacityDecision(900, 101, 1000), 'refuse')
  // A zero/absent limit is "unlimited" — the user explicitly raised it.
  assert.equal(capacityDecision(10 ** 12, 10 ** 12, 0), 'ok')
})

test('estimateSelectionBytes uses the server size when known, else the fallback', () => {
  assert.equal(estimateSelectionBytes([track('a', 2000), track('b')]), 2000 + FALLBACK_TRACK_BYTES)
})

test('offlineUsedBytes/offlineReadyCount count ready + stale bytes only', () => {
  const rows = [
    row('a', { bytes: 100 }),
    row('b', { state: 'stale', bytes: 50 }),
    row('c', { state: 'queued', bytes: 999 }),
    row('d', { state: 'failed', bytes: 999 }),
  ]
  assert.equal(offlineUsedBytes(rows), 150)
  assert.equal(offlineReadyCount(rows), 1)
})

test('offlineReservedBytes counts queued/in-flight estimates, not just stored bytes', () => {
  const rows = [
    row('ready', { bytes: 100 }),
    row('stale', { state: 'stale', bytes: 50 }),
    row('queued', { state: 'queued', bytes: 0, expectedBytes: 700 }),
    row('downloading', { state: 'downloading', expectedBytes: 300 }),
    row('unknown', { state: 'queued' }),
    row('failed', { state: 'failed', bytes: 999, expectedBytes: 999 }),
  ]
  // 100 + 50 stored, 700 + 300 reserved, + the fallback for a row without a size.
  assert.equal(offlineReservedBytes(rows), 100 + 50 + 700 + 300 + FALLBACK_TRACK_BYTES)
  // Displayed usage stays what is actually on disk.
  assert.equal(offlineUsedBytes(rows), 150)
})

test('two selections that each fit the cap are REFUSED together (the reservation is cumulative)', () => {
  const limit = 1000
  const queued = row('a', { state: 'queued', expectedBytes: 600 })
  const second = row('b', { state: 'queued', expectedBytes: 600 })
  // Stored bytes alone would say "ok" twice — the reservation is what refuses.
  assert.equal(capacityDecision(offlineUsedBytes([queued]), 600, limit), 'ok')
  assert.equal(capacityDecision(offlineReservedBytes([queued]), 600, limit), 'refuse')
  assert.equal(capacityDecision(offlineReservedBytes([queued]), 300, limit), 'warn')
  const total = offlineReservedBytes([queued, second])
  assert.equal(total, 1200)
  assert.equal(capacityDecision(total, 0, limit), 'refuse')
})

test('planDownloadSelection records the announced size for the capacity reservation', () => {
  const plan = planDownloadSelection(new Map(), [track('sized', 4096), track('unsized')], 'base', 1)
  assert.equal(plan.toAdd.find((r) => r.trackId === 'sized')?.expectedBytes, 4096)
  assert.equal(plan.toAdd.find((r) => r.trackId === 'unsized')?.expectedBytes, undefined)
})

test('planResumeFailed re-queues failed rows, bounded by the attempt count', () => {
  const rows = [
    row('drop', { state: 'failed', attempts: 1, lastError: 'network' }),
    row('past-cap', { state: 'failed', attempts: OFFLINE_AUTO_RETRY_MAX_ATTEMPTS, lastError: 'boom' }),
    row('ready'),
    row('queued', { state: 'queued' }),
  ]
  const resumed = planResumeFailed(rows)
  assert.deepEqual(resumed.map((r) => r.trackId), ['drop'])
  assert.equal(resumed[0].state, 'queued')
  assert.equal(resumed[0].lastError, undefined)
  assert.equal(resumed[0].attempts, 1, 'attempt history survives, so the retry stays bounded')
  assert.deepEqual(planResumeFailed([]), [])
})

test('planDownloadSelection skips duplicates, ready and active rows, retries failed', () => {
  const existing = new Map<string, OfflineRow>([
    ['ready', row('ready')],
    ['queued', row('queued', { state: 'queued' })],
    ['downloading', row('downloading', { state: 'downloading' })],
    ['failed', row('failed', { state: 'failed', attempts: 2 })],
    ['stale', row('stale', { state: 'stale' })],
  ])
  const plan: DownloadPlan = planDownloadSelection(
    existing,
    [track('new'), track('ready'), track('queued'), track('downloading'), track('failed'), track('stale'), track('new')],
    'base',
    5000,
  )
  assert.deepEqual(plan.toAdd.map((r) => r.trackId), ['new', 'failed'])
  assert.deepEqual(plan.alreadyPresent.sort(), ['downloading', 'queued', 'ready', 'stale'].sort())
  const retried = plan.toAdd.find((r) => r.trackId === 'failed')!
  assert.equal(retried.state, 'queued')
  assert.equal(retried.attempts, 2, 'attempt history survives a retry')
  assert.equal(plan.toAdd[0].addedAt, 5000)
  assert.equal(plan.toAdd[0].variant, 'raw')
})

test('nextQueued returns the oldest queued row, ignoring other states', () => {
  const rows = [
    row('newer', { state: 'queued', addedAt: 20 }),
    row('older', { state: 'queued', addedAt: 10 }),
    row('active', { state: 'downloading', addedAt: 1 }),
  ]
  assert.equal(nextQueued(rows)?.trackId, 'older')
  assert.equal(nextQueued([row('done')]), null)
})

test('applyOfflineEvent: start/done/failed transitions, unknown ids are no-ops', () => {
  const rows: Record<string, OfflineRow> = { a: row('a', { state: 'queued', addedAt: 10 }) }
  const started = applyOfflineEvent(rows, 'a', { type: 'start' }, 20)
  assert.equal(started.a.state, 'downloading')
  assert.notEqual(started, rows)

  const done = applyOfflineEvent(started, 'a', { type: 'done', bytes: 4096 }, 30)
  assert.equal(done.a.state, 'ready')
  assert.equal(done.a.bytes, 4096)
  assert.equal(done.a.attempts, 0)
  assert.equal(done.a.completedAt, 30)
  assert.equal(done.a.verifiedAt, 30)

  const failed = applyOfflineEvent(done, 'a', { type: 'failed', error: 'network' }, 40)
  assert.equal(failed.a.state, 'failed')
  assert.equal(failed.a.attempts, 1)
  assert.equal(failed.a.lastError, 'network')
  assert.equal(failed.a.bytes, 4096, 'a failed transfer keeps the previous byte record')

  // Same object on a no-op → Svelte subscribers do not re-render.
  assert.equal(applyOfflineEvent(done, 'missing', { type: 'done', bytes: 1 }, 50), done)
  assert.equal(applyOfflineEvent(done, 'a', { type: 'done', bytes: 4096 }, 60), done)
  assert.equal(applyOfflineEvent(done, 'a', { type: 'progress', bytes: 9 }, 60), done)
})

test('applyOfflineEvent: a duplicate native failure is idempotent, but a real retry increments', () => {
  const queued: Record<string, OfflineRow> = { a: row('a', { state: 'queued' }) }
  const started = applyOfflineEvent(queued, 'a', { type: 'start' }, 20)
  const failed = applyOfflineEvent(started, 'a', { type: 'failed', error: ' network ' }, 30)
  assert.equal(failed.a.attempts, 1)

  // Native emits `failed` and then rejects the download promise with the same
  // verdict. The second application must not count that physical failure twice.
  const duplicate = applyOfflineEvent(failed, 'a', { type: 'failed', error: 'network' }, 40)
  assert.equal(duplicate, failed)
  assert.equal(duplicate.a.attempts, 1)

  // A real retry starts a new transfer, clears the old error, and fails again.
  const retryStarted = applyOfflineEvent(duplicate, 'a', { type: 'start' }, 50)
  assert.equal(retryStarted.a.state, 'downloading')
  assert.equal(retryStarted.a.lastError, undefined)
  const secondFailure = applyOfflineEvent(retryStarted, 'a', { type: 'failed', error: 'network' }, 60)
  assert.equal(secondFailure.a.attempts, 2, 'a genuine retry still consumes another attempt')
})

test('planOfflineAdvance: online never skips, offline skips to the next available row', () => {
  const combined = ['a', 'b', 'c', 'd']
  const available = new Set(['c'])
  assert.deepEqual(planOfflineAdvance(combined, 0, available, false), { index: 0, skipped: 0 })
  assert.deepEqual(planOfflineAdvance(combined, 0, available, true), { index: 2, skipped: 2 })
  // A downloaded head plays as-is.
  assert.deepEqual(planOfflineAdvance(combined, 2, available, true), { index: 2, skipped: 0 })
  // Nothing available → -1 (a clean stop, never an endless retry).
  assert.deepEqual(planOfflineAdvance(combined, 0, new Set(), true), { index: -1, skipped: 4 })
  // Out of range is a no-op.
  assert.deepEqual(planOfflineAdvance(combined, 4, available, true), { index: -1, skipped: 0 })
})

test('reconcileOfflineRows marks missing tracks stale after the grace window and revives them', () => {
  const rows = [
    row('kept', { addedAt: 0 }),
    row('gone', { addedAt: 0 }),
    row('fresh', { addedAt: 100_000 }),
  ]
  const libraryIds = new Set(['kept', 'fresh', 'brand-new'])
  const first = reconcileOfflineRows(rows, libraryIds, 150_000, 60_000)
  assert.equal(first.changed, true)
  assert.equal(first.rows.find((r) => r.trackId === 'gone')?.state, 'stale')
  // A just-added row inside the grace window is not marked stale yet.
  assert.equal(first.rows.find((r) => r.trackId === 'fresh')?.state, 'ready')

  const revived = reconcileOfflineRows(
    first.rows.map((r) => (r.trackId === 'gone' ? { ...r, state: 'stale' as const } : r)),
    new Set(['kept', 'gone', 'fresh']),
    10_000,
  )
  assert.equal(revived.changed, true)
  assert.equal(revived.rows.find((r) => r.trackId === 'gone')?.state, 'ready')

  const unchanged = reconcileOfflineRows([row('kept', { addedAt: 0 })], new Set(['kept']), 10_000)
  assert.equal(unchanged.changed, false)
})

test('formatBytes is human and never invents precision', () => {
  assert.equal(formatBytes(0), '0 MB')
  assert.equal(formatBytes(900), '900 B')
  assert.equal(formatBytes(1536), '1.5 KB')
  assert.equal(formatBytes(5 * 1024 * 1024), '5.0 MB')
  assert.equal(formatBytes(2 * 1024 * 1024 * 1024), '2.0 GB')
})

// ── Cold offline boot (2026-12-12) ─────────────────────────────────────────
// A restored queue must not be a list of streams that cannot open, and a press
// on a track whose bytes are on the device must never be refused.

test('planOfflineQueueFloor keeps playable occurrences and drops the rest', () => {
  const available = new Set(['a', 'c'])
  const floor = planOfflineQueueFloor(['a', 'b', 'c'], ['d'], 0, available)
  assert.deepEqual(floor.userQueue, ['a', 'c'])
  assert.deepEqual(floor.autoQueue, [])
  assert.equal(floor.removed, 2)
  assert.equal(floor.activeIndex, 0, 'the audible row survives at its own spot')
})

test('planOfflineQueueFloor maps the anchor by OCCURRENCE, not by id', () => {
  // The audible row is the SECOND copy of 'a'; the first copy also survives.
  const available = new Set(['a', 'b'])
  const floor = planOfflineQueueFloor(['a', 'x', 'a'], ['b'], 2, available)
  assert.deepEqual(floor.userQueue, ['a', 'a'])
  assert.deepEqual(floor.autoQueue, ['b'])
  assert.equal(floor.activeIndex, 1, 'the second surviving occurrence, not the first')
})

test('planOfflineQueueFloor lands on the first playable row when the audible one is gone', () => {
  const floor = planOfflineQueueFloor(['x', 'b', 'y'], ['c'], 0, new Set(['b', 'c']))
  assert.deepEqual(floor.userQueue, ['b'])
  assert.deepEqual(floor.autoQueue, ['c'])
  assert.equal(floor.activeIndex, 0)
})

test('planOfflineQueueFloor empties a queue with nothing playable (-1, honest count)', () => {
  const floor = planOfflineQueueFloor(['x', 'y'], ['z'], 1, new Set())
  assert.deepEqual(floor.userQueue, [])
  assert.deepEqual(floor.autoQueue, [])
  assert.equal(floor.activeIndex, -1)
  assert.equal(floor.removed, 3)
  // An already-empty queue is untouched.
  assert.deepEqual(planOfflineQueueFloor([], [], -1, new Set()), {
    userQueue: [], autoQueue: [], activeIndex: -1, removed: 0,
  })
})

test('the cache probe reads the track id out of both storage shapes', () => {
  assert.equal(
    trackIdFromStreamCacheKey('https://srv.test/rest/stream.view?u=u&p=p&v=1.16.1&c=mmdrome&id=s42'),
    'navidrome-s42',
  )
  // Transcode params must not hide the id (any cached variant is the song).
  assert.equal(
    trackIdFromStreamCacheKey('https://srv.test/rest/stream.view?id=s42&format=opus&maxBitRate=128'),
    'navidrome-s42',
  )
  // An already-prefixed id is not doubled.
  assert.equal(trackIdFromStreamCacheKey('https://srv.test/rest/stream.view?id=navidrome-s42'), 'navidrome-s42')
  // Not audio / no id / malformed → null (never guessed).
  assert.equal(trackIdFromStreamCacheKey('https://srv.test/rest/ping.view?id=s42'), null)
  assert.equal(trackIdFromStreamCacheKey('https://srv.test/rest/stream.view'), null)
  assert.equal(trackIdFromStreamCacheKey('not a url'), null)

  assert.equal(trackIdFromOfflineCacheKey('http://localhost/__offline/navidrome-s42'), 'navidrome-s42')
  assert.equal(
    trackIdFromOfflineCacheKey('http://localhost/__offline/' + encodeURIComponent('navidrome-a b')),
    'navidrome-a b',
  )
  assert.equal(trackIdFromOfflineCacheKey('http://localhost/__offline/'), null)
  assert.equal(trackIdFromOfflineCacheKey('http://localhost/other/navidrome-s42'), null)
})

test('planLocalCacheProbe dedupes downloads first and ignores unrelated keys', () => {
  const ids = planLocalCacheProbe({
    offline: ['http://localhost/__offline/navidrome-s1', 'http://localhost/__offline/navidrome-s2'],
    preload: [
      'https://srv.test/rest/stream.view?id=s2',
      'https://srv.test/rest/stream.view?id=s3',
      'https://srv.test/rest/stream.view?id=s3&format=mp3&maxBitRate=64',
      'https://srv.test/rest/getCoverArt.view?id=al-1',
      'garbage',
    ],
  })
  assert.deepEqual(ids, ['navidrome-s1', 'navidrome-s2', 'navidrome-s3'])
})

test('the device listing settles rows both ways: a lost file fails, a found one is ready again', () => {
  const rows = [
    row('kept'),
    row('lost'),
    row('found', { state: 'failed', attempts: 2, lastError: 'gone', bytes: undefined }),
    row('broken', { state: 'failed', attempts: 1, lastError: 'HTTP 500' }),
    row('waiting', { state: 'queued' }),
    row('foreign', { state: 'stale' }),
  ]
  const changed = reconcileStoredFiles(rows, [
    { trackId: 'kept', bytes: 1000 },
    { trackId: 'found', bytes: 4321 },
    { trackId: 'foreign', bytes: 1 },
  ])
  assert.deepEqual(changed.map((r) => [r.trackId, r.state]), [['lost', 'failed'], ['found', 'ready']])
  assert.equal(changed[1].bytes, 4321)
  assert.equal(changed[1].attempts, 0)
  assert.equal(changed[1].lastError, undefined)
})
