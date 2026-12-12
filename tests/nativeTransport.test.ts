import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  NativeTransport,
  type NativeEngineClient,
  type NativeLoopMode,
  type NativePluginClient,
  type NativePollState,
  type NativeRefreshPayload,
  type NativeSnapshotTrack,
  type NativeTransportTimers,
} from '../src/lib/playbackCore/nativeTransport'
import type { TransportEndedEvent } from '../src/lib/playbackCore/types'

// ── fakes ──────────────────────────────────────────────────────────────────

class FakePlugin implements NativePluginClient {
  setQueueCalls: Array<{ tracks: NativeSnapshotTrack[]; activeIndex: number; loopMode: NativeLoopMode }> = []
  playTrackAtCalls: Array<{ index: number; autoPlay: boolean }> = []
  refreshCalls: Array<{ tracks: NativeSnapshotTrack[]; activeIndex: number }> = []
  commands: string[] = []
  /** Interleaved call order across setQueue/playTrackAt/seek/refreshQueue. */
  order: string[] = []
  failSetQueue = false
  failSetQueueOnce = false
  failPlayTrackAt = false
  setQueueGate: Promise<void> | null = null
  refreshGate: Promise<void> | null = null

  async setQueue(options: { tracks: NativeSnapshotTrack[]; activeIndex: number; loopMode: NativeLoopMode }): Promise<void> {
    this.setQueueCalls.push(options)
    this.order.push(`setQueue:${options.activeIndex}`)
    if (this.failSetQueue || this.failSetQueueOnce) {
      this.failSetQueueOnce = false
      throw new Error('setQueue rejected')
    }
    if (this.setQueueGate) await this.setQueueGate
  }

  async playTrackAt(options: { index: number; autoPlay: boolean }): Promise<void> {
    this.playTrackAtCalls.push(options)
    this.order.push(`playTrackAt:${options.index}`)
    if (this.failPlayTrackAt) throw new Error('playTrackAt rejected')
  }

  async refreshQueue(options: { tracks: NativeSnapshotTrack[]; activeIndex: number }): Promise<void> {
    this.refreshCalls.push(options)
    this.order.push('refreshQueue')
    if (this.refreshGate) await this.refreshGate
  }

  async play(): Promise<void> {
    this.commands.push('play')
  }

  async pause(): Promise<void> {
    this.commands.push('pause')
  }

  async seek(options: { position: number }): Promise<void> {
    this.commands.push(`seek:${options.position}`)
    this.order.push(`seek:${options.position}`)
  }

  async setLoopMode(options: { loopMode: NativeLoopMode }): Promise<void> {
    this.commands.push(`loop:${options.loopMode}`)
  }

  stateResult: NativePollState = { trackId: '', position: 0, playing: false }

  async getState(): Promise<NativePollState> {
    return this.stateResult
  }
}

class FakeClient implements NativeEngineClient {
  pluginInst: FakePlugin
  callbacks: {
    onTrackChanged(trackId: string, queueEntryId?: string): void
    onPlaybackStateChanged(playing: boolean, desiredPlaying?: boolean): void
    onQueueEnded(): void
    onError(message: string, recovery?: 'stop'): void
    onEngineUnavailable?(): void
    onEngineRecovered?(): void
  } | null = null
  polling: Array<{ enabled: boolean; handler: ((state: NativePollState) => void) | null }> = []
  destroyed = false

  constructor(plugin: FakePlugin) {
    this.pluginInst = plugin
  }

  async init(callbacks: {
    onTrackChanged(trackId: string, queueEntryId?: string): void
    onPlaybackStateChanged(playing: boolean, desiredPlaying?: boolean): void
    onQueueEnded(): void
    onError(message: string, recovery?: 'stop'): void
    onEngineUnavailable?(): void
    onEngineRecovered?(): void
  }): Promise<void> {
    this.callbacks = callbacks
  }

  setPositionPolling(enabled: boolean, handler: (state: NativePollState) => void): void {
    this.polling.push({ enabled, handler: enabled ? handler : null })
  }

  plugin(): NativePluginClient {
    return this.pluginInst
  }

  async destroy(): Promise<void> {
    this.destroyed = true
  }
}

const tracks: NativeSnapshotTrack[] = [
  { index: 0, trackId: 't1', url: 'u1' },
  { index: 1, trackId: 't2', url: 'u2' },
]

const tracks3: NativeSnapshotTrack[] = [
  { index: 0, trackId: 't1', url: 'u1' },
  { index: 1, trackId: 't2', url: 'u2' },
  { index: 2, trackId: 't3', url: 'u3' },
]

/** Flushes the pending microtask queue. */
function tick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0))
}

/** Manual timer wheel — fireAll() runs every still-armed entry in order. */
class FakeTimers implements NativeTransportTimers {
  entries: Array<{ delayMs: number; fn: () => void; cancelled: boolean }> = []

  schedule(delayMs: number, fn: () => void): () => void {
    const entry = { delayMs, fn, cancelled: false }
    this.entries.push(entry)
    return () => {
      entry.cancelled = true
    }
  }

  fireAll(): void {
    for (const entry of this.entries) {
      if (entry.cancelled) continue
      // A fired timer is consumed — later "armed" filters must not count it.
      entry.cancelled = true
      entry.fn()
    }
  }
}

function setup(): { transport: NativeTransport; client: FakeClient; plugin: FakePlugin } {
  const plugin = new FakePlugin()
  const client = new FakeClient(plugin)
  const transport = new NativeTransport(client)
  return { transport, client, plugin }
}

function setupTimed(): { transport: NativeTransport; client: FakeClient; plugin: FakePlugin; timers: FakeTimers } {
  const plugin = new FakePlugin()
  const client = new FakeClient(plugin)
  const timers = new FakeTimers()
  const transport = new NativeTransport(client, timers)
  return { transport, client, plugin, timers }
}

// ── init / listener wiring ─────────────────────────────────────────────────

