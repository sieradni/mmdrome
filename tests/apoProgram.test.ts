// Pins the order and the scope of a config: what Channel, Copy, Include,
// Device, Stage, If, Eval and Convolution do to the lines around them, and what
// each row reports.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { runApoConfig, type ApoOptions } from '../src/lib/eq/apoProgram'
import type { EqOp } from '../src/lib/eq/eqOps'
import { wavFile } from './wavFile'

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

test('If, ElseIf and Else use the first branch whose condition is met', () => {
  const config = `
    If: sampleRate == 44100
      Preamp: -1 dB
    ElseIf: sampleRate == 48000
      Preamp: -2 dB
    ElseIf: sampleRate > 0
      Preamp: -3 dB
    Else:
      Preamp: -4 dB
    EndIf:
    Preamp: -5 dB`
  assert.deepEqual(gains(config, { sampleRate: 44100 }), ['-1@01', '-5@01'])
  assert.deepEqual(gains(config, { sampleRate: 48000 }), ['-2@01', '-5@01'])
  assert.deepEqual(gains(config, { sampleRate: 96000 }), ['-3@01', '-5@01'])
  const { rows } = run(config, { sampleRate: 48000 })
  assert.deepEqual(rows.map((r) => `${r.depth} ${r.state}`), [
    '0 idle', '1 idle', '0 applied', '1 applied', '0 idle', '1 idle', '0 idle', '1 idle', '0 applied', '0 applied',
  ])
  assert.equal(rows[1].message, 'Its condition is not met.')
  assert.equal(rows[5].message, 'An earlier condition is met.')
})

/** Equalizer APO counts its open blocks. This is that count, to compare with. */
function linesUsed(config: string[]): number[] {
  const used: number[] = []
  let [open, skipped, mayElse] = [0, 0, false]
  const branch = (met: boolean) => {
    if (skipped > 1) return
    if (!skipped) {
      if (open) [open, skipped, mayElse] = [open - 1, 1, false]
    } else if (mayElse && met) [open, skipped, mayElse] = [open + 1, 0, false]
  }
  config.forEach((line, i) => {
    const [key, test] = line.split(': ')
    if (key === 'If') {
      if (skipped || test !== '1') [skipped, mayElse] = [skipped + 1, skipped ? mayElse : test === '0']
      else open++
    } else if (key === 'ElseIf') branch(test === '1')
    else if (key === 'Else:') branch(true)
    else if (key === 'EndIf:') {
      if (skipped) skipped--
      else if (open) open--
    } else if (!skipped) used.push(i)
  })
  return used
}

test('blocks in any order are read as Equalizer APO reads them', () => {
  const kinds = ['If: 1', 'If: 0', 'If: 1 +', 'ElseIf: 1', 'ElseIf: 0', 'ElseIf: )', 'Else:', 'EndIf:', 'Preamp: 1', 'Preamp: 1']
  let seed = 1
  const random = () => (seed = (seed * 48271) % 2147483647)
  for (let round = 0; round < 500; round++) {
    const config = Array.from({ length: 24 }, () => kinds[random() % kinds.length])
    const used = run(config.join('\n')).rows.filter((r) => r.command?.kind === 'preamp' && r.state === 'applied')
    assert.deepEqual(used.map((r) => r.line), linesUsed(config), config.join('\n'))
  }
})

test('a block with a mistake says so', () => {
  const problems = (config: string) =>
    run(config).rows.filter((r) => r.message && r.state !== 'idle').map((r) => `${r.key} ${r.state} ${r.message}`)
  assert.deepEqual(problems('Else:\nPreamp: -1 dB\nEndIf:'), [
    '0 problem There is no "If:" before this line.',
    '2 problem There is no "If:" before this line.',
  ])
  assert.deepEqual(problems('If: 1\nPreamp: -1 dB'), ['0 applied The "EndIf:" for this is missing.'])
  // Without the hint everything after it would be left out in silence.
  assert.deepEqual(problems('If: 0\nPreamp: -1 dB\nEndif:\nPreamp: -2 dB'), ['2 problem Write "EndIf". Capitals matter.'])
  // As in Equalizer APO, neither side is used when the condition cannot be read.
  const unknown = 'If: connectionName == "Headphones"\nPreamp: -1 dB\nElse:\nPreamp: -2 dB\nEndIf:\nPreamp: -3 dB'
  assert.deepEqual(gains(unknown), ['-3@01'])
  assert.deepEqual(problems(unknown), ['0 problem "connectionName" is about a Windows device and is not known here.'])
})

