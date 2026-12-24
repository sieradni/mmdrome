import { test } from 'node:test'
import assert from 'node:assert/strict'
import { ratingAfterStarPress, starSegments } from '../src/lib/stars.ts'

test('a 0-100 rating reads as five stars with halves', () => {
  assert.deepEqual(starSegments(0), ['empty', 'empty', 'empty', 'empty', 'empty'])
  assert.deepEqual(starSegments(50), ['full', 'full', 'half', 'empty', 'empty'])
  assert.deepEqual(starSegments(100), ['full', 'full', 'full', 'full', 'full'])
})

test('a star sets its rating, and pressing it again clears it', () => {
  assert.equal(ratingAfterStarPress(0, 4), 80)
  assert.equal(ratingAfterStarPress(80, 4), 0)
  assert.equal(ratingAfterStarPress(70, 4), 80, 'a half star is completed, not cleared')
})
