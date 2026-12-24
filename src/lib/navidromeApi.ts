import type { Track } from '../stores/appState'
import type { RawStructuredLyrics } from './lyricsCore'
import { writable } from 'svelte/store'
import { webdavFetch, authHeaders, buildWebdavUrl } from './webdavUtils'

import { md5 } from './md5'
import { recordAuthOutcome, authBaseKey, classifyConnectFailure, type ConnectFailure } from './authHealth'
import { dbgDanger } from './debugLog'

const API_VERSION = '1.16.1'
const CLIENT_NAME = 'mmdrome'

export interface SubsonicResponseData {
  'status': 'ok' | 'failed'
  'version': string
  'serverVersion'?: string
  'musicFolderCount'?: number
  error?: {
    'code': number
    'message': string
  }
  [key: string]: any
}

export interface SubsonicError extends Error {
  code: number
  subsonicCode: number
  /** The HTTP status when the failure came from the transport branch (a
   *  non-ok response, where `subsonicCode` is 0). The connect classifier needs
   *  it to tell a proxy's 401/403 rejection from an unreachable server. */
  httpStatus?: number
}

export interface ReplayGainValues {
  trackGain: number
  albumGain: number
}

export interface NavidromeContributor {
  role: string
  /** What the person did within the role, e.g. a performer's instrument. */
  subRole?: string
  artist: { id: string; name: string }
}

export interface NavidromeSong {
  id: string
  title: string
  artist: string
  album: string
  year?: number
  duration: number
  track?: number
  discNumber?: number
  genre?: string
  bitRate?: number
  size?: number
  suffix?: string
  contentType?: string
  artistId?: string
  albumId?: string
  created?: string
  albumArtist?: string
  /** The OpenSubsonic name for the album artist, and the only one Navidrome
   *  sends (server/subsonic/responses `OpenSubsonicChild`). */
  displayAlbumArtist?: string
  /** Every composer in one string; Navidrome sends no `composer`. */
  displayComposer?: string
  /** Every other credit, one row per person and role. Navidrome sends no
   *  `lyricist`/`producer`/`performer` fields; the role values are lowercase
   *  (model/participants.go). */
  contributors?: NavidromeContributor[]
  composer?: string
  performer?: string
  lyricist?: string
  writer?: string
  producer?: string
  conductor?: string
  orchestra?: string
  arranger?: string
  disc?: number
  totalDiscs?: number
  explicit?: boolean
  streamId?: string
  path?: string
  /** Hash-suffixed artwork id (e.g. `mf-<id>_<16hex>`); Navidrome populates
   *  it from `CoverArtID()` (server helpers.go `childFromMediaFile`). Requesting
   *  getCoverArt with this id lets the server answer
   *  `Cache-Control: public, max-age=31536000, immutable` (imghttp/headers.go
   *  matches the asserted hash) — no revalidation round trip on re-entry.
   *  Other servers omit the field → we fall back to the plain id. */
  coverArt?: string
  replayGain?: ReplayGainValues
  starred?: boolean | string
  userRating?: number
}

export interface NavidromeArtist {
  id: string
  name: string
  albumCount?: number
}

export interface NavidromeAlbum {
  id: string
  name: string
  artist: string
  artistId?: string
  year?: number
  genre?: string
  songCount?: number
  duration?: number
  created?: string
}

export interface NavidromeConnectionStatus {
  connected: boolean
  serverVersion?: string
  username?: string
  error?: string
  /** Why the connect failed, when it did: a credential rejection (`auth`) is
   *  not an unreachable server, and the surfaces say which one it was. Never
   *  set on a connected status. */
  failure?: ConnectFailure
}

export interface NavidromeLoadResult {
  loaded: number
  failed: number
  error?: string
  cached?: boolean
  /** Exact reason the cached library was served (`cache-reuse` when the live
   *  server's scan timestamp matched; `connection-fallback` when ping failed;
   *  `load-fallback` when song pagination failed; `auth-fallback` when the
   *  failure that forced the fallback was a credential REJECTION, which the
   *  surfaces report as a sign-in failure rather than as being offline).
   *  Replaces ambiguous `CACHED fallback` log text (D-04). */
  cacheReason?: 'cache-reuse' | 'connection-fallback' | 'load-fallback' | 'auth-fallback'
  /** The classified verdict of the failure that forced this load's fallback
   *  (absent on a load that succeeded or only reused cache). */
  failure?: ConnectFailure
  /** True when the load ended because the user cancelled it. A cancelled load
   *  NEVER applies a partial page-set (the library is untouched), so retrying
   *  is simply re-running the load through the existing Connect & Load Songs
   *  action; there is no separate Resume button. */
  cancelled?: boolean
}

