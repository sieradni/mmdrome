import './stub-audio-worklet-node'
import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { get } from 'svelte/store'
import { audioManager } from '../src/lib/audioManager'
import { PlaybackManager } from '../src/lib/playbackManager'
import { currentTrack, playbackState, setCurrentTrack, setPlaybackState, type Track } from '../src/stores/appState'

class FakeElement {
  src = ''
  paused = true
  ended = false
  currentTime = 0
  playbackRate = 1
  playCalls = 0
  pauseCalls = 0
  /** What `play()` waits for: a slow or broken source in the tests below. */
  opens: Promise<void> = Promise.resolve()

  async play(): Promise<void> {
    this.playCalls++
    this.paused = false
    await this.opens
  }

  removeAttribute(): void {
    this.src = ''
  }

  load(): void {}

  pause(): void {
    this.pauseCalls++
    this.paused = true
  }
}

class FakeGain {
  value = 1
  scheduled: Array<{ value: number; time: number }> = []

  cancelScheduledValues(time: number): void {
    this.scheduled = this.scheduled.filter((event) => event.time < time)
  }

  setValueAtTime(value: number, time: number): void {
    if (time <= Date.now() / 1000) this.value = value
    this.scheduled.push({ value, time })
  }

  linearRampToValueAtTime(value: number, time: number): void {
    this.scheduled.push({ value, time })
  }
}

const tracks = ['first', 'second', 'third'].map((id): Track => ({
  trackId: id,
  title: id,
  artist: 'Artist',
  album: 'Album',
  duration: 30,
  fileType: 'mp3',
}))

function makeHarness(t: TestContext) {
  const previousTrack = get(currentTrack)
  const previousState = get(playbackState)
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'] })
  const manager = new (audioManager.constructor as new () => typeof audioManager)()
  const a = new FakeElement()
  const b = new FakeElement()
  const gainA = new FakeGain()
  const gainB = new FakeGain()
  Object.assign(manager, {
    _elA: a,
    _elB: b,
    _ctx: { state: 'running', get currentTime() { return Date.now() / 1000 } },
    _gainA: { gain: gainA },
    _gainB: { gain: gainB },
    _webAudioReady: true,
  })
  const playback = new PlaybackManager({ audioManager: manager, isNative: () => false })
  const transitions: string[] = []
  manager.crossfadeDuration = 6
  manager.crossfadeCurve = 'linear'
  manager.onTrackEnd = () => {
    const track = tracks[transitions.length + 1]
    transitions.push(track.trackId)
    setCurrentTrack(track)
  }
  a.src = tracks[0].trackId
  a.paused = false
  setCurrentTrack(tracks[0])
  setPlaybackState('playing')
  t.after(() => {
    manager.teardownCrossfadeMonitor()
    setCurrentTrack(previousTrack)
    setPlaybackState(previousState)
  })

  /** One monitor tick, and the microtasks a `play()` answer takes. */
  async function tick(ms = 100): Promise<void> {
    t.mock.timers.tick(ms)
    for (let i = 0; i < 5; i++) await Promise.resolve()
  }

  async function startFade(outgoing: FakeElement, next: Track): Promise<void> {
    outgoing.currentTime = 24
    manager.setNextTrack(next.trackId, 1, next.duration)
    await tick()
  }

  return { manager, playback, a, b, gainA, gainB, transitions, startFade, tick }
}

test('pausing a crossfade silences both songs and resumes only the committed song at its paused position', async (t) => {
  const h = makeHarness(t)
  await h.startFade(h.a, tracks[1])
  assert.deepEqual(h.transitions, ['second'])
  assert.equal(h.a.paused, false)
  assert.equal(h.b.paused, false)

  t.mock.timers.tick(400)
  h.b.currentTime = 0.4
  h.playback.pause()
  assert.equal(get(playbackState), 'paused')
  assert.equal(h.a.paused, true)
  assert.equal(h.b.paused, true)
  assert.equal(h.manager.isPlaying, false)
  assert.equal(h.gainB.value, 1)
  assert.equal(h.gainA.scheduled.some(({ time }) => time > Date.now() / 1000), false)
  assert.equal(h.gainB.scheduled.some(({ time }) => time > Date.now() / 1000), false)
  const outgoingPauses = h.a.pauseCalls

  h.playback.pause()
  t.mock.timers.tick(6000)
  assert.equal(h.a.pauseCalls, outgoingPauses)
  assert.equal(h.b.currentTime, 0.4)

  await h.playback.play()
  assert.equal(get(playbackState), 'playing')
  assert.equal(h.a.paused, true)
  assert.equal(h.a.playCalls, 0)
  assert.equal(h.b.paused, false)
  assert.equal(h.b.currentTime, 0.4)
  assert.deepEqual(h.transitions, ['second'])
})

