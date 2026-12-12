import { get } from 'svelte/store'
import { settings, metadataCache, updateMetadata } from '../stores/appState'
import type { Track } from '../stores/appState'
import type { LocalMetadataStore } from '../lib/db'
import { getAllMetadata } from '../lib/db'
import { getCachedConfig, setNavidromeRating, setNavidromeStarred } from './navidromeApi'
import { credentialsHealthy, authBaseKey } from './authHealth'
import { getCachedLfmSession } from './lastfmAuth'
import { scrobbleFlushEngine } from './scrobbleFlush'
import { loveSignalsOf, planLoveChange, resolveLovePolicy, type LoveChangePlan } from './scrobbleLove'
import {
  clearQueuedServerFeedback,
  navSongId,
  queueServerFeedback,
  writeNavidromeFeedback,
} from './serverFeedbackFlush'

/**
 * Single place where rating/loved changes from the UI are committed. Routes to the
 * configured source of truth:
 *
 *  - `ratingSource: 'navidrome'` — Navidrome is authoritative. Writes go straight to
 *    the server (setRating/star/unstar). The local metadata cache is updated only for
 *    in-memory display and is normally NOT marked `pending_sync` (tags on disk are
 *    never touched) — unless `writeTagsInNavidromeMode` is enabled, in which case the
 *    row is ALSO kept `pending_sync` so Push Changes writes the tag to the WebDAV file
 *    (MusicBee sees phone edits). Rows without a `webdavPath` just count as skipped.
 *  - `ratingSource: 'webdav'` — local files are authoritative. The change is cached in
 *    Dexie marked `pending_sync` (pushed to file tags by the Push Changes / scan path).
 *    When `syncToNavidrome` is additionally enabled, the same change is ALSO mirrored
 *    to the Navidrome server as a convenience (e.g. to seed ring/recc roughness).
 */

export function commitFeedback(track: Track, rating: number, loved: boolean): void {
  const source = get(settings).ratingSource ?? 'webdav'
  const syncToNavidrome = get(settings).syncToNavidrome ?? false
  const writeTags = get(settings).writeTagsInNavidromeMode ?? false
  const existing = get(metadataCache).get(track.trackId)
  // One decision, made BEFORE the cache row is replaced: `existing` is the
  // previous state, `{rating, loved}` the new one. The policy decides whether
  // the EFFECTIVE love state moved — with a rating signal active, a ♥ toggle
  // that leaves the track above the threshold delivers nothing, and a rating
  // crossing the threshold delivers even when the ♥ flag never moved.
  const loveChange = planLoveChange(
    loveSignalsOf(existing),
    { loved, rating },
    resolveLovePolicy(get(settings)),
  )

  if (source === 'navidrome') {
    const meta: LocalMetadataStore = {
      trackId: track.trackId,
      rating,
      loved,
      fileType: track.fileType,
      syncStatus: writeTags ? 'pending_sync' : 'synced',
      lastModifiedLocally: Date.now(),
      comments: existing?.comments ?? track.comments,
      webdavPath: existing?.webdavPath,
      webdavLastModified: existing?.webdavLastModified,
      webdavBase: existing?.webdavBase,
      // The full-row replace must not drop matching intent: a rating edit on a
      // dismissed or manually-bound track would otherwise un-ignore it / lose
      // the manual-bind marker and let the next scan re-match it (D8).
      matchSource: existing?.matchSource,
      ignored: existing?.ignored,
      // Identity snapshot (pendingRelink + dialog naming): stamped on EVERY
      // commit so a later id migration can re-link a path-less orphan by
      // title+artist evidence and the dialog can name it.
      title: track.title,
      artist: track.artist,
      // Search-only text belongs to the bound FILE's tags: a rating edit must
      // carry it through, or the track loses its file credits from search.
      searchText: existing?.searchText,
    }
    updateMetadata(meta)
    // prevRating lets the mirror clear a prior rating when it's actually being
    // cleared (rating 0 with a nonzero prior local value) without wiping a
    // server-side rating a track just gets a ♥ for.
    void pushToNavidrome(track, rating, loved, existing?.rating ?? 0)
    fanOutHearts(track, loveChange)
    return
  }

  // webdav source of truth
  const meta: LocalMetadataStore = {
    trackId: track.trackId,
    rating,
    loved,
    fileType: track.fileType,
    syncStatus: 'pending_sync',
    lastModifiedLocally: Date.now(),
    comments: existing?.comments ?? track.comments,
    webdavPath: existing?.webdavPath,
    webdavLastModified: existing?.webdavLastModified,
    webdavBase: existing?.webdavBase,
    // See the navidrome branch: the full-row replace must preserve matching
    // intent (dismissal + manual-bind marker), never drop it on an edit.
    matchSource: existing?.matchSource,
    ignored: existing?.ignored,
    title: track.title,
    artist: track.artist,
    searchText: existing?.searchText,
  }
  updateMetadata(meta)

  if (syncToNavidrome) {
    void pushToNavidrome(track, rating, loved, existing?.rating ?? 0)
  }

  fanOutHearts(track, loveChange)
}

