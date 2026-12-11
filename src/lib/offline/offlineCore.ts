/**
 * Offline downloads — the PURE policy core (2026-12-07).
 *
 * No DOM, no Dexie, no stores, no Cache API: everything decidable about a
 * download is decided here and pinned by `tests/offlineCore.test.ts`. The
 * store (`stores/offlineDownloads.ts`), the manager (`offlineManager.ts`) and
 * both executors are interpreters over this module.
 *
 * Two invariants worth naming because a future change can silently break them:
 *  1. A selection NEVER duplicates a row and NEVER re-enqueues a `ready` or
 *     active row — pressing "Download" twice is a no-op, not churn.
 *  2. Capacity is checked BEFORE bytes move, and `refuse` is an honest verdict
 *     (the UI explains it); the executor never discovers the limit halfway.
 */

import type { OfflineRow, OfflineTrackRequest } from './types'

/** 2 GB — the plan's default cap. Users can raise it in Settings → Offline. */
export const DEFAULT_OFFLINE_BYTES = 2 * 1024 * 1024 * 1024

/** Fallback per-track estimate when the server did not announce a size. */
export const FALLBACK_TRACK_BYTES = 5 * 1024 * 1024

/** How many times a failed download re-queues by ITSELF on a connection
 *  return. Past this the row stays `failed` with its explicit Retry, so a
 *  genuinely broken file can never loop. */
export const OFFLINE_AUTO_RETRY_MAX_ATTEMPTS = 3

export type CapacityVerdict = 'ok' | 'warn' | 'refuse'

/** Bytes already committed: ready + stale files (a stale file still occupies
 *  storage until the user removes it). Queued/downloading rows are counted by
 *  `incoming` at plan time instead. */
export function offlineUsedBytes(rows: OfflineRow[]): number {
  let total = 0
  for (const row of rows) {
    if (row.state === 'ready' || row.state === 'stale') total += row.bytes ?? 0
  }
  return total
}

/** Bytes a selection RESERVES: stored bytes for `ready`/`stale`, plus the
 *  estimate for `queued`/`downloading` rows whose bytes do not exist yet.
 *  The enqueue pre-check must count both — with `offlineUsedBytes` alone two
 *  selections that each fit under the cap could queue past it. */
export function offlineReservedBytes(rows: OfflineRow[]): number {
  let total = 0
  for (const row of rows) {
    if (row.state === 'ready' || row.state === 'stale') {
      total += row.bytes ?? 0
    } else if (row.state === 'queued' || row.state === 'downloading') {
      total += row.expectedBytes && row.expectedBytes > 0 ? row.expectedBytes : FALLBACK_TRACK_BYTES
    }
  }
  return total
}

export function offlineReadyCount(rows: OfflineRow[]): number {
  let n = 0
  for (const row of rows) if (row.state === 'ready') n += 1
  return n
}

/**
 * Decide whether `incomingBytes` still fits under `limitBytes`.
 * `warn` at 90 % gives the UI a chance to say "this is nearly full" before the
 * hard refusal, without blocking the user.
 */
export function capacityDecision(usedBytes: number, incomingBytes: number, limitBytes: number): CapacityVerdict {
  if (!isFinite(limitBytes) || limitBytes <= 0) return 'ok'
  const total = usedBytes + Math.max(0, incomingBytes)
  if (total > limitBytes) return 'refuse'
  if (total >= limitBytes * 0.9) return 'warn'
  return 'ok'
}

/** Estimated bytes for a selection, using the server size when present. */
export function estimateSelectionBytes(tracks: OfflineTrackRequest[]): number {
  let total = 0
  for (const track of tracks) {
    total += track.size && track.size > 0 ? track.size : FALLBACK_TRACK_BYTES
  }
  return total
}

export interface DownloadPlan {
  /** Rows to insert (in the user's selection order). */
  toAdd: OfflineRow[]
  /** Rows that already have bytes or an active transfer (skipped). */
  alreadyPresent: string[]
}

/**
 * Expand a selection into new rows. Existing rows are respected: `ready`,
 * `stale`, `queued` and `downloading` rows are skipped; `failed` rows are
 * re-queued (a user press on a failed download is a retry).
 */
export function planDownloadSelection(
  existing: ReadonlyMap<string, OfflineRow>,
  tracks: OfflineTrackRequest[],
  serverBaseKey: string,
  now: number,
): DownloadPlan {
  const toAdd: OfflineRow[] = []
  const alreadyPresent: string[] = []
  const seen = new Set<string>()
  for (const track of tracks) {
    if (seen.has(track.trackId)) continue
    seen.add(track.trackId)
    const current = existing.get(track.trackId)
    if (current && current.state !== 'failed') {
      alreadyPresent.push(track.trackId)
      continue
    }
    toAdd.push({
      trackId: track.trackId,
      state: 'queued',
      title: track.title,
      artist: track.artist,
      album: track.album,
      albumId: track.albumId,
      duration: track.duration,
      variant: 'raw',
      serverBaseKey,
      expectedBytes: track.size && track.size > 0 ? track.size : undefined,
      attempts: current?.attempts ?? 0,
      addedAt: current?.addedAt ?? now,
    })
  }
  return { toAdd, alreadyPresent }
}

