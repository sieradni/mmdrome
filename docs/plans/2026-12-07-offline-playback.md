# Offline playback — implementation notes (2026-12-07)

Status: web vertical slice + iOS parity implemented; `npm run check`, the
offline Node suites and the new browser pin are green. iOS sources are not
compiled on this Windows host (no Swift toolchain) — see Verification.

## Model

A download is CONTENT, not a queue occurrence: keyed by `trackId` with
`variant: 'raw'`. Duplicate queue rows share one file. The persisted row is
Dexie v8 `offlineDownloads` (`trackId, state, albumId, addedAt`) with a display
snapshot, bytes, attempts, lastError and timestamps.

`src/lib/offline/offlineCore.ts` is the pure policy layer (selection planning,
capacity, availability/advance, reconcile, formatting). The browser and native
adapters implement the `DownloadExecutor` contract in
`src/lib/offline/types.ts`; `src/lib/offlineManager.ts` owns the serial pump,
retries, persistence and native pin sync.

## Web

- Dedicated cache `mmdrome-offline-v1`, keyed by synthetic same-origin
  `/__offline/<trackId>` URLs (never stream URLs), so credential rotation,
  transcode params and query drift cannot orphan entries, and the preload
  cache's `cleanup`/`enforceCacheLimit`/`sweepStaleTranscodeEntries` cannot
  touch them.
- Raw bytes only. The executor fetches the original URL with a per-chunk
  inactivity timeout, records Content-Length else blob size, and verifies the
  entry on serve.
- `resolveSrc` order is downloads → preload → raw. A miss still streams.
- 256 px cover thumbs live beside the audio under `/__offline-art/<trackId>`
  so rows and Now Playing stay readable offline.
- Quota `offlineByteLimit` (1/2/5/10 GB, default 2), enforced before enqueue;
  `QuotaExceededError` becomes the actionable `offlineNotice`.
- Downloads run only while the tab lives (no background sync in v1).

## iOS

- `TrackFileLoader` mirrors the JS pin set in `UserDefaults`
  (`mmdrome.offline.pinned.v1`), so `cleanup` is safe before JS boots. The pure
  rule lives in `BackgroundAudioCore/OfflinePolicy.swift`
  (`[test-enforced: OfflinePolicyTests.swift]`). Pins cover **queued,
  downloading and ready** rows — a download the user just asked for must not
  have its in-flight Caches transfer cancelled by a queue-window move.
- Downloads promote finished RAW files from `Caches` into
  `Library/Application Support/mmdrome-offline/` (excluded from backup) with a
  `manifest.json`; `servingURL` prefers them, so raw downloads satisfy
  transcoded requests on native as before.
- `OfflineDownloads.swift` is a serial manager independent of
  `prefetchUpcoming` (whose generation guard is right for preload, wrong for a
  user download). It reuses the loader's fetch path: Range resume, truncation
  gate, ≥4096 bytes, zero-frame probe.
- Plugin surface, registered in `pluginMethods`: `setPinnedTrackIds`,
  `downloadTracks`, `cancelDownload`, `removeDownload`, `getOfflineState`,
  event `offlineDownloadProgress`. Snapshot rows carry `offlineAvailable`
  (parsed by `NativeTrack`); `getNetworkState`/`networkStateChanged` carry
  `isOnline`.
- Native progress is coarse: the transfer reports an indeterminate start and
  the exact done/failed verdict; there is no reliable per-byte callback on the
  download-task path, so the ring is never frozen at a fabricated percentage.
- Durable bytes get the same truth gates as preload bytes: a durable file
  below 4096 B or short of the snapshot's announced size is removed explicitly
  at serve (corrupt bytes never serve forever); the queue cleanup never touches
  a valid download.
- Cancellation is acknowledged by the JS executor locally; the native manager
  suppresses verdicts for cancelled items, so a fast cancel→retry cannot let
  the old transfer settle the new download. Boot reconcile treats an
  unreadable listing as UNKNOWN and does not mark ready rows failed.

## Behavior

- Offline skip (`planOfflineAdvance`) acts only on CONFIRMED offline
  (`navigator.onLine === false`, native `isOnline === false`) when the target
  row has no download; it advances to the next available row without burning
  retries, and stops with a status line when none is available. Online
  transient failures still retry normally.