test('a block does not hide a Device line, and ends with its file', () => {
  const config = 'If: 0\nDevice: Speakers\nPreamp: -1 dB\nEndIf:\nPreamp: -2 dB\nDevice: Headphones\nPreamp: -3 dB'
  assert.deepEqual(gains(config, { device: 'Speakers' }), ['-2@01'])
  assert.deepEqual(gains({ 'config.txt': 'Include: a.txt\nPreamp: -1 dB', 'a.txt': 'If: 0\nPreamp: -2 dB' }), ['-1@01'])
  assert.deepEqual(states({ 'config.txt': 'If: 0\nInclude: a.txt\nEndIf:', 'a.txt': 'Preamp: -2 dB' }), [
    '0 idle', '1 idle', '2 applied',
  ])
})

test('Eval gives names a value for all lines and files after it', () => {
  const config = {
    'config.txt': 'Eval: cut = -3\nInclude: a.txt\nPreamp: `cut` dB\nDelay: `sampleRate / 1000` samples',
    'a.txt': 'Preamp: `cut` dB\nEval: cut = cut * 2',
  }
  assert.deepEqual(gains(config), ['-3@01', '-6@01', 'delay'])
  assert.deepEqual(run(config).ops.at(-1), { kind: 'delay', channels: [0, 1], samples: 48 })
  assert.deepEqual(gains({ 'config.txt': 'Eval: name = "b"\nInclude: `name`.txt', 'b.txt': 'Preamp: -4 dB' }), ['-4@01'])
})

test('a filter made of expressions is the filter they describe', () => {
  const config = 'Eval: k = tan(pi * 1000 / sampleRate)\nFilter: ON IIR Order 1 Coefficients `k` `k` `k + 1` `k - 1`'
  const { ops, rows } = run(config)
  const k = Math.tan((Math.PI * 1000) / 48000)
  const op = ops[0]
  if (op.kind !== 'iir') return assert.fail('no filter')
  const expected = [k / (k + 1), k / (k + 1), 1, (k - 1) / (k + 1)]
  ;[...op.b, ...op.a].forEach((c, i) => assert.ok(Math.abs(c - expected[i]) < 1e-13, `coefficient ${i}`))
  assert.equal(rows[1].calculated, true)
  assert.equal(rows[1].command?.kind, 'iir')
})

test('an expression that fails is told on its line, also when the line works without it', () => {
  const { ops, rows } = run('Preamp: `cut` dB\nPreamp: -2 dB `cut`\nEval: cut = \nPreamp: `1 +` dB')
  assert.equal(ops.length, 1)
  assert.deepEqual(rows.map((r) => [r.state, r.message]), [
    ['problem', '"cut" has no value.'],
    ['applied', '"cut" has no value.'],
    ['problem', 'Something is missing at the end.'],
    ['problem', 'Something is missing at the end.'],
  ])
})

test('a condition on the stage opens a file in that stage only, and its lines are listed', () => {
  const config = {
    'config.txt': 'Stage: pre-mix post-mix\nIf: stage == "pre-mix"\nInclude: a.txt\nElse:\nPreamp: -1 dB\nEndIf:',
    'a.txt': 'Preamp: -2 dB',
  }
  assert.deepEqual(gains(config), ['-2@01', '-1@01'])
  assert.deepEqual(states(config), ['0 applied', '1 applied', '2 applied', '2/0 applied', '3 applied', '4 applied', '5 applied'])
})

test('what is not for this stage is not a problem', () => {
  assert.deepEqual(states('Stage: capture\nVSTPlugin: Library x.dll\nStage: `"post-mix"`\nPreamp: -1 dB'), [
    '0 applied', '1 idle', '2 applied', '3 applied',
  ])
})

