import Dexie, { type EntityTable } from 'dexie'
import type { FileMetadata } from './metadataReader'
import type { ScrobbleKind } from './lastfmCore'
import type { OfflineRow } from './offline/types'
import { isSecretSettingKey } from './secretKeys'
import { isDuplicateEnqueueError } from './scrobbleEnqueuePolicy'
import { dbgDanger } from './debugLog'
import { installOperationRecovery } from './dbOperationRecovery'
import { REOPEN_TIMEOUT_MS } from './storageHealth'

export interface LocalMetadataStore {
  trackId: string
  rating: number
  loved: boolean
  fileType: "mp3" | "flac" | "m4a" | "ogg" | "opus" | "wav" | "aac" | "aiff" | "wma"
  syncStatus: "synced" | "pending_sync"
  lastModifiedLocally: number
  webdavPath?: string
  webdavLastModified?: string
  /** `baseUrl|user` the webdavPath was matched against (guards cross-server pushes). */
  webdavBase?: string
  comments?: string
  /** 'manual' = the user bound this row via the File Matching UI. The scanner
   *  must never overwrite a manual binding with its own match. */
  matchSource?: 'auto' | 'manual'
  /** User dismissed this track ("not on this server") — scans and push skip it. */
  ignored?: boolean
  /** Display identity snapshot (2026-09-26): stamped at commit time so a
   *  pending row that is later ORPHANED by an id migration can still be
   *  re-linked by title+artist evidence (pendingRelink) and NAMED in the Push
   *  dialog instead of showing a raw id. Never authoritative — the library
   *  is — and only carried on pending-edit writes. */
  title?: string
  artist?: string
  /** Search-only text derived from the bound file's tags (composer/lyricist/
   *  producer/description) — see `searchTextCore.buildSearchText`. Optional and
   *  additive: no Dexie version bump, and a row written before this field
   *  existed simply has none. NEVER identity evidence: matching/scoring still
   *  reads `metadataToTags` only. */
  searchText?: string
}

export interface WebdavFileEntry {
  path: string
  filename: string
  size: number
  lastModified?: string
  /** Identity tags harvested from a content probe (`probeFileTags`). */
  tags?: FileTags
  /** Probe outcome for THIS entry's freshest cache record (in-memory annotation
   *  only — `slimIndexForPersistence` drops it like `tags`). Distinguishes
   *  "never probed" from "probed but empty/unreadable" in no-match reasons. */
  probeStatus?: FileTagCacheEntry['status']
}

/** Identity metadata read from a file's tags (not filename-derived). */
export interface FileTags {
  title?: string
  artist?: string
  album?: string
  trackNumber?: number
  /** Release year (corroboration only — never a contradiction on mismatch). */
  year?: number
  /** Duration in SECONDS (taglib `AudioProperties.duration`). Absent/null
   *  (0, `getAudioProperties()` null) = no signal — never a demotion. */
  duration?: number
}

/** Cached tag-probe result, keyed `baseKey|path` scoped by size + mtime + status. */
export interface FileTagCacheEntry {
  id: string
  /** `baseUrl|user` this probe ran against — never reused across servers. */
  baseKey: string
  path: string
  /** Size at probe time; a size change invalidates the cached result. */
  size: number
  /** WebDAV mtime at probe time; a changed mtime invalidates the cached result. */
  lastModified?: string
  /** The complete result of the one metadata read (identity + feedback). */
  metadata?: FileMetadata
  /**
   * `ok` = identity tags read; `empty` = reachable but no identity tags;
   * `unreadable` = tag parsing/read failed; `network-error` = the fetch did
   * not complete. Error statuses are retried by their TTL, not forever.
   */
  status: 'ok' | 'empty' | 'unreadable' | 'network-error'
  probedAt: number
}