- Reconcile on library load / server change marks rows missing from the library
  `stale`, keeping their bytes and offering explicit removal.
- Nothing removes a download implicitly: only the user (row, batch, Downloads
  view) or stale cleanup.

## UX

Track menu (Download / Cancel / Retry / Remove download, one verb per state),
album/artist "Download album/artist", the selection bar's Download, row badges,
a Downloads view (storage bar, limit, Wi-Fi-only, progress, failed retry,
remove all, clear stale), and Settings → Offline. Preloading stays visually
distinct from downloads.

## Verification

- `npm run check` — clean.
- `node --test … tests/offlineCore.test.ts tests/offlineDownloads.test.ts` —
  policy/store pins.
- `tests/e2e/offline-downloads.spec.ts` — download survives a reload with the
  preload cache wiped, explicit removal deletes the bytes, and a real dead
  connection skips an undownloaded row onto downloaded bytes.
- Not runnable here: `swift test` / iOS compilation (Windows host, no Swift);
  the device acceptance pass for durable storage, pin survival across relaunch,
  and background transfer remains required.

## Connection-flip additions (2026-12-11c)

- The auto tail is re-derived the MOMENT connectivity flips, with no advance
  needed: the manager's `confirmedOffline` subscription promotes the audible row
  and calls `refreshAutoQueue()`. The predicate is the same
  `requirePlayableOffline` the fill already had, so no second guard exists.
- The result is symmetric: dropping offline trims the visible tail to tracks
  that can play, and reconnecting re-derives it from the whole library, so a
  trimmed tail cannot freeze the library out.
- `tests/queueManagerFill.test.ts` pins the flip-both-ways case through the real
  reaction layer: online fill, offline trim with no advance (visible tail +
  next pick), then online eligibility restored.

## Offline parity additions (2026-12-11b)

- "Playable offline" is ONE rule again: a READY download OR a COMPLETED preload
  (`src/lib/offlineAvailability.ts`). The advance skip (foreground natural end,
  Next, Previous, the background machine), the auto-queue fill and the row's
  "needs a connection" dim all read it, so they cannot disagree.
- With the connection down, the auto queue only appends rows that can play
  (`planAutoQueueFill({ requirePlayableOffline })` — folded into its single
  admission predicate, so the kept prefix, a hand-ordered tail and the repeat
  pass obey it too). It does not depend on the "Available offline" filter, and
  the DOWNLOAD set keeps its own meaning for badges and that filter. Online the
  option is absent, so the fill is unchanged.
- Pinned by `tests/queueManagerFill.test.ts` (offline tail holds only playable
  rows; online ignores device state), `tests/playbackManagerAdvance.test.ts`
  (offline advance lands on a preloaded and on a downloaded row; online takes
  the next row), and `tests/playbackManagerBg.test.ts` (the background advance
  obeys the same rule).

## Audit additions (2026-12-11)

- A press on a song with no local bytes while CONFIRMED offline is refused with
  a notice and leaves the current playback untouched (`resolveSrcInfo` +
  `playbackManager._loadSource`, one resolver shared by the press paths and
  the load itself); the
  queue is not written for a press that cannot play.
- `prev()` walks back to the nearest downloaded row, and the bg machine's
  advance uses the same skip as the foreground chain.
- The capacity pre-check reserves `expectedBytes` for queued/in-flight rows
  (`offlineReservedBytes`).
- A connection return re-queues failed rows, bounded by
  `OFFLINE_AUTO_RETRY_MAX_ATTEMPTS`.
- The web executor keeps at most four audio blob URLs (LRU revoke).
- The Downloads view no longer prints the browser quota on native (it says
  nothing about the durable directory).

## Post-review additions (2026-12-09)

- Downloads is a playing surface: a ready row plays through the normal library
  path (downloads-first resolution), and "Play all" replaces the queue with the
  downloaded songs in display order, so Next stays offline.
- "Available offline" is a shared filter field: a `filterCore` boolean clause
  with `ctx.offlineOf`, any-track for the album/artist projection, wired from
  the one `offlineAvailableIds` snapshot in Songs/Albums/Artists and the
  auto-queue fill. A context with no download knowledge fails CLOSED.
- `tests/e2e/offline-downloads.spec.ts` proves a stored song plays from the
  Downloads view with the connection dead (blob source, no stream request).
