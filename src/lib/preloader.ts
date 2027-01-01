import { get } from 'svelte/store'
import { settings, currentTrack, queue } from '../stores/appState'
import { emitPreloadEvent, resetLoadStatusForTests } from '../stores/loadStatus'
import { advanceTargetIndex } from './queueMutation'
import { dbgDanger } from './debugLog'
import { isAvailableOffline, resolveOfflineAudioUrl } from './offlineManager'
import { trackIdFromStreamCacheKey } from './offline/offlineCore'
import { isConfirmedOffline } from './networkMode'
// NOTE: the preloader deliberately does NOT read effectiveLowData — the LDM
// plan's Principle (docs/plans/2026-09-06, §2) keeps auto-preload ON under
// low data mode: it is bounded to the next few tracks, serialized one-fetch-
// per-tick, and is exactly what makes LDM streaming viable on a marginal
// connection. The 2026-09-06 commit shipped a poll bail against the plan's
// own Principle (its §4 table row 3); corrected 2026-09-07.

const CACHE_NAME = 'mmdrome-preload-cache'
const MAX_CACHE_ENTRIES = 50
/** One fetch per tick: the queue's order IS the priority (the next track must
 *  never wait behind track 5's download on a slow connection), and a tick
 *  cadence of 1 s re-attempts the head after a failure — offline blips and
 *  captive portals self-heal on a later tick without any event wiring. */

/** Preload fetch INACTIVITY timeout (the old 15 s TOTAL abort kept aborting
 *  healthy-but-slow downloads every 15 s, so their row's byte progress moved
 *  briefly then froze in a restart loop — the user's "brief period of
 *  movement but mainly frozen" report). The timer re-arms on EVERY streamed
 *  chunk, so only a genuinely stalled connection (no bytes for 20 s) is
 *  abandoned — and the next tick retries the same head row from scratch. */
const FETCH_TIMEOUT_MS = 20000
/** Test hook target: the effective inactivity window (tests shrink it so an
 *  abort is observable without waiting 20 s of wall clock). */
let fetchTimeoutMs = FETCH_TIMEOUT_MS
/** Non-ok responses are the SERVER's verdict (unlike a fetch exception, which
 *  is the network's) — two of them mark the row dead for the session so one
 *  vanished file can't head-of-line block the whole preload window. */
const NON_OK_DEAD_THRESHOLD = 2

export type TrackUrlResolver = (trackId: string) => string

let getAudioEl: (() => HTMLAudioElement) | null = null
let pollTimer: ReturnType<typeof setInterval> | null = null
let urlForTrack: TrackUrlResolver | null = null
let unsubCurrentTrack: (() => void) | null = null
let unsubSettings: (() => void) | null = null
let blobUrls: Map<string, string> = new Map()
let preloading = false
/** Per-URL count of NON-OK responses this session; entries past the
 *  threshold move to `deadUrls` and are skipped by every later fill. */
const nonOkFailures: Map<string, number> = new Map()
const deadUrls: Set<string> = new Set()
/** Network-exception strike counter per URL — exists ONLY to throttle the
 *  danger log (strike 1, then every 8th): an outage retries the head row
 *  every tick, and an unthrottled log would flood the 1000-entry debug ring
 *  in ~16 min — exactly when you're debugging a dead connection. Cleared on
 *  success. Deliberately separate from `nonOkFailures` (the server's verdict
 *  has its own bounded lifetime via the dead threshold; network errors never
 *  count toward it). */
const netLogStrikes: Map<string, number> = new Map()

