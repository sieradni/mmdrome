/**
 * NativeTransport (TODO 1.0 Step 4) — the native iOS adapter over the
 * `BackgroundAudio` plugin bridge. A SIBLING of WebBgTransport, NOT a
 * `PlaybackTransport`: that contract is element-shaped
 * (`playLoaded`/`prepareNext`/`playbackElement`); the native engine is
 * command/event-shaped (it owns the clock and emits trackChanged/ended/error).
 *
 * The transport owns (A6 boundary — it NEVER touches the queue, stores, or
 * sleep timer):
 *  - the plugin listeners (`init` via the injected client — the client is
 *    `nativeEngine`, which satisfies the interface structurally);
 *  - the position poll: enabled while ENGAGED, stopped on disengage/destroy
 *    (parity-plus over the old always-on poll — no bridge chatter at rest);
 *  - `engage` (setQueue + playTrackAt + engaged flag) with THREE guards:
 *    the **fail-fast** check (1.6 — an empty active url rejects before any
 *    plugin call; no more fake 'playing' over a dead engine), the
 *    **stale-settle guard** (an engagement generation bumped by
 *    disengage/destroy drops a settle that lands after a stop) and the
 *    **serialization** (the pre-existing interleave race — two rapid engages
 *    used to emit setQueue(A)→setQueue(B)→playTrackAt(B)→playTrackAt(A),
 *    leaving the engine on queue B at index A; engages now run one cycle at
 *    a time with a pending-latest slot — queued requests supersede each
 *    other, the cycle drains at most one survivor per completed engage);   *  - the retry machine: `RetryPolicy` native `{maxAttempts: 2,
   *    baseDelayMs: 1000}` (1s/2s; bounded — a failed reload keeps the
   *    backoff, unlike the old 1s-forever; the reload engage no longer
   *    resets the counter — 2026-09-19),
 *    track-keyed validity, superseded timers cancelled, give-up →
 *    `onTrackEnded({kind:'natural', fromError:true})` (the manager's A4 chain
 *    advances); the timer + validity live HERE, the reload action resolves
 *    manager-side via `onRetry(trackId)` (the manager re-engages; a bridge rejection there → engage() false, a (d) recovery decision);
 *  - the seek-retry memory (1.7): `seek` remembers {trackId, position}; a
 *    retry's reload engage of the SAME track re-issues the seek after
 *    playTrackAt resolves (the Swift `loadAndStart` wipes positionBias);
 *    consumed on re-apply, cleared on disengage/give-up. The re-apply
 *    condition requires an ACTIVE retry for that track — a plain re-engage
 *    (loop-one restart, user replay) never re-seeks;
 *  - the PENDING SEEK (2026-10-07, Phase 1 of the seek-intent plan): a seek
 *    that cannot be delivered when issued — an engage cycle is being applied
 *    (the engine is still on the OUTGOING row) or the engine is engaged on a
 *    different row — is parked row-scoped, latest-wins, and replayed once an
 *    engage settles onto ITS row. The old shape forwarded it immediately and
 *    it either positioned the outgoing row or was wiped by the incoming
 *    `loadAndStart`. Cleared on disengage/destroy/engage failure;
 *  - `scheduleSync(factory)` — the queue-tail refresh with microtask
 *    coalescing: same-task bursts collapse to ONE refreshQueue call; the
 *    factory is evaluated AT FIRE TIME (lazy → always the final snapshot) and
 *    `null` skips the refresh. Re-checks `engaged` at fire time so a
 *    disengage mid-tick never refreshes; the refresh AWAITS any in-flight
 *    engage cycle so a tail write can never interleave setQueue/playTrackAt;
 *  - the command pass-throughs (play/pause/seek/setLoopMode).
 *
 * Policy events (wired by the manager in (d)):
 *  - `onTrackChanged(trackId)` — the manager re-anchors the queue by trackId
 *    (B1);
 *  - `onTrackEnded` — natural (engine `ended`) or fromError (retry give-up) —
 *    the manager runs the A4 advance chain (fromError skips the sleep park);
 *  - `onRetry(trackId)` — a retry timer fired for the last-engaged track; the
 *    manager re-loads it (track-keyed validity check manager-side too);
 *  - `onPlaybackState('playing'|'paused')` — from playbackStateChanged;
 *  - `onTick(position)` — the 250 ms poll for the UI clock.
 *
 * Structural types (no nativePlugin import — the suites run under plain
 * node): `NativeLoopMode`/`NativeSnapshotTrack`/`NativePollState` are
 * minimal shapes the real plugin types satisfy; method-style declarations for
 * TS bivariance (see WebTransportEngine) make the real `nativeEngine`
 * assignable to `NativeEngineClient` (pinned by tests/nativePluginShape.test.ts).
 */

