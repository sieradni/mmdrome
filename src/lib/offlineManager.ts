/**
 * Offline downloads — orchestration (2026-12-07).
 *
 * One serial pump, one persisted row per track, one executor per platform:
 *  - capacity is decided BEFORE enqueue (`capacityDecision`) and the refusal is
 *    explained, never silent;
 *  - the pump pauses on a confirmed-offline signal and (when the user chose it)
 *    on cellular, resuming on the next transition instead of failing rows;
 *  - a download is never deleted implicitly: reconcile marks rows `stale`, and
 *    only an explicit remove (or the user's "remove all") deletes bytes.
 *
 * Downloads are RAW on purpose: the file must outlive a transcode-settings
 * change, and both engines serve a raw file for a transcoded request.
 */

import { get } from 'svelte/store'
import { Capacitor } from '@capacitor/core'
import { library, settings, type Track } from '../stores/appState'
import { authBaseKey } from './authHealth'
import { buildCoverArtUrl, buildStreamUrl, getCachedConfig, requestableCoverArtId } from './navidromeApi'
import { BackgroundAudio } from './nativePlugin'
import {
  bulkPutOfflineDownloads,
  clearOfflineDownloads,
  deleteOfflineDownload,
  putOfflineDownload,
} from './db'
import type { DownloadExecutor, OfflineDownloadRequest, OfflineRow } from './offline/types'
import {
  applyOfflineEvent,
  capacityDecision,
  DEFAULT_OFFLINE_BYTES,
  estimateSelectionBytes,
  nextQueued,
  offlineReservedBytes,
  planDownloadSelection,
  planResumeFailed,
  reconcileOfflineRows,
} from './offline/offlineCore'
import { webDownloadExecutor } from './offline/webDownloadExecutor'
import { nativeDownloadExecutor } from './offline/nativeDownloadExecutor'
import { isCellularNow, isConfirmedOffline, networkStatusStore } from './networkMode'
import {
  clearOfflineRows,
  clearTransfer,
  offlineNotice,
  offlinePaused,
  offlineRows,
  offlineStorage,
  removeOfflineRow,
  restoreOfflineRows,
  rowList,
  rowMap,
  setOfflineRow,
  setOfflineRows,
  setTransfer,
} from '../stores/offlineDownloads'
function executor(): DownloadExecutor {
  return Capacitor.isNativePlatform() ? nativeDownloadExecutor : webDownloadExecutor
}

function currentServerBaseKey(): string {
  const config = getCachedConfig()
  const s = get(settings)
  if (config) return authBaseKey(config.baseUrl, config.username)
  return authBaseKey(s.navidromeUrl ?? '', s.navidromeUser ?? '')
}

/** The RAW stream URL for a stored track (never persisted). */
function rawStreamUrl(trackId: string): string {
  const config = getCachedConfig()
  if (!config) return ''
  return buildStreamUrl(config, trackId.replace(/^navidrome-/, ''))
}

function coverArtUrl(track: Track | undefined): string | undefined {
  const config = getCachedConfig()
  if (!config || !track) return undefined
  return buildCoverArtUrl(config, requestableCoverArtId(track), 256)
}

function trackById(trackId: string): Track | undefined {
  return get(library).find((t) => t.trackId === trackId)
}

/** The user's cap, with the product default when the setting is absent. */
function offlineLimitBytes(): number {
  const value = get(settings).offlineByteLimit
  return typeof value === 'number' && value > 0 ? value : DEFAULT_OFFLINE_BYTES
}

/** Mirror the pinned set to the native loader so its queue cleanup can never
 *  evict a user download. One call per change — the loader persists the set
 *  itself, so a relaunch is protected before JS even boots. */
export async function syncNativeOfflinePins(): Promise<void> {
  if (!Capacitor.isNativePlatform()) return
  // ACTIVE rows are pinned too: the loader's queue cleanup runs on every
  // track change, and a download the user just asked for must not have its
  // in-flight Caches transfer cancelled by a window move. The pin is a user
  // INTENT marker, not a "has finished" marker.
  const trackIds = rowList()
    .filter((row) => row.state === 'ready' || row.state === 'queued' || row.state === 'downloading')
    .map((row) => row.trackId)
  await BackgroundAudio.setPinnedTrackIds({ trackIds }).catch(() => {})
}

