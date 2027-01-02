import { Capacitor, registerPlugin, type PluginListenerHandle } from '@capacitor/core'
import { epochTrailLine, trailBridge, type StreamEpochTrailEvent } from './playbackCore/nativeBridgeTrail'
import type { SeekCapability } from './playbackCore/seekCapability'

// MARK: - Types shared with the native engine

export interface NativeTrackSnapshot {
  index: number
  trackId: string
  /** Stable section/song occurrence identity; never a snapshot index. */
  queueEntryId?: string
  title: string
  artist: string
  album: string
  duration: number
  url: string
  /** Original file size in bytes (Subsonic song.size; absent = unknown).
   *  The native loader's truncation gate compares the completed download
   *  against it (raw streams only): a truncated body still opens as a
   *  "full-length" file because the container header keeps the original
   *  duration — the announced byte count is the only honest evidence
   *  (2026-09-18 LDM multi-skip). */
  size?: number
  coverUrl?: string
  replayGain?: number
  albumReplayGain?: number
  /** This row's audio is stored on the device (offline download, 2026-12-07).
   *  The engine can consult it when it advances with no network. */
  offlineAvailable?: boolean
  /** Phase 0 (2026-10-07): the seek-capability declaration for this row,
   *  derived from the SAME transcode decision that built `url`. JS declares,
   *  native executes; absent = the engine takes the Phase-1 path. */
  seekCapability?: SeekCapability
}

/** The equalizer compiled for one sample rate. */
export interface NativeEqResponse {
  sampleRate: number
  /** How many channels its `EqImpulse` has: 1, 2 or 4. */
  paths: number
  /** The channels one after another: 32-bit floats as base64. */
  data: string
}

export interface NativeEngineState {
  index: number
  trackId: string
  queueEntryId?: string
  position: number
  duration: number
  playing: boolean
  speed: number
}

export type NativeLoopMode = 'none' | 'one' | 'all'
export type NativeCrossfadeCurve = 'linear' | 'exponential' | 'sigmoid'