import { RetryPolicy, type RetryDecision, type RetryPolicyConfig } from './retryPolicy'
import { trailBridge, type StreamEpochTrailEvent } from './nativeBridgeTrail'
import type { TransportEndedEvent } from './types'

export type NativeLoopMode = 'none' | 'one' | 'all'

/** Minimal snapshot row — the full NativeTrackSnapshot satisfies it. */
export interface NativeSnapshotTrack {
  index: number
  trackId: string
  queueEntryId?: string
  url: string
}

/** The engine-state surface the poll handler reads (NativeEngineState satisfies it). */
export interface NativePollState {
  trackId: string
  queueEntryId?: string
  position: number
  playing: boolean
}

export interface NativeRefreshPayload {
  tracks: NativeSnapshotTrack[]
  activeIndex: number
}

/** The plugin surface the transport drives (BackgroundAudioPlugin satisfies it). */
export interface NativePluginClient {
  setQueue(options: { tracks: NativeSnapshotTrack[]; activeIndex: number; loopMode: NativeLoopMode }): Promise<void>
  setQueueAndPlay?(options: {
    tracks: NativeSnapshotTrack[]
    activeIndex: number
    loopMode: NativeLoopMode
    autoPlay?: boolean
  }): Promise<void>
  refreshQueue(options: { tracks: NativeSnapshotTrack[]; activeIndex: number }): Promise<void>
  playTrackAt(options: { index: number; autoPlay: boolean }): Promise<void>
  play(): Promise<void>
  pause(): Promise<void>
  seek(options: { position: number }): Promise<void>
  setLoopMode(options: { loopMode: NativeLoopMode }): Promise<void>
  getState(): Promise<NativePollState>
}

/** The client wrapper surface — the real `nativeEngine` satisfies it. */
export interface NativeEngineClient {
  init(callbacks: {
  onTrackChanged(trackId: string, queueEntryId?: string): void
  onPlaybackStateChanged(playing: boolean, desiredPlaying?: boolean, waiting?: boolean): void
  onQueueEnded(): void
  onError(message: string, recovery?: 'stop'): void
  /** Seek-epoch lifecycle (Phase 2, 2026-10-07) — telemetry only, forwarded
   *  verbatim. Optional so a client without the event still satisfies the
   *  contract. */
  onStreamEpoch?(event: StreamEpochTrailEvent): void
    onEngineUnavailable?(): void
    onEngineRecovered?(): void
  }): Promise<void>
  setPositionPolling(enabled: boolean, handler: (state: NativePollState) => void): void
  plugin(): NativePluginClient
  destroy(): Promise<void>
}

export interface NativeTransportTimers {
  schedule(delayMs: number, fn: () => void): () => void
}

const defaultTimers: NativeTransportTimers = {
  schedule: (delayMs, fn) => {
    const id = setTimeout(fn, delayMs)
    return () => clearTimeout(id)
  },
}

const NATIVE_RETRY: RetryPolicyConfig = { maxAttempts: 2, baseDelayMs: 1000 }

/** `buffering` = silent now, but the engine goes on by itself. */
export type NativePlaybackState = 'playing' | 'buffering' | 'paused'

interface EngageRequest {
  snapshot: NativeSnapshotTrack[]
  activeIndex: number
  loopMode: NativeLoopMode
  /** False once the user paused while this request was still queued (A28). */
  autoPlay: boolean
  /** Resolves the CALLER's promise with this request's own outcome (see engage). */
  resolve: (ok: boolean) => void
}

function deferred(): { promise: Promise<boolean>; resolve: (ok: boolean) => void } {
  let resolve!: (ok: boolean) => void
  const promise = new Promise<boolean>((r) => {
    resolve = r
  })
  return { promise, resolve }
}

interface SeekMemory {
  trackId: string
  position: number
}

/** A seek that could not be delivered when issued: replayed once an engage
 *  settles onto its row (see `_replayPendingSeek`). */