/** Public availability read for imperative callers (playback skip planner). */
export function isAvailableOffline(trackId: string): boolean {
  return get(offlineRows)[trackId]?.state === 'ready'
}

/** Web-only: a blob URL for a downloaded track, or null. */
export async function resolveOfflineAudioUrl(trackId: string): Promise<string | null> {
  if (Capacitor.isNativePlatform()) return null
  return webDownloadExecutor.audioUrl(trackId)
}

/** Web-only: the cached 256 px cover, or null. */
export async function resolveOfflineArtUrl(trackId: string): Promise<string | null> {
  if (Capacitor.isNativePlatform()) return null
  return webDownloadExecutor.artUrl(trackId)
}

async function persist(row: OfflineRow): Promise<void> {
  setOfflineRow(row)
  try {
    await putOfflineDownload(row)
  } catch {
    // The row is live in memory; a failed persist degrades to "re-download on
    // next boot" rather than blocking the transfer.
  }
}

function applyAndRead(trackId: string, event: Parameters<typeof applyOfflineEvent>[2]): OfflineRow | undefined {
  const next = applyOfflineEvent(get(offlineRows), trackId, event, Date.now())
  if (next === get(offlineRows)) return next[trackId]
  offlineRows.set(next)
  return next[trackId]
}

let pumping = false
/** A pump requested while one was already running (e.g. Resume landed during
 *  the cancellation of the paused transfer). */
let pendingPump = false
let initialized = false
/** The transfer the user is currently waiting on (for pause). */
let activeOfflineTrackId: string | null = null
/** Transfers whose abort came from the user's pause, not from a failure. The
 *  mark outlives a Resume that lands before the rejection does. */
const pauseCancelled = new Set<string>()

function endActive(trackId: string): void {
  if (activeOfflineTrackId === trackId) activeOfflineTrackId = null
}

/** Resume after a Wi-Fi / connectivity transition. Idempotent. */
export async function pumpOfflineDownloads(): Promise<void> {
  if (pumping) {
    pendingPump = true
    return
  }
  if (get(offlinePaused)) return
  pumping = true
  try {
    for (;;) {
      if (get(offlinePaused)) break
      const next = nextQueued(rowList())
      if (!next) break
      if (isConfirmedOffline()) {
        offlineNotice.set('Downloads paused until you are back online.')
        break
      }
      if (get(settings).offlineWifiOnly !== false && isCellularNow()) {
        offlineNotice.set('Waiting for Wi-Fi — downloads are set to Wi-Fi only.')
        break
      }
      await runOne(next)
    }
  } finally {
    pumping = false
  }
  if (pendingPump) {
    pendingPump = false
    void pumpOfflineDownloads()
  }
}