interface BackgroundAudioPlugin {
  initialize(): Promise<void>
  /** The OS major version from the native side (HUD dump diagnostic). */
  getOsVersion(): Promise<{ major: number }>
  /** Evidence-based codec probe: the native loader downloads a tiny sample
   *  of `url` (low-bitrate server-side transcode) and feeds the REAL bytes
   *  to AVAudioFile — the exact decoder the playback graph uses. Verdicts:
   *  'ok' | 'unsupported' (evidence-backed) | 'network' (transport failure,
   *  never persisted). Registered in pluginMethods (the §3.4 gate). */
  probeFormat(options: { url: string }): Promise<{ verdict: string; detail: string }>
  setQueue(options: { tracks: NativeTrackSnapshot[]; activeIndex: number; loopMode: NativeLoopMode }): Promise<void>
  setQueueAndPlay(options: {
    tracks: NativeTrackSnapshot[]
    activeIndex: number
    loopMode: NativeLoopMode
    autoPlay?: boolean
  }): Promise<void>
  refreshQueue(options: { tracks: NativeTrackSnapshot[]; activeIndex: number }): Promise<void>
  setLoopMode(options: { loopMode: NativeLoopMode }): Promise<void>
  playTrackAt(options: { index: number; autoPlay: boolean }): Promise<void>
  play(): Promise<void>
  pause(): Promise<void>
  toggle(): Promise<void>
  seek(options: { position: number }): Promise<void>
  next(): Promise<void>
  previous(): Promise<void>
  setSpeed(options: { speed: number }): Promise<void>
  setPitchOctaves(options: { octaves: number }): Promise<void>
  setTapeMode(options: { enabled: boolean }): Promise<void>
  setSnapTolerance(options: { semitones: number }): Promise<void>
  setReplayGainMode(options: { mode: 'off' | 'track' | 'album' }): Promise<void>
  setMasterVolume(options: { volume: number }): Promise<void>
  setCrossfade(options: {
    duration: number
    curve: NativeCrossfadeCurve
    sigmoidSteepness: number
  }): Promise<void>
  setAudioMixing(options: { mode: string }): Promise<void>
  /** Phase 2 kill switch (2026-10-07): `off` reproduces Phase-1 behavior
   *  exactly (position-preserving wait, no epochs, no extra requests) so the
   *  epoch machinery can be disabled in the field without a release.
   *  Registered in pluginMethods (the §3.4 gate). */
  setSeekEpochs(options: { mode: 'auto' | 'off' }): Promise<void>
  setPreloadCount(options: { count: number }): Promise<void>
  setSleepTimer(options: { active: boolean; mode: 'minutes' | 'endOfTrack'; minutes: number }): Promise<void>
  /** What the equalizer does from now on, for each sample rate the engine may
   *  run at; none = the sound is not changed. Answers with the rate in use.
   *  Only `nativeEqSender` calls this. */
  setEq(options: { responses: NativeEqResponse[] }): Promise<{ sampleRate: number }>
  getState(): Promise<NativeEngineState>
  getDebugState(): Promise<Record<string, unknown>>
  /** Structured engine events newer than `sinceSeq` (the caller's
   *  watermark), oldest first, capped at 400 from the newest side. Danger +
   *  info always record; `debug`-level entries only for domains enabled via
   *  setDebugDomains. */
  getDebugEvents(options: { sinceSeq: number }): Promise<NativeEventsPage>
  /** Opt-in verbose domains (HUD toggles → native write-time gate). */
  setDebugDomains(options: { domains: string[] }): Promise<void>
  /** Restart the retry-branch observation window (native only) — the HUD's
   *  Clear all button calls this so a field session can count from zero
   *  without a relaunch. Registered in pluginMethods (the §3.4 gate). */
  resetRetryBranch(): Promise<void>
  /** Explicit audio-engine restart (native only): clears the surfaced
   *  "engine unavailable" state and forces a full AVAudioEngine graph
   *  rebuild. Registered in pluginMethods (the §3.4 gate). */
  restartAudioEngine(): Promise<void>
  /** Live spectrum bands for the EQ overlay: `bands` holds SPECTRUM_BAND_COUNT
   *  normalized 0..1 levels on the shared 20 Hz–20 kHz log ladder (zeros when
   *  paused — the native tap freezes its snapshot at pause); `playing`
   *  mirrors the engine's audio-active flag so the JS sampler can decay the
   *  overlay instead of showing a frozen picture. */
  getSpectrum(): Promise<{ bands: number[]; playing: boolean }>
  getNetworkState(): Promise<{ isExpensive: boolean; isConstrained: boolean; isOnline?: boolean }>
  /** Offline downloads (2026-12-07): the JS-owned pin set mirrors into the
   *  native loader so its queue cleanup can never evict a user download.
   *  Registered in pluginMethods (the §3.4 gate). */
  setPinnedTrackIds(options: { trackIds: string[] }): Promise<void>
  /** Download one or more RAW tracks into the durable offline directory. The
   *  verdict arrives on `offlineDownloadProgress`; the call itself resolves
   *  when the batch is accepted. Registered in pluginMethods. */
  downloadTracks(options: { tracks: Array<{ trackId: string; url: string; size?: number }> }): Promise<void>
  cancelDownload(options: { trackId: string }): Promise<void>
  removeDownload(options: { trackId: string }): Promise<void>
  getOfflineState(): Promise<{ tracks: Array<{ trackId: string; bytes?: number }> }>
  /** COLD-BOOT availability probe (2026-12-12): every track id the loader can
   *  serve with no network right now — its in-memory cache entries plus the
   *  durable offline files. The JS preload store is fed by live engine events
   *  and is EMPTY after a cold start (or a webview reload onto the running
   *  engine), so this is the only honest answer a press can consult. An older
   *  build rejects the unknown method; the caller treats that as UNKNOWN and
   *  never trims the queue on it. Registered in pluginMethods (the §3.4 gate
   *  silently drops an unlisted name). */
  /** `trackIds` is ABSENT when the native loader cannot read its durable
   *  preload index: that is UNKNOWN, not "nothing is cached". */
  getCachedTrackIds(): Promise<{ trackIds?: string[] }>
  /** Keychain-backed credential storage (native only). `value` is a
   *  JSON-encoded string; secureGet resolves `''` when the key is absent. */
  secureGet(options: { key: string }): Promise<{ value: string }>
  secureSet(options: { key: string; value: string }): Promise<void>
  secureDelete(options: { key: string }): Promise<void>
  addListener(
    eventName: 'trackChanged',
    listenerFunc: (data: { trackId: string; queueEntryId?: string }) => void
  ): Promise<PluginListenerHandle>
  addListener(
    eventName: 'playbackStateChanged',
    listenerFunc: (data: { playing: boolean; desiredPlaying?: boolean; waiting?: boolean }) => void
  ): Promise<PluginListenerHandle>
  addListener(
    eventName: 'offlineDownloadProgress',
    listenerFunc: (data: { trackId: string; state: 'progress' | 'done' | 'failed' | 'gone'; bytes?: number; total?: number; error?: string }) => void
  ): Promise<PluginListenerHandle>
  addListener(eventName: 'ended', listenerFunc: () => void): Promise<PluginListenerHandle>
  addListener(eventName: 'error', listenerFunc: (data: { message: string; recovery?: 'stop' }) => void): Promise<PluginListenerHandle>
  addListener(eventName: 'sleepTimerFired', listenerFunc: () => void): Promise<PluginListenerHandle>
  /** The engine was rebuilt and now runs the equalizer at another rate. */
  addListener(eventName: 'eqSampleRate', listenerFunc: (data: { sampleRate: number }) => void): Promise<PluginListenerHandle>
  addListener(
    eventName: 'networkStateChanged',
    listenerFunc: (data: { isExpensive: boolean; isConstrained: boolean; isOnline?: boolean }) => void
  ): Promise<PluginListenerHandle>
  addListener(
    eventName: 'preloadProgress',
    listenerFunc: (data: { trackId: string; state: 'progress' | 'done' | 'gone'; progress?: number }) => void
  ): Promise<PluginListenerHandle>
  /** The recovery ladder gave up (engine unavailable) or the engine became
   *  healthy again. Separate from the per-track `error` event so the manager
   *  can stop advancing the queue in the former case (2026-10-04). */
  addListener(
    eventName: 'engineUnavailable',
    listenerFunc: (data: { unavailable: boolean }) => void
  ): Promise<PluginListenerHandle>
  addListener(
    eventName: 'engineRecovered',
    listenerFunc: (data: { unavailable: boolean }) => void
  ): Promise<PluginListenerHandle>
  addListener(
    eventName: 'streamEpoch',
    listenerFunc: (data: StreamEpochTrailEvent) => void
  ): Promise<PluginListenerHandle>
  addListener(eventName: string, listenerFunc: (data: unknown) => void): Promise<PluginListenerHandle>
}

