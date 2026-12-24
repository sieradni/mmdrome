// Pins what the iOS engine is sent when the equalizer changes: always the newest
// setting, one call at a time, and in the end a response for every usual sample
// rate (nativeEqSender). The other side is pinned in EqResponseTests.swift.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { NativeEqSender } from '../src/lib/eq/nativeEqSender'
import type { NativeEqResponse } from '../src/lib/nativePlugin'

/** An engine that answers when the test says so. */
function engineAt(rate: number) {
  const calls: NativeEqResponse[][] = []
  const waiting: (() => void)[] = []
  const rates: number[] = []
  const engine = {
    rate,
    broken: false,
    calls,
    /** The rates each call had a response for. */
    get sent() {
      return calls.map((responses) => responses.map((r) => r.sampleRate))
    },
    /** Every rate the app was told. */
    told: rates,
    async answer() {
      waiting.shift()!()
      await new Promise((resolve) => setImmediate(resolve))
    },
  }
  const sender = new NativeEqSender(
    {
      setEq: ({ responses }) =>
        new Promise((resolve, reject) => {
          calls.push(responses)
          waiting.push(() => (engine.broken ? reject(new Error('no bridge')) : resolve({ sampleRate: engine.rate })))
        }),
    },
    (sampleRate) => rates.push(sampleRate)
  )
  return { engine, sender }
}

/** A setting that can be told apart in what is sent. */
const level = (value: number) => (sampleRate: number) => ({ sampleRate, channels: [Float32Array.of(value)] })
const levels = (responses: NativeEqResponse[]) =>
  responses.map((r) => new Float32Array(Uint8Array.from(atob(r.data), (c) => c.charCodeAt(0)).buffer)[0])

test('the first setting is sent for every usual rate, because the rate in use is not known yet', async () => {
  const { engine, sender } = engineAt(44100)
  sender.set(level(1))
  assert.deepEqual(engine.sent, [[44100, 48000]])
  await engine.answer()
  assert.deepEqual(engine.told, [44100])
  assert.equal(engine.calls.length, 1, 'the engine has what it needs')
})

test('a drag sends only the rate in use and only the newest setting, and every rate once it is over', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { engine, sender } = engineAt(48000)
  sender.set(level(1))
  await engine.answer()

  sender.set(level(2))
  sender.set(level(3))
  sender.set(level(4))
  assert.deepEqual(engine.sent.slice(1), [[48000]], 'one call at a time')
  await engine.answer()
  assert.deepEqual(engine.sent.slice(1), [[48000], [48000]])
  assert.deepEqual(engine.calls.slice(1).map(levels), [[2], [4]], 'the 3 was outdated before its turn')
  await engine.answer()

  t.mock.timers.tick(299)
  assert.equal(engine.calls.length, 3)
  t.mock.timers.tick(1)
  assert.deepEqual(engine.sent[3], [44100, 48000])
  assert.deepEqual(levels(engine.calls[3]), [4, 4])
  await engine.answer()
  assert.equal(engine.calls.length, 4)
})

test('an engine at an unusual rate is sent a response for it', async () => {
  const { engine, sender } = engineAt(24000)
  sender.set(level(1))
  await engine.answer()
  assert.deepEqual(engine.sent, [[44100, 48000], [44100, 48000, 24000]])
  await engine.answer()
  assert.equal(engine.calls.length, 2)
  assert.deepEqual(engine.told, [24000])
})

test('a rebuild at another rate brings the setting again', async () => {
  const { engine, sender } = engineAt(48000)
  sender.set(level(1))
  await engine.answer()
  sender.setRate(48000)
  assert.equal(engine.calls.length, 1, 'nothing new')
  engine.rate = 16000
  sender.setRate(16000)
  assert.deepEqual(engine.sent[1], [44100, 48000, 16000])
  assert.deepEqual(engine.told, [48000, 16000])
})

test('a setting that changes nothing sends no response', async () => {
  const { engine, sender } = engineAt(48000)
  sender.set(() => null)
  assert.deepEqual(engine.calls, [[]])
})

test('a failed call does not block the next one', async () => {
  const { engine, sender } = engineAt(48000)
  engine.broken = true
  sender.set(level(1))
  await engine.answer()
  engine.broken = false
  sender.set(level(2))
  assert.deepEqual(levels(engine.calls[1]), [2, 2])
})

test('the paths follow one another as little-endian floats', async () => {
  const { engine, sender } = engineAt(48000)
  sender.set((sampleRate) => ({ sampleRate, channels: [Float32Array.of(1, 0.5), Float32Array.of(-0.25, 0)] }))
  // EqResponseTests.swift reads this same text.
  assert.deepEqual(engine.calls[0][1], { sampleRate: 48000, paths: 2, data: 'AACAPwAAAD8AAIC+AAAAAA==' })
})
