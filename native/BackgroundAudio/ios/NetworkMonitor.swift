import Foundation
import Network
import BackgroundAudioCore

/// Network path monitoring: low-data signals AND reachability.
///
/// `NWPathMonitor` is the ONLY authoritative cellular/expensive signal an iOS
/// app can obtain (`isExpensive` = cellular/hotspot, `isConstrained` = the
/// system Low Data Mode switch). It is NOT a reachability answer: a Wi-Fi link
/// with no upstream route reports `satisfied` while every request dies -1009
/// (2026-12-12 second field dump — 13 failures, each one a three-row retry
/// circuit, no sound).
///
/// This class is the ADAPTER only: it feeds path updates and transfer outcomes
/// into the pure `Reachability` model (which owns the two-signal rule and the
/// 60 s proof lifetime), publishes the model's ONE answer plus the two path bits
/// through `onNetworkChanged` (JS `networkStateChanged`), and schedules the
/// re-publish at the proof's expiry so no consumer holds a stale value. Every
/// decision is in `BackgroundAudioCore.Reachability` and pinned by
/// `ReachabilityCoreTests.swift`; do NOT re-implement any of it here.
///
/// It publishes on EVERY input and owns NO dedupe: `isExpensive` alone can
/// change while the route is fine (Wi-Fi → cellular, the OS Low Data Mode
/// switch), and JS must hear those or low-data mode never engages. The plugin
/// already compares the full (isExpensive, isConstrained, isOnline) triple
/// before it writes the event ring, so that comparison is the only gate.
///
/// Thread-safety: `_reachability` is written on the monitor's queue, on the
/// loader's transfer callbacks and on main (expiry) — `lock` guards every
/// read-modify-write, and every publish marshals to main.
final class NetworkMonitor {
    static let shared = NetworkMonitor()

    private let monitor = NWPathMonitor()
    private let queue = DispatchQueue(label: "com.mmdrome.network-monitor")
    private let lock = NSLock()
    private var _isExpensive = false
    private var _isConstrained = false
    private var _reachability = Reachability()
    /// The pending re-publish at the proof's expiry.
    private var _expiry: DispatchWorkItem?
    private var _started = false

    /// Wired by the plugin at load(): fires on every CHANGE (including the
    /// initial path update) so the JS side stays current without polling.
    var onNetworkChanged: ((_ isExpensive: Bool, _ isConstrained: Bool, _ isOnline: Bool) -> Void)?

    private init() {}

    func startIfNeeded() {
        lock.lock()
        let alreadyStarted = _started
        _started = true
        lock.unlock()
        if alreadyStarted { return }
        monitor.pathUpdateHandler = { [weak self] path in
            guard let self else { return }
            self.lock.lock()
            self._isExpensive = path.isExpensive
            self._isConstrained = path.isConstrained
            self.lock.unlock()
            self.mutate { $0.notePath(satisfied: path.status == .satisfied) }
        }
        monitor.start(queue: queue)
    }

    var isExpensive: Bool {
        lock.lock()
        defer { lock.unlock() }
        return _isExpensive
    }

    var isConstrained: Bool {
        lock.lock()
        defer { lock.unlock() }
        return _isConstrained
    }

    /// The ONE reachability answer. The loader refuses a transfer on `false`
    /// and every JS offline policy reads it through `networkStateChanged`.
    var isOnline: Bool {
        lock.lock()
        defer { lock.unlock() }
        return _reachability.isOnline(at: Self.now)
    }

    /// A transfer ended in failure. Only a failure that PROVES no route is
    /// evidence — the model decides that, not this adapter.
    func noteTransferFailure(_ failure: TransferFailureInfo) {
        mutate { $0.noteTransferFailure(failure, at: Self.now) }
    }

    /// A completed transfer proves the server was reachable.
    func noteTransferSuccess() {
        mutate { $0.noteTransferSuccess() }
    }

    // MARK: - The one write path

    private static var now: TimeInterval {
        Date().timeIntervalSinceReferenceDate
    }

    /// Apply a change to the model, re-arm the expiry, and publish the three
    /// current facts. Every mutation goes through here, so the value the JS
    /// side holds and the value the loader reads can never disagree.
    private func mutate(_ change: (inout Reachability) -> Void) {
        lock.lock()
        change(&_reachability)
        let online = _reachability.isOnline(at: Self.now)
        let expensive = _isExpensive
        let constrained = _isConstrained
        _expiry?.cancel()
        _expiry = nil
        if let deadline = _reachability.proofExpiresAt() {
            let work = DispatchWorkItem { [weak self] in
                // Re-running the model at the deadline drops the stale proof
                // and publishes "online" — the app tries one transfer more.
                self?.mutate { $0.expire(at: Self.now) }
            }
            _expiry = work
            DispatchQueue.main.asyncAfter(deadline: .now() + max(0, deadline - Self.now), execute: work)
        }
        lock.unlock()
        DispatchQueue.main.async { [weak self] in
            self?.onNetworkChanged?(expensive, constrained, online)
        }
    }
}