export function setup(getEl: () => HTMLAudioElement, resolver: TrackUrlResolver): void {
  teardown()
  getAudioEl = getEl
  urlForTrack = resolver

  let prevId: string | null = get(currentTrack)?.trackId ?? null
  unsubCurrentTrack = currentTrack.subscribe(track => {
    if (prevId && track && track.trackId !== prevId && urlForTrack) {
      cleanup(urlForTrack(prevId), prevId)
    }
    prevId = track?.trackId ?? null
  })

  unsubSettings = settings.subscribe(s => {
    const n = s.preloadTracks ?? 0
    const wasRunning = pollTimer !== null
    const shouldRun = n > 0
    if (shouldRun && !wasRunning) {
      pollTimer = setInterval(poll, 1000)
    } else if (!shouldRun && pollTimer !== null) {
      clearInterval(pollTimer)
      pollTimer = null
    }
  })
}

export function teardown(): void {
  if (pollTimer) { clearInterval(pollTimer); pollTimer = null }
  if (unsubCurrentTrack) { unsubCurrentTrack(); unsubCurrentTrack = null }
  if (unsubSettings) { unsubSettings(); unsubSettings = null }
  getAudioEl = null
  urlForTrack = null
}

/**
 * Cache-first src resolution. Order (2026-12-07):
 *   1. USER DOWNLOADS — keyed by trackId, so they survive password rotation and
 *      transcode-settings changes (and are never touched by this preloader's
 *      FIFO trim or its per-track cleanup).
 *   2. the rolling preload cache — keyed by the EXACT resolved URL (transcode
 *      params included), so it only hits when the preloader warmed THAT url.
 *   3. the raw URL — a miss must never hard-fail a load; the element streams
 *      and the transport's retry chain owns a dead connection.
 */
/** Which layer answered a resolve (the offline load policy needs it: only a
 *  `network` answer must be refused when the connection is confirmed dead). */
export type ResolvedAudioSource = 'download' | 'preload' | 'network'

export async function resolveSrcInfo(url: string, trackId?: string): Promise<{ url: string; source: ResolvedAudioSource }> {
  if (trackId) {
    const offline = await resolveOfflineAudioUrl(trackId).catch(() => null)
    if (offline) return { url: offline, source: 'download' }
  }
  try {
    const cache = await caches.open(CACHE_NAME)
    let match = await cache.match(url)
    // By-ID fallback (2026-12-12, cold offline boot): an entry cached under
    // DIFFERENT stream params (a transcode-mode change, a rotated auth token)
    // is still this song's audio, so offline ANY copy beats a dead stream. It
    // is CONFIRMED-OFFLINE ONLY: online the exact URL stays authoritative,
    // because serving a cached raw file for a transcode request would silently
    // ignore the user's data-saving choice (and native's rule is
    // preserve-UNLESS-upgrade — a lower variant may never answer a higher
    // request).
    if (!match && trackId && isConfirmedOffline()) {
      for (const request of await cache.keys()) {
        if (trackIdFromStreamCacheKey(request.url) === trackId) {
          match = await cache.match(request)
          if (match) break
        }
      }
    }
    if (match) {
      // One URL per cached file. Minting a new one on every resolve took the old
      // one away from the element that was playing it.
      const existing = blobUrls.get(url)
      if (existing) return { url: existing, source: 'preload' }
      const blob = await match.blob()
      const blobUrl = URL.createObjectURL(blob)
      blobUrls.set(url, blobUrl)
      return { url: blobUrl, source: 'preload' }
    }
  } catch {}
  return { url, source: 'network' }
}

/** The URL only — every caller that just needs bytes keeps this shape. */
export async function resolveSrc(url: string, trackId?: string): Promise<string> {
  return (await resolveSrcInfo(url, trackId)).url
}

/** Longer than the longest crossfade: the song a fade leaves keeps playing from
 *  its URL after the next one has become the current track. */
const REVOKE_DELAY_MS = 20_000

function revokeBlobUrl(url: string): void {
  const old = blobUrls.get(url)
  if (!old) return
  blobUrls.delete(url)
  const timer = setTimeout(() => URL.revokeObjectURL(old), REVOKE_DELAY_MS) as unknown as { unref?: () => void }
  timer.unref?.()
}