/**
 * Outward-only heart mirror to the direct scrobbler services (2026-08-25;
 * policy-driven since 2026-10-21). `planLoveChange` already decided whether the
 * effective state moved and what polarity it moved to — this function only
 * delivers. Queued durably (survives offline) and idempotent server-side; there
 * is deliberately NO reverse import (Last.fm exposes no love timestamps, so a
 * merge basis doesn't exist).
 */
function fanOutHearts(track: Track, change: LoveChangePlan): void {
  if (!change.deliver) return
  const artist = track.artist?.trim()
  const title = track.title?.trim()
  if (!artist || !title) return

  const s = get(settings)
  if (s.lastfmScrobbling && getCachedLfmSession()) {
    void scrobbleFlushEngine.enqueue(change.loved ? 'lfm-love' : 'lfm-unlove', artist, title)
      .catch((err) => console.warn('[scrobble] heart enqueue failed:', err))
  }
  if (s.listenbrainzScrobbling && s.listenbrainzToken) {
    void scrobbleFlushEngine.enqueue(change.loved ? 'lb-love' : 'lb-unlove', artist, title)
      .catch((err) => console.warn('[scrobble] heart enqueue failed:', err))
  }
}

/**
 * Mirrors the raw user value to the Subsonic server (star + rating, halves
 * folded).
 *
 * A write that cannot run NOW is QUEUED, not swallowed (2026-12-12): offline, a
 * navidrome-mode edit used to be written locally as `synced` and never reach the
 * server, so the rating silently reverted at the next load. The queue flushes on
 * the connection edge; a successful write clears any older queued value for the
 * same track (this edit is newer than whatever is held).
 */
async function pushToNavidrome(track: Track, rating: number, loved: boolean, prevRating: number): Promise<void> {
  const songId = navSongId(track.trackId)
  if (!songId) return
  const config = getCachedConfig()
  if (!config) {
    // No server cached yet (a rating pressed before the first connect, or a
    // boot that has not restored the config). The edit is still a server
    // intent — HOLD it; the queue flushes once a connect succeeds.
    queueServerFeedback({ trackId: track.trackId, rating, loved, prevRating })
    return
  }
  // Parked credentials: the write cannot succeed, but the edit must not be lost
  // — hold it until a successful connect proves the credentials work.
  if (!credentialsHealthy(authBaseKey(config.baseUrl, config.username))) {
    queueServerFeedback({ trackId: track.trackId, rating, loved, prevRating })
    return
  }
  const outcome = await writeNavidromeFeedback(config, songId, rating, loved, prevRating)
  if (outcome === 'ok') void clearQueuedServerFeedback(track.trackId)
  else queueServerFeedback({ trackId: track.trackId, rating, loved, prevRating })
}

/**
 * One-shot reconcile used when `syncToNavidrome` is first enabled: diffs every
 * locally cached Navidrome-backed track against its server state by pushing the
 * local rating/loved value. Batch-unstars are not performed (a server value
 * already matches a cleared local heart would need full scans both ways).
 * Returns diagnostic counts for the settings UI.
 */
export async function reconcileToNavidrome(): Promise<{ pushed: number; cleared: number; skipped: number }> {
  const config = getCachedConfig()
  if (!config) return { pushed: 0, cleared: 0, skipped: 0 }
  // Auth-health gate: a bulk reconcile against rejected credentials would be
  // exactly the retry storm this module exists to prevent.
  if (!credentialsHealthy(authBaseKey(config.baseUrl, config.username))) return { pushed: 0, cleared: 0, skipped: 0 }

  const all = await getAllMetadata()
  const targets: { id: string; rating: number; loved: boolean }[] = []
  for (const m of all) {
    const id = navSongId(m.trackId)
    if (!id) continue
    if (m.rating > 0 || m.loved) targets.push({ id, rating: m.rating, loved: m.loved })
  }

  const loveIds = targets.filter((t) => t.loved).map((t) => t.id)
  let pushed = 0
  let skipped = 0
  try {
    if (loveIds.length > 0) {
      await setNavidromeStarred(config, loveIds, true)
      pushed += loveIds.length
    }
    for (const t of targets) {
      if (t.rating > 0) {
        const star = Math.min(5, Math.max(1, Math.round(t.rating / 20)))
        await setNavidromeRating(config, t.id, star)
        pushed += 1
      } else {
        skipped += 1
      }
    }
  } catch {
    // Partial fail — leave counts as-is; the UI reports the error path.
  }
  return { pushed, cleared: 0, skipped }
}