interface PendingSeek {
  trackId: string
  position: number
}

export class NativeTransport {
  private readonly _client: NativeEngineClient
  private readonly _timers: NativeTransportTimers
  private readonly _retry = new RetryPolicy(NATIVE_RETRY)
  private _engaged = false
  private _syncScheduled = false
  private _syncFactory: (() => NativeRefreshPayload | null) | null = null
  /** Bumped by disengage/destroy — a stale engage settle must never re-engage. */
  private _engagement = 0
  private _lastTrackId: string | null = null
  private _failedTracks = new Set<string>()
  private _loadFailed = false
  // User intent survives rendering-only buffering/teardown notifications.
  // Legacy builds have no intent field, so local commands still own it.
  private _desiredPlaying = true
  private _retryRevision = 0
  get loadFailed(): boolean { return this._loadFailed }
  /** False after a Pause no newer Play or load has replaced. */
  get desiredPlaying(): boolean { return this._desiredPlaying }
  /** What the engine last said about the CURRENT command, null until it did.
   *  A settled command is not proof of sound: the engine may have been refused
   *  the audio session (A27). */
  private _reportedState: NativePlaybackState | null = null
  get reportedState(): NativePlaybackState | null { return this._reportedState }

  private _retryTrackId: string | null = null
  private _retryCancel: (() => void) | null = null
  private _seekMemory: SeekMemory | null = null
  private _pendingSeek: PendingSeek | null = null
  private _engageCycle: Promise<boolean> | null = null
  private _pendingEngage: EngageRequest | null = null

  onTrackChanged: ((trackId: string, queueEntryId?: string) => void) | null = null
  /** Seek-epoch lifecycle (Phase 2): forwarded from the engine's event. */
  onStreamEpoch: ((event: StreamEpochTrailEvent) => void) | null = null
  onTrackEnded: ((event: TransportEndedEvent) => void) | null = null
  onPlaybackState: ((state: NativePlaybackState) => void) | null = null
  onRetry: ((trackId: string) => void) | null = null
  onTick: ((position: number) => void) | null = null
  /** The native recovery ladder surfaced (engine unavailable): the manager
   *  must stop advancing the queue and show a restart affordance. */
  onEngineUnavailable: (() => void) | null = null
  /** The engine became healthy again: clear the affordance. */
  onEngineRecovered: (() => void) | null = null
  /** The retry CIRCUIT opened: three distinct rows failed to load with no
   *  confirmed playback. The transport stops advancing (a shared outage must
   *  not walk the queue), so the manager owns the ONE line that explains the
   *  silent pause (2026-12-12 review). */
  onGiveUpCircuit: (() => void) | null = null

  /**
   * CONFIRMED-offline gate (2026-12-12). A stream failure on a device with no
   * network cannot be fixed by waiting: the retry ladder's 1 s + 2 s backoff
   * exists for a transient blip on a live link, and offline it only delays the
   * skip that should happen now. Injected (not imported) so the transport stays
   * free of the network store and its suites stay Node-only.
   */
  private readonly _isOffline: () => boolean

  constructor(
    client: NativeEngineClient,
    timers: NativeTransportTimers = defaultTimers,
    opts: { isOffline?: () => boolean } = {},
  ) {
    this._client = client
    this._timers = timers
    this._isOffline = opts.isOffline ?? (() => false)
  }

  /** True while a queue snapshot is live in the engine (the `_hasNativeEngaged` analog). */
  get engaged(): boolean {
    return this._engaged
  }

  /** The current load target (null when disengaged). Set before bridge
   *  commands so early errors have a row identity. Seek delivery additionally
   *  requires an engaged transport with no engage cycle in flight. */
  get lastTrackId(): string | null {
    return this._lastTrackId
  }

