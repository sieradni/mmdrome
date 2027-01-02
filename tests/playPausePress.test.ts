// One press, one effect (A27–A29). The real manager and the real transports run
// over elements that behave like a browser's where it matters here: pause()
// rejects a pending play() with AbortError, `src = ''` reads back as the page's
// address, and play/pause events arrive later. The Swift half of the same rules
// is in PlaybackControlTests.swift and PlayIntentTests.swift.

import './stub-audio-worklet-node'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { get } from 'svelte/store'
import { db } from '../src/lib/db'
import {
  currentTime, currentTrack, engineUnavailable, library, playbackState, queue, setCurrentTrack, setPlaybackState, type Track,
} from '../src/stores/appState'
import { offlineNotice } from '../src/stores/offlineDownloads'
import { PlaybackManager } from '../src/lib/playbackManager'
import { audioManager } from '../src/lib/audioManager'
import { setCachedConfig } from '../src/lib/navidromeApi'
import { NativeTransport } from '../src/lib/playbackCore/nativeTransport'
import { WebTransport } from '../src/lib/playbackCore/webTransport'
import { WebBgTransport, type WebBgEngine } from '../src/lib/playbackCore/webBgTransport'

Object.getPrototypeOf(db.playQueue).put = (async () => undefined) as never

const PAGE = 'http://app.test/mmdrome/'
const wait = (ms = 15): Promise<void> => new Promise((r) => setTimeout(r, ms))
const named = (name: string): Error => Object.assign(new Error(name), { name })

class El {
  private _src: string | null = null
  private pending: ((e: Error) => void) | null = null
  private listeners: Record<string, Array<(e: unknown) => void>> = {}
  currentTime = 0
  duration = 300
  playbackRate = 1
  paused = true
  ended = false
  readyState = 4
  error: { code: number; message: string } | null = null
  refuse: string | null = null
  startDelay = 0
  plays = 0
  buffered = { length: 0, end: () => 0 }

  get src(): string { return this._src === null ? '' : this._src === '' ? PAGE : this._src }
  set src(v: string) { this._src = v; this.error = null; this.ended = false; this.reject() }
  removeAttribute(): void { this._src = null }
  load(): void { this.paused = true; this.reject() }
  private reject(): void { this.pending?.(named('AbortError')); this.pending = null }
  addEventListener(t: string, f: (e: unknown) => void): void { (this.listeners[t] ??= []).push(f) }
  removeEventListener(t: string, f: (e: unknown) => void): void {
    this.listeners[t] = (this.listeners[t] ?? []).filter((x) => x !== f)
  }
  fire(t: string): void { for (const f of [...(this.listeners[t] ?? [])]) f({ target: this }) }
  play(): Promise<void> {
    this.plays++
    if (this.error || this.src === PAGE || this.src === '') return Promise.reject(named('NotSupportedError'))
    if (this.refuse) return Promise.reject(named(this.refuse))
    if (this.paused) { this.paused = false; queueMicrotask(() => this.fire('play')) }
    if (!this.startDelay) return Promise.resolve()
    return new Promise((ok, no) => {
      this.pending = no
      setTimeout(() => { if (this.pending === no) { this.pending = null; ok() } }, this.startDelay)
    })
  }
  pause(): void {
    if (this.paused) return
    this.paused = true
    this.reject()
    queueMicrotask(() => this.fire('pause'))
  }
  get audible(): boolean { return !this.paused && !this.ended }
  /** The server dropped the song. */
  breakSource(): void { this.error = { code: 2, message: 'network' }; this.fire('error') }
  finish(): void { this.paused = true; this.ended = true; this.fire('ended') }
}

const track = (n: number): Track =>
  ({ trackId: `navidrome-t${n}`, title: `T${n}`, artist: 'A', album: 'L', duration: 300, fileType: 'mp3' })
const tracks = [track(1), track(2)]

const qm = {
  getCombinedQueue: () => tracks.map((t) => t.trackId),
  findTrack: (id: string) => tracks.find((t) => t.trackId === id) ?? null,
  advanceTo: (i: number) => queue.update((q) => ({ ...q, activeIndex: i })),
  advanceQueue: () => {
    const next = get(queue).activeIndex + 1
    if (next >= tracks.length) return null
    queue.update((q) => ({ ...q, activeIndex: next }))
    return tracks[next]
  },
  endHandOrder() {}, promoteActiveTrack() {}, replenishAutoQueue() {}, reshuffleForWrap: () => false,
}
const stm = {
  clearPendingStop() {}, consumePendingStop: () => false, isEndOfTrackArmed: () => false, parkAtEnd() {},
  async rearmAfterSnapshot() {},
}

