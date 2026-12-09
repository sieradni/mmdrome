/**
 * Native offline executor (2026-12-07).
 *
 * The iOS loader already owns the hard parts (resume/continuation, size and
 * zero-frame truth gates, variant-aware serving). This adapter only asks the
 * plugin to download one RAW track at a time into the DURABLE offline
 * directory and watches the progress event stream for its verdict — it never
 * touches the engine's preload chain, whose generation guard correctly drops
 * work when the queue changes but must never drop a user download.
 *
 * Cancellation is acknowledged LOCALLY: the pending promise is rejected here
 * rather than waiting for a native echo, because a fast cancel→retry would
 * otherwise let the old transfer's verdict reach the new listener. The native
 * manager suppresses verdicts for cancelled items for the same reason.
 */

import { BackgroundAudio } from '../nativePlugin'
import type { DownloadExecutor, OfflineExecutorEvent } from './types'

type NativeOfflineEvent = {
  trackId: string
  state: 'progress' | 'done' | 'failed' | 'gone'
  bytes?: number
  total?: number
  error?: string
}

let listening = false
let forward: ((event: NativeOfflineEvent) => void) | null = null
/** One pending download at a time (the native manager is serial), keyed by id
 *  so a cancel can reject exactly the transfer it names. */
const pending = new Map<string, (error: Error) => void>()

function ensureListener(): void {
  if (listening) return
  listening = true
  void BackgroundAudio.addListener('offlineDownloadProgress', (event) => {
    forward?.(event as NativeOfflineEvent)
  }).catch(() => {
    listening = false
  })
}

interface NativeOfflineState {
  trackId: string
  bytes?: number
}

async function readState(): Promise<NativeOfflineState[]> {
  try {
    const result = await BackgroundAudio.getOfflineState()
    return Array.isArray(result?.tracks) ? result.tracks : []
  } catch {
    return []
  }
}

/** The boot truth read: a bridge failure must surface as UNKNOWN (throw), not
 *  as an empty device — `initOfflineDownloads` only marks drift from a real
 *  listing. */
async function readStateOrThrow(): Promise<NativeOfflineState[]> {
  const result = await BackgroundAudio.getOfflineState()
  if (!Array.isArray(result?.tracks)) throw new Error('Offline state is unavailable')
  return result.tracks
}

export const nativeDownloadExecutor: DownloadExecutor = {
  kind: 'native',

  download(request, onEvent: (event: OfflineExecutorEvent) => void) {
    ensureListener()
    return new Promise<void>((resolve, reject) => {
      let settled = false
      let handler: ((event: NativeOfflineEvent) => void) | null = null
      const finish = (error?: Error): void => {
        if (settled) return
        settled = true
        if (handler && forward === handler) forward = null
        pending.delete(request.trackId)
        if (error) reject(error)
        else resolve()
      }
      handler = (event: NativeOfflineEvent): void => {
        if (settled || event.trackId !== request.trackId) return
        if (event.state === 'progress') {
          onEvent({
            type: 'progress',
            trackId: request.trackId,
            bytes: event.bytes ?? 0,
            total: typeof event.total === 'number' && event.total > 0 ? event.total : null,
          })
          return
        }
        if (event.state === 'done') {
          onEvent({ type: 'done', trackId: request.trackId, bytes: event.bytes ?? request.expectedBytes ?? 0 })
          finish()
          return
        }
        if (event.state === 'gone') {
          finish(new Error('Download cancelled'))
          return
        }
        const message = event.error?.trim() || 'Download failed'
        onEvent({ type: 'failed', trackId: request.trackId, error: message })
        finish(new Error(message))
      }
      forward = handler
      pending.set(request.trackId, (error) => finish(error))
      // A build without the offline plugin rejects (or, on a stub bridge,
      // throws) — both must land as a failed row, never a hanging promise.
      try {
        void BackgroundAudio.downloadTracks({
          tracks: [{
            trackId: request.trackId,
            url: request.url,
            size: request.expectedBytes ?? 0,
          }],
        }).catch((err: unknown) => {
          const message = err instanceof Error ? err.message : String(err)
          if (!settled) onEvent({ type: 'failed', trackId: request.trackId, error: message })
          finish(new Error(message))
        })
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        if (!settled) onEvent({ type: 'failed', trackId: request.trackId, error: message })
        finish(new Error(message))
      }
    })
  },

  cancel(trackId) {
    const rejectPending = pending.get(trackId)
    if (rejectPending) {
      pending.delete(trackId)
      rejectPending(new Error('Download cancelled'))
    }
    void BackgroundAudio.cancelDownload({ trackId }).catch(() => {})
  },

  async remove(trackId) {
    await BackgroundAudio.removeDownload({ trackId }).catch(() => {})
  },

  async has(trackId) {
    const rows = await readState()
    return rows.some((row) => row.trackId === trackId)
  },

  async list() {
    return readStateOrThrow()
  },

  async bytes(trackId) {
    const rows = await readState()
    return rows.find((row) => row.trackId === trackId)?.bytes ?? null
  },

  async audioUrl() {
    // The native engine resolves its own file from the loader cache; no URL
    // ever crosses the bridge for offline playback.
    return null
  },

  async artUrl() {
    return null
  },
}
