import { get } from 'svelte/store'
import { Capacitor } from '@capacitor/core'
import { audioManager } from './audioManager'
import { engine } from './engineFacade'
import { nativeEngine, BackgroundAudio, type NativeTrackSnapshot } from './nativePlugin'
import { queueManager } from './queueManager'
import { advanceTargetIndex, resolveQueueOccurrence } from './queueMutation'
import { combinedEntryIds, entryIdAt } from './queueOccurrence'
import { inscribeRecent, RECENT_LIMIT } from './recentWindow'
import { isQueueWrap } from './userQueueShuffle'
import { setup as setupPreloader, teardown as teardownPreloader, resolveSrc, resolveSrcInfo, sweepStaleTranscodeEntries } from './preloader'
import { forwardNativePreloadProgress } from './nativeLoadStatus'
import { setupMediaSession } from './mediaSession'
import { getCoverUrl } from './coverArtCache'
import { getCachedConfig, buildStreamUrl, buildCoverArtUrl, requestableCoverArtId } from './navidromeApi'
import { scrobbleManager } from './scrobbleManager'
import { scrobbleFlushEngine } from './scrobbleFlush'
import { confirmedOffline, effectiveLowData } from './networkMode'
import { offlineAvailableIds, offlineNotice } from '../stores/offlineDownloads'
import { disproveLocalPlayability, disprovedOfflineIds, playableOfflineIds } from './offlineAvailability'
import { isAvailableOffline } from './offlineManager'
import { planOfflineAdvance } from './offline/offlineCore'
import { transcodeParams, type TranscodeParams } from './transcodePolicy'
import { sleepTimerManager } from './sleepTimer'
import { WebTransport } from './playbackCore/webTransport'
import { START_PAUSED } from './playbackCore/types'
import { WebBgTransport, type BgFacts, type LoadDecision } from './playbackCore/webBgTransport'
import { NativeTransport } from './playbackCore/nativeTransport'
import { trailBridge } from './playbackCore/nativeBridgeTrail'
import { deriveSeekCapability } from './playbackCore/seekCapability'
import { dbgAlways, dbgDanger, enabledDomainsList } from './debugLog'
import { reconcileReload } from './playbackCore/nativeReconcile'
import { decideAdvance, type LoopMode } from './playbackCore/advanceDecider'
import { reconcileCrossfadeTarget } from './playbackCore/crossfadeReconcile'
import { freshSeekThrottle, resetSeekThrottle, shouldEmitSeek } from './playbackCore/seekThrottle'
import { clearSeekIntent, consumeSeekIntent, createSeekIntentState, latchSeekIntent } from './playbackCore/seekIntent'
import { classifySortChange, isRandomSort, normalizeSort, type SortState } from './sortCore'
import { computeReplayGainFields } from './playbackCore/replayGain'
import {
  currentTrack,
  playbackState,
  queue,
  library,
  settings,
  autoQueueRecentLimit,
  autoQueueLength,
  playbackSpeed,
  pitchOctaves,
  tapeMode,
  masterGain,
  currentTime,
  loopMode,
  metadataScanState,
  sleepTimer,
  engineUnavailable,
  setCurrentTrack,
  setPlaybackState,
  setActiveQueueIndex,
  autoQueueFilters,
  autoQueueSort,
  pendingAdvanceTrackId,
} from '../stores/appState'
import { persistQueue } from './queuePersistence'
import { cancelScan, cancelTagProbeIfActive } from './metadataScanner'
import type { Track } from '../stores/appState'

const PLAY_REFUSED_NOTICE = 'Playback could not start. Press play again.'

export class PlaybackManager {
  private _initialized = false
  private _handlingEnd = false
  private _handlingNativeEnd = false
  /** Rows a confirmed-offline load attempt already proved this device cannot
   *  serve (2026-12-12). The probe's claim is withdrawn from the shared store
   *  too, but a `ready` download or live `cached` preload keeps its claim
   *  there — so every skip/refusal here also honours this session list, or a
   *  failing download would be re-engaged by the very next skip. */
  /** Re-entry bound for the undecodable-track rescue below: ONE fromError
   *  advance per chain. Without it a loop-one restart (or a wrap back onto
   *  the same track) would re-enter the rescue forever instead of stopping. */
  private _advancingPastUndecodable = false
  /** Consecutive error-driven give-up cycles, KEYED to the track they
   *  counted against (the loop-one bound, 2026-09-20 ledger item 1). The
   *  key makes the count self-invalidating: a different current track starts
   *  a fresh count at the next bump, so no explicit reset is needed on track
   *  changes. A successful (re)start of the SAME track deliberately does NOT
   *  reset — "started then died mid-play" is still the same pathological
   *  cycle, and resetting on success would make the bound unreachable for
   *  exactly the truncated-stream loop the bound exists for. Resets: a
   *  natural end (the healthy signal) or a different-track bump. */
  private _errorRestartCycles = 0
  private _errorRestartTrackId: string | null = null

  /** Counts one give-up against the CURRENT track (call BEFORE decideAdvance
   *  reads the count in the same flow). */
  private _bumpErrorCycle(): void {
    const id = get(currentTrack)?.trackId ?? null
    if (this._errorRestartTrackId !== id) {
      this._errorRestartTrackId = id
      this._errorRestartCycles = 0
    }
    this._errorRestartCycles++
  }

  /** The healthy signal: the track played to its natural end. */
  private _resetErrorCycle(): void {
    this._errorRestartCycles = 0
    this._errorRestartTrackId = null
  }
  /** Live-seek cadence (playbackCore/seekThrottle): engine seeks are heavy —
   *  native does cancel + AVAudioFile re-open + re-schedule per command, and
   *  web marks the user-seek latch + collapses any in-flight fade per command
   *  (A12), so a held scrub must not command one per pointermove on EITHER
   *  platform. Injected per manager (not module state). */
  private _seekThrottle = freshSeekThrottle()
  /** Injectable clock for the cadence (tests pin the timing matrix). */
  _nowFn: () => number = () => performance.now()
  /** Phase 1 (2026-10-07): the parked playback-position intent. Armed by
   *  `seek()` ONLY when the engine layer cannot take the position yet, spent
   *  by the load path that finally owns a source — so a scrub into an
   *  unloaded row is never rewritten to 0:00. Pure latch: see
   *  `playbackCore/seekIntent.ts`. */
  private _seekIntent = createSeekIntentState()
  private _webTransport: WebTransport | null = null
  private _bgTransport: WebBgTransport | null = null
  private _nativeTransport: NativeTransport | null = null
  /** A newer pause supersedes a foreground resume awaiting the audio context. */
  private _foregroundPauseGeneration = 0
  /** The latest press on web, play or pause. A load resolves its source across
   *  awaits and must obey the press that is current when it arrives (A28). */
  private _wantsPlay = true
  /** Test override for Capacitor.isNativePlatform — the glue suite runs under Node. */
  private _isNative: (() => boolean) | null = null
  private _refreshPositionState: () => void = () => {}
  /** The track an in-flight bg load request resolved to — the machine's
   *  'reload' decision loads this (an exit-race re-routes it to the fg path). */
  private _pendingBgTrack: Track | null = null
  /** The normalized auto-queue sort last reacted to (2026-11-01): the
   *  two-tier stack, compared through `classifySortChange` so a seed re-roll
   *  is a no-op and a random-boundary crossing rebuilds WITHOUT the destructive
   *  fresh-context write. */
  private _lastSort: SortState = { tiers: [], randomSeed: 0 }
  /** The recently-played horizon last reacted to (rebuild, never reset). */
  private _lastRecentLimit = -1
  /** The auto-queue LENGTH last reacted to (resize, never a rule change). */
  private _lastQueueLength = -1
  /** The auto-filter VALUES last reacted to. A Svelte subscription fires once
   *  at subscribe time, and D7's reaction is destructive (it clears the
   *  anti-repeat window), so the boot fire must be a no-op — without this
   *  key every app start would rebuild the restored tail and wipe recents. */
  private _lastFilterKey = ''
  /** Trailing delay for the RULE-CHANGE reaction (auto filter/sort edits → one
   *  fresh-context rebuild, D7), owned here and cleared by `destroy()`. */
  private _ruleChangeTimer: ReturnType<typeof setTimeout> | null = null
  /** Subscription teardown handles collected from `_subscribeShared` and the
   *  native-only `loopMode` wiring, released by `destroy()`. */
  private _unsubscribers: Array<() => void> = []
  /** Coalescing flag for `_rearmCrossfadeTarget` (microtask, scheduleSync
   *  convention) — reset by `destroy()`. */
  private _rearmPending = false
  /** Number of the latest `_setupNextTrack` call, the only one that may arm. */
  private _armCall = 0
  /** The armed crossfade target's OCCURRENCE id (2026-10-21d). The transport
   *  only carries the track id, which is ambiguous once duplicates exist; the
   *  reconcile resolves this exact row instead of the first copy of the song. */
  private _armedTargetEntryId: string | null = null
  private _amOverride: typeof audioManager | null = null
  private _qmOverride: typeof queueManager | null = null
  private _stmOverride: typeof sleepTimerManager | null = null
  private _engineOverride: typeof engine | null = null

  /**
   * Injectable deps for the glue tests: transports + engine adapters default to
   * the module singletons, but tests pass fakes so the manager's bg wiring can
   * be exercised in Node without a DOM or Dexie. `_initWeb` still constructs
   * the real transports over whatever was injected.
   *
   * The engine deps are LAZY (see the getters below): reading a module
   * singleton during construction is an eval-time read that breaks if that
   * module imports this one back (F2b) — deferred to first use, the bindings
   * are always initialized. Only the override fields are captured here.
   */
  constructor(deps: {
    audioManager?: typeof audioManager
    engine?: typeof engine
    queueManager?: typeof queueManager
    sleepTimerManager?: typeof sleepTimerManager
    webTransport?: WebTransport | null
    bgTransport?: WebBgTransport | null
    nativeTransport?: NativeTransport | null
    isNative?: () => boolean
  } = {}) {
    this._amOverride = deps.audioManager ?? null
    this._engineOverride = deps.engine ?? null
    this._qmOverride = deps.queueManager ?? null
    this._stmOverride = deps.sleepTimerManager ?? null
    this._webTransport = deps.webTransport ?? null
    this._bgTransport = deps.bgTransport ?? null
    this._nativeTransport = deps.nativeTransport ?? null
    this._isNative = deps.isNative ?? null
  }

  private get _am(): typeof audioManager {
    return this._amOverride ?? audioManager
  }

  private get _qm(): typeof queueManager {
    return this._qmOverride ?? queueManager
  }

  private get _stm(): typeof sleepTimerManager {
    return this._stmOverride ?? sleepTimerManager
  }

  private get _engine(): typeof engine {
    return this._engineOverride ?? engine
  }

  /**
   * Coalesces queue-driven native refreshes. User queue mutations (add/remove/
   * reorder/clear via QueueView, "Add next", play history, etc.) go through the
   * `queue` store but don't run through the native-bound call sites; refreshing
   * on every store write would re-arm the native crossfade several times per
   * transition. The transport owns the microtask coalescing (same-task bursts
   * collapse into ONE `refreshQueue` call); the factory is evaluated at fire
   * time so it always carries the final snapshot.
   */
  private _scheduleNativeQueueSync(): void {
    if (!this.isNative() || !this._nativeTransport?.engaged || !this._initialized) return
    this._nativeTransport.scheduleSync(() => {
      const combined = this._qm.getCombinedQueue()
      const activeIndex = get(queue).activeIndex
      if (activeIndex < 0 || activeIndex >= combined.length) return null
      return { tracks: this._buildSnapshot(combined), activeIndex }
    })
  }

  private isNative(): boolean {
    return this._isNative !== null ? this._isNative() : Capacitor.isNativePlatform()
  }

  async init(): Promise<void> {
    if (this._initialized) return

    if (this.isNative()) {
      await this._initNative()
    } else {
      await this._initWeb()
    }

    scrobbleManager.init()
    scrobbleManager.enable()
    await this._stm.init()
    // Invert the sleep-timer → manager dependency: sleepTimer must not import
    // this module (that import is a module-eval cycle that resolves to
    // `undefined` in the production bundle). The web minutes-countdown expiry
    // pauses through this callback instead.
    this._stm.setExpireHandler(() => this.pause())
    this._unsubscribers.push(...this._subscribeShared())
    // Offline availability rides the native queue snapshot (2026-12-07): the
    // engine needs the flag on every row, so a download finishing/being
    // removed must re-sync the tail exactly like a transcode change does.
    this._unsubscribers.push(offlineAvailableIds.subscribe(() => {
      if (this.isNative() && this._initialized) this._scheduleNativeQueueSync()
    }))
    this._initialized = true
  }

