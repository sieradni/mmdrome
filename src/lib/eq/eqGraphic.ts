/**
 * GraphicEQ: a curve through frequency and gain points, as Equalizer APO plays
 * it. The gain runs straight in dB over log frequency and holds its end values.
 * Points have to be sorted by frequency.
 */

import { fft } from './eqFft'
import type { EqPoint } from './eqTypes'

export function graphicGainDb(points: EqPoint[], frequency: number): number {
  const right = points.findIndex((p) => p.frequency >= frequency)
  if (right < 0) return points[points.length - 1].gainDb
  if (right === 0) return points[0].gainDb
  const a = points[right - 1]
  const b = points[right]
  return a.gainDb + slopeOf(a, b) * Math.log(frequency / a.frequency)
}

function slopeOf(a: EqPoint, b: EqPoint): number {
  return (b.gainDb - a.gainDb) / Math.log(b.frequency / a.frequency)
}

/** Add a curve to a list of levels at 0, binHz, 2·binHz … */
function addCurve(levels: Float64Array, points: EqPoint[], binHz: number): void {
  const binAt = (frequency: number) => Math.min(levels.length, Math.ceil(frequency / binHz))
  const last = points.length - 1
  let k = 0
  for (const end = binAt(points[0].frequency); k < end; k++) levels[k] += points[0].gainDb
  for (let p = 0; p < last; p++) {
    const a = points[p]
    const slope = slopeOf(a, points[p + 1])
    for (const end = binAt(points[p + 1].frequency); k < end; k++) {
      levels[k] += a.gainDb + slope * Math.log((k * binHz) / a.frequency)
    }
  }
  for (; k < levels.length; k++) levels[k] += points[last].gainDb
}

/** Equalizer APO treats anything quieter as this. */
const FLOOR_DB = -100

/**
 * One minimum-phase filter for one or more curves in a row. Their gains add up
 * in dB, which is what playing them one after another does.
 *
 * Minimum phase means no delay, and no ringing before a sound. It comes from
 * the folded cepstrum of the wanted level. Only the last quarter fades out.
 * Equalizer APO fades the whole filter, which is twice as far from the typed
 * curve in the bass (0.12 dB instead of 0.05 dB on a real headphone curve).
 */
export function graphicImpulse(curves: EqPoint[][], sampleRate: number, length: number): Float64Array {
  const n = length * 2
  const levels = new Float64Array(n / 2 + 1)
  for (const points of curves) addCurve(levels, points, sampleRate / n)

  const re = new Float64Array(n)
  const im = new Float64Array(n)
  for (let k = 0; k <= n / 2; k++) {
    re[k] = (Math.max(FLOOR_DB, levels[k]) / 20) * Math.LN10
    re[(n - k) % n] = re[k]
  }
  fft(re, im, true)
  im.fill(0)
  for (let i = 1; i < n / 2; i++) re[i] *= 2
  re.fill(0, n / 2 + 1)
  fft(re, im)
  for (let k = 0; k < n; k++) {
    const size = Math.exp(re[k])
    re[k] = size * Math.cos(im[k])
    im[k] = size * Math.sin(im[k])
  }
  fft(re, im, true)
  const out = re.slice(0, length)
  const fade = length / 4
  for (let i = 0; i < fade; i++) out[length - fade + i] *= 0.5 * (1 + Math.cos((Math.PI * i) / fade))
  return out
}