async function runOne(row: OfflineRow): Promise<void> {
  activeOfflineTrackId = row.trackId
  pauseCancelled.delete(row.trackId)
  const running = applyAndRead(row.trackId, { type: 'start' })
  if (running) await persist(running)
  const track = trackById(row.trackId)
  const url = rawStreamUrl(row.trackId)
  if (!url) {
    endActive(row.trackId)
    const failed = applyAndRead(row.trackId, { type: 'failed', error: 'Not connected to your server' })
    if (failed) await persist(failed)
    return
  }
  const request: OfflineDownloadRequest = {
    trackId: row.trackId,
    url,
    expectedBytes: track?.size && track.size > 0 ? track.size : undefined,
    coverUrl: coverArtUrl(track),
  }
  try {
    await executor().download(request, (event) => {
      if (event.type === 'progress') {
        setTransfer(row.trackId, event.bytes, event.total)
        return
      }
      // A removal/cancel can land while this transfer was in flight. Never
      // resurrect a row the user already removed.
      if (!get(offlineRows)[row.trackId]) {
        pauseCancelled.delete(row.trackId)
        clearTransfer(row.trackId)
        void syncNativeOfflinePins()
        return
      }
      if (event.type === 'done') {
        pauseCancelled.delete(row.trackId)
        setTransfer(row.trackId, event.bytes, null)
        void persist({ ...(get(offlineRows)[row.trackId] ?? row), state: 'ready', bytes: event.bytes, completedAt: Date.now(), verifiedAt: Date.now(), attempts: 0, lastError: undefined })
        clearTransfer(row.trackId)
        void syncNativeOfflinePins()
        return
      }
      // A pause cancels the in-flight transfer; when a failure races that
      // cancel it is still the user's pause, not an error to report.
      if (pauseCancelled.delete(row.trackId) || get(offlinePaused)) {
        const current = get(offlineRows)[row.trackId]
        if (current) void persist({ ...current, state: 'queued', lastError: undefined })
        clearTransfer(row.trackId)
        void syncNativeOfflinePins()
        return
      }
      const message = event.error
      void persist({
        ...(get(offlineRows)[row.trackId] ?? row),
        state: 'failed',
        attempts: row.attempts + 1,
        lastError: message,
      })
      clearTransfer(row.trackId)
      void syncNativeOfflinePins()
      offlineNotice.set(message)
    })
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    clearTransfer(row.trackId)
    void syncNativeOfflinePins()
    // Disappeared mid-download (removed/cancelled): nothing to land.
    if (!get(offlineRows)[row.trackId]) {
      pauseCancelled.delete(row.trackId)
      endActive(row.trackId)
      return
    }
    if (pauseCancelled.delete(row.trackId) || get(offlinePaused)) {
      const current = get(offlineRows)[row.trackId]
      if (current) await persist({ ...current, state: 'queued', lastError: undefined })
      endActive(row.trackId)
      return
    }
    const failed = applyAndRead(row.trackId, { type: 'failed', error: message })
    if (failed) await persist(failed)
    offlineNotice.set(message)
  }
  endActive(row.trackId)
  void refreshOfflineStorage()
  // Honest accounting: a server without a size can slip past the pre-check,
  // so say so instead of silently living over the cap.
  if (offlineReservedBytes(rowList()) > offlineLimitBytes()) {
    offlineNotice.set('Your downloads are over the storage limit. Remove a download or raise the limit in Settings → Offline.')
  }
}

/** Re-queue the rows that failed while the connection was gone, then pump.
 *  Rows past `OFFLINE_AUTO_RETRY_MAX_ATTEMPTS` stay failed with their explicit
 *  Retry button, so a broken file can never loop. */
async function resumeFailedDownloads(): Promise<void> {
  const resumable = planResumeFailed(rowList())
  if (resumable.length > 0) {
    setOfflineRows(resumable)
    try {
      await bulkPutOfflineDownloads(resumable)
    } catch {
      // Live rows are re-queued either way; a failed persist re-downloads on
      // the next boot rather than losing the transfer.
    }
    await syncNativeOfflinePins()
  }
  void pumpOfflineDownloads()
}

/** Pause or resume the serial queue. Pausing aborts the transfer in flight and
 *  returns its row to `queued`; resuming starts that song again from the top —
 *  neither platform keeps a user-resumable partial across a pause. Session
 *  only: a reload resumes downloads. */
export function setOfflinePaused(paused: boolean): void {
  offlinePaused.set(paused)
  if (paused) {
    offlineNotice.set('Downloads paused. Resuming starts the current song again.')
    if (activeOfflineTrackId) {
      pauseCancelled.add(activeOfflineTrackId)
      executor().cancel(activeOfflineTrackId)
    }
    return
  }
  offlineNotice.set(null)
  void pumpOfflineDownloads()
}

export interface EnqueueResult {
  added: number
  alreadyPresent: number
  refused: boolean
}

/** Download a set of library tracks. Duplicates are collapsed; rows that are
 *  already downloaded or in flight are skipped. */
