import Foundation

/// Pure pin policy for offline downloads (2026-12-07).
///
/// The loader's rolling queue cleanup exists to bound the PRELOAD window; a
/// user download is not preload and must survive it. Keeping this rule in the
/// dependency-free core means `swift test` can pin it, while the loader
/// adapter only supplies the live values.
///
/// The rule is deliberately one-way: a pinned id is PROTECTED from the
/// queue-radius sweep, but an explicit eviction (corrupt/truncated file
/// re-download, user removal) still goes through `evict` directly — pinning
/// must never preserve poisoned bytes.
public enum OfflinePolicy {
    /// True when the queue cleanup should evict this row.
    ///
    /// - Parameters:
    ///   - trackId: the row's track id.
    ///   - index: the row's index in the current queue snapshot.
    ///   - currentIndex: the engine's active row.
    ///   - keepRadius: how many rows on either side the preload window keeps.
    ///   - pinned: ids with a user download on disk.
    public static func shouldEvict(
        trackId: String,
        index: Int,
        currentIndex: Int,
        keepRadius: Int,
        pinned: Set<String>
    ) -> Bool {
        if pinned.contains(trackId) { return false }
        let radius = max(0, keepRadius)
        let minIndex = currentIndex - radius
        let maxIndex = currentIndex + radius
        return index < minIndex || index > maxIndex
    }

    /// The pin set as a stable, order-independent list (the value persisted in
    /// UserDefaults and mirrored from JS). Sorted so a dump is comparable.
    public static func normalizedPins(_ ids: [String]) -> [String] {
        Array(Set(ids.filter { !$0.isEmpty })).sorted()
    }
}