  async init(): Promise<void> {
    await this._client.init({
      onTrackChanged: (trackId, entryId) => {
        // Engine-truth: while engaged, trackChanged is the authoritative last
        // track for retry validity and seek-memory targeting. Gated on
        // `_engaged` so a stray event after a stop can't resurrect state.
        if (this._engaged) this._lastTrackId = trackId
        this.onTrackChanged?.(trackId, entryId)
      },
      onPlaybackStateChanged: (playing, desiredPlaying, waiting) => {
        // A remote/user Pause can arrive while rendering is already false.
        // Only explicit intent=false cancels retries; buffering/interruption
        // and legacy native builds (field absent) keep their retry ownership.
        if (desiredPlaying !== undefined) this._desiredPlaying = desiredPlaying
        if (desiredPlaying === false) this._resetRetry()
        if (playing) this._loadFailed = false
        const state = playing ? 'playing' : waiting ? 'buffering' : 'paused'
        if (waiting !== undefined) this._reportedState = state
        this.onPlaybackState?.(state)
      },
      onQueueEnded: () => this.onTrackEnded?.({ kind: 'natural', fromError: false }),
      onError: (message, recovery) => this._handleEngineError(message, recovery),
      onEngineUnavailable: () => {
        // Stop the per-track retry ladder: the engine is down, so retrying the
        // row or advancing to the next one cannot help (2026-10-04).
        this._resetRetry()
        this._retryTrackId = null
        this.onEngineUnavailable?.()
      },
      onEngineRecovered: () => this.onEngineRecovered?.(),
      onStreamEpoch: (event) => this.onStreamEpoch?.(event),
    })
  }

  /**
   * Sends the full queue snapshot and starts the active track. Returns false
   * when the active track has no url (fail-fast, 1.6 — no plugin calls), when
   * the bridge rejected, or when the settle is stale (a disengage/destroy
   * mid-flight bumped the engagement generation). Engages serialize: a
   * request arriving while one is in flight is queued as the pending-latest
   * (superseding earlier queued requests) and runs when the in-flight one
   * completes — the old code interleaved setQueue/playTrackAt across rapid
   * engages, leaving the engine on the wrong queue/index.
   *
   * Each call resolves with ITS OWN request's outcome, not the cycle's: a
   * request superseded by a newer queued engage never runs and resolves
   * `true` (a no-op — the newer request took its place, nothing failed); a
   * request dropped by a mid-flight disengage resolves `false`.
   */
  engage(
    snapshot: NativeSnapshotTrack[],
    activeIndex: number,
    loopMode: NativeLoopMode,
  ): Promise<boolean> {
    const { promise, resolve } = deferred()
    const request: EngageRequest = { snapshot, activeIndex, loopMode, autoPlay: true, resolve }
    if (this._engageCycle !== null) {
      if (this._pendingEngage !== null) this._pendingEngage.resolve(true)
      this._pendingEngage = request
      return promise
    }
    this._kickCycle(request)
    return promise
  }

  /**
   * Starts the serialization cycle and keeps the in-flight flag honest. The
   * `.finally` MUST hand off a settle-window request instead of dropping it:
   * the caller's continuation (triggered by the last request's deferred
   * resolve, which happens inside `_doEngage` BEFORE the drain loop's final
   * re-check) can queue another engage while the cycle promise is settling
   * but before this finally runs — e.g. `await engage(); await seek();
   * engage()` — and that request would otherwise be orphaned with a promise
   * that never resolves.
   */
  private _kickCycle(first: EngageRequest): void {
    this._engageCycle = this._runEngageCycle(first).finally(() => {
      const next = this._pendingEngage
      if (next !== null) {
        this._pendingEngage = null
        this._kickCycle(next)
      } else {
        this._engageCycle = null
      }
    })
  }

  private async _runEngageCycle(first: EngageRequest): Promise<boolean> {
    const gen = this._engagement
    let result = await this._doEngage(first, gen)
    for (;;) {
      const pending = this._pendingEngage
      if (!pending) break
      this._pendingEngage = null
      // Fresh gen at run time: a request enqueued AFTER a disengage (a new
      // user action) runs; one read before the disengage was dropped by the
      // gen check inside _doEngage (disengage also clears the slot).
      result = await this._doEngage(pending, this._engagement)
    }
    // Phase 1: a seek issued while the cycle ran was HELD (its row was not
    // engaged yet) — replay it now that the cycle settled. Runs before the
    // cycle promise resolves, so the manager's own continuation cannot
    // interleave a fresh command ahead of it.
    this._replayPendingSeek()
    return result
  }

