import { Capacitor } from '@capacitor/core'
import { writable } from 'svelte/store'
import { audioManager } from './audioManager'
import { dbgDanger } from './debugLog'
import { BackgroundAudio } from './nativePlugin'
import { playbackSpeed, pitchOctaves, tapeMode, snapTolerance, masterGain } from '../stores/appState'
import { snapPitchToSemitone } from './playbackCore/pitchSnap'
import { mapBinsToBandsInto } from './eq/spectrumCore'
import type { EqImpulse } from './eq/eqCompile'
import { NativeEqSender } from './eq/nativeEqSender'

/**
 * Engine facade shared by views (EQ, pitch/speed, volume) and the playback
 * manager. On the PWA it delegates to the Web Audio `audioManager` unchanged;
 * on iOS it mirrors the settings locally and pushes them to the native
 * `BackgroundAudio` plugin (AVAudioEngine).
 *
 * Views only ever talk to this facade so the engine backend stays swappable.
 */
class EngineFacade {
  private _speed = 1
  private _pitchOctaves = 0
  private _tapeMode = false
  private _snapTolerance = 0.15
  private _volume = 1
  private _nativeEq: NativeEqSender | null = null
  /** The sample rate the equalizer runs at. 48 kHz until an engine has told. */
  readonly sampleRate = writable(48000)

  get isNative(): boolean {
    return Capacitor.isNativePlatform()
  }

  get speed(): number {
    return this.isNative ? this._speed : audioManager.speed
  }

  get pitchOctaves(): number {
    return this.isNative ? this._pitchOctaves : audioManager.pitchOctaves
  }

  get tapeMode(): boolean {
    return this.isNative ? this._tapeMode : audioManager.tapeMode
  }

  get snapTolerance(): number {
    return this.isNative ? this._snapTolerance : audioManager.snapTolerance
  }

  get volume(): number {
    return this.isNative ? this._volume : audioManager.preamp?.gain.value ?? 1
  }

  setSpeed(speed: number): void {
    if (this.isNative) {
      this._speed = speed
      // Persist through the shared store: _subscribeShared writes the setting
      // and echoes the value back (same-value store writes are no-ops).
      playbackSpeed.set(speed)
      BackgroundAudio.setSpeed({ speed }).catch(() => {})
    } else {
      audioManager.setSpeed(speed)
    }
  }

  setPitchOctaves(octaves: number): void {
    if (this.isNative) {
      // Clamp + snap on the facade so `engine.pitchOctaves` reflects what
      // actually plays (the plugin re-snaps defensively, but this keeps the
      // UI/store honest and matches the web/Swift [-2, 2] clamp).
      const clamped = Math.min(2, Math.max(-2, octaves))
      const snapped = snapPitchToSemitone(clamped, this._snapTolerance)
      this._pitchOctaves = snapped
      pitchOctaves.set(snapped)
      BackgroundAudio.setPitchOctaves({ octaves: snapped }).catch(() => {})
    } else {
      audioManager.setPitchOctaves(octaves)
    }
  }

  setTapeMode(enabled: boolean): void {
    if (this.isNative) {
      this._tapeMode = enabled
      tapeMode.set(enabled)
      BackgroundAudio.setTapeMode({ enabled }).catch(() => {})
    } else {
      audioManager.setTapeMode(enabled)
    }
  }

  setSnapTolerance(value: number): void {
    const clamped = Math.min(0.5, Math.max(0, value))
    if (this.isNative) {
      if (this._snapTolerance === clamped) return
      this._snapTolerance = clamped
      snapTolerance.set(clamped)
      BackgroundAudio.setSnapTolerance({ semitones: clamped }).catch(() => {})
      // Widening the tolerance can pull an off-grid pitch onto the grid — re-snap
      // the mirrored pitch so the facade, store, and engine stay in lockstep.
      const snapped = snapPitchToSemitone(this._pitchOctaves, clamped)
      if (snapped !== this._pitchOctaves) {
        this._pitchOctaves = snapped
        pitchOctaves.set(snapped)
        BackgroundAudio.setPitchOctaves({ octaves: snapped }).catch(() => {})
      }
    } else {
      audioManager.setSnapTolerance(clamped)
    }
  }

  setMasterVolume(volume: number): void {
    // The store mirrors the applied volume so it persists and restores (the
    // store is the single source of truth; the engine push stays here).
    masterGain.set(volume)
    if (this.isNative) {
      this._volume = volume
      BackgroundAudio.setMasterVolume({ volume }).catch(() => {})
    } else {
      audioManager.setMasterVolume(volume)
    }
  }