function reset(active: number): void {
  queue.set({ userQueue: tracks.map((t) => t.trackId), autoQueue: [], recentTrackIds: [], activeIndex: active })
  library.set(tracks)
  setCurrentTrack(null)
  setPlaybackState('stopped')
  currentTime.set(0)
  engineUnavailable.set(false)
  offlineNotice.set(null)
  setCachedConfig({ baseUrl: 'https://srv.example', username: 'u', password: 'p' })
}

type Press = { togglePlayPause(): void; play(): Promise<void>; pause(): void; next(): Promise<void>; playTrackAt(i: number): Promise<void> }

async function web(active = 0) {
  reset(active)
  const fg = new El()
  const bgEl = new El()
  const am = {
    a: fg, b: new El(), activeElement: fg, playbackElement: fg, isIOS: false, onTrackEnd: null, audible: true, preamp: null,
    pause: () => fg.pause(), createBgElement: () => bgEl, getTransitionOffset: () => 0,
    ensureWebAudioReady: async () => true, confirmAudible: async () => am.audible, reviveContext: async () => {},
    finishCrossfade() {}, setMasterVolume() {}, setReplayGainMode() {}, applyReplayGain() {}, reapplyEffects() {},
    setNextTrack() {}, cancelNextTrack() {}, teardownCrossfadeMonitor() {}, resumeCrossfadeAfterBgExit() {},
  }
  const m = new PlaybackManager({
    audioManager: am, queueManager: qm, sleepTimerManager: stm, isNative: () => false,
  } as never)
  const inner = m as unknown as {
    _webTransport: WebTransport; _bgTransport: WebBgTransport; _bgFacts(): never
    _onTrackEnded(e: boolean): Promise<void>; _loadAndPlay(t: Track): Promise<void>; _handleBgLoad(t: never, d: never): Promise<void>
  }
  // The wiring of _initWeb, without the parts that need a page.
  const transport = new WebTransport(am as never)
  inner._webTransport = transport
  transport.onTrackEnded = (e) => { if (e.kind === 'natural') void inner._onTrackEnded(e.fromError) }
  transport.onRetry = (id) => { const t = qm.findTrack(id); if (t && get(currentTrack)?.trackId === id) void inner._loadAndPlay(t) }
  transport.onPlaybackState = (s) => { if (!(inner._bgTransport.engaged && s === 'paused')) setPlaybackState(s) }
  await transport.init()
  const bg = new WebBgTransport(am as unknown as WebBgEngine, { facts: () => inner._bgFacts(), fgElement: () => fg as never },
    { interval: () => () => {} })
  inner._bgTransport = bg
  bg.onLoad = (t, d) => inner._handleBgLoad(t as never, d as never)
  bg.onSilent = () => { if (get(playbackState) !== 'stopped') setPlaybackState('paused') }
  bg.init()
  const press = async (): Promise<void> => { m.togglePlayPause(); await wait() }
  return { m: m as unknown as Press, am, fg, bgEl, bg, press }
}

test('case 3: another app takes the audio in the background — one Play on the lock screen plays', async () => {
  const h = await web()
  await h.press()
  await h.bg.handleVisibility(true)
  await wait()
  assert.equal(h.bgEl.audible, true)
  h.bgEl.pause() // iOS, not the user
  await wait()
  assert.equal(get(playbackState), 'paused')
  void h.m.play()
  await wait()
  assert.equal(h.bgEl.audible, true)
  assert.equal(get(playbackState), 'playing')
})

test('case 3: the same when iOS froze the page before its pause event', async () => {
  const h = await web()
  await h.press()
  await h.bg.handleVisibility(true)
  await wait()
  h.bgEl.paused = true
  void h.m.play()
  await wait()
  assert.equal(h.bgEl.audible, true)
})

test('case 3: after reopening the app the first press plays', async () => {
  const h = await web()
  await h.press()
  await h.bg.handleVisibility(true)
  await wait()
  h.bgEl.paused = true
  await h.bg.handleVisibility(false)
  await wait()
  assert.equal(get(playbackState), 'paused')
  await h.press()
  assert.equal(h.fg.audible, true)
})

