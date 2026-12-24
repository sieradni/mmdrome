// Pins the drawn curve and the headroom: how far the level comes down so that
// no sound can clip.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { runApoConfig } from '../src/lib/eq/apoProgram'
import { bandsOps } from '../src/lib/eq/eqOps'
import { headroomDb, logFrequencies, peakDb, responseDb } from '../src/lib/eq/eqResponse'

const config = (text: string, sampleRate = 48000) =>
  runApoConfig([{ name: 'config.txt', text }], { sampleRate }).ops
const near = (a: number, b: number, limit = 0.01) =>
  assert.ok(Math.abs(a - b) <= limit, `${a} is not ${b}`)

/** Known values: a peak has its gain at Fc, a shelf half its gain at its centre. */
test('filters have their textbook levels', () => {
  const at = (text: string, hz: number) => responseDb(config(text), 48000, Float64Array.of(hz)).left[0]
  near(at('Filter: ON PK Fc 1000 Hz Gain 6 dB Q 1', 1000), 6)
  near(at('Filter: ON LSC Fc 100 Hz Gain 6 dB Q 0.7', 100), 3)
  near(at('Filter: ON HSC Fc 5000 Hz Gain -4 dB Q 0.7', 5000), -2)
  near(at('Filter: ON LP Fc 1000 Hz', 1000), -3.01)
  near(at('Filter: ON HPQ Fc 1000 Hz Q 2', 1000), 6.02)
  near(at('Filter: ON BP Fc 1000 Hz Q 3', 1000), 0)
  near(at('Filter: ON AP Fc 1000 Hz Q 3', 700), 0)
  assert.ok(at('Filter: ON NO Fc 1000 Hz', 1000) < -100)
  near(at('Preamp: -6 dB\nPreamp: -1.5 dB', 440), -7.5)
})

test('LS with a slope names its corner: the centre sits higher', () => {
  // 10^(5/80) = 1.155 times 1000 Hz for 12 dB per octave and 5 dB.
  const centre = 1000 * 10 ** (5 / 80)
  near(responseDb(config('Filter: ON LS 12dB Fc 1000 Hz Gain 5 dB'), 48000, Float64Array.of(centre)).left[0], 2.5)
  near(responseDb(config('Filter: ON HS 12dB Fc 1000 Hz Gain 5 dB'), 48000, Float64Array.of(1000 / 10 ** (5 / 80))).left[0], 2.5)
  near(responseDb(config('Filter: ON LSC 12dB Fc 1000 Hz Gain 5 dB'), 48000, Float64Array.of(1000)).left[0], 2.5)
})

test('headroom is the highest point of the curve and never negative', () => {
  near(headroomDb(config('Filter: ON PK Fc 1000 Hz Gain 6 dB Q 1'), 48000), 6)
  near(headroomDb(config('Preamp: -4 dB\nFilter: ON PK Fc 1000 Hz Gain 6 dB Q 1'), 48000), 2)
  assert.equal(headroomDb(config('Preamp: -4 dB'), 48000), 0)
  assert.equal(headroomDb([], 48000), 0)
  near(headroomDb(bandsOps([6, 5, 4, 2, 0, 0, 0, 0, 0, 0]), 48000), 6)
})

test('headroom sees a peak that falls between two lines of a coarse grid', () => {
  near(peakDb(config('Filter: ON PK Fc 1013.7 Hz Gain 9 dB Q 90'), 48000), 9)
  // Two neighbours are highest between their centres.
  const two = config('Filter: ON PK Fc 1000 Hz Gain 6 dB Q 2\nFilter: ON PK Fc 1300 Hz Gain 6 dB Q 2')
  const fine = responseDb(two, 48000, logFrequencies(20000)).left
  near(peakDb(two, 48000), fine.reduce((a, b) => Math.max(a, b)))
})

test('headroom covers the louder side', () => {
  near(headroomDb(config('Channel: R\nPreamp: 5 dB'), 48000), 5)
})

test('headroom of a mix is for both sides at full level', () => {
  near(headroomDb(config('Copy: L=L+R'), 48000), 6.02)
  // A centred sound cancels here, but a sound on one side does not.
  near(headroomDb(config('Copy: L=L+-1*R'), 48000), 6.02)
  assert.ok(responseDb(config('Copy: L=L+-1*R'), 48000, Float64Array.of(1000)).left[0] <= -200)
})

test('the grid runs from 20 Hz to 20 kHz', () => {
  const grid = logFrequencies(5)
  near(grid[0], 20, 1e-9)
  near(grid[2], Math.sqrt(20 * 20000), 1e-9)
  near(grid[4], 20000, 1e-6)
})
