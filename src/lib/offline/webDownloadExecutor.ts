/**
 * Web offline executor (2026-12-07).
 *
 * Storage is Cache Storage in a DEDICATED bucket keyed by a synthetic
 * same-origin URL — never the stream URL. Two consequences that matter:
 *  - the rolling preload cache (and its FIFO trim, its per-track-change
 *    cleanup, and the transcode sweep) can never delete a download;
 *  - rotating the Subsonic password/token or changing transcode settings does
 *    not orphan the bytes, because the key is the track id, not the URL.
 *
 * The transfer reuses the preload contract's honesty rules: serialized by the
 * manager, an INACTIVITY timeout re-armed on every chunk, and progress only
 * when the response announced a Content-Length.
 */

import { get } from 'svelte/store'
import { currentTrack } from '../../stores/appState'
import type { DownloadExecutor, OfflineExecutorEvent } from './types'

const AUDIO_CACHE = 'mmdrome-offline-v1'
const ART_CACHE = 'mmdrome-offline-art-v1'
const AUDIO_PREFIX = '/__offline/'
const ART_PREFIX = '/__offline-art/'
const INACTIVITY_TIMEOUT_MS = 20_000

const controllers = new Map<string, AbortController>()
const blobUrls = new Map<string, string>()
/** Mint order of the audio blob URLs held above (oldest first). */
const blobOrder: string[] = []
const artUrls = new Map<string, string>()

/** How many minted AUDIO blob URLs stay alive at once. Each one pins a whole
 *  file: without a cap the map grew by one file for every download the user
 *  ever played — a leak of the downloads' total size on a phone. A crossfade
 *  needs at most three live at a time (two elements plus the armed target), so
 *  four is headroom. Revoking drops the map entry too, so the next resolve
 *  simply mints a fresh URL from the stored bytes. */
const MAX_AUDIO_BLOB_URLS = 4

function rememberBlobUrl(trackId: string, url: string): void {
  blobUrls.set(trackId, url)
  blobOrder.push(trackId)
  // The song that is playing keeps its URL however old it is: taking it away
  // breaks the next seek.
  const playing = get(currentTrack)?.trackId
  while (blobOrder.length > MAX_AUDIO_BLOB_URLS) {
    const at = blobOrder.findIndex((id) => id !== playing)
    const [oldest] = blobOrder.splice(at, 1)
    const old = blobUrls.get(oldest)
    if (!old) continue
    URL.revokeObjectURL(old)
    blobUrls.delete(oldest)
  }
}

function originBase(): string {
  try {
    return globalThis.location?.origin ?? 'http://localhost'
  } catch {
    return 'http://localhost'
  }
}

function keyUrl(prefix: string, trackId: string): string {
  return `${originBase()}${prefix}${encodeURIComponent(trackId)}`
}

function hasCacheApi(): boolean {
  return typeof caches !== 'undefined' && typeof Response !== 'undefined'
}

async function matchAudio(trackId: string): Promise<Response | null> {
  if (!hasCacheApi()) return null
  try {
    const cache = await caches.open(AUDIO_CACHE)
    return (await cache.match(keyUrl(AUDIO_PREFIX, trackId))) ?? null
  } catch {
    return null
  }
}

async function matchArt(trackId: string): Promise<Response | null> {
  if (!hasCacheApi()) return null
  try {
    const cache = await caches.open(ART_CACHE)
    return (await cache.match(keyUrl(ART_PREFIX, trackId))) ?? null
  } catch {
    return null
  }
}

/** A blob URL for the downloaded audio, minted once per stored file. */
async function audioUrl(trackId: string): Promise<string | null> {
  const existing = blobUrls.get(trackId)
  if (existing) return existing
  const match = await matchAudio(trackId)
  if (!match) return null
  try {
    const blob = await match.blob()
    const url = URL.createObjectURL(blob)
    rememberBlobUrl(trackId, url)
    return url
  } catch {
    return null
  }
}

async function artUrl(trackId: string): Promise<string | null> {
  const existing = artUrls.get(trackId)
  if (existing) return existing
  const match = await matchArt(trackId)
  if (!match) return null
  try {
    const blob = await match.blob()
    const url = URL.createObjectURL(blob)
    artUrls.set(trackId, url)
    return url
  } catch {
    return null
  }
}

/** Cover art is best effort: a failed thumb never fails the audio download. */
async function storeArt(trackId: string, url: string): Promise<void> {
  if (!hasCacheApi() || !url) return
  try {
    const res = await fetch(url, { cache: 'no-store' })
    if (!res.ok) return
    const cache = await caches.open(ART_CACHE)
    await cache.put(keyUrl(ART_PREFIX, trackId), res)
  } catch {
    // Offline art is a nicety; never surface it as a download failure.
  }
}

