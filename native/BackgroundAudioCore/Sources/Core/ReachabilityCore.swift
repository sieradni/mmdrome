import Foundation

/// Can this device reach the server right now?
///
/// TWO signals, never one (2026-12-12 second field dump). What the OS says
/// about an interface (`NWPath.status`) is not a statement about a route: a
/// Wi-Fi link with no upstream — a hotel portal, a dead gateway, a hotspot
/// whose uplink dropped — reports `satisfied`, and every request then dies
/// `-1009 notConnected` (13 of them in the dump, each one a three-row retry
/// circuit and no sound). The only thing that PROVES the server is reachable
/// (or not) is a transfer's own verdict.
///
///     isOnline = pathSatisfied && !provedNoRoute
///
/// A proof is a SNAPSHOT with a lifetime (`proofLifetimeSeconds`): a hotspot
/// can regain its uplink while the path status never changes, and an offline
/// policy stops the very requests that could disprove it — so the proof expires
/// and the app tries once more (one failed attempt a minute, the same order as
/// the artwork retry backoff).
///
/// Pure and clock-injected: every decision is a function of the values passed
/// in, so `swift test` pins it with no device, no `NWPathMonitor` and no timer.
public struct Reachability: Equatable, Sendable {
    /// How long a transfer's "no route" proof stands.
    public static let proofLifetimeSeconds: TimeInterval = 60

    /// What the OS says about the interface (`NWPath.status == .satisfied`).
    public private(set) var pathSatisfied: Bool
    /// When a transfer last PROVED there is no usable route (nil = never).
    public private(set) var provedNoRouteAt: TimeInterval?

    public init(pathSatisfied: Bool = true, provedNoRouteAt: TimeInterval? = nil) {
        self.pathSatisfied = pathSatisfied
        self.provedNoRouteAt = provedNoRouteAt
    }

    /// True while a proof is younger than its lifetime.
    public func proofIsLive(at now: TimeInterval) -> Bool {
        guard let provedNoRouteAt else { return false }
        // A negative age (clock moved backwards) is treated as live: an
        // unexpired proof must never be discarded by clock skew.
        return now - provedNoRouteAt < Self.proofLifetimeSeconds
    }

    /// The one answer: a satisfied path AND no live proof against it.
    public func isOnline(at now: TimeInterval) -> Bool {
        pathSatisfied && !proofIsLive(at: now)
    }

    /// When the live proof stops applying (nil = no proof recorded). The
    /// adapter schedules its re-publish at exactly this instant, so the value
    /// every consumer reads changes in ONE place.
    public func proofExpiresAt() -> TimeInterval? {
        provedNoRouteAt.map { $0 + Self.proofLifetimeSeconds }
    }

    /// A path update. A real TRANSITION (unsatisfied → satisfied) is new
    /// evidence that the link changed, so an old proof no longer applies; a
    /// repeated "satisfied" is exactly the report that was wrong — keep it.
    public mutating func notePath(satisfied: Bool) {
        if satisfied != pathSatisfied { provedNoRouteAt = nil }
        pathSatisfied = satisfied
    }

    /// A transfer ended in failure. Only a failure that PROVES no route
    /// (`TransferFailureInfo.provesNoRoute`) is evidence; a timeout, a cut
    /// mid-body, a TLS/HTTP rejection or our own byte verdict proves nothing
    /// about reachability.
    public mutating func noteTransferFailure(_ failure: TransferFailureInfo, at now: TimeInterval) {
        guard failure.provesNoRoute else { return }
        provedNoRouteAt = now
    }

    /// A completed transfer proves the server was reachable at that moment.
    public mutating func noteTransferSuccess() {
        provedNoRouteAt = nil
    }

    /// Drop a proof whose lifetime has passed. Called by the adapter at
    /// `proofExpiresAt()`; a proof that is still live is kept.
    public mutating func expire(at now: TimeInterval) {
        if !proofIsLive(at: now) { provedNoRouteAt = nil }
    }
}

/// The error a transfer is refused with when the device has PROVED it cannot
/// reach the server. It carries the SAME identity a real attempt reports
/// (`NSURLErrorDomain` / -1009 `notConnected`), so the dump's evidence line, the
/// JS retry ladder and the offline policy all read one vocabulary — a loader
/// verdict (-7001…-7004) would read as "the bytes are bad", which is not what
/// happened.
///
/// The domain and code are spelled as constants here (not the `NSURLError…`
/// constants) because this file must compile in the Linux test host too.
public enum NoRouteTransfer {
    public static let domain = "NSURLErrorDomain"
    public static let code = -1009

    public static func error() -> NSError {
        NSError(domain: domain, code: code)
    }
}
