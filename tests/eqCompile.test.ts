// Pins the one compiler behind both engines: what comes out of a config is the
// sound its lines describe, on both sides, at every sample rate.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { runApoConfig } from '../src/lib/eq/apoProgram'
import { baseLength, compileEq, impulseLength, type EqImpulse } from '../src/lib/eq/eqCompile'
import { convolve, fft } from '../src/lib/eq/eqFft'
import { bandsOps } from '../src/lib/eq/eqOps'
import { headroomDb, logFrequencies, measureImpulse, responseDb } from '../src/lib/eq/eqResponse'
import { wavFile } from './wavFile'

const config = (text: string, sampleRate = 48000) =>
  runApoConfig([{ name: 'config.txt', text }], { sampleRate }).ops

const grid = logFrequencies(200)

/** The biggest difference between two curves, in dB. */
function apart(a: Float64Array, b: Float64Array): number {
  return a.reduce((worst, v, i) => Math.max(worst, Math.abs(v - b[i])), 0)
}

/** The level at one frequency, summed directly, without a grid of bins. */
function levelOf(impulse: Float32Array, hz: number, sampleRate: number): number {
  let re = 0
  let im = 0
  impulse.forEach((v, n) => {
    re += v * Math.cos((2 * Math.PI * hz * n) / sampleRate)
    im -= v * Math.sin((2 * Math.PI * hz * n) / sampleRate)
  })
  return 20 * Math.log10(Math.hypot(re, im))
}

function assertSameCurve(text: string, limit: number, sampleRate = 48000): EqImpulse {
  const ops = config(text, sampleRate)
  const impulse = compileEq(ops, sampleRate)
  const drawn = responseDb(ops, sampleRate, grid)
  const played = measureImpulse(impulse, grid)
  for (const side of ['left', 'right'] as const) {
    const error = apart(drawn[side], played[side])
    assert.ok(error <= limit, `${side} is ${error.toFixed(3)} dB off for ${text.slice(0, 60)}`)
  }
  return impulse
}

test('the transform is its own inverse', () => {
  const re = Float64Array.from({ length: 64 }, (_, i) => Math.sin(i * 1.7) + (i % 5))
  const im = Float64Array.from({ length: 64 }, (_, i) => Math.cos(i * 0.3))
  const [x, y] = [re.slice(), im.slice()]
  fft(x, y)
  // Bin 0 is the sum.
  assert.ok(Math.abs(x[0] - re.reduce((a, b) => a + b)) < 1e-9)
  fft(x, y, true)
  assert.ok(apart(x, re) < 1e-12 && apart(y, im) < 1e-12)
})

test('fast convolution equals the direct sum', () => {
  const x = Float64Array.from({ length: 50 }, (_, i) => Math.sin(i * i))
  const h = Float64Array.from({ length: 33 }, (_, i) => Math.cos(i * 3) / (i + 1))
  const direct = Float64Array.from({ length: 70 }, (_, n) =>
    h.reduce((sum, v, k) => sum + v * (x[n - k] ?? 0), 0)
  )
  assert.ok(apart(convolve(x, h, 70), direct) < 1e-12)
})

test('no lines leave the sound alone', () => {
  const { channels } = compileEq([], 48000)
  assert.equal(channels.length, 1)
  assert.equal(channels[0][0], 1)
  assert.ok(channels[0].subarray(1).every((v) => v === 0))
})

test('every filter type plays the curve that is drawn', () => {
  for (const line of [
    'Filter: ON PK Fc 1000 Hz Gain 6 dB Q 1.41',
    'Filter: ON PK Fc 60 Hz Gain -9 dB Q 4',
    'Filter: ON PK Fc 3000 Hz Gain 4 dB BW Oct 0.33',
    'Filter: ON LS Fc 300 Hz Gain 5 dB',
    'Filter: ON LS 12dB Fc 200 Hz Gain -5 dB',
    'Filter: ON HS Fc 4000 Hz Gain -6 dB Q 0.9',
    'Filter: ON LSC Fc 105 Hz Gain 5.5 dB Q 0.71',
    'Filter: ON HSC 6 dB Fc 10000 Hz Gain 3 dB',
    'Filter: ON LPQ Fc 8000 Hz Q 0.7',
    'Filter: ON HP Fc 30 Hz',
    'Filter: ON BP Fc 1000 Hz Q 0.5',
    'Filter: ON AP Fc 900 Hz Q 0.707',
    'Filter: ON IIR Order 2 Coefficients 0.2 0.4 0.2 1 -0.5 0.3',
    'Filter: ON IIR Order 3 Coefficients 0.2 0.4 0.2 0.1 1 -0.5 0.3 -0.1',
  ]) {
    assertSameCurve(line, 0.1)
  }
})