export interface NativeEventEntry {
  seq: number
  t: number
  domain: string
  level: 'danger' | 'info' | 'debug'
  msg: string
}

export interface NativeEventsPage {
  events: NativeEventEntry[]
  nextSeq: number
  dropped: number
  /** D-03 ring hygiene: consecutive duplicate debug entries coalesced into one
   *  row with a repeat count. Optional — older native builds omit it. */
  coalescedDebug?: number
  /** D-03 ring hygiene: debug entries evicted to preserve danger/info
   *  postmortem evidence at capacity. Optional — older native builds omit it. */
  debugEvictedForHeadroom?: number
  /** The engine's monotonic clock (SECONDS since process start) at read time
   *  — the SAME base as each event's `t`. A caller that wants to window the
   *  ring must compare against this, never `Date.now()` (the 1.2.48 bug). */
  now: number
}

export interface NativeEngineCallbacks {
  onTrackChanged: (trackId: string, queueEntryId?: string) => void
  /** `waiting`: silent, but sound follows without another press (E15). */
  onPlaybackStateChanged: (playing: boolean, desiredPlaying?: boolean, waiting?: boolean) => void
  onQueueEnded: () => void
  onError: (message: string, recovery?: 'stop') => void
  /** The native audio engine surfaced as UNAVAILABLE — the recovery ladder
   *  ran out of retries/rebuilds. The manager shows a restart affordance and
   *  stops advancing the queue (2026-10-04). */
  onEngineUnavailable?: () => void
  /** The engine became healthy again; the manager clears the banner. */
  onEngineRecovered?: () => void
  /** Native preload download progress (queue-row tint parity with web). */
  onPreloadProgress?: (event: { trackId: string; state: 'progress' | 'done' | 'gone'; progress?: number }) => void
  /** Seek-epoch lifecycle (Phase 2, 2026-10-07): an epoch is a POSITIONING
   *  actor, so it is recorded in the bridge trail and read by the self-test's
   *  verdict check. Pure telemetry — nothing here drives playback. */
  onStreamEpoch?: (event: StreamEpochTrailEvent) => void
}

