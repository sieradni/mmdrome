// Pins how one config line is read. The expectations are Equalizer APO's own
// behaviour (reference and source); see docs/knowledge/equalizer.md.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readApoLine, type ApoCommand, type ApoFilter } from '../src/lib/eq/apoLine'

function command<K extends ApoCommand['kind']>(text: string, kind: K): Extract<ApoCommand, { kind: K }> {
  const line = readApoLine(text)
  assert.equal(line.state, 'on', `${text} → ${line.problem ?? line.state}`)
  assert.equal(line.command?.kind, kind, `${text} → ${line.problem ?? line.command?.kind}`)
  return line.command as Extract<ApoCommand, { kind: K }>
}
const filter = (text: string): ApoFilter => command(text, 'filter')
const problem = (text: string) => {
  const line = readApoLine(text)
  assert.ok(line.problem, `${text} should not be applied`)
  return line.problem
}

test('an AutoEq filter line', () => {
  assert.deepEqual(filter('Filter 1: ON PK Fc 105 Hz Gain -2.4 dB Q 0.70'), {
    kind: 'filter',
    type: 'PK',
    shape: 'peak',
    fc: 105,
    gainDb: -2.4,
    width: { by: 'q', value: 0.7, given: true },
    corner: false,
  })
})

test('every filter type, in the spelling Room EQ Wizard exports', () => {
  const lines: [string, Partial<ApoFilter>][] = [
    ['Filter  1: ON  PK       Fc    50,0 Hz  Gain -10,0 dB  Q  2,50', { shape: 'peak', fc: 50, gainDb: -10 }],
    ['Filter  2: ON  Modal    Fc     100H z  Gain   3,0 dB  Q  5,41  T60 target   100 ms', { shape: 'peak', fc: 100 }],
    ['Filter  3: ON  LP       Fc   8.000 Hz', { shape: 'lowpass', fc: 8000 }],
    ['Filter  4: ON  HP       Fc    30,0 Hz', { shape: 'highpass', fc: 30 }],
    ['Filter  5: ON  LPQ      Fc  10.000 Hz  Q  0,400', { shape: 'lowpass', fc: 10000 }],
    ['Filter  6: ON  HPQ      Fc    20,0 Hz  Q  0,500', { shape: 'highpass', fc: 20 }],
    ['Filter  7: ON  LS       Fc     300 Hz  Gain   5,0 dB', { shape: 'lowshelf', fc: 300, corner: false }],
    ['Filter  8: ON  HS       Fc   1.000 Hz  Gain  -3,0 dB', { shape: 'highshelf', fc: 1000, corner: false }],
    ['Filter  9: ON  LS 12dB  Fc   2.000 Hz  Gain  -5,0 dB', { shape: 'lowshelf', fc: 2000, corner: true }],
    ['Filter 12: ON  HS 6dB   Fc  12.000 Hz  Gain  10,0 dB', { shape: 'highshelf', fc: 12000, corner: true }],
    ['Filter 13: ON  NO       Fc     800 Hz', { shape: 'notch', fc: 800 }],
    ['Filter 14: ON  AP       Fc     900 Hz  Q  0,707', { shape: 'allpass', fc: 900 }],
    ['Filter: ON BP Fc 500 Hz', { shape: 'bandpass', fc: 500 }],
    ['Filter: ON PEQ Fc 1 000 Hz Gain 1 dB Q 1'.replace('1 000', '1\u00A0000'), { shape: 'peak', fc: 1000 }],
  ]
  for (const [text, expected] of lines) {
    const read = filter(text)
    for (const [key, value] of Object.entries(expected)) {
      assert.deepEqual(read[key as keyof ApoFilter], value, `${key} of ${text}`)
    }
  }
})

test('a missing width takes the default of its type', () => {
  const width = (text: string) => filter(text).width
  assert.deepEqual(width('Filter: ON LP Fc 100 Hz'), { by: 'q', value: Math.SQRT1_2, given: false })
  assert.deepEqual(width('Filter: ON BP Fc 100 Hz'), { by: 'q', value: Math.SQRT1_2, given: false })
  assert.deepEqual(width('Filter: ON NO Fc 100 Hz'), { by: 'q', value: 30, given: false })
  assert.deepEqual(width('Filter: ON LSC Fc 100 Hz Gain 3 dB'), { by: 'slope', value: 10.8, given: false })
  assert.match(problem('Filter: ON PK Fc 100 Hz Gain 3 dB'), /Q is missing/)
  assert.match(problem('Filter: ON AP Fc 100 Hz'), /Q is missing/)
  assert.match(problem('Filter: ON PK Fc 100 Hz Gain 3 dB Q 0'), /Q is missing/)
})

