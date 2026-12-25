#if canImport(AVFoundation)
import AVFoundation
import EqConvolver
import XCTest

/// The audio unit inside a real AVAudioEngine that renders into memory.
final class UnitTests: XCTestCase {
    /// player → the unit → output, or with the same nodes around it as in the app.
    private final class Player {
        let engine = AVAudioEngine()
        let player = AVAudioPlayerNode()
        let eq: AVAudioUnit
        let unit: EqConvolverUnit
        let format: AVAudioFormat
        private let buffer: AVAudioPCMBuffer

        init(rate: Double = 48_000, channels: AVAudioChannelCount = 2, asInTheApp: Bool = false) throws {
            eq = try XCTUnwrap(EqConvolverUnit.makeNode(), "the system made no unit")
            unit = try XCTUnwrap(eq.auAudioUnit as? EqConvolverUnit)
            format = AVAudioFormat(standardFormatWithSampleRate: rate, channels: channels)!
            try engine.enableManualRenderingMode(.offline, format: format, maximumFrameCount: 4096)
            buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 4096)!

            var before: [AVAudioNode] = [player]
            var after: [AVAudioNode] = []
            if asInTheApp {
                before += [AVAudioMixerNode(), AVAudioMixerNode(), AVAudioUnitTimePitch(), AVAudioUnitVarispeed()]
                after = [AVAudioMixerNode(), AVAudioMixerNode()]
            }
            (before + [eq] + after).forEach(engine.attach)
            for (from, to) in zip(before, before.dropFirst()) {
                engine.connect(from, to: to, format: from === player ? format : nil)
            }
            // A player has its default format, 44.1 kHz stereo, until it is connected.
            let around = asInTheApp ? before.last!.outputFormat(forBus: 0) : format
            engine.connect(before.last!, to: eq, format: around)
            engine.connect(eq, to: after.first ?? engine.mainMixerNode, format: around)
            for (from, to) in zip(after, after.dropFirst() + [engine.mainMixerNode]) {
                engine.connect(from, to: to, format: nil)
            }
        }

