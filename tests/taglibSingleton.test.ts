import { test } from 'node:test'
import assert from 'node:assert/strict'
import { TagLib } from 'taglib-wasm'
import { getTagLib } from '../src/lib/taglibSingleton.ts'

test('a failed load is retried by the next caller, and a successful one is shared', async (t) => {
  const real = TagLib.initialize
  let calls = 0
  t.mock.method(TagLib, 'initialize', (...args: Parameters<typeof real>) => {
    calls += 1
    return calls === 1 ? Promise.reject(new TypeError('Failed to fetch')) : real.apply(TagLib, args)
  })
  await assert.rejects(getTagLib(), /Failed to fetch/)
  const [a, b] = await Promise.all([getTagLib(), getTagLib()])
  assert.equal(a, b)
  assert.equal(calls, 2)
})
