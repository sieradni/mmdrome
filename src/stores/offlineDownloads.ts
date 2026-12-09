/**
 * Offline downloads — the ONE session view of the persisted download table
 * (2026-12-07).
 *
 * `offlineRows` mirrors the Dexie `offlineDownloads` table; `offlineTransfers`
 * is the ephemeral progress map (never persisted); `offlineAvailableIds` is the
 * availability predicate every consumer reads (playback resolution, row
 * badges, the offline-skip planner). No component reads Dexie directly.
 */

import { derived, get, writable } from 'svelte/store'
import type { OfflineRow } from '../lib/offline/types'
import { DEFAULT_OFFLINE_BYTES, offlineReadyCount, offlineUsedBytes } from '../lib/offline/offlineCore'
import { getOfflineDownloads } from '../lib/db'
import { settings } from './appState'

export const offlineRows = writable<Record<string, OfflineRow>>({})

/** Live transfer progress per trackId. `total: null` = indeterminate (the
 *  honesty rule: a transfer without Content-Length must not invent a %). */
export const offlineTransfers = writable<Record<string, { bytes: number; total: number | null }>>({})

/** The ONE availability predicate. Ready downloads only — `stale` rows still
 *  hold bytes but their track is gone from the library. */
export const offlineAvailableIds = derived(offlineRows, ($rows) => {
  const ids = new Set<string>()
  for (const row of Object.values($rows)) if (row.state === 'ready') ids.add(row.trackId)
  return ids
})

export const offlineStats = derived([offlineRows, settings], ([$rows, $settings]) => {
  const rows = Object.values($rows)
  return {
    count: offlineReadyCount(rows),
    usedBytes: offlineUsedBytes(rows),
    limitBytes: typeof $settings.offlineByteLimit === 'number' && $settings.offlineByteLimit > 0
      ? $settings.offlineByteLimit
      : DEFAULT_OFFLINE_BYTES,
    failed: rows.filter((r) => r.state === 'failed').length,
    stale: rows.filter((r) => r.state === 'stale').length,
    active: rows.filter((r) => r.state === 'queued' || r.state === 'downloading').length,
  }
})

/** A user-facing notice (quota refusal, missing file, wait-for-Wi-Fi). */
export const offlineNotice = writable<string | null>(null)

/** Session-only queue pause. Rows stay `queued`; the pump refuses to start a
 *  transfer until the user resumes (or reloads the app). */
export const offlinePaused = writable(false)

/** The browser's own storage estimate (web only; nulls when the API is absent
 *  or the read failed). The user cap lives on `offlineStats.limitBytes`. */
export const offlineStorage = writable<{ usageBytes: number | null; quotaBytes: number | null }>({
  usageBytes: null,
  quotaBytes: null,
})

export function rowList(): OfflineRow[] {
  return Object.values(get(offlineRows))
}

export function rowMap(): Map<string, OfflineRow> {
  return new Map(Object.entries(get(offlineRows)))
}

export function getOfflineRow(trackId: string): OfflineRow | undefined {
  return get(offlineRows)[trackId]
}

/** Boot: mirror the persisted table into the store. */
export async function restoreOfflineRows(): Promise<void> {
  try {
    const rows = await getOfflineDownloads()
    const map: Record<string, OfflineRow> = {}
    for (const row of rows) map[row.trackId] = row
    offlineRows.set(map)
  } catch {
    // The download table is disposable UI truth; boot must never block on it.
  }
}

export function setOfflineRow(row: OfflineRow): void {
  offlineRows.update((rows) => ({ ...rows, [row.trackId]: row }))
}

export function setOfflineRows(rows: OfflineRow[]): void {
  offlineRows.update((current) => {
    const next = { ...current }
    for (const row of rows) next[row.trackId] = row
    return next
  })
}

export function removeOfflineRow(trackId: string): void {
  offlineRows.update((rows) => {
    if (!(trackId in rows)) return rows
    const next = { ...rows }
    delete next[trackId]
    return next
  })
  offlineTransfers.update((map) => {
    if (!(trackId in map)) return map
    const next = { ...map }
    delete next[trackId]
    return next
  })
}

export function clearOfflineRows(): void {
  offlineRows.set({})
  offlineTransfers.set({})
}

export function setTransfer(trackId: string, bytes: number, total: number | null): void {
  offlineTransfers.update((map) => ({ ...map, [trackId]: { bytes, total } }))
}

export function clearTransfer(trackId: string): void {
  offlineTransfers.update((map) => {
    if (!(trackId in map)) return map
    const next = { ...map }
    delete next[trackId]
    return next
  })
}