test('init registers engine callbacks that forward policy events', async () => {
  const { transport, client } = setup()
  const changed: string[] = []
  const states: Array<'playing' | 'paused'> = []
  const ended: TransportEndedEvent[] = []
  transport.onTrackChanged = (id) => changed.push(id)
  transport.onPlaybackState = (s) => states.push(s)
  transport.onTrackEnded = (e) => ended.push(e)
  await transport.init()

  client.callbacks!.onTrackChanged('t2')
  client.callbacks!.onPlaybackStateChanged(true)
  client.callbacks!.onPlaybackStateChanged(false)
  client.callbacks!.onQueueEnded()

  assert.deepEqual(changed, ['t2'])
  assert.deepEqual(states, ['playing', 'paused'])
  assert.deepEqual(ended, [{ kind: 'natural', fromError: false }])
})

test('track-change forwarding preserves section occurrence identity without numeric indexes', async () => {
  const { transport, client } = setup()
  const seen: Array<[string, string | undefined]> = []
  transport.onTrackChanged = (id, entryId) => seen.push([id, entryId])
  await transport.init()
  client.callbacks!.onTrackChanged('repeat', 'auto:repeat')
  client.callbacks!.onTrackChanged('repeat', 'user:repeat')
  assert.deepEqual(seen, [['repeat', 'auto:repeat'], ['repeat', 'user:repeat']])
})

test('init without callbacks assigned is safe (no throw)', async () => {
  const { transport, client } = setup()
  await transport.init()
  client.callbacks!.onQueueEnded()
  client.callbacks!.onPlaybackStateChanged(true)
})

// ── engage / disengage ─────────────────────────────────────────────────────

test('engage sends setQueue + playTrackAt and becomes engaged', async () => {
  const { transport, plugin } = setup()
  const ok = await transport.engage(tracks, 1, 'all')
  assert.equal(ok, true)
  assert.equal(transport.engaged, true)
  assert.deepEqual(plugin.setQueueCalls, [{ tracks, activeIndex: 1, loopMode: 'all' }])
  assert.deepEqual(plugin.playTrackAtCalls, [{ index: 1, autoPlay: true }])
})

test('engage rejection (setQueue) returns false and stays disengaged', async () => {
  const { transport, plugin } = setup()
  plugin.failSetQueue = true
  const ok = await transport.engage(tracks, 0, 'none')
  assert.equal(ok, false)
  assert.equal(transport.engaged, false)
  assert.equal(plugin.playTrackAtCalls.length, 0)
})

test('engage rejection (playTrackAt) returns false and stays disengaged', async () => {
  const { transport, plugin } = setup()
  plugin.failPlayTrackAt = true
  const ok = await transport.engage(tracks, 0, 'none')
  assert.equal(ok, false)
  assert.equal(transport.engaged, false)
})

test('a failed replacement setQueue resets the existing engagement and poll', async () => {
  const { transport, client, plugin } = setup()
  assert.equal(await transport.engage(tracks, 0, 'none'), true)
  plugin.failSetQueue = true

  assert.equal(await transport.engage(tracks3, 1, 'none'), false)
  assert.equal(transport.engaged, false)
  assert.equal(client.polling.at(-1)?.enabled, false)
  assert.equal(plugin.commands.includes('pause'), true)

  plugin.failSetQueue = false
  assert.equal(await transport.engage(tracks3, 2, 'none'), true)
  assert.equal(transport.engaged, true)
})

test('a failed replacement playTrackAt resets the existing engagement and poll', async () => {
  const { transport, client, plugin } = setup()
  assert.equal(await transport.engage(tracks, 0, 'none'), true)
  plugin.failPlayTrackAt = true

  assert.equal(await transport.engage(tracks3, 1, 'none'), false)
  assert.equal(transport.engaged, false)
  assert.equal(client.polling.at(-1)?.enabled, false)
  assert.equal(plugin.commands.includes('pause'), true)
})

test('a failed engage with a pending latest request does not race an old pause into the replacement', async () => {
  const { transport, plugin } = setup()
  assert.equal(await transport.engage(tracks, 0, 'none'), true)
  await tick()
  plugin.failSetQueueOnce = true

  const failed = transport.engage(tracks3, 1, 'none')
  const latest = transport.engage(tracks3, 2, 'none')

  assert.equal(await failed, false)
  assert.equal(await latest, true)
  assert.equal(plugin.commands.includes('pause'), false)
  assert.equal(transport.engaged, true)
})

test('disengage drops the engaged flag and stops the poll', async () => {
  const { transport, client } = setup()
  await transport.engage(tracks, 0, 'none')
  transport.disengage()
  assert.equal(transport.engaged, false)
  const last = client.polling[client.polling.length - 1]
  assert.equal(last.enabled, false)
})

test('a disengage mid-flight drops the stale engage settle (never re-engages)', async () => {
  const { transport, client, plugin } = setup()
  let release!: () => void
  plugin.setQueueGate = new Promise((r) => {
    release = r
  })
  const engaging = transport.engage(tracks, 0, 'none')
  transport.disengage()
  release()
  assert.equal(await engaging, false)
  assert.equal(transport.engaged, false)
  assert.equal(client.polling.filter((p) => p.enabled).length, 0)
})

test('a destroy mid-flight drops the stale engage settle', async () => {
  const { transport, client, plugin } = setup()
  let release!: () => void
  plugin.setQueueGate = new Promise((r) => {
    release = r
  })
  const engaging = transport.engage(tracks, 0, 'none')
  await transport.destroy()
  release()
  assert.equal(await engaging, false)
  assert.equal(transport.engaged, false)
  assert.equal(client.polling.filter((p) => p.enabled).length, 0)
})

// ── position poll ──────────────────────────────────────────────────────────

test('engage starts the 250ms poll; ticks forward onTick(position)', async () => {
  const { transport, client } = setup()
  const positions: number[] = []
  transport.onTick = (p) => positions.push(p)
  await transport.engage(tracks, 0, 'none')

  const enabled = client.polling.filter((p) => p.enabled)
  assert.equal(enabled.length, 1)
  enabled[0].handler!({ trackId: 't1', position: 12.5, playing: true })
  enabled[0].handler!({ trackId: 't1', position: 13.1, playing: true })
  assert.deepEqual(positions, [12.5, 13.1])
})

