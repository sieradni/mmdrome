// Host-side support for the offline adapter verification target.
//
// NOT SHIPPED. This file supplies the two things the real adapter sources need
// that a Linux host does not have. Neither changes what the real sources do.
import Foundation
import BackgroundAudioCore

/// A faithful copy of the plugin's real `NativeTrack` (AudioEngine.swift). The
/// loader constructs it from a dictionary and reads its fields, so the shape and
/// the failable initializer must match the app's, or the check is meaningless.
public struct NativeTrack {
    public let index: Int
    public let trackId: String
    public let queueEntryId: String?
    public let title: String
    public let artist: String
    public let album: String
    public let duration: Double
    public let size: Int
    public let url: URL
    public let coverUrl: URL?
    public let replayGain: Double?
    public let albumReplayGain: Double?
    public let seekCapability: SeekCapability?
    public let offlineAvailable: Bool

    public init?(from dict: [String: Any], index: Int) {
        guard
            let trackId = dict["trackId"] as? String,
            let title = dict["title"] as? String,
            let artist = dict["artist"] as? String,
            let album = dict["album"] as? String,
            let urlStr = dict["url"] as? String,
            let url = URL(string: urlStr)
        else { return nil }
        self.index = index
        self.trackId = trackId
        self.queueEntryId = dict["queueEntryId"] as? String
        self.title = title
        self.artist = artist
        self.album = album
        self.duration = dict["duration"] as? Double ?? 0
        self.size = dict["size"] as? Int ?? 0
        self.url = url
        if let coverStr = dict["coverUrl"] as? String, !coverStr.isEmpty {
            self.coverUrl = URL(string: coverStr)
        } else {
            self.coverUrl = nil
        }
        self.replayGain = dict["replayGain"] as? Double
        self.albumReplayGain = dict["albumReplayGain"] as? Double
        if let cap = dict["seekCapability"] as? [String: Any] {
            self.seekCapability = SeekCapability(dict: cap)
        } else {
            self.seekCapability = nil
        }
        self.offlineAvailable = dict["offlineAvailable"] as? Bool ?? false
    }
}

/// Darwin's SDK defines this resume-data key; the Linux Foundation does not. The
/// real source keeps using the Apple constant — this only satisfies the name.
public let NSURLSessionDownloadTaskResumeData = "NSURLSessionDownloadTaskResumeData"
