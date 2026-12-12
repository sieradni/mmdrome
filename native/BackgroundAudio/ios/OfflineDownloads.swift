import Foundation
import BackgroundAudioCore

/// Native offline downloads (2026-12-07).
///
/// A serial, user-owned queue that is deliberately INDEPENDENT of the engine's
/// `prefetchUpcoming` chain: that chain is generation-guarded (a queue change
/// drops its work), which is correct for preload and wrong for a download the
/// user explicitly asked for. This manager asks the loader for one RAW track at
/// a time, then promotes the finished file out of Caches into Application
/// Support, where the OS cannot purge it.
///
/// Progress is coarse on purpose: the loader's download-task path exposes no
/// reliable per-byte callback here, so the manager emits a `progress` event
/// carrying the server-announced total and lets the UI render honestly (a
/// determinate ring only once bytes are actually known). The terminal
/// `done`/`failed` verdict is exact.
final class OfflineDownloadManager {
    private let engine: NativeAudioEngine
    private var queue: [(trackId: String, url: URL, size: Int)] = []
    private var inFlight: String?
    /// Only an IN-FLIGHT transfer can be cancelled at the loader. A queued
    /// row is simply removed; marking it would poison a later retry (the
    /// completion that clears the mark would never arrive).
    private var cancelled: Set<String> = []
    /// Rows the user explicitly REMOVED during an in-flight transfer. Their
    /// completion must delete the durable copy: promotion happens inside the
    /// completion, so a removal that lands before it would otherwise leave an
    /// untracked file in Application Support.
    private var removedDuringFlight: Set<String> = []

    /// `state` is one of `progress` | `done` | `failed` | `gone`.
    var onEvent: ((_ trackId: String, _ state: String, _ bytes: Int?, _ total: Int?, _ error: String?) -> Void)?

    init(engine: NativeAudioEngine) {
        self.engine = engine
    }

    func enqueue(_ items: [(trackId: String, url: URL, size: Int)]) {
        for item in items
        where item.trackId != inFlight && !queue.contains(where: { $0.trackId == item.trackId }) {
            queue.append(item)
        }
        pump()
    }

    /// A request the plugin had to drop before it reached the loader (bad URL,
    /// bad scheme) still owes JS a verdict, or its promise would hang.
    func fail(_ trackId: String, message: String) {
        onEvent?(trackId, "failed", nil, nil, message)
    }

    /// Cancellation is acknowledged by the JS executor itself (it rejects the
    /// pending download promise), so the native side emits NOTHING here — an
    /// event after a fast retry could otherwise be read by the NEW download's
    /// listener as its own verdict.
    func cancel(_ trackId: String) {
        queue.removeAll { $0.trackId == trackId }
        if inFlight == trackId {
            cancelled.insert(trackId)
            engine.cancelOfflineDownload(trackId)
        }
    }

    /// Explicit removal. Unlike a pause, the durable file must go even when a
    /// completed promotion races this call.
    func remove(_ trackId: String) {
        queue.removeAll { $0.trackId == trackId }
        if inFlight == trackId {
            cancelled.insert(trackId)
            removedDuringFlight.insert(trackId)
            engine.cancelOfflineDownload(trackId)
        } else {
            engine.removeOfflineDownload(trackId)
        }
    }

    /// Never recurse into the next item from inside a completion: a cache hit
    /// delivers SYNCHRONOUSLY on main, so a long batch of already-cached rows
    /// would otherwise nest one call per item.
    private func schedulePump() {
        DispatchQueue.main.async { [weak self] in self?.pump() }
    }

    /// Called once per file, serially. A cancelled item resumes the pump from
    /// its completion (the loader must tear the transfer down first).
    private func pump() {
        guard inFlight == nil, !queue.isEmpty else { return }
        let item = queue.removeFirst()
        inFlight = item.trackId
        // No per-byte callback exists on the loader's download-task path, so
        // the start event carries NO total: the UI renders an indeterminate
        // state instead of a determinate ring frozen at 0 %.
        onEvent?(item.trackId, "progress", nil, nil, nil)
        engine.startOfflineDownload(trackId: item.trackId, url: item.url, size: item.size) { [weak self] bytes, error in
            guard let self else { return }
            let wasCancelled = self.cancelled.remove(item.trackId) != nil
            let wasRemoved = self.removedDuringFlight.remove(item.trackId) != nil
            self.inFlight = nil
            if wasCancelled {
                // The JS executor already rejected its own promise; emitting
                // a second verdict here could land on a retry's listener.
                // A removal still deletes whatever promotion produced.
                if wasRemoved { self.engine.removeOfflineDownload(item.trackId) }
                self.schedulePump()
                return
            }
            if let error {
                self.onEvent?(item.trackId, "failed", nil, nil, error.localizedDescription)
            } else {
                self.onEvent?(item.trackId, "done", bytes ?? 0, nil, nil)
            }
            self.schedulePump()
        }
    }
}

/// Engine facade for the plugin. The loader stays the single owner of bytes;
/// these methods only name the offline intent (pin, download to durable
/// storage, remove) so the bridge never reaches into loader internals.
extension NativeAudioEngine {
    func setPinnedTrackIds(_ ids: [String]) {
        loader.setPinnedTrackIds(ids)
    }

    func startOfflineDownload(
        trackId: String,
        url: URL,
        size: Int,
        completion: @escaping (Int?, Error?) -> Void
    ) {
        // Hold the loader STRONGLY for the transfer: the completion is the
        // download manager's only verdict, and a weak engine capture would
        // silently never deliver it (leaving JS pending forever).
        let loader = self.loader
        loader.downloadRaw(trackId: trackId, url: url, size: size) { _, error in
            if let error {
                completion(nil, error)
                return
            }
            guard let bytes = loader.promoteToOffline(trackId: trackId) else {
                completion(nil, NSError(
                    domain: "mmdrome.offline",
                    code: -7001,
                    userInfo: [NSLocalizedDescriptionKey: "Downloaded file could not be stored"]))
                return
            }
            completion(bytes, nil)
        }
    }

    func cancelOfflineDownload(_ trackId: String) {
        // Loader-owned teardown of an in-flight RAW transfer only: the durable
        // copy is untouched and no unrelated epoch artifact is discarded.
        loader.cancelDownload(trackId)
    }

    func removeOfflineDownload(_ trackId: String) {
        loader.removeOffline(trackId)
    }

    func offlineState() -> [[String: Any]] {
        loader.offlineState()
    }

    /// Cold-boot availability probe (2026-12-12): ids the loader can serve with
    /// no network right now (rolling cache + durable offline files). nil =
    /// UNKNOWN (the durable index could not be read) — the bridge must not turn
    /// that into "nothing is cached".
    func cachedTrackIds() -> [String]? {
        loader.cachedTrackIds()
    }
}