  private async _initWeb(): Promise<void> {
    await this._am.init()

    const transport = new WebTransport(this._am)
    this._webTransport = transport
    transport.onTrackEnded = (event) => {
      if (event.kind === 'crossfade') {
        void this._handleCrossfadeEnd(event.targetId)
      } else {
        void this._onTrackEnded(event.fromError)
      }
    }
    transport.onRetry = (trackId) => {
      // Track-keyed validity: a stale retry (superseded by a manual load or a
      // sleep park) must never re-load a track that left the active slot.
      if (get(currentTrack)?.trackId !== trackId) return
      const t = this._qm.findTrack(trackId)
      if (t) void this._loadAndPlay(t)
    }
    transport.onPlaybackState = (state) => {
      // The engaged-pause filter: the bg swap pauses the fg element, whose
      // pause event would otherwise write 'paused' while bg audio is playing.
      if (this._bgTransport?.engaged && state === 'paused') return
      setPlaybackState(state)
    }
    await transport.init()

    const bg = new WebBgTransport(
      this._am,
      {
        facts: () => this._bgFacts(),
        // Resolved at use: the fg a/b element can flip on crossfade switches
        // before an engagement, so the swap must read the CURRENT active one.
        fgElement: () => this._am.activeElement,
      },
      {
        interval: (ms, fn) => {
          const id = setInterval(fn, ms)
          return () => clearInterval(id)
        },
      },
    )
    this._bgTransport = bg
    // The bg machine reports its end events through facts at decide-time; the
    // manager records whether the LAST bg end was error-driven so the next
    // bg 'restart' load counts as a give-up cycle (the loop-one bound).
    bg.onEnded = (fromError) => {
      if (fromError) {
        this._bumpErrorCycle()
      } else {
        this._resetErrorCycle()
      }
    }
    bg.onLoad = (target, decision) => this._handleBgLoad(target, decision)
    bg.onStop = (target) => {
      if (target === 'fg') this._stopPlayback()
    }
    bg.onParked = (trackId) => {
      this._stm.parkAtEnd(trackId)
      setPlaybackState('paused')
    }
    bg.onSilent = () => {
      if (get(playbackState) !== 'stopped') setPlaybackState('paused')
    }
    bg.onTick = (position) => {
      currentTime.set(position)
      this._refreshPositionState()
    }
    bg.init()

    this._am.onSpeedChange = (speed: number) => playbackSpeed.set(speed)
    this._am.onPitchChange = (pitch: number) => pitchOctaves.set(pitch)
    this._am.onTapeModeChange = (enabled: boolean) => tapeMode.set(enabled)

    // The persisted stores were already restored by initStores; push them to
    // the engine.
    this._applyPlaybackParams()

    this._refreshPositionState = setupMediaSession(
      () => { this.play() },
      () => { this.pause() },
      () => this.next(),
      () => this.prev(),
      (t) => this.seek(t),
      (track) => {
        const config = getCachedConfig()
        if (!config) return undefined
        return getCoverUrl(track, config, 512) || undefined
      },
      {
        getPositionElement: () => this._bgTransport!.sessionElement,
        a: this._am.a,
        b: this._am.b,
      },
    ).refreshPositionState

    setupPreloader(() => transport.playbackElement, (trackId) => this._resolveUrl(trackId))
  }

  private async _initNative(): Promise<void> {
    const transport =
      this._nativeTransport ??
      // The transport owns the retry TIMER, so it is also the one place that
      // can tell "this link is down" from "this attempt was unlucky" — per-row
      // backoff offline is pure dead air (2026-12-12).
      new NativeTransport(nativeEngine, undefined, { isOffline: () => get(confirmedOffline) })
    this._nativeTransport = transport
    transport.onTrackChanged = (trackId, entryId) => { this._onNativeTrackChanged(trackId, entryId) }
    transport.onTrackEnded = (event) => {
      if (event.kind === 'natural') void this._onNativeTrackEnded(event.fromError)
    }
    transport.onRetry = (trackId) => { void this._onNativeRetry(trackId) }
    transport.onPlaybackState = (state) => setPlaybackState(state)
    transport.onTick = (position) => currentTime.set(position)
    // Engine recovery surfacing (2026-10-04): the native ladder retried and
    // rebuilt and still could not start. Stop the per-track ladder (done in
    // the transport) and show a restart affordance instead of skipping rows.
    transport.onEngineUnavailable = () => {
      dbgDanger('playback', 'native audio engine unavailable — halting auto-advance')
      engineUnavailable.set(true)
      setPlaybackState('paused')
    }
    transport.onEngineRecovered = () => {
      engineUnavailable.set(false)
    }
    // Three dead rows in a row: the transport stops (a shared outage must not
    // walk the queue) and only this line can explain the pause (2026-12-12).
    transport.onGiveUpCircuit = () => {
      dbgDanger('playback', 'native retry circuit opened — three rows failed to load')
      offlineNotice.set('Playback stopped — three songs in a row could not be loaded.')
    }
    // Native preload progress → the SAME store the web preloader writes
    // (parity, via the pure mapper): "progress" maps to start/progress
    // (indeterminate when the response carries no length), "done" → cached,
    // "gone" → evict. The reducer's same-reference early-outs keep unchanged
    // re-emits harmless.
    nativeEngine.initPreloadForwarding(forwardNativePreloadProgress)
    // Seek-epoch telemetry (Phase 2, 2026-10-07): the plugin's listener writes
    // the bridge-trail line (so it exists even with no manager interest); the
    // manager's callback is the extension point (nothing here drives playback).
    await transport.init()

    // 1.5 — recover a track the engine kept playing across a webview reload.
    await this._reconcileNativeReload()

    const s = get(settings)
    // The persisted stores were already restored by initStores; push them to
    // the engine.
    this._applyPlaybackParams()
    this._engine.setCrossfade(s.crossfadeDuration ?? 0)
    this._engine.setAudioMixing(s.iosAudioMixing ?? 'exclusive')
    this._engine.setSeekEpochs(s.seekEpochs ?? 'auto')
    this._syncNativePreload()

    BackgroundAudio.setReplayGainMode({ mode: s.replayGainMode ?? 'off' }).catch(() => {})
    // Phase 2 kill switch (2026-10-07): pushed at BOOT, not on the settings
    // edge alone — a repro session must launch with the switch already
    // applied (the same rule the verbose domains follow).
    transport.setLoopMode(get(loopMode)).catch(() => {})

    // Bridge-trail boot parameters (2026-09-19): the engine's crossfade,
    // preload and loop configuration at engagement time — the dump must be
    // able to verify the settings a skip report claims were in effect.
    trailBridge('event', `params crossfade=${s.crossfadeDuration ?? 0} preload=${this._effectivePreloadCount()} loop=${get(loopMode)} ldm=${s.lowDataMode ? 'on' : s.lowDataOnCellular ? 'cellular' : 'off'}`)

    // Persisted verbose domains push from HERE, not the Debug HUD's mount:
    // a repro session keeps the panel closed (it must — the user shouldn't
    // have it open all the time), so the boot push is what makes native
    // verbose recording survive an app restart (the JS debugLog reads the
    // same localStorage at module init).
    void nativeEngine.setDebugDomains(enabledDomainsList())

    this._unsubscribers.push(loopMode.subscribe((m) => {
      transport.setLoopMode(m).catch(() => {})
      trailBridge('event', `loopMode → ${m}`)
    }))
  }

  /** The native preload depth — the persisted setting, UNCONDITIONAL. The LDM
   *  plan's Principle (docs/plans/2026-09-06, §2) keeps auto-preload ON under
   *  low data mode: bounded to the next few tracks, serialized, and it is
   *  what makes LDM streaming viable on a marginal connection. (The 2026-09-06
   *  commit gated this to 0 against the plan's own Principle — its §4 table
   *  row 4; corrected 2026-09-07, parity with the web preloader's un-gating.)
   *  Shared by every native push site so the edges stay in one place. */
  private _effectivePreloadCount(): number {
    return get(settings).preloadTracks ?? 0
  }

  private _syncNativePreload(): void {
    BackgroundAudio.setPreloadCount({ count: this._effectivePreloadCount() }).catch(() => {})
  }

  /**
   * Pushes the restored playback params to the engine, shared by web and native
   * (the facade delegates to the audioManager on web and the plugin on native).
   * The persisted stores were already restored by `initStores`, so this reads
   * `get(store)` — never a re-read of Dexie — and applies them.
   */
  private _applyPlaybackParams(): void {
    this._engine.setPitchOctaves(get(pitchOctaves))
    this._engine.setSpeed(get(playbackSpeed))
    this._engine.setTapeMode(get(tapeMode))
    this._engine.setMasterVolume(get(masterGain))
  }

  /**
   * Coalesces the RULE-CHANGE reactions (auto filter / sort edits) into ONE
   * fresh-context rebuild (D7). Each trigger clears the pending timer and
   * re-arms it, so the LAST trigger's delay wins: a filter keystroke settles
   * after 250 ms, a sort pick fires on the next tick, and filters
   * and sort written in the same task collapse into a single
   * queue write instead of resetting the recency window twice.
   */
  private _scheduleRuleChange(delay: number): void {
    if (this._ruleChangeTimer) clearTimeout(this._ruleChangeTimer)
    this._ruleChangeTimer = setTimeout(() => {
      this._ruleChangeTimer = null
      this._qm.rebuildForFreshContext()
    }, delay)
  }