test('case 3: a refused Play in the background gives the button back', async () => {
  const h = await web()
  await h.press()
  await h.bg.handleVisibility(true)
  await wait()
  h.m.pause()
  await wait()
  h.bgEl.refuse = 'NotAllowedError'
  void h.m.play()
  await wait()
  assert.equal(get(playbackState), 'paused')
  h.bgEl.refuse = null
  void h.m.play()
  await wait()
  assert.equal(h.bgEl.audible, true)
})

test('case 4: after the queue finished, one press plays', async () => {
  const h = await web(1)
  await h.press()
  h.fg.finish()
  await wait()
  assert.equal(get(playbackState), 'stopped')
  assert.equal(h.fg.src, '', 'no address is left behind that Play could take for a song')
  await h.press()
  assert.equal(h.fg.audible, true)
  assert.equal(get(playbackState), 'playing')
})

test('case 5: sound that the context holds back is not shown as playing', async () => {
  const h = await web()
  await h.press()
  await h.press()
  h.am.audible = false
  await h.press()
  assert.equal(get(playbackState), 'paused')
  assert.match(get(offlineNotice) ?? '', /press play again/i)
  h.am.audible = true
  await h.press()
  assert.equal(h.fg.audible, true)
})

test('case 5: a song picked while the context is held back is not shown as playing', async () => {
  const h = await web()
  h.am.audible = false
  await h.press()
  assert.equal(h.fg.audible, false)
  assert.equal(get(playbackState), 'paused')
  h.am.audible = true
  await h.press()
  assert.equal(h.fg.audible, true)
  assert.equal(get(currentTrack)?.trackId, tracks[0].trackId)
})

test('case 5: locking the phone while the context is asked keeps the song playing', async () => {
  const h = await web()
  let answer = (_: boolean): void => {}
  h.am.confirmAudible = () => new Promise((r) => { answer = r })
  await h.press()
  await h.bg.handleVisibility(true)
  await wait()
  answer(false) // iOS suspended the context with the page
  await wait()
  assert.equal(h.bgEl.audible, true)
  assert.equal(get(playbackState), 'playing')
})

test('case 5: a context whose resume never settles does not hold Play back', async () => {
  const am = new (audioManager.constructor as new () => typeof audioManager)()
  const state = am as unknown as { _ctx: unknown; _webAudioReady: boolean }
  state._ctx = { state: 'suspended', suspend: () => new Promise(() => {}), resume: () => new Promise(() => {}) }
  state._webAudioReady = true
  const started = Date.now()
  await am.ensureWebAudioReady()
  assert.equal(await am.confirmAudible(), false)
  assert.ok(Date.now() - started < 4000)
})

test('case 6: a refused resume says so', async () => {
  const h = await web()
  await h.press()
  await h.press()
  h.fg.refuse = 'NotAllowedError'
  await h.press()
  assert.equal(get(playbackState), 'paused')
  assert.match(get(offlineNotice) ?? '', /press play again/i)
})

test('case 7: a queue that ends in the background shows paused, and one press plays', async () => {
  const h = await web(1)
  await h.press()
  await h.bg.handleVisibility(true)
  await wait()
  h.bgEl.currentTime = 300
  h.bgEl.finish()
  await wait()
  assert.equal(get(playbackState), 'paused')
  await h.bg.handleVisibility(false)
  await wait()
  await h.press()
  assert.equal(h.fg.audible, true)
  assert.equal(h.fg.currentTime, 0)
})

test('case 9: Pause while the song starts holds, and the next press plays it', async () => {
  const h = await web()
  h.fg.startDelay = 300
  h.m.togglePlayPause()
  await wait()
  h.m.pause()
  await wait(1300) // the old retry came after one second
  assert.equal(h.fg.audible, false)
  assert.equal(h.fg.plays, 1)
  assert.equal(get(playbackState), 'paused')
  h.fg.startDelay = 0
  await h.press()
  assert.equal(h.fg.audible, true)
  assert.equal(get(currentTrack)?.trackId, tracks[0].trackId)
})

test('case 9: Pause while the source still resolves holds', async () => {
  const h = await web()
  let release = (): void => {}
  h.am.ensureWebAudioReady = () => new Promise((r) => { release = () => r(true) })
  void h.m.playTrackAt(1)
  await wait()
  h.m.pause()
  release()
  await wait()
  assert.equal(h.fg.audible, false)
  assert.equal(get(playbackState), 'paused')
  assert.equal(get(currentTrack)?.trackId, tracks[1].trackId)
})

