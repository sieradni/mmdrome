// Stub module `Network` for the offline adapter verification target.
//
// NOT SHIPPED. Declares the two symbols `NetworkMonitor.swift` uses, with the
// SDK's shapes: NWPathMonitor.pathUpdateHandler/start(queue:)/cancel() and
// NWPath.status/.isExpensive/.isConstrained. No path monitoring happens.
@_exported import Foundation

public final class NWPath {
    public enum Status { case satisfied, unsatisfied, requiresConnection }
    public var status: Status { .satisfied }
    public var isExpensive: Bool { false }
    public var isConstrained: Bool { false }
}

public final class NWPathMonitor {
    public var pathUpdateHandler: ((NWPath) -> Void)?
    public init() {}
    public func start(queue: DispatchQueue) {}
    public func cancel() {}
}
