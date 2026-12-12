import Foundation
import XCTest
@testable import BackgroundAudioCore

/// Pins the durable preload index's honesty rules (2026-12-13).
///
/// The bug this fixes: the rolling cache map was in memory only, so a real iOS
/// process relaunch forgot every preloaded track while the bytes were still in
/// `Caches` — the boot probe saw nothing and the app trimmed rows it could
/// play. The fix must not trade that for the opposite error, so these tests pin
/// both directions: a row is only kept when its file is readable audio, and an
/// unreadable index is UNKNOWN (never "empty", which would wipe the queue).
final class PreloadIndexTests: XCTestCase {

    // MARK: - decode: empty vs unknown

    func testMissingFileIsAKnownEmptyIndex() {
        XCTAssertEqual(PreloadIndex.decode(exists: false, data: nil), .empty)
    }

    func testUnreadableFileIsUnknownNotEmpty() {
        // The file exists but the READ failed (io error)…
        XCTAssertEqual(PreloadIndex.decode(exists: true, data: nil), .unreadable)
        // …or it read fine and decoded to garbage.
        XCTAssertEqual(PreloadIndex.decode(exists: true, data: Data("not json".utf8)), .unreadable)
    }

    func testRowsDecodeAndAnEmptyObjectIsKnownEmpty() throws {
        let rows = ["navidrome-1|raw": "abc"]
        let data = try JSONEncoder().encode(rows)
        XCTAssertEqual(PreloadIndex.decode(exists: true, data: data), .rows(rows))
        XCTAssertEqual(PreloadIndex.decode(exists: true, data: Data("{}".utf8)), .rows([:]))
    }

    // MARK: - sanitize: a claim always needs readable bytes

    func testAValidRowIsKept() {
        let (kept, dropped) = PreloadIndex.sanitize(["navidrome-1|raw": "f1"]) { _ in 12_345 }
        XCTAssertEqual(kept, ["navidrome-1|raw": "f1"])
        XCTAssertTrue(dropped.isEmpty)
    }

    func testMissingZeroLengthAndUndersizedFilesDropTheirRows() {
        let rows = ["a|raw": "a", "b|raw": "b", "c|raw": "c", "d|raw": "d"]
        let sizes: [String: Int] = ["a": PreloadIndex.minimumAudioBytes, "b": 0, "c": PreloadIndex.minimumAudioBytes - 1]
        let (kept, dropped) = PreloadIndex.sanitize(rows) { name in sizes[name] }
        XCTAssertEqual(kept, ["a|raw": "a"], "only the readable, big-enough file may be kept")
        XCTAssertEqual(dropped, ["b|raw", "c|raw", "d|raw"], "the stale rows are named so the caller can drop them")
    }

    func testMinimumMatchesTheServeFloor() {
        // ONE number: the loader's serve gate and this boot validation must not
        // drift apart, or a file can be "restored" and then refused at serve.
        XCTAssertEqual(PreloadIndex.minimumAudioBytes, 4096)
    }

    // MARK: - key parsing (rehydration needs the variant back)

    func testTrackIdAndVariantRoundTripThroughTheCacheKey() {
        let id = "navidrome-42"
        let variants: [TrackVariant] = [
            .raw,
            .transcode(format: "mp3", maxBitRate: 64),
            .transcode(format: "opus", maxBitRate: 128),
        ]
        for variant in variants {
            let key = transcodeCacheKey(trackId: id, variant: variant)
            XCTAssertEqual(PreloadIndex.trackId(of: key), id)
            XCTAssertEqual(variantFromCacheKey(key), variant)
        }
    }

    func testMalformedKeysNeverGuessAVariant() {
        XCTAssertNil(variantFromCacheKey("navidrome-1"))
        XCTAssertNil(variantFromCacheKey("navidrome-1|"))
        XCTAssertNil(variantFromCacheKey("navidrome-1|mp3"))
        XCTAssertNil(variantFromCacheKey("navidrome-1|mp3@loud"))
        XCTAssertNil(variantFromCacheKey("navidrome-1|mp3@0"))
    }
}