export const BackgroundAudio = registerPlugin<BackgroundAudioPlugin>('BackgroundAudio')

/**
 * Thin client wrapper around the native BackgroundAudio plugin. The Svelte app
 * sends queue snapshots and commands; the native engine owns the playback clock
 * and emits track/state events which are forwarded to the callbacks.
 */
export class NativeAudioEngineApp {
  private callbacks: NativeEngineCallbacks | null = null
  private listeners: PluginListenerHandle[] = []
  private positionPoll: ReturnType<typeof setInterval> | null = null
  private positionHandler: ((state: NativeEngineState) => void) | null = null
  private preloadForward: ((event: { trackId: string; state: 'progress' | 'done' | 'gone'; progress?: number }) => void) | null = null

  isNative(): boolean {
    return Capacitor.isNativePlatform()
  }

  /** Pulls the engine's structured event log since the given watermark.
   *  Used by the Debug HUD (incremental poll while open; full pull at Copy
   *  time). No-ops to an empty page off-native or on failure. */
  async getDebugEvents(sinceSeq: number): Promise<NativeEventsPage> {
    if (!this.isNative()) return { events: [], nextSeq: sinceSeq, dropped: 0, coalescedDebug: 0, debugEvictedForHeadroom: 0, now: 0 }
    try {
      return await BackgroundAudio.getDebugEvents({ sinceSeq })
    } catch {
      return { events: [], nextSeq: sinceSeq, dropped: 0, coalescedDebug: 0, debugEvictedForHeadroom: 0, now: 0 }
    }
  }

  /** Pushes the HUD's opt-in verbose domains to the native engine. */
  async setDebugDomains(domains: string[]): Promise<void> {
    if (!this.isNative()) return
    await BackgroundAudio.setDebugDomains({ domains }).catch(() => {})
  }

  /** Restart the native retry-branch observation window (2026-10-02h).
   *  No-op off-native — the branch is a native-ladder construct with no web
   *  counterpart, so the HUD's Clear all stays a single-path call. */
  async resetRetryBranch(): Promise<void> {
    if (!this.isNative()) return
    await BackgroundAudio.resetRetryBranch().catch(() => {})
  }

  /** Explicit audio-engine restart (2026-10-04). No-op off-native: the web
   *  engine has no session/graph that can be invalidated this way. The native
   *  call clears the surfaced state and rebuilds the AVAudioEngine. */
  async restartAudioEngine(): Promise<void> {
    if (!this.isNative()) return
    await BackgroundAudio.restartAudioEngine().catch(() => {})
  }

  /** The OS major version (HUD dump context — the false-opus saga proved
   *  verdict context matters). Null off-native or on failure. */
  async getOsVersion(): Promise<{ major: number } | null> {
    if (!this.isNative()) return null
    try {
      return await BackgroundAudio.getOsVersion()
    } catch {
      return null
    }
  }

  /** Evidence-based codec probe (see formatProbe.ts): the native loader
   *  downloads a tiny sample of `url` and feeds the REAL bytes to
   *  AVAudioFile. Null off-native; errors degrade to 'unknown'. */
  async probeFormat(options: { url: string }): Promise<{ verdict: string; detail: string } | null> {
    if (!this.isNative()) return null
    try {
      return await BackgroundAudio.probeFormat(options)
    } catch {
      return null
    }
  }