export interface NavidromeConfig {
  baseUrl: string
  username: string
  password: string
}

function generateSalt(length: number = 16): string {
  const chars = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'
  let result = ''
  const cryptoObj = globalThis.crypto
  if (cryptoObj && cryptoObj.getRandomValues) {
    const bytes = cryptoObj.getRandomValues(new Uint8Array(length))
    for (let i = 0; i < length; i++) {
      result += chars[bytes[i] % chars.length]
    }
  } else {
    for (let i = 0; i < length; i++) {
      result += chars[Math.floor(Math.random() * chars.length)]
    }
  }
  return result
}

let _cachedAuthUsername: string | null = null
let _cachedAuthPassword: string | null = null
let _cachedAuthSalt: string | null = null
let _cachedAuthToken: string | null = null

/**
 * Session-STABLE salt: md5(password + salt). Every consumer of the auth
 * params — cover URLs (getCoverArt), stream URLs (stream.view), the SW cover
 * cache key, the preload Cache-API keys, the native snapshot cover URLs —
 * bakes these params into a URL that then acts as a CACHE KEY across requests
 * and sessions. A fresh random salt per process (the pre-2026-09-17 behavior)
 * rotated EVERY such URL on every app boot: the native snapshot 401'd after a
 * restart (DEVLOG 903), the server's `no-cache` + ETag revalidation never hit
 * (new URL = unconditional re-fetch), and the SW cover cache started every
 * session cold. The stored salt makes every such URL survive a restart.
 *
 * localStorage, deliberately: the read is SYNCHRONOUS, so the very first
 * buildAuthParams of a session reuses the previous session's salt — no async
 * hydration race before the first request, no db.ts import into this module
 * (Dexie would drag into every Node test importing navidromeApi). The salt is
 * NOT a credential: it is sent cleartext in every request URL by protocol
 * (Subsonic auth = the client supplies salt+token; the server validates
 * t === md5(password + s-as-sent), so ANY salt is valid — stability is purely
 * a cache-key concern). Storage unavailable/cleared → a fresh in-memory salt:
 * cold caches for one session, still fully correct. Reusing a stored salt
 * across a credential change is likewise valid — the new password yields a
 * new token, and art/cache identity is unaffected.
 */
const SALT_STORAGE_KEY = 'mmdrome:authSalt'
function readStoredSalt(): string | null {
  try {
    if (typeof localStorage !== 'undefined') {
      const existing = localStorage.getItem(SALT_STORAGE_KEY)
      if (existing) return existing
    }
  } catch {
    // Storage blocked (private mode / quota) — fall through.
  }
  return null
}

function storeSalt(salt: string): void {
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(SALT_STORAGE_KEY, salt)
  } catch {
    // In-memory only this session; caches stay cold but correct.
  }
}

function buildAuthParams(username: string, password: string, jsonFormat = true): Record<string, string> {
  if (username !== _cachedAuthUsername || password !== _cachedAuthPassword) {
    const stored = readStoredSalt()
    _cachedAuthSalt = stored ?? (() => {
      const fresh = generateSalt(16)
      storeSalt(fresh)
      return fresh
    })()
    _cachedAuthToken = md5(password + _cachedAuthSalt)
    _cachedAuthUsername = username
    _cachedAuthPassword = password
  }
  const params: Record<string, string> = {
    u: username,
    t: _cachedAuthToken!,
    s: _cachedAuthSalt!,
    v: API_VERSION,
    c: CLIENT_NAME,
  }
  if (jsonFormat) params.f = 'json'
  return params
}

function normalizeUrl(baseUrl: string): string {
  return baseUrl.trim().replace(/\/+$/, '')
}

function buildUrl(baseUrl: string, endpoint: string, params: Record<string, string | number>): string {
  const url = new URL(`${normalizeUrl(baseUrl)}/rest/${endpoint}`)
  Object.entries(params).forEach(([key, value]) => {
    url.searchParams.set(key, String(value))
  })
  return url.toString()
}

