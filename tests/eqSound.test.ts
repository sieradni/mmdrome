// Pins the one answer to "what does this setting sound like".

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { BUILTIN_PRESETS, FLAT_PRESET, NO_CONFIG, textConfig, type BandsPreset } from '../src/lib/eq/eqModel'
import { BAND_FREQUENCIES } from '../src/lib/eq/eqBands'
import { configProgram, settingHeadroomDb, settingImpulse } from '../src/lib/eq/eqSound'
import { measureImpulse, peakDb } from '../src/lib/eq/eqResponse'

const RATE = 48000
const bands = (gains: number[]): BandsPreset => ({ id: 'x', name: 'x', mode: 'bands', gains })
const config = (text: string) => textConfig('x', 'x', text)
const AT_BANDS = Float64Array.from(BAND_FREQUENCIES)

test('a setting that changes nothing needs no engine', () => {
  assert.equal(settingImpulse(FLAT_PRESET, RATE, true), null)
  assert.equal(settingImpulse(NO_CONFIG, RATE, true), null)
  const neutral = 'Preamp: 0 dB\nFilter: ON PK Fc 100 Hz Gain 0 dB Q 1\nGraphicEQ: 20 0; 2000 0\nDelay: 0 ms\n# Preamp: -3 dB'
  assert.equal(settingImpulse(config(neutral), RATE, true), null)
  assert.notEqual(settingImpulse(config('Preamp: -1 dB'), RATE, true), null)
  assert.notEqual(settingImpulse(config('Copy: L=R R=L'), RATE, true), null)
})

test('every band is heard at the value on its knob, minus the headroom', () => {
  for (const preset of BUILTIN_PRESETS.slice(1)) {
    const top = Math.max(...preset.gains)
    assert.ok(Math.abs(settingHeadroomDb(preset, RATE) - top) < 0.01)
    const { left } = measureImpulse(settingImpulse(preset, RATE, true)!, AT_BANDS)
    preset.gains.forEach((gain, i) => assert.ok(Math.abs(left[i] - (gain - top)) < 0.1, `${preset.id} ${i}: ${left[i]}`))
  }
})

test('headroom takes what the preamp leaves over, and off is the level as written', () => {
  const setting = config('Preamp: -2 dB\nFilter: ON PK Fc 1000 Hz Gain 5 dB Q 1')
  assert.ok(Math.abs(settingHeadroomDb(setting, RATE) - 3) < 0.001)
  const at1k = (headroom: boolean) => measureImpulse(settingImpulse(setting, RATE, headroom)!, Float64Array.of(1000)).left[0]
  assert.ok(Math.abs(at1k(true)) < 0.01)
  assert.ok(Math.abs(at1k(false) - 3) < 0.01)
  assert.equal(settingHeadroomDb(config('Preamp: -8 dB\nFilter: ON PK Fc 1000 Hz Gain 5 dB Q 1'), RATE), 0)
})

test('no boost can pass full level with headroom on', () => {
  const setting = config('Filter: ON PK Fc 60 Hz Gain 9 dB Q 6\nFilter: ON HS Fc 3000 Hz Gain 7 dB\nChannel: L\nPreamp: 4 dB')
  assert.ok(peakDb(configProgram(setting, RATE).ops, RATE) > 10)
  const { left, right } = measureImpulse(settingImpulse(setting, RATE, true)!, Float64Array.from({ length: 400 }, (_, i) => 20 * 1.0175 ** i))
  assert.ok(Math.max(...left, ...right) < 0.05)
})

test('the same files give the same steps again, for each rate and device', () => {
  const setting = config('Device: A\nPreamp: -1 dB\nDevice: B\nPreamp: -2 dB')
  assert.equal(configProgram(setting, RATE), configProgram(setting, RATE))
  assert.notEqual(configProgram(setting, RATE), configProgram(setting, 44100))
  assert.equal(configProgram({ ...setting, device: 'B' }, RATE).ops.length, 1)
  assert.equal(configProgram(setting, RATE).ops.length, 0)
  assert.equal(settingImpulse(bands([1, 0, 0, 0, 0, 0, 0, 0, 0, 0]), 44100, false)!.sampleRate, 44100)
})