test('case 9: Play after that Pause wins again', async () => {
  const h = await web()
  let release: Array<() => void> = []
  h.am.ensureWebAudioReady = () => new Promise((r) => { release.push(() => r(true)) })
  void h.m.playTrackAt(0)
  await wait()
  h.m.pause()
  void h.m.play()
  await wait()
  for (const r of release) r()
  release = []
  await wait()
  for (const r of release) r()
  await wait()
  assert.equal(h.fg.audible, true)
  assert.equal(get(playbackState), 'playing')
})

test('case 10: Pause cancels a pending retry, and Play goes on at the same place', async () => {
  const h = await web()
  await h.press()
  currentTime.set(42)
  h.fg.breakSource()
  h.m.pause()
  await wait(1300)
  assert.equal(h.fg.audible, false)
  assert.equal(get(playbackState), 'paused')
  await h.press()
  assert.equal(h.fg.audible, true)
  assert.equal(h.fg.currentTime, 42)
})

test('case 11: Pause right after a skip in the background holds', async () => {
  const h = await web()
  await h.press()
  await h.bg.handleVisibility(true)
  await wait()
  void h.m.next()
  h.m.pause()
  await wait()
  assert.equal(h.bgEl.audible, false)
  assert.equal(get(playbackState), 'paused')
  void h.m.play()
  await wait()
  assert.equal(h.bgEl.audible, true)
  assert.match(h.bgEl.src, /t2/)
  h.m.pause()
  await wait()
  assert.equal(h.bgEl.audible, false)
})

// ── native: the plugin answers the way BackgroundAudioPlugin.swift does ─────

async function native() {
  reset(0)
  const n = { playing: false, desired: false, canStart: true, buffering: false, delay: 0, log: [] as string[] }
  type Callbacks = Parameters<ConstructorParameters<typeof NativeTransport>[0]['init']>[0]
  let cb!: Callbacks
  const emit = (): void => {
    n.playing = n.desired && n.canStart && !n.buffering
    cb.onPlaybackStateChanged(n.playing, n.desired, n.desired && !n.playing && n.canStart)
  }
  const plugin = {
    async setQueueAndPlay(o: { activeIndex: number; autoPlay?: boolean }) {
      n.log.push(`load@${o.activeIndex}:${o.autoPlay}`)
      if (n.delay) await wait(n.delay)
      n.desired = o.autoPlay !== false
      emit()
    },
    async play() { n.log.push('play'); n.desired = true; emit() },
    async pause() { n.log.push('pause'); n.desired = false; emit() },
    async seek() {}, async refreshQueue() {}, async setLoopMode() {}, async setQueue() {}, async playTrackAt() {},
    async getState() { return {} },
  }
  const nt = new NativeTransport({ async init(c: Callbacks) { cb = c }, setPositionPolling() {}, plugin: () => plugin, async destroy() {} } as never)
  nt.onPlaybackState = (s) => setPlaybackState(s)
  await nt.init()
  const m = new PlaybackManager({ queueManager: qm, sleepTimerManager: stm, nativeTransport: nt, isNative: () => true } as never)
  return { m: m as unknown as Press, n, emit, cb: () => cb, press: async () => { m.togglePlayPause(); await wait() } }
}

test('case 2: iOS refuses to start — the button stays on Play and the next press plays', async () => {
  const h = await native()
  await h.press()
  await h.press()
  h.n.canStart = false
  await h.press()
  assert.equal(get(playbackState), 'paused')
  h.n.canStart = true
  await h.press()
  assert.equal(h.n.playing, true)
  assert.equal(get(playbackState), 'playing')
})

test('case 2: a song picked while iOS refuses is not shown as playing either', async () => {
  const h = await native()
  h.n.canStart = false
  await h.m.playTrackAt(1)
  assert.equal(get(playbackState), 'paused')
})

test('case 11: Pause while a load is queued — the queued song loads silently', async () => {
  const h = await native()
  h.n.delay = 30
  void h.m.playTrackAt(1)
  void h.m.playTrackAt(0)
  await wait(5)
  h.m.pause()
  await wait(120)
  assert.deepEqual(h.n.log, ['load@1:true', 'pause', 'load@0:false'])
  assert.equal(h.n.playing, false)
  assert.equal(get(playbackState), 'paused')
  await h.press()
  assert.equal(h.n.playing, true)
})

test('case 12: while buffering one press pauses', async () => {
  const h = await native()
  await h.press()
  h.n.buffering = true
  h.emit()
  assert.equal(get(playbackState), 'buffering')
  await h.press()
  assert.equal(get(playbackState), 'paused')
  assert.equal(h.n.desired, false)
})