/**
 * Builds a /rest URL that appends `pairs` after the single-valued `params`, so
 * repeated query keys (e.g. `id=` for Subsonic `star`/`unstar`) survive.
 */
function buildRepeatedUrl(baseUrl: string, endpoint: string, params: Record<string, string | number>, pairs: [string, string][]): string {
  const url = new URL(`${normalizeUrl(baseUrl)}/rest/${endpoint}`)
  Object.entries(params).forEach(([key, value]) => {
    url.searchParams.set(key, String(value))
  })
  pairs.forEach(([key, value]) => url.searchParams.append(key, value))
  return url.toString()
}

const FETCH_TIMEOUT = 30000

/**
 * GET with an INACTIVITY timeout that covers the whole response. A server that
 * sends headers and then stalls is as dead as one that never answers, while a
 * large page still arriving over a slow link is not: every chunk restarts the
 * clock.
 */
export async function fetchText(url: string, timeoutMs = FETCH_TIMEOUT): Promise<{ res: Response; text: string }> {
  const controller = new AbortController()
  const expire = () => controller.abort(createSubsonicError(0, 'The server did not respond in time'))
  let timer = setTimeout(expire, timeoutMs)
  try {
    const res = await fetch(url, { method: 'GET', signal: controller.signal })
    const reader = res.body?.getReader()
    if (!reader) return { res, text: await res.text() }
    const decoder = new TextDecoder()
    let text = ''
    for (;;) {
      clearTimeout(timer)
      timer = setTimeout(expire, timeoutMs)
      const { done, value } = await reader.read()
      if (done) return { res, text: text + decoder.decode() }
      text += decoder.decode(value, { stream: true })
    }
  } finally {
    clearTimeout(timer)
  }
}

async function callSubsonic(
  config: NavidromeConfig,
  endpoint: string,
  extraParams: Record<string, string | number> = {},
): Promise<SubsonicResponseData> {
  return callSubsonicWithPairs(config, endpoint, extraParams, [])
}

/** Like {@link callSubsonic} but accepts repeated query keys for batch endpoints. */
async function callSubsonicWithPairs(
  config: NavidromeConfig,
  endpoint: string,
  extraParams: Record<string, string | number> = {},
  pairs: [string, string][] = [],
): Promise<SubsonicResponseData> {
  const params = { ...buildAuthParams(config.username, config.password), ...extraParams }
  const url = pairs.length > 0
    ? buildRepeatedUrl(config.baseUrl, endpoint, params, pairs)
    : buildUrl(config.baseUrl, endpoint, params)

  const { res, text } = await fetchText(url)

  if (!res.ok) {
    if (res.status === 0) throw createSubsonicError(0, 'Network request failed or timed out')
    throw createSubsonicError(0, `HTTP ${res.status}: ${res.statusText}`, res.status)
  }

  const contentType = res.headers.get('content-type') || ''
  if (contentType.includes('text/xml') || contentType.includes('application/xml')) {
    throw createSubsonicError(0, 'Server returned XML instead of JSON. Check if the API endpoint is correct.')
  }

  let data: any
  try {
    data = JSON.parse(text)
  } catch {
    throw createSubsonicError(0, 'Failed to parse server response as JSON')
  }

  const response = data['subsonic-response']
  if (!response) {
    throw createSubsonicError(0, 'Invalid response: missing subsonic-response element')
  }

  if (response['status'] === 'failed') {
    const code = response.error?.['code'] ?? 0
    const message = response.error?.['message'] ?? 'Unknown error'
    // THE auth-health choke point: code 40 is the server's authoritative
    // "credentials rejected". Every Subsonic call flows through here, so a
    // single record feeds the ledger that gates all retry callers — wrong
    // credentials stop hitting the server after the first authoritative no
    // (Navidrome 0.64.1 also rate-limits failed logins server-side, so the
    // spam is now self-throttling punishment, not just noise).
    if (code === 40) {
      const verdict = recordAuthOutcome(authBaseKey(config.baseUrl, config.username), code, message)
      // The ONE-TIME park transition is a danger event (a gate verdict the
      // Copy dump must verify); repeat rejections dedupe to 'already-parked'
      // and stay out of the ring.
      if (verdict === 'parked') {
        dbgDanger('sync', `credentials REJECTED (code 40: ${message}) — auth-health parked for this server; gated legs (scrobbles/feedback/lyrics) stop until a successful connect or a credential change`)
      }
    }
    throw createSubsonicError(code, message)
  }
  return response
}