  plugin(): BackgroundAudioPlugin {
    return BackgroundAudio
  }

  async init(callbacks: NativeEngineCallbacks): Promise<void> {
    this.callbacks = callbacks
    if (!this.isNative()) return
    const plugin = BackgroundAudio

    // Every engine event lands on the bridge trail (2026-09-16 advance-bug
    // diagnosis): paired with the cmd entries, the HUD dump discriminates an
    // engine-side double-advance from a JS-positioned skip.
    this.listeners.push(
      await plugin.addListener('trackChanged', (data) => {
        trailBridge('event', `trackChanged ${data.trackId}${data.queueEntryId ? ` entry=${data.queueEntryId}` : ''}`)
        this.callbacks?.onTrackChanged(data.trackId, data.queueEntryId)
      }),
    )
    this.listeners.push(
      await plugin.addListener('playbackStateChanged', (data) => {
        trailBridge('event', `playbackState ${data.playing ? 'playing' : data.waiting ? 'waiting' : 'paused'}`)
        this.callbacks?.onPlaybackStateChanged(data.playing, data.desiredPlaying, data.waiting)
      }),
    )
    this.listeners.push(
      await plugin.addListener('ended', () => {
        trailBridge('event', 'ended')
        this.callbacks?.onQueueEnded()
      }),
    )
    this.listeners.push(
      await plugin.addListener('error', (data) => {
        trailBridge('event', `error ${data.message}`)
        this.callbacks?.onError(data.message, data.recovery)
      }),
    )
    this.listeners.push(
      await plugin.addListener('preloadProgress', (data) => {
        this.preloadForward?.(data)
        this.callbacks?.onPreloadProgress?.(data)
      }),
    )
    this.listeners.push(
      await plugin.addListener('engineUnavailable', () => {
        trailBridge('event', 'engineUnavailable')
        this.callbacks?.onEngineUnavailable?.()
      }),
    )
    this.listeners.push(
      await plugin.addListener('engineRecovered', () => {
        trailBridge('event', 'engineRecovered')
        this.callbacks?.onEngineRecovered?.()
      }),
    )
    this.listeners.push(
      await plugin.addListener('streamEpoch', (event) => {
        // The epoch is a third POSITIONING actor beside engage/refreshQueue
        // (2026-10-07, Phase 2) — name it in the same timeline, or a future
        // multi-skip dump blames the wrong side.
        trailBridge('event', epochTrailLine(event))
        this.callbacks?.onStreamEpoch?.(event)
      }),
    )

    await plugin.initialize()
  }

  /**
   * Registers the handler that forwards native preload-download progress to
   * the manager (which maps it onto the shared `preloadEntries` store). The
   * plugin listener itself is registered in `init` (it needs the bridge);
   * this only arms the forwarding so the manager can wire it before or
   * after init without ordering constraints.
   */
  initPreloadForwarding(handler: (event: { trackId: string; state: 'progress' | 'done' | 'gone'; progress?: number }) => void): void {
    this.preloadForward = handler
  }

  /**
   * Starts (or stops) the 250ms position poll used to refresh the UI clock.
   * The native engine's clock is polled rather than evented to avoid bridge chatter.
   */
  setPositionPolling(enabled: boolean, handler: (state: NativeEngineState) => void): void {
    this.positionHandler = handler
    if (enabled) {
      if (this.positionPoll) return
      this.positionPoll = setInterval(() => {
        BackgroundAudio.getState()
          .then((state) => this.positionHandler?.(state))
          .catch(() => {})
      }, 250)
    } else {
      if (this.positionPoll) {
        clearInterval(this.positionPoll)
        this.positionPoll = null
      }
    }
  }

  async destroy(): Promise<void> {
    this.setPositionPolling(false, () => {})
    this.preloadForward = null
    await Promise.all(this.listeners.map((h) => h.remove()))
    this.listeners = []
    this.callbacks = null
  }
}

export const nativeEngine = new NativeAudioEngineApp()