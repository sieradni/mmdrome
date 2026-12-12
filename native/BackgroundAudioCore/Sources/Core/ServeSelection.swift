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
