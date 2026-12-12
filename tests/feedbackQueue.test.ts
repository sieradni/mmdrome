// Pins the COMMIT half of the durable server-feedback retry (2026-12-12).
//
// `commitFeedback` is the one UI commit path for rating/loved. In navidrome mode
// (and in webdav mode with `syncToNavidrome`) it also writes the SERVER. The
// rule this file protects: a server write that cannot run now is QUEUED with
// the newest values, and a write that SUCCEEDS clears any older queued value
// for that track — otherwise the flush could ship a rating the user already
// replaced.

import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { get } from 'svelte/store'
import { metadataCache, settings, type Track } from '../src/stores/appState'
import { commitFeedback } from '../src/lib/feedbackService'
import { db, deletePendingServerFeedbackIfUnchanged, type PendingServerFeedbackRow } from '../src/lib/db'
import { offlineNotice } from '../src/stores/offlineDownloads'
import { setCachedConfig } from '../src/lib/navidromeApi'
import { SERVER_FEEDBACK_NOTICE, __setServerFeedbackWriterForTests } from '../src/lib/serverFeedbackFlush'

// No IndexedDB under Node — capture the writes instead. Every Dexie table
// instance SHARES one prototype, so `put` is stubbed ONCE and the row shape
// decides which store it belongs to (a second assignment would silently
// replace the first and route queued rows into the metadata sink).
const queued: PendingServerFeedbackRow[] = []
const queuedDeletes: string[] = []
const storedRows = new Map<string, PendingServerFeedbackRow>()
Object.getPrototypeOf(db.localMetadata).put = (async (row: unknown) => {
  if (row && typeof row === 'object' && 'queuedAt' in row) {
    queued.push(row as PendingServerFeedbackRow)
  }
}) as never
Object.getPrototypeOf(db.localMetadata).delete = (async (key: unknown) => {
  if (typeof key === 'string') {
    queuedDeletes.push(key)
    storedRows.delete(key)
  }
}) as never
Object.getPrototypeOf(db.localMetadata).get = (async (key: unknown) =>
  typeof key === 'string' ? storedRows.get(key) : undefined) as never
// The conditional delete runs inside one transaction; the stub just runs it.
;(db as unknown as { transaction: unknown }).transaction = async (
  _mode: string,
  _table: unknown,
  cb: () => Promise<void>,
) => {
  await cb()
}

function queuedRow(trackId: string, rating: number, queuedAt: number): PendingServerFeedbackRow {
  return { trackId, rating, loved: false, prevRating: 0, queuedAt }
}

const track: Track = {
  trackId: 'navidrome-t1',
  title: 'T',
  artist: 'A',
  album: 'Al',
  duration: 120,
  fileType: 'mp3',
}

/** `pushToNavidrome` is deliberately fire-and-forget from the sync commit. */
function settle(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0))
}

beforeEach(() => {
  queued.length = 0
  queuedDeletes.length = 0
  storedRows.clear()
  offlineNotice.set(null)
  metadataCache.set(new Map())
  setCachedConfig({ baseUrl: 'https://srv.example', username: 'u', password: 'p' })
  __setServerFeedbackWriterForTests(null)
})

test('navidrome mode: a failed server write is queued with the newest values and one honest line', async () => {
  settings.set({ ratingSource: 'navidrome' })
  __setServerFeedbackWriterForTests(async () => 'failed')

  commitFeedback(track, 40, true)
  await settle()

  assert.equal(queued.length, 1)
  assert.deepEqual(
    { trackId: queued[0].trackId, rating: queued[0].rating, loved: queued[0].loved },
    { trackId: 'navidrome-t1', rating: 40, loved: true },
  )
  assert.equal(get(offlineNotice), SERVER_FEEDBACK_NOTICE)
})

test('navidrome mode: a successful server write clears the stale queued value for that track', async () => {
  settings.set({ ratingSource: 'navidrome' })
  __setServerFeedbackWriterForTests(async () => 'ok')

  commitFeedback(track, 60, false)
  await settle()

  assert.equal(queued.length, 0, 'nothing to retry')
  assert.deepEqual(queuedDeletes, ['navidrome-t1'], 'an older queued value must not overwrite this edit')
})

test('webdav mode with the mirror on: the same rule applies to the Navidrome mirror', async () => {
  settings.set({ ratingSource: 'webdav', syncToNavidrome: true })
  __setServerFeedbackWriterForTests(async () => 'failed')

  commitFeedback(track, 20, false)
  await settle()

  assert.equal(queued.length, 1, 'the file tag push and the server retry are independent')
  assert.equal(queued[0].rating, 20)
})

test('a delivered row is deleted only when it is STILL the row that was sent', async () => {
  storedRows.set('navidrome-t1', queuedRow('navidrome-t1', 40, 1))
  await deletePendingServerFeedbackIfUnchanged('navidrome-t1', 1)
  assert.equal(storedRows.has('navidrome-t1'), false, 'the delivered row leaves the queue')

  // The user dragged the slider again while the write was in flight.
  storedRows.set('navidrome-t1', queuedRow('navidrome-t1', 80, 2))
  await deletePendingServerFeedbackIfUnchanged('navidrome-t1', 1)
  assert.equal(
    storedRows.get('navidrome-t1')?.rating,
    80,
    'a NEWER edit for the same track survives the earlier row\'s success',
  )
})

test('a running retry writes what the queue holds (prevRating decides a CLEAR)', async () => {
  settings.set({ ratingSource: 'navidrome' })
  const seen: Array<{ rating: number; prevRating: number }> = []
  __setServerFeedbackWriterForTests(async (_c, _id, rating, _loved, prevRating) => {
    seen.push({ rating, prevRating })
    return 'failed'
  })

  // The user clears an existing 80 while offline: the queued row must remember
  // the prior value, or the flush cannot tell a CLEAR from a no-op.
  commitFeedback(track, 0, false)
  await settle()

  assert.deepEqual(seen, [{ rating: 0, prevRating: 0 }], 'the cached row had no rating to clear')
  assert.equal(queued.length, 1)
  assert.equal(queued[0].rating, 0)
})
