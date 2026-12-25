import { test } from 'node:test'
import assert from 'node:assert/strict'
import { ratingAfterStarPress, starCount, starSegments } from '../src/lib/stars.ts'

test('a 0-100 rating reads as five stars with halves', () => {
  assert.deepEqual(starSegments(0), ['empty', 'empty', 'empty', 'empty', 'empty'])
  assert.deepEqual(starSegments(50), ['full', 'full', 'half', 'empty', 'empty'])
  assert.deepEqual(starSegments(100), ['full', 'full', 'full', 'full', 'full'])
})

test('a row shows the rating as a number of stars', () => {
  assert.equal(starCount(80), 4)
  assert.equal(starCount(90), 4.5)
  assert.equal(starCount(86), 4.3)
  assert.equal(starCount(100), 5)
})

test('a star sets its rating, and pressing it again clears it', () => {
  assert.equal(ratingAfterStarPress(0, 4), 80)
  assert.equal(ratingAfterStarPress(80, 4), 0)
  assert.equal(ratingAfterStarPress(70, 4), 80, 'a half star is completed, not cleared')
})