test('rapid pause and resume let the next crossfade use both elements and retire on its own schedule', async (t) => {
  const h = makeHarness(t)
  await h.startFade(h.a, tracks[1])
  t.mock.timers.tick(400)
  h.playback.pause()
  await h.playback.play()

  await h.startFade(h.b, tracks[2])
  assert.deepEqual(h.transitions, ['second', 'third'])
  assert.equal(h.a.src, 'third')
  assert.equal(h.a.paused, false)
  assert.equal(h.b.paused, false)

  t.mock.timers.tick(5600) // Across the old retire deadline, before the new one.
  assert.equal(h.a.paused, false)
  assert.equal(h.b.paused, false)
  t.mock.timers.tick(400)
  assert.equal(h.a.paused, false)
  assert.equal(h.b.paused, true)
})

test('the transport button pauses both songs when the incoming song is buffering', async (t) => {
  const h = makeHarness(t)
  await h.startFade(h.a, tracks[1])
  setPlaybackState('buffering')

  h.playback.togglePlayPause()

  assert.equal(get(playbackState), 'paused')
  assert.equal(h.a.paused, true)
  assert.equal(h.b.paused, true)
})

test('pausing without a crossfade leaves a preloaded standby untouched', async (t) => {
  const h = makeHarness(t)
  h.b.src = tracks[1].trackId
  h.b.currentTime = 0.25
  h.manager.setNextTrack(h.b.src, 1, tracks[1].duration)
  h.playback.pause()
  await h.playback.play()

  assert.equal(h.a.paused, false)
  assert.equal(h.b.paused, true)
  assert.equal(h.b.pauseCalls, 0)
  assert.equal(h.b.playCalls, 0)
  assert.equal(h.b.currentTime, 0.25)
  h.a.currentTime = 24
  await h.tick()
  assert.deepEqual(h.transitions, ['second'])
})

test('a pause during audio context recovery supersedes the pending resume', async (t) => {
  const h = makeHarness(t)
  await h.startFade(h.a, tracks[1])
  h.playback.pause()

  let finishRecovery!: (ready: boolean) => void
  const ready = new Promise<boolean>((resolve) => { finishRecovery = resolve })
  const recovery = t.mock.method(h.manager, 'ensureWebAudioReady', () => ready)
  const pendingResume = h.playback.play()
  assert.equal(recovery.mock.callCount(), 1)

  h.playback.pause()
  finishRecovery(true)
  await pendingResume

  assert.equal(get(playbackState), 'paused')
  assert.equal(h.manager.isPlaying, false)
  assert.equal(h.b.playCalls, 1)
})

// ── All or nothing: a proper fade, or the song ends and the next starts ────

test('nothing is switched until the next song really plays', async (t) => {
  const h = makeHarness(t)
  let open!: () => void
  h.b.opens = new Promise((resolve) => { open = resolve })
  await h.startFade(h.a, tracks[1])
  assert.equal(h.b.playCalls, 1, 'the next song is starting')
  assert.equal(h.gainB.value, 0, 'without a sound')
  assert.deepEqual(h.transitions, [])
  assert.equal(h.gainA.value, 1, 'the song that plays is untouched')

  h.a.currentTime = 25
  open()
  await h.tick()
  assert.deepEqual(h.transitions, ['second'])
  // 5 of the 6 seconds were left, so the fade lasts 5 and ends with the song.
  const end = Math.max(...h.gainB.scheduled.map((event) => event.time))
  assert.ok(Math.abs(end - Date.now() / 1000 - 5) < 0.2)
  assert.equal(h.gainB.scheduled.at(-1)?.value, 1)
  assert.equal(h.gainA.scheduled.at(-1)?.value, 0)
})

