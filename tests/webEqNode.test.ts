// Pins how a new setting replaces the old one on the web: faded, latest wins,
// and never two fades at a time. The sound itself is checked in a browser
// (tests/e2e/eqengine.spec.ts).

import { test, mock } from 'node:test'
import assert from 'node:assert/strict'
import { WebEqNode, buildUpSeconds } from '../src/lib/eq/webEqNode'
import type { EqImpulse } from '../src/lib/eq/eqCompile'

class FakeParam {
  value = 1
  events: string[] = []
  setValueAtTime(value: number, at: number) {
    this.events.push(`${value}@${at.toFixed(2)}`)
  }
  linearRampToValueAtTime(value: number, at: number) {
    this.events.push(`→${value}@${at.toFixed(2)}`)
  }
  cancelScheduledValues() {
    this.events.push('cancel')
  }
}

class FakeNode {
  gain = new FakeParam()
  channelCount = 0
  channelCountMode = 'max'
  normalize = true
  normalizeWhenSet: boolean | null = null
  outputs = new Set<FakeNode>()
  private _buffer: { channels: Float32Array[] } | null = null
  get buffer() {
    return this._buffer
  }
  set buffer(value) {
    this.normalizeWhenSet = this.normalize
    this._buffer = value
  }
  connect(node: FakeNode) {
    this.outputs.add(node)
  }
  disconnect(node?: FakeNode) {
    if (node) assert.ok(this.outputs.delete(node), 'disconnected something that was not connected')
    else this.outputs.clear()
  }
}

class FakeContext {
  state = 'running'
  currentTime = 1
  convolvers: FakeNode[] = []
  createGain() {
    return new FakeNode()
  }
  createConvolver() {
    const node = new FakeNode()
    this.convolvers.push(node)
    return node
  }
  createBuffer(count: number) {
    const channels: Float32Array[] = Array.from({ length: count }, () => new Float32Array())
    return { channels, copyToChannel: (data: Float32Array, i: number) => (channels[i] = data) }
  }
}

const impulse = (first: number, count = 1): EqImpulse => ({
  sampleRate: 48000,
  channels: Array.from({ length: count }, (_, i) => Float32Array.of(first + i, 0)),
})

function setup(first: EqImpulse | null, state = 'running') {
  const ctx = new FakeContext()
  ctx.state = state
  const node = new WebEqNode(ctx as unknown as AudioContext, first)
  const input = node.input as unknown as FakeNode
  /** What the input feeds: "wire" or the first sample of a response. */
  const paths = () => [...input.outputs].map((n) => (n.buffer ? n.buffer.channels[0][0] : 'wire'))
  return { ctx, node, input, paths }
}

test('the first setting is heard at once, without a fade from the plain sound', () => {
  const { ctx, node, input, paths } = setup(impulse(5))
  assert.deepEqual(paths(), [5])
  const [convolver] = ctx.convolvers
  const [fader] = convolver.outputs
  assert.equal(fader.gain.value, 1)
  assert.deepEqual(fader.gain.events, [])
  assert.ok(fader.outputs.has(node.output as unknown as FakeNode))
  assert.deepEqual([input.channelCount, input.channelCountMode], [2, 'explicit'])
})

test('the response is not rescaled, and one response serves both sides', () => {
  const { ctx } = setup(impulse(5))
  assert.equal(ctx.convolvers[0].normalizeWhenSet, false)
  assert.deepEqual(ctx.convolvers[0].buffer!.channels.map((c) => c[0]), [5, 5])
  const mixed = setup(impulse(1, 4))
  assert.deepEqual(mixed.ctx.convolvers[0].buffer!.channels.map((c) => c[0]), [1, 2, 3, 4])
})

test('a change fades across and then lets go of the old response', (t) => {
  mock.timers.enable({ apis: ['setTimeout'] })
  t.after(() => mock.timers.reset())
  const { ctx, node, paths } = setup(null)
  node.set(() => impulse(7))
  assert.deepEqual(paths(), ['wire', 7])
  assert.deepEqual([...ctx.convolvers[0].outputs][0].gain.events, ['0@1.00', '→1@1.03'])
  ctx.currentTime = 1.04
  mock.timers.tick(31)
  assert.deepEqual(paths(), [7])
})

test('while a fade runs only the latest request waits, and only it is compiled', (t) => {
  mock.timers.enable({ apis: ['setTimeout'] })
  t.after(() => mock.timers.reset())
  const { ctx, node, paths } = setup(impulse(1))
  const made: number[] = []
  const ask = (n: number) => node.set(() => (made.push(n), impulse(n)))
  ;[2, 3, 4, 5].forEach(ask)
  assert.deepEqual(made, [2])
  ctx.currentTime = 1.04
  mock.timers.tick(31)
  assert.deepEqual(made, [2, 5])
  assert.deepEqual(paths(), [2, 5])
  ctx.currentTime = 1.08
  mock.timers.tick(31)
  assert.deepEqual(paths(), [5])
  assert.equal(node.impulse?.channels[0][0], 5)
})

test('the old response stays until the audio clock has passed the fade', (t) => {
  mock.timers.enable({ apis: ['setTimeout'] })
  t.after(() => mock.timers.reset())
  const { ctx, node, paths } = setup(impulse(1))
  node.set(() => null)
  mock.timers.tick(40)
  assert.deepEqual(paths(), [1, 'wire'])
  ctx.currentTime = 1.031
  mock.timers.tick(40)
  assert.deepEqual(paths(), ['wire'])
})

test('a response is faded in once it has built up', () => {
  const response = (samples: number, value: (i: number) => number): EqImpulse => ({
    sampleRate: 1000,
    channels: [Float32Array.from({ length: samples }, (_, i) => value(i))],
  })
  assert.equal(buildUpSeconds(response(4000, (i) => (i ? 0 : 1))), 0.001, 'a plain gain is there at once')
  const ringing = buildUpSeconds(response(4000, (i) => 0.02 * 0.98 ** i))
  assert.ok(Math.abs(ringing - 0.114) < 0.002, `${ringing}: a tenth of the ringing is left`)
  assert.equal(buildUpSeconds(response(4000, (i) => 0.001 * 0.999 ** i)), 0.3, 'never longer than this')
  assert.equal(buildUpSeconds(response(4000, (i) => (i === 500 ? 0.01 : 0))), 0.501, 'a delay has to pass, however quiet it is')
  assert.equal(buildUpSeconds(response(4000, () => 0)), 0, 'silence is there at once')
})

test('a context that stands still switches at once', () => {
  const { node, paths } = setup(impulse(1), 'suspended')
  node.set(() => impulse(2))
  assert.deepEqual(paths(), [2])
  node.set(() => null)
  assert.deepEqual(paths(), ['wire'])
})

test('the same setting again changes nothing', () => {
  const same = impulse(1)
  const { ctx, node } = setup(same)
  node.set(() => same)
  assert.equal(ctx.convolvers.length, 1)
})

test('dispose leaves no timer and no connection', (t) => {
  mock.timers.enable({ apis: ['setTimeout'] })
  t.after(() => mock.timers.reset())
  const { node, input } = setup(impulse(1))
  node.set(() => impulse(2))
  node.set(() => assert.fail('compiled after dispose'))
  node.dispose()
  mock.timers.tick(1000)
  assert.equal(input.outputs.size, 0)
})
