import test from 'node:test'
import assert from 'node:assert/strict'
import {
  SPEED_PRESETS,
  SPEED_STOPS,
  clampSemitones,
  formatCents,
  formatSemitones,
  formatSpeed,
  nextStop,
  octavesToSemitones,
  speedToStop,
  splitPitch,
  stopToSpeed,
  tapeSemitones,
} from '../src/lib/pitchSpeed'

test('the speed slider covers 0.2 to 4 in rising steps, every preset among them', () => {
  assert.equal(SPEED_STOPS[0], 0.2)
  assert.equal(SPEED_STOPS.at(-1), 4)
  for (let i = 1; i < SPEED_STOPS.length; i++) assert.ok(SPEED_STOPS[i] > SPEED_STOPS[i - 1])
  for (const preset of SPEED_PRESETS) assert.ok(SPEED_STOPS.includes(preset), `${preset} is a stop`)
})

test('speed and slider position are inverses on every stop', () => {
  SPEED_STOPS.forEach((speed, i) => {
    assert.equal(speedToStop(speed), i)
    assert.equal(stopToSpeed(i), speed)
  })
})

test('a speed saved by the old slider sits between two stops, and a step leaves it for the next one', () => {
  const at = speedToStop(1.37)
  assert.ok(at > speedToStop(1.35) && at < speedToStop(1.4))
  assert.equal(nextStop(1.37, 1), 1.4)
  assert.equal(nextStop(1.37, -1), 1.35)
  assert.equal(nextStop(1, 1), 1.05)
  assert.equal(nextStop(1, -1), 0.95)
  assert.equal(nextStop(4, 1), 4)
  assert.equal(nextStop(0.2, -1), 0.2)
})

test('every pitch the two sliders can reach survives the trip through octaves', () => {
  for (let hundredths = -2400; hundredths <= 2400; hundredths++) {
    const st = hundredths / 100
    const { whole, cents } = splitPitch(octavesToSemitones(st / 12))
    assert.equal(Math.round(whole * 100 + cents), hundredths)
    assert.ok(Math.abs(cents) <= 50)
  }
  assert.deepEqual(splitPitch(2.25), { whole: 2, cents: 25 })
  assert.deepEqual(splitPitch(-0.32), { whole: 0, cents: -32 })
  assert.equal(clampSemitones(30), 24)
  assert.equal(clampSemitones(-30), -24)
})

test('values read the way people say them', () => {
  assert.equal(formatSpeed(1), '1×')
  assert.equal(formatSpeed(1.25), '1.25×')
  assert.equal(formatSemitones(0), '0 semitones')
  assert.equal(formatSemitones(1), '+1 semitone')
  assert.equal(formatSemitones(-2), '−2 semitones')
  assert.equal(formatSemitones(0.4), '+0.4 semitones')
  assert.equal(formatCents(25), '+25 cents')
  assert.equal(formatCents(-1), '−1 cent')
  assert.equal(formatCents(0), '0 cents')
})

test('tape mode: double speed is an octave up, half speed an octave down', () => {
  assert.equal(tapeSemitones(2), 12)
  assert.equal(tapeSemitones(0.5), -12)
  assert.equal(tapeSemitones(1), 0)
})
