import test from 'node:test'
import assert from 'node:assert/strict'
import { HEAD_PX, SCROLL_START, TURN_PX, nextScrollAway } from '../src/lib/scrollAway'

const MAX = 5000
/** `away` after each position. */
function run(...tops: number[]): boolean[] {
  let s = SCROLL_START
  return tops.map((top) => (s = nextScrollAway(s, top, MAX)).away)
}

test('reading down hides the controls, turning back up returns them', () => {
  assert.deepEqual(run(0, 20, 60, 200, 900, 900 - TURN_PX), [false, false, true, true, true, false])
})

test('they stay while the space they leave at the top is in view', () => {
  assert.deepEqual(run(0, HEAD_PX), [false, false])
  assert.deepEqual(run(0, 400, HEAD_PX), [false, true, false])
})

test('a trembling thumb changes nothing in either state', () => {
  assert.deepEqual(run(500, 510, 500, 512, 503), [false, false, false, false, false])
  assert.deepEqual(run(500, 600, 590, 600, 585, 600), [false, true, true, true, true, true])
})

test('slow scrolling counts from the last turn, not from the last event', () => {
  let s = nextScrollAway(SCROLL_START, 500, MAX)
  for (let y = 501; y < 500 + TURN_PX; y++) assert.equal((s = nextScrollAway(s, y, MAX)).away, false)
  assert.equal(nextScrollAway(s, 500 + TURN_PX, MAX).away, true)
})

test('a list put back where it was left keeps its controls', () => {
  assert.deepEqual(run(3000), [false])
})

test('the bounce past the end of an iOS list is not a turn', () => {
  assert.deepEqual(run(4000, MAX, MAX + 80, MAX + 10, MAX), [false, true, true, true, true])
  assert.deepEqual(run(0, -60, -10, 0), [false, false, false, false])
})