function createSubsonicError(code: number, message: string, httpStatus?: number): SubsonicError {
  const err = new Error(message) as SubsonicError
  err.code = code
  err.subsonicCode = code
  err.httpStatus = httpStatus
  return err
}

export async function testNavidromeConnection(config: NavidromeConfig): Promise<NavidromeConnectionStatus> {
  try {
    const response = await callSubsonic(config, 'ping.view')
    return {
      connected: true,
      serverVersion: response['serverVersion'],
      username: config.username,
    }
  } catch (err) {
    const error = err as SubsonicError
    return {
      connected: false,
      error: error.message,
      failure: classifyConnectFailure(error.subsonicCode, error.httpStatus),
    }
  }
}

export interface NavidromeConnectResult {
  connection: NavidromeConnectionStatus
  songs: NavidromeSong[]
  loadResult: NavidromeLoadResult
  lastScan?: string
}

// ── In-memory config cache ──────────────────────────────────────────
let _cachedConfig: NavidromeConfig | null = null
export const coverConfig = writable<NavidromeConfig | null>(null)

export function getCachedConfig(): NavidromeConfig | null {
  return _cachedConfig
}

export function setCachedConfig(config: NavidromeConfig | null): void {
  _cachedConfig = config
  coverConfig.set(config)
}

/**
 * Pure D7 policy (TODO 3.4): is the cached config still for the same server
 * identity? Identity = trimmed baseUrl + username (the password may be
 * re-typed without changing server). There is no dedicated "disconnect" —
 * credentials are cleared by committing empty fields — so without this check a
 * cleared/swapped url or user leaves the old config serving stale stream/cover
 * URLs until restart. A null cache is trivially "matching" (nothing to drop).
 */
export function cachedConfigMatches(cached: NavidromeConfig | null, baseUrl: string, username: string): boolean {
  if (!cached) return true
  return cached.baseUrl.trim() === baseUrl.trim() && cached.username.trim() === username.trim()
}

export async function loadNavidromeSongs(
  config: NavidromeConfig,
  opts: { isCancelled?: () => boolean } = {},
): Promise<{ songs: NavidromeSong[]; result: NavidromeLoadResult }> {
  try {
    // Sets both _cachedConfig and coverConfig (the store LazyThumb gates on).
    // Without the store update, thumbnails stay blank after a first-ever connect
    // (empty library → fresh-load path never called setCachedConfig before).
    setCachedConfig(config)

    // Fetch all songs via search3 pagination (standard Subsonic endpoint).
    // The pure driver caps pages AND stops on a repeated first id, so a server
    // that ignores songOffset terminates instead of accumulating forever (3.3).
    // `isCancelled` (the caller's cancel token) is checked before each page.
    const songs = await paginateSearch3(async (offset, count) => {
      const resp = await callSubsonic(config, 'search3.view', {
        query: '',
        songCount: count,
        songOffset: offset,
        artistCount: 0,
        albumCount: 0,
      })
      return resp.searchResult3?.song ?? []
    }, opts)

    // `failed` is always 0 BY CONSTRUCTION: a pagination error aborts the
    // whole load (the catch returns zero songs with the error), so there is
    // never a partial-failure state with both loaded and failed > 0. The field
    // stays (the UI renders it); only the dead counter is gone.
    return { songs, result: { loaded: songs.length, failed: 0 } }
  } catch (err) {
    const error = err as SubsonicError
    return {
      songs: [],
      result: {
        loaded: 0,
        failed: 0,
        error: error.message,
        failure: classifyConnectFailure(error.subsonicCode, error.httpStatus),
      },
    }
  }
}

/**
 * Pure pagination driver for `search3.view` (TODO 3.3). Fetches pages until a
 * short/empty tail, the page cap, or a repeated first id — an offset-ignoring
 * server returns the same page forever, so the first-id dedupe stops it after
 * one repeat instead of accumulating duplicate pages up to the cap.
 */
