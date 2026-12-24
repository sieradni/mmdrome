import Foundation
import XCTest
@testable import BackgroundAudioCore

final class EqResponseTests: XCTestCase {

    private func base64(_ samples: [Float]) -> String {
        samples.withUnsafeBufferPointer { Data(buffer: $0) }.base64EncodedString()
    }

    func testReadsWhatTheBridgeSends() throws {
        // [1, 0.5, -0.25, 0] as little-endian floats, the way nativeEqSender.test.ts expects them.
        let response = try XCTUnwrap(EqResponse(sampleRate: 48000, paths: 2, base64: "AACAPwAAAD8AAIC+AAAAAA=="))
        XCTAssertEqual(response.samples, [Float(1), 0.5, -0.25, 0].withUnsafeBufferPointer { Data(buffer: $0) })
        XCTAssertEqual(response.sampleRate, 48000)
        XCTAssertEqual(response.paths, 2)
    }

    func testRefusesWhatIsNoResponse() {
        let samples = base64([1, 0, 0, 0])
        XCTAssertNotNil(EqResponse(sampleRate: 44100, paths: 4, base64: samples))
        XCTAssertNil(EqResponse(sampleRate: nil, paths: 1, base64: samples))
        XCTAssertNil(EqResponse(sampleRate: 0, paths: 1, base64: samples))
        XCTAssertNil(EqResponse(sampleRate: 44100, paths: 3, base64: samples))
        XCTAssertNil(EqResponse(sampleRate: 44100, paths: nil, base64: samples))
        XCTAssertNil(EqResponse(sampleRate: 44100, paths: 1, base64: ""))
        XCTAssertNil(EqResponse(sampleRate: 44100, paths: 1, base64: "not base64!"))
        XCTAssertNil(EqResponse(sampleRate: 44100, paths: 2, base64: base64([1, 0, 0])), "half a sample per side")
    }

    func testOnlyTheExactSampleRateFits() throws {
        let responses = try [44100, 48000].map {
            try XCTUnwrap(EqResponse(sampleRate: $0, paths: 1, base64: base64([1])))
        }
        XCTAssertEqual(responses.made(for: 48000), responses[1])
        XCTAssertNil(responses.made(for: 24000))
        XCTAssertNil([EqResponse]().made(for: 48000))
    }

    func testMeasuresTheLevelOfBothSides() throws {
        // Half the level on the left, and on the right a sum of two inputs one sample apart.
        let response = try XCTUnwrap(EqResponse(
            sampleRate: 48000, paths: 4, base64: base64([0.5, 0, /**/ 1, 0, /**/ 0, 0, /**/ 0, 1])))
        let state = response.debugState()
        XCTAssertEqual(state["samples"] as? Int, 2)
        XCTAssertEqual(state["paths"] as? Int, 4)
        XCTAssertEqual(state["left"] as? [Double], Array(repeating: -6.02, count: 10))
        let right = try XCTUnwrap(state["right"] as? [Double])
        XCTAssertEqual(right[0], 6.02, accuracy: 0.01)
        // |1 + e^-iw| = 2·cos(w/2), at 8 and 16 kHz of 48 kHz.
        XCTAssertEqual(right[8], 20 * log10(3.0.squareRoot()), accuracy: 0.01)
        XCTAssertEqual(right[9], 0, accuracy: 0.01)
    }

    func testOnePathCountsForBothSides() throws {
        let state = try XCTUnwrap(EqResponse(sampleRate: 48000, paths: 1, base64: base64([2]))).debugState()
        XCTAssertEqual(state["left"] as? [Double], Array(repeating: 6.02, count: 10))
        XCTAssertEqual(state["right"] as? [Double], state["left"] as? [Double])
    }
}
