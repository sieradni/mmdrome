/** Fast Fourier transform for the equalizer's impulse responses. */

interface Tables {
  cos: Float64Array
  sin: Float64Array
  swap: Uint32Array
}

const tables = new Map<number, Tables>()

function tablesFor(n: number): Tables {
  const known = tables.get(n)
  if (known) return known
  if (n < 2 || (n & (n - 1)) !== 0) throw new Error(`FFT length ${n} is not a power of two`)
  const cos = new Float64Array(n / 2)
  const sin = new Float64Array(n / 2)
  for (let i = 0; i < n / 2; i++) {
    cos[i] = Math.cos((2 * Math.PI * i) / n)
    sin[i] = Math.sin((2 * Math.PI * i) / n)
  }
  const swap = new Uint32Array(n)
  for (let i = 0; i < n; i++) swap[i] = (swap[i >> 1] >> 1) | (i & 1 ? n >> 1 : 0)
  const made = { cos, sin, swap }
  tables.set(n, made)
  return made
}

/** In place, for a power-of-two length. The inverse is scaled by 1/n. */
export function fft(re: Float64Array, im: Float64Array, inverse = false): void {
  const n = re.length
  const { cos, sin, swap } = tablesFor(n)
  // The inverse is the forward transform with real and imaginary swapped.
  const x = inverse ? im : re
  const y = inverse ? re : im
  for (let i = 0; i < n; i++) {
    const j = swap[i]
    if (j > i) {
      const a = x[i]
      x[i] = x[j]
      x[j] = a
      const b = y[i]
      y[i] = y[j]
      y[j] = b
    }
  }
  // Block by block, so that memory is read in order. The other loop order is
  // three times slower at the lengths used here.
  for (let half = 1; half < n; half <<= 1) {
    const step = n / (half << 1)
    for (let start = 0; start < n; start += half << 1) {
      for (let k = 0, t = 0; k < half; k++, t += step) {
        const i = start + k
        const j = i + half
        const c = cos[t]
        const s = sin[t]
        const a = x[j] * c + y[j] * s
        const b = y[j] * c - x[j] * s
        x[j] = x[i] - a
        y[j] = y[i] - b
        x[i] += a
        y[i] += b
      }
    }
  }
  if (!inverse) return
  for (let i = 0; i < n; i++) {
    x[i] /= n
    y[i] /= n
  }
}

/** The smallest power of two that is at least `n`. */
export function powerOfTwo(n: number): number {
  let size = 2
  while (size < n) size *= 2
  return size
}

/** The first `length` samples of two real signals convolved. */
export function convolve(x: Float64Array, h: Float64Array, length: number): Float64Array {
  const n = powerOfTwo(x.length + h.length - 1)
  // Two real signals fit in one complex transform.
  const re = new Float64Array(n)
  const im = new Float64Array(n)
  re.set(x)
  im.set(h)
  fft(re, im)
  const outRe = new Float64Array(n)
  const outIm = new Float64Array(n)
  for (let k = 0; k <= n / 2; k++) {
    const m = (n - k) & (n - 1)
    // X = (Z[k] + Z*[m]) / 2, H = (Z[k] − Z*[m]) / 2i, and the product X·H.
    const xr = (re[k] + re[m]) / 2
    const xi = (im[k] - im[m]) / 2
    const hr = (im[k] + im[m]) / 2
    const hi = (re[m] - re[k]) / 2
    const pr = xr * hr - xi * hi
    const pi = xr * hi + xi * hr
    outRe[k] = pr
    outIm[k] = pi
    outRe[m] = pr
    outIm[m] = -pi
  }
  fft(outRe, outIm, true)
  return outRe.slice(0, length)
}