export interface WebdavFileIndex {
  id: string
  entries: WebdavFileEntry[]
  buildTimestamp: number
  lastScan?: string
  /** `baseUrl|user` this index was built against — mismatches force a rebuild. */
  baseKey?: string
  /** Change-detector over the file set (path+size); lets scans skip unmatched retries when the server is unchanged. */
  fingerprint?: string
  /** Change-detector over newly harvested tag evidence. */
  tagFingerprint?: string
  /** False when the Depth:1 fallback skipped one or more directories. */
  complete?: boolean
}

export interface SongLibraryCache {
  id: string
  tracks: import('./navidromeApi').NavidromeSong[]
  lastScan: string
  /** `baseUrl|username` this cache belongs to — prevents cross-server reuse. */
  baseKey?: string
  /** The server's version when this snapshot was captured (ping.view
   *  `serverVersion`). A version MISMATCH invalidates the cache: the
   *  Navidrome 0.64 upgrade re-encoded every item id, so a snapshot from a
   *  previous server version must never be served. Legacy rows (field
   *  absent) mismatch any known live version → one full re-sync. */
  serverVersion?: string
}

export interface UserSettings {
  key: string
  value: string | number | boolean | object
}

export interface PlayQueueState {
  id: string
  userQueue: string[]
  autoQueue: string[]
  /** Bounded LRU anti-repeat window (played/skipped/removed tracks), newest last. */
  recentTrackIds: string[]
  activeIndex: number
}

/**
 * Durable outbound queue for direct scrobbling/hearts (Last.fm + ListenBrainz).
 * `kind` discriminates the destination call; the unique compound index makes
 * duplicate enqueues (same play re-evaluated, double heart event) a no-op at
 * the DB layer instead of a manual pre-check.
 */
export interface PendingScrobbleRow {
  seq?: number
  kind: ScrobbleKind
  artist: string
  track: string
  album?: string
  albumArtist?: string
  /** Seconds. */
  duration?: number
  /** Unix seconds — listen start for time-sensitive kinds, enqueue time otherwise. */
  timestamp: number
  /** Epoch ms — arrival order/diagnostics. */
  queuedAt: number
  attempts: number
}

/**
 * One pending SERVER feedback write (2026-12-12): a rating/loved edit that
 * belongs on the Navidrome server but could not be delivered yet (no
 * connection, an unreachable server, or parked credentials).
 *
 * Keyed by `trackId` on purpose: one row per track, LAST write wins — a
 * rating drag that ends on 40 must ship 40, not a pile of intermediate values.
 */
export interface PendingServerFeedbackRow {
  trackId: string
  rating: number
  loved: boolean
  /** The local rating BEFORE this edit: decides whether rating 0 is a CLEAR. */
  prevRating: number
  /** Epoch ms — arrival order/diagnostics. */
  queuedAt: number
}

/** One lyricsCache row: the normalized doc, or null for a negative row. */
export interface LyricsCacheRow {
  trackId: string
  doc: import('./lyricsCore').LyricDoc | null
  fetchedAt: number
}

const db = new Dexie('mmdrome') as Dexie & {
  localMetadata: EntityTable<LocalMetadataStore, 'trackId'>
  userSettings: EntityTable<UserSettings, 'key'>
  playQueue: EntityTable<PlayQueueState, 'id'>
  webdavFileIndex: EntityTable<WebdavFileIndex, 'id'>
  songLibraryCache: EntityTable<SongLibraryCache, 'id'>
  webdavFileTags: EntityTable<FileTagCacheEntry, 'id'>
  pendingScrobbles: EntityTable<PendingScrobbleRow, 'seq'>
  lyricsCache: EntityTable<LyricsCacheRow, 'trackId'>
  offlineDownloads: EntityTable<OfflineRow, 'trackId'>
  pendingServerFeedback: EntityTable<PendingServerFeedbackRow, 'trackId'>
}

db.version(1).stores({
  localMetadata: 'trackId, syncStatus, rating, loved',
  userSettings: 'key',
  playQueue: 'id',
})

