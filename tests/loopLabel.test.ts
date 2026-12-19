import { test } from 'node:test'
import assert from 'node:assert/strict'
import { loopToggleLabel } from '../src/lib/loopLabel'

const cases = [
  ['none', 'Toggle loop: off'],
  ['one', 'Toggle loop: one'],
  ['all', 'Toggle loop: all'],
] as const

for (const [mode, expected] of cases) {
  test(`loop toggle label is ${expected} for ${mode}`, () => {
    assert.equal(loopToggleLabel(mode), expected)
  })
}