test('a real headphone config plays the curve that is drawn', () => {
  const impulse = assertSameCurve(
    `Preamp: -6.4 dB
Filter 1: ON LSC Fc 105 Hz Gain 6.2 dB Q 0.70
Filter 2: ON PK Fc 129 Hz Gain -3.1 dB Q 0.51
Filter 3: ON PK Fc 2154 Hz Gain -1.8 dB Q 2.10
Filter 4: ON PK Fc 5472 Hz Gain -4.7 dB Q 5.93
Filter 5: ON HSC Fc 10000 Hz Gain 2.2 dB Q 0.70
GraphicEQ: 20 -1.7; 31.5 -1.7; 50 -4.3; 80 -4; 160 -2.8; 315 -2.1; 1000 0; 2500 1.4; 4000 -3; 9000 2; 16000 -4`,
    0.12
  )
  assert.equal(impulse.channels.length, 1)
  assert.equal(impulse.channels[0].length, 16384)
})

test('GraphicEQ holds its end values and goes straight in between', () => {
  const impulse = compileEq(config('GraphicEQ: 100 6; 1000 -6'), 48000)
  const at = measureImpulse(impulse, Float64Array.of(20, 100, Math.sqrt(100 * 1000), 1000, 15000)).left
  ;[6, 6, 0, -6, -6].forEach((db, i) => assert.ok(Math.abs(at[i] - db) < 0.05, `${at[i]} is not ${db}`))
})

test('several GraphicEQ lines add up', () => {
  const both = compileEq(config('GraphicEQ: 100 6; 1000 -6\nGraphicEQ: 20 -2; 20000 3'), 48000)
  const drawn = responseDb(config('GraphicEQ: 100 6; 1000 -6\nGraphicEQ: 20 -2; 20000 3'), 48000, grid)
  assert.ok(apart(measureImpulse(both, grid).left, drawn.left) < 0.06)
})

test('the ten bands are heard at the value of their knob', () => {
  const gains = [6, 5, 4, 2, 0, -3, 12, -12, 5, 8]
  const impulse = compileEq(bandsOps(gains), 44100)
  const heard = measureImpulse(impulse, Float64Array.of(31, 62, 125, 250, 500, 1000, 2000, 4000, 8000, 16000)).left
  gains.forEach((db, i) => assert.ok(Math.abs(heard[i] - db) < 0.1, `band ${i}: ${heard[i]} is not ${db}`))
  assert.deepEqual(bandsOps(gains.map(() => 0)), [])
})

test('other sample rates sound the same', () => {
  const text = 'Preamp: -3 dB\nFilter: ON PK Fc 90 Hz Gain 5 dB Q 1\nGraphicEQ: 25 2; 100 -3; 1000 0; 8000 4'
  for (const rate of [44100, 48000, 96000, 192000]) {
    const { channels } = assertSameCurve(text, 0.1, rate)
    // The same stretch of time, so the bass is as exact.
    assert.ok(channels[0].length / rate >= 0.34, `${channels[0].length} at ${rate}`)
  }
  assert.deepEqual([44100, 48000, 88200, 96000, 192000].map(baseLength), [16384, 16384, 32768, 32768, 65536])
})

test('a narrow bass filter gets the length it rings for', () => {
  const length = (text: string) => impulseLength(config(text), 48000)
  assert.equal(length('Filter: ON PK Fc 1000 Hz Gain 12 dB Q 10'), 16384)
  assert.equal(length('Filter: ON LSC Fc 105 Hz Gain 6 dB Q 0.7'), 16384)
  assert.equal(length('Filter: ON PK Fc 30 Hz Gain 12 dB Q 10'), 65536)
  assert.equal(length('Filter: ON NO Fc 50 Hz'), 65536)
  for (const [hz, db, q] of [[30, 12, 10], [20, -12, 20], [60, 12, 10]]) {
    const { channels } = compileEq(config(`Filter: ON PK Fc ${hz} Hz Gain ${db} dB Q ${q}`), 48000)
    const heard = levelOf(channels[0], hz, 48000)
    assert.ok(Math.abs(heard - db) < 0.1, `${hz} Hz: ${heard} is not ${db}`)
  }
})

