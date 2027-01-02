import Foundation
import Capacitor
import UIKit
import BackgroundAudioCore

@objc(BackgroundAudioPlugin)
public class BackgroundAudioPlugin: CAPPlugin, CAPBridgedPlugin {

    public let identifier = "BackgroundAudioPlugin"
    public let jsName = "BackgroundAudio"

    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "initialize", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "getOsVersion", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "probeFormat", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setQueue", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setQueueAndPlay", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "refreshQueue", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setLoopMode", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "playTrackAt", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "play", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "pause", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "toggle", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "seek", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "next", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "previous", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setSpeed", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setPitchOctaves", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setTapeMode", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setSnapTolerance", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setReplayGainMode", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setMasterVolume", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setCrossfade", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setAudioMixing", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setSeekEpochs", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setPreloadCount", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setSleepTimer", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setEq", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "getState", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "getDebugState", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "getDebugEvents", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setDebugDomains", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "resetRetryBranch", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "restartAudioEngine", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "getNetworkState", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setPinnedTrackIds", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "downloadTracks", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "cancelDownload", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "removeDownload", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "getOfflineState", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "getCachedTrackIds", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "getSpectrum", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "secureGet", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "secureSet", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "secureDelete", returnType: CAPPluginReturnPromise)
    ]

    private let engine = NativeAudioEngine()
    private lazy var offlineDownloads = OfflineDownloadManager(engine: engine)
    private let session = SessionController()
    private let nowPlaying = NowPlayingController()
    private var nowPlayingTimer: Timer?
    private var lastNetworkState: (Bool, Bool, Bool)?
    private let nativeSessionId = UUID().uuidString
    private var commandId = 0
    private var controlTranscript: [[String: Any]] = []
    private var controlTranscriptDropped = 0
    private static let controlTranscriptCapacity = 160

    private func recordControl(_ entry: [String: Any]) {
        var entry = entry
        entry["t"] = ProcessInfo.processInfo.systemUptime
        entry["commandId"] = commandId
        entry["appState"] = UIApplication.shared.applicationState.rawValue
        if controlTranscript.count == Self.controlTranscriptCapacity {
            controlTranscript.removeFirst()
            controlTranscriptDropped += 1
        }
        controlTranscript.append(entry)
    }

    /// Main-thread acceptance/publication boundary shared by app and remote.
    @discardableResult
    private func interpret(_ command: PlaybackCommand, origin: String, receivedAt: Double) -> PlaybackCommandResult {
        precondition(Thread.isMainThread)
        commandId += 1
        let executedAt = ProcessInfo.processInfo.systemUptime
        let before = engine.controlState()
        let result = PlaybackCommandInterpreter.perform(command,
            hasContent: engine.currentTrack() != nil, pressPauses: engine.presentation.pressPauses,
            execute: { semantic in
                switch semantic {
                case .play: self.engine.play()
                case .pause: self.engine.pause()
                case .toggle: preconditionFailure("toggle must resolve to explicit intent")
                case .next: self.engine.next()
                case .previous: self.engine.previous()
                case .seek(let position): self.engine.seek(to: position)
                }
            }, publish: {
                self.notifyPlaybackState()
                self.refreshNowPlaying(publisher: "command:\(origin)")
            })
        let after = engine.controlState()
        let intentChanged = (before["intentRevision"] as? UInt64) != (after["intentRevision"] as? UInt64)
        let effect = result != .accepted ? "rejected" :
            (intentChanged ? (engine.isCurrentlyPlaying ? "rendering" : "accepted-not-rendering") : "idempotent-or-position-command")
        recordControl([
            "kind": "command", "semantic": command.name, "origin": origin,
            "receivedAt": receivedAt, "executedAt": executedAt,
            "completedAt": ProcessInfo.processInfo.systemUptime,
            "result": result.rawValue, "effect": effect,
            "before": before, "after": after,
            "publicationRevision": nowPlaying.debugState()["revision"] ?? 0])
        return result
    }

    private func bridgeCommand(_ command: PlaybackCommand, call: CAPPluginCall) {
        let receivedAt = ProcessInfo.processInfo.systemUptime
        performOnMain { [weak self] in
            guard let self else { call.resolve(["accepted": false, "reason": "unavailable"]); return }
            let result = self.interpret(command, origin: "app-bridge", receivedAt: receivedAt)
            call.resolve(["accepted": result == .accepted, "reason": result.rawValue])
        }
    }
    /// Phase 4 (2026-10-02): trailing debounce for the network-change prefetch
    /// re-arm. Main-thread-only — the monitor callback hops to main and the
    /// scheduled fire runs on main.
    private var networkRearm = NetworkRearmDebounce()

    /// Capacitor invokes plugin methods on its serial bridge queue. The native
    /// audio graph, loader, timers, and engine state are main-thread-owned, so
    /// commands are marshalled before touching the engine and resolve only after
    /// the main-thread operation completes.
    private func performOnMain(_ work: @escaping () -> Void) {
        if Thread.isMainThread {
            work()
        } else {
            DispatchQueue.main.async(execute: work)
        }
    }

    private func performOnMainSync<T>(_ work: () -> T) -> T {
        if Thread.isMainThread { return work() }
        return DispatchQueue.main.sync(execute: work)
    }

    /// Phase 4 (2026-10-02, the network-churn plan): collapse a burst of path
    /// updates into ONE native prefetch re-arm. Classification-free and
    /// JS-independent (works backgrounded): the engine retries because the
    /// network changed, not because of a metered judgement. A staged stream
    /// owns the bandwidth and is skipped engine-side; no generation bump, so
    /// in-flight rows chain onto their existing task.
    private func noteNetworkChangeForRearm() {
        networkRearm.noteChange(at: Self.uptimeMs())
        scheduleNetworkRearm()
    }

    private func scheduleNetworkRearm() {
        guard let remaining = networkRearm.millisUntilEligible(at: Self.uptimeMs()) else { return }
        DispatchQueue.main.asyncAfter(deadline: .now() + .milliseconds(Int(remaining))) { [weak self] in
            guard let self else { return }
            if self.networkRearm.shouldFire(at: Self.uptimeMs()) {
                self.performOnMain { self.engine.rearmPrefetchAfterNetworkChange() }
            } else {
                self.scheduleNetworkRearm()
            }
        }
    }

    /// Monotonic milliseconds — the debounce clock (wall time can jump).
    private static func uptimeMs() -> Int64 {
        Int64(ProcessInfo.processInfo.systemUptime * 1000)
    }

    /// Any controller's diagnostic rides the engine's structured event log
    /// (2026-09-19) — one ring, one bridge read (`getDebugEvents`). Hops to
    /// main: the network monitor fires on its own queue.
    private func engineEvent(_ level: NativeEvent.Level, _ domain: String, _ message: String) {
        performOnMain { [weak self] in
            self?.engine.eventAdd(level, domain, message)
        }
    }

    @objc override public func load() {
        super.load()

        // Low data mode (PR-C): the network path monitor publishes cellular /
        // OS-Low-Data-Mode state to JS. Starts once; the initial path update
        // fires the first event, so JS also gets the boot snapshot via the
        // event channel (plus the on-demand getNetworkState below).
        NetworkMonitor.shared.onNetworkChanged = { [weak self] isExpensive, isConstrained, isOnline in
            guard let self = self else { return }
            if let (lastExpensive, lastConstrained, lastOnline) = self.lastNetworkState,
               lastExpensive == isExpensive, lastConstrained == isConstrained, lastOnline == isOnline {
                return // no-op re-evaluation — do not flood the event ring
            }
            // The prefetch re-arm follows the PATH bit only. `isConstrained`
            // is the OS Low Data Mode toggle — a user setting, not a network
            // change — and a toggle does not justify restarting the download
            // walk (review finding, 2026-10-02). Captured before the state
            // overwrite; the boot snapshot (nil) counts as a path change.
            let pathChanged = self.lastNetworkState?.0 != isExpensive
            // (2026-10-02e) The BOOT snapshot is not a transition: it would
            // otherwise stamp the engine at launch and make any cut in the
            // first 5 s read `churnSuspected`. Captured before the overwrite.
            let isFirstSnapshot = self.lastNetworkState == nil
            self.lastNetworkState = (isExpensive, isConstrained, isOnline)
            self.engineEvent(.info, "network", "changed isExpensive=\(isExpensive) isConstrained=\(isConstrained) isOnline=\(isOnline)")
            // Stamp the engine's failure-correlation clock the instant the
            // transition is seen (NOT at the debounced re-arm below, which is
            // 2.5 s late). See TransferCutCorrelation (2026-10-02e).
            if pathChanged && !isFirstSnapshot {
                self.performOnMain { self.engine.noteNetworkChangeOccurred() }
            }
            self.notifyListeners("networkStateChanged", data: [
                "isExpensive": isExpensive,
                "isConstrained": isConstrained,
                "isOnline": isOnline
            ])
            // Phase 4: debounced native prefetch re-arm (churn burst → one).
            if pathChanged { self.noteNetworkChangeForRearm() }
        }
        NetworkMonitor.shared.startIfNeeded()

        // Offline downloads (2026-12-07): the manager owns the serial queue;
        // the plugin only forwards its verdicts to JS.
        offlineDownloads.onEvent = { [weak self] trackId, state, bytes, total, error in
            var data: [String: Any] = ["trackId": trackId, "state": state]
            if let bytes { data["bytes"] = bytes }
            if let total { data["total"] = total }
            if let error { data["error"] = error }
            self?.notifyListeners("offlineDownloadProgress", data: data)
        }

        // Controller diagnostics route into the engine's structured event log
        // (2026-09-19): interruptions, route changes, artwork-guard drops —
        // previously silent, all danger-verifiable now.
        session.eventSink = { [weak self] level, message in
            self?.engineEvent(level, "session", message)
        }
        nowPlaying.eventSink = { [weak self] level, message in
            self?.engineEvent(level, "artwork", message)
        }

        // Session lifecycle → engine recovery (2026-10-04). An active
        // interruption makes the engine's ladder WAIT (re-activating
        // mid-interruption always fails); media-services reset/lost forces a
        // full rebuild — without this the graph stayed dead until relaunch.
        session.onInterruptionStateChanged = { [weak self] active in
            self?.performOnMain { self?.engine.setInterruptionActive(active) }
        }
        // 2026-11-17: COALESCED, never a rebuild per notification. iOS delivers
        // reset/lost in bursts (and as a lost→reset pair); the old direct
        // `rebuildAudioStack()` tore the graph down repeatedly, and each
        // attempt logged `rebuild start failed — recovery remains pending`
        // while the player could not start anything at all.
        session.onSessionInvalidated = { [weak self] in
            self?.performOnMain { self?.engine.audioServicesInvalidated() }
        }
        // Stale-flag correction (2026-10-08): the engine PROVED a start
        // succeeded while the controller still believed an interruption was
        // active (iOS skipped the `.ended` edge — 9 begins / 0 ends in the
        // field dump). Mirror the clear back so the controller's copy cannot
        // diverge: its edge guard would otherwise swallow the NEXT genuine
        // `.began` and the engine would silently stop believing interruptions.
        engine.onStaleInterruptionCleared = { [weak self] in
            self?.performOnMain { self?.session.clearStaleInterruption() }
        }

        session.configure(
            onPause: { [weak self] cancelRetries in
                self?.performOnMain {
                    self?.engine.pause(cancelRetries: cancelRetries)
                    self?.notifyPlaybackState()
                    self?.refreshNowPlaying(publisher: cancelRetries ? "route-pause" : "interruption-begin")
                }
            },
            onResume: { [weak self] shouldResume in
                self?.performOnMain {
                    self?.engine.resumeAfterInterruption(shouldResume: shouldResume)
                    self?.notifyPlaybackState()
                    self?.refreshNowPlaying(publisher: "interruption-end")
                }
            },
            desiredPlaying: { [weak self] in self?.performOnMainSync { self?.engine.desiredPlaying ?? false } ?? false }
        )

        engine.onTrackChanged = { [weak self] trackId, entryId in
            guard let self = self else { return }
            var data: [String: Any] = ["trackId": trackId]
            if let entryId { data["queueEntryId"] = entryId }
            self.notifyListeners("trackChanged", data: data)
            self.refreshNowPlaying()
        }
        engine.onPlaybackStateChanged = { [weak self] playing in
            guard let self = self else { return }
            // Rendering can stop transiently inside setQueueAndPlay/retry.
            // Do not advertise that internal teardown as an accepted Pause:
            // it would reset JS's bounded retry history on every reload.
            self.notifyPlaybackState(includeIntent: playing)
            if playing {
                self.startNowPlayingTimer()
            } else {
                self.stopNowPlayingTimer()
            }
            self.refreshNowPlaying()
        }
        engine.onQueueEnded = { [weak self] in
            guard let self = self else { return }
            self.notifyListeners("ended", data: [:])
            self.refreshNowPlaying()
        }
        engine.onPlaybackBlocked = { [weak self] message in
            self?.notifyListeners("error", data: ["message": message, "recovery": "stop"])
        }
        engine.onError = { [weak self] message in
            self?.notifyListeners("error", data: ["message": message])
        }
        // Recovery ladder (2026-10-04): a distinct UNAVAILABLE signal, separate
        // from the per-track `error`. JS stops advancing the queue and offers
        // an explicit restart; `engineRecovered` clears the banner.
        engine.onEngineUnavailable = { [weak self] in
            self?.notifyListeners("engineUnavailable", data: ["unavailable": true])
        }
        engine.onEngineRecovered = { [weak self] in
            self?.notifyListeners("engineRecovered", data: ["unavailable": false])
            self?.refreshNowPlaying()
        }
        engine.onEqSampleRateChanged = { [weak self] sampleRate in
            self?.notifyListeners("eqSampleRate", data: ["sampleRate": sampleRate])
        }
        engine.onSleepTimerFired = { [weak self] in
            self?.notifyListeners("sleepTimerFired", data: [:])
            self?.notifyPlaybackState()
            self?.refreshNowPlaying(publisher: "sleep-timer")
        }
        // Seek-epoch lifecycle (Phase 2, 2026-10-07): an epoch is a third
        // POSITIONING actor beside engage/refreshQueue — JS records it in the
        // bridge trail and the self-test folds its verdict.
        engine.onStreamEpoch = { [weak self] data in
            self?.notifyListeners("streamEpoch", data: data)
        }
        engine.onPreloadProgress = { [weak self] trackId, state, progress in
            var data: [String: Any] = ["trackId": trackId, "state": state]
            if let progress = progress {
                data["progress"] = progress
            }
            self?.notifyListeners("preloadProgress", data: data)
        }

        nowPlaying.onCommand = { [weak self] command, receivedAt in
            guard let self else { return .unavailable }
            return self.interpret(command, origin: "remote-command", receivedAt: receivedAt)
        }
        nowPlaying.publicationSink = { [weak self] snapshot in
            guard let self else { return }
            self.recordControl(["kind": "publication", "snapshot": snapshot,
                "engine": self.engine.controlState(),
                "timerActive": self.nowPlayingTimer != nil])
        }
        // Callbacks exist BEFORE registering/enabling any system target.
        performOnMain { [weak self] in self?.nowPlaying.setupRemoteCommands() }
    }

    deinit {
        nowPlayingTimer?.invalidate()
        nowPlaying.teardownRemoteCommands()
    }

    // MARK: - Commands

    @objc func initialize(_ call: CAPPluginCall) {
        call.resolve()
    }

    /// The OS major version (2026-09-21: the codec-capability table's gate).

    /// The WKWebView UA is NOT a reliable OS signal - Capacitor/Safari UA

    /// freezes and spoofing both break the Version token parse, which

    /// silently forced the mp3 LDM fallback on an iOS 26/27 device. The OS

    /// itself is authoritative and cheap.

    @objc func getOsVersion(_ call: CAPPluginCall) {

        let major = ProcessInfo.processInfo.operatingSystemVersion.majorVersion

        call.resolve(["major": major])

    }

    /// Evidence-based codec probe (2026-09-21 — the static OS-version table
    /// decided verdicts with ZERO evidence and pinned a bogus mp3 fallback
    /// twice in the field). The engine's loader downloads a tiny sample of
    /// `url` (a low-bitrate server-side transcode) and hands the REAL bytes
    /// to AVAudioFile — the exact decoder the playback graph uses. Verdicts:
    /// 'ok' | 'unsupported' (evidence-backed, persistable) | 'network'
    /// (transport failure / error body — NEVER persisted, retried next boot).
    @objc func probeFormat(_ call: CAPPluginCall) {
        let urlStr = call.getString("url", "")
        guard let url = URL(string: urlStr), !urlStr.isEmpty,
              url.scheme == "http" || url.scheme == "https" else {
            call.resolve(["verdict": "unknown", "detail": "probeFormat requires an http(s) url"])
            return
        }
        DecodeProbeRunner.probeDecode(sampleURL: url) { verdict, detail in
            call.resolve(["verdict": verdict, "detail": detail])
        }
    }


    @objc func setQueue(_ call: CAPPluginCall) {
        let raw = call.getArray("tracks", [])
        let tracks: [NativeTrack] = raw.enumerated().compactMap { idx, object in
            guard let dict = object as? JSObject else { return nil }
            return NativeTrack(from: dict, index: idx)
        }
        let activeIndex = call.getInt("activeIndex", 0)
        let loopMode = NativeLoopMode(rawValue: call.getString("loopMode", "none")) ?? .none
        performOnMain { [weak self] in
            guard let self else { call.resolve(); return }
            self.engine.setQueue(tracks: tracks, activeIndex: activeIndex, loopMode: loopMode)
            self.refreshNowPlaying(publisher: "set-queue")
            call.resolve()
        }
    }

    @objc func setQueueAndPlay(_ call: CAPPluginCall) {
        let raw = call.getArray("tracks", [])
        let tracks: [NativeTrack] = raw.enumerated().compactMap { idx, object in
            guard let dict = object as? JSObject else { return nil }
            return NativeTrack(from: dict, index: idx)
        }
        let activeIndex = call.getInt("activeIndex", 0)
        let loopMode = NativeLoopMode(rawValue: call.getString("loopMode", "none")) ?? .none
        let autoPlay = call.getBool("autoPlay", true)
        performOnMain { [weak self] in
            guard let self else { call.resolve(); return }
            self.engine.setQueueAndPlay(tracks: tracks, activeIndex: activeIndex, loopMode: loopMode, autoPlay: autoPlay)
            // Ensure lock-screen updates even when playback hasn't started yet — the
            // trackChanged event fired synchronously above, but if the caller
            // restarts the same track (oldId==newId) no event fires and the previous
            // track's artwork/duration would linger until the next timer tick.
            self.notifyPlaybackState(includeIntent: false)
            self.refreshNowPlaying()
            call.resolve()
        }
    }

    @objc func refreshQueue(_ call: CAPPluginCall) {
        let raw = call.getArray("tracks", [])
        let tracks: [NativeTrack] = raw.enumerated().compactMap { idx, object in
            guard let dict = object as? JSObject else { return nil }
            return NativeTrack(from: dict, index: idx)
        }
        let activeIndex = call.getInt("activeIndex", 0)
        performOnMain { [weak self] in
            guard let self else { call.resolve(); return }
            self.engine.refreshQueue(tracks: tracks, activeIndex: activeIndex)
            self.refreshNowPlaying(publisher: "refresh-queue")
            call.resolve()
        }
    }

    @objc func setLoopMode(_ call: CAPPluginCall) {
        let mode = NativeLoopMode(rawValue: call.getString("loopMode", "none")) ?? .none
        performOnMain { [weak self] in
            guard let self else { call.resolve(); return }
            self.engine.setLoopMode(mode)
            call.resolve()
        }
    }

    @objc func playTrackAt(_ call: CAPPluginCall) {
        let index = call.getInt("index", 0)
        let autoPlay = call.getBool("autoPlay", true)
        performOnMain { [weak self] in
            guard let self else { call.resolve(); return }
            self.engine.playTrack(at: index, autoPlay: autoPlay)
            self.notifyPlaybackState(includeIntent: false)
            self.refreshNowPlaying(publisher: "play-track")
            call.resolve()
        }
    }

    @objc func play(_ call: CAPPluginCall) { bridgeCommand(.play, call: call) }

    @objc func pause(_ call: CAPPluginCall) { bridgeCommand(.pause, call: call) }

    @objc func toggle(_ call: CAPPluginCall) { bridgeCommand(.toggle, call: call) }

    @objc func seek(_ call: CAPPluginCall) {
        let position = call.getDouble("position", 0)
        bridgeCommand(.seek(position), call: call)
    }

    @objc func next(_ call: CAPPluginCall) { bridgeCommand(.next, call: call) }

    @objc func previous(_ call: CAPPluginCall) { bridgeCommand(.previous, call: call) }

    @objc func setSpeed(_ call: CAPPluginCall) {
        let speed = call.getDouble("speed", 1)
        performOnMain { [weak self] in
            guard let self else { call.resolve(); return }
            self.engine.setSpeed(speed)
            self.refreshNowPlaying(publisher: "speed")
            call.resolve()
        }
    }

    @objc func setPitchOctaves(_ call: CAPPluginCall) {
        let octaves = call.getDouble("octaves", 0)
        performOnMain { [weak self] in
            guard let self else { call.resolve(); return }
            self.engine.setPitchOctaves(octaves)
            call.resolve()
        }
    }

    @objc func setTapeMode(_ call: CAPPluginCall) {
        let enabled = call.getBool("enabled", false)
        performOnMain { [weak self] in
            guard let self else { call.resolve(); return }
            self.engine.setTapeMode(enabled)
            call.resolve()
        }
    }

    @objc func setSnapTolerance(_ call: CAPPluginCall) {
        let semitones = call.getDouble("semitones", 0.15)
        performOnMain { [weak self] in
            guard let self else { call.resolve(); return }
            self.engine.setSnapTolerance(semitones)
            call.resolve()
        }
    }

    @objc func setReplayGainMode(_ call: CAPPluginCall) {
        let mode = call.getString("mode", "off")
        performOnMain { [weak self] in
            guard let self else { call.resolve(); return }
            self.engine.setReplayGainMode(mode)
            call.resolve()
        }
    }

    @objc func setMasterVolume(_ call: CAPPluginCall) {
        let volume = call.getDouble("volume", 1)
        performOnMain { [weak self] in
            guard let self else { call.resolve(); return }
            self.engine.setMasterVolume(volume)
            call.resolve()
        }
    }

    @objc func setCrossfade(_ call: CAPPluginCall) {
        let duration = call.getDouble("duration", 0)
        let curve = call.getString("curve", "sigmoid")
        let steepness = call.getDouble("sigmoidSteepness", 6)
        performOnMain { [weak self] in
            guard let self else { call.resolve(); return }
            self.engine.setCrossfade(duration: duration, curve: curve, sigmoidSteepness: steepness)
            call.resolve()
        }
    }

    /// Audio sharing mode (Settings → Playback → Audio Mixing): 'exclusive'
    /// (default) or 'mix'. Applies live via the session controller and mirrors
    /// onto the engine so `ensureEngineRunning` restarts keep the choice.
    @objc func setAudioMixing(_ call: CAPPluginCall) {
        let mode = call.getString("mode", "exclusive")
        performOnMain { [weak self] in
            guard let self else { call.resolve(); return }
            self.session.setMixingMode(mode)
            self.engine.audioMixingMode = mode
            call.resolve()
        }
    }

    /// The seek-epoch kill switch (Phase 2, 2026-10-07): `auto` (default) lets
    /// a far seek open a server-offset epoch; `off` reproduces Phase-1
    /// behavior exactly — the field rollback, no release required. MUST be in
    /// `pluginMethods` above (the §3.4 getMethod gate silently drops
    /// unregistered names).
    @objc func setSeekEpochs(_ call: CAPPluginCall) {
        let mode = SeekEpochMode(rawValue: call.getString("mode", "auto") ?? "auto") ?? .auto
        performOnMain { [weak self] in
            guard let self else { call.resolve(); return }
            self.engine.setSeekEpochsMode(mode)
            call.resolve()
        }
    }

    @objc func setPreloadCount(_ call: CAPPluginCall) {
        let count = call.getInt("count", 0)
        performOnMain { [weak self] in
            guard let self else { call.resolve(); return }
            self.engine.setPreloadCount(count)
            call.resolve()
        }
    }

    @objc func setSleepTimer(_ call: CAPPluginCall) {
        let active = call.getBool("active", false)
        let mode = call.getString("mode", "minutes")
        let minutes = call.getDouble("minutes", 30)
        performOnMain { [weak self] in
            guard let self else { call.resolve(); return }
            self.engine.setSleepTimer(active: active, mode: mode, minutes: minutes)
            call.resolve()
        }
    }

    /// The equalizer as impulse responses, one for each sample rate the engine
    /// may run at. None leaves the sound as it is. Answers with the rate in use.
    @objc func setEq(_ call: CAPPluginCall) {
        let responses = call.getArray("responses", []).compactMap { $0 as? JSObject }.compactMap {
            EqResponse(sampleRate: $0["sampleRate"] as? Double, paths: $0["paths"] as? Int, base64: $0["data"] as? String)
        }
        performOnMain { [weak self] in
            guard let self else { call.resolve(); return }
            call.resolve(["sampleRate": self.engine.setEq(responses)])
        }
    }

    @objc func getState(_ call: CAPPluginCall) {
        performOnMain { [weak self] in
            guard let self else { call.resolve(); return }
            let state = self.engine.state()
            call.resolve([
                "index": state.index,
                "trackId": state.trackId,
                "queueEntryId": self.engine.currentQueueEntryId ?? "",
                "position": state.position,
                "duration": state.duration,
                "playing": state.playing,
                "speed": state.speed
            ])
        }
    }

    @objc func getDebugState(_ call: CAPPluginCall) {
        performOnMain { [weak self] in
            guard let self else { call.resolve(); return }
            var state = self.engine.debugState()
            state["controlTranscript"] = self.controlTranscript
            state["controlTranscriptDropped"] = self.controlTranscriptDropped
            state["nowPlaying"] = self.nowPlaying.debugState()
            state["nowPlayingTimerActive"] = self.nowPlayingTimer != nil
            state["nativeSessionId"] = self.nativeSessionId
            state["osVersion"] = ProcessInfo.processInfo.operatingSystemVersionString
            state["nativeBuildVersion"] = Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String ?? "unknown"
            state["nativeAppVersion"] = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "unknown"
            state["clock"] = ["uptime": ProcessInfo.processInfo.systemUptime, "epochMs": Date().timeIntervalSince1970 * 1000]
            call.resolve(state)
        }
    }

    /// Structured engine events (2026-09-19): everything newer than the
    /// caller's `sinceSeq` watermark, oldest first, capped from the newest
    /// side at the ring capacity (1000). Danger + info always record;
    /// `debug`-level entries exist only for persisted domains pushed via
    /// `setDebugDomains` (manager boot push + HUD toggles). MUST be in
    /// `pluginMethods` above — Capacitor's getMethod gate silently drops
    /// unregistered names and the JS promise never resolves (§3.4 lesson).
    @objc func getDebugEvents(_ call: CAPPluginCall) {
        performOnMain { [weak self] in
            guard let self else { call.resolve(); return }
            let since = Int(call.getDouble("sinceSeq", 0))
            call.resolve(self.engine.debugEvents(sinceSeq: since))
        }
    }

    /// Start a fresh retry-branch observation window (2026-10-02h). The HUD's
    /// Clear all button calls this so a field session can measure the retry
    /// ladder from zero without relaunching the app. MUST be in
    /// `pluginMethods` above — Capacitor's getMethod gate silently drops
    /// unregistered names and the JS promise never resolves (§3.4 lesson).
    @objc func resetRetryBranch(_ call: CAPPluginCall) {
        performOnMain { [weak self] in
            guard let self else { call.resolve(); return }
            self.engine.resetRetryBranchStats()
            call.resolve()
        }
    }

    /// Explicit user-requested audio-engine restart (2026-10-04). Called from
    /// the JS banner once the recovery ladder has surfaced: clears the
    /// surfaced state and forces a full graph rebuild. MUST be in
    /// `pluginMethods` above — Capacitor's getMethod gate silently drops
    /// unregistered names and the JS promise never resolves (§3.4 lesson).
    @objc func restartAudioEngine(_ call: CAPPluginCall) {
        performOnMain { [weak self] in
            guard let self else { call.resolve(); return }
            self.engine.restartAudioEngine()
            self.refreshNowPlaying()
            call.resolve()
        }
    }

    /// Opt-in verbose domains (manager boot push + HUD toggles):
    /// `debug`-level entries in these domains start recording. Danger + info
    /// are unaffected. The persisted selection is re-pushed from the manager's
    /// init, so a fresh launch restores the user's domain selection (the
    /// repro-session contract: recording must not require an open HUD).
    @objc func setDebugDomains(_ call: CAPPluginCall) {
        performOnMain { [weak self] in
            guard let self else { call.resolve(); return }
            let list = (call.getArray("domains", []) as? [String]) ?? []
            self.engine.setDebugDomains(Set(list))
            call.resolve()
        }
    }

    /// Live spectrum for the EQ overlay: per-band 0..1 levels on the shared
    /// 20 Hz–20 kHz log ladder (SpectrumBands.bandCount bands) + the
    /// audio-active flag. Zeros while paused (the tap freezes; the JS
    /// overlay decays to silence instead of a stale picture). MUST be in
    /// `pluginMethods` above — Capacitor's getMethod gate silently drops
    /// unregistered names and the JS promise never resolves (§3.4 lesson).
    @objc func getSpectrum(_ call: CAPPluginCall) {
        performOnMain { [weak self] in
            guard let self else { call.resolve(); return }
            let spectrum = self.engine.spectrum()
            call.resolve([
                "bands": spectrum.bands,
                "playing": spectrum.playing
            ])
        }
    }

    /// Low data mode (PR-C): the current NWPathMonitor snapshot. The monitor
    /// runs on its own queue; the snapshot values are lock-guarded so a read
    /// from the bridge queue cannot race a path update.
    @objc func getNetworkState(_ call: CAPPluginCall) {
        NetworkMonitor.shared.startIfNeeded()
        call.resolve([
            "isExpensive": NetworkMonitor.shared.isExpensive,
            "isConstrained": NetworkMonitor.shared.isConstrained,
            "isOnline": NetworkMonitor.shared.isOnline
        ])
    }

    // MARK: - Offline downloads (2026-12-07)

    @objc func setPinnedTrackIds(_ call: CAPPluginCall) {
        let ids = (call.getArray("trackIds", []) as? [String]) ?? []
        performOnMain { [weak self] in
            self?.engine.setPinnedTrackIds(ids)
            call.resolve()
        }
    }

    @objc func downloadTracks(_ call: CAPPluginCall) {
        let raw = call.getArray("tracks", [])
        var items: [(trackId: String, url: URL, size: Int)] = []
        // Rows the bridge cannot turn into an HTTP(S) transfer still get a
        // verdict: JS is waiting on `offlineDownloadProgress` for every id it
        // sent, and a silent drop would hang that promise forever.
        var rejected: [(trackId: String, message: String)] = []
        for object in raw {
            guard let row = object as? JSObject,
                  let trackId = row["trackId"] as? String else { continue }
            guard let urlStr = row["url"] as? String,
                  let url = URL(string: urlStr),
                  url.scheme == "http" || url.scheme == "https" else {
                rejected.append((trackId: trackId, message: "Download needs an http(s) URL"))
                continue
            }
            items.append((trackId: trackId, url: url, size: row["size"] as? Int ?? 0))
        }
        performOnMain { [weak self] in
            for row in rejected { self?.offlineDownloads.fail(row.trackId, message: row.message) }
            self?.offlineDownloads.enqueue(items)
            call.resolve()
        }
    }

    @objc func cancelDownload(_ call: CAPPluginCall) {
        let trackId = call.getString("trackId", "") ?? ""
        performOnMain { [weak self] in
            if !trackId.isEmpty { self?.offlineDownloads.cancel(trackId) }
            call.resolve()
        }
    }

    @objc func removeDownload(_ call: CAPPluginCall) {
        let trackId = call.getString("trackId", "") ?? ""
        performOnMain { [weak self] in
            if !trackId.isEmpty { self?.offlineDownloads.remove(trackId) }
            call.resolve()
        }
    }

    @objc func getOfflineState(_ call: CAPPluginCall) {
        performOnMain { [weak self] in
            call.resolve(["tracks": self?.engine.offlineState() ?? []])
        }
    }

    /// COLD-BOOT availability probe (2026-12-12): everything the loader can
    /// serve with no network right now. Main-thread-owned loader state, so it
    /// must be read there; no network and no disk scan beyond the durable
    /// manifest's file checks.
    @objc func getCachedTrackIds(_ call: CAPPluginCall) {
        performOnMain { [weak self] in
            guard let ids = self?.engine.cachedTrackIds() else {
                // UNKNOWN (the durable index could not be read): resolve WITHOUT
                // the `trackIds` key so JS can tell "cannot tell" from "nothing
                // is cached" and leaves the restored queue alone. An empty array
                // here would make the boot trim every row.
                call.resolve([String: Any]())
                return
            }
            call.resolve(["trackIds": ids])
        }
    }

    /// REMOVED — the JS-pushed visible window raced every snapshot (the push
    /// rode BEFORE the bridge call; setQueue/setQueueAndPlay/refreshQueue
    /// reset the engine's stored set AFTER), leaving the engine permanently
    /// unsynced so the instant completion hook dropped almost every `done`
    /// (the "only one row ever shows preloaded" report). The engine now
    /// derives the window from its own live queue (AudioEngine.
    /// syncPreloadWindow; pure core: BackgroundAudioCore/PreloadWindow.swift).

    // MARK: - SecureStore (Keychain)

    /// Keychain-backed credential storage. Secrets live OUTSIDE IndexedDB so
    /// they never ride an app backup or a JS-readable store; `value` is an
    /// arbitrary JSON string written by the JS adapter.
    ///
    /// Errors resolve (NOT reject): the Capacitor 8.5.0 BINARY xcframework
    /// gates `reject` behind `$NonescapableTypes` — a feature flag newer
    /// Xcodes satisfy but CI's macos-14 compiler does not, so `reject` does
    /// not exist at this compilation site (`resolve` is ungated; a local Mac
    /// with current Xcode compiles this fine and only CI catches it). The JS
    /// adapter (secureStore.ts) treats `{ error }` results exactly like
    /// rejected promises — fallback paths stay intact.
    @objc func secureGet(_ call: CAPPluginCall) {
        let key = call.getString("key", "")
        guard !key.isEmpty else { call.resolve(["error": "key required"]); return }
        do {
            call.resolve(["value": try KeychainStore.get(key: key) ?? ""])
        } catch {
            call.resolve(["error": "keychain get failed: \(error.localizedDescription)"])
        }
    }

    @objc func secureSet(_ call: CAPPluginCall) {
        let key = call.getString("key", "")
        let value = call.getString("value", "")
        guard !key.isEmpty else { call.resolve(["error": "key required"]); return }
        do {
            try KeychainStore.set(key: key, value: value)
            call.resolve()
        } catch {
            call.resolve(["error": "keychain set failed: \(error.localizedDescription)"])
        }
    }

    @objc func secureDelete(_ call: CAPPluginCall) {
        let key = call.getString("key", "")
        guard !key.isEmpty else { call.resolve(["error": "key required"]); return }
        do {
            try KeychainStore.delete(key: key)
            call.resolve()
        } catch {
            call.resolve(["error": "keychain delete failed: \(error.localizedDescription)"])
        }
    }

    // MARK: - Now Playing

    private func notifyPlaybackState(includeIntent: Bool = true) {
        // Intent is included at semantic command/session/sleep boundaries.
        // Rendering-only transitions cannot claim an explicit user Pause.
        var data: [String: Any] = ["playing": engine.isCurrentlyPlaying, "waiting": engine.presentation == .waiting]
        if includeIntent { data["desiredPlaying"] = engine.desiredPlaying }
        notifyListeners("playbackStateChanged", data: data)
    }

    private func refreshNowPlaying(publisher: String = "state") {
        let state = engine.state()
        nowPlaying.update(
            track: engine.currentTrack(),
            queueCount: engine.queueCount,
            position: state.position,
            playing: state.playing,
            speed: state.speed,
            duration: state.duration,
            publisher: publisher
        )
    }

    private func startNowPlayingTimer() {
        stopNowPlayingTimer()
        let timer = Timer(timeInterval: 1.0, repeats: true) { [weak self] _ in
            self?.refreshNowPlaying(publisher: "timer")
        }
        nowPlayingTimer = timer
        RunLoop.main.add(timer, forMode: .common)
    }

    private func stopNowPlayingTimer() {
        nowPlayingTimer?.invalidate()
        nowPlayingTimer = nil
    }
}
