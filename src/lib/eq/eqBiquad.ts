/**
 * The maths of one recursive filter: Equalizer APO's biquads (the Audio EQ
 * Cookbook formulas) and its free-form IIR lines.
 */

import type { ApoFilter } from './apoLine'

/** y[n] = Σ b[k]·x[n−k] − Σ a[k]·y[n−k]. a[0] is always 1. */
export interface IirCoefficients {
  b: number[]
  a: number[]
}

/** LS and HS give the corner of the shelf. This is its centre. */
function shelfCentre(filter: ApoFilter): number {
  const { fc, gainDb, width } = filter
  if (!filter.corner) return fc
  const A = 10 ** (gainDb / 40)
  const slope =
    width.by === 'slope'
      ? width.value / 12
      : 1 / ((1 / width.value ** 2 - 2) / (A + 1 / A) + 1)
  const factor = 10 ** (Math.abs(gainDb) / 80 / slope)
  return filter.shape === 'lowshelf' ? fc * factor : fc / factor
}

function alphaOf(filter: ApoFilter, w: number, A: number): number {
  const { by, value } = filter.width
  const sin = Math.sin(w)
  if (by === 'q') return sin / (2 * value)
  if (by === 'octaves') return sin * Math.sinh(((Math.LN2 / 2) * value * w) / sin)
  return (sin / 2) * Math.sqrt((A + 1 / A) * (12 / value - 1) + 2)
}

/**
 * A filter can lie past what the sample rate holds, or be too steep for its
 * gain. Equalizer APO runs it anyway and it becomes unstable.
 */
export type FilterFault = 'too high' | 'too steep'

export function filterCoefficients(filter: ApoFilter, sampleRate: number): IirCoefficients | FilterFault {
  const f0 = shelfCentre(filter)
  if (!(f0 > 0 && f0 < sampleRate / 2)) return 'too high'
  const w = (2 * Math.PI * f0) / sampleRate
  const cos = Math.cos(w)
  const A = 10 ** (filter.gainDb / 40)
  const alpha = alphaOf(filter, w, A)
  if (!(alpha > 0 && Number.isFinite(alpha))) return 'too steep'

  switch (filter.shape) {
    case 'peak':
      return normalise([1 + alpha * A, -2 * cos, 1 - alpha * A], [1 + alpha / A, -2 * cos, 1 - alpha / A])
    case 'lowpass':
      return normalise([(1 - cos) / 2, 1 - cos, (1 - cos) / 2], [1 + alpha, -2 * cos, 1 - alpha])
    case 'highpass':
      return normalise([(1 + cos) / 2, -(1 + cos), (1 + cos) / 2], [1 + alpha, -2 * cos, 1 - alpha])
    case 'bandpass':
      return normalise([alpha, 0, -alpha], [1 + alpha, -2 * cos, 1 - alpha])
    case 'notch':
      return normalise([1, -2 * cos, 1], [1 + alpha, -2 * cos, 1 - alpha])
    case 'allpass':
      return normalise([1 - alpha, -2 * cos, 1 + alpha], [1 + alpha, -2 * cos, 1 - alpha])
    case 'lowshelf': {
      const beta = 2 * Math.sqrt(A) * alpha
      const up = A + 1
      const down = A - 1
      return normalise(
        [A * (up - down * cos + beta), 2 * A * (down - up * cos), A * (up - down * cos - beta)],
        [up + down * cos + beta, -2 * (down + up * cos), up + down * cos - beta]
      )
    }
    case 'highshelf': {
      const beta = 2 * Math.sqrt(A) * alpha
      const up = A + 1
      const down = A - 1
      return normalise(
        [A * (up + down * cos + beta), -2 * A * (down + up * cos), A * (up + down * cos - beta)],
        [up - down * cos + beta, 2 * (down - up * cos), up - down * cos - beta]
      )
    }
  }
}

/** Null when the output coefficients describe a filter that never settles. */
export function iirCoefficients(b: number[], a: number[]): IirCoefficients | null {
  const filter = normalise(b, a)
  return isStable(filter.a) ? filter : null
}

function normalise(b: number[], a: number[]): IirCoefficients {
  return { b: b.map((v) => v / a[0]), a: a.map((v) => v / a[0]) }
}

/** Schur–Cohn: every reflection coefficient of a settling filter is below 1. */
function isStable(a: number[]): boolean {
  let poly = a
  while (poly.length > 1) {
    const k = poly.at(-1)!
    if (!(Math.abs(k) < 1)) return false
    const last = poly.length - 1
    const scale = 1 - k * k
    poly = poly.slice(0, last).map((v, i) => (v - k * poly[last - i]) / scale)
  }
  return true
}

/**
 * How much of a filter's ringing is left after one sample: the size of its
 * slowest pole. Null above second order, where there is no short formula.
 */
export function decayPerSample({ a }: IirCoefficients): number | null {
  if (a.length > 3) return null
  const a1 = a[1] ?? 0
  const a2 = a[2] ?? 0
  const spread = a1 * a1 - 4 * a2
  return spread < 0 ? Math.sqrt(a2) : (Math.abs(a1) + Math.sqrt(spread)) / 2
}

/** The level the filter gives a tone of `w` radians per sample, as a factor. */
export function iirLevel({ b, a }: IirCoefficients, w: number): number {
  const cos = Math.cos(w)
  const sin = -Math.sin(w)
  return size(b, cos, sin) / size(a, cos, sin)
}

/** |c[0] + c[1]·z + c[2]·z² …| for z = cos + i·sin. */
function size(c: number[], cos: number, sin: number): number {
  let re = 0
  let im = 0
  for (let k = c.length - 1; k >= 0; k--) {
    const next = re * cos - im * sin + c[k]
    im = re * sin + im * cos
    re = next
  }
  return Math.sqrt(re * re + im * im)
}

/** Where a biquad does its work, in radians per sample: the angle of its poles. */
export function poleAngle({ a }: IirCoefficients): number | null {
  if (a.length !== 3 || !(a[2] > 0)) return null
  return Math.acos(Math.max(-1, Math.min(1, -a[1] / (2 * Math.sqrt(a[2])))))
}
