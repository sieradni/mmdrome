import EqConvolver
import XCTest

/// The convolver against the plain definition of a convolution.
final class ConvolverTests: XCTestCase {
    private typealias Stereo = (left: [Float], right: [Float])

    /// Repeatable noise.
    private struct Noise {
        var state: UInt64
        mutating func next() -> Float {
            state = state &* 6364136223846793005 &+ 1442695040888963407
            return Float(Int32(truncatingIfNeeded: state >> 32)) / Float(Int32.max)
        }
        mutating func samples(_ count: Int, decay: Float = 1) -> [Float] {
            var level: Float = 1
            return (0..<count).map { _ in
                level *= decay
                return next() * level
            }
        }
        mutating func upTo(_ limit: Int) -> Int { Int(abs(next()) * Float(limit - 1)) + 1 }
    }

    private struct Response {
        var paths: [[Float]]

        static let none = Response(paths: [])

        /// The definition: every past sample times the response at its age.
        func applied(to sound: Stereo) -> Stereo {
            switch paths.count {
            case 0: return sound
            case 1: return (Self.convolve(sound.left, paths[0]), Self.convolve(sound.right, paths[0]))
            case 2: return (Self.convolve(sound.left, paths[0]), Self.convolve(sound.right, paths[1]))
            default:
                return (
                    zip(Self.convolve(sound.left, paths[0]), Self.convolve(sound.right, paths[2])).map(+),
                    zip(Self.convolve(sound.left, paths[1]), Self.convolve(sound.right, paths[3])).map(+)
                )
            }
        }

        private static func convolve(_ x: [Float], _ h: [Float]) -> [Float] {
            var out = [Float](repeating: 0, count: x.count)
            x.withUnsafeBufferPointer { x in
                h.withUnsafeBufferPointer { h in
                    for n in 0..<x.count {
                        var sum = 0.0
                        var k = 0
                        while k <= n && k < h.count {
                            sum += Double(x[n - k]) * Double(h[k])
                            k += 1
                        }
                        out[n] = Float(sum)
                    }
                }
            }
            return out
        }

        @discardableResult
        func load(into convolver: OpaquePointer, fade: Int = 700) -> Bool {
            eq_convolver_load(convolver, paths.flatMap { $0 }, Int32(paths.count), paths.first?.count ?? 0, fade)
        }
    }

    private var noise = Noise(state: 7)

    private func randomResponse(paths: Int, length: Int) -> Response {
        Response(paths: (0..<paths).map { _ in noise.samples(length, decay: 1 - 4 / Float(length)) })
    }

    private func makeConvolver(_ length: Int) -> OpaquePointer {
        let convolver = eq_convolver_create(length)!
        addTeardownBlock { eq_convolver_destroy(convolver) }
        return convolver
    }

    /// Process `sound` from `start` to `end` in pieces of random sizes.
    private func process(_ convolver: OpaquePointer, _ sound: inout Stereo, _ range: Range<Int>, largest: Int = 1300) {
        var at = range.lowerBound
        while at < range.upperBound {
            let frames = min(noise.upTo(largest), range.upperBound - at)
            sound.left.withUnsafeMutableBufferPointer { left in
                sound.right.withUnsafeMutableBufferPointer { right in
                    eq_convolver_process(convolver, left.baseAddress! + at, right.baseAddress! + at, frames)
                }
            }
            at += frames
        }
    }

    private func noiseSound(_ count: Int) -> Stereo { (noise.samples(count), noise.samples(count)) }

    private func assertEqual(_ a: Stereo, _ b: Stereo, _ range: Range<Int>, _ note: String = "", line: UInt = #line) {
        var worst: Float = 0
        for i in range { worst = max(worst, abs(a.left[i] - b.left[i]), abs(a.right[i] - b.right[i])) }
        XCTAssertLessThan(worst, 2e-4, note, line: line)
    }

    func testEveryLayoutIsAnExactConvolution() {
        for paths in [0, 1, 2, 4] {
            for length in [1, 300, 512, 513, 1024, 2300] {
                let response = randomResponse(paths: paths, length: length)
                let convolver = makeConvolver(2300)
                XCTAssertTrue(response.load(into: convolver))
                let sound = noiseSound(4000)
                var out = sound
                process(convolver, &out, 0..<4000)
                assertEqual(out, response.applied(to: sound), 0..<4000, "\(paths) paths of \(length)")
            }
        }
    }

    func testOneSampleComesOutWithoutDelay() {
        let response = randomResponse(paths: 4, length: 2000)
        for block in [1, 64, 471, 512, 4096] {
            let convolver = makeConvolver(2000)
            response.load(into: convolver)
            var out: Stereo = ([1] + Array(repeating: 0, count: 4095), Array(repeating: 0, count: 4096))
            process(convolver, &out, 0..<4096, largest: block)
            let silence = [Float](repeating: 0, count: 2096)
            assertEqual(out, (response.paths[0] + silence, response.paths[1] + silence), 0..<4096, "block \(block)")
        }
    }