test('a next song that is too slow is dropped, and the song plays to its end', async (t) => {
  const h = makeHarness(t)
  let open!: () => void
  h.b.opens = new Promise((resolve) => { open = resolve })
  await h.startFade(h.a, tracks[1])
  h.a.currentTime = 27.5
  await h.tick()
  assert.equal(h.b.paused, true)
  assert.equal(h.b.currentTime, 0)
  open()
  await h.tick()
  assert.deepEqual(h.transitions, [], 'a late answer does not switch')
  assert.equal(h.a.paused, false)
  assert.equal(h.b.paused, true)
})

test('a next song that cannot open never fades, and is not hammered', async (t) => {
  const h = makeHarness(t)
  h.b.opens = Promise.reject(new Error('NotSupportedError'))
  h.b.opens.catch(() => {})
  await h.startFade(h.a, tracks[1])
  for (let i = 0; i < 5; i++) await h.tick()
  assert.deepEqual(h.transitions, [])
  assert.equal(h.b.playCalls, 1)
  assert.equal(h.a.paused, false)
})

test('pausing, cancelling or seeking while the next song starts stops it', async (t) => {
  const interrupts: Array<[string, (h: ReturnType<typeof makeHarness>) => void]> = [
    ['pause', (h) => h.playback.pause()],
    ['cancel', (h) => h.manager.cancelNextTrack()],
    ['seek', (h) => { h.a.currentTime = 10; h.manager.markUserSeeked(10) }],
  ]
  for (const [name, interrupt] of interrupts) {
    await t.test(name, async (t) => {
      const h = makeHarness(t)
      let open!: () => void
      h.b.opens = new Promise((resolve) => { open = resolve })
      await h.startFade(h.a, tracks[1])
      interrupt(h)
      open()
      await h.tick(0)
      assert.equal(h.b.paused, true)
      assert.deepEqual(h.transitions, [])
    })
  }
})

test('the next song loads ahead of the fade, and is let go when the queue changes', async (t) => {
  const h = makeHarness(t)
  h.a.currentTime = 10
  h.manager.setNextTrack('second', 1, 30)
  await h.tick()
  assert.equal(h.b.src, '', 'too early')
  h.a.currentTime = 15
  await h.tick()
  assert.equal(h.b.src, 'second')
  assert.equal(h.b.playCalls, 0)
  h.manager.setNextTrack('third', 1, 30)
  assert.equal(h.b.src, '')
  await h.tick()
  assert.equal(h.b.src, 'third')
})

test('a seek into the window holds through a queue change and ends when the playhead goes back', async (t) => {
  const h = makeHarness(t)
  h.manager.setNextTrack('second', 1, 30)
  h.a.currentTime = 25
  h.manager.markUserSeeked(25)
  h.manager.setNextTrack('third', 1, 30)
  await h.tick()
  assert.deepEqual(h.transitions, [], 'editing the queue does not bring the fade back')

  h.a.currentTime = 20
  h.manager.markUserSeeked(20)
  await h.tick()
  h.a.currentTime = 24
  await h.tick()
  assert.equal(h.transitions.length, 1)
})

test('the fade follows the playback speed and a setting changed in the middle of a song', async (t) => {
  const h = makeHarness(t)
  h.manager.setNextTrack('second', 1, 30)
  h.manager.crossfadeDuration = 0
  h.a.currentTime = 24
  await h.tick()
  assert.deepEqual(h.transitions, [])
  h.manager.crossfadeDuration = 6
  Object.assign(h.manager, { _speed: 2 })
  h.a.currentTime = 18
  await h.tick()
  assert.deepEqual(h.transitions, ['second'], '12 s of the song are 6 s on the clock')
})

test('a next song that failed once is loaded again after seeking back', async (t) => {
  const h = makeHarness(t)
  h.b.opens = Promise.reject(new Error('NotSupportedError'))
  h.b.opens.catch(() => {})
  await h.startFade(h.a, tracks[1])
  assert.equal(h.b.src, '', 'the broken source is let go')
  h.b.opens = Promise.resolve()
  h.a.currentTime = 15
  h.manager.markUserSeeked(15)
  await h.tick()
  assert.equal(h.b.src, 'second')
  h.a.currentTime = 24
  await h.tick()
  assert.deepEqual(h.transitions, ['second'])
})