test('files that open each other over and over stop', () => {
  const twice = (name: string) => Array(100).fill(`Include: ${name}`).join('\n')
  const started = performance.now()
  const { rows } = run({ 'a.txt': twice('b.txt'), 'b.txt': twice('c.txt'), 'c.txt': twice('d.txt'), 'd.txt': 'Eval: 1' })
  assert.match(rows.find((r) => r.state === 'problem')?.message ?? '', /too large/)
  assert.ok(performance.now() - started < 1000)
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

const response = (...channels: number[][]) => wavFile(channels, { rate: 48000 })
const soundFile = (name: string, audio: Uint8Array<ArrayBuffer>) => ({ name, text: '', audio })
const withSounds = (text: string, sounds: ReturnType<typeof soundFile>[], sampleRate = 48000) =>
  runApoConfig([{ name: 'config.txt', text }, ...sounds], { sampleRate })

test('Convolution gives each selected channel a channel of the file', () => {
  const stereo = soundFile('room.wav', response([1, 0.5], [0.25]))
  const used = (text: string) =>
    withSounds(text, [stereo]).ops.map((op) => (op.kind === 'impulse' ? [op.channels, op.responses.map((r) => r[0])] : op.kind))
  assert.deepEqual(used('Convolution: C:\\eq\\Room.wav'), [[[0, 1], [1, 0.25]]])
  // Counted by the selected channels, as Equalizer APO does.
  assert.deepEqual(used('Channel: R\nConvolution: room.wav'), [[[1], [1]]])
  // A third channel starts again at the first one.
  assert.deepEqual(used('Copy: A=L\nChannel: all\nConvolution: room.wav')[1], [[0, 1, 2], [1, 0.25, 1]])
})

test('a sound file that is missing or cannot be used is asked for on its line', () => {
  const rows = (text: string, sounds: ReturnType<typeof soundFile>[]) =>
    withSounds(text, sounds).rows.map((r) => [r.state, r.message, r.missingFile])
  assert.deepEqual(rows('Convolution: sub/Room.wav', []), [['problem', 'This file has not been added.', 'Room.wav']])
  const flac = soundFile('room.flac', new TextEncoder().encode('fLaC'))
  assert.deepEqual(rows('Convolution: room.flac', [flac]), [['problem', 'This is not a WAV file.', 'room.flac']])
  // Nothing is asked for a channel that is not there.
  assert.deepEqual(rows('Channel: C\nConvolution: c.wav', [])[1], ['idle', 'A stereo song has no channel C.', undefined])
  assert.match(rows('Include: room.wav', [soundFile('room.wav', response([1]))])[0][1] ?? '', /Write "Convolution"/)
})

test('of files for several sample rates only the best one is used', () => {
  const at = (rate: number) => soundFile(`${rate}.wav`, wavFile([[1]], { rate }))
  const text = 'Convolution: 44100.wav\nConvolution: 48000.wav\nConvolution: 96000.wav'
  const used = (sampleRate: number) =>
    withSounds(text, [at(44100), at(48000), at(96000)], sampleRate).rows.filter((r) => r.state === 'applied').map((r) => r.line)
  assert.deepEqual([44100, 48000, 88200, 96000, 192000].map(used), [[0], [1], [2], [2], [2]])
  const { rows } = withSounds(text, [at(44100), at(48000), at(96000)])
  assert.deepEqual([rows[0].state, rows[0].message], ['idle', 'For another sample rate.'])
  // Two files of the same rate are two corrections.
  const both = withSounds('Convolution: a.wav\nConvolution: b.wav', [
    soundFile('a.wav', wavFile([[1]], { rate: 44100 })),
    soundFile('b.wav', wavFile([[0.5]], { rate: 44100 })),
  ])
  assert.equal(both.ops.length, 2)
  // A condition has already chosen, so what the other branch names does not count.
  const chosen = 'If: sampleRate == 48000\nConvolution: 48000.wav\nElse:\nConvolution: 44100.wav\nEndIf:'
  assert.equal(withSounds(chosen, [at(44100), at(48000)], 96000).ops.length, 1)
})

test('delays and files that are too long together are named', () => {
  const long = soundFile('long.wav', response(Array.from({ length: 96_000 }, () => 0.01)))
  const states = (text: string) => withSounds(text, [long]).rows.map((r) => r.state)
  assert.deepEqual(states('Convolution: long.wav\nDelay: 100 ms\nDelay: 10 ms'), ['applied', 'applied', 'problem'])
  assert.deepEqual(states('Convolution: long.wav\nConvolution: long.wav'), ['applied', 'problem'])
  // Each side counts for itself.
  assert.deepEqual(states('Channel: L\nConvolution: long.wav\nChannel: R\nConvolution: long.wav'), [
    'applied', 'applied', 'applied', 'applied',
  ])
  const longer = soundFile('long.wav', response(Array.from({ length: 100_000 }, () => 0.01)))
  assert.equal(withSounds('Convolution: long.wav', [longer]).rows[0].message, 'Only its first 2 seconds are used.')
})