  /**
   * Replays a seek that could not be delivered at issue time (an engage cycle
   * was in flight, or the engine was on another row). The intent is
   * row-scoped: it is replayed ONLY when the settled row is the one that was
   * scrubbed — the transport never aims a parked seek at a row the user did
   * not ask for. A non-matching settle therefore LEAVES it parked for its own
   * row (the seek that landed while the manager resolved the row's URL must
   * still apply when that row finally engages); it is dropped only by
   * disengage/destroy/engage-abort or a newer seek. A replayed seek also
   * becomes the retry memory (1.7) — it is a delivered position like any
   * other.
   */
  private _replayPendingSeek(): void {
    const pending = this._pendingSeek
    if (pending === null) return
    if (!this._engaged || pending.trackId !== this._lastTrackId) return
    this._pendingSeek = null
    this._seekMemory = { trackId: pending.trackId, position: pending.position }
    void this._client.plugin().seek({ position: pending.position }).catch(() => {})
  }

  private async _doEngage(request: EngageRequest, expectedGen: number): Promise<boolean> {
    const active = request.snapshot[request.activeIndex]
    if (!active || !active.url) {
      console.error('[native] failed to start playback: no playable track at index', request.activeIndex)
      request.resolve(false)
      return false
    }
    this._loadFailed = false
    this._desiredPlaying = request.autoPlay
    this._reportedState = null
    this._lastTrackId = active.trackId
    const retryTarget = this._retryTrackId
    const mem = this._seekMemory
    // Establish identity and retry ownership before issuing commands: native
    // can deliver a load error before the command's promise settles.
    if (retryTarget === null || retryTarget !== active.trackId) this._resetRetry()
    try {
      const plugin = this._client.plugin()
      // Bridge trail (2026-09-16): engage is one of the TWO commands that can
      // position the engine on an arbitrary row — recording snapshot size +
      // activeIndex at issue time is the discriminator for the "skipped to a
      // far row" report (see nativeBridgeTrail.ts).
      trailBridge('cmd', `engage[${request.snapshot.length}]@${request.activeIndex}`)
      if (typeof plugin.setQueueAndPlay === 'function') {
        await plugin.setQueueAndPlay({
          tracks: request.snapshot,
          activeIndex: request.activeIndex,
          loopMode: request.loopMode,
          autoPlay: request.autoPlay,
        })
      } else {
        await plugin.setQueue({
          tracks: request.snapshot,
          activeIndex: request.activeIndex,
          loopMode: request.loopMode,
        })
        // A Pause accepted while the legacy setQueue bridge was settling
        // must also win over the second half of this split command.
        await plugin.playTrackAt({ index: request.activeIndex, autoPlay: this._desiredPlaying })
      }
    } catch (err) {
      console.error('[native] failed to start playback:', err)
      // A replacement engage may have stopped the previously active native
      // queue before failing. Do not leave the adapter claiming that stale
      // queue is live: clear polling/retry identity and best-effort pause any
      // audio left behind by a partially-applied bridge command. This is an
      // internal reset rather than `disengage()`, so a pending-latest engage
      // can still run in the same serialized cycle.
      await this._markEngagementFailed()
      request.resolve(false)
      return false
    }
    if (expectedGen !== this._engagement) {
      request.resolve(false)
      return false
    }
    this._engaged = true
    this._client.setPositionPolling(true, (state) => this._receivePoll(state))
    this._lastTrackId = active.trackId
    if (mem && retryTarget !== null && retryTarget === mem.trackId && retryTarget === this._lastTrackId) {
      // 1.7: this engage IS the retry's reload — re-issue the clamped seek
      // (Swift's loadAndStart wiped positionBias).
      this._seekMemory = null
      void this._client.plugin().seek({ position: mem.position }).catch(() => {})
    }
    request.resolve(true)
    return true
  }

  /** Clears transport state after a bridge command failed during an engage.
   *  Unlike `disengage()`, this does not bump the engagement generation or drop
   *  a pending-latest request; the current engage cycle may still hand off to
   *  that newer request. The best-effort pause is awaited so it cannot land
   *  after a newer engage's play command. When a newer request is already
   *  queued, its setQueue replaces the partial state and avoiding pause also
   *  prevents an old pause from racing that handoff. */
  private async _markEngagementFailed(): Promise<void> {
    this._engaged = false
    this._syncFactory = null
    this._lastTrackId = null
    this._seekMemory = null
    this._pendingSeek = null
    this._resetRetry()
    this._client.setPositionPolling(false, () => {})
    if (this._pendingEngage === null) {
      await this._client.plugin().pause().catch(() => {})
    }
  }