async function storeAudio(
  trackId: string,
  url: string,
  onEvent: (event: OfflineExecutorEvent) => void,
): Promise<number> {
  if (!hasCacheApi()) throw new Error('Storage is unavailable in this browser')
  const controller = new AbortController()
  controllers.set(trackId, controller)
  let timer = setTimeout(() => controller.abort(), INACTIVITY_TIMEOUT_MS)
  const rearm = (): void => {
    clearTimeout(timer)
    timer = setTimeout(() => controller.abort(), INACTIVITY_TIMEOUT_MS)
  }
  try {
    const res = await fetch(url, { signal: controller.signal })
    if (!res.ok) throw new Error(`Server returned HTTP ${res.status}`)
    const declared = Number(res.headers.get('content-length'))
    const total = isFinite(declared) && declared > 0 ? declared : null
    const body = res.body as ReadableStream<Uint8Array> | null
    const cache = await caches.open(AUDIO_CACHE)

    if (!body || typeof body.getReader !== 'function') {
      // Non-streamable body (older engines / opaque test stubs): total size is
      // only knowable after the blob lands.
      const blob = await res.blob()
      if (blob.size < 4096) throw new Error('Downloaded file is too small to be audio')
      await cache.put(keyUrl(AUDIO_PREFIX, trackId), new Response(blob, { status: 200, headers: res.headers }))
      onEvent({ type: 'progress', trackId, bytes: blob.size, total: blob.size })
      return blob.size
    }

    const reader = body.getReader()
    const chunks: Uint8Array[] = []
    let loaded = 0
    let lastReported = 0
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (value) {
        chunks.push(value)
        loaded += value.byteLength
        rearm()
        if (total !== null && (loaded / total - lastReported >= 0.05 || loaded >= total)) {
          lastReported = loaded / total
          onEvent({ type: 'progress', trackId, bytes: loaded, total })
        }
      }
    }
    if (loaded < 4096) throw new Error('Downloaded file is too small to be audio')
    // A body shorter than the announced length is a truncated transfer — the
    // exact failure the native loader's byte gate rejects. Never store it.
    if (total !== null && loaded < total) {
      throw new Error(`Transfer cut short (${loaded} of ${total} bytes)`)
    }
    const blob = new Blob(chunks as BlobPart[])
    await cache.put(keyUrl(AUDIO_PREFIX, trackId), new Response(blob, { status: 200, headers: res.headers }))
    return loaded
  } finally {
    clearTimeout(timer)
    controllers.delete(trackId)
  }
}

export const webDownloadExecutor: DownloadExecutor = {
  kind: 'web',

  async download(request, onEvent) {
    onEvent({ type: 'progress', trackId: request.trackId, bytes: 0, total: null })
    const bytes = await storeAudio(request.trackId, request.url, onEvent)
    await storeArt(request.trackId, request.coverUrl ?? '')
    onEvent({ type: 'done', trackId: request.trackId, bytes })
  },

  cancel(trackId) {
    controllers.get(trackId)?.abort()
    controllers.delete(trackId)
  },

  async remove(trackId) {
    const url = blobUrls.get(trackId)
    if (url) {
      URL.revokeObjectURL(url)
      blobUrls.delete(trackId)
    }
    const slot = blobOrder.indexOf(trackId)
    if (slot >= 0) blobOrder.splice(slot, 1)
    const art = artUrls.get(trackId)
    if (art) {
      URL.revokeObjectURL(art)
      artUrls.delete(trackId)
    }
    if (!hasCacheApi()) return
    try {
      const audio = await caches.open(AUDIO_CACHE)
      await audio.delete(keyUrl(AUDIO_PREFIX, trackId))
      const covers = await caches.open(ART_CACHE)
      await covers.delete(keyUrl(ART_PREFIX, trackId))
    } catch {
      // Removal is best effort; the row is dropped by the caller either way.
    }
  },

  async has(trackId) {
    return (await matchAudio(trackId)) !== null
  },

  // THROWS when storage is unreadable: the boot reconcile treats a failure as
  // "unknown" and skips drift marking. Returning [] here would accuse every
  // ready row of being gone.
  async list() {
    if (!hasCacheApi()) throw new Error('Storage is unavailable in this browser')
    const cache = await caches.open(AUDIO_CACHE)
    const keys = await cache.keys()
    const out: Array<{ trackId: string }> = []
    for (const request of keys) {
      const path = new URL(request.url).pathname
      const index = path.indexOf(AUDIO_PREFIX)
      if (index < 0) continue
      const raw = path.slice(index + AUDIO_PREFIX.length)
      if (!raw) continue
      out.push({ trackId: decodeURIComponent(raw) })
    }
    return out
  },

  async bytes(trackId) {
    const match = await matchAudio(trackId)
    if (!match) return null
    try {
      const blob = await match.blob()
      return blob.size
    } catch {
      return null
    }
  },

  audioUrl,
  artUrl,
}