test('bandwidth beats Q on a peak, and slope beats Q on a shelf', () => {
  assert.deepEqual(filter('Filter: ON PK Fc 100 Hz Gain 3 dB Q 4 BW Oct 0.5').width, { by: 'octaves', value: 0.5, given: true })
  assert.deepEqual(filter('Filter: ON LSC 6 dB Fc 100 Hz Gain 3 dB Q 4').width, { by: 'slope', value: 6, given: true })
  assert.equal(filter('Filter: ON LSC Fc 100 Hz Gain 3 dB Q 0.7 BW Oct 2').width.by, 'q')
})

test('a gain on a filter without gain is passed over', () => {
  assert.equal(filter('Filter: ON HP Fc 100 Hz Gain 6 dB').gainDb, 0)
})

test('8.000 is eight thousand, 12.5 and 100.25 are not', () => {
  const fc = (value: string) => filter(`Filter: ON LP Fc ${value} Hz`).fc
  assert.equal(fc('8.000'), 8000)
  assert.equal(fc('8,000'), 8000)
  assert.equal(fc('12.500'), 12500)
  assert.equal(fc('12.5'), 12.5)
  assert.equal(fc('100.25'), 100.25)
  assert.equal(fc('.500'), 0.5)
  assert.equal(fc('1.5e3'), 1500)
})

test('a line Equalizer APO drops says why', () => {
  assert.match(problem('Filter: ON PK Fc 100 Gain 3 dB Q 1'), /Fc is missing/)
  assert.match(problem('Filter: ON PK Fc 100 Hz Q 1'), /Gain is missing/)
  assert.match(problem('Filter: ON PK Fc 0 Hz Gain 1 dB Q 1'), /above 0 Hz/)
  assert.match(problem('Filter: ON PK Fc 100 Hz Gain 3 dB Q -1'), /above 0/)
  assert.match(problem('Filter: ON XX Fc 100 Hz'), /"XX" is not a filter type/)
  assert.match(problem('Filter: ON constructor Fc 100 Hz'), /not a filter type/)
  assert.match(problem('Filter: on PK Fc 100 Hz Gain 3 dB Q 1'), /capitals/)
  assert.match(problem('preamp: -6 dB'), /Write "Preamp"/)
  assert.match(problem('Preamp: loud'), /gain is missing/)
  assert.match(problem('Convolution:'), /file name/)
  assert.match(problem('VSTPlugin: Library x.dll'), /Windows/)
  assert.match(problem('EndIf'), /colon/)
  assert.match(problem('Endif:'), /Write "EndIf"/)
})

test('switched-off lines, empty slots and notes', () => {
  const state = (text: string) => readApoLine(text).state
  assert.equal(state('# Filter: ON PK Fc 100 Hz Gain 3 dB Q 1'), 'off')
  assert.equal(state('##Preamp: -3 dB'), 'off')
  assert.equal(state('Filter 1: OFF PK Fc 100 Hz Gain 3 dB Q 1'), 'off')
  assert.equal(state('# Convolution: room.wav'), 'off')
  assert.equal(state('# If: sampleRate == 48000'), 'off')
  assert.equal(state('# If: you like more bass, raise this'), 'note')
  assert.equal(state('Filter 15: ON  None'), 'empty')
  assert.equal(state('Filter 15: OFF  None'), 'empty')
  assert.equal(state('   '), 'empty')
  assert.equal(state('#Common preamp'), 'note')
  assert.equal(state('# Preamp: see below'), 'note')
  assert.equal(state('Filter Settings file'), 'note')
  assert.equal(state('Filter Settings: none'), 'note')
  assert.equal(state('Dated: 16.05.2013 21:56:38'), 'note')
})

test('Preamp takes a comma, a plus and no unit', () => {
  assert.equal(command('Preamp: -6,5 dB', 'preamp').gainDb, -6.5)
  assert.equal(command('Preamp: +3', 'preamp').gainDb, 3)
  assert.equal(command('  Preamp :-6.1 dB', 'preamp').gainDb, -6.1)
})

