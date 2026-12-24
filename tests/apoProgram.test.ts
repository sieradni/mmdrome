// Pins the order and the scope of a config: what Channel, Copy, Include,
// Device and Stage do to the lines around them, and what each row reports.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { runApoConfig, type ApoOptions } from '../src/lib/eq/apoProgram'
import type { EqOp } from '../src/lib/eq/eqOps'

type Config = string | Record<string, string>

function run(config: Config, options: Partial<ApoOptions> = {}) {
  const files = Object.entries(typeof config === 'string' ? { 'config.txt': config } : config)
  return runApoConfig(files.map(([name, text]) => ({ name, text })), { sampleRate: 48000, ...options })
}
const states = (config: Config, options?: Partial<ApoOptions>) =>
  run(config, options).rows.map((r) => `${r.key} ${r.state}`)
/** Gains as "dB@channels", the shortest way to see which lines ran where. */
const gains = (config: Config, options?: Partial<ApoOptions>) =>
  run(config, options).ops.map((op: EqOp) => (op.kind === 'gain' ? `${op.db}@${op.channels.join('')}` : op.kind))

test('Channel lasts until the next Channel line', () => {
  assert.deepEqual(gains('Preamp: -1 dB\nChannel: L\nPreamp: -2 dB\nPreamp: -3 dB\nChannel: 2\nPreamp: -4 dB\nChannel: all\nPreamp: -5 dB'), [
    '-1@01', '-2@0', '-3@0', '-4@1', '-5@01',
  ])
})

test('a channel stereo does not have leaves its lines out and says so', () => {
  const { ops, rows } = run('Channel: C LFE\nPreamp: -3 dB\nChannel: R C\nPreamp: -4 dB')
  assert.deepEqual(ops, [{ kind: 'gain', channels: [1], db: -4 }])
  assert.deepEqual(rows.map((r) => r.state), ['idle', 'idle', 'applied', 'applied'])
  assert.match(rows[1].message ?? '', /no channel C or LFE/)
  assert.match(rows[2].message ?? '', /no channel C/)
})

test('Copy ignores the selection, reads before it writes, and keeps the selection', () => {
  const { ops } = run('Channel: L\nCopy: L=R R=L\nPreamp: -1 dB')
  assert.deepEqual(ops, [
    { kind: 'copy', outputs: [{ to: 0, from: [{ channel: 1, gain: 1 }] }, { to: 1, from: [{ channel: 0, gain: 1 }] }] },
    { kind: 'gain', channels: [0], db: -1 },
  ])
})

test('a channel made by Copy is not selected until a Channel line names it', () => {
  assert.deepEqual(gains('Copy: V=L\nPreamp: -1 dB\nChannel: V\nPreamp: -2 dB\nChannel: all\nPreamp: -3 dB'), [
    'copy', '-1@01', '-2@2', '-3@012',
  ])
})

test('Copy: a missing source is silence, and the row names it', () => {
  const { ops, rows } = run('Copy: L=L+X R=0.0')
  assert.deepEqual(ops, [{ kind: 'copy', outputs: [{ to: 0, from: [{ channel: 0, gain: 1 }] }, { to: 1, from: [] }] }])
  assert.match(rows[0].message ?? '', /no channel X/)
})

test('back channels stand in for side channels', () => {
  assert.deepEqual(gains('Copy: RL=L\nChannel: SL\nPreamp: -1 dB'), ['copy', '-1@2'])
})

test('an included file starts with the selection and gives it back', () => {
  const config = {
    'config.txt': 'Channel: L\nInclude: presets\\Bass.TXT\nPreamp: -1 dB',
    'bass.txt': 'Preamp: -2 dB\nChannel: R\nPreamp: -3 dB',
  }
  assert.deepEqual(gains(config), ['-2@0', '-3@1', '-1@0'])
  assert.deepEqual(run(config).rows.map((r) => [r.key, r.file, r.depth]), [
    ['0', 0, 0], ['1', 0, 0], ['1/0', 1, 1], ['1/1', 1, 1], ['1/2', 1, 1], ['2', 0, 0],
  ])
})

test('a missing file is named, and a file cannot include itself', () => {
  const missing = run('Include: C:\\eq\\room.txt\nPreamp: -1 dB')
  assert.equal(missing.rows[0].state, 'problem')
  assert.equal(missing.rows[0].missingFile, 'room.txt')
  assert.equal(missing.ops.length, 1)
  assert.deepEqual(states({ 'a.txt': 'Include: b.txt', 'b.txt': 'Preamp: -1 dB\nInclude: a.txt' }), [
    '0 applied', '0/0 applied', '0/1 problem',
  ])
})