export async function paginateSearch3(
  fetchPage: (offset: number, count: number) => Promise<NavidromeSong[]>,
  opts: { pageSize?: number; maxPages?: number; isCancelled?: () => boolean } = {},
): Promise<NavidromeSong[]> {
  const pageSize = opts.pageSize ?? 500
  const maxPages = opts.maxPages ?? 200 // 100k songs at 500/page — a sane ceiling
  const songs: NavidromeSong[] = []
  const firstIds = new Set<string>()
  let offset = 0
  let pages = 0
  while (pages < maxPages) {
    // The caller's cancel token (loadLibraryFromNavidrome): checked BEFORE
    // each page fetch, so an in-flight page is awaited but no NEW request
    // starts. The partial page-set is returned — the CALLER decides what to
    // do with it (the load pipeline applies nothing on a cancel).
    if (opts.isCancelled?.()) break
    const page = await fetchPage(offset, pageSize)
    if (!Array.isArray(page) || page.length === 0) break
    const firstId = page[0]?.id
    if (firstId !== undefined) {
      if (firstIds.has(firstId)) break
      firstIds.add(firstId)
    }
    songs.push(...page)
    offset += page.length
    pages++
    if (page.length < pageSize) break
  }
  return songs
}

export function buildStreamUrl(config: NavidromeConfig, songId: string, transcode?: { format: string; maxBitRate: number }): string {
  const params = buildAuthParams(config.username, config.password)
  params.id = songId

  const url = new URL(`${normalizeUrl(config.baseUrl)}/rest/stream.view`)
  Object.entries(params).forEach(([key, value]) => {
    url.searchParams.set(key, String(value))
  })
  if (transcode) {
    // Subsonic transcode params (Navidrome semantics verified 2026-09-06:
    // an explicit format forces a transcode profile at maxBitRate; a source
    // at/below the cap direct-plays raw; estimateContentLength makes the
    // Content-Length an estimate for transcoded responses instead of absent).
    url.searchParams.set('format', transcode.format)
    url.searchParams.set('maxBitRate', String(transcode.maxBitRate))
    url.searchParams.set('estimateContentLength', 'true')
  }
  return url.toString()
}

/**
 * Builds a getCoverArt URL. `size` is REQUIRED: Navidrome's `size` param
 * bounds the server-side rendition so a request can never pull a 1–3 MB
 * original through a thumbnail-sized `<img>` (the historical every-thumbnail-
 * downloads-the-original bug), and 0.64's artwork decode cap (MaxImageSize)
 * plus the negative/oversized-dimension rejection make the bound authoritative
 * server-side. Removing the optional path is the client-side half of that
 * cap — a compile-time guarantee no future caller can regress it.
 */
export function buildCoverArtUrl(config: NavidromeConfig, id: string, size: number): string {
  const params = buildAuthParams(config.username, config.password, false)
  params.id = id
  params.size = String(size)

  const url = new URL(`${normalizeUrl(config.baseUrl)}/rest/getCoverArt.view`)
  Object.entries(params).forEach(([key, value]) => {
    url.searchParams.set(key, String(value))
  })
  return url.toString()
}

export function resolveCoverArtId(track: Pick<Track, 'trackId'>): string {
  return track.trackId.replace(/^navidrome-/, '')
}

/**
 * The artwork id to REQUEST covers with: the server's hash-suffixed `coverArt`
 * id when the sync captured one (unlocks Navidrome's immutable-year caching —
 * see the `coverArt` doc on NavidromeSong), else the plain id (legacy servers:
 * today's revalidation behavior, byte-identical URLs to before).
 *
 * Sanitization before the id rides a URL: only Subsonic artwork-id shapes pass
 * (`<kind>-<id>[_<suffix>]`) — anything a server put in the field that could
 * alter the request path (schemes, slashes, whitespace) falls back to the
 * plain id. `resolveCoverArtId` above keeps its historical meaning (plain id,
 * used by feedback/debug flows); the native snapshot routes through here so
 * lock-screen art rides the same immutable path.
 */
export function requestableCoverArtId(track: Pick<Track, 'trackId' | 'coverArtId'>): string {
  const captured = typeof track.coverArtId === 'string' ? track.coverArtId.trim() : ''
  if (captured && /^[A-Za-z]{2}-[A-Za-z0-9_-]+(_[0-9a-fA-F]+)?$/.test(captured)) {
    return captured
  }
  return resolveCoverArtId(track)
}