/** Oldest queued row — the serial executor's head. */
export function nextQueued(rows: OfflineRow[]): OfflineRow | null {
  let best: OfflineRow | null = null
  for (const row of rows) {
    if (row.state !== 'queued') continue
    if (!best || row.addedAt < best.addedAt) best = row
  }
  return best
}

/**
 * Apply one executor event. Returns the SAME object on a no-op so store
 * subscribers do not re-render.
 *
 * `failed` keeps `bytes` (a partial transfer is not a file) and increments the
 * attempt count; the UI offers a retry rather than looping by itself.
 */
export function applyOfflineEvent(rows: Record<string, OfflineRow>, trackId: string, event: { type: 'start' | 'progress' | 'done' | 'failed'; bytes?: number; total?: number | null; error?: string }, now: number): Record<string, OfflineRow> {
  const row = rows[trackId]
  if (!row) return rows
  switch (event.type) {
    case 'start':
      if (row.state === 'downloading') return rows
      return { ...rows, [trackId]: { ...row, state: 'downloading', lastError: undefined } }
    case 'progress':
      return rows
    case 'done': {
      const bytes = event.bytes && event.bytes > 0 ? event.bytes : row.bytes
      if (row.state === 'ready' && row.bytes === bytes) return rows
      return {
        ...rows,
        [trackId]: { ...row, state: 'ready', bytes, attempts: 0, lastError: undefined, completedAt: now, verifiedAt: now },
      }
    }
    case 'failed': {
      const message = event.error?.trim() || 'Download failed'
      return { ...rows, [trackId]: { ...row, state: 'failed', attempts: row.attempts + 1, lastError: message } }
    }
  }
}

/**
 * Offline advance policy. Returns the combined index to play, or -1 when
 * nothing is playable.
 *
 * ONLY a CONFIRMED offline signal may skip rows: while online a missing file is
 * the retry machine's business (transient DNS must not silently skip music).
 * Skips are bounded by the queue length and start at `fromIndex` (inclusive),
 * so an available row at the head plays normally.
 */
export function planOfflineAdvance(
  combined: string[],
  fromIndex: number,
  available: ReadonlySet<string>,
  confirmedOffline: boolean,
): { index: number; skipped: number } {
  const start = Math.max(0, fromIndex)
  if (start >= combined.length) return { index: -1, skipped: 0 }
  if (!confirmedOffline) return { index: start, skipped: 0 }
  let skipped = 0
  for (let i = start; i < combined.length; i++) {
    if (available.has(combined[i])) return { index: i, skipped }
    skipped += 1
  }
  return { index: -1, skipped }
}

/**
 * Failed rows a connection return re-queues by itself. Bounded by the attempt
 * count, so a broken file still ends in `failed` with its explicit Retry, and
 * a user who paused is not overruled (the pump still honours `offlinePaused`).
 */
export function planResumeFailed(
  rows: OfflineRow[],
  maxAttempts = OFFLINE_AUTO_RETRY_MAX_ATTEMPTS,
): OfflineRow[] {
  const out: OfflineRow[] = []
  for (const row of rows) {
    if (row.state !== 'failed') continue
    if (row.attempts >= maxAttempts) continue
    out.push({ ...row, state: 'queued', lastError: undefined })
  }
  return out
}

/** True when the row's file can be played with no network. */
export function isRowPlayableOffline(row: OfflineRow | undefined): boolean {
  return row?.state === 'ready'
}

/**
 * Reconcile against the live library: rows whose trackId vanished become
 * `stale` (bytes are KEPT — a server id migration may restore them, and
 * deleting user-downloaded audio on a library refresh would be a silent data
 * loss). Rows that return flip back to `ready` without re-downloading.
 *
 * `graceMs` keeps a just-added download from flipping stale while the library
 * is still loading (the boot order).
 */
export function reconcileOfflineRows(
  rows: OfflineRow[],
  libraryIds: ReadonlySet<string>,
  now: number,
  graceMs = 60_000,
): { rows: OfflineRow[]; changed: boolean } {
  let changed = false
  const next = rows.map((row) => {
    const present = libraryIds.has(row.trackId)
    if (!present && row.state === 'ready' && now - row.addedAt >= graceMs) {
      changed = true
      return { ...row, state: 'stale' as const }
    }
    if (present && row.state === 'stale') {
      changed = true
      return { ...row, state: 'ready' as const }
    }
    return row
  })
  return { rows: next, changed }
}

/** Human byte size for the Downloads surface ("1.4 GB", "820 MB"). */
export function formatBytes(bytes: number): string {
  if (!isFinite(bytes) || bytes <= 0) return '0 MB'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let value = bytes
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit += 1
  }
  // Bytes are whole; KB and up keep one decimal below 100 ("1.5 KB"), and
  // drop it above 100 ("512 MB") so the line stays short.
  const digits = unit === 0 ? 0 : value >= 100 ? 0 : 1
  return `${value.toFixed(digits)} ${units[unit]}`
}