  setCrossfade(duration: number): void {
    if (this.isNative) {
      BackgroundAudio.setCrossfade({ duration, curve: 'sigmoid', sigmoidSteepness: 8 }).catch(() => {})
    } else {
      audioManager.crossfadeDuration = duration
    }
  }

  /**
   * iOS audio-session sharing (native only). 'exclusive' takes over audio;
   * 'mix' plays alongside other apps. No-op on web — the PWA has no
   * audio-session API, so Safari owns mixing there.
   */
  setAudioMixing(mode: string): void {
    if (!this.isNative) return
    BackgroundAudio.setAudioMixing({ mode }).catch(() => {})
  }

  /**
   * The seek-epoch kill switch (Phase 2, 2026-10-07). 'auto' (default) lets a
   * far seek open a server-offset epoch; 'off' reproduces Phase-1 behavior
   * exactly (position-preserving wait, no extra request) — the field rollback
   * for Phases 2-3. No-op on web: the web lane never opens an epoch.
   */
  setSeekEpochs(mode: 'auto' | 'off'): void {
    if (!this.isNative) return
    BackgroundAudio.setSeekEpochs({ mode }).catch(() => {})
  }

  /**
   * Explicit native audio-engine restart (2026-10-04). Called from the
   * engine-unavailable banner after the recovery ladder surfaced. Clears the
   * surfaced state and rebuilds the AVAudioEngine graph. No-op on web — the
   * PWA engine cannot enter that state.
   */
  restartAudioEngine(): void {
    if (!this.isNative) return
    BackgroundAudio.restartAudioEngine().catch(() => {})
  }

  /**
   * THE engine-facing EQ write — the only one. `eqEngineSync` calls it for every
   * change of the equalizer, so a change cannot forget to reach the audio.
   *
   * Both engines play one impulse response. They ask for it with the sample
   * rate they run at; null leaves the sound as it is.
   */
  applyEq(make: (sampleRate: number) => EqImpulse | null): void {
    const makeSafely = (sampleRate: number) => {
      try {
        return make(sampleRate)
      } catch (err) {
        // An equalizer that cannot be built must not take the music down with it.
        dbgDanger('engine', `EQ could not be built, playing without it: ${err instanceof Error ? err.message : String(err)}`)
        return null
      }
    }
    if (this.isNative) {
      this._nativeEqSender().set(makeSafely)
      return
    }
    audioManager.setEq((sampleRate) => {
      this.sampleRate.set(sampleRate)
      return makeSafely(sampleRate)
    })
  }

  private _nativeEqSender(): NativeEqSender {
    if (this._nativeEq) return this._nativeEq
    const sender = new NativeEqSender(BackgroundAudio, (sampleRate) => this.sampleRate.set(sampleRate))
    BackgroundAudio.addListener('eqSampleRate', ({ sampleRate }) => sender.setRate(sampleRate)).catch(() => {})
    return (this._nativeEq = sender)
  }

  /**
   * One spectrum frame as per-band 0..1 display levels (SPECTRUM_BAND_COUNT
   * bands, 20 Hz–20 kHz log ladder — see spectrumCore). Web reads the
   * AnalyserNode tap synchronously; native polls the engine's Accelerate-FFT
   * snapshot over the bridge (throttled by the caller's sampler). Returns
   * null when the engine can't provide audio data (not playing, no analyser,
   * bridge error) — the overlay then decays to silence.
   */
  async readSpectrumBands(out: Float32Array): Promise<boolean> {
    if (this.isNative) {
      try {
        const res = await BackgroundAudio.getSpectrum()
        const bands = (res?.bands as number[] | undefined) ?? []
        if (bands.length === 0) return false
        const n = Math.min(out.length, bands.length)
        for (let i = 0; i < n; i++) out[i] = bands[i]
        return res?.playing === true
      } catch {
        return false
      }
    }
    const frame = audioManager.readSpectrum(this._binScratch)
    if (!frame) return false
    mapBinsToBandsInto(
      this._binScratch,
      frame.binHz,
      out
    )
    // "Playing" on web = the context is running AND an element reports
    // audio time advancing; the analyser alone reads silence on pause. The
    // manager exposes the cheap truth: is either element actively playing.
    return audioManager.isPlaying
  }

  private _binScratch = new Float32Array(1024)
}

export const engine = new EngineFacade()