test('tick with no onTick assigned is safe', async () => {
  const { transport, client } = setup()
  await transport.engage(tracks, 0, 'none')
  const enabled = client.polling.filter((p) => p.enabled)
  enabled[0].handler!({ trackId: 't1', position: 1, playing: true })
})

test('re-engage restarts the poll with a fresh handler', async () => {
  const { transport, client } = setup()
  await transport.engage(tracks, 0, 'none')
  await transport.engage(tracks, 1, 'all')
  assert.equal(client.polling.filter((p) => p.enabled).length, 2)
})

// ── scheduleSync / coalescing ──────────────────────────────────────────────

test('scheduleSync while disengaged is ignored', async () => {
  const { transport, plugin } = setup()
  transport.scheduleSync(() => ({ tracks, activeIndex: 0 }))
  await tick()
  assert.equal(plugin.refreshCalls.length, 0)
})

test('scheduleSync sends the refresh with the payload', async () => {
  const { transport, plugin } = setup()
  await transport.engage(tracks, 1, 'none')
  transport.scheduleSync(() => ({ tracks, activeIndex: 1 }))
  await tick()
  assert.deepEqual(plugin.refreshCalls, [{ tracks, activeIndex: 1 }])
})

test('a burst of scheduleSync calls collapses into ONE refresh with the LAST factory', async () => {
  const { transport, plugin } = setup()
  await transport.engage(tracks, 0, 'none')
  const payloads: NativeRefreshPayload[] = [
    { tracks, activeIndex: 0 },
    { tracks, activeIndex: 2 },
    { tracks, activeIndex: 3 },
  ]
  for (const p of payloads) {
    transport.scheduleSync(() => p)
  }
  await tick()
  assert.equal(plugin.refreshCalls.length, 1)
  assert.deepEqual(plugin.refreshCalls[0], payloads[2])
})

test('the factory is evaluated at FIRE time, not schedule time (fresh state)', async () => {
  const { transport, plugin } = setup()
  await transport.engage(tracks, 0, 'none')
  let activeIndex = 0
  transport.scheduleSync(() => ({ tracks, activeIndex }))
  activeIndex = 7
  await tick()
  assert.equal(plugin.refreshCalls.length, 1)
  assert.equal(plugin.refreshCalls[0].activeIndex, 7)
})

test('a null factory result skips the refresh', async () => {
  const { transport, plugin } = setup()
  await transport.engage(tracks, 0, 'none')
  transport.scheduleSync(() => null)
  await tick()
  assert.equal(plugin.refreshCalls.length, 0)
})

test('disengage before the microtask fires cancels the pending refresh', async () => {
  const { transport, plugin } = setup()
  await transport.engage(tracks, 0, 'none')
  transport.scheduleSync(() => ({ tracks, activeIndex: 0 }))
  transport.disengage()
  await tick()
  assert.equal(plugin.refreshCalls.length, 0)
})

test('scheduleSync after destroy is ignored', async () => {
  const { transport, plugin } = setup()
  await transport.engage(tracks, 0, 'none')
  await transport.destroy()
  transport.scheduleSync(() => ({ tracks, activeIndex: 0 }))
  await tick()
  assert.equal(plugin.refreshCalls.length, 0)
})

test('a refreshQueue bridge rejection is swallowed (logged, no throw)', async () => {
  const { transport, plugin } = setup()
  await transport.engage(tracks, 0, 'none')
  const original = plugin.refreshQueue.bind(plugin)
  plugin.refreshQueue = async () => {
    await original({ tracks, activeIndex: 0 })
    throw new Error('refresh rejected')
  }
  transport.scheduleSync(() => ({ tracks, activeIndex: 0 }))
  await tick()
  assert.equal(plugin.refreshCalls.length, 1)
})

// ── command pass-throughs ──────────────────────────────────────────────────

test('play/pause/seek/setLoopMode forward to the plugin', async () => {
  const { transport, plugin } = setup()
  await transport.play()
  await transport.pause()
  await transport.seek(42)
  await transport.setLoopMode('one')
  assert.deepEqual(plugin.commands, ['play', 'pause', 'seek:42', 'loop:one'])
})

// ── destroy ────────────────────────────────────────────────────────────────

test('destroy tears down the client and drops engaged', async () => {
  const { transport, client } = setup()
  await transport.engage(tracks, 0, 'none')
  await transport.destroy()
  assert.equal(client.destroyed, true)
  assert.equal(transport.engaged, false)
})

// ── fail-fast (1.6) ────────────────────────────────────────────────────────

test('fail-fast: an empty active url rejects before any plugin call', async () => {
  const { transport, plugin } = setup()
  const ok = await transport.engage([{ index: 0, trackId: 't1', url: '' }], 0, 'none')
  assert.equal(ok, false)
  assert.equal(transport.engaged, false)
  assert.equal(plugin.setQueueCalls.length, 0)
  assert.equal(plugin.playTrackAtCalls.length, 0)
})

test('fail-fast: an out-of-bounds activeIndex rejects before any plugin call', async () => {
  const { transport, plugin } = setup()
  const ok = await transport.engage(tracks, 5, 'none')
  assert.equal(ok, false)
  assert.equal(plugin.setQueueCalls.length, 0)
})

test('a fail-fast engage queued behind an in-flight one never touches the engine', async () => {
  const { transport, plugin } = setup()
  let release!: () => void
  plugin.setQueueGate = new Promise((r) => {
    release = r
  })
  const p1 = transport.engage(tracks, 0, 'none')
  const p2 = transport.engage([{ index: 0, trackId: 't1', url: '' }], 0, 'none')
  release()
  assert.equal(await p1, true)
  assert.equal(await p2, false)
  assert.deepEqual(plugin.order, ['setQueue:0', 'playTrackAt:0'])
})

// ── retry machine ──────────────────────────────────────────────────────────

test('an engine error with no engaged track is ignored', async () => {
  const { transport, client, timers } = setupTimed()
  const ended: TransportEndedEvent[] = []
  transport.onTrackEnded = (e) => ended.push(e)
  await transport.init()
  client.callbacks!.onError('boom')
  assert.equal(timers.entries.length, 0)
  assert.deepEqual(ended, [])
})