export async function cleanup(url: string, trackId?: string): Promise<void> {
  // The URL holds the whole file in memory; the next play mints a new one.
  revokeBlobUrl(url)
  // Offline this may be the only copy, and nothing can fetch it again: keep it
  // so the user can go back to the song. The entry limit still bounds the cache.
  if (isConfirmedOffline()) return
  if (trackId) emitPreloadEvent({ type: 'evict', trackId })
  try {
    const cache = await caches.open(CACHE_NAME)
    await cache.delete(url)
  } catch {}
}

/**
 * A transcode-affecting settings change (mode/format/bitrate/probe fallback)
 * rewrites the stream-URL query, so preloaded entries keyed by the OLD URLs
 * can never match again — dead cache slots the FIFO would only evict after 50
 * new fills. Swept (fire-and-forget) from the manager's transcode-change edge;
 * web-only (the native loader has its own disk cache). No-op without the
 * Cache Storage API (old browsers / Node tests).
 */
export async function sweepStaleTranscodeEntries(): Promise<void> {
  // The store mirrors cache keys by trackId — a param rewrite orphans every
  // entry, so the map resets alongside the cache (never show stale "cached").
  emitPreloadEvent({ type: 'reset' })
  try {
    if (typeof caches === 'undefined') return
    const cache = await caches.open(CACHE_NAME)
    const keys = await cache.keys()
    await Promise.all(keys.map((req) => {
      const u = new URL(req.url)
      // Entries WITHOUT a format param are current raw URLs; entries WITH one
      // are transcode-era keys — stale once the params changed.
      return u.searchParams.has('format') ? cache.delete(req) : Promise.resolve()
    }))
  } catch {}
}

function poll(): void {
  void pollOnce()
}

/** The element holds the whole current file: the range containing the
 *  playhead extends to (metadata) duration − ε. Measured from the PLAYHEAD's
 *  range — a buffered tail behind a gap doesn't count (the element still
 *  fetches the gap when the playhead reaches it). ε covers encoder padding:
 *  metadata duration can exceed the real file by a moment. */
function bufferCoversEnd(el: HTMLAudioElement, metaDur: number): boolean {
  try {
    const b = el.buffered
    for (let i = 0; i < b.length; i++) {
      if (b.start(i) <= el.currentTime && el.currentTime <= b.end(i)) {
        return b.end(i) >= metaDur - 0.75
      }
    }
  } catch { /* TimeRanges on a torn-down element */ }
  return false
}

/** The poll body, awaitable for tests (the `__setScannerDeps` hook precedent)
 *  — production callers go through `poll` (fire-and-forget). */
async function pollOnce(): Promise<void> {
  const el = getAudioEl?.()
  if (!el || el.paused || preloading || !urlForTrack) return
  const metaDur = get(currentTrack)?.duration ?? 0
  if (!metaDur) return
  const remaining = metaDur - el.currentTime
  // Fill-start policy: near the end (the classic bandwidth-sharing guard) OR
  // as soon as the element has ALREADY buffered the whole current file — full
  // coverage means streaming the current track needs no more bandwidth, so
  // the serialized window fill is free bandwidth and the offline buffer
  // starts minutes earlier than the 30 s rule on connections that download
  // ahead. Browsers that cap their buffer below the file length never
  // satisfy the coverage check and fall back to the time rule.
  if (remaining > 30 && !bufferCoversEnd(el, metaDur)) return

  const n = get(settings).preloadTracks ?? 0
  if (n === 0) return

  await preloadNext(n)
}

/** Test hook: runs the full poll body (gates included) and resolves when the
 *  fill attempt has settled — deterministic tests without timer juggling. */
export function __pollForTests(): Promise<void> {
  return pollOnce()
}

/** Test hook: shrinks the inactivity window so an abort is observable without
 *  waiting the full 20 s of wall clock. Production never calls this. */
export function __setFetchTimeoutForTests(ms: number): void {
  fetchTimeoutMs = ms
}

/** Test hook: clears the session-lifetime failure books (production keeps
 *  them for the whole session; tests need per-test isolation). */