  private _subscribeShared(): Array<() => void> {
    const unsubs: Array<() => void> = []

    // Settings that still drive engine effects (crossfade / replay-gain). The
    // pitch/speed/volume params are `persisted` stores applied by
    // `_applyPlaybackParams`, so their persistence + engine echo no longer live
    // here. The `_initialized` guard skips the immediate fire for the
    // track-scoped replay-gain apply (no track is loaded yet at subscribe time).
    let prevTranscodeKey = ''
    let prevCrossfade = -1
    // 2026-09-26 field dump (1.2.41): every settings-store emission re-pushed
    // ALL of these to the native engine even when nothing changed — dense
    // 3-punch setMixingMode/setPreloadCount/setCrossfade bursts drowned the
    // crossfade panel's real signal. Idempotent today, but a latent hazard
    // for any future non-idempotent handler. Push only on a VALUE change;
    // the null/-1 sentinels keep the first (subscription-time) fire pushing,
    // so boot parity is unchanged.
    let prevReplayGain: string | null = null
    let prevMixing: string | null = null
    let prevPreload: number | null = null
    // Phase 2 kill switch: pushed on a VALUE change only (the boot push rides
    // _initNative). Sentinel '' keeps the subscription-time fire harmless.
    let prevSeekEpochs = ''
    unsubs.push(settings.subscribe((s) => {
      const crossfadeVal = s.crossfadeDuration ?? 0
      const mixingVal = s.iosAudioMixing ?? 'exclusive'
      if (crossfadeVal !== prevCrossfade) {
        // Bridge-trail: every crossfade change with its before/after (the
        // boot push rides the `params` event in _initNative instead).
        if (prevCrossfade !== -1) {
          trailBridge('event', `crossfade → ${crossfadeVal}s (was ${prevCrossfade}s)`)
        }
        prevCrossfade = crossfadeVal
        this._engine.setCrossfade(crossfadeVal)
      }
      if (mixingVal !== prevMixing) {
        // Audio-session sharing applies live (re-setting the category +
        // re-activating needs no restart or re-engage).
        prevMixing = mixingVal
        this._engine.setAudioMixing(mixingVal)
      }
      // Transcode-affecting change (mode/format/bitrate/probe verdict): the
      // ARMED crossfade target and the native snapshot hold URLs built with
      // the OLD params. Dropping the web arm lets the next monitor tick re-arm
      // with fresh params; the native queue sync rebuilds every snapshot URL.
      // The CURRENT track is deliberately never re-fetched mid-play — a new
      // bitrate applies from the next track (restarting audio for a cosmetic
      // bitrate change is not worth the interruption).
      const transcodeKey = `${s.transcodeMode ?? 'off'}|${s.transcodeFormat ?? 'opus'}|${s.transcodeBitrate ?? 128}|${s.transcodeProbe?.[s.transcodeFormat ?? 'opus'] ?? ''}`
      if (transcodeKey !== prevTranscodeKey) {
        const first = prevTranscodeKey === ''
        prevTranscodeKey = transcodeKey
        if (!first) {
          if (this.isNative()) {
            this._scheduleNativeQueueSync()
          } else {
            this._webTransport?.cancelNext()
            this._rearmCrossfadeTarget()
            void sweepStaleTranscodeEntries().catch(() => {})
          }
        }
      }
      if (this.isNative()) {
        const preloadVal = this._effectivePreloadCount()
        if (preloadVal !== prevPreload) {
          prevPreload = preloadVal
          this._syncNativePreload()
        }
        if (s.replayGainMode) {
          BackgroundAudio.setReplayGainMode({ mode: s.replayGainMode }).catch(() => {})
        }
        // Phase 2 kill switch: a mid-session flip (the field rollback) must
        // reach the engine without a relaunch. `off` stops every new epoch
        // open AND discards a live one (the engine side of the switch).
        // Boot and reaction share the ONE facade call (pinning the reaction
        // pins the contract — the audio-mixing rule).
        const epochsVal = s.seekEpochs ?? 'auto'
        if (epochsVal !== prevSeekEpochs) {
          prevSeekEpochs = epochsVal
          this._engine.setSeekEpochs(epochsVal)
        }
      } else {
        const track = get(currentTrack)
        if (this._initialized && track && s.replayGainMode) {
          this._am.setReplayGainMode(s.replayGainMode)
          this._am.applyReplayGain(track.replayGain, track.albumReplayGain)
        }
        // The armed song carries its level with it: work it out again.
        const replayGainVal = s.replayGainMode ?? 'off'
        if (prevReplayGain !== null && replayGainVal !== prevReplayGain) this._rearmCrossfadeTarget()
        prevReplayGain = replayGainVal
      }
    }))

    // The bg element's playback rate is owned by the transport (applied at
    // swap/load), so this is the one store→engine edge left for speed.
    unsubs.push(playbackSpeed.subscribe((v) => {
      this._bgTransport?.setSpeed(v)
    }))

    this._qm.replenishAutoQueue()

    unsubs.push(library.subscribe(() => {
      if (this._initialized) {
        // Replenish (never rebuild) on library changes: the queued auto head —
        // including any armed crossfade target — stays in place while the fill
        // re-ranks by current metadata. A rebuild could drop an armed track,
        // and the crossfade-end handler would then rescue it back into the
        // user queue mid-play. The queue→native microtask sync covers the
        // native tail, so no explicit refresh here.
        this._qm.replenishAutoQueue()
      }
    }))

    // A completed metadata scan refreshed rating/loved — re-rank the auto
    // queue fill so it follows the Songs-view sort. Replenish (not rebuild)
    // keeps the currently queued head untouched, so nothing armed is dropped
    // and the user queue is never mutated by the crossfade rescue path.
    unsubs.push(metadataScanState.subscribe((st) => {
      if (!this._initialized) return
      if (st.status !== 'complete') return
      // Any tier may carry rating/loved now, and random lives in the sort
      // itself — a sampling order does not re-rank on a metadata scan.
      const sort = normalizeSort(get(autoQueueSort))
      if (isRandomSort(sort)) return
      if (!sort.tiers.some((t) => t.key === 'rating' || t.key === 'loved')) return
      this._qm.replenishAutoQueue()
    }))

    // The web arm is never established under loop-one (the loads cancel it,
    // the re-arm skips it) — a mid-track flip must keep it that way: toggling
    // TO 'one' cancels an already-armed fade (the loop-one restart owns the
    // transition), toggling AWAY re-arms from the live queue.
    unsubs.push(loopMode.subscribe((m) => {
      if (this.isNative()) return
      if (m === 'one') {
        this._webTransport?.cancelNext()
      } else {
        this._rearmCrossfadeTarget()
      }
    }))

    // Same for an end-of-track sleep: no fade while it is set, and the arm
    // comes back when the user takes it off in the middle of the song.
    let sleepingAtEnd = false
    unsubs.push(sleepTimer.subscribe(() => {
      if (this.isNative()) return
      const now = this._stm.isEndOfTrackArmed()
      if (now === sleepingAtEnd) return
      sleepingAtEnd = now
      if (now) this._webTransport?.cancelNext()
      else this._rearmCrossfadeTarget()
    }))

    // AUTO FILTER / SCOPE EDITS ARE RULE CHANGES (D7): a fresh context — not
    // a patch on the old tail. The rebuild promotes the audible auto row first,
    // resets the anti-repeat window and re-derives the whole tail, so the
    // "kept prefix pruned under the anchor" shape (G1) cannot exist. Trailing-
    // delayed so typing in the search box doesn't rebuild per keystroke.
    this._lastFilterKey = JSON.stringify(get(autoQueueFilters))
    unsubs.push(autoQueueFilters.subscribe((filters) => {
      if (!this._initialized) return
      const key = JSON.stringify(filters)
      if (key === this._lastFilterKey) return
      this._lastFilterKey = key
      this._scheduleRuleChange(250)
    }))

    // The auto queue follows its OWN persisted sort (2026-09-29 decoupling):
    // a change to it re-derives the fill order. The shared library sort
    // (libraryFilters) is a VIEW concern and never re-ranks the queue — the
    // Songs-view sort applying to the queue happens only through the
    // Sort dialog's "Use for the auto queue" (which writes THIS
    // store).
    // 2026-11-01: the sort IS the two-tier stack (random included), so a
    // change is CLASSIFIED (`sortCore.classifySortChange`) instead of being
    // blanket-treated as a rule change:
    //  - 'none'   — a seed re-roll or a subscribe fire: nothing to do;
    //  - 'random' — the edit crossed the random boundary (shuffle on/off). It
    //               reorders the SAME rule set, so it REBUILDS without
    //               resetting the anti-repeat window (D6a, decision 11);
    //  - 'rule'   — any other tier/direction change: a FRESH CONTEXT (D7),
    //               zero delay so the re-order reads as immediate. Still
    //               COALESCED: when filters AND sort are written in one
    //               task, this fire replaces the filter's pending
    //               250 ms timer and both land in ONE write.
    this._lastSort = normalizeSort(get(autoQueueSort))
    unsubs.push(autoQueueSort.subscribe((sort) => {
      if (!this._initialized) return
      const next = normalizeSort(sort)
      const kind = classifySortChange(this._lastSort, next)
      this._lastSort = next
      if (kind === 'none') return
      if (kind === 'random') {
        this._qm.rebuildAutoQueue()
        return
      }
      this._scheduleRuleChange(0)
    }))

    // The recently-played HORIZON (2026-11-01) resizes which plays the fill
    // holds back. It must NOT go through `rebuildForFreshContext` — that
    // resets the very window this setting sizes — so it rebuilds the tail and
    // keeps the window (a horizon edit is not a new rule set).
    this._lastRecentLimit = get(autoQueueRecentLimit)
    unsubs.push(autoQueueRecentLimit.subscribe((limit) => {
      if (!this._initialized) return
      if (limit === this._lastRecentLimit) return
      this._lastRecentLimit = limit
      this._qm.rebuildAutoQueue()
    }))

    // The auto queue's LENGTH (2026-11-04) is a SIZE, not a rule: the tail is
    // trimmed to the new target (never below the audible row) or replenished
    // up to it, and the anti-repeat window is left exactly as it was. The
    // subscription's boot fire is a no-op through the last-value guard, so a
    // restored setting never rewrites the restored tail.
    this._lastQueueLength = get(autoQueueLength)
    unsubs.push(autoQueueLength.subscribe((length) => {
      if (!this._initialized) return
      if (length === this._lastQueueLength) return
      this._lastQueueLength = length
      this._qm.resizeAutoQueue()
    }))

    // A CONNECTION FLIP changes which rows may sit in the auto tail (A20), so
    // the tail is re-derived NOW — the queue the user can see must never hold a
    // row that cannot play, even when no advance happens. Coming back online
    // re-derives it again, so a tail trimmed offline never freezes the library
    // out. This reuses the fill's ONE rule (`_fillAvailability` →
    // `requirePlayableOffline`); there is no separate filter here. The audible
    // row is promoted first (the fresh-context rule) so the rebuild can never
    // drop the song that is playing, and the anti-repeat window is KEPT — a
    // network flip is not a rule change the user made. Buffered by the
    // last-value guard, so the subscribe-time fire does nothing.
    let lastOffline: boolean | null = null
    unsubs.push(confirmedOffline.subscribe((offline) => {
      if (lastOffline === null) {
        lastOffline = offline
        return
      }
      if (offline === lastOffline) return
      lastOffline = offline
      if (!this._initialized) return
      // Which song may fade in next depends on the connection too.
      this._rearmCrossfadeTarget()
      // Nothing to trim, or no library to re-derive from (a boot without one
      // must not empty a restored tail).
      if (get(queue).autoQueue.length === 0 || get(library).length === 0) return
      this._qm.promoteActiveTrack()
      this._qm.refreshAutoQueue()
    }))

    // Keep the native engine's queue snapshot in step with ANY queue mutation
    // (user edits add/remove/reorder/clear, plus promotions/replenishments).
    // The transport's scheduleSync coalesces same-task bursts into one refresh.
    // Web: re-arm the armed crossfade target too — the next row may have
    // changed (removal/reorder/clear/fill), and a stale arm would crossfade
    // into a removed row at the transition point (then get rescued back into
    // the queue — the scrambled-order autoplay bug).
    unsubs.push(queue.subscribe(() => {
      this._scheduleNativeQueueSync()
      this._rearmCrossfadeTarget()
    }))

    // Low-data engage/lift edges — ALL mid-session transitions in ONE place.
    // ENGAGE: cancel an in-flight scan (D4 — resumable, honest "Cancelled"
    // landing; a non-scanning cancelScan is a harmless gen bump, reset by the
    // next runScan) AND an in-flight standalone tag probe (the post-scan tail
    // and the boot/restore probe both run while the scan state is terminal,
    // so the scan-status guard alone misses them — they are exactly the
    // automatic background network work LDM exists to stop). Also suspend the
    // flush engine's automatic delivery (the boot-time set lives in App.svelte
    // before the manager exists; the TRANSITION belongs here so the gate
    // flip is observable and ordered with the kick below).
    // LIFT: re-enable the flush gate, then kick ONE drain (order matters —
    // the kick is a no-op while the gate is still false). There is
    // deliberately NO make-up scan or probe (no suppressed-op backlog exists
    // by design; the next natural trigger covers it).
    let prevLowData = false
    unsubs.push(effectiveLowData.subscribe((active) => {
      if (!this._initialized) {
        prevLowData = active
        return
      }
      if (active === prevLowData) return
      prevLowData = active
      if (active) {
        if (get(metadataScanState).status === 'scanning') cancelScan()
        cancelTagProbeIfActive()
        scrobbleFlushEngine.setAutoFlushEnabled(false)
      } else {
        scrobbleFlushEngine.setAutoFlushEnabled(true)
        scrobbleFlushEngine.kick()
      }
      // Transcoded-URL invalidation: an LDM flip rewrites the effective
      // stream params for mode 'lowData', but the transcodeKey edge above
      // ignores LDM state — without this, the native snapshot tail
      // (engine-side auto-advance + lock-screen skips play it verbatim) and
      // the web armed crossfade target (resolved at arm time) keep playing
      // pre-flip URLs. The CURRENT track is never re-fetched — only
      // not-yet-playing URLs refresh. Scoped to 'lowData': 'off' has no
      // params and 'always' URLs are identical either side of the flip.
      // Web lift ALSO sweeps format-bearing preload entries (stale keys);
      // engage never sweeps — raw entries are the offline buffer, and the
      // native cache serves any variant, so a stale one is still playable.
      if ((get(settings).transcodeMode ?? 'off') === 'lowData') {
        if (this.isNative()) {
          this._scheduleNativeQueueSync()
        } else {
          this._webTransport?.cancelNext()
          this._rearmCrossfadeTarget()
          if (!active) void sweepStaleTranscodeEntries().catch(() => {})
        }
      }
      if (this.isNative()) this._syncNativePreload()
    }))

    return unsubs
  }

  /** The transcode params for THIS load (null = legacy raw URL), read from
   *  the settings store + the effective low-data gate + the persisted probe
   *  verdict for the chosen format. Pure resolution lives in transcodePolicy. */
  private _activeTranscode(): TranscodeParams | null {
    const s = get(settings)
    return transcodeParams(
      {
        mode: s.transcodeMode,
        lowDataActive: get(effectiveLowData),
        hasConfig: !!getCachedConfig(),
        probeFailed: s.transcodeProbe?.[s.transcodeFormat ?? 'opus'] === 'unsupported',
      },
      s.transcodeFormat,
      s.transcodeBitrate,
    )
  }

  private _resolveUrl(trackId: string): string {
    const config = getCachedConfig()
    if (!config) return ''
    const track = this._qm.findTrack(trackId)
    if (!track) return ''
    return buildStreamUrl(config, track.trackId.replace(/^navidrome-/, ''), this._activeTranscode() ?? undefined)
  }

  // MARK: - Native engine path