test('an engine error schedules the 1s retry; the fire forwards onRetry', async () => {
  const { transport, client, timers } = setupTimed()
  const retried: string[] = []
  transport.onRetry = (id) => retried.push(id)
  await transport.init()
  await transport.engage(tracks, 0, 'none')
  client.callbacks!.onError('boom')
  assert.equal(timers.entries.length, 1)
  assert.equal(timers.entries[0].delayMs, 1000)
  assert.equal(timers.entries[0].cancelled, false)
  assert.deepEqual(retried, [])
  timers.fireAll()
  assert.deepEqual(retried, ['t1'])
})

test('a second error cancels the pending timer and backs off to 2s', async () => {
  const { transport, client, timers } = setupTimed()
  const retried: string[] = []
  transport.onRetry = (id) => retried.push(id)
  await transport.init()
  await transport.engage(tracks, 0, 'none')
  client.callbacks!.onError('e1')
  client.callbacks!.onError('e2')
  assert.deepEqual(timers.entries.map((e) => e.delayMs), [1000, 2000])
  assert.equal(timers.entries[0].cancelled, true)
  assert.equal(timers.entries[1].cancelled, false)
  timers.fireAll()
  assert.deepEqual(retried, ['t1'])
})

test('give-up after 3 errors: onTrackEnded natural+fromError and no armed timers', async () => {
  const { transport, client, timers } = setupTimed()
  const ended: TransportEndedEvent[] = []
  const retried: string[] = []
  transport.onTrackEnded = (e) => ended.push(e)
  transport.onRetry = (id) => retried.push(id)
  await transport.init()
  await transport.engage(tracks, 0, 'none')
  client.callbacks!.onError('e1')
  client.callbacks!.onError('e2')
  client.callbacks!.onError('e3')
  assert.deepEqual(ended, [{ kind: 'natural', fromError: true }])
  timers.fireAll()
  assert.deepEqual(retried, [])
  assert.equal(timers.entries.filter((e) => !e.cancelled).length, 0)
})

test('CONFIRMED OFFLINE: one engine error gives up at once (no retry timer, no dead air)', async () => {
  // 2026-12-12 field dump: 20 identical "writer failed … the Internet
  // connection appears to be offline" lines in ~30 s — the 1 s + 2 s backoff
  // was spent waiting for a link that was not there. Offline the FIRST failure
  // is terminal for the row and the manager's advance skip takes over.
  const plugin = new FakePlugin()
  const client = new FakeClient(plugin)
  const timers = new FakeTimers()
  const transport = new NativeTransport(client, timers, { isOffline: () => true })
  const ended: TransportEndedEvent[] = []
  const retried: string[] = []
  transport.onTrackEnded = (e) => ended.push(e)
  transport.onRetry = (id) => retried.push(id)
  await transport.init()
  await transport.engage(tracks, 0, 'none')

  client.callbacks!.onError('The Internet connection appears to be offline.')

  assert.equal(timers.entries.length, 0, 'no backoff timer is armed while the link is down')
  assert.deepEqual(ended, [{ kind: 'natural', fromError: true }], 'the advance chain takes over at once')
  timers.fireAll()
  assert.deepEqual(retried, [])
})

test('CONFIRMED OFFLINE: three dead rows open the circuit with ONE event (no silent pause)', async () => {
  // The offline give-up reaches the circuit in one attempt per row, so the
  // circuit is now a normal end state for a long undownloaded queue. It must
  // announce itself: the old branch paused the transport and returned, so the
  // manager never advanced, never set a notice, and the player just stopped.
  const plugin = new FakePlugin()
  const client = new FakeClient(plugin)
  const timers = new FakeTimers()
  const transport = new NativeTransport(client, timers, { isOffline: () => true })
  const ended: TransportEndedEvent[] = []
  let circuit = 0
  transport.onTrackEnded = (e) => ended.push(e)
  transport.onGiveUpCircuit = () => {
    circuit += 1
  }
  await transport.init()

  for (const index of [0, 1, 2]) {
    await transport.engage(tracks3, index, 'none')
    client.callbacks!.onError('The Internet connection appears to be offline.')
  }

  assert.equal(ended.length, 2, 'the first two give-ups hand over to the advance chain')
  assert.equal(circuit, 1, 'the third announces the circuit instead of pausing silently')
})

test('a track change during the retry window suppresses the fire (track-keyed validity)', async () => {
  const { transport, client, timers } = setupTimed()
  const retried: string[] = []
  transport.onRetry = (id) => retried.push(id)
  await transport.init()
  await transport.engage(tracks, 0, 'none')
  client.callbacks!.onError('boom')
  client.callbacks!.onTrackChanged('t2')
  timers.fireAll()
  assert.deepEqual(retried, [])
})

test('a retry reload engage does NOT reset the policy — the third error gives up (bounded, 2026-09-19)', async () => {
  const { transport, client, timers } = setupTimed()
  const ended: TransportEndedEvent[] = []
  const retried: string[] = []
  transport.onTrackEnded = (e) => ended.push(e)
  transport.onRetry = (id) => retried.push(id)
  await transport.init()
  await transport.engage(tracks, 0, 'none')
  client.callbacks!.onError('e1')
  client.callbacks!.onError('e2')
  timers.fireAll()
  assert.deepEqual(retried, ['t1'])
  // The reload IS the retry's own engage: resetting here made the give-up
  // unreachable and looped a systematically failing row forever (the 1.2.28
  // same-track loop). The attempt count must survive it.
  assert.equal(await transport.engage(tracks, 0, 'none'), true)
  client.callbacks!.onError('e3')
  assert.deepEqual(ended, [{ kind: 'natural', fromError: true }])
  assert.equal(timers.entries.filter((e) => !e.cancelled).length, 0)
})

