// Pins the axes of the equalizer's graph.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  fitRange,
  frequencyAt,
  frequencyLines,
  FULL_VIEW,
  levelLines,
  panView,
  pastSlop,
  positionOf,
  roundFrequency,
  stepRange,
  zoomView,
} from '../src/lib/eq/eqGraph'

const near = (a: number, b: number, by = 1e-9) => assert.ok(Math.abs(a / b - 1) < by, `${a}, not ${b}`)

test('a position on the axis is its frequency and back', () => {
  near(frequencyAt(FULL_VIEW, 0.5), Math.sqrt(20 * 20000))
  for (const hz of [20, 31, 1000, 20000]) near(frequencyAt(FULL_VIEW, positionOf(FULL_VIEW, hz)), hz)
})

test('zooming keeps the frequency under the finger in place', () => {
  const near1k = positionOf(FULL_VIEW, 1000)
  const view = zoomView(FULL_VIEW, 0.4, near1k)
  near(frequencyAt(view, near1k), 1000)
  assert.ok(view.from > 20 && view.to < 20000)
})

test('the view never leaves 20 Hz to 20 kHz and never gets too narrow', () => {
  assert.equal(zoomView(FULL_VIEW, 3, 0.2), FULL_VIEW)
  assert.equal(panView(FULL_VIEW, 0.5), FULL_VIEW)
  const close = zoomView(FULL_VIEW, 1e-6, 0)
  near(close.from, 20)
  near(Math.log10(close.to / close.from), 0.35)
  const pushed = panView(close, -5)
  near(pushed.from, 20)
  const far = panView(close, 1000)
  near(far.to, 20000)
  near(Math.log10(far.to / far.from), 0.35)
})

test('zooming all the way out ends exactly at the full view', () => {
  let view = zoomView(FULL_VIEW, 0.3, 0.7)
  for (let i = 0; i < 20; i++) view = zoomView(view, 1.3, 0.1)
  assert.equal(view, FULL_VIEW)
})

test('the frequency lines follow the zoom', () => {
  assert.deepEqual(frequencyLines(FULL_VIEW), [20, 50, 100, 200, 500, 1000, 2000, 5000, 10000, 20000])
  assert.deepEqual(frequencyLines({ from: 90, to: 600 }), [100, 200, 500])
})

test('the range shows the whole curve, at least 6 dB either way', () => {
  assert.deepEqual(fitRange([]), { low: -6, high: 6 })
  assert.deepEqual(fitRange([0, 0]), { low: -6, high: 6 })
  assert.deepEqual(fitRange([-7, 5.5]), { low: -12, high: 12 })
  assert.deepEqual(fitRange([-40, -39]), { low: -42, high: 6 })
  assert.deepEqual(fitRange([-200, 2]), { low: -30, high: 6 }, 'a steep filter does not flatten the rest')
  assert.deepEqual(fitRange([-200, -190]), { low: -48, high: 6 })
})

test('the range steps by 6 dB and stops at its limits', () => {
  assert.deepEqual(stepRange({ low: -6, high: 12 }, 1), { low: -12, high: 18 })
  assert.deepEqual(stepRange({ low: -6, high: 12 }, -1), { low: -6, high: 6 })
  assert.deepEqual(stepRange({ low: -48, high: 42 }, 1), { low: -48, high: 48 })
})

test('0 dB always has a line', () => {
  assert.deepEqual(levelLines({ low: -6, high: 12 }), [-6, 0, 6, 12])
  assert.deepEqual(levelLines({ low: -30, high: 12 }), [-24, -12, 0, 12])
  assert.ok(levelLines({ low: -6, high: 6 }).every((db) => !Object.is(db, -0)))
})

test('a drag starts from nothing, past its first pixels', () => {
  assert.deepEqual([0, 6, -6, 7, -10].map((d) => pastSlop(d, 6)), [0, 0, 0, 1, -4])
})

test('a dragged frequency has three digits', () => {
  assert.deepEqual([31.256, 104.8, 1234.5, 15678].map(roundFrequency), [31.3, 105, 1230, 15700])
})
