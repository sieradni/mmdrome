import Foundation

/// One equalizer setting as an impulse response, made for one sample rate.
/// `nativeEqSender.ts` sends it and the `EqConvolver` package plays it.
public struct EqResponse: Equatable {
    public let sampleRate: Double
    /// 1: the same for both sides. 2: left, right. 4: left to left, left to
    /// right, right to left, right to right.
    public let paths: Int
    /// 32-bit floats, one path after another.
    public let samples: Data

    /// Nil when the payload is no response.
    public init?(sampleRate: Double?, paths: Int?, base64: String?) {
        guard let sampleRate, sampleRate > 0, let paths, [1, 2, 4].contains(paths),
              let base64, let samples = Data(base64Encoded: base64),
              !samples.isEmpty, samples.count % (paths * 4) == 0
        else { return nil }
        self.sampleRate = sampleRate
        self.paths = paths
        self.samples = samples
    }

    private static let bandFrequencies: [Double] = [31, 62, 125, 250, 500, 1000, 2000, 4000, 8000, 16000]

    /// The fields `describeImpulse` in eqSound.ts gives for the web engine:
    /// the levels are in dB at the ten bands, for a sound that is the same on
    /// both sides.
    public func debugState() -> [String: Any] {
        let length = samples.count / 4 / paths
        let all = [Float](unsafeUninitializedCapacity: length * paths) { buffer, count in
            count = samples.copyBytes(to: buffer) / 4
        }
        let sides = (paths == 4 ? [[0, 2], [1, 3]] : [[0], [paths - 1]]).map { side in
            (0..<length).map { n in side.reduce(0.0) { $0 + Double(all[$1 * length + n]) } }
        }
        let levels = sides.map { side in
            Self.bandFrequencies.map { Self.level(of: side, at: 2 * Double.pi * $0 / sampleRate) }
        }
        return ["on": true, "sampleRate": sampleRate, "samples": length, "paths": paths, "left": levels[0], "right": levels[1]]
    }

    /// The level in dB, to two decimals, at one angular frequency.
    private static func level(of response: [Double], at omega: Double) -> Double {
        let step = (cos: cos(omega), sin: sin(omega))
        var turn = (cos: 1.0, sin: 0.0)
        var sum = (cos: 0.0, sin: 0.0)
        for sample in response {
            sum = (sum.cos + sample * turn.cos, sum.sin + sample * turn.sin)
            turn = (turn.cos * step.cos - turn.sin * step.sin, turn.sin * step.cos + turn.cos * step.sin)
        }
        let power = sum.cos * sum.cos + sum.sin * sum.sin
        return (max(-200, 10 * log10(power)) * 100).rounded() / 100
    }
}

extension Array where Element == EqResponse {
    /// The one made for exactly this sample rate. With any other, every
    /// frequency would be moved.
    public func made(for sampleRate: Double) -> EqResponse? {
        first { $0.sampleRate == sampleRate }
    }
}