test('an engage of a DIFFERENT track resets the retry policy (fresh backoff)', async () => {
  const { transport, client, timers } = setupTimed()
  const retried: string[] = []
  transport.onRetry = (id) => retried.push(id)
  await transport.init()
  await transport.engage(tracks, 0, 'none')
  client.callbacks!.onError('e1')
  client.callbacks!.onError('e2')
  timers.fireAll()
  assert.deepEqual(retried, ['t1'])
  // User navigation to another row: fresh authorization, fresh backoff.
  assert.equal(await transport.engage(tracks, 1, 'none'), true)
  client.callbacks!.onError('e3')
  const armed = timers.entries.filter((e) => !e.cancelled)
  assert.equal(armed.length, 1)
  assert.equal(armed[0].delayMs, 1000)
})

// ── engine recovery surfacing (2026-10-04) ─────────────────────────────────

test('engineUnavailable cancels the pending retry ladder and forwards the signal', async () => {
  const { transport, client, timers } = setupTimed()
  const unavailable: number[] = []
  const retried: string[] = []
  transport.onEngineUnavailable = () => unavailable.push(1)
  transport.onRetry = (id) => retried.push(id)
  await transport.init()
  await transport.engage(tracks, 0, 'none')
  client.callbacks!.onError('boom')
  assert.equal(timers.entries.filter((e) => !e.cancelled).length, 1)

  client.callbacks!.onEngineUnavailable!()
  assert.deepEqual(unavailable, [1])
  // The armed retry must be voided: the engine is down, so reloading the row
  // (or advancing) cannot help — that was the 2026-10-04 skip cascade.
  assert.equal(timers.entries.filter((e) => !e.cancelled).length, 0)
  timers.fireAll()
  assert.deepEqual(retried, [])
})

test('engineRecovered forwards the signal', async () => {
  const { transport, client } = setup()
  const recovered: number[] = []
  transport.onEngineRecovered = () => recovered.push(1)
  await transport.init()
  client.callbacks!.onEngineRecovered!()
  assert.deepEqual(recovered, [1])
})

test('init without the recovery callbacks is safe (no throw)', async () => {
  const { transport, client } = setup()
  await transport.init()
  client.callbacks!.onEngineUnavailable!()
  client.callbacks!.onEngineRecovered!()
})

// ── seek memory (1.7) ──────────────────────────────────────────────────────

test('a retry reload of the SAME track re-issues the remembered seek after playTrackAt', async () => {
  const { transport, client, plugin, timers } = setupTimed()
  const retried: string[] = []
  transport.onRetry = (id) => retried.push(id)
  await transport.init()
  await transport.engage(tracks, 0, 'none')
  await transport.seek(30)
  client.callbacks!.onError('boom')
  timers.fireAll()
  assert.deepEqual(retried, ['t1'])
  assert.equal(await transport.engage(tracks, 0, 'none'), true)
  assert.deepEqual(plugin.order, [
    'setQueue:0',
    'playTrackAt:0',
    'seek:30',
    'setQueue:0',
    'playTrackAt:0',
    'seek:30',
  ])
})

test('the remembered seek is consumed: a second reload does not re-issue it', async () => {
  const { transport, client, plugin, timers } = setupTimed()
  transport.onRetry = () => {}
  await transport.init()
  await transport.engage(tracks, 0, 'none')
  await transport.seek(30)
  client.callbacks!.onError('boom')
  timers.fireAll()
  await transport.engage(tracks, 0, 'none')
  await transport.engage(tracks, 0, 'none')
  assert.deepEqual(plugin.order.filter((o) => o.startsWith('seek:')), ['seek:30', 'seek:30'])
})

test('a retry reload of a DIFFERENT track does not re-issue the seek', async () => {
  const { transport, client, plugin, timers } = setupTimed()
  transport.onRetry = () => {}
  await transport.init()
  await transport.engage(tracks, 0, 'none')
  await transport.seek(30)
  client.callbacks!.onError('boom')
  timers.fireAll()
  assert.equal(await transport.engage(tracks, 1, 'none'), true)
  assert.deepEqual(plugin.order, ['setQueue:0', 'playTrackAt:0', 'seek:30', 'setQueue:1', 'playTrackAt:1'])
})

test('a plain re-engage (no retry) never re-seeks', async () => {
  const { transport, plugin } = setup()
  await transport.engage(tracks, 0, 'none')
  await transport.seek(30)
  await transport.engage(tracks, 0, 'none')
  assert.deepEqual(plugin.order.filter((o) => o.startsWith('seek:')), ['seek:30'])
})

test('disengage cancels the retry and clears the seek memory', async () => {
  const { transport, client, plugin, timers } = setupTimed()
  const retried: string[] = []
  transport.onRetry = (id) => retried.push(id)
  await transport.init()
  await transport.engage(tracks, 0, 'none')
  await transport.seek(30)
  client.callbacks!.onError('boom')
  transport.disengage()
  timers.fireAll()
  assert.deepEqual(retried, [])
  assert.equal(await transport.engage(tracks, 0, 'none'), true)
  assert.deepEqual(plugin.order.filter((o) => o.startsWith('seek:')), ['seek:30'])
})

// ── pending seek (2026-10-07, Phase 1: seek intent) ────────────────────────

test('a seek issued during an engage is held and replayed once the engage settles on its row', async () => {
  const { transport, plugin } = setup()
  let release!: () => void
  plugin.setQueueGate = new Promise((r) => {
    release = r
  })
  const p = transport.engage(tracks, 1, 'none') // landing on t2
  await tick()
  await transport.seek(20, 't2') // issued mid-engage — the engine is still on t1
  // Held: nothing was sent to the OUTGOING row.
  assert.deepEqual(plugin.order.filter((o) => o.startsWith('seek:')), [])
  release()
  assert.equal(await p, true)
  // The replay rides the settle TAIL (after the deferred resolve), so one
  // flush lands it — the caller's continuation runs first by design.
  await tick()
  assert.deepEqual(plugin.order, ['setQueue:1', 'playTrackAt:1', 'seek:20'])
})

