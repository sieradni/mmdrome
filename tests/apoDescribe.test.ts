// Pins the words the equalizer's screen uses for a config.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readApoLine } from '../src/lib/eq/apoLine'
import {
  describeCommand,
  describeProgram,
  deviceLabel,
  filterDot,
  formatDb,
  formatHz,
  pointDots,
  shortHz,
} from '../src/lib/eq/apoDescribe'
import { runApoConfig } from '../src/lib/eq/apoProgram'

const summary = (text: string, device?: string) =>
  describeProgram(runApoConfig([{ name: 'config.txt', text }], { sampleRate: 48000, device }))

test('numbers are written the same everywhere', () => {
  assert.deepEqual([6, -7.25, 0, -0.04].map((db) => formatDb(db)), ['+6.0 dB', '−7.3 dB', '0.0 dB', '0.0 dB'])
  assert.deepEqual([31, 105.5, 1000, 16000].map(formatHz), ['31 Hz', '105.5 Hz', '1000 Hz', '16000 Hz'])
  assert.deepEqual([31, 500, 1000, 2500, 16000].map(shortHz), ['31', '500', '1k', '2.5k', '16k'])
})

test('a line is named by what it does', () => {
  const words = (line: string) => {
    const { command } = readApoLine(line)
    const { name, value } = describeCommand(command ?? assert.fail(line))
    return [name, value]
  }
  assert.deepEqual(words('Filter 3: ON PK Fc 105 Hz Gain -2.4 dB Q 0.70'), ['Peak 105 Hz', '−2.4 dB  Q 0.7'])
  assert.deepEqual(words('Filter: ON HP Fc 30 Hz'), ['High-pass 30 Hz', ''])
  assert.deepEqual(words('Filter: ON LS 12dB Fc 80 Hz Gain 3 dB'), ['Low shelf 80 Hz', '+3.0 dB  12 dB/oct'])
  assert.deepEqual(words('Preamp: -6 dB'), ['Preamp', '−6.0 dB'])
  assert.deepEqual(words('GraphicEQ: 20 0; 100 1'), ['GraphicEQ', '2 points'])
  assert.deepEqual(words('Copy: L=0.5*R+L'), ['Copy', 'L=0.5*R+L'])
  assert.deepEqual(words('Channel: all'), ['Channel', 'all'])
  assert.deepEqual(words('Convolution: room.wav'), ['Convolution', 'room.wav'])
  assert.deepEqual(words('If: sampleRate == 48000'), ['If sampleRate == 48000', ''])
  assert.deepEqual(words('Eval: gain = -6'), ['Eval gain = -6', ''])
  assert.deepEqual(words('Preamp: `gain` dB'), ['Preamp', '`gain` dB'])
})

test('a line with calculated values says what came out and cannot be dragged', () => {
  const { rows } = runApoConfig(
    [{ name: 'config.txt', text: 'Eval: f = 50 * 2\nFilter: ON PK Fc `f` Hz Gain 3 dB Q 1\nGraphicEQ: 20 0; `f` 3' }],
    { sampleRate: 48000 }
  )
  assert.deepEqual(describeCommand(rows[1].command!), { name: 'Peak 100 Hz', value: '+3.0 dB  Q 1' })
  assert.equal(filterDot(rows[1]), null)
  assert.deepEqual(pointDots(rows[2]), [])
})

test('a device is named without its id', () => {
  assert.equal(deviceLabel('Speakers {0bca8f1e-17a4-4b43-9b9a-7ea0fbfe1ad5}'), 'Speakers')
  assert.equal(deviceLabel('{0bca8f1e-17a4-4b43-9b9a-7ea0fbfe1ad5}'), '{0bca8f1e-17a4-4b43-9b9a-7ea0fbfe1ad5}')
})

test('one sentence says whether all of a config is heard', () => {
  const peak = 'Filter: ON PK Fc 105 Hz Gain -2.4 dB Q 0.70'
  assert.deepEqual(summary(`# my notes\n${peak}`), { complete: true, text: 'Every line is applied.' })
  assert.deepEqual(summary(`${peak}\n# ${peak}`), { complete: true, text: '1 line applied, 1 off.' })
  assert.deepEqual(summary(`${peak}\nPlugin: x\nVSTPlugin: y.dll`), {
    complete: false,
    text: '1 line cannot be applied.',
  })
  assert.deepEqual(summary(`Preamp: x\nVSTPlugin: y.dll`).text, '2 lines cannot be applied.')
  assert.deepEqual(summary('just some words'), { complete: false, text: 'There is no equalizer setting in this text.' })

  const two = `Device: Speakers\n${peak}\nDevice: Headphones\n${peak}`
  assert.deepEqual(summary(two), { complete: false, text: 'This config has settings for 2 devices. Choose yours.' })
  assert.deepEqual(summary(two, 'Speakers'), { complete: true, text: '2 lines applied, 2 not used here.' })
})