  /** Builds a full queue snapshot (current combined queue) for the native engine. */
  private _buildSnapshot(combined: string[]): NativeTrackSnapshot[] {
    const config = getCachedConfig()
    // One transcode decision per snapshot build — every row shares the same
    // mode/format/bitrate (the mode is per-session, not per-track).
    const transcode = this._activeTranscode()
    const userLength = get(queue).userQueue.length
    // Occurrence-scoped entry ids (D4): the same song may appear several times,
    // so Swift must be able to name ONE copy — `user:<id>` for the first,
    // `user:<id>#<n>` for later ones. Derived from the SAME combined array the
    // snapshot walks, never from a separately-read store (a mid-build mutation
    // would otherwise desync the two).
    const entryIds = combinedEntryIds(combined.slice(0, userLength), combined.slice(userLength))
    const snapshot = combined.map((id, index) => {
      const track = this._qm.findTrack(id)
      const row: NativeTrackSnapshot = {
        index,
        trackId: id,
        queueEntryId: entryIds[index],
        title: track?.title ?? id,
        artist: track?.artist ?? '',
        album: track?.album ?? '',
        duration: track?.duration ?? 0,
        url: config ? buildStreamUrl(config, id.replace(/^navidrome-/, ''), transcode ?? undefined) : '',
        // Offline availability (2026-12-07): the engine can name a row that is
        // playable with no network without asking JS mid-advance.
        offlineAvailable: isAvailableOffline(id),
      }
      if (track) {
        if (config) row.coverUrl = buildCoverArtUrl(config, requestableCoverArtId(track), 512)
        // Original byte size → the native loader's truncation gate (raw
        // streams): a completed-but-cut download still probes as a
        // full-length file (header keeps the original duration), so the
        // announced size is the only pre-play evidence of truncation.
        if (track.size != null && track.size > 0) row.size = track.size
        if (track.replayGain != null) row.replayGain = track.replayGain
        if (track.albumReplayGain != null) row.albumReplayGain = track.albumReplayGain
      }
      // Phase 0 (2026-10-07): the seek-capability declaration rides the SAME
      // transcode decision that built this row's url (one source of truth).
      // JS declares, native executes — the engine's runtime verdict is the
      // authority, so a false "can" only costs one demoted request.
      row.seekCapability = deriveSeekCapability({
        transcode: transcode ? { format: transcode.format, maxBitRate: transcode.maxBitRate } : null,
        fileType: track?.fileType,
        bitrate: track?.bitrate,
      })
      return row
    })
    // Preload-progress window (queue-row tints on native): DERIVED ENGINE-
    // SIDE since 2026-09-14 — the old setPreloadWindow push rode BEFORE this
    // bridge call while setQueue/setQueueAndPlay/refreshQueue reset the
    // engine's stored set AFTER, so the engine permanently ran unsynced and
    // the instant completion hook dropped almost every `done` (the "only one
    // row ever shows preloaded" report). The engine walks the same chain it
    // prefetches (BackgroundAudioCore/PreloadWindow.swift) — no JS push, no
    // ordering to lose. JS-side staleness is bounded by the evict-on-track-
    // change in _onNativeTrackChanged plus the rows' own progress/done/gone
    // events; a row outside the current window never gains a NEW entry.
    return snapshot
  }

  /**
   * A successful Navidrome (re)connect rotates the Subsonic auth params — but
   * the native engine's queue snapshot baked the PREVIOUS token into every
   * row's cover URL, so lock-screen art and any <img> re-request died after a
   * resume/reconnect (the stale-native-cover report). Re-sync the snapshot so
   * every row carries fresh URLs. Web no-op (not engaged, not native); the
   * current track is untouched (no re-load, no re-fetch of audio bytes).
   * Called from syncEngine via a dynamic import (a static one would cycle:
   * syncEngine ← manager is already imported there).
   */
  resyncNativeSnapshotAfterReconnect(): void {
    if (!this.isNative() || !this._nativeTransport?.engaged || !this._initialized) return
    this._scheduleNativeQueueSync()
  }

  private async _nativeLoadPlay(track: Track): Promise<void> {
    const combined = this._qm.getCombinedQueue()
    const activeIndex = get(queue).activeIndex
    if (activeIndex < 0 || activeIndex >= combined.length) return

    const snapshot = this._buildSnapshot(combined)
    // Phase 1: the load path CONSUMES the parked intent instead of writing
    // 0:00 — a scrub issued before this load started must survive it. The
    // intent is spent either way; a consume against another row clears.
    const parked = consumeSeekIntent(this._seekIntent, track.trackId)
    setCurrentTrack(track)
    currentTime.set(parked ? parked.position : 0)

    const ok = await this._nativeTransport!.engage(snapshot, activeIndex, get(loopMode))
    // A superseded engage must not reflect its outcome: a newer load already
    // moved currentTrack, so this request's success/failure is stale.
    if (get(currentTrack)?.trackId !== track.trackId) return
    if (!ok) {
      // The intent is spent with the failed load: the transport dropped any
      // held seek (`_markEngagementFailed`), so keeping the latch would pin
      // the UI at a position no engine will ever honor.
      clearSeekIntent(this._seekIntent)
      setCurrentTrack(null)
      setPlaybackState('stopped')
      return
    }

    const transport = this._nativeTransport!
    setPlaybackState(
      transport.loadFailed || transport.desiredPlaying === false ? 'paused' : transport.reportedState ?? 'playing',
    )
    // setQueue stopped the engine, which also cancelled any armed sleep timer
    // (native `stopPlayback` invalidates the Timer + end-of-track flag). Re-arm
    // the mirror so the sleep intent survives this snapshot (0.2).
    await this._stm.rearmAfterSnapshot()
    // Track is now playing — promote it from auto to user queue
    this._qm.promoteActiveTrack()
    this._qm.replenishAutoQueue()
    // The initial bridge event can promote BEFORE engage marks the transport
    // live. Those store writes cannot schedule a refresh, and the post-engage
    // promotion may now be a no-op. Always sync the settled, promoted snapshot.
    this._scheduleNativeQueueSync()
  }

  /**
   * 1.5 — webview-reload reconciliation. After a reload the native engine
   * keeps playing while the JS stores reset and this transport instance is
   * fresh and disengaged. Recover the engine's current track by trackId
   * (NEVER by `state.index` — E7: the engine's index refers to the last-sent
   * snapshot, which queue mutations may have reindexed): adopt it back into
   * the queue/stores and mark the transport engaged WITHOUT re-sending the
   * snapshot (`setQueue` would restart the engine and kill the live playback).
   * An unknown trackId warns + stops (the UI cannot represent what it cannot
   * identify); a `getState` rejection skips gracefully (the plugin may not be
   * ready yet).
   */
  private async _reconcileNativeReload(): Promise<void> {
    const transport = this._nativeTransport
    if (!transport) return
    const state = await transport.getState().catch(() => null)
    if (!state) return
    const decision = reconcileReload(
      state,
      this._qm.getCombinedQueue(),
      (trackId) => Boolean(this._qm.findTrack(trackId)),
    )
    if (decision.kind === 'resync') {
      transport.adopt(decision.trackId)
      this._onNativeTrackChanged(decision.trackId, state.queueEntryId || undefined)
      currentTime.set(decision.position)
      setPlaybackState('playing')
    } else if (decision.kind === 'stop') {
      console.warn('[native] reload reconcile: engine plays an unknown track, stopping:', state.trackId)
      // The engine is audibly playing here (state.playing was true) and the
      // bridge has no `stop` command — `_stopPlayback` only disengages JS
      // (poll + state), leaving the audio running under a "stopped" UI. Pause
      // first so the unrecoverable audio actually stops.
      await transport.pause().catch(() => {})
      this._stopPlayback()
    }
    // 'idle' — the engine has no audible track; nothing to resync.
  }

  private _onNativeTrackChanged(trackId: string, entryId?: string): void {
    if (this._handlingNativeEnd) return
    trailBridge('event', `jsTrackChanged ${trackId}`)
    // The cycle counter is PER-TRACK: a genuine row CHANGE (different id than
    // the one the counter was counting against) resets it; a same-id event
    // (loop-one restart, replay) must NOT reset, or a pathological same-track
    // restart loop would never reach the bound. The previous id is captured
    // BEFORE the store update below overwrites it.
    const prevTrackedId = get(currentTrack)?.trackId ?? null
    const trackChanged = prevTrackedId !== null && prevTrackedId !== trackId
    // The previous track's preload tint is KEPT (2026-09-15, the "autoplayed
    // songs never show as preloaded, manual skips did" report). The engine
    // announces the OUTGOING row's terminal state (`done` when its bytes are
    // on disk, `gone` otherwise) from playTrack BEFORE the new row's events
    // land, so the store converges on cached-or-empty by itself. The old
    // unconditional evict here raced that terminal event and deleted the
    // entry right after it — hiding rows the user just heard even though
    // their files are cached. Re-entry staleness is covered engine-side: a
    // re-entering window row is re-diffed against the loader cache every
    // sampler tick (a cached row re-announces `done` once).
    const combined = this._qm.getCombinedQueue()
    const beforeIndex = get(queue).activeIndex
    let idx = resolveQueueOccurrence(combined, trackId, beforeIndex, entryId ? { entryId, userLength: get(queue).userQueue.length } : undefined)
    if (idx >= 0 && combined.indexOf(trackId) !== idx) {
      dbgAlways('queue', `native occurrence ${trackId}: history=${combined.indexOf(trackId)} selected=${idx} from=${beforeIndex}`)
    }
    const track = this._qm.findTrack(trackId)
    if (!track) {
      console.warn('[native] trackChanged for unknown track:', trackId)
      return
    }

    if (idx < 0) {
      // The playing track left the combined queue (dropped auto prefix, etc.) — re-adopt it.
      const prevIdx = get(queue).activeIndex
      const prevId = prevIdx >= 0 ? combined[prevIdx] : undefined
      queue.update((q) => {
        const userQueue = [...q.userQueue, trackId]
        const updated = {
          ...q,
          userQueue,
          activeIndex: userQueue.length - 1,
          recentTrackIds: prevId ? inscribeRecent(q.recentTrackIds, prevId, RECENT_LIMIT) : q.recentTrackIds,
        }
        persistQueue('setQueueAndPlay', updated)
        return updated
      })
      idx = get(queue).activeIndex
    } else {
      const prevIdx = get(queue).activeIndex
      const prevId = prevIdx >= 0 && prevIdx !== idx ? combined[prevIdx] : undefined
      if (prevId) {
        this._qm.advanceTo(idx, prevId)
      } else {
        setActiveQueueIndex(idx)
      }
    }

    setCurrentTrack(track)
    // Engine-driven track CHANGE (a different row) = healthy signal: reset
    // the loop-one error-cycle counter. Same-id events skip the reset (the
    // comparison above used the PRE-update current track).
    if (trackChanged) this._resetErrorCycle()
    this._qm.promoteActiveTrack()
    this._qm.replenishAutoQueue()
    // Repeat-all WRAP (2026-11-14). The native engine owns the clock and wraps
    // its own snapshot under loop-all (`nextIndex(after:) → 0`), so the only
    // observable evidence is this last-row → first-row transition. The row it
    // landed on is ALREADY audible, so this is the anchor-preserving shuffle:
    // the pass's first row stays playing and everything after it is reordered.
    if (get(loopMode) === 'all' && isQueueWrap(beforeIndex, idx, combined.length)) {
      this._qm.shuffleUserQueue()
    }
    const after = get(queue)
    dbgAlways('queue', `native transition ${trackId}: ${beforeIndex}→${after.activeIndex} user=${after.userQueue.length} auto=${after.autoQueue.length}`)
  }

  /**
   * Native `ended` → the uniform A4 advance chain. The native engine owns the
   * clock and advances through the snapshot itself (emitting trackChanged per
   * row); `ended` fires only when it exhausts its snapshot. `parkArmed` is
   * always false — end-of-track sleep parks in the engine (E8), never here.
   * `fromError` (retry give-up) skips the park the same way the web chain does.
   */
  private async _onNativeTrackEnded(fromError = false): Promise<void> {
    if (this._handlingNativeEnd) return
    // A surfaced engine cannot start any track, so advancing would just walk
    // the queue into the same failure (the 2026-10-04 "following songs didn't
    // work either" cascade). The restart affordance owns the recovery.
    if (get(engineUnavailable)) {
      dbgDanger('playback', 'native ended while engine unavailable — not advancing')
      return
    }
    // Bridge trail: this handler and `_onNativeTrackChanged` are the two JS
    // reactions to engine events — recording the DECISION (not just the raw
    // event) tells the HUD dump whether the A4 chain itself advanced.
    trailBridge('event', `jsEndHandler fromError=${fromError}`)
    if (fromError) this._bumpErrorCycle()
    // BEFORE the decision: a row whose stream just died offline must not be
    // handed back to the skip as "playable" (it was, under the probe's claim —
    // that is exactly how the 2026-12-12 dump walked six dead rows).
    if (fromError) this._disproveOfflineClaim(get(currentTrack)?.trackId)
    const decision = decideAdvance({
      fromError,
      parkArmed: false,
      loopMode: get(loopMode),
      hasNext: this._hasNextQueued(),
      hasUserQueue: get(queue).userQueue.length > 0,
      errorRestartCycles: this._errorRestartCycles,
    })
    // A natural end is the healthy signal: the cycle counter resets — but
    // ONLY here (not on a same-track success reload, which is the loop-one
    // retry cycle itself and must keep accumulating to reach the bound).
    if (!fromError) this._resetErrorCycle()

    this._handlingNativeEnd = true
    try {
      trailBridge('event', `jsAdvance decision=${decision}`)
      switch (decision) {
        case 'restart': {
          const track = get(currentTrack)
          // 2.7: loop-one restarts only tracks still in the combined queue — a
          // played-out removed row can't re-engage (its index is out of range)
          // and must stop instead of stranding in a stale 'playing' state.
          if (track && this._qm.getCombinedQueue().includes(track.trackId)) {
            await this._loadAndPlay(track)
          } else {
            this._stopPlayback()
          }
          return
        }
        case 'advance': {
          // The SAME confirmed-offline skip every other advance path uses
          // (fg natural end, the user's Next, the bg machine). Without it a
          // retry give-up advanced ONE row and the engine then failed the
          // next stream too — the 2026-12-11 field dump walked a restored
          // 213-row queue one dead stream at a time instead of skipping to a
          // playable row (or stopping when none exists).
          const nextTrack = this._advancePastUnavailable()
          if (nextTrack) await this._loadAndPlay(nextTrack)
          else this._stopPlayback()
          return
        }
        case 'wrap': {
          // The native snapshot exhausted (its own loop-all wrap is handled in
          // `_onNativeTrackChanged`; this is the degraded no-snapshot case) —
          // same repeat-all boundary, same reshuffle rule (2026-11-14).
          if (!this._qm.reshuffleForWrap(get(currentTrack)?.trackId ?? null)) {
            setActiveQueueIndex(0)
          }
          // A new pass is an advance like any other: offline it must start on
          // a playable row, or stop with the one explanation.
          const wrapIndex = this._playableIndexFrom(0)
          const combinedNow = this._qm.getCombinedQueue()
          const track = wrapIndex >= 0 ? this._qm.findTrack(combinedNow[wrapIndex]) : undefined
          if (track) await this._loadAndPlay(track)
          else this._stopPlayback()
          return
        }
        case 'stop':
          this._stopPlayback()
          return
        case 'park':
          return // unreachable natively — parkArmed is always false
      }
    } finally {
      this._handlingNativeEnd = false
    }
  }

