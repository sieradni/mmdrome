import { SoundTouchNode } from '@soundtouchjs/audio-worklet'
import type { EqImpulse } from './eq/eqCompile'
import { describeImpulse } from './eq/eqSound'
import { WebEqNode } from './eq/webEqNode'
import { get } from 'svelte/store'
import { currentTrack } from '../stores/appState'
import { dbg, dbgAlways, dbgDanger } from './debugLog'
import { snapPitchToSemitone } from './playbackCore/pitchSnap'
import {
  evaluateCrossfadeGate,
  isSeekInCrossfadeWindow,
  shouldPauseOldElement,
} from './playbackCore/crossfadePolicy'

const WORKLET_CACHE_BUST = '1' // increment when public/*-processor.js files change

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max)
}

class AudioManager {
  private _elA: HTMLAudioElement | null = null
  private _elB: HTMLAudioElement | null = null
  private _ctx: AudioContext | null = null
  private _sourceA: MediaElementAudioSourceNode | null = null
  private _sourceB: MediaElementAudioSourceNode | null = null
  private _gainA: GainNode | null = null
  private _gainB: GainNode | null = null
  private _rgGainA: GainNode | null = null
  private _rgGainB: GainNode | null = null
  private _soundTouch: AudioNode | null = null
  private _initialized = false
  private _webAudioReady = false
  private _speed = 1
  private _pitchOctaves = 0
  private _tapeMode = false
  /** SoundTouch param writes on a LIVE node are never written directly (A3-web,
   *  _markStDirty) — dirty + debounced rebuild instead. */
  private _stParamsDirty = false
  private _stRebuildTimer: ReturnType<typeof setTimeout> | null = null
  /** True once the SoundTouch node is connected into a running graph (pullable). */
  private _stNodeLive = false
  private _snapTolerance = 0.15
  /** The equalizer: a setting asked for before the graph exists is kept here
   *  and heard from the first sample. */
  private _eqMake: ((sampleRate: number) => EqImpulse | null) | null = null
  private _eq: WebEqNode | null = null
  /** The master volume. */
  private _preamp: GainNode | null = null
  /** Spectrum tap: a parallel branch behind the master volume. */
  private _spectrumAnalyser: AnalyserNode | null = null
  private _spectrumBuffer: Float32Array<ArrayBuffer> | null = null
  private _activeElement: 'a' | 'b' = 'a'
  private _crossfadeDuration = 0
  private _crossfadeCurve: 'exponential' | 'linear' | 'sigmoid' = 'sigmoid'
  private _sigmoidSteepness = 6
  private _nextTrackUrl: string | null = null
  private _nextTrackReplayGainLinear: number | null = null
  /** Metadata duration of the armed target — the `nextTooShort` gate input
   *  (null = unknown, which the gate treats as too short: never fade blind). */
  private _nextTrackDuration: number | null = null
  private _transitionArmed = false
  /** The switch is already committed. Only the outgoing element's overlap
   *  remains, and its retirement must be cancelled before either side is reused. */
  private _fade: { outgoing: HTMLAudioElement; timer: ReturnType<typeof setTimeout> } | null = null
  /** A user seek landed inside this track's crossfade window — automation is
   *  suppressed for the remainder of the track instance (cleared when a new
   *  target is armed, i.e. on the next track load). */
  private _seekSuppressed = false
  private _crossfadeInterval: ReturnType<typeof setInterval> | null = null
  private _replayGainMode: 'off' | 'track' | 'album' = 'off'
  private _currentTrackGainDb: number | null = null
  private _currentAlbumGainDb: number | null = null
  onTrackEnd: (() => void) | null = null
  onSpeedChange: ((speed: number) => void) | null = null
  onPitchChange: ((pitch: number) => void) | null = null
  onTapeModeChange: ((enabled: boolean) => void) | null = null
  onSnapToleranceChange: ((tolerance: number) => void) | null = null
  private _isIOS: boolean
  private _webAudioFailed = false
  /** Estimated latency of the WebAudio processing pipeline (SoundTouch + output buffer).
   *  Used to compensate when transitioning between WebAudio and raw element playback
   *  on iOS to prevent audible sync jumps. Populated in ensureWebAudioReady(). */
  private _pipelineLatency = 0