export async function enqueueOfflineTracks(tracks: Track[]): Promise<EnqueueResult> {
  const usable = tracks.filter((track) => track.trackId.startsWith('navidrome-'))
  if (usable.length === 0) {
    if (tracks.length > 0) offlineNotice.set('Only songs from your Navidrome library can be downloaded.')
    return { added: 0, alreadyPresent: 0, refused: false }
  }
  offlineNotice.set(null)
  const baseKey = currentServerBaseKey()
  const plan = planDownloadSelection(
    rowMap(),
    usable.map((track) => ({
      trackId: track.trackId,
      title: track.title,
      artist: track.artist,
      album: track.album,
      albumId: track.albumId,
      duration: track.duration,
      size: track.size,
    })),
    baseKey,
    Date.now(),
  )
  if (plan.toAdd.length === 0) {
    return { added: 0, alreadyPresent: plan.alreadyPresent.length, refused: false }
  }
  const limit = offlineLimitBytes()
  const incoming = estimateSelectionBytes(
    plan.toAdd.map((row) => ({ ...row, size: trackById(row.trackId)?.size })),
  )
  // RESERVED bytes (ready + stale + the estimate for queued/in-flight rows):
  // counting only stored bytes let two selections that each fit the cap queue
  // past it, and the over-cap notice came after the bytes were already spent.
  const verdict = capacityDecision(offlineReservedBytes(rowList()), incoming, limit)
  if (verdict === 'refuse') {
    offlineNotice.set('Your offline storage limit would be exceeded. Raise it in Settings → Offline, or remove a download.')
    return { added: 0, alreadyPresent: plan.alreadyPresent.length, refused: true }
  }
  setOfflineRows(plan.toAdd)
  await bulkPutOfflineDownloads(plan.toAdd)
  // Pin the queued rows BEFORE the first transfer starts: on iOS the engine's
  // queue cleanup is free to run in between, and it must not evict them.
  await syncNativeOfflinePins()
  if (get(offlinePaused)) {
    offlineNotice.set('Downloads are paused — tap Resume in Downloads to start them.')
    return { added: plan.toAdd.length, alreadyPresent: plan.alreadyPresent.length, refused: false }
  }
  if (verdict === 'warn') offlineNotice.set('Offline storage is nearly full.')
  void pumpOfflineDownloads()
  return { added: plan.toAdd.length, alreadyPresent: plan.alreadyPresent.length, refused: false }
}

export async function enqueueOfflineTrackIds(trackIds: string[]): Promise<EnqueueResult> {
  const byId = new Map(get(library).map((track) => [track.trackId, track] as const))
  const tracks = trackIds.map((id) => byId.get(id)).filter((t): t is Track => Boolean(t))
  return enqueueOfflineTracks(tracks)
}

export async function retryOfflineDownload(trackId: string): Promise<void> {
  const row = get(offlineRows)[trackId]
  if (!row) return
  // A retry re-checks capacity: sizes can change between attempts, and the
  // row's own bytes are not counted while it is `failed`.
  const incoming = estimateSelectionBytes([{ ...row, size: trackById(trackId)?.size }])
  if (capacityDecision(offlineReservedBytes(rowList()), incoming, offlineLimitBytes()) === 'refuse') {
    offlineNotice.set('Your offline storage limit would be exceeded. Raise it in Settings → Offline, or remove a download.')
    return
  }
  const next: OfflineRow = { ...row, state: 'queued', lastError: undefined, addedAt: Date.now() }
  await persist(next)
  await syncNativeOfflinePins()
  if (get(offlinePaused)) {
    offlineNotice.set('Downloads are paused — tap Resume in Downloads to start them.')
    return
  }
  offlineNotice.set(null)
  void pumpOfflineDownloads()
}