test('GraphicEQ sorts its points and reads commas only without a point', () => {
  assert.deepEqual(command('GraphicEQ: 100 -1.5; 25 3; 1e3 +2;', 'graphic').points, [
    { frequency: 25, gainDb: 3 },
    { frequency: 100, gainDb: -1.5 },
    { frequency: 1000, gainDb: 2 },
  ])
  assert.deepEqual(command('GraphicEQ: 25 1,5; 40 -2,5', 'graphic').points.map((p) => p.gainDb), [1.5, -2.5])
  // With a point in the line a comma separates.
  assert.deepEqual(command('GraphicEQ: 25,1.5,40,-2', 'graphic').points, [
    { frequency: 25, gainDb: 1.5 },
    { frequency: 40, gainDb: -2 },
  ])
  const odd = readApoLine('GraphicEQ: 25 1; 40')
  assert.equal(odd.command?.kind, 'graphic')
  assert.match(odd.remark ?? '', /last frequency/)
  assert.match(problem('GraphicEQ:'), /no points/)
  assert.match(problem('GraphicEQ: 0 1; 40 2'), /above 0 Hz/)
})

test('Copy: factors, dB, channel numbers and constants', () => {
  assert.deepEqual(command('Copy: L=0.5*L+-6dB*R C=2 R=0.0', 'copy').assignments, [
    { to: 'L', from: [{ channel: 'L', factor: 0.5 }, { channel: 'R', factor: 10 ** (-6 / 20) }] },
    { to: 'C', from: [{ channel: '2', factor: 1 }] },
    { to: 'R', from: [{ channel: null, factor: 0 }] },
  ])
  const partly = readApoLine('Copy: L=R L =R')
  assert.equal(partly.command?.kind, 'copy')
  assert.match(partly.remark ?? '', /without spaces/)
  assert.match(problem('Copy: L = R'), /without spaces/)
  assert.match(problem('Copy: L=0,5*R'), /decimal point/)
  assert.match(problem('Copy: L='), /without spaces/)
})

test('Delay, Channel, Stage, Include and Device', () => {
  assert.deepEqual(command('Delay: 50,5ms', 'delay'), { kind: 'delay', amount: 50.5, unit: 'ms' })
  assert.deepEqual(command('Delay: 100 Samples', 'delay'), { kind: 'delay', amount: 100, unit: 'samples' })
  assert.match(problem('Delay: 100'), /10 ms/)
  assert.match(problem('Delay: -5 ms'), /negative/)
  assert.deepEqual(command('Channel: l  R c', 'channel').names, ['L', 'R', 'C'])
  assert.deepEqual(command('Stage: Pre-Mix capture', 'stage').stages, ['pre-mix', 'capture'])
  assert.match(problem('Stage: loud'), /pre-mix/)
  assert.equal(command('Include:  sub\\room 1.txt', 'include').path, 'sub\\room 1.txt')
  assert.equal(command('Device: Speakers; Headphones', 'device').pattern, 'Speakers; Headphones')
})

test('If, Eval and a line with expressions', () => {
  assert.equal(command('If: sampleRate == 48000 ', 'if').test, 'sampleRate == 48000')
  assert.equal(command('ElseIf: x', 'elseif').test, 'x')
  assert.equal(command('Else: anything', 'else').kind, 'else')
  assert.equal(command(' EndIf:', 'endif').kind, 'endif')
  assert.equal(command('Eval: gain = -6', 'eval').expression, 'gain = -6')
  // It still opens its block, so it stays an If.
  const broken = readApoLine('If: sampleRate ==')
  assert.equal(broken.command?.kind, 'if')
  assert.match(broken.problem ?? '', /missing at the end/)

  const raw = command('Filter 2: ON PK Fc `f` Hz Gain 3 dB Q 1', 'calculated')
  assert.deepEqual([raw.name, raw.value], ['Filter', 'ON PK Fc `f` Hz Gain 3 dB Q 1'])
  assert.equal(readApoLine('Filter: OFF PK Fc `f` Hz Gain 3 dB Q 1').state, 'off')
  assert.equal(readApoLine('# Preamp: `g` dB').state, 'off')
  assert.equal(readApoLine('# Tip: use `sampleRate` here').state, 'note')
  // Equalizer APO calculates nothing in these.
  assert.equal(command('Device: `x`', 'device').pattern, '`x`')
  assert.match(problem('If: `x`'), /"`" does not fit/)
})

test('IIR needs two coefficients per order and one more pair', () => {
  assert.deepEqual(command('Filter: ON IIR Order 1 Coefficients 1 0.5 2 -0.5', 'iir'), { kind: 'iir', b: [1, 0.5], a: [2, -0.5] })
  assert.match(problem('Filter: ON IIR Order 2 Coefficients 1 2 3 4'), /needs 6 coefficients. This line has 4/)
  assert.match(problem('Filter: ON IIR Coefficients 1 2'), /Order is missing/)
  assert.match(problem('Filter: ON IIR Order 1 Coefficients 1 1 0 1'), /cannot be used/)
})