export function __resetForTests(): void {
  nonOkFailures.clear()
  deadUrls.clear()
  netLogStrikes.clear()
  blobUrls.clear()
  resetLoadStatusForTests()
}

async function enforceCacheLimit(): Promise<void> {
  try {
    const cache = await caches.open(CACHE_NAME)
    const keys = await cache.keys()
    if (keys.length > MAX_CACHE_ENTRIES) {
      const toDelete = keys.slice(0, keys.length - MAX_CACHE_ENTRIES)
      await Promise.all(toDelete.map(req => {
        const url = req.url
        revokeBlobUrl(url)
        return cache.delete(req)
      }))
    }
  } catch {}
}

/**
 * Streams a response into the Cache API while reporting byte progress.
 * Progress is HONEST: it reports only when the server sent a Content-Length.
 * Without one (chunked/transcoded streams) the entry stays indeterminate and
 * the UI pulses instead of filling. Non-streamable stubs (tests) and missing
 * bodies fall back to a direct put — the body is never consumed unless the
 * stream branch runs.
 */
async function putWithProgress(
  cache: Cache,
  url: string,
  res: Response,
  report: (progress: number) => void,
): Promise<void> {
  const body = (res as unknown as { body?: unknown }).body as ReadableStream<Uint8Array> | null | undefined
  const lengthRaw = typeof res.headers?.get === 'function' ? res.headers.get('content-length') : null
  const total = lengthRaw !== null ? Number(lengthRaw) : NaN
  const canStream = !!body && typeof body.getReader === 'function' && isFinite(total) && total > 0
  if (!canStream) {
    await cache.put(url, res)
    return
  }
  const reader = (body as ReadableStream<Uint8Array>).getReader()
  const chunks: Uint8Array[] = []
  let loaded = 0
  let lastReported = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    if (value) {
      chunks.push(value)
      loaded += value.byteLength
    }
    const p = loaded / (total as number)
    if (p - lastReported >= 0.05 || p >= 1) {
      lastReported = p
      report(Math.min(p, 1))
    }
  }
  const blob = new Blob(chunks as BlobPart[])
  await cache.put(url, new Response(blob, { status: res.status, statusText: res.statusText, headers: res.headers }))
}

/** One serial fetch: the head of the upcoming window, skipping rows already
 *  cached or marked dead. Called once per poll tick, so the queue order becomes
 *  the priority order (the next track fills first) and a failed fetch is
 *  naturally retried by the next tick. Returns the fetched id, or null.
 *
 *  Store mirror: every branch reports the row's preload entry — `done` for
 *  cache hits (this is also how rows cached by an earlier session surface),
 *  `start`/`progress`/`done` across a fetch, `evict` on a retryable failure
 *  (back to queued), `dead` past the strike threshold. */