test('a held seek is never sent to a row the engine is not on — it stays parked for its own row', async () => {
  const { transport, plugin } = setup()
  let release!: () => void
  plugin.setQueueGate = new Promise((r) => {
    release = r
  })
  const p = transport.engage(tracks, 1, 'none') // the engine lands on t2
  await tick()
  await transport.seek(20, 't1') // …but the scrub was for t1
  release()
  assert.equal(await p, true)
  await tick()
  // Never aimed at t2 — the parked position waits for ITS row.
  assert.deepEqual(plugin.order.filter((o) => o.startsWith('seek:')), [])
  await transport.engage(tracks, 0, 'none')
  await tick()
  assert.deepEqual(plugin.order, ['setQueue:1', 'playTrackAt:1', 'setQueue:0', 'playTrackAt:0', 'seek:20'])
})

test('a seek for a row the engine is not on is held, never sent to the current row', async () => {
  const { transport, plugin } = setup()
  await transport.engage(tracks, 0, 'none')
  await transport.seek(40, 't2')
  assert.deepEqual(plugin.order.filter((o) => o.startsWith('seek:')), [])
  // Engaging t2 delivers the parked position once the row is live.
  await transport.engage(tracks, 1, 'none')
  await tick()
  assert.deepEqual(plugin.order, ['setQueue:0', 'playTrackAt:0', 'setQueue:1', 'playTrackAt:1', 'seek:40'])
})

test('the replayed pending seek also arms the retry memory (1.7)', async () => {
  const { transport, client, plugin, timers } = setupTimed()
  transport.onRetry = () => {}
  await transport.init()
  let release!: () => void
  plugin.setQueueGate = new Promise((r) => {
    release = r
  })
  const p = transport.engage(tracks, 1, 'none')
  await tick()
  await transport.seek(20, 't2')
  release()
  assert.equal(await p, true)
  await tick()
  assert.deepEqual(plugin.order.filter((o) => o.startsWith('seek:')), ['seek:20'])
  // A retry reload of the same row re-issues the replayed position.
  client.callbacks!.onError('boom')
  timers.fireAll()
  await transport.engage(tracks, 1, 'none')
  assert.deepEqual(plugin.order.filter((o) => o.startsWith('seek:')), ['seek:20', 'seek:20'])
})

test('disengage drops a held seek', async () => {
  const { transport, plugin } = setup()
  let release!: () => void
  plugin.setQueueGate = new Promise((r) => {
    release = r
  })
  const p = transport.engage(tracks, 1, 'none')
  await tick()
  await transport.seek(20, 't2')
  transport.disengage()
  release()
  assert.equal(await p, false)
  assert.deepEqual(plugin.order.filter((o) => o.startsWith('seek:')), [])
})

test('an engage failure drops a held seek (no stale position onto a later row)', async () => {
  const { transport, plugin } = setup()
  let release!: () => void
  plugin.setQueueGate = new Promise((r) => {
    release = r
  })
  plugin.failPlayTrackAt = true
  const p = transport.engage(tracks, 1, 'none')
  await tick()
  await transport.seek(20, 't2')
  release()
  assert.equal(await p, false)
  assert.deepEqual(plugin.order.filter((o) => o.startsWith('seek:')), [])
})

// ── engage serialization ──────────────────────────────────

test('rapid engages serialize into full setQueue+playTrackAt pairs in order', async () => {
  const { transport, plugin } = setup()
  const p1 = transport.engage(tracks, 0, 'none')
  const p2 = transport.engage(tracks, 1, 'none')
  assert.equal(await p1, true)
  assert.equal(await p2, true)
  assert.deepEqual(plugin.order, ['setQueue:0', 'playTrackAt:0', 'setQueue:1', 'playTrackAt:1'])
  assert.equal(transport.engaged, true)
})

test('queued engages supersede: only the latest survivor runs after the in-flight one', async () => {
  const { transport, plugin } = setup()
  let release!: () => void
  plugin.setQueueGate = new Promise((r) => {
    release = r
  })
  const p1 = transport.engage(tracks3, 0, 'none')
  const p2 = transport.engage(tracks3, 1, 'none')
  const p3 = transport.engage(tracks3, 2, 'none')
  release()
  assert.equal(await p1, true)
  assert.equal(await p2, true)
  assert.equal(await p3, true)
  assert.deepEqual(plugin.order, ['setQueue:0', 'playTrackAt:0', 'setQueue:2', 'playTrackAt:2'])
})

test('a disengage mid-cycle drops the queued engage', async () => {
  const { transport, plugin } = setup()
  let release!: () => void
  plugin.setQueueGate = new Promise((r) => {
    release = r
  })
  const p1 = transport.engage(tracks, 0, 'none')
  const p2 = transport.engage(tracks, 1, 'none')
  transport.disengage()
  release()
  assert.equal(await p1, false)
  assert.equal(await p2, false)
  assert.equal(transport.engaged, false)
  assert.deepEqual(plugin.order, ['setQueue:0', 'playTrackAt:0'])
})

test('an engage after a disengage runs fresh (generation only drops stale settles)', async () => {
  const { transport, plugin } = setup()
  await transport.engage(tracks, 0, 'none')
  transport.disengage()
  assert.equal(await transport.engage(tracks, 1, 'none'), true)
  assert.equal(transport.engaged, true)
  assert.deepEqual(plugin.order, ['setQueue:0', 'playTrackAt:0', 'setQueue:1', 'playTrackAt:1'])
})

test('an engage queued in the settle window (after an awaited engage + seek) is not orphaned', async () => {
  const { transport, plugin } = setup()
  // The caller's continuation runs before the cycle's `.finally` clears the
  // in-flight flag — a second engage issued there must be handed to a fresh
  // cycle, not dropped with a promise that never resolves.
  await transport.engage(tracks, 0, 'none')
  await transport.seek(1)
  assert.equal(await transport.engage(tracks, 1, 'none'), true)
  assert.equal(transport.engaged, true)
  assert.deepEqual(plugin.order, ['setQueue:0', 'playTrackAt:0', 'seek:1', 'setQueue:1', 'playTrackAt:1'])
})

test('adopt marks engaged, remembers the track, and starts the poll without setQueue/playTrackAt', () => {
  const { transport, client, plugin } = setup()
  transport.adopt('t9')
  assert.equal(transport.engaged, true)
  // adopt must NOT re-send the snapshot (that would restart the live engine).
  assert.equal(plugin.setQueueCalls.length, 0)
  assert.equal(plugin.playTrackAtCalls.length, 0)
  const last = client.polling[client.polling.length - 1]
  assert.equal(last.enabled, true)
  // The poll handler forwards positions via onTick.
  const positions: number[] = []
  transport.onTick = (p) => positions.push(p)
  last.handler!({ trackId: 't9', position: 12, playing: true })
  assert.deepEqual(positions, [12])
})