test('left and right are kept apart when a config treats them differently', () => {
  const { channels } = assertSameCurve('Preamp: -2 dB\nChannel: L\nFilter: ON PK Fc 1000 Hz Gain 6 dB Q 1', 0.1)
  assert.equal(channels.length, 2)
  assert.equal(channels[1][0], Math.fround(10 ** (-2 / 20)))
  assert.ok(channels[1].subarray(1).every((v) => v === 0))
})

test('Copy mixes: left to left, left to right, right to left, right to right', () => {
  const { channels } = compileEq(config('Copy: L=0.5*L+0.25*R R=R'), 48000)
  assert.deepEqual(channels.map((c) => c[0]), [0.5, 0, 0.25, 1])
})

test('crossfeed through helper channels arrives late and quiet', () => {
  const ops = config(`Copy: A=R B=L
Channel: A B
Preamp: -6 dB
Delay: 0.5 ms
Channel: all
Copy: L=L+A R=R+B`)
  const { channels: [ll, lr, rl, rr] } = compileEq(ops, 48000)
  const quiet = Math.fround(10 ** (-6 / 20))
  assert.deepEqual([ll[0], rr[0], ll[24], rr[24]], [1, 1, 0, 0])
  assert.deepEqual([lr[0], rl[0], lr[24], rl[24]], [0, 0, quiet, quiet])
})

test('a curve on one helper channel does not touch the original', () => {
  const ops = config('Copy: A=L\nChannel: A\nGraphicEQ: 100 -20; 200 0\nChannel: all\nCopy: R=A')
  const { left, right } = measureImpulse(compileEq(ops, 48000), Float64Array.of(50, 1000))
  assert.ok(Math.abs(left[0]) < 1e-6)
  assert.ok(Math.abs(right[0] + 20) < 0.1 && Math.abs(right[1]) < 0.05)
})

test('a delay makes the response longer instead of cutting it off', () => {
  const { channels } = compileEq(config('Delay: 500 ms'), 48000)
  assert.equal(channels[0].length, 16384 + 24000)
  assert.equal(channels[0][24000], 1)
})

/** A config with one file of a few samples. */
const withFile = (text: string, channels: number[][], { rate = 48000, sampleRate = 48000 } = {}) =>
  runApoConfig([{ name: 'config.txt', text }, { name: 'x.wav', text: '', audio: wavFile(channels, { rate }) }], { sampleRate }).ops

const starts = (channel: Float32Array, samples: number[]) =>
  samples.forEach((v, i) => assert.ok(Math.abs(channel[i] - v) < 1e-7, `sample ${i}: ${channel[i]} is not ${v}`))

test('Convolution plays the file, together with the lines around it', () => {
  const { channels } = compileEq(withFile('Preamp: -6 dB\nConvolution: x.wav\nDelay: 2 samples', [[1, -0.5, 0.25]]), 48000)
  assert.equal(channels.length, 1, 'one channel for both sides')
  const half = 10 ** (-6 / 20)
  starts(channels[0], [0, 0, half, -half / 2, half / 4, 0])

  const [left, right] = compileEq(withFile('Convolution: x.wav', [[1, 0.5], [0.25]]), 48000).channels
  starts(left, [1, 0.5, 0])
  starts(right, [0.25, 0, 0])
})

test('a mix of sides and files is right on every path', () => {
  const text = 'Copy: A=R\nChannel: A\nConvolution: x.wav\nChannel: all\nCopy: L=L+A'
  const { channels: [ll, lr, rl, rr] } = compileEq(withFile(text, [[0, 0.5]]), 48000)
  starts(ll, [1, 0, 0])
  starts(lr, [0, 0, 0])
  starts(rl, [0, 0.5, 0])
  starts(rr, [1, 0, 0])
})

test('a converted file leaves the sides in time with each other', () => {
  const { channels: [left, right] } = compileEq(withFile('Channel: L\nConvolution: x.wav', [[1]], { rate: 44100 }), 48000)
  const start = right.indexOf(1)
  assert.ok(start > 0)
  assert.equal(left.indexOf(Math.max(...left)), start)
})

