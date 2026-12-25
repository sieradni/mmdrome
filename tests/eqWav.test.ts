// Pins the files of Convolution lines: every usual kind of WAV is read, what
// cannot be used says why, and another sample rate changes neither the level
// nor the timing.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { logFrequencies, measureImpulse } from '../src/lib/eq/eqResponse'
import { readImpulseFile, responseAt, type ImpulseFile } from '../src/lib/eq/eqWav'
import { wavFile } from './wavFile'

function read(bytes: Uint8Array): ImpulseFile {
  const file = readImpulseFile(bytes)
  return typeof file === 'string' ? assert.fail(file) : file
}

const near = (a: ArrayLike<number>, b: ArrayLike<number>, limit: number) =>
  Array.from(a).every((v, i) => Math.abs(v - b[i]) <= limit)

test('every usual sample format gives the same sound', () => {
  const [left, right] = [[0.5, -0.25, 0.125], [-1, 0.75, 0.0625]]
  for (const options of [
    { bits: 8 },
    { bits: 16 },
    { bits: 24 },
    { bits: 24, extensible: true },
    { bits: 32, float: false },
    { bits: 32 },
    { bits: 32, extensible: true },
    { bits: 64 },
  ] as const) {
    const { sampleRate, channels, cut } = read(wavFile([left, right], { ...options, rate: 44100 }))
    assert.deepEqual([sampleRate, channels.length, cut], [44100, 2, false])
    assert.deepEqual(channels.map((c) => [...c]), [left, right], JSON.stringify(options))
  }
})

test('a size that was never filled in does not matter', () => {
  for (const statedSize of [0, 0xffffffff]) {
    assert.deepEqual([...read(wavFile([[0.5, 0.25]], { statedSize })).channels[0]], [0.5, 0.25])
  }
})

test('a file that cannot be used says why', () => {
  const compressed = wavFile([[0.5]], { bits: 16 })
  // The format tag, right after the title and the head of its own chunk.
  compressed[32] = 2
  const cases: [Uint8Array | undefined, RegExp][] = [
    [undefined, /not a WAV/],
    [new TextEncoder().encode('OggS and more'), /not a WAV/],
    [new Uint8Array(3), /not a WAV/],
    [compressed, /cannot be read. Save it with 16, 24 or 32 bits/],
    [wavFile([[0.5]]).slice(0, 30), /cannot be read/],
    [wavFile([[0.5, Number.NaN]]), /cannot be read/],
    [wavFile([[0.5]], { rate: 0 }), /cannot be read/],
    [wavFile([[0, 0], [0, 0]]), /silent/],
  ]
  for (const [bytes, expected] of cases) assert.match(readImpulseFile(bytes) as string, expected)
})

test('a silent end is left out, and a long sound is cut', () => {
  const quiet = Array.from({ length: 200_000 }, (_, i) => (i < 100 ? 0.9 ** i : 1e-9))
  const short = read(wavFile([quiet]))
  assert.equal(short.cut, false)
  assert.ok(short.channels[0].length <= 110, `${short.channels[0].length}`)
  const long = read(wavFile([Array.from({ length: 100_000 }, () => 0.01)]))
  assert.deepEqual([long.cut, long.channels[0].length], [true, 96_000])
})

test('the same file is read once', () => {
  const bytes = wavFile([[1, 0.5]])
  const file = read(bytes)
  assert.equal(readImpulseFile(bytes), file)
  const first = responseAt(file.channels[0], 48000, 44100)
  assert.equal(responseAt(file.channels[0], 48000, 44100), first)
  assert.deepEqual(responseAt(file.channels[0], 48000, 48000), { sound: file.channels[0], lead: 0 })
})

/** The impulse response of a resonance at 3 kHz over a shelf, worked out in continuous time. */
function ringing(rate: number): Float64Array {
  return Float64Array.from({ length: Math.round(rate * 0.05) }, (_, i) => {
    const t = i / rate
    return ((Math.exp(-900 * t) * Math.sin(2 * Math.PI * 3000 * t) * 8000 + Math.exp(-2500 * t) * 4000) * (i ? 1 : 0.5)) / rate
  })
}

const curve = (sound: Float64Array, sampleRate: number, frequencies: Float64Array) =>
  measureImpulse({ sampleRate, channels: [Float32Array.from(sound)] }, frequencies).left

test('another sample rate keeps the level of every frequency', () => {
  const frequencies = logFrequencies(120)
  for (const [from, to] of [[44100, 48000], [48000, 44100], [96000, 48000], [192000, 44100], [48000, 192000]]) {
    const sound = ringing(from)
    const before = curve(sound, from, frequencies)
    const after = curve(responseAt(sound, from, to).sound, to, frequencies)
    const worst = before.reduce((most, db, i) => Math.max(most, Math.abs(db - after[i])), 0)
    assert.ok(worst < 0.02, `${from} to ${to}: ${worst.toFixed(4)} dB`)
  }
})

test('another sample rate keeps the time, counted from the lead', () => {
  const click = new Float64Array(882)
  click[441] = 1
  const { sound, lead } = responseAt(click, 44100, 48000)
  const highest = sound.indexOf(Math.max(...sound))
  assert.equal(highest, lead + 480)
  // It is as loud, spread over the samples around it.
  assert.ok(Math.abs(sound.reduce((a, b) => a + b, 0) - 1) < 1e-4)
  assert.ok(near([sound[highest - 9], sound[highest + 9]], [sound[highest + 9], sound[highest - 9]], 1e-9))
})
