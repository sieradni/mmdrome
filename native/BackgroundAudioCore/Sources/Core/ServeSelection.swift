import Foundation

/// One cached file the loader could serve: its composite cache key and the
/// variant those bytes are.
public struct CachedFile: Equatable, Sendable {
    public let key: String
    public let variant: TrackVariant

    public init(key: String, variant: TrackVariant) {
        self.key = key
        self.variant = variant
    }
}

/// MAY THESE BYTES BE SERVED FROM DISK? — the ONE answer (2026-12-12i).
///
/// Every caller asks this and nobody re-checks it: the loader's probe
/// (`cachedTrackIds`), its play path (`prefetch`), its start gate and the
/// engine's `hasLocalURL` all route through the loader's `servableFile`, which
/// asks this. Three field dumps came from a caller holding its own version of
/// the test — a probe promised a file the play path then deleted.
///
/// Two halves, and only two:
///  - at least `minimumAudioBytes`: the smallest plausible audio file, so a
///    10-byte stub or a truncated write is never served;
///  - a RAW copy is not short of the announced size (`isTruncatedAgainstServer`
///    has its own 10 % margin). A transcode is legitimately smaller than its
///    source, so the length half never runs across variants; that is why the
///    SERVED variant decides, not the requested one.
///
/// The length half uses the SMALLER of the current size and the size recorded
/// when the file was stored: a file the disk purged down must not pass on a
/// stale store-time number.
public enum ServeGate {
    public static func mayServe(
        size: Int,
        recorded: Int,
        served: TrackVariant,
        announcedBytes: Int?
    ) -> Bool {
        guard size >= PreloadIndex.minimumAudioBytes else { return false }
        let serverLength: Int64 = served == .raw ? Int64(announcedBytes ?? 0) : 0
        return !DownloadSanity.isTruncatedAgainstServer(
            storedBytes: min(size, recorded), serverLength: serverLength)
    }
}

/// The cached file a track should play RIGHT NOW.
///
/// ONE question: does a readable file for this track exist? The requested
/// variant is NOT an argument, by design (2026-12-12). The old serve check
/// demanded a cached variant that COVERED the request, so a low-data session's
/// opus cache was invisible to an "original" request: the loader answered "no
/// file", the engine opened a NETWORK writer for a track whose bytes were on
/// the device, and with no route every such row died `-1009`.
///
/// When several variants of one track are cached the highest rank wins (raw
/// before any transcode, then by bitrate cap), so a better copy is still
/// preferred. A quality UPGRADE therefore happens only for a track with no
/// bytes on this device — never by refusing the copy that is there.
public func bestServableFile(_ files: [CachedFile], forTrackId trackId: String) -> CachedFile? {
    let prefix = trackId + "|"
    var best: CachedFile?
    for file in files where file.key.hasPrefix(prefix) {
        if let current = best, file.variant.rank <= current.variant.rank { continue }
        best = file
    }
    return best
}