test('one device applies to everything here', () => {
  const { device, devices, ops, rows } = run('Preamp: -1 dB\nDevice: Headphones Realtek(R) Audio {3588}\nPreamp: -2 dB')
  assert.equal(rows[1].message, 'This config names one device, so its lines apply everywhere here.')
  assert.deepEqual([devices, device, ops.length], [['Headphones Realtek(R) Audio {3588}'], 'Headphones Realtek(R) Audio {3588}', 2])
})

const twoDevices = 'Preamp: -1 dB\nDevice: Headphones\nPreamp: -2 dB\nDevice: Speakers; HDMI\nPreamp: -3 dB\nDevice: all\nPreamp: -4 dB'

test('several devices: only shared lines apply until one is chosen', () => {
  assert.deepEqual(run(twoDevices).devices, ['Headphones', 'Speakers', 'HDMI'])
  assert.equal(run(twoDevices).device, null)
  assert.deepEqual(gains(twoDevices), ['-1@01', '-4@01'])
  assert.deepEqual(gains(twoDevices, { device: 'Headphones' }), ['-1@01', '-2@01', '-4@01'])
  assert.deepEqual(gains(twoDevices, { device: 'HDMI' }), ['-1@01', '-3@01', '-4@01'])
  assert.equal(run(twoDevices, { device: 'gone' }).device, null)
})

test('a device section ends with its file', () => {
  const config = {
    'config.txt': 'Include: a.txt\nPreamp: -1 dB',
    'a.txt': 'Device: Headphones\nPreamp: -2 dB\nDevice: Speakers\nPreamp: -3 dB',
  }
  assert.deepEqual(gains(config, { device: 'Headphones' }), ['-2@01', '-1@01'])
})

test('every word of a device has to match', () => {
  const config = 'Device: Speakers Realtek\nPreamp: -1 dB\nDevice: Headphones Realtek\nPreamp: -2 dB\nDevice: realtek\nPreamp: -3 dB'
  assert.deepEqual(gains(config, { device: 'Headphones Realtek' }), ['-2@01', '-3@01'])
})

test('pre-mix runs before post-mix, and capture lines stay out', () => {
  const config = 'Preamp: -1 dB\nStage: pre-mix\nPreamp: -2 dB\nStage: capture\nPreamp: -3 dB\nStage: pre-mix post-mix\nPreamp: -4 dB'
  assert.deepEqual(gains(config), ['-2@01', '-4@01', '-1@01', '-4@01'])
  const rows = run(config).rows
  assert.deepEqual(rows.map((r) => r.state), ['applied', 'applied', 'applied', 'applied', 'idle', 'applied', 'applied'])
  assert.equal(rows[4].message, 'For recording only.')
})

test('a stage reaches into an included file and does not leak out of it', () => {
  const config = {
    'config.txt': 'Stage: pre-mix\nInclude: a.txt\nPreamp: -1 dB',
    'a.txt': 'Preamp: -2 dB\nStage: post-mix\nPreamp: -3 dB',
  }
  assert.deepEqual(gains(config), ['-2@01', '-1@01', '-3@01'])
})

test('filters that would run away are refused with a reason', () => {
  const message = (line: string, sampleRate = 48000) => run(line, { sampleRate }).rows[0].message ?? ''
  assert.match(message('Filter: ON PK Fc 23000 Hz Gain 3 dB Q 1', 44100), /ends at 22050 Hz/)
  assert.equal(message('Filter: ON PK Fc 23000 Hz Gain 3 dB Q 1', 48000), '')
  assert.match(message('Filter: ON LSC 90 dB Fc 100 Hz Gain 15 dB'), /too steep/)
  assert.match(message('Filter: ON IIR Order 1 Coefficients 1 0 1 -1.2'), /never settles/)
  assert.match(message('Delay: 1500 ms'), /1 second/)
})

test('lines in an If block are not applied blindly', () => {
  const config = 'If: 1 == 2\nPreamp: -1 dB\nElse:\nPreamp: -2 dB\nEndIf:\nPreamp: -3 dB'
  assert.deepEqual(gains(config), ['-3@01'])
  assert.equal(run(config).rows.filter((r) => r.state === 'problem').length, 5)
})

test('a delay in milliseconds is rounded to whole samples', () => {
  assert.deepEqual(run('Delay: 0.51 ms').ops, [{ kind: 'delay', channels: [0, 1], samples: 24 }])
  assert.deepEqual(run('Delay: 2.5 samples').ops, [{ kind: 'delay', channels: [0, 1], samples: 3 }])
})

test('Windows line breaks and a byte order mark change nothing', () => {
  assert.deepEqual(gains('\uFEFFPreamp: -1 dB\r\nPreamp: -2 dB\r\n'), ['-1@01', '-2@01'])
})

test('an empty config is flat', () => {
  assert.deepEqual(runApoConfig([], { sampleRate: 48000 }).ops, [])
  assert.deepEqual(run('').rows, [])
})