  /** Marks the engine idle: poll stops, retry/seek state dropped, later
   *  queue writes are ignored. */
  disengage(): void {
    this._failedTracks.clear()
    this._engagement++
    this._engaged = false
    this._syncFactory = null
    if (this._pendingEngage !== null) {
      this._pendingEngage.resolve(false)
      this._pendingEngage = null
    }
    this._lastTrackId = null
    this._seekMemory = null
    this._pendingSeek = null
    this._resetRetry()
    this._client.setPositionPolling(false, () => {})
  }

  /**
   * Adopts an already-playing engine state without re-sending the snapshot
   * (1.5 webview-reload reconcile): the engine kept playing across a reload
   * while this transport instance is fresh and disengaged. Marks the transport
   * engaged, remembers the track for retry/seek-memory targeting, and starts
   * the position poll. Deliberately does NOT call setQueue/playTrackAt — that
   * would restart the engine and kill the live playback being recovered.
   */
  adopt(trackId: string): void {
    this._desiredPlaying = true
    this._engaged = true
    this._lastTrackId = trackId
    this._client.setPositionPolling(true, (state) => this._receivePoll(state))
  }

  /**
   * Coalesced queue-tail refresh: same-task bursts collapse into ONE
   * refreshQueue call for the final snapshot. The factory is evaluated at
   * send time AFTER any engage settles (live state, never stale); returning
   * null skips the refresh. Refreshes serialize and coalesce while in flight.
   * Ignored while disengaged.
   */
  scheduleSync(factory: () => NativeRefreshPayload | null): void {
    if (!this._engaged) return
    this._syncFactory = factory
    if (this._syncScheduled) return
    this._syncScheduled = true
    queueMicrotask(() => { void this._flushQueueSync() })
  }

  private async _flushQueueSync(): Promise<void> {
    const generation = this._engagement
    try {
      while (this._engaged && generation === this._engagement && this._syncFactory !== null) {
        // Do not materialize a payload before awaiting engage: promotion and
        // newer selections can change both sections while the bridge settles.
        while (this._engageCycle !== null) await this._engageCycle
        if (!this._engaged || generation !== this._engagement) return
        const factory = this._syncFactory
        this._syncFactory = null
        try {
          const payload = factory ? factory() : null
          if (!payload) continue
          trailBridge('cmd', `refreshQueue[${payload.tracks.length}]@${payload.activeIndex}`)
          await this._client.plugin().refreshQueue(payload)
        } catch (err) {
          console.error('[native] refreshQueue failed:', err)
        }
        // A write during the bridge call queues ONE latest factory. Drain it
        // serially, rather than allowing older refreshes to overtake newer ones.
      }
    } finally {
      this._syncScheduled = false
      const pending = this._syncFactory
      if (this._engaged && pending) this.scheduleSync(pending)
    }
  }

  play(): Promise<void> {
    this._desiredPlaying = true
    this._reportedState = null
    if (this._pendingEngage !== null) this._pendingEngage.autoPlay = true
    this._failedTracks.clear()
    return this._client.plugin().play()
  }

  pause(): Promise<void> {
    this._desiredPlaying = false
    // A queued load runs AFTER this pause reaches the engine: it must load its
    // row silently, or the song the user just paused starts anyway (A28).
    if (this._pendingEngage !== null) this._pendingEngage.autoPlay = false
    this._resetRetry()
    return this._client.plugin().pause()
  }

  /**
   * Forwards the clamped position — or HOLDS it when the engine cannot take it
   * yet (2026-10-07, Phase 1). Deliverable = the transport is engaged on the
   * requested row (or on no row at all, the legacy shape) with no engage cycle
   * in flight: the command reaches the engine that owns the position, and the
   * position is remembered for the retry-reload case (1.7) — if this track
   * errors, the retry's reload re-issues the seek after playTrackAt resolves.
   * Only an engage that IS the retry reload re-applies that memory — plain
   * re-engages (loop-one restart, user replay) never re-seek.
   *
   * Undeliverable = an engage is being applied (the engine is still on the
   * outgoing row) or the engine is on a different row: the LATEST intent is
   * parked with its row and `_replayPendingSeek` fires it once an engage
   * settles onto that row. `trackId` is the manager's row identity; it
   * defaults to the last engaged row for legacy callers.
   */
  seek(position: number, trackId: string | null = null): Promise<void> {
    const target = trackId ?? this._lastTrackId
    const deliverable =
      this._engageCycle === null && (target === null || (this._engaged && target === this._lastTrackId))
    if (!deliverable) {
      if (target !== null) this._pendingSeek = { trackId: target, position }
      return Promise.resolve()
    }
    this._pendingSeek = null
    if (target !== null) {
      this._seekMemory = { trackId: target, position }
    }
    return this._client.plugin().seek({ position })
  }

