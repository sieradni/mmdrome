// RUNTIME cases for the offline START path (not shipped, not linked).
//
// WHY THESE EXIST. The 2026-12-12 09:43 dump (build 1.12.5) showed a phone with
// no route, a boot probe that PROVED 178 locally playable tracks, `hasLocalURL:
// true` on the active row, and every engaged row dying `NSURLErrorDomain(-1009)`
// within milliseconds — then advancing. The cause was an ORDER: the engine asked
// `streamDecision` (open a network writer) before the loader was ever asked
// whether the file was on disk. Type-checking cannot see an order, so this file
// RUNS the real `TrackFileLoader` through the same two calls the two engine call
// sites make:
//
//   loadAndStart      → noteActiveLoadStart → streamDecision → prefetch
//   retryActiveLoad   → hasActiveWriter?    → streamDecision → prefetch
//
// and asserts the answer: the disk file is the source, and no writer exists.
//
// It also runs the INVERSE (no bytes, no route): one fast deterministic refusal
// with the no-route identity, which is the ONLY evidence the JS may skip on.
//
// `verify.sh --self-test` rebuilds these cases against a copy of the real loader
// with the start ordering REVERTED, and requires them to fail. A green run means
// something only because that red run exists.

import Foundation
import BackgroundAudioCore

// MARK: - tiny assertion harness

var failed: [String] = []

func expect(_ ok: Bool, _ what: String, _ detail: @autoclosure () -> String = "") {
    if ok {
        print("   ok   \(what)")
    } else {
        print("   FAIL \(what)\(detail().isEmpty ? "" : " — \(detail())")")
        failed.append(what)
    }
}

// MARK: - fixture: a device with durable downloads, and no route

let fm = FileManager.default
let appSupport = fm.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
let offlineDir = appSupport.appendingPathComponent("mmdrome-offline", isDirectory: true)
try? fm.createDirectory(at: offlineDir, withIntermediateDirectories: true)

// Track ids copied from the dump, so the case is the field failure and not a
// story about one.
let downloadedId = "navidrome-6bhFbahpgirR1VzeIgJdBn" // dump: active row, hasLocalURL true
let staleId = "navidrome-5h7vuV1AcakXCB1tPvIsRb" // dump: row 169, died -1009
let noBytesId = "navidrome-0vGA0Dgz1vqQjodgGu6ABY" // dump: row 170, no local copy
let tinyId = "navidrome-1bB2CVyS8ayzr2TJYt4oUo" // dump: row 171, corrupt durable file
// A row the download table calls `ready` and the durable manifest names, whose
// file is 8 KB while the track is 4 MB: a RECORD with nothing usable behind it.
let shortId = "navidrome-7D349ScoVIIHhsVcGTOniS" // dump: row 173
let shortAnnounced = 4_000_000

let audioBytes = 8192
let durableName = "durable-6bhF"
let tinyName = "tiny-1bB2"
let shortName = "short-7D349"
try? Data(repeating: 0x41, count: audioBytes).write(to: offlineDir.appendingPathComponent(durableName))
// A durable row the manifest names but whose file cannot be audio: the serve
// gate rejects it (and removes it), so the PROBE must not claim it either.
try? Data(repeating: 0x00, count: 10).write(to: offlineDir.appendingPathComponent(tinyName))
try? Data(repeating: 0x42, count: audioBytes).write(to: offlineDir.appendingPathComponent(shortName))
let manifest: [String: String] = [downloadedId: durableName, tinyId: tinyName, shortId: shortName]
if let data = try? JSONEncoder().encode(manifest) {
    try? data.write(to: offlineDir.appendingPathComponent("manifest.json"))
}

// The device is offline through the REAL evidence path (the same latch the
// engine's failed transfer feeds), not through a flag squeezed into the source.
let noRouteError = NSError(
    domain: NSURLErrorDomain,
    code: NSURLErrorNotConnectedToInternet,
    userInfo: [NSLocalizedDescriptionKey: "The Internet connection appears to be offline."])
NetworkMonitor.shared.noteTransferFailure(TransferFailureInfo.classify(noRouteError))

func makeTrack(_ id: String, size: Int, duration: Double = 299) -> NativeTrack {
    let dict: [String: Any] = [
        "trackId": id,
        "title": id,
        "artist": "dumped artist",
        "album": "dumped album",
        "duration": duration,
        "size": size,
        "url": "https://music.example.test/rest/stream.view?id=\(id)",
        "offlineAvailable": true,
    ]
    guard let track = NativeTrack(from: dict, index: 0) else {
        print("FAIL: could not build NativeTrack \(id)")
        exit(1)
    }
    return track
}