export async function removeOfflineDownload(trackId: string): Promise<void> {
  const executorImpl = executor()
  // Drop the row BEFORE cancelling: a cancellation rejection from the
  // in-flight transfer lands in `runOne`'s catch, and the row must already be
  // gone or that catch would resurrect a download the user removed.
  removeOfflineRow(trackId)
  executorImpl.cancel(trackId)
  await executorImpl.remove(trackId)
  try {
    await deleteOfflineDownload(trackId)
  } catch {
    // Removal is best effort; the in-memory row is gone either way.
  }
  void syncNativeOfflinePins()
  void refreshOfflineStorage()
}

export async function removeAllOfflineDownloads(): Promise<void> {
  const executorImpl = executor()
  const rows = rowList()
  clearOfflineRows()
  for (const row of rows) {
    executorImpl.cancel(row.trackId)
    await executorImpl.remove(row.trackId)
  }
  try {
    await clearOfflineDownloads()
  } catch {
    // See removeOfflineDownload.
  }
  void syncNativeOfflinePins()
  void refreshOfflineStorage()
}

export async function removeStaleOfflineDownloads(): Promise<void> {
  for (const row of rowList()) {
    if (row.state === 'stale') await removeOfflineDownload(row.trackId)
  }
}

export async function refreshOfflineStorage(): Promise<void> {
  try {
    const estimate = await navigator.storage?.estimate?.()
    if (!estimate) return
    offlineStorage.set({
      usageBytes: typeof estimate.usage === 'number' ? estimate.usage : null,
      quotaBytes: typeof estimate.quota === 'number' ? estimate.quota : null,
    })
  } catch {
    // No StorageManager (older browsers) — the UI simply shows the cap only.
  }
}

/**
 * Boot: mirror rows, verify stored bytes, reconcile against the library, sync
 * native pins, resume the pump. Safe to call more than once (the library load
 * calls it again with the catalog in place).
 */
export async function initOfflineDownloads(): Promise<void> {
  await restoreOfflineRows()
  const rows = rowList()
  // A listing that FAILED is unknown, not empty: marking every ready row
  // failed on a bridge hiccup would be a false accusation and would throw
  // away the user's only visibility into their downloads. The executors throw
  // when storage is unavailable; only a real listing can prove drift.
  const stored = await executor().list().catch(() => null)
  if (stored) {
    const storedIds = new Set(stored.map((entry) => entry.trackId))
    const drifted: OfflineRow[] = []
    for (const row of rows) {
      if (row.state === 'ready' && !storedIds.has(row.trackId)) {
        drifted.push({ ...row, state: 'failed', lastError: 'The downloaded file is no longer on this device — tap retry.' })
      }
    }
    if (drifted.length > 0) {
      setOfflineRows(drifted)
      await bulkPutOfflineDownloads(drifted)
    }
  }

  const lib = get(library)
  if (lib.length > 0) {
    const reconciled = reconcileOfflineRows(rowList(), new Set(lib.map((t) => t.trackId)), Date.now())
    if (reconciled.changed) {
      setOfflineRows(reconciled.rows)
      await bulkPutOfflineDownloads(reconciled.rows)
    }
  }

  await syncNativeOfflinePins()
  await refreshOfflineStorage()

  if (!initialized) {
    initialized = true
    // Network transitions resume the pump. The subscription lives for the
    // session (module singleton) — never per component.
    let wasOffline = isConfirmedOffline()
    let wasCellular = isCellularNow()
    // The network store IS the transition edge — no polling.
    networkStatusStore.subscribe(() => {
      const offline = isConfirmedOffline()
      const cellular = isCellularNow()
      const backOnline = wasOffline && !offline
      const wifiBack = wasCellular && !cellular
      // A connection return resumes the rows that FAILED while it was gone
      // (a dropped connection used to leave every started download `failed`,
      // so the user had to tap Retry on each one). Bounded by the attempt
      // count; a paused queue stays paused (the pump gate below).
      if (backOnline || wifiBack) void resumeFailedDownloads()
      wasOffline = offline
      wasCellular = cellular
    })
    // The server config (and therefore URL building) can arrive after boot.
    settings.subscribe(() => {
      if (getCachedConfig()) void pumpOfflineDownloads()
    })
  }

  void pumpOfflineDownloads()
}
