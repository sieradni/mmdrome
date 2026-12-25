import { test } from 'node:test'
import assert from 'node:assert/strict'
import { idleQueueLabel, transportToggleLabel } from '../src/lib/transportLabels'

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

test('the idle player counts queued songs, and never calls a playable queue empty', () => {
  assert.equal(idleQueueLabel(1, 0), '1 song in queue')
  assert.equal(idleQueueLabel(3, 20), '3 songs in queue')
  assert.equal(idleQueueLabel(0, 20), 'Press play to start')
  assert.equal(idleQueueLabel(0, 0), 'Queue is empty')
})
