/**
 * Durable retry for the Navidrome feedback mirror (rating + loved, 2026-12-12).
 *
 * WHY: with `ratingSource: 'navidrome'` (and with `syncToNavidrome` in webdav
 * mode) a rating/loved edit IS a server write. The old code fired it and
 * swallowed any failure in an empty `catch`: offline the row was written
 * `synced`, the edit never reached the server, and nothing ever retried it — so
 * the rating silently disappeared at the next load. That is the one offline
 * gap the 2026-12-12 playback audit could not close by making playback honest.
 *
 * THE RULE: a server write that cannot run NOW is QUEUED, never dropped. One
 * row per track (`pendingServerFeedback`, PK `trackId`) holds the newest
 * values — a rating drag that ends on 40 ships 40, not a pile of intermediate
 * steps. The queue is drained:
 *   - at boot (leftovers from a session that ended offline),
 *   - the MOMENT the connection returns (`networkStatusStore` edge),
 *   - and never while the connection is confirmed down, no server is
 *     configured, or the credentials are parked.
 * A row is deleted as the server accepts it; a row the server cannot express
 * (a WebDAV-only track has no Navidrome id) is dropped rather than retried
 * forever. A SUCCESSFUL live write clears the track's row too: an online edit
 * that lands later must beat a stale queued value.
 *
 * One write path: `writeNavidromeFeedback` is what both the live commit and
 * the flush call, so the two can never disagree about what "rating + loved"
 * means on the wire (the same rule as D6 for the local commit).
 */

import { get } from 'svelte/store'
import { navidromeConnection } from '../stores/appState'
import { offlineNotice } from '../stores/offlineDownloads'
import { authBaseKey, credentialsHealthy } from './authHealth'
import {
  deletePendingServerFeedback,
  deletePendingServerFeedbackIfUnchanged,
  getAllPendingServerFeedback,
  putPendingServerFeedback,
  type PendingServerFeedbackRow,
} from './db'
import {
  getCachedConfig,
  setNavidromeRating,
  setNavidromeStarred,
  type NavidromeConfig,
} from './navidromeApi'
import { isConfirmedOffline, networkStatusStore } from './networkMode'

/** The one line the user sees when an edit is held for later. It never promises
 *  a RECONNECT: the same hold covers a server 500 and parked credentials, where
 *  a reconnection is not the missing piece. */
export const SERVER_FEEDBACK_NOTICE = 'Saved on this device — it will sync when the server is reachable.'

export type ServerWriteOutcome = 'ok' | 'failed'
/** A flush step can also decide the row is not expressible on the server. */
type RowOutcome = ServerWriteOutcome | 'skipped'

/** Strips the navidrome- prefix; null for a WebDAV-backed track (no server id). */
export function navSongId(trackId: string): string | null {
  return trackId.startsWith('navidrome-') ? trackId.replace(/^navidrome-/, '') : null
}

type FeedbackWriter = (
  config: NavidromeConfig,
  songId: string,
  rating: number,
  loved: boolean,
  prevRating: number,
) => Promise<ServerWriteOutcome>

let writeOverride: FeedbackWriter | null = null

/** Test seam (the `__setScannerDeps` precedent): swap the ONE server write.
 *  Call with null to restore. */
export function __setServerFeedbackWriterForTests(fn: FeedbackWriter | null): void {
  writeOverride = fn
}

/**
 * The ONE Navidrome feedback write: star/unstar, then the 1–5 rating.
 *
 * Rating 0 removes the rating — pushed only when a prior rating is actually
 * being cleared (`prevRating > 0`), so an unrated track receiving a ♥ keeps its
 * server state. A failure is RETURNED, not thrown: the caller decides whether it
 * is a retry (queue it) or a real refusal (credentials parked).
 */
export async function writeNavidromeFeedback(
  config: NavidromeConfig,
  songId: string,
  rating: number,
  loved: boolean,
  prevRating: number,
): Promise<ServerWriteOutcome> {
  if (writeOverride) return writeOverride(config, songId, rating, loved, prevRating)
  try {
    await setNavidromeStarred(config, [songId], loved)
    if (rating > 0) {
      // Subsonic uses a 1–5 integer star scale; fold local 0–100 onto it.
      const star = Math.min(5, Math.max(1, Math.round(rating / 20)))
      await setNavidromeRating(config, songId, star)
    } else if (prevRating > 0) {
      await setNavidromeRating(config, songId, 0)
    }
    return 'ok'
  } catch {
    return 'failed'
  }
}

/**
 * Hold this edit for the next flush. Fire-and-forget by contract (the UI commit
 * is synchronous and optimistic); a failed write of the QUEUE itself degrades to
 * "lost if the app is killed now", and says so in the console instead of
 * becoming an unhandled rejection.
 */
export function queueServerFeedback(entry: {
  trackId: string
  rating: number
  loved: boolean
  prevRating: number
}): void {
  const row: PendingServerFeedbackRow = { ...entry, queuedAt: Date.now() }
  void putPendingServerFeedback(row).catch((err) => {
    console.warn('[feedback] pending server write not saved:', err)
  })
  offlineNotice.set(SERVER_FEEDBACK_NOTICE)
}

