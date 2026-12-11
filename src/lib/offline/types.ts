/**
 * Offline downloads — shared model (2026-12-07).
 *
 * A download is CONTENT, not a queue occurrence: the same song may sit in the
 * user queue any number of times, but it has exactly one file. Everything here
 * is storage-shaped (`trackId` + `variant`), never occurrence-shaped.
 *
 * The policy layer (`offlineCore.ts`) is pure and platform-free; the two
 * executors (`webDownloadExecutor.ts`, `nativeDownloadExecutor.ts`) are thin
 * adapters — the same split as `playbackCore/types.ts` + its transports.
 */

export type OfflineState = 'queued' | 'downloading' | 'ready' | 'failed' | 'stale'

/** The raw variant is the ONLY variant downloads store (v1): offline playback
 *  must not depend on transcoding settings, and a raw file satisfies a
 *  transcoded request on both engines. */
export type OfflineVariant = 'raw'

export interface OfflineRow {
  trackId: string
  state: OfflineState
  /** Display snapshot so the Downloads surface renders before (or without)
   *  the library — and keeps honest names after a server id migration. */
  title: string
  artist: string
  album: string
  albumId?: string
  duration: number
  variant: OfflineVariant
  /** `baseUrl|username` this download belongs to (prune on server switch). */
  serverBaseKey: string
  /** Stored bytes (unknown until the transfer completes). */
  bytes?: number
  /** Server-announced size, carried from the selection so the capacity check
   *  can reserve room for a QUEUED/DOWNLOADING row before its bytes exist. */
  expectedBytes?: number
  attempts: number
  lastError?: string
  addedAt: number
  completedAt?: number
  /** Byte count re-verified against storage at the last reconcile. */
  verifiedAt?: number
}

/** What the UI knows about a track when asking for a download. */
export interface OfflineTrackRequest {
  trackId: string
  title: string
  artist: string
  album: string
  albumId?: string
  duration: number
  /** Server-announced size (Subsonic `size`), used for capacity planning. */
  size?: number
}

export interface OfflineDownloadRequest {
  trackId: string
  /** The RAW stream URL for THIS attempt. Never persisted: the URL carries
   *  auth/transcode params, while the file is keyed by trackId. */
  url: string
  /** Server-announced size, when known. */
  expectedBytes?: number
  /** 256 px cover art URL (optional — offline art keeps the UI readable). */
  coverUrl?: string
}

export type OfflineExecutorEvent =
  | { type: 'progress'; trackId: string; bytes: number; total: number | null }
  | { type: 'done'; trackId: string; bytes: number }
  | { type: 'failed'; trackId: string; error: string }

export interface DownloadExecutor {
  readonly kind: 'web' | 'native'
  /** Performs ONE download. Progress is reported through `onEvent`; the
   *  returned promise settles with the same terminal verdict, so the manager
   *  can advance its serial queue either way. */
  download(request: OfflineDownloadRequest, onEvent: (event: OfflineExecutorEvent) => void): Promise<void>
  /** Deletes the stored bytes for one track. */
  remove(trackId: string): Promise<void>
  /** True when bytes exist for the track (a cheap existence probe). */
  has(trackId: string): Promise<boolean>
  /** Every stored track and its byte count — the boot reconcile's single
   *  read (web: one Cache.keys scan; native: one plugin call). */
  list(): Promise<Array<{ trackId: string; bytes?: number }>>
  /** The stored byte count when cheaply knowable. */
  bytes(trackId: string): Promise<number | null>
  /** Web: a fresh blob URL for the stored audio. Native: null (the engine
   *  serves its own file and never sees a URL). */
  audioUrl(trackId: string): Promise<string | null>
  /** Web only: the cached 256 px cover blob URL. */
  artUrl(trackId: string): Promise<string | null>
  /** Cancels an in-flight download; a no-op when nothing is running. */
  cancel(trackId: string): void
}