db.version(2).stores({
  localMetadata: 'trackId, syncStatus, rating, loved',
  userSettings: 'key',
  playQueue: 'id',
  webdavFileIndex: 'id',
})

db.version(3).stores({
  localMetadata: 'trackId, syncStatus, rating, loved',
  userSettings: 'key',
  playQueue: 'id',
  webdavFileIndex: 'id',
  songLibraryCache: 'id',
})

db.version(4).stores({
  localMetadata: 'trackId, syncStatus, rating, loved',
  userSettings: 'key',
  playQueue: 'id',
  webdavFileIndex: 'id',
  songLibraryCache: 'id',
  webdavFileTags: 'id, baseKey',
})

// The tag cache payload changed from identity-only tags to the complete result
// of one metadata read. Local cache data is disposable, so clear it once at
// the schema boundary instead of carrying probe-version branches forever.
db.version(5).stores({
  localMetadata: 'trackId, syncStatus, rating, loved',
  userSettings: 'key',
  playQueue: 'id',
  webdavFileIndex: 'id',
  songLibraryCache: 'id',
  webdavFileTags: 'id, baseKey',
}).upgrade((tx) => tx.table('webdavFileTags').clear())

db.version(6).stores({
  localMetadata: 'trackId, syncStatus, rating, loved',
  userSettings: 'key',
  playQueue: 'id',
  webdavFileIndex: 'id',
  songLibraryCache: 'id',
  webdavFileTags: 'id, baseKey',
  // Unique compound index: a repeated enqueue of the same play/heart is a
  // silent no-op rather than a duplicate delivery (Last.fm dedupes too, but
  // the queue must not grow unbounded on re-evaluations).
  pendingScrobbles: '++seq, &[kind+artist+track+timestamp]',
})

// Lyrics cache (Navidrome getLyricsBySongId). `doc` is the normalized LyricDoc
// from lyricsCore, or NULL for a NEGATIVE cache row (checked, server has none)
// — negative rows carry `fetchedAt` only and are re-probed after the TTL.
db.version(7).stores({
  localMetadata: 'trackId, syncStatus, rating, loved',
  userSettings: 'key',
  playQueue: 'id',
  webdavFileIndex: 'id',
  songLibraryCache: 'id',
  webdavFileTags: 'id, baseKey',
  pendingScrobbles: '++seq, &[kind+artist+track+timestamp]',
  lyricsCache: 'trackId',
})

// Offline downloads (2026-12-07): user-owned audio saved on this device.
// Rows are CONTENT, keyed by trackId — never by queue occurrence. `state` is
// indexed so the manager can find its serial queue head without a full scan.
db.version(8).stores({
  localMetadata: 'trackId, syncStatus, rating, loved',
  userSettings: 'key',
  playQueue: 'id',
  webdavFileIndex: 'id',
  songLibraryCache: 'id',
  webdavFileTags: 'id, baseKey',
  pendingScrobbles: '++seq, &[kind+artist+track+timestamp]',
  lyricsCache: 'trackId',
  offlineDownloads: 'trackId, state, albumId, addedAt',
})

// Pending SERVER feedback (2026-12-12): a rating/loved edit made while the
// server could not be written. One row per track (PK), `queuedAt` indexed for
// the oldest-first flush. Additive table — no existing row changes shape.
db.version(9).stores({
  localMetadata: 'trackId, syncStatus, rating, loved',
  userSettings: 'key',
  playQueue: 'id',
  webdavFileIndex: 'id',
  songLibraryCache: 'id',
  webdavFileTags: 'id, baseKey',
  pendingScrobbles: '++seq, &[kind+artist+track+timestamp]',
  lyricsCache: 'trackId',
  offlineDownloads: 'trackId, state, albumId, addedAt',
  pendingServerFeedback: 'trackId, queuedAt',
})

export { db }