  /**
   * A native retry timer fired for the last-engaged track. Track-keyed validity
   * (A5): a stale retry must never re-load a track that left the active slot
   * (e.g. the user skipped away during the backoff window). The transport owns
   * the timer + give-up; this just re-runs the load.
   */
  private async _onNativeRetry(trackId: string): Promise<void> {
    if (get(currentTrack)?.trackId !== trackId) return
    // Offline with no local bytes: reloading the SAME row cannot succeed, so
    // the retry becomes the advance skip instead of one more doomed stream
    // attempt (the dump's 18 identical "writer failed … offline" cycles came
    // from this reload). `_loadAndPlay(next)` re-engages, which resets the
    // transport's retry owner for the new row; a stop disengages it.
    if (this._offlineUnavailable(trackId)) {
      const next = this._advancePastUnavailable()
      if (next) await this._loadAndPlay(next)
      else this._stopPlayback()
      return
    }
    const t = this._qm.findTrack(trackId)
    if (t) await this._loadAndPlay(t)
  }

  // MARK: - Web engine path

  /**
   * Routes a resolved track to the platform-specific load path. The background
   * transport exists only on web; native playback must never inspect it before
   * dispatching to `_loadAndPlay`.
   */
  private async _loadTrack(track: Track): Promise<void> {
    if (!this.isNative() && this._bgTransport?.engaged) {
      await this._loadAndPlayInBg(track)
    } else {
      await this._loadAndPlay(track)
    }
  }

  private async _loadAndPlay(track: Track): Promise<void> {
    if (this.isNative()) {
      await this._nativeLoadPlay(track)
      return
    }

    // The arm is cancelled BEFORE the async resolve (unchanged): a fade that
    // fires while this load is still resolving would advance the queue under it.
    this._webTransport!.cancelNext()
    this._wantsPlay = true

    const { url, refused } = await this._loadSource(track)
    if (refused) {
      this._rearmCrossfadeTarget()
      return
    }
    if (!url) return

    await this._am.ensureWebAudioReady()

    // No EQ work here: eqEngineSync is the one path that applies the EQ, and
    // the web graph starts with the setting it was last given when it is
    // (re)built — a second application per track load was the divergence this
    // replaced.
    this._am.setMasterVolume(get(masterGain))

    this._am.finishCrossfade()
    const el = this._am.activeElement
    // Phase 1: consume the parked intent instead of hard-writing 0:00 — the
    // element cannot take a time before metadata, so the parked position is
    // applied on `loadedmetadata` (a seek dispatched before the source exists
    // resumes at the requested time, not at 0).
    const parked = consumeSeekIntent(this._seekIntent, track.trackId)
    setCurrentTrack(track)
    currentTime.set(parked ? parked.position : 0)
    this._bgTransport!.syncSource(url)
    el.src = url
    if (parked && parked.position > 0) {
      this._applyWebStartPosition(el, parked.position)
    }

    // The end-of-track sleep timer fired during this transition: keep the
    // loaded track parked instead of letting the play() below resume it.
    // The same for a Pause pressed while the source was resolving.
    if (this._stm.consumePendingStop() || !this._wantsPlay) {
      this._webTransport!.parkLoaded(track)
      setPlaybackState('paused')
      this._qm.promoteActiveTrack()
      this._qm.replenishAutoQueue()
      return
    }

    const result = await this._webTransport!.playLoaded(track)
    // NO success reset here: "started then died mid-play" is the same
    // pathological cycle (a truncated stream starts fine and ends early),
    // so a same-track successful start must not clear the count. The reset
    // is the NATURAL END's job (the fromError handlers call _resetErrorCycle).
    if (!result.started) {
      // AbortError = a newer load superseded this one (rapid skip): it owns
      // the outcome — writing stopped here would clobber the new track's
      // currentTrack/playing state.
      if (result.errorName === 'AbortError') return
      // Paused before it started: loaded and waiting. The press that paused it
      // (or a Play since) already wrote the state.
      if (result.errorName === START_PAUSED) {
        this._am.setReplayGainMode(get(settings).replayGainMode ?? 'off')
        this._qm.promoteActiveTrack()
        this._qm.replenishAutoQueue()
        await this._setupNextTrack()
        return
      }
      // Undecodable bytes (NotSupportedError) can never play on this device —
      // stopping the whole queue forever strands playback over a single bad
      // file (and over transient decoder failures under load, which surface
      // identically). Route through the fromError advance chain instead (the
      // park is skipped, like the A5 give-up); the re-entry flag plus the
      // in-chain guard bound it to ONE rescue per chain (a nested second
      // failure stops instead of advancing again, and a rescue never nests).
      // Loop-one needs no flag case: its restart rewinds in place and never
      // re-enters _loadAndPlay, so it terminates by construction.
      if (result.errorName === 'NotSupportedError' && !this._advancingPastUndecodable && !this._handlingEnd) {
        dbgDanger('playback', `undecodable bytes — advancing fromError track=${track.trackId}`)
        this._advancingPastUndecodable = true
        try {
          await this._onTrackEnded(true)
        } finally {
          this._advancingPastUndecodable = false
        }
        return
      }
      // PlaySettleTimeout (synthetic, webTransport's progress-aware watch):
      // the element never settled play() AND showed no buffering/decode
      // progress across consecutive windows — the CI-observed "silent queue
      // at playhead 0" shape. Same BOUNDED rescue as undecodable bytes: one
      // advance through the fromError chain (the flag bounds it; a nested
      // second stall stops instead of skipping again). Auto-advancing past a
      // starved-but-recoverable device is deliberate — the queue stays
      // alive, and a device that cannot start audio stops one track later
      // rather than sitting silent forever with zero feedback.
      if (result.errorName === 'PlaySettleTimeout' && !this._advancingPastUndecodable && !this._handlingEnd) {
        dbgDanger('playback', `play never settled (stalled watch) — advancing fromError track=${track.trackId}`)
        this._advancingPastUndecodable = true
        try {
          await this._onTrackEnded(true)
        } finally {
          this._advancingPastUndecodable = false
        }
        return
      }
      setCurrentTrack(null)
      setPlaybackState('stopped')
      offlineNotice.set(PLAY_REFUSED_NOTICE)
      return
    }
    const audible = await this._confirmAudible()
    // A newer load took over while the context was asked.
    if (get(currentTrack)?.trackId !== track.trackId) return

    // Push the RG mode onto the engine on every web load (parity with the
    // pre-extraction path): the settings subscription's `_initialized` guard
    // skips its startup fire, so without this the engine keeps the 'off'
    // default until the user toggles the mode. playLoaded already applied this
    // track's gain fields; setReplayGainMode re-applies them under the mode.
    this._am.setReplayGainMode(get(settings).replayGainMode ?? 'off')

    // Track is now playing — promote it from auto to user queue
    this._qm.promoteActiveTrack()
    this._qm.replenishAutoQueue()

    // A Pause since then already wrote its state.
    if (this._wantsPlay) {
      if (audible) setPlaybackState('playing')
      else {
        this._am.pause()
        this._playRefused('context not running')
      }
    }

    await this._setupNextTrack()
  }

  /**
   * Re-arms the armed crossfade target after ANY queue mutation. The armed
   * next row may have left the queue or moved (remove/reorder/clear/fill
   * re-rank), and a stale arm crossfades into the REMOVED track at the
   * transition point — the crossfade-end reconcile then RESCUES it back into
   * the user queue, scrambling the order (the removed-song autoplay bug).
   * `_setupNextTrack` recomputes the target from the LIVE queue.
   *
   * Microtask-coalesced (scheduleSync convention): one flow fires several
   * queue writes per burst (advance → advanceTo + promote + replenish), and N
   * concurrent `_setupNextTrack`s would race each other (out-of-order
   * `prepareNext` if cache lookups reorder, plus blob-URL churn) — one re-arm
   * at microtask time reads the FINAL snapshot. Guards are re-checked at fire
   * time (a stop / loop-mode flip mid-tick must cancel the re-arm).
   *
   * Runs even while bg-engaged: `_bgLoad` already arms the fg target mid-bg,
   * and a hidden queue mutation (scan-complete fill re-rank) must not leave it
   * stale for the plain-resume exit — `resumeCrossfadeAfterBgExit` consumes
   * `_nextTrackUrl` as-is on a non-load exit, and the iOS-hidden guard keeps
   * the fg monitor from fading while hidden. Skipped under loop-one (the arm
   * is always cancelled there).
   */
  private _rearmCrossfadeTarget(): void {
    if (this.isNative() || !this._initialized || !get(currentTrack)) return
    if (get(loopMode) === 'one') return
    if (this._rearmPending) return
    this._rearmPending = true
    queueMicrotask(() => {
      this._rearmPending = false
      if (this.isNative() || !this._initialized || !get(currentTrack)) return
      if (get(loopMode) === 'one') return
      void this._setupNextTrack()
    })
  }

  /** The next song may fade in: nothing says this one must end by itself. An
   *  end-of-track sleep parks at the natural end, and loop-one restarts there. */
  private _mayArmNext(): boolean {
    return !this._stm.isEndOfTrackArmed() && get(loopMode) !== 'one'
  }

  private _disarmNext(): void {
    this._armedTargetEntryId = null
    this._webTransport!.cancelNext()
  }

  private async _setupNextTrack(): Promise<void> {
    // The newest call owns the arm: an older one that resolves later must not
    // put its own answer over it.
    const call = ++this._armCall
    if (!this._mayArmNext()) {
      this._disarmNext()
      return
    }
    const combined = this._qm.getCombinedQueue()
    const q = get(queue)
    // Playing-track-aware target (advanceTargetIndex, 2.4 option b): after an
    // active-row removal the row AT activeIndex IS the next row (the playing
    // track left the queue), so `activeIndex + 1` would arm one PAST the
    // highlighted successor — a stale arm that skips it on the fade.
    let nextIdx = advanceTargetIndex(q, combined, get(currentTrack)?.trackId, get(pendingAdvanceTrackId))
    // Offline arm policy (2026-12-07): confirmed offline, the crossfade must
    // arm an AVAILABLE row — arming an undownloaded one starts a fade into a
    // stream that can only fail. While online this is untouched (a missing
    // file is still the retry chain's business).
    // Silent: arming is not a skip, the advance that really skips explains it.
    nextIdx = this._playableIndexFrom(nextIdx, false)
    if (nextIdx >= 0 && nextIdx < combined.length) {
      // The target ID is captured from THIS snapshot — the re-validation below
      // must compare ids, never indices (a removal can slide a different row
      // into the same index).
      const targetId = combined[nextIdx]
      const nextTrack = this._qm.findTrack(targetId)
      const rawUrl = this._resolveUrl(targetId)
      if (rawUrl) {
        // A different song is next now. Its URL takes a moment; until then the
        // old one must not be able to fade in.
        const targetEntryId = entryIdAt(
          combined.slice(0, q.userQueue.length),
          combined.slice(q.userQueue.length),
          nextIdx,
        )
        if (this._armedTargetEntryId !== null && this._armedTargetEntryId !== targetEntryId) this._disarmNext()
        const { url, source } = await resolveSrcInfo(rawUrl, targetId)
        if (call !== this._armCall) return
        // No fade into a stream that cannot open: the natural end advances.
        if (!this._mayArmNext() || (get(confirmedOffline) && source === 'network')) {
          this._disarmNext()
          return
        }
        // Last-write-wins guard: the queue may have moved while the URL
        // resolved (a removal/reorder landed mid-flight). Re-validate the
        // TARGET ID against the live queue — a stale arm must never land late
        // and crossfade into a row that is no longer next. On a mismatch, drop
        // it: the write that moved the queue triggered its own coalesced
        // re-arm, which owns the fresh target.
        const liveQ = get(queue)
        const liveCombined = this._qm.getCombinedQueue()
        const liveTarget = this._playableIndexFrom(
          advanceTargetIndex(liveQ, liveCombined, get(currentTrack)?.trackId, get(pendingAdvanceTrackId)),
          false,
        )
        if (!(liveTarget >= 0 && liveTarget < liveCombined.length && liveCombined[liveTarget] === targetId)) {
          this._disarmNext()
          return
        }
        const rg = computeReplayGainFields(get(settings).replayGainMode ?? 'off', nextTrack)
        // The armed row's occurrence identity, captured from the RE-VALIDATED
        // live snapshot (the same array the transport is armed from) — the
        // reconcile must never resolve a different copy of the same song.
        const liveUserLength = liveQ.userQueue.length
        this._armedTargetEntryId = entryIdAt(
          liveCombined.slice(0, liveUserLength),
          liveCombined.slice(liveUserLength),
          liveTarget,
        )
        // The target duration rides along for the engine's nextTooShort gate
        // (a shorter-than-fade target would end mid-ramp — native parity).
        this._webTransport!.prepareNext(targetId, url, rg, nextTrack?.duration ?? undefined)
      } else {
        // No URL for the next row — disarm (a stale arm could crossfade into
        // an old target at the transition point).
        this._armedTargetEntryId = null
        this._webTransport!.prepareNext(null, null)
      }
    } else {
      this._armedTargetEntryId = null
      this._webTransport!.prepareNext(null, null)
    }
  }

