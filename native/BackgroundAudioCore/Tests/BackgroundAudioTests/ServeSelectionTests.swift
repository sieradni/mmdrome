import Foundation
import XCTest
@testable import BackgroundAudioCore

/// Pins the serve rule that replaced the variant gate (2026-12-12).
///
/// The dump: the boot probe proved 168 tracks locally playable, then the serve
/// lookup answered "no file" for every one of them because it wanted a variant
/// that COVERED the request (an opus cache against an "original" request). The
/// engine opened a network writer each time and died -1009. A readable file for
/// the track IS the source; quality is only a preference between files.
final class ServeSelectionTests: XCTestCase {

    private let id = "navidrome-5lSwdbjICF2P43pDheaUXC"

    private func file(_ variant: TrackVariant, trackId: String? = nil) -> CachedFile {
        CachedFile(key: transcodeCacheKey(trackId: trackId ?? id, variant: variant), variant: variant)
    }

    func testATranscodeOnlyCacheIsServed() {
        // THE dump case: opus bytes on disk, an "original" request in flight.
        // The lookup has no request argument at all — that is the fix.
        let opus = file(.transcode(format: "opus", maxBitRate: 128))
        XCTAssertEqual(bestServableFile([opus], forTrackId: id), opus)
    }

    func testRawWinsOverATranscode() {
        let raw = file(.raw)
        let opus = file(.transcode(format: "opus", maxBitRate: 128))
        XCTAssertEqual(bestServableFile([opus, raw], forTrackId: id), raw)
        XCTAssertEqual(bestServableFile([raw, opus], forTrackId: id), raw)
    }

    func testHigherBitrateWins() {
        let low = file(.transcode(format: "mp3", maxBitRate: 64))
        let high = file(.transcode(format: "mp3", maxBitRate: 192))
        XCTAssertEqual(bestServableFile([low, high], forTrackId: id), high)
    }

    func testOnlyThisTracksFilesAreEligible() {
        let mine = file(.transcode(format: "opus", maxBitRate: 64))
        let other = file(.raw, trackId: "navidrome-other")
        XCTAssertEqual(bestServableFile([other, mine], forTrackId: id), mine)
        XCTAssertNil(bestServableFile([other], forTrackId: id), "no file for this track")
    }

    func testAnEmptyCacheHasNoAnswer() {
        XCTAssertNil(bestServableFile([], forTrackId: id))
    }

    func testAPrefixCollisionIsNotATrackMatch() {
        // `navidrome-abc` must not be served from `navidrome-abcdef`'s bytes.
        let sibling = file(.raw, trackId: "navidrome-abcdef")
        XCTAssertNil(bestServableFile([sibling], forTrackId: "navidrome-abc"))
    }
}