test('getState delegates to the plugin', async () => {
  const { transport, plugin } = setup()
  plugin.stateResult = { trackId: 't7', position: 42, playing: true }
  assert.deepEqual(await transport.getState(), { trackId: 't7', position: 42, playing: true })
})

test('a tail sync waits for an in-flight engage to settle before refreshing', async () => {
  const { transport, plugin } = setup()
  await transport.engage(tracks, 0, 'none')

  let release!: () => void
  plugin.setQueueGate = new Promise((r) => {
    release = r
  })
  const p2 = transport.engage(tracks, 1, 'none')

  transport.scheduleSync(() => ({ tracks: tracks3, activeIndex: 1 }))
  await tick()
  // The refresh must NOT fire while the engage is in flight.
  assert.equal(plugin.refreshCalls.length, 0)

  release()
  assert.equal(await p2, true)
  await tick()
  assert.equal(plugin.refreshCalls.length, 1)
  assert.deepEqual(plugin.order, ['setQueue:0', 'playTrackAt:0', 'setQueue:1', 'playTrackAt:1', 'refreshQueue'])
})

test('refresh factories coalesce until engage settles, never sending pre-promotion payloads', async () => {
  const { transport, plugin } = setup()
  await transport.engage(tracks, 0, 'none')
  let release!: () => void
  plugin.setQueueGate = new Promise<void>(r => { release = r })
  const engage = transport.engage(tracks3, 2, 'none')
  let evaluated = 0
  let activeIndex = 2
  transport.scheduleSync(() => { evaluated++; return { tracks: tracks3, activeIndex } })
  await tick()
  assert.equal(evaluated, 0, 'do not snapshot while engage is pending')
  activeIndex = 1 // promotion moved the audible song to its unique user slot
  transport.scheduleSync(() => { evaluated++; return { tracks: tracks3, activeIndex } })
  release()
  await engage
  await tick()
  assert.equal(evaluated, 1)
  assert.deepEqual(plugin.refreshCalls.map(p => p.activeIndex), [1])
})

test('in-flight refresh serializes a burst into one latest follow-up', async () => {
  const { transport, plugin } = setup()
  await transport.engage(tracks, 0, 'none')
  let release!: () => void
  plugin.refreshGate = new Promise<void>(r => { release = r })
  transport.scheduleSync(() => ({ tracks: tracks3, activeIndex: 0 }))
  await tick()
  transport.scheduleSync(() => ({ tracks: tracks3, activeIndex: 1 }))
  await tick()
  transport.scheduleSync(() => ({ tracks: tracks3, activeIndex: 2 }))
  await tick()
  assert.equal(plugin.refreshCalls.length, 1, 'no concurrent bridge refreshes')
  plugin.refreshGate = null
  release()
  await tick()
  assert.deepEqual(plugin.refreshCalls.map(p => p.activeIndex), [0, 2])
})

test('a throwing snapshot factory reports its failure and leaves later syncs usable', async () => {
  const { transport, plugin } = setup()
  await transport.engage(tracks, 0, 'none')
  const errors: unknown[][] = []
  const original = console.error
  console.error = (...args: unknown[]) => { errors.push(args) }
  try {
    transport.scheduleSync(() => { throw new Error('snapshot failed') })
    await tick()
    assert.equal(errors.length, 1)
    assert.match(String(errors[0][1]), /snapshot failed/)
    assert.equal(plugin.refreshCalls.length, 0)
    transport.scheduleSync(() => ({ tracks, activeIndex: 0 }))
    await tick()
    assert.equal(plugin.refreshCalls.length, 1)
  } finally {
    console.error = original
    transport.disengage()
  }
})

test('disengage invalidates a refresh waiting on an engage', async () => {
  const { transport, plugin } = setup()
  await transport.engage(tracks, 0, 'none')
  let release!: () => void
  plugin.setQueueGate = new Promise<void>(r => { release = r })
  const engage = transport.engage(tracks, 1, 'none')
  transport.scheduleSync(() => ({ tracks, activeIndex: 1 }))
  await tick()
  transport.disengage()
  release()
  await engage
  await tick()
  assert.equal(plugin.refreshCalls.length, 0)
})

test('server response failure cancels retries and preserves the current queue row', async () => {
  const { transport, client, timers } = setupTimed()
  const ended: TransportEndedEvent[] = []
  const states: string[] = []
  const retried: string[] = []
  transport.onTrackEnded = (e) => ended.push(e)
  transport.onPlaybackState = (s) => states.push(s)
  transport.onRetry = (id) => retried.push(id)
  await transport.init()
  await transport.engage(tracks, 0, 'none')
  client.callbacks!.onError('temporary cut')
  client.callbacks!.onError('Server returned HTML', 'stop')
  timers.fireAll()
  assert.deepEqual(ended, [])
  assert.deepEqual(retried, [])
  assert.equal(transport.lastTrackId, 't1')
  assert.equal(states.at(-1), 'paused')
  assert.equal(transport.loadFailed, true)
  await transport.engage(tracks, 0, 'none')
  assert.equal(transport.loadFailed, false)
})

test('a server error before engage settles remains paused', async () => {
  const { transport, client, plugin, timers } = setupTimed()
  await transport.init()
  let release!: () => void
  plugin.setQueueGate = new Promise<void>((resolve) => { release = resolve })
  const engaging = transport.engage(tracks, 0, 'none')
  client.callbacks!.onError('Server returned a login page', 'stop')
  release()
  assert.equal(await engaging, true)
  assert.equal(transport.loadFailed, true)
  assert.equal(timers.entries.length, 0)
})

test('pause cancels a pending retry instead of restarting playback later', async () => {
  const { transport, client, timers } = setupTimed()
  const retried: string[] = []
  transport.onRetry = (id) => retried.push(id)
  await transport.init()
  await transport.engage(tracks, 0, 'none')
  client.callbacks!.onError('temporary cut')
  await transport.pause()
  timers.fireAll()
  assert.deepEqual(retried, [])
})