async function fillOne(
  nextIds: string[],
  cache: Cache,
  resolver: TrackUrlResolver,
): Promise<string | null> {
  for (const id of nextIds) {
    const url = resolver(id)
    if (!url) return null
    if (deadUrls.has(url)) {
      emitPreloadEvent({ type: 'dead', trackId: id })
      continue
    }
    // A download is the better copy and is played first: nothing to fetch. It is
    // not reported as a preload, which would outlive the download's removal.
    if (isAvailableOffline(id)) continue
    const exists = await cache.match(url)
    if (exists) {
      emitPreloadEvent({ type: 'done', trackId: id })
      continue
    }
    emitPreloadEvent({ type: 'start', trackId: id })
    const controller = new AbortController()
    // INACTIVITY timer: re-arms on every streamed chunk (see FETCH_TIMEOUT_MS).
    // The putWithProgress report callback doubles as the re-arm hook — progress
    // events and liveness are the same fact.
    let timer = setTimeout(() => controller.abort(), fetchTimeoutMs)
    const rearm = (): void => {
      clearTimeout(timer)
      timer = setTimeout(() => controller.abort(), fetchTimeoutMs)
    }
    try {
      const res = await fetch(url, { signal: controller.signal })
      if (res.ok) {
        await putWithProgress(cache, url, res, (progress) => {
          rearm()
          emitPreloadEvent({ type: 'progress', trackId: id, progress })
        })
        nonOkFailures.delete(url)
        netLogStrikes.delete(url)
        emitPreloadEvent({ type: 'done', trackId: id })
        return id
      }
      // The server answered and said no. Count it; past the threshold the row
      // is dead for the session (a vanished/404 file must not block every
      // later row in the window head-of-line). Network EXCEPTIONS never count
      // — those self-heal when the connection returns.
      const fails = (nonOkFailures.get(url) ?? 0) + 1
      nonOkFailures.set(url, fails)
      if (fails >= NON_OK_DEAD_THRESHOLD) {
        deadUrls.add(url)
        emitPreloadEvent({ type: 'dead', trackId: id })
        dbgDanger('playback', `preload dead: HTTP ${res.status} ×${fails} row=${id}`)
      } else {
        emitPreloadEvent({ type: 'evict', trackId: id })
        dbgDanger('playback', `preload failed: HTTP ${res.status} row=${id} (strike ${fails}/${NON_OK_DEAD_THRESHOLD})`)
      }
    } catch (err) {
      // Abort/timeout/network: leave the slot uncached — the next tick's
      // window recomputes (a changed queue just re-ranks the priorities) and
      // retries this row only if it still belongs.
      // Danger log, throttled (see netLogStrikes): the timeout/network
      // discrimination is the flaky-connection evidence — a preloader fetch
      // competing with the active stream shows up as repeated inactivity
      // timeouts on the SAME rows (ledger #5's correlation question).
      // Deliberately NO URL text: Subsonic URLs carry token/salt/password
      // params — the dump-scrub rule applies to log messages too.
      const strikes = (netLogStrikes.get(url) ?? 0) + 1
      netLogStrikes.set(url, strikes)
      if (strikes === 1 || strikes % 8 === 0) {
        const reason = controller.signal.aborted
          ? `timeout: no bytes for ${Math.round(fetchTimeoutMs / 1000)}s`
          : `network: ${err instanceof Error ? err.message : String(err)}`
        dbgDanger('playback', `preload ${reason} row=${id} (strike ${strikes})`)
      }
      emitPreloadEvent({ type: 'evict', trackId: id })
    } finally {
      clearTimeout(timer)
    }
    // A non-ok response also stops this tick's fill; the next tick retries
    // (unless the row went dead).
    return null
  }
  return null
}

async function preloadNext(n: number): Promise<void> {
  preloading = true
  try {
    // Bail when playback stopped mid-fill: a paused element means the poll
    // gate would block further work anyway. (Deliberately NO low-data bail:
    // auto-preload stays ON under LDM by plan Principle — the serialized
    // one-fetch-per-tick cadence is the bandwidth control, not a mode gate.)
    const el = getAudioEl?.()
    if (!el || el.paused) return
    const q = get(queue)
    const ids = [...q.userQueue, ...q.autoQueue]
    // Playing-track-aware start (advanceTargetIndex) — the SAME function the
    // crossfade arm uses (playbackManager._setupNextTrack), so the preload
    // never disagrees with it: after an active-row removal the row AT
    // activeIndex IS the next row (the playing track left the queue), and a
    // plain `activeIndex + 1` would warm the cache one PAST the next-to-play
    // row. Normal case: target = activeIndex + 1, identical to the old math.
    const idx = advanceTargetIndex(q, ids, get(currentTrack)?.trackId)
    if (idx < 0 || idx >= ids.length) return
    const nextIds = ids.slice(idx, idx + n)
    if (nextIds.length === 0) return
    const cache = await caches.open(CACHE_NAME)
    const resolver = urlForTrack
    if (!resolver) return
    const filled = await fillOne(nextIds, cache, resolver)
    if (filled) await enforceCacheLimit()
  } catch {} finally {
    preloading = false
  }
}