/// The loader's completion is delivered on main for a cache hit; top-level code
/// IS main here, so the result is available the moment `prefetch` returns.
func prefetchSync(_ loader: TrackFileLoader, _ track: NativeTrack) -> (url: URL?, error: Error?) {
    var result: (URL?, Error?) = (nil, nil)
    loader.prefetch(track) { url, error in result = (url, error) }
    return result
}

func streamLoadSync(_ loader: TrackFileLoader, _ track: NativeTrack) -> Error? {
    var error: Error?
    loader.streamLoad(
        track,
        onProgress: { _ in },
        onFinished: { _, e in error = e },
        onArrival: { _ in })
    return error
}

// MARK: - case 0: the device state the dump reports

print("== case 0: offline, and the probe counts exactly what it can serve")
expect(!NetworkMonitor.shared.isOnline, "the device is offline from transfer evidence (-1009)")
let loader = TrackFileLoader()
var loaderLog: [String] = []
loader.eventSink = { level, msg in loaderLog.append("[\(level.rawValue)] \(msg)") }
// The ENGINE injects this at init; the probe needs the announced size to run
// the length half of the ONE serve predicate (2026-12-12i).
loader.engineTrackLookup = { id in
    switch id {
    case downloadedId: return makeTrack(downloadedId, size: audioBytes)
    case tinyId: return makeTrack(tinyId, size: 10)
    case shortId: return makeTrack(shortId, size: shortAnnounced)
    case noBytesId, staleId: return makeTrack(id, size: 4_000_000)
    default: return nil
    }
}
let proved = loader.cachedTrackIds() ?? []
expect(proved.contains(downloadedId), "the probe counts the downloaded row (the dump's 178)")
expect(!proved.contains(staleId), "the probe does not claim the dump's row 169 (no bytes)")
expect(!proved.contains(noBytesId), "the probe does not claim the dump's row 170 (no bytes)")
expect(
    !proved.contains(tinyId),
    "the probe does not claim a durable row the serve gate rejects (ONE authority)")

// MARK: - case A: loadAndStart's order serves the file, opens no writer

print("== case A: the first load (loadAndStart's call order)")
let downloaded = makeTrack(downloadedId, size: audioBytes)
// (`noteActiveLoadStart` is the ENGINE's retry counter, not a loader call — the
// loader sees only the gate and the fetch, which is what this case runs.)

let firstGate = loader.streamDecision(for: downloaded)
if firstGate {
    // The pre-fix ordering: the engine would now open a network writer. Run the
    // REAL stream entry so the failure is the dump's, not a claim about it.
    let openError = streamLoadSync(loader, downloaded)
    let evidence = openError.map { TransferFailureInfo.classify($0).evidenceLine } ?? "no error"
    print("REVERTED-ORDERING: streamDecision=true for a row whose file is on disk → \(evidence)")
}
expect(firstGate == false, "streamDecision says NO for a row whose file is on disk")

let first = prefetchSync(loader, downloaded)
expect(first.error == nil, "prefetch delivered no error", "\(String(describing: first.error))")
expect(first.url?.isFileURL == true, "the source is a local file", "\(String(describing: first.url))")
expect(first.url?.lastPathComponent == durableName, "the source is the durable download")
expect(loader.hasActiveWriter == false, "no stream writer was opened")
expect(loader.writerProgress == nil, "the loader reports no writer progress")
expect(!loaderLog.contains { $0.contains("writer open") || $0.contains("fresh connection") },
       "the loader logged no writer/connection activity", loaderLog.joined(separator: " | "))

// MARK: - case B: the RETRY path is the same answer, proven, not assumed

print("== case B: the retry path (retryActiveLoad's call order)")
// retryActiveLoad: no live writer → maybe a fresh connection → streamDecision →
// prefetch. It must reach the SAME file and still open nothing.
loader.requestFreshConnectionForNextAttempt()
let retryGate = loader.streamDecision(for: downloaded)
expect(retryGate == false, "the retry gate also says NO")
let retry = prefetchSync(loader, downloaded)
expect(retry.error == nil, "the retry prefetch delivered no error")
expect(retry.url == first.url, "the retry serves the same on-disk file")
expect(loader.hasActiveWriter == false, "the retry opened no stream writer")
expect(
    loader.freshConnectionAttempts == 0,
    "the retry issued no request at all (the fresh-connection demand was consumed, not used)")

// MARK: - case C: no bytes and no route → ONE fast, deterministic refusal

print("== case C: no local bytes, no route")
let absent = makeTrack(noBytesId, size: 4_000_000, duration: 180)