  constructor() {
    // The elements are created lazily (getters below) so the constructor is
    // Node-safe — tests import the manager graph without a DOM.
    this._isIOS =
      typeof navigator !== 'undefined' &&
      (/iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1))
  }

  /** Primary foreground element (lazy — never constructed in Node). */
  get a(): HTMLAudioElement {
    if (!this._elA) {
      const el = new Audio()
      el.crossOrigin = 'anonymous'
      el.preservesPitch = false
      this._elA = el
    }
    return this._elA
  }

  /** Secondary foreground element (lazy — never constructed in Node). */
  get b(): HTMLAudioElement {
    if (!this._elB) {
      const el = new Audio()
      el.crossOrigin = 'anonymous'
      el.preservesPitch = false
      this._elB = el
    }
    return this._elB
  }

  /** Creates the iOS background element (volume stays 0 forever — setting it is
   *  a no-op; the element routes through the hardware output at rocker volume).
   *  The WebBgTransport adapter takes ownership of the returned element. */
  createBgElement(): HTMLAudioElement {
    const el = new Audio()
    el.crossOrigin = 'anonymous'
    el.preservesPitch = false
    el.preload = 'metadata' // avoid loading full track data until actually needed
    el.volume = 0 // silent until swapped in
    return el
  }

  get ctx(): AudioContext | null { return this._ctx }

  /** Whether either element is actively producing audio (not paused, not
   *  ended) — the cheap "is there signal" truth the spectrum overlay and
   *  other visualizers gate on. No AudioContext work. */
  get isPlaying(): boolean {
    const a = this.a
    const b = this.b
    return (!a.paused && !a.ended) || (!b.paused && !b.ended)
  }
  get webAudioReady(): boolean { return this._webAudioReady }
  get gainA(): GainNode | null { return this._gainA }
  get gainB(): GainNode | null { return this._gainB }
  get soundTouch(): AudioNode | null { return this._soundTouch }
  get initialized(): boolean { return this._initialized }
  get speed(): number { return this._speed }
  get pitchOctaves(): number { return this._pitchOctaves }
  get tapeMode(): boolean { return this._tapeMode }
  get snapTolerance(): number { return this._snapTolerance }
  get preamp(): GainNode | null { return this._preamp }

  /**
   * Read one spectrum frame: per-bin dBm magnitudes into `out` (a
   * Float32Array of at least frequencyBinCount) plus the bin width in Hz.
   * Returns null when there is no engine/analyser yet — the caller shows a
   * flat overlay. Synchronous and cheap (~1 float read); the EQ view's
   * sampler drives the cadence.
   */
  readSpectrum(out: Float32Array<ArrayBuffer>): { binHz: number } | null {
    const an = this._spectrumAnalyser
    const buf = this._spectrumBuffer
    const ctx = this._ctx
    if (!an || !buf || !ctx || ctx.state !== 'running') return null
    an.getFloatFrequencyData(buf)
    const n = Math.min(out.length, buf.length)
    out.set(buf.subarray(0, n))
    return { binHz: ctx.sampleRate / an.fftSize }
  }

  setSnapTolerance(value: number): void {
    const clamped = Math.min(0.5, Math.max(0, value))
    if (this._snapTolerance === clamped) return
    this._snapTolerance = clamped
    this.onSnapToleranceChange?.(clamped)
    // A tolerance change can only PULL an off-grid pitch onto the semitone grid
    // (a snapped value stays snapped for any tolerance), so re-snap the current
    // pitch so widening the tolerance takes effect immediately.
    const snapped = this._snapPitch(this._pitchOctaves)
    if (snapped !== this._pitchOctaves) {
      this._pitchOctaves = snapped
      this._applyPitch(snapped)
      this.onPitchChange?.(snapped)
    }
  }

  get isIOS(): boolean { return this._isIOS }

  get activeElement(): HTMLAudioElement {
    return this._activeElement === 'a' ? this.a : this.b
  }

  get standbyElement(): HTMLAudioElement {
    return this._activeElement === 'a' ? this.b : this.a
  }

  /** The element currently driving audible foreground playback. */
  get playbackElement(): HTMLAudioElement {
    return this.activeElement
  }

  pause(): void {
    this.activeElement.pause()
    this.finishCrossfade()
  }

  get crossfadeDuration(): number {
    return this._crossfadeDuration
  }

  set crossfadeDuration(seconds: number) {
    this._crossfadeDuration = Math.max(0, Math.min(15, seconds))
  }

  get crossfadeCurve(): 'exponential' | 'linear' | 'sigmoid' {
    return this._crossfadeCurve
  }

  set crossfadeCurve(curve: 'exponential' | 'linear' | 'sigmoid') {
    this._crossfadeCurve = curve
  }

  get sigmoidSteepness(): number {
    return this._sigmoidSteepness
  }

  set sigmoidSteepness(value: number) {
    this._sigmoidSteepness = Math.max(1, Math.min(16, value))
  }

  async init(): Promise<void> {
    if (this._initialized) return
    this._initialized = true
  }

  /** Suspends/resumes a suspended AudioContext (irrecoverable contexts fall back
   *  to plain element audio) and re-applies the effects graph. Called when
   *  exiting background mode — iOS suspends the context while backgrounded. */
  async reviveContext(): Promise<void> {
    if (!this._ctx) return
    if (this._ctx.state !== 'running') {
      dbgAlways('engine', `bg-exit ctx revive (state=${this._ctx.state})`)
      try {
        await this._ctx.suspend()
        await this._ctx.resume()
        dbgAlways('engine', `bg-exit ctx revived → ${this._ctx.state}`)
      } catch {
        /* Context irrecoverable — play() on element will use system audio */
        dbgDanger('engine', `bg-exit ctx revive FAILED (state=${this._ctx.state}) — plain element audio`)
      }
    }
    this.reapplyEffects()
  }

  /** Re-arms the crossfade monitor after an exit from background mode. The
   *  enter-bg swap tore the monitor down; `_setupNextTrack` may have re-armed it
   *  already (idempotent — it tears down first), and the resumed element may be
   *  sitting inside the crossfade window (fires immediately — through the same
   *  gate as the monitor, so seek suppression and duration readiness hold). */
  resumeCrossfadeAfterBgExit(): void {
    if (this._nextTrackUrl && this._crossfadeDuration > 0 && this._webAudioReady) {
      this._setupCrossfadeMonitor()
      const el = this.activeElement
      const metaDur = get(currentTrack)?.duration ?? 0
      if (metaDur && !el.paused && el.currentTime >= metaDur - this._crossfadeDuration) {
        if (this._gate().allowed) {
          this._executeCrossfade()
        }
      }
    }
  }

  /** The shared execution gate: the exact decision set the monitor tick and
   *  the bg-exit resume consult before executing a fade (crossfadePolicy). */
  private _gate() {
    return evaluateCrossfadeGate({
      fadeDuration: this._crossfadeDuration,
      currentDuration: get(currentTrack)?.duration ?? 0,
      hasTarget: Boolean(this._nextTrackUrl),
      nextDuration: this._nextTrackDuration,
      seekSuppressed: this._seekSuppressed,
    })
  }

  /** Web getDebugState (2026-09-20 parity with the native bridge method):
   *  every decision input the web engine's crossfade/EQ/degrade paths key
   *  on, as a plain object for the HUD dump. No file I/O, no allocation —
   *  read-only field snapshot, safe at poll cadence. */
  getEngineDebugState(): Record<string, unknown> {
    const el = this._activeElement === 'a' ? this._elA : this._elB
    const standby = this._activeElement === 'a' ? this._elB : this._elA
    return {
      webAudioReady: this._webAudioReady,
      webAudioFailed: this._webAudioFailed,
      ctxState: this._ctx?.state ?? null,
      sampleRate: this._ctx?.sampleRate ?? null,
      pipelineLatency: Number(this._pipelineLatency.toFixed(4)),
      activeElement: this._activeElement,
      activeSrc: Boolean(el?.src),
      activePaused: el?.paused ?? null,
      activeEnded: el?.ended ?? null,
      activeTime: Number((el?.currentTime ?? 0).toFixed(3)),
      activeDuration: Number((el?.duration ?? 0).toFixed(3)),
      activeReadyState: el?.readyState ?? null,
      // The MediaError dict — null when healthy. The web element error's
      // one diagnosis, surfaced without waiting for the transport's danger log.
      mediaError: el?.error ? `${el.error.code}: ${el.error.message}` : null,
      standbySrc: Boolean(standby?.src),
      crossfadeDuration: this._crossfadeDuration,
      crossfadeCurve: this._crossfadeCurve,
      transitionArmed: this._transitionArmed,
      fadeInFlight: this._fade !== null,
      nextTrackArmed: Boolean(this._nextTrackUrl),
      nextTrackDuration: this._nextTrackDuration,
      seekSuppressed: this._seekSuppressed,
      // The response the engine holds, measured at the ten band frequencies: an
      // "EQ sounds wrong" report can be read against what is really played.
      eq: this._eq ? describeImpulse(this._eq.impulse) : null,
      soundTouchLive: this._stNodeLive,
      soundTouchFallback: this._soundTouch !== null && !(this._soundTouch instanceof SoundTouchNode),
      speed: this._speed,
      pitchOctaves: this._pitchOctaves,
      tapeMode: this._tapeMode,
      replayGainMode: this._replayGainMode,
    }
  }

  async ensureWebAudioReady(): Promise<boolean> {
    if (this._webAudioFailed) return false
    if (this._webAudioReady) {
      if (this._ctx && this._ctx.state !== 'running') {
        // Safari fires 'interrupted' and iOS suspends the ctx in background —
        // a stuck suspended ctx is THE "audio died after lock screen" class.
        dbgAlways('engine', `ctx revive attempt (state=${this._ctx.state})`)
        try {
          /* Work around iOS zombie AudioContext: suspend then resume resets state */
          await this._ctx.suspend()
          await this._ctx.resume()
          dbgAlways('engine', `ctx revived → ${this._ctx.state}`)
        } catch {
          /* Context irrecoverable — new context can't reuse these audio elements */
          dbgDanger('engine', `ctx revive FAILED (state=${this._ctx.state})`)
        }
      }
      return true
    }
    if (this._ctx) return true

    try {
      this._ctx = new AudioContext()
      if (this._ctx.state === 'suspended') {
        await this._ctx.resume()
      }

      try {
        await SoundTouchNode.register(this._ctx, `soundtouch-processor.js?v=${WORKLET_CACHE_BUST}`)
        const stNode = new SoundTouchNode({ context: this._ctx })
        this._soundTouch = stNode
      } catch {
        // Silent degrade — pitch/tempo are dead but playback works. Previously
        // invisible; a "speed/pitch stopped working" report needs this line.
        dbgDanger('engine', 'SoundTouch worklet unavailable — pitch/tempo disabled (gain fallback)')
        this._soundTouch = this._ctx.createGain()
      }

      this._sourceA = this._ctx.createMediaElementSource(this.a)
      this._sourceB = this._ctx.createMediaElementSource(this.b)
      this._gainA = this._ctx.createGain()
      this._gainB = this._ctx.createGain()
      this._rgGainA = this._ctx.createGain()
      this._rgGainB = this._ctx.createGain()
      this._rgGainA.gain.value = 1
      this._rgGainB.gain.value = 1

      this._sourceA.connect(this._gainA)
      this._gainA.connect(this._rgGainA)
      this._rgGainA.connect(this._soundTouch)

      this._sourceB.connect(this._gainB)
      this._gainB.connect(this._rgGainB)
      this._rgGainB.connect(this._soundTouch)

      this._preamp = this._ctx.createGain()
      this._preamp.gain.value = 1
      this._eq = new WebEqNode(this._ctx, this._makeEqImpulse())
      this._soundTouch.connect(this._eq.input)
      this._eq.output.connect(this._preamp)
      this._preamp.connect(this._ctx.destination)

      // Spectrum tap: a PARALLEL branch off the preamp into an AnalyserNode
      // (the only Web Audio node that reads without consuming). The main
      // chain (preamp → destination) is untouched — the overlay can never
      // affect the audio path. Recreated only with the graph (ctx loss).
      try {
        this._spectrumAnalyser = this._ctx.createAnalyser()
        this._spectrumAnalyser.fftSize = 2048
        this._spectrumAnalyser.smoothingTimeConstant = 0
        this._spectrumAnalyser.minDecibels = -100
        this._spectrumAnalyser.maxDecibels = -10
        this._spectrumBuffer = new Float32Array(this._spectrumAnalyser.frequencyBinCount)
        this._preamp.connect(this._spectrumAnalyser)
      } catch {
        this._spectrumAnalyser = null
      }

      this._stNodeLive = true
      this._applyTempo()
      this._applyPitch(this._pitchOctaves)

      this._webAudioReady = true
      this._measurePipelineLatency()
      dbgAlways('engine', `web audio ready (ctx=${this._ctx.state} sr=${this._ctx.sampleRate} latency=${this._pipelineLatency.toFixed(3)}s eq=${this._eq.impulse ? 'on' : 'off'})`)
    } catch (err) {
      // The whole-graph fallback: playback continues via raw element audio
      // (no EQ/pitch/crossfade gains). This is the degrade the dump must show
      // when "EQ stopped doing anything" is reported.
      dbgDanger('engine', `WebAudio init FAILED — raw element playback fallback: ${err instanceof Error ? err.message : String(err)}`)
      this._cleanupWebAudio()
    }

    return this._webAudioReady
  }

  private _cleanupWebAudio(): void {
    this.finishCrossfade()
    if (this._stRebuildTimer !== null) {
      clearTimeout(this._stRebuildTimer)
      this._stRebuildTimer = null
    }
    this._stParamsDirty = false
    this._stNodeLive = false
    this._seekSuppressed = false
    if (this._sourceA) { try { this._sourceA.disconnect() } catch {} }
    if (this._sourceB) { try { this._sourceB.disconnect() } catch {} }
    if (this._gainA) { try { this._gainA.disconnect() } catch {} }
    if (this._gainB) { try { this._gainB.disconnect() } catch {} }
    if (this._rgGainA) { try { this._rgGainA.disconnect() } catch {} }
    if (this._rgGainB) { try { this._rgGainB.disconnect() } catch {} }
    if (this._soundTouch) { try { this._soundTouch.disconnect() } catch {} }
    if (this._preamp) { try { this._preamp.disconnect() } catch {} }
    if (this._eq) { try { this._eq.dispose() } catch {} }
    if (this._ctx) { try { this._ctx.close() } catch {} }
    this._ctx = null
    this._sourceA = null
    this._sourceB = null
    this._gainA = null
    this._gainB = null
    this._rgGainA = null
    this._rgGainB = null
    this._soundTouch = null
    this._preamp = null
    this._eq = null
    this._webAudioReady = false
    this._webAudioFailed = true
  }

  /** Measure the WebAudio processing pipeline latency so we can compensate
   *  when transitioning to/from raw HTMLAudioElement playback on iOS.
   *  The pipeline (SoundTouch worklet + output buffer) adds delay between
   *  the element's decode position and what the user actually hears. */
  private _measurePipelineLatency(): void {
    if (!this._ctx) return
    let latency = 0
    if (typeof this._ctx.baseLatency === 'number' && this._ctx.baseLatency > 0) {
      latency += this._ctx.baseLatency
    }
    if (typeof this._ctx.outputLatency === 'number' && this._ctx.outputLatency > 0) {
      latency += this._ctx.outputLatency
    }
    // Fallback: empirically reasonable estimate for iOS. SoundTouch buffers
    // ~1024 samples (~23ms at 44.1kHz), the output device adds ~10-50ms, and
    // the equalizer adds nothing: its response starts at the first sample.
    if (latency === 0) latency = 0.15
    this._pipelineLatency = latency
  }

  /** Returns the time offset to apply when entering background mode.
   *  Accounts for the WebAudio pipeline latency (SoundTouch + output buffer)
   *  so the raw _bgEl starts at the position the user was audibly hearing. */
  getTransitionOffset(): number {
    return this._pipelineLatency
  }

  setSpeed(value: number): void {
    this._speed = clamp(value, 0.2, 4)
    this._applyTempo()
    this.onSpeedChange?.(this._speed)
  }

  setPitchOctaves(octaves: number): void {
    this._pitchOctaves = clamp(octaves, -2, 2)
    const snapped = this._snapPitch(this._pitchOctaves)
    this._pitchOctaves = snapped
    this._applyPitch(snapped)
    this.onPitchChange?.(this._pitchOctaves)
  }

  toggleTapeMode(): void {
    this._tapeMode = !this._tapeMode
    this._applyTempo()
    this._applyPitch(this._pitchOctaves)
    this.onTapeModeChange?.(this._tapeMode)
  }

  setTapeMode(enabled: boolean): void {
    if (this._tapeMode === enabled) return
    this._tapeMode = enabled
    this._applyTempo()
    this._applyPitch(this._pitchOctaves)
    this.onTapeModeChange?.(this._tapeMode)
  }

  reapplyEffects(): void {
    this._applyTempo()
    this._applyPitch(this._pitchOctaves)
  }

  /**
   * The SoundTouch worklet is LIVE (its pipe holds in-flight audio): a param
   * write must not land directly — mark dirty and let the debounced rebuild
   * carry it on a fresh node (_rebuildSoundTouchNode). Element playbackRate
   * writes stay live (plain HTMLMediaElement — always safe).
   */
  private _markStDirty(): void {
    const st = this._soundTouch
    if (!(st instanceof SoundTouchNode)) return
    const wantRate = this._tapeMode ? 1 : this._speed
    const wantPitch = this._tapeMode ? 1 : Math.pow(2, this._pitchOctaves)
    // Same-value writes (reviveContext's reapplyEffects, redundant restores)
    // must not schedule a pointless node swap.
    if (st.playbackRate.value === wantRate && st.pitch.value === wantPitch) return
    this._stParamsDirty = true
    if (this._stRebuildTimer === null) {
      this._stRebuildTimer = setTimeout(() => {
        this._stRebuildTimer = null
        if (!this._stParamsDirty) return
        this._stParamsDirty = false
        this._rebuildSoundTouchNode()
      }, 120)
    }
  }

  /**
   * Web mirror of the native schedule-time param rule (A3). The worklet's
   * pipe REWIRES its Transposer/Stretch stage order whenever the effective
   * rate crosses 1 (calculateEffectiveRateAndTempo) — a live param write on a
   * node that is mid-stream rebinds buffers around in-flight frames and the
   * WSOLA ring can end up self-feeding: wrong pitch ("speed/pitch stop
   * working"), then the ring recycles its own output as a looping phrase even
   * while the element is paused ("paused it loops in place"). Fix: build a
   * FRESH node (params written pre-pull, buffers empty), swap it into the
   * chain and discard the wedged one. Debounced 120 ms so a slider drag
   * collapses into one rebuild (native's restartForParams analog).
   */
  private _rebuildSoundTouchNode(): void {
    if (!this._ctx || this._webAudioFailed || this._ctx.state === 'closed') return
    let fresh: AudioNode
    try {
      fresh = new SoundTouchNode({ context: this._ctx })
    } catch {
      dbgDanger('engine', 'SoundTouch node REBUILD failed — gain fallback (pitch/tempo dead)')
      fresh = this._ctx.createGain()
    }
    if (fresh instanceof SoundTouchNode) {
      // Pre-pull writes: the node has no connections yet, its pipe buffers
      // are empty — a stage rewire here is harmless by construction.
      fresh.playbackRate.value = this._tapeMode ? 1 : this._speed
      fresh.pitch.value = this._tapeMode ? 1 : Math.pow(2, this._pitchOctaves)
    }
    const old = this._soundTouch
    if (old) { try { old.disconnect() } catch {} }
    if (this._rgGainA) { try { this._rgGainA.disconnect() } catch {}; this._rgGainA.connect(fresh) }
    if (this._rgGainB) { try { this._rgGainB.disconnect() } catch {}; this._rgGainB.connect(fresh) }
    this._soundTouch = fresh
    // Conservative: treat the fresh node as live immediately (it starts
    // receiving audio as soon as it is connected to the running context).
    this._stNodeLive = true
    if (this._eq) fresh.connect(this._eq.input)
  }

  cancelNextTrack(): void {
    this.setNextTrack(null)
  }

  setNextTrack(url: string | null, replayGainLinear?: number, nextDurationSeconds?: number): void {
    this._nextTrackUrl = url
    this._nextTrackReplayGainLinear = replayGainLinear ?? null
    this._nextTrackDuration = nextDurationSeconds ?? null
    if (url && this._crossfadeDuration > 0 && this._webAudioReady) {
      // A fresh arm is a fresh track context: seek suppression from the
      // PREVIOUS track's window must not leak into it.
      this._seekSuppressed = false
      this._setupCrossfadeMonitor()
    } else {
      this.teardownCrossfadeMonitor()
    }
  }

  /**
   * The user moved the playhead (manager-routed foreground seeks). Two jobs:
   *  - a seek landing INSIDE the current track's crossfade window latches the
   *    suppression — scrubbing near the end plays the tail out and advances
   *    naturally instead of executing one fade per `oninput` event (the skip
   *    cascade);
   *  - any in-flight fade COLLAPSES into the already-switched-to track: the
   *    switch is committed (the queue advanced at execute time), so the ramps
   *    are snapped and the retired element paused now rather than leaving a
   *    stale retire timer behind.
   */
  markUserSeeked(positionSeconds: number): void {
    const metaDur = get(currentTrack)?.duration ?? 0
    if (isSeekInCrossfadeWindow(positionSeconds, metaDur, this._crossfadeDuration)) {
      this._seekSuppressed = true
    }
    this.finishCrossfade()
  }

  /** Keep the committed song at full gain and retire its outgoing overlap. */
  finishCrossfade(): void {
    const fade = this._fade
    if (!fade) return
    this._fade = null
    clearTimeout(fade.timer)

    const { outgoing } = fade
    const outgoingIsActive = outgoing === this.activeElement
    if (shouldPauseOldElement(outgoing.ended, outgoingIsActive)) outgoing.pause()
    if (outgoingIsActive) {
      dbgAlways('crossfade', 'retire REFUSED — outgoing element is active')
      return
    }

    const now = this._ctx?.currentTime ?? 0
    const activeGain = (this._activeElement === 'a' ? this._gainA : this._gainB)?.gain
    const outgoingGain = (this._activeElement === 'a' ? this._gainB : this._gainA)?.gain
    activeGain?.cancelScheduledValues(now)
    activeGain?.setValueAtTime(1, now)
    outgoingGain?.cancelScheduledValues(now)
    outgoingGain?.setValueAtTime(0, now)
    dbg('crossfade', `retire old element (ended=${outgoing.ended})`)
  }

  /**
   * What the equalizer plays from now on. `make` gives the response for a
   * sample rate, or null to leave the sound alone.
   */
  setEq(make: (sampleRate: number) => EqImpulse | null): void {
    this._eqMake = make
    this._eq?.set(() => this._makeEqImpulse())
  }

  /** An equalizer that cannot be built must not take the music down with it. */
  private _makeEqImpulse(): EqImpulse | null {
    if (!this._ctx || !this._eqMake) return null
    try {
      return this._eqMake(this._ctx.sampleRate)
    } catch (err) {
      dbgDanger('engine', `EQ could not be built, playing without it: ${err instanceof Error ? err.message : String(err)}`)
      return null
    }
  }

  setReplayGainMode(mode: 'off' | 'track' | 'album'): void {
    this._replayGainMode = mode
    this._applyReplayGainInternal()
  }

  applyReplayGain(trackGainDb?: number, albumGainDb?: number): void {
    this._currentTrackGainDb = trackGainDb ?? null
    this._currentAlbumGainDb = albumGainDb ?? null
    this._applyReplayGainInternal()
  }

  private _applyReplayGainInternal(): void {
    if (!this._webAudioReady) return
    const activeRgGain = this._activeElement === 'a' ? this._rgGainA : this._rgGainB
    if (!activeRgGain) return

    let gainDb: number | null = null
    if (this._replayGainMode === 'track') {
      gainDb = this._currentTrackGainDb
    } else if (this._replayGainMode === 'album') {
      gainDb = this._currentAlbumGainDb
    }

    if (gainDb !== null && isFinite(gainDb)) {
      activeRgGain.gain.value = Math.pow(10, gainDb / 20)
    } else {
      activeRgGain.gain.value = 1
    }

  }

  setMasterVolume(linear: number): void {
    if (this._preamp) {
      this._preamp.gain.value = linear
    }
  }

  private _applyTempo(): void {
    this.a.playbackRate = this._speed
    this.b.playbackRate = this._speed
    const st = this._soundTouch
    if (st instanceof SoundTouchNode) {
      if (this._stNodeLive) {
        // A3-web: the node is mid-stream — pipe-shape params go through the
        // debounced rebuild, never a direct write (see _markStDirty).
        this._markStDirty()
      } else {
        st.playbackRate.value = this._tapeMode ? 1 : this._speed
      }
    }
  }

  private _applyPitch(octaves: number): void {
    const st = this._soundTouch
    if (st instanceof SoundTouchNode) {
      if (this._stNodeLive) {
        this._markStDirty()
      } else {
        st.pitch.value = this._tapeMode ? 1 : Math.pow(2, octaves)
      }
    }
  }

  private _snapPitch(octaves: number): number {
    return snapPitchToSemitone(octaves, this._snapTolerance)
  }

  private _setupCrossfadeMonitor(): void {
    this.teardownCrossfadeMonitor()
    // iOS background: never arm the monitor while hidden — WebBgTransport owns
    // playback there, and a 100ms tick against the paused fg element is pure
    // waste. The exit-from-bg re-arm (resumeCrossfadeAfterBgExit) runs visible.
    if (this._isIOS && document.hidden) return
    if (!this._webAudioReady || this._crossfadeDuration <= 0 || !this._nextTrackUrl) return

    this._transitionArmed = false
    this._crossfadeInterval = setInterval(() => {
      if (!this._nextTrackUrl || this._transitionArmed || this._fade) return
      const el = this.activeElement
      const metaDur = get(currentTrack)?.duration ?? 0
      if (!metaDur || el.paused) return
      if (el.currentTime >= metaDur - this._crossfadeDuration && this._gate().allowed) {
        // The gate owns every policy condition (durations both sides, seek
        // suppression); only the position comparison lives here.
        this._executeCrossfade()
      }
    }, 100)
  }

  teardownCrossfadeMonitor(): void {
    if (this._crossfadeInterval !== null) {
      clearInterval(this._crossfadeInterval)
      this._crossfadeInterval = null
    }
    this._transitionArmed = false
  }

  private _executeCrossfade(): void {
    if (this._transitionArmed || this._fade || !this._nextTrackUrl || !this._ctx || !this._webAudioReady) return
    this._transitionArmed = true

    const fadeDuration = this._crossfadeDuration
    const ctx = this._ctx
    const now = ctx.currentTime
    // Fade lifecycle edges (parity with native's crossfade domain):
    // start/complete here, abort-ish edges at the retire validity check.
    dbgAlways('crossfade', `fade start ${this._activeElement}→${this._activeElement === 'a' ? 'b' : 'a'} dur=${fadeDuration}`)

    if (ctx.state === 'suspended') {
      ctx.resume()
    }

    const fadeOutGain = this._activeElement === 'a' ? this._gainA : this._gainB
    const fadeInGain = this._activeElement === 'a' ? this._gainB : this._gainA
    const standbyRgGain = this._activeElement === 'a' ? this._rgGainB : this._rgGainA
    if (!fadeOutGain || !fadeInGain) return

    if (standbyRgGain) {
      standbyRgGain.gain.value = this._nextTrackReplayGainLinear ?? 1
    }

    const standbyEl = this.standbyElement
    standbyEl.src = this._nextTrackUrl
    // Swallow an autoplay rejection mid-fade (1.10-1) — the fade ramps are
    // scheduled regardless; an unhandled rejection would surface as an
    // uncaught promise error while the switch completes anyway.
    standbyEl.play().catch(() => {})
    this.reapplyEffects()

    const steps = 40
    const stepTime = fadeDuration / steps

    const applyCurve = (gain: GainNode, start: number, end: number) => {
      gain.gain.cancelScheduledValues(now)
      gain.gain.setValueAtTime(start, now)

      if (this._crossfadeCurve === 'linear') {
        gain.gain.linearRampToValueAtTime(end, now + fadeDuration)
      } else if (this._crossfadeCurve === 'exponential') {
        // Exponential ramps are undefined for 0 endpoints (spec) — floor both
        // at an inaudible epsilon; the delayed retire finishes the fade-out.
        const EPSILON = 0.0001
        gain.gain.setValueAtTime(Math.max(start, EPSILON), now)
        gain.gain.exponentialRampToValueAtTime(Math.max(end, EPSILON), now + fadeDuration)
      } else {
        // Sigmoid/S-curve: manual interpolation for natural crossfade
        for (let i = 1; i <= steps; i++) {
          const t = i / steps
          // Sigmoid: 1 / (1 + exp(-k * (t - 0.5))) scaled to [0, 1]
          const k = this._sigmoidSteepness
          const sig = 1 / (1 + Math.exp(-k * (t - 0.5)))
          const value = start + (end - start) * sig
          gain.gain.setValueAtTime(value, now + i * stepTime)
        }
      }
    }

    // Fade out: 1 -> 0 (sigmoid inverts naturally)
    applyCurve(fadeOutGain, fadeOutGain.gain.value, 0)

    // Fade in: 0 -> 1
    applyCurve(fadeInGain, 0, 1)

    const fade = {
      outgoing: this.activeElement,
      timer: setTimeout(() => {
        if (this._fade === fade) this.finishCrossfade()
      }, fadeDuration * 1000),
    }
    this._fade = fade

    this.teardownCrossfadeMonitor()
    this._activeElement = this._activeElement === 'a' ? 'b' : 'a'
    this._nextTrackUrl = null
    this._nextTrackReplayGainLinear = null

    this.onTrackEnd?.()
  }
}

const audioManager = new AudioManager()
export { audioManager }
export type { AudioManager }
