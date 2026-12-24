// Pins that an edit rewrites one number and leaves the rest of the pasted
// text alone, and that what is written is read back as the same value.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  appendLine,
  newFilterLine,
  removeLine,
  replaceLine,
  setFilterFrequency,
  setFilterGain,
  setFilterShape,
  setFilterWidth,
  setGraphicGain,
  setLeadingNumber,
  shownWidth,
  switchLine,
} from '../src/lib/eq/apoLineEdit'
import { readApoLine } from '../src/lib/eq/apoLine'
import { filterCoefficients } from '../src/lib/eq/eqBiquad'

test('switching off and on gives the exact text back', () => {
  for (const line of [
    'Filter 1: ON PK Fc 105 Hz Gain -2.4 dB Q 0.70',
    '  Preamp: -6 dB ',
    '\tGraphicEQ: 25 0; 40 -2',
    'Convolution: room.wav',
  ]) {
    const off = switchLine(line, false)
    assert.equal(readApoLine(off).state, 'off', off)
    assert.equal(switchLine(off, true), line)
  }
})

test('switching on undoes every way to be off', () => {
  assert.equal(switchLine('#Preamp: -6 dB', true), 'Preamp: -6 dB')
  assert.equal(switchLine('# ## Preamp: -6 dB', true), 'Preamp: -6 dB')
  assert.equal(switchLine('Filter 1: OFF PK Fc 1 Hz Gain 1 dB Q 1', true), 'Filter 1: ON PK Fc 1 Hz Gain 1 dB Q 1')
  assert.equal(switchLine('# Filter 1: OFF PK Fc 1 Hz Gain 1 dB Q 1', true), 'Filter 1: ON PK Fc 1 Hz Gain 1 dB Q 1')
})

test('switching leaves notes and lines already in that state alone', () => {
  assert.equal(switchLine('# just a note', true), '# just a note')
  assert.equal(switchLine('Preamp: -6 dB', true), 'Preamp: -6 dB')
  assert.equal(switchLine('# Preamp: -6 dB', false), '# Preamp: -6 dB')
})

test('only the number that changed is rewritten', () => {
  const line = 'Filter  2: ON  Modal    Fc     100H z  Gain   3,0 dB  Q  5,41  T60 target   100 ms'
  assert.equal(setFilterFrequency(line, 120.5), line.replace('100H', '120.5H'))
  assert.equal(setFilterGain(line, -4.5), line.replace('3,0', '-4,5'))
  assert.equal(setFilterWidth(line, 2.25), line.replace('5,41', '2,25'))
})

test('a decimal comma stays when a drag passes a whole number', () => {
  const line = 'Filter: ON PK Fc 100 Hz Gain 3,5 dB Q 1'
  assert.equal(setFilterGain(line, 5), line.replace('3,5', '5,0'))
  assert.equal(setFilterGain(setFilterGain(line, 5), 5.5), line.replace('3,5', '5,5'))
  assert.equal(setGraphicGain(setGraphicGain('GraphicEQ: 25 0; 40 -2,5', 1, -3), 1, -3.5), 'GraphicEQ: 25 0; 40 -3,5')
})

test('a frequency is never written so that it reads as thousands', () => {
  const line = 'Filter: ON PK Fc 100 Hz Gain 3 dB Q 1'
  for (const hz of [1.25, 31.255, 99.999, 1234.5678, 12.5, 20000, 1.2345]) {
    const { command } = readApoLine(setFilterFrequency(line, hz))
    assert.ok(command?.kind === 'filter' && Math.abs(command.fc - hz) <= 0.005 + 1e-9, `${hz}`)
  }
  // Writing over 8.000 (eight thousand) does not leave its zeros behind.
  assert.equal(setFilterFrequency('Filter: ON LP Fc 8.000 Hz', 8100), 'Filter: ON LP Fc 8100 Hz')
})