// The stream gate is still eligible for a row with no bytes — a transfer is the
// honest answer when there is nothing to serve. What must NOT happen is a slow
// timeout, a writer, or a skip.
expect(loader.streamDecision(for: absent), "a row with no bytes is stream-eligible")
let t0 = Date()
let streamError = streamLoadSync(loader, absent)
let streamElapsed = Date().timeIntervalSince(t0)
let streamInfo = streamError.map { TransferFailureInfo.classify($0) }
expect(streamInfo?.provesNoRoute == true, "the refusal is the no-route identity",
       streamInfo?.evidenceLine ?? "no error")
expect(streamInfo?.code == NSURLErrorNotConnectedToInternet, "-1009, as the dump reports")
expect(streamElapsed < 0.1, "refused at once, no socket waited",
       String(format: "%.3f s", streamElapsed))
expect(loader.hasActiveWriter == false, "no writer was opened")

let t1 = Date()
let absentFetch = prefetchSync(loader, absent)
let fetchElapsed = Date().timeIntervalSince(t1)
expect(absentFetch.url == nil, "nothing was delivered")
let fetchInfo = absentFetch.error.map { TransferFailureInfo.classify($0) }
expect(fetchInfo?.provesNoRoute == true, "the download path refuses with the same identity")
expect(fetchElapsed < 0.1, "the download path also refuses at once",
       String(format: "%.3f s", fetchElapsed))
expect(
    streamInfo?.provesNoRoute == true && !AudioResponsePolicy.stopsQueue(noRouteError),
    "a no-route failure does NOT stop the queue (it advances instead)")

// MARK: - case D: the skip evidence exists ONLY for rows with no bytes

print("== case D: a row with no bytes is the only skip evidence")
let stale = makeTrack(staleId, size: 4_000_000, duration: 200)
let staleFetch = prefetchSync(loader, stale)
expect(
    staleFetch.url == nil && staleFetch.error.map { TransferFailureInfo.classify($0).provesNoRoute } == true,
    "an absent row yields the one proven failure (the JS advance skip's only evidence)")
expect(
    !proved.contains(staleId),
    "and the probe never claimed it, so the skip cannot land on a servable row")
let reproved = loader.cachedTrackIds() ?? []
expect(
    Set(reproved).isSuperset(of: proved),
    "every proved row is still proved after serving (the probe did not prune a good copy)")

// MARK: - case E: a `ready` row with unusable bytes is never claimed

print("== case E: a `ready` row backed by an undersized file")
// The download table says `ready` and the durable manifest names a file, but
// the file is 8 KB while the track is 4 MB. The RECORD must lose to the BYTES:
// not claimed, not probed, not served — and a real play attempt still gets the
// one refusal the offline policy acts on.
let shortTrack = makeTrack(shortId, size: shortAnnounced, duration: 200)
expect(!proved.contains(shortId), "a ready row with an undersized file is never claimed")
expect(
    loader.servableFile(forTrackId: shortId, announcedBytes: shortAnnounced) == nil,
    "the one serve predicate refuses it")
expect(loader.localURL(for: shortTrack) == nil, "so hasLocalURL is false and no local source is offered")
expect(
    !loader.offlineState().contains { ($0["trackId"] as? String) == shortId },
    "and the bad copy is pruned, so no later probe can claim it again")
expect(
    !(loader.cachedTrackIds() ?? []).contains(shortId),
    "a fresh probe still refuses it")
expect(loader.streamDecision(for: shortTrack), "with no servable file the start gate takes the transfer path")
let shortFetch = prefetchSync(loader, shortTrack)
expect(shortFetch.url == nil, "a real play attempt delivers nothing")
expect(
    shortFetch.error.map { TransferFailureInfo.classify($0).provesNoRoute } == true,
    "a real play attempt still gets the -1009 refusal")
expect(loader.hasActiveWriter == false, "and no writer was opened, so nothing stalls or retries")
expect(
    !(loader.cachedTrackIds() ?? []).contains(shortId),
    "so the advance skip can never land on it: never claimed, never paused, never skipped")

// The pause/skip rule: the JS pauses and advances on a PROVEN no-route error,
// so the served path must never produce one. This is the property the user sees
// ("never paused, never skipped") stated as an assertion.
let servedErrors = [first.error, retry.error].compactMap { $0 }
expect(servedErrors.isEmpty, "the downloaded row produced no error at all")
expect(
    servedErrors.allSatisfy { !TransferFailureInfo.classify($0).provesNoRoute },
    "no -1009-style failure was produced on the served path")

// MARK: - verdict

print("")
if failed.isEmpty {
    print("PASS: offline downloaded rows are served from disk through BOTH callers; an absent row fails once with the no-route identity.")
    exit(0)
}
print("FAIL: \(failed.count) case(s) failed:")
for name in failed { print("  - \(name)") }
exit(1)