  /**
   * End-of-track sleep park guard (web parity with the native engine's
   * `handleSegmentCompletion` sleep check). When the sleep is armed, the advance
   * decision is consumed here instead of proceeding: the element is paused just
   * below its end (never ended) so any later play — in-app or the bg lock
   * screen — plays the last ~0.05s and the re-fired `ended` drives the natural
   * advance. Runs at the exact moment an advance is decided — no polling cadence
   * or race margin.
   */
  private _parkAtTrackEnd(): boolean {
    if (!this._stm.isEndOfTrackArmed()) return false
    this._stm.parkAtEnd(get(currentTrack)?.trackId ?? '')
    const el = this._am.activeElement
    const dur = get(currentTrack)?.duration ?? 0
    if (dur > 0 && el.currentTime >= dur - 0.5) {
      // Nudge below the end: play() on an ENDED element seeks to the start,
      // which would replay the whole track instead of advancing.
      el.currentTime = Math.min(el.currentTime, dur - 0.05)
    }
    this._am.pause()
    setPlaybackState('paused')
    return true
  }

  private _hasNextQueued(): boolean {
    const q = get(queue)
    const combined = this._qm.getCombinedQueue()
    // Playing-track-aware: after an active-row removal (2.4 option b) the row
    // AT activeIndex is the next playable one — `activeIndex + 1 < length`
    // would wrongly read as "queue ended" and stop/wrap.
    const target = advanceTargetIndex(q, combined, get(currentTrack)?.trackId, get(pendingAdvanceTrackId))
    return target >= 0 && target < combined.length
  }

  /** Uniform end-of-queue stop (A4): the machine's stop{fg} and the fg advance
   *  chain map here. */
  private _stopPlayback(): void {
    clearSeekIntent(this._seekIntent)
    setPlaybackState('stopped')
    setCurrentTrack(null)
    this._webTransport?.cancelNext()
    this._nativeTransport?.disengage()
    if (!this.isNative()) {
      this._am.finishCrossfade()
      // Never `src = ''`: it reads back as the page's address, so Play took it
      // for a song and failed on every press (A29).
      const el = this._am.activeElement
      el.removeAttribute('src')
      el.load()
    }
  }

  private async _onTrackEnded(
    fromError = false,
    opts: { skipPark?: boolean; loopMode?: LoopMode } = {},
  ): Promise<void> {
    if (this._handlingEnd) return
    // Park beats loop-one/loop-all by guard order; error-driven advances skip
    // the park (a dead stream can't play out its end — advancing is correct).
    // User-initiated removal (2.7) also skips it: the user's skip supersedes
    // the end-of-track sleep park, matching the native engine's divergence
    // stop, which cancels its own sleep timer.
    if (!fromError && !opts.skipPark && this._parkAtTrackEnd()) return

    // ONE decideAdvance for the whole chain (A4) — the queue facts are computed
    // BEFORE any mutation. park is unreachable here (handled above).
    if (fromError) this._bumpErrorCycle()
    // Same evidence rule as the native path: a failed stream disproves this
    // row's local-playability claim before the skip chooses the next row.
    if (fromError) this._disproveOfflineClaim(get(currentTrack)?.trackId)
    const decision = decideAdvance({
      fromError,
      parkArmed: false,
      loopMode: opts.loopMode ?? get(loopMode),
      hasNext: this._hasNextQueued(),
      hasUserQueue: get(queue).userQueue.length > 0,
      errorRestartCycles: this._errorRestartCycles,
    })
    if (!fromError) this._resetErrorCycle()

    this._handlingEnd = true
    try {
      switch (decision) {
        case 'restart': {
          const track = get(currentTrack)
          // 2.7: a removed track is unloopable — a played-out row that left the
          // combined queue (active-last-row removal) must STOP, never loop.
          if (track && !this._qm.getCombinedQueue().includes(track.trackId)) {
            this._stopPlayback()
            return
          }
          this._webTransport!.cancelNext()
          this._am.finishCrossfade()
          const el = this._am.activeElement
          el.currentTime = 0
          try { await el.play() } catch { /* user may have paused */ }
          await this._setupNextTrack()
          return
        }
        case 'advance': {
          const nextTrack = this._advancePastUnavailable()
          if (nextTrack) {
            await this._loadAndPlay(nextTrack)
          } else {
            this._stopPlayback()
          }
          return
        }
        case 'wrap': {
          // Repeat-all re-entry (2026-11-14): with the user-queue shuffle on,
          // the WRAP is the boundary that starts a fresh pass order. The write
          // sets the anchor to 0 itself, so the redundant index write is
          // skipped; the row to load is read AFTER it.
          if (!this._qm.reshuffleForWrap(get(currentTrack)?.trackId ?? null)) {
            setActiveQueueIndex(0)
          }
          // A new pass is an advance like any other: offline it must start on
          // a playable row, or stop with the one explanation.
          const wrapIndex = this._playableIndexFrom(0)
          const wrapCombined = this._qm.getCombinedQueue()
          const track = wrapIndex >= 0 ? this._qm.findTrack(wrapCombined[wrapIndex]) : undefined
          if (track) {
            await this._loadAndPlay(track)
          } else {
            this._stopPlayback()
          }
          return
        }
        case 'stop':
          this._stopPlayback()
          return
        case 'park':
          return // unreachable — consumed by _parkAtTrackEnd above
      }
    } finally {
      this._handlingEnd = false
    }
  }

  private _bgFacts(): BgFacts {
    const q = get(queue)
    return {
      currentTrackId: get(currentTrack)?.trackId ?? null,
      parkArmed: this._stm.isEndOfTrackArmed(),
      loopMode: get(loopMode),
      hasNext: q.activeIndex >= 0 && this._hasNextQueued(),
      hasUserQueue: q.userQueue.length > 0,
      duration: get(currentTrack)?.duration ?? 0,
      // The loop-one error-cycle bound rides the same facts snapshot the
      // machine's decideAdvance consults (bg advance decisions are decided
      // inside the machine, not in this manager's handlers).
      errorRestartCycles: this._errorRestartCycles,
    }
  }

  /** Resolves the machine's load decision against the real queue. Mutations
   *  (advance/wrap) run HERE, after the machine decided — the events carried
   *  the pre-mutation facts. */
  private _resolveBgLoad(decision: LoadDecision): Track | null {
    switch (decision) {
      case 'restart':
        return get(currentTrack)
      case 'advance':
        // The fg natural-end rule, applied to the bg machine too: offline, a
        // bg advance must not strand on a row whose bytes are not here.
        return this._advancePastUnavailable()
      case 'wrap': {
        // Same repeat-all boundary as the fg chain — the shuffle decides the
        // new pass's first row before it is resolved (2026-11-14), and the
        // offline skip applies to the new pass like any other advance.
        if (!this._qm.reshuffleForWrap(get(currentTrack)?.trackId ?? null)) {
          setActiveQueueIndex(0)
        }
        const wrapIndex = this._playableIndexFrom(0)
        const wrapCombined = this._qm.getCombinedQueue()
        return wrapIndex >= 0 ? this._qm.findTrack(wrapCombined[wrapIndex]) ?? null : null
      }
      case 'reload':
        // The caller (next/prev/select/play while engaged) resolved the track
        // and recorded it; an in-flight bg load records it before settling.
        return this._pendingBgTrack
    }
  }

  /** `advanceQueue()` plus the confirmed-offline skip — ONE rule for every
   *  advance path (fg natural end, the user's Next, the bg machine).
   *
   *  ONLY a confirmed-offline signal may skip rows, and skipping uses the SAME
   *  advanceQueue the user's Next uses (promotion/cooling/fill semantics
   *  unchanged). Online, a failing row keeps its retry chain. Bounded by the
   *  queue so a queue of undownloaded rows ends in `stop`, never a spin. */
  private _advancePastUnavailable(): Track | null {
    let next = this._qm.advanceQueue()
    if (!next || !get(confirmedOffline)) return next
    // Download OR completed preload — the same rule a manual press resolves
    // through, so the skip never walks past a song the user would have heard.
    // Bounded by the queue the skip is walking (the old fixed 100 stopped a
    // 213-row queue one download short of a playable row). Read ONCE: the
    // loop's own advances are the only writes a skip may make.
    const bound = Math.max(1, this._qm.getCombinedQueue().length)
    let skipped = 0
    // ONE predicate (`playableOfflineIds`) decides every row: the shared set,
    // a failed row withdrawn, and durable evidence outranking that withdrawal.
    while (next && !get(playableOfflineIds).has(next.trackId) && skipped < bound) {
      skipped += 1
      next = this._qm.advanceQueue()
    }
    if (skipped > 0) offlineNotice.set(this._skippedNotice(skipped, next !== null))
    return next
  }

  /** True when the connection is confirmed down AND this row has no local
   *  bytes (download or completed preload). ONE predicate for every refusal
   *  boundary, so the web cache resolve and the native engage cannot disagree
   *  on what "playable now" means. */
  private _offlineUnavailable(trackId: string): boolean {
    return get(confirmedOffline) && !get(playableOfflineIds).has(trackId)
  }

  /** The one explanation for a refused load (press, positional pick). */
  private _noticeNotDownloaded(track: Track): void {
    offlineNotice.set(`${track.title} is not downloaded — connect to play it.`)
  }

  /** The first combined index at/after `index` that can play RIGHT NOW.
   *  Online this is `index` unchanged (a missing file is the retry chain's
   *  business); offline it is the shared `planOfflineAdvance` skip. -1 means
   *  nothing from `index` on is playable, and the caller must stop. */
  private _playableIndexFrom(index: number, explain = true): number {
    if (index < 0 || !get(confirmedOffline)) return index
    const plan = planOfflineAdvance(this._qm.getCombinedQueue(), index, get(playableOfflineIds), true)
    if (explain && plan.skipped > 0) offlineNotice.set(this._skippedNotice(plan.skipped, plan.index >= 0))
    return plan.index
  }

  /** A load attempt FAILED while the connection is confirmed down.
   *
   *  EVIDENCE BEATS EVERY CLAIM (2026-12-12i): the disproof wins over a `ready`
   *  download row, a live `cached` preload and the probe alike, and only a
   *  COMPLETED download clears it (`offlineAvailability.proveLocalPlayability`).
   *  The shared `playableOfflineIds` store already subtracts the disproofs, so
   *  there is ONE predicate — do NOT reintroduce a local precedence list here. */
  private _disproveOfflineClaim(trackId: string | null | undefined): void {
    if (!trackId || !get(confirmedOffline) || get(disprovedOfflineIds).has(trackId)) return
    disproveLocalPlayability(trackId)
    dbgAlways('offline', `local copy unplayable: ${trackId} — withdrawn for this session`)
    // The one explanation, in case nothing else plays: a silent stop after a
    // failed load reads as the app being broken, not as "this song is not here".
    const track = this._qm.findTrack(trackId)
    if (track) this._noticeNotDownloaded(track)
  }

  /** The one honest line for a skip (grammar included), shared by every site. */
  private _skippedNotice(skipped: number, hasNext: boolean): string {
    const song = skipped === 1 ? 'song' : 'songs'
    const verb = skipped === 1 ? 'is' : 'are'
    return hasNext
      ? `Skipped ${skipped} ${song} that ${verb} not downloaded.`
      : `Skipped ${skipped} ${song} not downloaded — nothing left to play offline.`
  }

  private async _handleBgLoad(target: 'fg' | 'bg', decision: LoadDecision): Promise<void> {
    const track = this._resolveBgLoad(decision)
    if (!track) {
      if (target === 'fg') {
        // The exit-ended chain resolved to nothing (queue shrank) — stop.
        this._stopPlayback()
      } else {
        // No track to load — idle in bg-paused (machine bgFailed analog).
        this._bgTransport!.abortBgLoad()
      }
      return
    }
    if (target === 'fg') {
      // The exit path awaits this: the crossfade re-arm runs after the load.
      await this._loadAndPlay(track)
      return
    }
    await this._bgLoad(track)
  }