        func play(_ sound: [[Float]]) throws {
            let source = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(sound[0].count))!
            source.frameLength = source.frameCapacity
            for (channel, samples) in sound.enumerated() {
                source.floatChannelData![channel].update(from: samples, count: samples.count)
            }
            if !engine.isRunning { try engine.start() }
            player.scheduleBuffer(source, completionHandler: nil)
            player.play()
        }

        func render(_ frames: Int, block: Int = 512) throws -> [[Float]] {
            var out = [[Float]](repeating: [], count: Int(format.channelCount))
            while out[0].count < frames {
                let count = AVAudioFrameCount(min(block, frames - out[0].count))
                XCTAssertEqual(try engine.renderOffline(count, to: buffer), .success)
                for channel in out.indices {
                    out[channel] += UnsafeBufferPointer(start: buffer.floatChannelData![channel], count: Int(buffer.frameLength))
                }
            }
            return out
        }
    }

    private func data(_ paths: [[Float]]) -> Data {
        paths.flatMap { $0 }.withUnsafeBufferPointer { Data(buffer: $0) }
    }

    /// Falling noise that starts at full level, like a real response.
    private func response(_ count: Int, seed: Float) -> [Float] {
        // In steps, because the compiler gives up on it as one expression.
        (0..<count).map { (i: Int) -> Float in
            if i == 0 { return 0.8 }
            let noise: Float = sin(seed * Float(i * i % 9973))
            let level: Float = exp(-4 * Float(i) / Float(count))
            return 0.3 * noise * level
        }
    }

    private func assertEqual(_ out: [Float], _ expected: [Float], _ note: String, within: Float = 1e-3, line: UInt = #line) {
        XCTAssertEqual(out.count, expected.count, note, line: line)
        let worst: Float = zip(out, expected).map { abs($0 - $1) }.max() ?? .infinity
        XCTAssertLessThan(worst, within, note, line: line)
    }

    private let click: [Float] = [1] + Array(repeating: 0, count: 8191)
    private let silence = [Float](repeating: 0, count: 8192)

    func testTheEnginePlaysTheResponseAtEveryRateAndBlockSize() throws {
        for (rate, block) in [(44_100.0, 512), (48_000.0, 471), (96_000.0, 4096), (48_000.0, 64)] {
            let player = try Player(rate: rate)
            let paths = (1...4).map { response(6000, seed: Float($0)) }
            XCTAssertTrue(player.unit.load(response: data(paths), paths: 4))
            try player.play([click, silence])
            let out = try player.render(8192, block: block)
            let rest = [Float](repeating: 0, count: 2192)
            assertEqual(out[0], paths[0] + rest, "left at \(rate) in \(block)")
            assertEqual(out[1], paths[1] + rest, "right at \(rate) in \(block)")
        }
    }

    func testWithoutAResponseTheSoundIsUnchanged() throws {
        let sound = [response(8192, seed: 1.3), response(8192, seed: 2.1)]
        let untouched = try Player()
        try untouched.play(sound)
        let plain = try untouched.render(8192)

        let switchedOff = try Player()
        XCTAssertTrue(switchedOff.unit.load(response: Data(), paths: 0))
        try switchedOff.play(sound)
        let off = try switchedOff.render(8192)
        for side in 0..<2 {
            assertEqual(plain[side], sound[side], "before a response came, side \(side)", within: 1e-6)
            assertEqual(off[side], sound[side], "switched off, side \(side)", within: 1e-6)
        }
    }

    func testAMonoGraphWorks() throws {
        let player = try Player(channels: 1)
        let path = response(3000, seed: 1)
        XCTAssertTrue(player.unit.load(response: data([path]), paths: 1))
        try player.play([click])
        assertEqual(try player.render(8192)[0], path + [Float](repeating: 0, count: 5192), "mono")
    }

    func testTheResponseSurvivesAStopOfTheEngine() throws {
        let player = try Player()
        let path = response(3000, seed: 1)
        XCTAssertTrue(player.unit.load(response: data([path]), paths: 1))
        try player.play([click, click])
        _ = try player.render(1000)
        player.player.stop()
        player.engine.stop()
        try player.play([click, click])
        let expected = path + [Float](repeating: 0, count: 5192)
        assertEqual(try player.render(8192)[1], expected, "after a new start nothing of the old sound is left")
    }

    func testAChangeWhilePlayingFades() throws {
        let player = try Player()
        XCTAssertTrue(player.unit.load(response: data([[1]]), paths: 1))
        let steady = [Float](repeating: 0.5, count: 9600)
        try player.play([steady, steady])
        _ = try player.render(2048)
        XCTAssertTrue(player.unit.load(response: data([[0.5]]), paths: 1))
        let out = try player.render(6000)[0]
        XCTAssertEqual(out[0], 0.5, accuracy: 1e-3)
        XCTAssertEqual(out[720], 0.375, accuracy: 2e-3, "half way after 15 ms")
        XCTAssertEqual(out[2000], 0.25, accuracy: 1e-4)
        let steps: Float = zip(out, out.dropFirst()).map { abs($0 - $1) }.max()!
        XCTAssertLessThan(steps, 1e-3, "no step that could click")
    }

    func testTheUnitWorksBetweenTheNodesOfTheApp() throws {
        let player = try Player(rate: 44_100, asInTheApp: true)
        XCTAssertTrue(player.unit.load(response: data([[0.25]]), paths: 1))
        let steady = [Float](repeating: 0.8, count: 60_000)
        try player.play([steady, steady])
        let out = try player.render(40_000)
        XCTAssertEqual(out[0][39_000], 0.2, accuracy: 0.01)
        XCTAssertEqual(out[1][39_000], 0.2, accuracy: 0.01)
    }

    func testABrokenResponseIsRefused() throws {
        let player = try Player()
        XCTAssertFalse(player.unit.load(response: Data(count: 10), paths: 1))
        XCTAssertFalse(player.unit.load(response: Data(count: 12), paths: 2))
        XCTAssertFalse(player.unit.load(response: Data(count: 12), paths: 3))
        XCTAssertFalse(player.unit.load(response: Data(), paths: 1))
    }
}
#endif
