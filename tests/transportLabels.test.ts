import { test } from 'node:test'
import assert from 'node:assert/strict'
import { transportToggleLabel } from '../src/lib/transportLabels'

const cases = [
  ['playing', 'Pause'],
  ['buffering', 'Pause'],
  ['paused', 'Play'],
  ['stopped', 'Play'],
] as const

for (const [state, expected] of cases) {
  test(`transport toggle label is ${expected} for ${state}`, () => {
    assert.equal(transportToggleLabel(state), expected)
  })
}