  private async _bgLoad(track: Track): Promise<void> {
    // Record the in-flight target so an exit-race reload resolves it.
    this._pendingBgTrack = track
    // Cache-first (parity with _loadAndPlay/_setupNextTrack): a preloaded
    // track resolves to its blob URL so the advance plays OFFLINE. The bg
    // element bypasses the HTTP cache's ability to hide a dead connection
    // (a stalled range request fires no 'error'), so a raw-URL load over a
    // dropped connection would hang in 'waiting' forever — exactly the
    // "preloaded song doesn't play when I lose connection" report.
    const url = await resolveSrc(this._resolveUrl(track.trackId), track.trackId)
    if (!url) {
      this._bgTransport!.abortBgLoad()
      return
    }

    // Same guard as _loadAndPlay: an end-of-track sleep that fired mid-transition
    // must not be undone by the bg load's autoplay — and the machine must still
    // settle (abort idles it in bg-paused instead of stranding in handoff).
    if (this._stm.consumePendingStop()) {
      this._bgTransport!.abortBgLoad()
      setPlaybackState('paused')
      this._qm.promoteActiveTrack()
      return
    }

    // The stores reflect the resolved track BEFORE the settle: a settle dropped
    // by a racing lock-screen pause (token bumped) must not leave the UI on the
    // previous track while the element/queue already moved on. The pause's
    // 'paused' write lands after; a dropped settle by an exit re-route is
    // idempotent (the fg load re-sets everything).
    // Phase 1: same consume as _loadAndPlay — the parked position survives the
    // bg load and is applied to the bg element once it can accept a time.
    const parked = consumeSeekIntent(this._seekIntent, track.trackId)
    setCurrentTrack(track)
    currentTime.set(parked ? parked.position : 0)
    if (!this._wantsPlay) {
      // Paused while the source was resolving: load it, play on the next press.
      if (!this._bgTransport!.parkBgLoad(url)) this._am.activeElement.src = url
      if (parked && parked.position > 0) this._applyWebStartPosition(this._bgTransport!.sessionElement, parked.position)
      setPlaybackState('paused')
      this._qm.promoteActiveTrack()
      this._qm.replenishAutoQueue()
      return
    }
    setPlaybackState('playing')

    const started = await this._bgTransport!.startBgLoad(url)
    if (!started) {
      // The load was superseded (newer load, park, or an exit that re-routed
      // the resolution to the fg path) — the machine already decided.
      return
    }
    if (parked && parked.position > 0) {
      this._applyWebStartPosition(this._bgTransport!.sessionElement, parked.position)
    }

    // NO success reset (see _loadAndPlay): a bg load that starts and then
    // dies is the same cycle the bound counts. Natural ends reset.

    this._qm.promoteActiveTrack()
    this._qm.replenishAutoQueue()
    await this._setupNextTrack()
  }

  private async _loadAndPlayInBg(track: Track): Promise<void> {
    const s = get(settings)
    if (s.replayGainMode && s.replayGainMode !== 'off') {
      this._am.applyReplayGain(track.replayGain, track.albumReplayGain)
    } else {
      this._am.applyReplayGain()
    }

    // The queue was already advanced by the caller (next/prev/select/play);
    // the machine's 'reload' decision loads this resolved track.
    this._pendingBgTrack = track
    this._wantsPlay = true
    this._bgTransport!.loadRequest()
  }

  private async _handleCrossfadeEnd(targetId: string | null): Promise<void> {
    if (this._handlingEnd) return
    // An end-of-track sleep park consumes NO arm (the element is paused just
    // below its end), so the armed row's identity must survive it.
    if (this._parkAtTrackEnd()) return
    // Past here the arm is consumed whichever branch handles the fade — hold
    // its occurrence id for the reconcile, then drop it.
    const armedEntryId = this._armedTargetEntryId
    this._armedTargetEntryId = null

    if (get(loopMode) === 'one') {
      const current = get(currentTrack)
      // 2.7 parity with the natural-end restart: a track that left the
      // combined queue (removed mid-fade) must never restart.
      if (current && !this._qm.getCombinedQueue().includes(current.trackId)) {
        this._stopPlayback()
        return
      }
      if (current) {
        await this._loadAndPlay(current)
      }
      return
    }

    this._handlingEnd = true
    try {
      const advanced = this._qm.advanceQueue()

      // Reconcile queue state with the track that is actually playing via
      // crossfade. targetId is null when the arm was cancelled mid-fade — no
      // reconcile (parity with the old `_crossfadeTrackId == null` skip).
      const q = get(queue)
      const result = reconcileCrossfadeTarget({
        targetId,
        // The row the fade actually played, by OCCURRENCE — with duplicates an
        // id alone names a different copy of the same song.
        targetEntryId: armedEntryId,
        userLength: q.userQueue.length,
        combined: this._qm.getCombinedQueue(),
        activeIndex: q.activeIndex,
        userQueue: q.userQueue,
        advanced: advanced !== null,
        loopMode: get(loopMode),
      })
      if (result.kind === 'repoint') {
        setActiveQueueIndex(result.index)
      } else if (result.kind === 'rescue') {
        // Anchor-CHANGING write — deliberately NOT routed through
        // `_mutateQueue`'s id re-anchor (B1 scope boundary).
        queue.update((q) => {
          const updated = { ...q, userQueue: result.userQueue, activeIndex: 0 }
          persistQueue('rescue', updated)
          return updated
        })
      } else if (result.kind === 'wrap') {
        // NOT a user-queue-shuffle wrap site (2026-11-14), on purpose: this
        // branch means the fade played a row while `advanceQueue` found nothing
        // after the pre-fade anchor — the arm outlived a queue edit, not "the
        // last row finished and the pass looped" (no arm can exist past the
        // queue end, so a real end-of-pass fires `ended` → `_onTrackEnded`
        // instead). The audio already plays `targetId` here, so reordering the
        // section under it would compound a state that is already a mismatch.
        setActiveQueueIndex(result.index)
      }

      this._qm.promoteActiveTrack()
      const combined = this._qm.getCombinedQueue()
      const currentId = combined[get(queue).activeIndex]
      if (currentId) {
        const track = this._qm.findTrack(currentId)
        if (track) setCurrentTrack(track)
      }
      await this._setupNextTrack()
    } finally {
      this._handlingEnd = false
    }
  }

  /**
   * A press on a song OUTSIDE the queue (library, album, artist, detail modal)
   * — D1: start THAT song, never jump to an old copy of it.
   *
   * The old path did `combined.indexOf(trackId)` and teleported to the first
   * copy: pressing a song that sat in the played pile (or in the suggestion
   * tail) jumped backwards without queuing the press. Now the press appends a
   * new user occurrence at the tail, anchors it and loads it; an id that is
   * already the AUDIBLE row is a resume/restart of that row (no clone).
   */
  async playTrackById(trackId: string): Promise<void> {
    this._stm.clearPendingStop()
    const track = this._qm.findTrack(trackId)
    if (!track) return

    const q = get(queue)
    const combined = this._qm.getCombinedQueue()
    const activeId = q.activeIndex >= 0 && q.activeIndex < combined.length ? combined[q.activeIndex] : undefined
    if (activeId === trackId) {
      await this.playTrackAt(q.activeIndex)
      return
    }
    // BEFORE the queue write: a refused press must not move the anchor onto a
    // row it is not going to play. The availability check is platform-NEUTRAL
    // (native cannot refuse a stream itself, so the same rule runs before any
    // engage); the web-only cache resolve below is the narrower "the set says
    // playable but the bytes are gone" case. Gated on the offline signal so an
    // online press does no extra work (the load resolves once, as before).
    if (this._offlineUnavailable(track.trackId)) {
      this._noticeNotDownloaded(track)
      return
    }
    if (get(confirmedOffline) && !this.isNative() && (await this._loadSource(track)).refused) return
    this._qm.selectTrack(trackId)
    await this._loadTrack(track)
  }

  /**
   * The resolved source for one web load, plus whether it must be REFUSED.
   *
   * `refused` means: the connection is confirmed down and the only source is
   * the network stream, so loading it would replace the song that IS playing
   * with one that can only fail. The caller keeps the current playback, and the
   * user gets one explanation. Resuming the audible row is never refused, and
   * while online nothing is refusable — a missing file is the retry chain's
   * business. Native resolves its own durable files and never asks.
   */
  private async _loadSource(track: Track): Promise<{ url: string; refused: boolean }> {
    const rawUrl = this._resolveUrl(track.trackId)
    if (!rawUrl) return { url: '', refused: false }
    const resolved = await resolveSrcInfo(rawUrl, track.trackId)
    const refused =
      get(confirmedOffline) &&
      resolved.source === 'network' &&
      get(currentTrack)?.trackId !== track.trackId
    if (refused) offlineNotice.set(`${track.title} is not downloaded — connect to play it.`)
    return { url: resolved.url, refused }
  }

  async playTrackAt(index: number): Promise<void> {
    this._stm.clearPendingStop()
    const combined = this._qm.getCombinedQueue()
    if (index < 0 || index >= combined.length) return

    // A forward/backward jump makes the current track leave the active slot —
    // mark it so it cools down like any other heard track (same-index replays
    // and plain resumes stay unmarked).
    const prevIdx = get(queue).activeIndex
    // Picking a row is the user CHOOSING a position (the queue-row tap), so a
    // hand-dragged auto tail ends with it and the next fill re-derives from the
    // live filter+sort — the same rule as a library press, through the last
    // anchor-moving path that used to keep a stale hand order (2026-10-24e).
    // A positional pick is a press like any other: offline, refuse a row with no
    // local bytes BEFORE anything is written (no anchor move, no hand-order
    // end) — on BOTH platforms, because a native engage would just fail and
    // then walk the queue. A same-index pick is a resume and is never refused.
    if (prevIdx !== index) {
      const picked = this._qm.findTrack(combined[index])
      if (picked && this._offlineUnavailable(picked.trackId)) {
        this._noticeNotDownloaded(picked)
        return
      }
      if (picked && get(confirmedOffline) && !this.isNative() && (await this._loadSource(picked)).refused) return
    }
    // A resume of the AUDIBLE row is normally exempt (A19) — but a row this
    // session already proved unplayable offline must say so instead of
    // re-engaging a stream that can only fail again (the 2026-12-12 dump: the
    // user's own resume walked four more dead rows into silence).
    if (prevIdx === index && this._offlineUnavailable(combined[index])) {
      const dead = this._qm.findTrack(combined[index])
      if (dead) this._noticeNotDownloaded(dead)
      setPlaybackState('paused')
      return
    }
    // A same-index replay is a resume of the current row: nothing to re-derive.
    if (prevIdx !== index) this._qm.endHandOrder()
    if (prevIdx >= 0 && prevIdx !== index) {
      const prevId = combined[prevIdx]
      if (prevId) {
        this._qm.advanceTo(index, prevId)
      } else {
        setActiveQueueIndex(index)
      }
    } else {
      setActiveQueueIndex(index)
    }
    // A positional pick supersedes an in-flight skip (D10): the anchor is now
    // THIS row, so a Next press advances past it instead of replaying it.
    pendingAdvanceTrackId.set(combined[index] ?? null)
    const track = this._qm.findTrack(combined[index])
    if (track) {
      await this._loadTrack(track)
    }
  }

  async play(): Promise<void> {
    this._stm.clearPendingStop()
    if (this.isNative()) {
      if (get(currentTrack) && this._nativeTransport?.engaged) {
        const transport = this._nativeTransport
        const delivered = await transport.play().then(() => true, () => false)
        // A Pause pressed while the command was under way is the newer press.
        if (transport.desiredPlaying === false) return
        // 2026-11-17: a SURFACED engine may still be unable to start — that is
        // what surfaced it, and the explicit Play only re-opens its ladder. Do
        // not claim playback: the engine's own report owns the truth, also
        // before it surfaces (E15).
        if (!delivered) setPlaybackState('paused')
        else if (!get(engineUnavailable)) setPlaybackState(transport.reportedState ?? 'playing')
      } else {
        await this._playFirstInQueue()
      }
      return
    }

    this._wantsPlay = true
    // Lock-screen/app play while bg-engaged (also consumes a bg park — the
    // machine resumes the parked tail). Never touches the fg elements.
    const bg = this._bgTransport
    if (bg?.engaged) {
      bg.mediaPlay()
      setPlaybackState('playing')
      return
    }

    const pauseGeneration = this._foregroundPauseGeneration
    await this._am.ensureWebAudioReady()
    if (pauseGeneration !== this._foregroundPauseGeneration) return

    // A previous end-of-track park left the element paused just below its end
    // (never ended), so plain play() continues the tail and the re-fired
    // `ended` advances. clearPendingStop() above already cleared the park state.
    const el = this._am.activeElement
    const track = get(currentTrack)
    if (!track || !el.src) {
      await this._playFirstInQueue()
      return
    }
    if (el.error) {
      await this._reloadCurrent(track)
      return
    }
    try {
      await el.play()
    } catch (err) {
      // Superseded by a Pause or a newer load: that one owns the outcome.
      const name = err instanceof Error ? err.name : ''
      if (name === 'AbortError' || pauseGeneration !== this._foregroundPauseGeneration) return
      if (name === 'NotSupportedError') await this._reloadCurrent(track)
      else this._playRefused(name)
      return
    }
    const audible = await this._confirmAudible()
    if (pauseGeneration !== this._foregroundPauseGeneration) return
    if (audible) {
      setPlaybackState('playing')
      return
    }
    this._am.pause()
    this._playRefused('context not running')
  }

