import Foundation
import XCTest
@testable import BackgroundAudioCore

/// Pins the ONE reachability model (2026-12-12 second field dump).
///
/// The dump: a Wi-Fi link reported `satisfied` while every request died -1009,
/// the app believed it was online, and the offline policy never ran. Reachability
/// is path status AND transfer evidence, a proof expires, and the refusal error
/// keeps the -1009 identity every consumer already reads.
final class ReachabilityCoreTests: XCTestCase {

    private func failure(_ code: Int) -> TransferFailureInfo {
        TransferFailureInfo.classify(NSError(domain: "NSURLErrorDomain", code: code))
    }

    // MARK: - The two signals

    func testAFreshDeviceIsOnline() {
        let r = Reachability()
        XCTAssertTrue(r.isOnline(at: 0))
    }

    func testNoRouteProofTurnsOfflineWhileThePathStillReadsSatisfied() {
        var r = Reachability()
        r.noteTransferFailure(failure(-1009), at: 100)
        XCTAssertTrue(r.pathSatisfied, "the OS still reports a satisfied path")
        XCTAssertFalse(r.isOnline(at: 100), "the transfer proved there is no route")
    }

    func testOnlyProofKindFailuresLatch() {
        // A timeout, a cut mid-body, a TLS/HTTP rejection and our own byte
        // verdicts prove nothing about reachability: treating them as offline
        // would stop playback the moment a transfer was merely slow.
        for code in [-1001, -1005, -1011, -1200, -1017] {
            var r = Reachability()
            r.noteTransferFailure(failure(code), at: 10)
            XCTAssertTrue(r.isOnline(at: 10), "\(code) must not be read as offline")
            XCTAssertNil(r.provedNoRouteAt)
        }
        var verdict = Reachability()
        verdict.noteTransferFailure(
            TransferFailureInfo.classify(NSError(domain: TransferFailureInfo.appDomain, code: -7003)),
            at: 10)
        XCTAssertTrue(verdict.isOnline(at: 10))
    }

    func testEveryProofKindLatches() {
        for code in [-1009, -1004, -1003, -1006] {
            var r = Reachability()
            r.noteTransferFailure(failure(code), at: 10)
            XCTAssertFalse(r.isOnline(at: 10), "\(code) proves no route")
        }
    }

    // MARK: - Expiry (60 s)

    func testAProofExpiresAfterItsLifetime() {
        var r = Reachability()
        r.noteTransferFailure(failure(-1009), at: 1_000)
        XCTAssertFalse(r.isOnline(at: 1_059), "still inside the lifetime")
        XCTAssertTrue(r.isOnline(at: 1_060), "exactly at the lifetime: expired")
        XCTAssertTrue(r.isOnline(at: 9_999))
    }

    func testTheExpiryInstantIsReportedForTheAdapterToScheduleOn() {
        var r = Reachability()
        XCTAssertNil(r.proofExpiresAt())
        r.noteTransferFailure(failure(-1009), at: 500)
        XCTAssertEqual(r.proofExpiresAt(), 560)
        XCTAssertEqual(Reachability.proofLifetimeSeconds, 60)
    }

    func testExpireDropsAStaleProofAndKeepsALiveOne() {
        var live = Reachability()
        live.noteTransferFailure(failure(-1009), at: 100)
        live.expire(at: 120)
        XCTAssertFalse(live.isOnline(at: 120), "a live proof must survive the publisher tick")

        var stale = Reachability()
        stale.noteTransferFailure(failure(-1009), at: 100)
        stale.expire(at: 200)
        XCTAssertTrue(stale.isOnline(at: 200))
        XCTAssertNil(stale.proofExpiresAt())
    }

    // MARK: - Clearing the proof

    func testACompletedTransferClearsTheProof() {
        var r = Reachability()
        r.noteTransferFailure(failure(-1009), at: 10)
        r.noteTransferSuccess()
        XCTAssertTrue(r.isOnline(at: 20))
    }

    func testARealPathTransitionClearsTheProof() {
        var r = Reachability()
        r.noteTransferFailure(failure(-1009), at: 10)
        r.notePath(satisfied: false)
        XCTAssertFalse(r.isOnline(at: 20), "an unsatisfied path is offline on its own")
        r.notePath(satisfied: true)
        XCTAssertTrue(r.isOnline(at: 20), "a link that came back is new evidence")
    }

    func testARepeatedSatisfiedReportNeverClearsTheProof() {
        // The report that was wrong must not be able to undo the proof.
        var r = Reachability()
        r.noteTransferFailure(failure(-1009), at: 10)
        r.notePath(satisfied: true)
        XCTAssertFalse(r.isOnline(at: 11))
        XCTAssertTrue(r.isOnline(at: 70), "only the lifetime ends it")
    }

    func testAnUnsatisfiedPathIsOfflineWithNoProof() {
        let r = Reachability(pathSatisfied: false)
        XCTAssertFalse(r.isOnline(at: 0))
    }

    // MARK: - The refusal identity

    func testNoRouteErrorKeepsTheIdentityARealAttemptReports() {
        let error = NoRouteTransfer.error()
        XCTAssertEqual(error.domain, "NSURLErrorDomain")
        XCTAssertEqual(error.code, -1009)
        XCTAssertEqual(TransferFailureInfo.classify(error).kind, .notConnected)
        XCTAssertTrue(TransferFailureInfo.classify(error).provesNoRoute)
    }

    /// The refusal and the evidence must be the same fact: when the model says
    /// offline, the loader refuses; when it says online, the loader tries.
    func testRefusalFollowsTheModel() {
        var r = Reachability()
        XCTAssertFalse(!r.isOnline(at: 0), "no proof: attempt the transfer")
        r.noteTransferFailure(failure(-1009), at: 0)
        XCTAssertTrue(!r.isOnline(at: 0), "proof: refuse before starting")
    }

    // MARK: - The pre-start refusal keeps the model's answer

    func testAFailureAfterExpiryIsProvedAgain() {
        var r = Reachability()
        r.noteTransferFailure(failure(-1009), at: 0)
        XCTAssertTrue(r.isOnline(at: 60))
        r.noteTransferFailure(failure(-1009), at: 61)
        XCTAssertFalse(r.isOnline(at: 61), "the retry failed: the proof is fresh again")
        XCTAssertEqual(r.proofExpiresAt(), 121)
    }
}