test('the drawn curve is that of the file and the filters, also when the sound comes late', () => {
  // A click after 300 ms, as a linear-phase correction has it, through a 6 dB peak.
  const late = Array.from({ length: 14_400 }, (_, i) => (i === 14_399 ? 0.5 : 0))
  const ops = withFile('Convolution: x.wav\nFilter: ON PK Fc 1000 Hz Gain 6 dB Q 1', [late])
  const { left } = responseDb(ops, 48000, Float64Array.of(20, 1000, 20000))
  ;[-6.02, -0.02, -6.02].forEach((db, i) => assert.ok(Math.abs(left[i] - db) < 0.05, `${left[i]} is not ${db}`))
  assert.ok(Math.abs(headroomDb(withFile('Convolution: x.wav\nPreamp: 9 dB', [late]), 48000) - 2.98) < 0.01)
})

/** Like the correction of a room: a click and a rough tail that dies away. */
function roomResponse(length: number, seed: number): number[] {
  return Array.from({ length }, (_, i) => {
    seed = (seed * 48271) % 2147483647
    return i === 40 ? 1 : (seed / 2147483647 - 0.5) * 0.2 * Math.exp((-6 * i) / length)
  })
}

test('steps around a file sound the same in any order', () => {
  const file = [roomResponse(6000, 7), roomResponse(6000, 11)]
  const lines = ['Convolution: x.wav', 'Filter: ON PK Fc 300 Hz Gain 6 dB Q 3', 'GraphicEQ: 100 -3; 5000 4', 'Delay: 30 samples']
  const [first, second] = [lines, [...lines].reverse()].map((l) => compileEq(withFile(l.join('\n'), file), 48000).channels)
  // Swapping the sides twice changes nothing, but every step is worked out before the next Copy.
  const swap = 'Copy: L=R R=L'
  const apart = [lines[0], swap, lines[1], swap, lines[2], lines[3]].join('\n')
  const mixed = compileEq(withFile(apart, file), 48000).channels
  first.forEach((channel, side) => {
    for (let i = 0; i < 16384; i++) {
      assert.ok(Math.abs(channel[i] - second[side][i]) < 1e-6)
      assert.ok(Math.abs(channel[i] - mixed[side * 3][i]) < 1e-6)
    }
  })
})

test('the curve and headroom of a file with filters are those of the finished response', () => {
  const ops = withFile(
    'Convolution: x.wav\nFilter: ON PK Fc 300 Hz Gain 8 dB Q 12\nFilter: ON LSC Fc 90 Hz Gain 5 dB Q 0.7\nGraphicEQ: 100 0; 3000 4',
    [roomResponse(12_000, 7), roomResponse(9000, 23)]
  )
  // Every hertz: a long file has peaks a few hertz wide, also at the top.
  const grid = Float64Array.from({ length: 19_981 }, (_, i) => 20 + i)
  const [drawn, played] = [responseDb(ops, 48000, grid), measureImpulse(compileEq(ops, 48000), grid)]
  const top = [...played.left, ...played.right].reduce((a, b) => Math.max(a, b))
  for (const side of ['left', 'right'] as const) {
    // Where a room cancels a tone the level falls without a floor, and nobody can read it there.
    const apart = drawn[side].map((db, i) => (played[side][i] > top - 10 ? Math.abs(db - played[side][i]) : 0))
    const most = apart.reduce((a, b) => Math.max(a, b))
    assert.ok(most < 0.15, `${side}: ${most} dB apart`)
  }
  assert.ok(Math.abs(headroomDb(ops, 48000) - top) < 0.1, `${headroomDb(ops, 48000)} is not ${top}`)
})

test('a response is never longer than the engine on iOS has room for', () => {
  const long = Array.from({ length: 90_000 }, () => 0.01)
  const ops = withFile('Convolution: x.wav\nDelay: 200 ms\nFilter: ON PK Fc 20 Hz Gain 12 dB Q 20', [long])
  assert.equal(ops.length, 3)
  assert.equal(impulseLength(ops, 48000), 120_000)
})

test('silence is an empty response, not an error', () => {
  const { channels } = compileEq(config('Copy: L=0 R=R'), 48000)
  assert.ok(channels[0].every((v) => v === 0) && channels[2].every((v) => v === 0))
})

test('the level change of the headroom is part of the response', () => {
  const { channels } = compileEq(config('Preamp: 6 dB'), 48000, -6)
  assert.ok(Math.abs(channels[0][0] - 1) < 1e-6)
})