/**
 * Discard the cached IndexedDB handle and open a FRESH connection — the
 * recovery for a DEAD connection (2026-10-13; see `storageHealth.ts` for the
 * full root cause). iOS WebKit invalidates the handle when its network process
 * crashes, every request then throws `UnknownError: Attempt to get a record
 * from database without an in-progress transaction`, and `idbdb.onclose` is
 * frequently never delivered — so Dexie keeps the dead handle and never runs
 * its own `db.close({disableAutoOpen:false})` reset. This is that reset,
 * called deliberately: `disableAutoOpen: false` restores `autoOpen` and clears
 * `dbOpenError`, so the next operation (here, an explicit `open()`) creates a
 * new `indexedDB.open()` request instead of failing on the stale one.
 *
 * Throws when the reopen itself fails — callers keep the ORIGINAL error and
 * surface it, never the recovery's. Bounded by REOPEN_TIMEOUT_MS: a WebKit
 * `indexedDB.open()` that never settles must not turn a recoverable failure
 * into a hang (see that constant for the trade-off). The abandoned open is left
 * in flight, so if it lands late Dexie's auto-open serves the next operation
 * without another close/open cycle.
 */
export async function reopenDatabase(): Promise<void> {
  db.close({ disableAutoOpen: false })
  await withTimeout(db.open(), REOPEN_TIMEOUT_MS, 'local database reopen')
}

/** Rejects if `p` has not settled within `ms` (the original promise is left
 *  running — nothing here can cancel an IndexedDB open). */