export async function triggerNavidromeScan(config: NavidromeConfig): Promise<void> {
  await callSubsonic(config, 'startScan.view', { scanType: 'fast' })
}

export interface ScanStatus {
  lastScan: string
}

export async function getScanStatus(config: NavidromeConfig): Promise<ScanStatus> {
  const resp = await callSubsonic(config, 'getScanStatus.view')
  return { lastScan: resp.scanStatus?.lastScan ?? '' }
}

/**
 * Normalizes Subsonic's `starred` field to a boolean. The REST API sends an
 * ISO-8601 timestamp string when a song is starred (absent otherwise), but some
 * servers/clients serialize a literal boolean — accept both, plus explicit
 * string booleans.
 */
export function isStarred(starred: boolean | string | undefined): boolean {
  if (typeof starred === 'boolean') return starred
  if (starred === undefined) return false
  const s = starred.trim().toLowerCase()
  if (s === '' || s === 'false' || s === '0') return false
  return true
}

/** Coercing unknown-but-real formats (wav, aiff, wma…) to 'mp3' would break
 *  WebDAV file matching and the search picker: both filter by `.<fileType>`
 *  extension, so a `.wav` file can never match a track stamped 'mp3'. The
 *  suffix is the most reliable signal (actual file extension); the content-type
 *  last segment (audio/x-wav → 'wav') is only a fallback when the suffix is
 *  missing. Keep real values as-is — fileType is just a matching hint. */
const CT_SUBTYPE_ALIASES: Record<string, string> = {
  'x-wav': 'wav',
  wave: 'wav',
  mpeg: 'mp3',
  mp3: 'mp3',
  'x-m4a': 'm4a',
  mp4: 'm4a',
  'x-aiff': 'aiff',
  'x-ms-wma': 'wma',
}

function deriveFileType(song: NavidromeSong): Track['fileType'] {
  const suffix = (song.suffix ?? '').toLowerCase().replace(/^\./, '')
  if (suffix) return suffix as Track['fileType']
  const ct = (song.contentType ?? '').toLowerCase()
  const last = ct.split('/').pop() ?? ''
  const aliased = CT_SUBTYPE_ALIASES[last] ?? last
  if (aliased && aliased !== 'octet-stream' && aliased !== 'mpegurl') return aliased as Track['fileType']
  return 'mp3'
}

/** The names credited with a role, joined the way Navidrome joins
 *  `displayComposer`. A performer has one row per instrument, so names repeat. */
function creditedNames(song: NavidromeSong, role: string): string | undefined {
  const names = (song.contributors ?? []).filter((c) => c.role === role).map((c) => c.artist?.name)
  return [...new Set(names.filter(Boolean))].join(' • ') || undefined
}

export function navidromeSongToTrack(song: NavidromeSong): Track {
  const fileType = deriveFileType(song)
  const albumArtist = song.displayAlbumArtist || song.albumArtist || undefined

  return {
    trackId: `navidrome-${song.id}`,
    title: song.title || 'Unknown Title',
    artist: song.artist || albumArtist || 'Unknown Artist',
    album: song.album || 'Unknown Album',
    albumId: song.albumId,
    year: song.year,
    duration: song.duration || 0,
    fileType,
    composer: song.displayComposer || creditedNames(song, 'composer') || song.composer || undefined,
    lyricist: creditedNames(song, 'lyricist') || song.lyricist || undefined,
    producer: creditedNames(song, 'producer') || song.producer || undefined,
    performer: creditedNames(song, 'performer') || song.performer || undefined,
    bitrate: song.bitRate,
    size: song.size,
    createdAt: song.created ? new Date(song.created).getTime() : undefined,
    navidromePath: song.path,
    coverArtId: song.coverArt,
    replayGain: song.replayGain?.trackGain,
    albumReplayGain: song.replayGain?.albumGain,
    albumArtist,
    trackNumber: song.track,
    discNumber: song.discNumber,
    genre: song.genre,
    starred: isStarred(song.starred),
    userRating: song.userRating,
  }
}

export async function getNavidromeSong(config: NavidromeConfig, songId: string): Promise<NavidromeSong> {
  const resp = await callSubsonic(config, 'getSong.view', { id: songId })
  return resp.song
}