  setLoopMode(mode: NativeLoopMode): Promise<void> {
    return this._client.plugin().setLoopMode({ loopMode: mode })
  }

  getState(): Promise<NativePollState> {
    return this._client.plugin().getState()
  }

  private _handleEngineError(message: string, recovery?: 'stop'): void {
    console.error('[native] engine error:', message)
    this._loadFailed = true
    const last = this._lastTrackId
    if (recovery === 'stop') {
      this._desiredPlaying = false
      this._resetRetry()
      this.onPlaybackState?.('paused')
      return
    }
    // A late error is evidence, not a new Play command. In particular it
    // cannot recreate a retry or burn through rows after an accessory Pause.
    if (last === null || !this._desiredPlaying) return
    this.onPlaybackState?.('paused')
    if (this._retryTrackId !== last) this._resetRetry()
    // ONE ATTEMPT PER ROW WHILE OFFLINE (2026-12-12 field dump: 20 identical
    // "writer failed … the Internet connection appears to be offline" lines in
    // ~30 s). Waiting cannot make a dead link answer, so an offline failure is
    // terminal for THIS row and the manager's advance skip takes over at once.
    // The give-up branch below is reused unchanged (trail, failed-row circuit).
    const offlineNow = this._isOffline()
    if (offlineNow) trailBridge('event', 'retrySkip offline')
    const decision: RetryDecision = offlineNow ? { kind: 'give-up' } : this._retry.onError()
    if (decision.kind === 'give-up') {
      // Trail: a give-up rides the same fromError advance chain as a natural
      // end — the HUD dump must be able to tell them apart.
      trailBridge('event', 'retryGiveUp')
      this._resetRetry()
      this._seekMemory = null
      this._pendingSeek = null
      this._failedTracks.add(last)
      if (this._failedTracks.size >= 3) {
        // Three distinct rows exhausted retries with no confirmed playback.
        // A shared outage must not consume the rest of the listening queue.
        trailBridge('event', 'retryCircuitOpen')
        this.onPlaybackState?.('paused')
        // Nothing is coming any more, so the engine must not keep wanting to
        // play: a headset toggle would then pause the silence (A27).
        void this.pause().catch(() => {})
        // Say WHY it stopped: the manager's notice is the only feedback a
        // paused player has (three dead rows used to end in silence).
        this.onGiveUpCircuit?.()
        return
      }
      this.onTrackEnded?.({ kind: 'natural', fromError: true })
      return
    }
    this._retryTrackId = last
    if (this._retryCancel !== null) {
      this._retryCancel()
      this._retryCancel = null
    }
    const revision = ++this._retryRevision
    this._retryCancel = this._timers.schedule(decision.delayMs, () => {
      // Cancellation can race a queued callback. A later Pause/Play or retry
      // must not revive the old owner, even on the same track.
      if (revision !== this._retryRevision || !this._desiredPlaying) return
      this._retryCancel = null
      if (this._retryTrackId !== null && this._retryTrackId === this._lastTrackId) {
        trailBridge('event', `retry ${this._retryTrackId}`)
        this.onRetry?.(this._retryTrackId)
      }
    })
  }

  private _receivePoll(state: NativePollState): void {
    if (state.trackId === this._lastTrackId && state.playing && state.position >= 1 && !this._loadFailed) {
      this._failedTracks.clear()
    }
    this.onTick?.(state.position)
  }

  private _resetRetry(): void {
    this._retryRevision++
    this._retry.reset()
    this._retryTrackId = null
    if (this._retryCancel !== null) {
      this._retryCancel()
      this._retryCancel = null
    }
  }

  async destroy(): Promise<void> {
    this._failedTracks.clear()
    this._engagement++
    this._engaged = false
    this._syncScheduled = false
    this._syncFactory = null
    if (this._pendingEngage !== null) {
      this._pendingEngage.resolve(false)
      this._pendingEngage = null
    }
    this._lastTrackId = null
    this._seekMemory = null
    this._pendingSeek = null
    this._resetRetry()
    await this._client.destroy()
  }
}