/** Drop this track's held edit — the server already has newer values. */
export async function clearQueuedServerFeedback(trackId: string): Promise<void> {
  try {
    await deletePendingServerFeedback(trackId)
  } catch {
    // The flush would re-send it; one duplicate write of the same value is
    // harmless, and a failed delete must not fail the commit that succeeded.
  }
}

export interface ServerFeedbackFlushResult {
  /** Rows the server accepted. */
  pushed: number
  /** Rows still queued after this pass (null when the pass could not run). */
  remaining: number | null
  state: 'done' | 'failed' | 'deferred'
}

export interface ServerFeedbackFlushOptions {
  /** Test seam: the rows to drain (default: read the table). */
  rows?: PendingServerFeedbackRow[]
  /** Test seam: the per-row write (default: `writeNavidromeFeedback`). */
  push?: (row: PendingServerFeedbackRow) => Promise<RowOutcome>
  /** Test seam: delete a delivered row (default: conditional on `queuedAt`). */
  remove?: (row: PendingServerFeedbackRow) => Promise<void>
}

async function pushQueuedRow(row: PendingServerFeedbackRow): Promise<RowOutcome> {
  const config = getCachedConfig()
  if (!config) return 'failed'
  const songId = navSongId(row.trackId)
  if (!songId) return 'skipped'
  return writeNavidromeFeedback(config, songId, row.rating, row.loved, row.prevRating)
}

/**
 * Drain the queue oldest-first. Stops at the FIRST failure and keeps the rest:
 * a second attempt against a server that just refused is a retry storm, and
 * the remaining rows are exactly what the next connection edge flushes.
 */
let flushing = false

export async function flushPendingServerFeedback(
  opts: ServerFeedbackFlushOptions = {},
): Promise<ServerFeedbackFlushResult> {
  // While the connection is confirmed down there is nothing to attempt — the
  // rows wait (they are already durable) and the network edge calls back in.
  if (isConfirmedOffline()) return { pushed: 0, remaining: null, state: 'deferred' }
  // No server yet (a rating pressed before the first connect, or a boot whose
  // config has not been restored): the rows WAIT — that is the whole point of
  // the queue. `navidromeConnection` calls back in once a connect succeeds.
  const config = getCachedConfig()
  if (!config) return { pushed: 0, remaining: null, state: 'deferred' }
  // Parked credentials: a flush would be the exact retry storm authHealth
  // exists to stop. A successful connect clears the park and calls back in.
  if (!credentialsHealthy(authBaseKey(config.baseUrl, config.username))) {
    return { pushed: 0, remaining: null, state: 'deferred' }
  }
  // One pass at a time: the boot pass, the network edge and the connect edge can
  // all fire within a second of each other, and a second pass would re-send the
  // row the first one still has in flight.
  if (flushing) return { pushed: 0, remaining: null, state: 'deferred' }

  flushing = true
  try {
    const rows = opts.rows ?? (await getAllPendingServerFeedback())
    if (rows.length === 0) return { pushed: 0, remaining: 0, state: 'done' }

    const push = opts.push ?? pushQueuedRow
    const remove = opts.remove ?? ((r: PendingServerFeedbackRow) =>
      deletePendingServerFeedbackIfUnchanged(r.trackId, r.queuedAt))
    let pushed = 0
    let remaining = rows.length
    for (const row of rows) {
      const outcome = await push(row)
      if (outcome === 'failed') return { pushed, remaining, state: 'failed' }
      // Delivered OR not expressible on the server: the row is done either way.
      // (A WebDAV-only track that reached the queue by a stale binding must not
      // retry forever.) The delete is CONDITIONAL on the timestamp: a newer edit
      // for the same track queued during the write must survive.
      await remove(row)
      if (outcome === 'ok') pushed += 1
      remaining -= 1
    }
    if (pushed > 0 && get(offlineNotice) === SERVER_FEEDBACK_NOTICE) offlineNotice.set(null)
    return { pushed, remaining: 0, state: 'done' }
  } finally {
    flushing = false
  }
}

let started = false

/**
 * Boot wiring (App.svelte, after `initNetworkMode`): flush leftovers once, then
 * on every offline → online edge for the rest of the session. One subscription
 * per process — the module is a singleton, never per component.
 */
export function initServerFeedbackFlush(): void {
  if (started) return
  started = true
  let wasOffline = isConfirmedOffline()
  networkStatusStore.subscribe(() => {
    const offline = isConfirmedOffline()
    const cameBack = wasOffline && !offline
    wasOffline = offline
    if (cameBack) void flushPendingServerFeedback()
  })
  // THE trigger that makes the queue drain in the ordinary case (2026-12-12
  // review): the boot pass runs BEFORE the saved server config is restored, so
  // it defers — and an online relaunch has no offline → online edge to wait for.
  // A successful connect is both the moment the config exists AND the moment
  // parked credentials are cleared, so it is the one signal that covers both.
  let wasConnected = false
  navidromeConnection.subscribe((state) => {
    const connected = !!state.connected
    const justConnected = connected && !wasConnected
    wasConnected = connected
    if (justConnected) void flushPendingServerFeedback()
  })
  // Boot leftovers: the previous session may have ended with the link down.
  void flushPendingServerFeedback()
}
