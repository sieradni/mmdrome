import XCTest
@testable import BackgroundAudioCore

/// `ServeGate` is the ONE answer to "may these bytes be served from disk"
/// (2026-12-12i). The probe, the play path and the start gate all ask it, so
/// these tests pin the answer rather than one caller's use of it.
final class ServeGateTests: XCTestCase {

    private func mayServe(
        size: Int,
        recorded: Int? = nil,
        served: TrackVariant = .raw,
        announced: Int? = 4096
    ) -> Bool {
        ServeGate.mayServe(
            size: size, recorded: recorded ?? size, served: served, announcedBytes: announced)
    }

    func testAnAudioSizedRawFileIsServable() {
        XCTAssertTrue(mayServe(size: 4096))
        XCTAssertTrue(mayServe(size: 4096, announced: 4096))
    }

    func testAFileBelowTheAudioMinimumIsNeverServable() {
        // 10 bytes cannot be audio, whatever the announced size says.
        XCTAssertFalse(mayServe(size: 10, announced: 10))
        XCTAssertFalse(mayServe(size: 4095))
    }

    func testARawFileShortOfTheAnnouncedSizeIsTruncated() {
        XCTAssertFalse(mayServe(size: 8192, announced: 4_000_000))
    }

    func testATranscodeIsNotJudgedAgainstTheSourceBytes() {
        // A cached opus copy is legitimately smaller than its source; judging it
        // against the source length would evict a playable file.
        XCTAssertTrue(mayServe(size: 8192, served: .transcode(format: "opus", maxBitRate: 128), announced: 4_000_000))
    }

    func testNoAnnouncedSizeMeansNoLengthHalf() {
        // A row that is not in the queue has no size evidence: the minimum still
        // applies, the length half cannot.
        XCTAssertTrue(mayServe(size: 8192, announced: nil))
        XCTAssertFalse(mayServe(size: 10, announced: nil))
    }

    func testTheSmallerOfCurrentAndRecordedBytesDecides() {
        // The disk purged the file down after it was stored: the store-time
        // number must not let it pass.
        XCTAssertFalse(mayServe(size: 8192, recorded: 100, announced: 4_000_000))
        XCTAssertFalse(mayServe(size: 100, recorded: 8192, announced: 4_000_000))
    }
}