test('the width that is written is the one the line uses', () => {
  assert.equal(setFilterWidth('Filter: ON PK Fc 1 Hz Gain 1 dB BW Oct 0.5', 1.5), 'Filter: ON PK Fc 1 Hz Gain 1 dB BW Oct 1.5')
  assert.equal(setFilterWidth('Filter: ON LS 12dB Fc 1 Hz Gain 1 dB', 6), 'Filter: ON LS 6dB Fc 1 Hz Gain 1 dB')
  assert.equal(setFilterWidth('Filter: ON NO Fc 100 Hz', 5), 'Filter: ON NO Fc 100 Hz Q 5')
})

test('a bare LS keeps its centre when it gets a Q', () => {
  const line = setFilterWidth('Filter: ON LS Fc 300 Hz Gain 5 dB', 0.7)
  assert.equal(line, 'Filter: ON LSC Fc 300 Hz Gain 5 dB Q 0.7')
  const { command } = readApoLine(line)
  assert.ok(command?.kind === 'filter' && !command.corner)
})

test('a shelf without a width shows the Q that sounds the same', () => {
  for (const line of ['Filter: ON LSC Fc 300 Hz Gain 5 dB', 'Filter: ON HS Fc 3000 Hz Gain -9 dB']) {
    const filterOf = (text: string) => {
      const { command } = readApoLine(text)
      return command?.kind === 'filter' ? command : assert.fail(text)
    }
    const { by, value } = shownWidth(filterOf(line))
    assert.equal(by, 'q')
    const [before, after] = [line, setFilterWidth(line, value)].map((text) => {
      const made = filterCoefficients(filterOf(text), 48000)
      return typeof made === 'string' ? assert.fail(made) : [...made.b, ...made.a]
    })
    // As close as the three decimals of a written Q allow.
    after.forEach((x, i) => assert.ok(Math.abs(x - before[i]) < 5e-4, `${line} ${i}: ${x}, not ${before[i]}`))
  }
})

test('a new shape writes a whole line that is valid', () => {
  const from = 'Filter 3: ON PK Fc 1000 Hz Gain 3 dB Q 4'
  assert.equal(setFilterShape(from, 'lowshelf'), 'Filter 3: ON LSC Fc 1000 Hz Gain 3 dB Q 0.71')
  assert.equal(setFilterShape(from, 'highpass'), 'Filter 3: ON HPQ Fc 1000 Hz Q 0.71')
  assert.equal(setFilterShape(from, 'peak'), from)
  assert.equal(setFilterShape('Filter: ON HP Fc 30 Hz', 'peak'), 'Filter: ON PK Fc 30 Hz Gain 0 dB Q 1.41')
  assert.equal(readApoLine(newFilterLine()).command?.kind, 'filter')
})

test('Preamp and Delay', () => {
  assert.equal(setLeadingNumber('Preamp: -6,5 dB', -7.25), 'Preamp: -7,25 dB')
  assert.equal(setLeadingNumber('Preamp:+3dB', -1), 'Preamp:-1dB')
  assert.equal(setLeadingNumber('Delay: 10 ms', 12.5), 'Delay: 12.5 ms')
})

test('one point of a curve', () => {
  assert.equal(setGraphicGain('GraphicEQ: 100 -1.5; 25 3; 1000 2', 0, 4.5), 'GraphicEQ: 100 -1.5; 25 4.5; 1000 2')
  // A point would turn the other commas of this line into separators.
  const comma = setGraphicGain('GraphicEQ: 25 1,5; 40 -2', 1, -2.5)
  assert.equal(comma, 'GraphicEQ: 25 1,5; 40 -2,5')
  const { command } = readApoLine(comma)
  assert.deepEqual(command?.kind === 'graphic' && command.points.map((p) => p.gainDb), [1.5, -2.5])
})

test('lines of a file keep their line breaks', () => {
  const file = 'a\r\nb\r\nc'
  assert.equal(replaceLine(file, 1, 'x'), 'a\r\nx\r\nc')
  assert.equal(replaceLine(file, 2, 'x'), 'a\r\nb\r\nx')
  assert.equal(replaceLine(file, 9, 'x'), file)
  assert.equal(removeLine(file, 0), 'b\r\nc')
  assert.deepEqual(appendLine('a\r\n\r\n', 'b'), { text: 'a\r\nb\r\n', index: 1 })
  assert.deepEqual(appendLine('', 'b'), { text: 'b\n', index: 0 })
})