test('remote Pause while already buffering cancels the JS retry without a bridge pause call', async () => {
  const { transport, client, plugin, timers } = setupTimed()
  const retried: string[] = []
  transport.onRetry = (id) => retried.push(id)
  await transport.init()
  await transport.engage(tracks, 0, 'none')
  client.callbacks!.onError('temporary cut')
  client.callbacks!.onPlaybackStateChanged(false, false)
  timers.fireAll()
  assert.deepEqual(retried, [])
  assert.deepEqual(plugin.commands, [])
})

test('buffering, interruption and legacy rendering-only events preserve JS retry ownership', async () => {
  for (const desiredPlaying of [true, undefined]) {
    const { transport, client, timers } = setupTimed()
    const retried: string[] = []
    transport.onRetry = (id) => retried.push(id)
    await transport.init()
    await transport.engage(tracks, 0, 'none')
    client.callbacks!.onError('temporary cut')
    client.callbacks!.onPlaybackStateChanged(false, desiredPlaying)
    timers.fireAll()
    assert.deepEqual(retried, ['t1'])
  }
})

test('late errors after local or remote Pause cannot recreate retries or consume rows', async () => {
  for (const remote of [false, true]) {
    const { transport, client, timers } = setupTimed()
    const retried: string[] = []
    const ended: TransportEndedEvent[] = []
    transport.onRetry = (id) => retried.push(id)
    transport.onTrackEnded = (event) => ended.push(event)
    await transport.init()
    await transport.engage(tracks, 0, 'none')
    if (remote) client.callbacks!.onPlaybackStateChanged(false, false)
    else await transport.pause()
    for (let index = 0; index < 5; index++) client.callbacks!.onError('late failure')
    timers.fireAll()
    assert.deepEqual(retried, [])
    assert.deepEqual(ended, [])
    assert.equal(timers.entries.length, 0)
    await transport.play()
    client.callbacks!.onError('new Play failed')
    timers.fireAll()
    assert.deepEqual(retried, ['t1'], 'a new explicit Play gets fresh retry ownership')
  }
})

test('a cancelled timer already queued cannot revive after Pause then Play', async () => {
  const { transport, client, timers } = setupTimed()
  const retried: string[] = []
  transport.onRetry = (id) => retried.push(id)
  await transport.init()
  await transport.engage(tracks, 0, 'none')
  client.callbacks!.onError('first failure')
  const obsolete = timers.entries[0].fn
  await transport.pause()
  await transport.play()
  client.callbacks!.onError('new failure')
  obsolete() // simulate cancellation racing an already queued callback
  assert.deepEqual(retried, [])
  timers.fireAll()
  assert.deepEqual(retried, ['t1'])
})

test('rendering-only teardown during retry reload preserves the bounded retry budget', async () => {
  const { transport, client, timers } = setupTimed()
  const ended: TransportEndedEvent[] = []
  transport.onTrackEnded = (event) => ended.push(event)
  await transport.init()
  await transport.engage(tracks, 0, 'none')
  for (let attempt = 0; attempt < 2; attempt++) {
    client.callbacks!.onError('persistent failure')
    timers.fireAll()
    const reload = transport.engage(tracks, 0, 'none')
    client.callbacks!.onPlaybackStateChanged(false) // internal setQueue stop, NOT user intent
    await reload
  }
  client.callbacks!.onError('still broken')
  assert.deepEqual(ended, [{ kind: 'natural', fromError: true }])
})

test('Pause during the legacy split engage prevents its second command from autoplaying', async () => {
  for (const remote of [false, true]) {
    const { transport, client, plugin } = setupTimed()
    await transport.init()
    let release!: () => void
    plugin.setQueueGate = new Promise<void>((resolve) => { release = resolve })
    const engaging = transport.engage(tracks, 0, 'none')
    if (remote) client.callbacks!.onPlaybackStateChanged(false, false)
    else await transport.pause()
    release()
    assert.equal(await engaging, true)
    assert.deepEqual(plugin.playTrackAtCalls, [{ index: 0, autoPlay: false }])
  }
})

test('a shared outage stops after three failed rows instead of consuming the queue', async () => {
  const { transport, client, timers } = setupTimed()
  const ended: TransportEndedEvent[] = []
  transport.onTrackEnded = (e) => ended.push(e)
  await transport.init()
  for (let index = 0; index < 3; index++) {
    await transport.engage(tracks3, index, 'none')
    if (index > 0) client.polling.at(-1)!.handler!({ trackId: 't1', position: 99, playing: true })
    for (let error = 0; error < 3; error++) client.callbacks!.onError('undecodable response')
  }
  assert.equal(ended.length, 2)
  assert.equal(transport.lastTrackId, 't3')
  assert.equal(timers.entries.filter((e) => !e.cancelled).length, 0)
})

test('confirmed playback resets the cross-track failure streak', async () => {
  const { transport, client } = setupTimed()
  const ended: TransportEndedEvent[] = []
  transport.onTrackEnded = (e) => ended.push(e)
  await transport.init()
  for (let index = 0; index < 3; index++) {
    await transport.engage(tracks3, index, 'none')
    const poll = client.polling.at(-1)!.handler!
    poll({ trackId: tracks3[index].trackId, position: 2, playing: true })
    for (let error = 0; error < 3; error++) client.callbacks!.onError('broken file')
  }
  assert.equal(ended.length, 3)
})


test('a retryable error before engage settles keeps its timer and failure state', async () => {
  const { transport, client, plugin, timers } = setupTimed()
  const retried: string[] = []
  transport.onRetry = (id) => retried.push(id)
  await transport.init()
  let release!: () => void
  plugin.setQueueGate = new Promise<void>((resolve) => { release = resolve })
  const engaging = transport.engage(tracks, 0, 'none')
  client.callbacks!.onError('connection lost')
  release()
  await engaging
  assert.equal(transport.loadFailed, true)
  timers.fireAll()
  assert.deepEqual(retried, ['t1'])
})