  /** The phone may be locked while the context is asked. The background element
   *  then carries the sound, and it does not use the context at all. */
  private async _confirmAudible(): Promise<boolean> {
    return (await this._am.confirmAudible()) || this._bgTransport?.engaged === true
  }

  /** The element lost its source (network, decoder): Play loads it again and
   *  goes on where it stopped. */
  private async _reloadCurrent(track: Track): Promise<void> {
    latchSeekIntent(this._seekIntent, track.trackId, get(currentTime))
    await this._loadAndPlay(track)
  }

  /** A press that led to no sound says so, and the button offers Play again. */
  private _playRefused(reason: string): void {
    dbgDanger('playback', `play refused: ${reason}`)
    setPlaybackState('paused')
    offlineNotice.set(PLAY_REFUSED_NOTICE)
  }

  pause(): void {
    if (this.isNative()) {
      this._nativeTransport?.pause().catch(() => {})
      setPlaybackState('paused')
      return
    }
    ++this._foregroundPauseGeneration
    this._wantsPlay = false
    this._webTransport?.cancelPending()
    // The engaged-pause filter: while bg-engaged the AUDIBLE element is the bg
    // element (via the machine) — pausing the fg element would silently fail
    // to stop background audio, and a swap-settle fg pause must never write
    // 'paused' while bg audio is playing.
    const bg = this._bgTransport
    if (bg?.engaged) {
      bg.mediaPause()
      setPlaybackState('paused')
      return
    }
    this._am.pause()
    setPlaybackState('paused')
  }

  togglePlayPause(): void {
    const state = get(playbackState)
    if (state === 'playing' || state === 'buffering') {
      this.pause()
    } else {
      this.play()
    }
  }

  /**
   * The user removed a row from the queue. When that row was the PLAYING
   * track, playback skips to the next row NOW — the 2.4 decision applied
   * consistently on both platforms (2.7). Native is engine-driven: the 1.4
   * divergence branch of `refreshQueue` emits `ended` and the manager's A4
   * chain advances (even under loop-one the engage targets `activeIndex`,
   * which post-removal IS the next row). Web mirrors that here: the same A4
   * chain runs immediately, with the park skipped (the skip supersedes the
   * end-of-track sleep park, like the engine's divergence stop cancels its
   * timer) and loop-one disabled — a removed track is unloopable and must
   * never restart.
   *
   * No successor (the removed row was the active LAST one, or the queue
   * emptied): the native sync guard bails on the out-of-range index, so the
   * engine plays the track out and the natural-end chain stops/wraps. Mirror
   * that exactly instead of cutting the audio — parity, not a second policy.
   *
   * `removedWasActive` (2026-10-21c, occurrence identity): with duplicates an
   * id-equality test is NOT enough — removing a copy of the playing song while
   * the audible occurrence stays queued used to skip playback. The caller
   * knows the row it removed (it holds that row's combined index), so it
   * states whether that row was the active one; the id check stays as the
   * second, cheap guard for callers that omitted the fact.
   */
  async handleQueueRowRemoved(removedId: string, removedWasActive = true): Promise<void> {
    if (this.isNative()) return // native: engine-driven skip (1.4)
    if (!removedWasActive) return
    if (removedId !== get(currentTrack)?.trackId) return
    // No successor → let it play out (native parity, see above).
    if (!this._hasNextQueued()) return
    this._stm.clearPendingStop()
    await this._onTrackEnded(false, { skipPark: true, loopMode: 'none' })
  }

  /**
   * Manual Next. It advances one row when one exists; at the TAIL it obeys the
   * D8 table instead of doing nothing (the as-built behavior — a dead button):
   *   loop-one  → restart the song,
   *   loop-all  → wrap to `userQueue[0]` (the declared repeat-all meaning),
   *   loop-none → stop playback.
   * With the auto queue ON and anything matching, D6 keeps the tail full, so
   * the tail cases are reached only when auto is off or nothing matches —
   * which is exactly why auto-off must behave like "the filter matches nothing".
   * Manual Next stays a separate path from the natural-end chain (no park, no
   * error cycle): the user pressed a button.
   */
  async next(): Promise<void> {
    this._stm.clearPendingStop()
    const combined = this._qm.getCombinedQueue()
    const q = get(queue)
    const playingId = get(currentTrack)?.trackId
    let nextIndex = advanceTargetIndex(q, combined, playingId, get(pendingAdvanceTrackId))
    // The user's Next follows the same confirmed-offline skip as the natural
    // chain (2026-12-07): pressing Next must not strand playback on a row whose
    // bytes are not on this device. Online, the retry chain still owns misses.
    nextIndex = this._playableIndexFrom(nextIndex)
    if (nextIndex >= 0 && nextIndex < combined.length) {
      const currentId = q.activeIndex >= 0 && q.activeIndex < combined.length ? combined[q.activeIndex] : undefined
      // Never pre-mark the next row (it's about to play) — after an active-row
      // removal the leaving track is the removed PLAYING track instead.
      this._qm.advanceTo(nextIndex, (playingId ?? currentId) ?? undefined)

      const track = this._qm.findTrack(combined[nextIndex])
      if (track) {
        await this._loadTrack(track)
      }
      return
    }

    const mode = get(loopMode)
    if (mode === 'one') {
      this.seek(0)
      return
    }
    if (mode === 'all') {
      // The tail's Next IS the repeat-all boundary, so it reshuffles like a
      // natural wrap (2026-11-14): one rule — "each new pass is a fresh order"
      // — instead of a Next-only exception the user cannot predict.
      if (!this._qm.reshuffleForWrap(playingId ?? null)) setActiveQueueIndex(0)
      // A new pass is an advance like any other: offline it must start on a
      // playable row, or stop with the one explanation.
      const wrapIndex = this._playableIndexFrom(0)
      const combinedNow = this._qm.getCombinedQueue()
      const first = wrapIndex >= 0 ? combinedNow[wrapIndex] : undefined
      const track = first ? this._qm.findTrack(first) : undefined
      if (track) {
        await this._loadTrack(track)
      } else {
        this._stopPlayback()
      }
      return
    }
    this._stopPlayback()
  }

  async prev(): Promise<void> {
    this._stm.clearPendingStop()
    const q = get(queue)

    // Native parity: restart the current track if more than a few seconds in.
    if (get(currentTime) > 3) {
      this.seek(0)
      return
    }

    const combined = this._qm.getCombinedQueue()
    const currentId = q.activeIndex >= 0 ? combined[q.activeIndex] : undefined
    let prevIndex = q.activeIndex - 1
    // Offline, Previous walks back to the nearest DOWNLOADED row (the same
    // rule Next uses forward, so a press never lands on a stream that cannot
    // load). Nothing available → a no-op like the first row.
    if (prevIndex >= 0 && get(confirmedOffline)) {
      let skipped = 0
      // Bounded by the LIVE queue length (the forward skip's rule): a fixed
      // 100 stopped a long restored queue short of the nearest playable row,
      // which is exactly when the user hears the wrong song.
      const bound = combined.length
      while (prevIndex >= 0 && !get(playableOfflineIds).has(combined[prevIndex]) && skipped < bound) {
        skipped += 1
        prevIndex -= 1
      }
      if (skipped > 0) {
        offlineNotice.set(
          prevIndex >= 0
            ? this._skippedNotice(skipped, true)
            : `Skipped ${skipped} song${skipped === 1 ? ' is' : 's are'} not downloaded — nothing before this one plays offline.`,
        )
      }
    }
    if (prevIndex >= 0) {
      this._qm.advanceTo(prevIndex, currentId ?? undefined)
      const track = this._qm.findTrack(combined[prevIndex])
      if (track) {
        await this._loadTrack(track)
      }
      return
    }

    // D8: Previous at the FIRST row is a NO-OP in every loop mode. The
    // as-built split (restart under none, wrap to the last row under all) was
    // judged too inconsistent to promise: the same press meant "start this
    // over" or "jump to the end" depending on a setting the user is not
    // looking at. The >3 s restart above is the only restart Previous offers.
  }

  seek(time: number, opts: { live?: boolean } = {}): void {
    this._stm.clearPendingStop()
    if (this.isNative()) {
      const track = get(currentTrack)
      const metaDur = track?.duration || time
      const clamped = Math.min(time, metaDur)
      // Phase 1 (2026-10-07): the transport can only deliver a seek to the row
      // it is engaged on — during a load/engage it is still on the OUTGOING
      // row, and forwarding there seeks the wrong track. Whenever the row
      // cannot take the position yet, park the intent: the transport replays
      // it once an engage settles onto that row (nativeTransport._pendingSeek)
      // and the load paths consume the same latch for the JS clock. A
      // deliverable seek is NOT latched — a later fresh play of the same row
      // must still start at 0.
      const deliverable = !!track && this._nativeTransport?.engaged === true && this._nativeTransport.lastTrackId === track.trackId
      if (track && !deliverable) latchSeekIntent(this._seekIntent, track.trackId, clamped)
      // Scrub cadence (2026-09-12): the SeekBar emits onSeek per pointermove;
      // a native engine seek is cancel + re-open + re-schedule, so per-event
      // firing stacked re-schedules and the playhead lagged the thumb (worse
      // the longer the drag was held). Held drags (live) pass through on a
      // ≥150 ms cadence; press/release/keyboard/programmatic always emit AND
      // re-arm the cadence so the next drag's first sample is never gated.
      if (opts.live) {
        if (shouldEmitSeek(this._seekThrottle, this._nowFn())) {
          this._nativeTransport?.seek(clamped, track?.trackId ?? null).catch(() => {})
        }
      } else {
        resetSeekThrottle(this._seekThrottle)
        this._nativeTransport?.seek(clamped, track?.trackId ?? null).catch(() => {})
      }
      currentTime.set(clamped)
      return
    }
    const el = this._bgTransport!.sessionElement
    const track = get(currentTrack)
    const metaDur = (track?.duration) || time
    const clamped = Math.min(time, metaDur)
    if (!el.src) {
      // Phase 1: no source to seek yet — park the intent and start the load;
      // the load path consumes it and applies the position once the element
      // has metadata. The old shape called play() and DROPPED the time; the
      // thumb/time label must still follow the user (the store write is the
      // same one the loaded branches do below).
      if (track) {
        latchSeekIntent(this._seekIntent, track.trackId, clamped)
      }
      currentTime.set(clamped)
      this.play()
      return
    }
    // User scrubbing owns the transition state (A12): the engine latches the
    // crossfade suppression when the position lands in the window and collapses
    // any in-flight fade. Live drag samples pass through the SAME cadence as
    // native (A23 — each markUserSeeked collapse + latch is real work, and a
    // mid-window drag re-armed the monitor per event); press/release/keyboard
    // always emit AND re-arm. BG-engaged seeks drive the bg element — no fg
    // fade machinery applies there, so they stay unthrottled (the element is
    // cheap and there is nothing to collapse).
    if (!this._bgTransport!.engaged) {
      if (opts.live) {
        if (shouldEmitSeek(this._seekThrottle, this._nowFn())) {
          this._am.markUserSeeked(clamped)
          el.currentTime = clamped
        }
      } else {
        resetSeekThrottle(this._seekThrottle)
        this._am.markUserSeeked(clamped)
        el.currentTime = clamped
      }
      // The thumb/time label follow the pointer regardless of the gate.
      currentTime.set(clamped)
      return
    }
    el.currentTime = clamped
    currentTime.set(clamped)
  }

  /**
   * Phase 1: apply a parked web position once the media element can accept
   * one. Before metadata a `currentTime` write is dropped (and throws in some
   * engines), so a fresh source waits for the one-shot `loadedmetadata`.
   */
  private _applyWebStartPosition(el: HTMLAudioElement, position: number): void {
    const apply = (): void => {
      el.currentTime = position
    }
    if (el.readyState >= 1) {
      apply()
      return
    }
    const onLoadedMetadata = (): void => {
      el.removeEventListener('loadedmetadata', onLoadedMetadata)
      apply()
    }
    el.addEventListener('loadedmetadata', onLoadedMetadata)
  }

  private async _playFirstInQueue(): Promise<void> {
    if (get(queue).activeIndex >= 0) {
      await this.playTrackAt(get(queue).activeIndex)
      return
    }
    const combined = this._qm.getCombinedQueue()
    if (combined.length > 0) {
      setActiveQueueIndex(0)
      await this.playTrackAt(0)
    }
  }

  destroy(): void {
    if (this._ruleChangeTimer) {
      clearTimeout(this._ruleChangeTimer)
      this._ruleChangeTimer = null
    }
    this._rearmPending = false
    this._armedTargetEntryId = null
    for (const unsubscribe of this._unsubscribers) unsubscribe()
    this._unsubscribers = []
    if (this.isNative()) {
      void this._nativeTransport?.destroy()
      return
    }
    this._webTransport?.destroy()
    this._bgTransport?.teardown()
    teardownPreloader()
  }
}

export const playbackManager = new PlaybackManager()