// ── Scrobbling & now-playing ───────────────────────────────────────────

/**
 * Reports a track as "now playing". The Subsonic/OpenSubsonic API has no
 * dedicated `nowPlaying` endpoint — this is the `scrobble` endpoint with
 * `submission=false` (a "now playing" notification, not a completed listen).
 * Navidrome feeds it into its own listen tracking and forwards it to any
 * configured external scrobblers (Last.fm, ListenBrainz).
 */
export async function submitNowPlaying(config: NavidromeConfig, songId: string): Promise<void> {
  await callSubsonic(config, 'scrobble', { id: songId, submission: 'false' })
}

/**
 * Submits a completed listen (scrobble) at the given `timeMs` (milliseconds
 * since 1 Jan 1970 — the Subsonic `time` unit; Navidrome parses it with
 * `time.UnixMilli`). `submission=true` is an actual scrobble (counts as a
 * play and bumps play counts).
 */
export async function submitScrobble(config: NavidromeConfig, songId: string, timeMs: number): Promise<void> {
  await callSubsonic(config, 'scrobble', { id: songId, time: timeMs, submission: 'true' })
}

/**
 * Sets the starred (loved/heart) state for one or more songs. Subsonic accepts
 * repeated `id` parameters, so a whole batch is one request per endpoint.
 */
export async function setNavidromeStarred(config: NavidromeConfig, songIds: string[], starred: boolean): Promise<void> {
  // Repeated `id` query params ride in a GET URL — 30×37-char UUIDs plus auth
  // params stays under 2 KB, inside every proxy/CDN URL limit. (100 ids once
  // exceeded some 4 KB limits and 414'd.)
  const batchSize = 30
  const endpoint = starred ? 'star.view' : 'unstar.view'
  for (let i = 0; i < songIds.length; i += batchSize) {
    const batch = songIds.slice(i, i + batchSize)
    await callSubsonicWithPairs(config, endpoint, {}, batch.map((id) => ['id', id] as [string, string]))
  }
}

/** Sets a single song's Navidrome rating. `rating` is 1–5 (Subsonic scale). */
export async function setNavidromeRating(config: NavidromeConfig, songId: string, rating: number): Promise<void> {
  await callSubsonic(config, 'setRating.view', { id: songId, rating })
}

// ── Lyrics ────────────────────────────────────────────────────────────

/**
 * OpenSubsonic `getLyricsBySongId` (Navidrome ≥0.55): structured lyrics for a
 * song ID — embedded SYLT/USLT tags and .lrc sidecars, synced or not. Returns
 * null when the server lacks the extension (Subsonic error 20/0 or missing
 * payload — never throws) or no lyrics exist. Lookup is by ID: no fuzzy
 * artist/title matching at all.
 */
export async function getLyricsBySongId(config: NavidromeConfig, songId: string): Promise<RawStructuredLyrics[] | null> {
  try {
    const resp = await callSubsonic(config, 'getLyricsBySongId', { id: songId })
    const list = resp['lyricsList']?.['structuredLyrics']
    return Array.isArray(list) && list.length > 0 ? list : null
  } catch {
    return null
  }
}

export async function testWebdavConnection(
  baseUrl: string,
  user: string,
  token: string,
): Promise<{ connected: boolean; error?: string; failure?: ConnectFailure }> {
  try {
    const url = buildWebdavUrl(baseUrl, '/')
    // Routes through webdavFetch so the test exercises the exact same code
    // path (native CapacitorHttp / web fetch) as real sync operations.
    const res = await webdavFetch(url, {
      method: 'PROPFIND',
      headers: {
        ...authHeaders(user, token),
        Depth: '0',
      },
    }, 15000)
    if (res.ok) {
      return { connected: true }
    }
    // WebDAV has no Subsonic code — the status IS the verdict: a 401/403 here
    // is a rejected token, not an unreachable server (classifier: D-04 auth case).
    return {
      connected: false,
      error: `HTTP ${res.status}: ${res.statusText || res.status}`,
      failure: classifyConnectFailure(undefined, res.status),
    }
  } catch (err) {
    const error = err as Error
    return { connected: false, error: error.message, failure: 'unreachable' }
  }
}