    func testAChangeFadesBetweenTwoFullySettledSounds() {
        let responses: [Response] = [
            .none, randomResponse(paths: 1, length: 1800), randomResponse(paths: 4, length: 900),
            randomResponse(paths: 2, length: 2300), .none,
        ]
        let convolver = makeConvolver(2300)
        responses[0].load(into: convolver)
        let sound = noiseSound(12_000)
        let settled = responses.map { $0.applied(to: sound) }
        var out = sound
        var expected = settled[0]
        for step in 1..<responses.count {
            // Anywhere inside a block, and with the fade across several blocks.
            let start = step * 2500 + step * 37
            process(convolver, &out, (step == 1 ? 0 : (step - 1) * 2537)..<start)
            responses[step].load(into: convolver, fade: 1200)
            for i in start..<12_000 {
                let share = min(1, Float(i - start + 1) / 1200)
                expected.left[i] = settled[step - 1].left[i] * (1 - share) + settled[step].left[i] * share
                expected.right[i] = settled[step - 1].right[i] * (1 - share) + settled[step].right[i] * share
            }
        }
        process(convolver, &out, 4 * 2537..<12_000)
        assertEqual(out, expected, 0..<12_000)
    }

    func testTheFirstResponseIsHeardFromTheFirstSample() {
        let convolver = makeConvolver(1000)
        randomResponse(paths: 1, length: 1000).load(into: convolver)
        let last = randomResponse(paths: 2, length: 800)
        last.load(into: convolver, fade: 100_000)
        let sound = noiseSound(2000)
        var out = sound
        process(convolver, &out, 0..<2000)
        assertEqual(out, last.applied(to: sound), 0..<2000)
    }

    func testOfSeveralChangesDuringAFadeOnlyTheLastIsPlayed() {
        let first = randomResponse(paths: 1, length: 600)
        let second = randomResponse(paths: 1, length: 600)
        let last = randomResponse(paths: 1, length: 600)
        let convolver = makeConvolver(1000)
        first.load(into: convolver)
        let sound = noiseSound(8000)
        var out = sound
        process(convolver, &out, 0..<1000)
        second.load(into: convolver, fade: 2000)
        process(convolver, &out, 1000..<1500, largest: 100)
        randomResponse(paths: 4, length: 900).load(into: convolver)
        last.load(into: convolver, fade: 500)
        process(convolver, &out, 1500..<8000, largest: 100)
        let settled = last.applied(to: sound)
        // The second fade begins within one processed piece after the first one's end.
        assertEqual(out, settled, 3700..<8000)
        XCTAssertGreaterThan(abs(out.left[2900] - settled.left[2900]) + abs(out.left[2901] - settled.left[2901]), 1e-3)
    }

    func testMonoIsTheLeftSideOfASoundOnBothSides() {
        let response = randomResponse(paths: 4, length: 1500)
        let convolver = makeConvolver(1500)
        response.load(into: convolver)
        let sound = noise.samples(3000)
        var out = sound
        out.withUnsafeMutableBufferPointer { eq_convolver_process(convolver, $0.baseAddress!, nil, 3000) }
        let expected = response.applied(to: (sound, sound)).left
        XCTAssertLessThan(zip(out, expected).map { abs($0 - $1) }.max()!, 2e-4)
    }

    func testALongResponseIsCutAndABadOneRefused() {
        let convolver = makeConvolver(1024)
        let response = randomResponse(paths: 1, length: 3000)
        XCTAssertTrue(response.load(into: convolver))
        let sound = noiseSound(3000)
        var out = sound
        process(convolver, &out, 0..<3000)
        assertEqual(out, Response(paths: [Array(response.paths[0][..<1024])]).applied(to: sound), 0..<3000)

        XCTAssertFalse(eq_convolver_load(convolver, [1, 2, 3], 3, 1, 10))
        XCTAssertFalse(eq_convolver_load(convolver, nil, 1, 10, 10))
        XCTAssertFalse(eq_convolver_load(convolver, [1], 1, 0, 10))
    }

    /// Meant for `swift test --sanitize=thread` and `--sanitize=address`.
    func testChangesFromAnotherThreadWhilePlaying() {
        let convolver = makeConvolver(3000)
        let responses = (0..<4).map { randomResponse(paths: [0, 1, 2, 4][$0], length: 200 + $0 * 900) }
        let playing = expectation(description: "played")
        let address = Int(bitPattern: UnsafeRawPointer(convolver))
        Thread.detachNewThread {
            var left = [Float](repeating: 0.1, count: 256)
            var right = left
            for _ in 0..<3000 { eq_convolver_process(OpaquePointer(bitPattern: address), &left, &right, 256) }
            playing.fulfill()
        }
        for i in 0..<400 { responses[i % 4].load(into: convolver, fade: 300) }
        wait(for: [playing], timeout: 60)
    }
}
