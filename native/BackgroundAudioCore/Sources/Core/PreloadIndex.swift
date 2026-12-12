import Foundation

/// Durable index of the loader's ROLLING (preload) cache — 2026-12-13.
///
/// Why this exists: the loader's cache map is in memory only, so a real iOS
/// PROCESS relaunch forgot every preloaded track while its bytes were still in
/// `Caches`. The boot availability probe (`getCachedTrackIds`) then had no
/// evidence and the app trimmed queue rows it could actually play — a
/// preloaded-only track survived a webview reload but not a relaunch.
///
/// The index is ONE JSON map: composite cache key → file name in the cache
/// directory. The file name is a hash of the key, so the KEY (which carries the
/// track id and the variant) is the only way back. That is why it must be
/// durable, and why a row is worthless without its file.
///
/// HONESTY RULES (the reason this is a pure core with its own tests):
///  1. A row is kept ONLY when its file is readable and at least
///     `minimumAudioBytes` long. "Playable" must always mean bytes we can read,
///     so a missing, zero-length or truncated file drops its row instead of
///     being trusted — and a stale row must never be trusted twice.
///  2. A MISSING index file is a KNOWN empty index: nothing was ever recorded
///     (first launch), or the OS purged the cache directory together with its
///     files.
///  3. An index that exists but cannot be READ or DECODED is UNKNOWN
///     (`Load.unreadable`), never empty. The JS boot policy leaves the restored
///     queue alone on an unknown answer, so a corrupt index can never wipe it.
public enum PreloadIndex {
    /// The on-disk JSON shape: composite cache key → file name.
    public typealias Rows = [String: String]

    /// A cache file smaller than this is a partial download, never audio. ONE
    /// number for the whole app: the loader's serve gate reads it too.
    public static let minimumAudioBytes = 4096

    /// What a read of the index file told us. `empty` and `unreadable` are
    /// deliberately different states and must never be merged.
    public enum Load: Equatable {
        case empty
        case unreadable
        case rows(Rows)
    }

    /// Interpret the index file WITHOUT touching the filesystem (the adapter
    /// supplies existence and bytes), so the rule is testable on the host.
    /// `data == nil` with `exists == true` means the read itself failed.
    public static func decode(exists: Bool, data: Data?) -> Load {
        guard exists else { return .empty }
        guard let data, let rows = try? JSONDecoder().decode(Rows.self, from: data) else {
            return .unreadable
        }
        return .rows(rows)
    }

    /// Keep only rows whose file is readable audio. `bytes` returns the size of
    /// the named file, or nil when it is absent or unreadable.
    public static func sanitize(
        _ rows: Rows,
        bytes: (String) -> Int?
    ) -> (kept: Rows, dropped: [String]) {
        var kept: Rows = [:]
        var dropped: [String] = []
        for (key, fileName) in rows {
            if let size = bytes(fileName), size >= minimumAudioBytes {
                kept[key] = fileName
            } else {
                dropped.append(key)
            }
        }
        return (kept, dropped.sorted())
    }

    /// The track id fragment of a composite key ("trackId|variant").
    public static func trackId(of key: String) -> String {
        guard let idx = key.lastIndex(of: "|") else { return key }
        return String(key[key.startIndex..<idx])
    }
}
