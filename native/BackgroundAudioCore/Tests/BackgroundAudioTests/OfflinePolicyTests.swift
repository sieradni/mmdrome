import XCTest
@testable import BackgroundAudioCore

final class OfflinePolicyTests: XCTestCase {
    func testInsideRadiusIsKept() {
        XCTAssertFalse(OfflinePolicy.shouldEvict(trackId: "a", index: 5, currentIndex: 5, keepRadius: 3, pinned: []))
        XCTAssertFalse(OfflinePolicy.shouldEvict(trackId: "a", index: 2, currentIndex: 5, keepRadius: 3, pinned: []))
        XCTAssertFalse(OfflinePolicy.shouldEvict(trackId: "a", index: 8, currentIndex: 5, keepRadius: 3, pinned: []))
    }

    func testOutsideRadiusIsEvicted() {
        XCTAssertTrue(OfflinePolicy.shouldEvict(trackId: "a", index: 1, currentIndex: 5, keepRadius: 3, pinned: []))
        XCTAssertTrue(OfflinePolicy.shouldEvict(trackId: "a", index: 9, currentIndex: 5, keepRadius: 3, pinned: []))
    }

    func testPinnedIsNeverEvictedByCleanup() {
        XCTAssertFalse(OfflinePolicy.shouldEvict(trackId: "keep", index: 0, currentIndex: 50, keepRadius: 3, pinned: ["keep"]))
        // …but an unpinned neighbour is still swept.
        XCTAssertTrue(OfflinePolicy.shouldEvict(trackId: "drop", index: 0, currentIndex: 50, keepRadius: 3, pinned: ["keep"]))
    }

    func testRadiusZeroKeepsOnlyTheActiveRow() {
        XCTAssertFalse(OfflinePolicy.shouldEvict(trackId: "a", index: 4, currentIndex: 4, keepRadius: 0, pinned: []))
        XCTAssertTrue(OfflinePolicy.shouldEvict(trackId: "b", index: 3, currentIndex: 4, keepRadius: 0, pinned: []))
    }

    func testNegativeRadiusIsTreatedAsZero() {
        XCTAssertFalse(OfflinePolicy.shouldEvict(trackId: "a", index: 4, currentIndex: 4, keepRadius: -5, pinned: []))
        XCTAssertTrue(OfflinePolicy.shouldEvict(trackId: "b", index: 3, currentIndex: 4, keepRadius: -5, pinned: []))
    }

    func testNormalizedPinsDeduplicatesAndSorts() {
        XCTAssertEqual(OfflinePolicy.normalizedPins(["b", "a", "b", ""]), ["a", "b"])
        XCTAssertEqual(OfflinePolicy.normalizedPins([]), [])
    }
}
