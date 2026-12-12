// Stub module `AVFoundation` for the offline adapter verification target.
//
// NOT SHIPPED. Nothing in the app imports this file: it exists only so the real
// `TrackFileLoader.swift` can be type-checked on a Linux host, which has no
// AVFoundation. Only the symbols that file uses are declared, with the same
// names, types and throwing behavior as the SDK:
//
//   AVAudioFile(forReading:) -> throws;  .length (Int64);  .fileFormat.sampleRate
//
// No playback behavior is modelled or claimed. See ../README.md.
@_exported import Foundation

public typealias AVAudioFramePosition = Int64

open class AVAudioFile {
    public struct Format {
        public let sampleRate: Double
        public init(sampleRate: Double = 44_100) { self.sampleRate = sampleRate }
    }
    public let fileFormat: Format
    public let processingFormat: Format
    public let length: AVAudioFramePosition

    public init(forReading fileURL: URL) throws {
        fileFormat = Format()
        processingFormat = Format()
        length = 0
    }
}
