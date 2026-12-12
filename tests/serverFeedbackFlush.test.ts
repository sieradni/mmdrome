// Pins the durable retry for the Navidrome feedback mirror (2026-12-12).
//
// The bug this closes: with `ratingSource: 'navidrome'` a rating/loved edit is
// a SERVER write, and the old path swallowed a failure in an empty `catch` —
// offline the row was written `synced`, the edit never reached the server, and
// nothing retried it. What a future change can silently break:
//  1. an edit that cannot be written now is QUEUED, and the queue drains
//     oldest-first, deleting each row the server accepts;
//  2. a failure STOPS the pass and keeps the remaining rows (no retry storm);
//  3. nothing is attempted while the connection is confirmed down, no server is
//     configured, or the credentials are parked (authHealth's rule);
//  4. a row the server cannot express (a WebDAV-only track) is dropped, not
//     retried forever.

import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { get } from 'svelte/store'
import type { PendingServerFeedbackRow } from '../src/lib/db'
import { offlineNotice } from '../src/stores/offlineDownloads'
import { __setNetworkStatus } from '../src/lib/networkMode'
import { __resetAuthHealthForTests, authBaseKey, recordAuthOutcome } from '../src/lib/authHealth'
import { setCachedConfig } from '../src/lib/navidromeApi'
import { SERVER_FEEDBACK_NOTICE, flushPendingServerFeedback } from '../src/lib/serverFeedbackFlush'

const BASE = 'https://srv.example'
const USER = 'u'

function row(trackId: string, rating: number, loved = false, prevRating = 0): PendingServerFeedbackRow {
  return { trackId, rating, loved, prevRating, queuedAt: 1 }
}

beforeEach(() => {
  __resetAuthHealthForTests()
  __setNetworkStatus({ isOnline: true })
  offlineNotice.set(null)
  setCachedConfig({ baseUrl: BASE, username: USER, password: 'p' })
})

test('flush delivers queued edits oldest-first, deletes each delivered row and clears the notice', async () => {
  const rows = [row('navidrome-a', 40), row('navidrome-b', 0, true)]
  const pushed: string[] = []
  const removed: string[] = []
  offlineNotice.set(SERVER_FEEDBACK_NOTICE)

  const result = await flushPendingServerFeedback({
    rows,
    push: async (r) => {
      pushed.push(r.trackId)
      return 'ok'
    },
    remove: async (r) => {
      removed.push(r.trackId)
    },
  })

  assert.deepEqual(pushed, ['navidrome-a', 'navidrome-b'], 'queue order is arrival order')
  assert.deepEqual(removed, ['navidrome-a', 'navidrome-b'], 'a delivered row leaves the queue')
  assert.deepEqual(result, { pushed: 2, remaining: 0, state: 'done' })
  assert.equal(get(offlineNotice), null, 'the "will sync" line goes away once it has synced')
})

test('a failed write STOPS the pass and keeps the remaining rows for the next edge', async () => {
  const rows = [row('navidrome-a', 40), row('navidrome-b', 80), row('navidrome-c', 20)]
  const attempted: string[] = []
  const removed: string[] = []

  const result = await flushPendingServerFeedback({
    rows,
    push: async (r) => {
      attempted.push(r.trackId)
      return r.trackId === 'navidrome-b' ? 'failed' : 'ok'
    },
    remove: async (r) => {
      removed.push(r.trackId)
    },
  })

  assert.deepEqual(attempted, ['navidrome-a', 'navidrome-b'], 'the pass stops at the failure')
  assert.deepEqual(removed, ['navidrome-a'], 'the delivered row is gone; the failed one is kept')
  assert.deepEqual(result, { pushed: 1, remaining: 2, state: 'failed' })
})

test('nothing is attempted while the connection is confirmed down', async () => {
  __setNetworkStatus({ isOnline: false })
  let attempts = 0
  const result = await flushPendingServerFeedback({
    rows: [row('navidrome-a', 40)],
    push: async () => {
      attempts += 1
      return 'ok'
    },
  })
  assert.equal(attempts, 0, 'the rows are durable — they wait')
  assert.deepEqual(result, { pushed: 0, remaining: null, state: 'deferred' })
})

test('parked credentials defer the pass instead of storming a server that rejected them', async () => {
  recordAuthOutcome(authBaseKey(BASE, USER), 40, 'Wrong username or password')
  let attempts = 0
  const result = await flushPendingServerFeedback({
    rows: [row('navidrome-a', 40)],
    push: async () => {
      attempts += 1
      return 'ok'
    },
  })
  assert.equal(attempts, 0)
  assert.equal(result.state, 'deferred')
})

test('a row the server cannot express (WebDAV-only track) is dropped, not retried forever', async () => {
  const removed: string[] = []
  const result = await flushPendingServerFeedback({
    rows: [row('webdav-x', 40)],
    push: async () => 'skipped',
    remove: async (r) => {
      removed.push(r.trackId)
    },
  })
  assert.deepEqual(removed, ['webdav-x'])
  assert.deepEqual(result, { pushed: 0, remaining: 0, state: 'done' })
})

test('a pass DEFERRED for a missing server config runs as soon as the config exists', async () => {
  // THE review finding this closes: the boot pass runs before the saved config
  // is restored, and an ONLINE relaunch has no offline → online edge to wait
  // for. The rows must WAIT for the config, not be dropped.
  setCachedConfig(null)
  const pushed: string[] = []
  const opts = () => ({
    rows: [row('navidrome-a', 40)],
    push: async (r: PendingServerFeedbackRow) => {
      pushed.push(r.trackId)
      return 'ok' as const
    },
    remove: async () => {},
  })

  const first = await flushPendingServerFeedback(opts())
  assert.equal(first.state, 'deferred')
  assert.deepEqual(pushed, [], 'nothing is attempted without a server')

  setCachedConfig({ baseUrl: BASE, username: USER, password: 'p' })
  const second = await flushPendingServerFeedback(opts())
  assert.equal(second.state, 'done')
  assert.deepEqual(pushed, ['navidrome-a'], 'the held edit is sent once the server is known')
})

test('an empty queue is a cheap no-op (no config read can fail the boot)', async () => {
  const result = await flushPendingServerFeedback({ rows: [] })
  assert.deepEqual(result, { pushed: 0, remaining: 0, state: 'done' })
})