function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms} ms`)), ms)
    p.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (err) => {
        clearTimeout(timer)
        reject(err)
      },
    )
  })
}

// Transparent per-operation recovery (2026-10-13): every store read/write that
// hits the dead-handle signature reopens the connection and re-runs instead of
// surfacing (see `dbOperationRecovery.ts` for the layer choice and bounds).
// `Table`/`Collection` are runtime-only properties on a Dexie instance — they
// are not in Dexie's type surface, hence the cast; a missing one is tolerated
// (the installer just wraps nothing) so a Dexie upgrade can never break the
// BOOT by throwing at module evaluation.
const dexieRuntime = db as unknown as {
  Table?: { prototype: object }
  Collection?: { prototype: object }
}
installOperationRecovery([dexieRuntime.Table?.prototype, dexieRuntime.Collection?.prototype], {
  recover: reopenDatabase,
  isOpen: () => db.isOpen(),
})

export async function getAllMetadata(): Promise<LocalMetadataStore[]> {
  return db.localMetadata.toArray()
}

export async function upsertMetadata(meta: LocalMetadataStore): Promise<void> {
  await db.localMetadata.put(meta)
}

/** Rows per IndexedDB bulk transaction. A first connect of a large library
 *  builds tens of thousands of metadata rows; sending them in one transaction
 *  spikes memory and can time out/abort in iOS WebKit. Chunking keeps each
 *  transaction small enough to commit reliably. */
const BULK_CHUNK = 2000

export async function bulkUpsertMetadata(items: LocalMetadataStore[]): Promise<void> {
  for (let i = 0; i < items.length; i += BULK_CHUNK) {
    await db.localMetadata.bulkPut(items.slice(i, i + BULK_CHUNK))
  }
}

export async function bulkDeleteMetadata(ids: string[]): Promise<void> {
  for (let i = 0; i < ids.length; i += BULK_CHUNK) {
    await db.localMetadata.bulkDelete(ids.slice(i, i + BULK_CHUNK))
  }
}

export async function getPendingSyncMetadata(): Promise<LocalMetadataStore[]> {
  return db.localMetadata.where('syncStatus').equals('pending_sync').toArray()
}

// The secureStore delegation rides a DYNAMIC import: a static one makes
// db -> secureStore -> db a circular dependency, which the build hard-fails
// on (same pattern as the manager's resyncNativeSnapshotAfterReconnect —
// never "simplify" it to a static import).

export async function getSetting<T = string>(key: string): Promise<T | undefined> {
  if (isSecretSettingKey(key)) {
    const { secureGet } = await import('./secureStore')
    return secureGet<T>(key)
  }
  const entry = await db.userSettings.get(key)
  return entry?.value as T | undefined
}

export async function setSetting(key: string, value: string | number | boolean | object): Promise<void> {
  if (isSecretSettingKey(key)) {
    const { secureSet } = await import('./secureStore')
    await secureSet(key, value)
    return
  }
  await db.userSettings.put({ key, value })
}

export async function deleteSetting(key: string): Promise<void> {
  if (isSecretSettingKey(key)) {
    const { secureDelete } = await import('./secureStore')
    await secureDelete(key)
    return
  }
  await db.userSettings.delete(key)
}

export async function getQueue(): Promise<PlayQueueState | undefined> {
  return db.playQueue.get('main')
}

export async function saveQueue(queue: Omit<PlayQueueState, 'id'>): Promise<void> {
  await db.playQueue.put({ id: 'main', ...queue })
}

export async function getWebdavFileIndex(): Promise<WebdavFileIndex | undefined> {
  return db.webdavFileIndex.get('main')
}

export async function saveWebdavFileIndex(index: Omit<WebdavFileIndex, 'id'>): Promise<void> {
  await db.webdavFileIndex.put({ id: 'main', ...index })
}

export async function clearWebdavFileIndex(): Promise<void> {
  await db.webdavFileIndex.delete('main')
}

/** Drop EVERY per-track metadata row (bindings, rating/loved/comments,
 *  syncStatus, ignored/manual markers). Recovery-only: the follow-up scan
 *  rebuilds rows from file tags / the library. */
export async function clearAllMetadata(): Promise<void> {
  await db.localMetadata.clear()
}

/** Drop the whole tag-probe cache across ALL server bases. Recovery-only: a
 *  metadata reset must not let stale probe evidence (or rows from an old
 *  server) survive into the re-link scan. */
export async function clearAllWebdavFileTags(): Promise<void> {
  await db.webdavFileTags.clear()
}

export async function getSongLibraryCache(): Promise<SongLibraryCache | undefined> {
  return db.songLibraryCache.get('main')
}

export async function saveSongLibraryCache(cache: Omit<SongLibraryCache, 'id'>): Promise<void> {
  await db.songLibraryCache.put({ id: 'main', ...cache })
}

export async function getFileTagsForBase(
  baseKey: string,
): Promise<FileTagCacheEntry[]> {
  return db.webdavFileTags.where('baseKey').equals(baseKey).toArray()
}

export async function putFileTag(entry: FileTagCacheEntry): Promise<void> {
  await db.webdavFileTags.put(entry)
}

/** Drop probe results for a server identity when credentials move away from it. */
export async function deleteFileTagsForBase(baseKey: string): Promise<void> {
  await db.webdavFileTags.where('baseKey').equals(baseKey).delete()
}

/** Delete a bounded set of probe rows after a complete fresh index proves the
 *  paths no longer exist on the server. */
export async function deleteFileTagsByIds(ids: string[]): Promise<void> {
  for (let i = 0; i < ids.length; i += BULK_CHUNK) {
    await db.webdavFileTags.bulkDelete(ids.slice(i, i + BULK_CHUNK))
  }
}

/** Update only the tag-evidence marker on the current index snapshot. */
export async function updateWebdavFileTagFingerprint(
  baseKey: string,
  tagFingerprint: string,
): Promise<void> {
  const current = await db.webdavFileIndex.get('main')
  if (!current || current.baseKey !== baseKey) return
  await db.webdavFileIndex.put({ ...current, tagFingerprint })
}

// ── Pending scrobble/heart queue (direct Last.fm + ListenBrainz) ──────────

/**
 * Returns false when the unique compound index already holds this event.
 *
 * Only a ConstraintError means "duplicate" (A3, 2026-10-09): the old catch-all
 * read EVERY failure as a duplicate — including the AbortError the 2026-10-08
 * dump showed on ordinary advances — so a dropped Listen was indistinguishable
 * from a deliberate no-op and left no trace. A non-duplicate failure is retried
 * once (aborts are timing-shaped and often clear) and, if it still fails, names
 * itself in the danger ring: the event was NOT queued.
 */
export async function enqueuePendingScrobble(row: Omit<PendingScrobbleRow, 'seq'>): Promise<boolean> {
  try {
    await db.pendingScrobbles.add({ ...row })
    return true
  } catch (err) {
    if (isDuplicateEnqueueError(err)) return false
    try {
      await db.pendingScrobbles.add({ ...row })
      return true
    } catch (err2) {
      // Another producer may have committed this event while our first write
      // aborted. A retry's unique-index violation is still a deliberate no-op.
      if (isDuplicateEnqueueError(err2)) return false
      const name = (err2 as { name?: string })?.name ?? 'Error'
      dbgDanger('sync', `pending scrobble enqueue failed: ${name} — event NOT queued`)
      return false
    }
  }
}

export async function readOldestPending(limit: number): Promise<PendingScrobbleRow[]> {
  // toCollection() iterates in primary-key order (seq is the ++seq PK) — the
  // guaranteed oldest-first drain order.
  return db.pendingScrobbles.toCollection().limit(limit).toArray()
}

export async function deletePendingBySeq(seqs: number[]): Promise<void> {
  if (seqs.length === 0) return
  await db.pendingScrobbles.bulkDelete(seqs)
}

export async function putPendingScrobble(row: PendingScrobbleRow): Promise<void> {
  await db.pendingScrobbles.put(row)
}

export async function countPendingScrobbles(): Promise<number> {
  return db.pendingScrobbles.count()
}

// ── Pending server feedback (rating/loved, 2026-12-12) ──────────────────

export async function putPendingServerFeedback(row: PendingServerFeedbackRow): Promise<void> {
  await db.pendingServerFeedback.put(row)
}

/** Oldest-first: the flush drains in the order the edits happened. */
export async function getAllPendingServerFeedback(): Promise<PendingServerFeedbackRow[]> {
  return db.pendingServerFeedback.orderBy('queuedAt').toArray()
}

export async function deletePendingServerFeedback(trackId: string): Promise<void> {
  await db.pendingServerFeedback.delete(trackId)
}

/**
 * Delete a row only when it is STILL the one that was sent (2026-12-12).
 *
 * The flush reads the queue, then awaits one network write per row — and an edit
 * for the same track can land in between (the user drags the slider again). An
 * unconditional delete would drop that newer edit and the change would be lost.
 * The read-check-delete rides one transaction so a concurrent put cannot slip in
 * between the two statements.
 */
export async function deletePendingServerFeedbackIfUnchanged(trackId: string, queuedAt: number): Promise<void> {
  await db.transaction('rw', db.pendingServerFeedback, async () => {
    const row = await db.pendingServerFeedback.get(trackId)
    if (row && row.queuedAt === queuedAt) await db.pendingServerFeedback.delete(trackId)
  })
}

// ── Offline downloads (2026-12-07) ───────────────────────────────────────

export async function getOfflineDownloads(): Promise<OfflineRow[]> {
  return db.offlineDownloads.toArray()
}

export async function putOfflineDownload(row: OfflineRow): Promise<void> {
  await db.offlineDownloads.put(row)
}

export async function bulkPutOfflineDownloads(rows: OfflineRow[]): Promise<void> {
  if (rows.length === 0) return
  for (let i = 0; i < rows.length; i += BULK_CHUNK) {
    await db.offlineDownloads.bulkPut(rows.slice(i, i + BULK_CHUNK))
  }
}

export async function deleteOfflineDownload(trackId: string): Promise<void> {
  await db.offlineDownloads.delete(trackId)
}

export async function clearOfflineDownloads(): Promise<void> {
  await db.offlineDownloads.clear()
}
