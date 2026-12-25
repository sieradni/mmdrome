/**
 * What the Pitch & Speed page counts in. The engine takes a speed factor and a
 * pitch in octaves; people think in "a bit slower" and "two semitones up".
 */

function range(from: number, to: number, step: number): number[] {
  const count = Math.round((to - from) / step)
  return Array.from({ length: count }, (_, i) => Number((from + i * step).toFixed(2)))
}

/** The speeds the slider lands on: close together around normal speed, where a
 *  small change is heard, and wider apart where it is not. */
export const SPEED_STOPS: readonly number[] = [...range(0.2, 2, 0.05), ...range(2, 4, 0.25), 4]
export const SPEED_PRESETS: readonly number[] = [0.5, 0.75, 1, 1.25, 1.5, 2]
export const SPEED_MIN = SPEED_STOPS[0]
export const SPEED_MAX = SPEED_STOPS[SPEED_STOPS.length - 1]
export const SEMITONES_MAX = 24
/** Half a semitone either way, so the two pitch sliders reach every pitch. */
export const CENTS_MAX = 50

export function clampSpeed(speed: number): number {
  return Math.min(SPEED_MAX, Math.max(SPEED_MIN, Number(speed.toFixed(2))))
}

/** Slider position to speed. */
export function stopToSpeed(stop: number): number {
  return SPEED_STOPS[Math.min(SPEED_STOPS.length - 1, Math.max(0, Math.round(stop)))]
}

/** Speed to slider position; a fine-tuned speed sits between two stops. */
export function speedToStop(speed: number): number {
  const s = clampSpeed(speed)
  const next = SPEED_STOPS.findIndex((stop) => stop >= s)
  if (next <= 0) return 0
  const [a, b] = [SPEED_STOPS[next - 1], SPEED_STOPS[next]]
  return next - 1 + (s - a) / (b - a)
}

/** One notch slower or faster; from between two stops, to the nearer end. */
export function nextStop(speed: number, by: 1 | -1): number {
  const at = speedToStop(speed)
  return stopToSpeed(by > 0 ? Math.floor(at) + 1 : Math.ceil(at) - 1)
}

export function formatSpeed(speed: number): string {
  return `${Number(speed.toFixed(2))}×`
}

export function octavesToSemitones(octaves: number): number {
  return Number((octaves * 12).toFixed(2)) || 0
}

export function clampSemitones(semitones: number): number {
  return Math.min(SEMITONES_MAX, Math.max(-SEMITONES_MAX, Number(semitones.toFixed(2)))) || 0
}

/** A pitch as the page's two sliders hold it: whole semitones, and cents
 *  (hundredths of a semitone) from there. */
export function splitPitch(semitones: number): { whole: number; cents: number } {
  const whole = Math.round(semitones) || 0
  return { whole, cents: Math.round((semitones - whole) * 100) || 0 }
}

export function formatCents(cents: number): string {
  return `${cents > 0 ? '+' : cents < 0 ? '−' : ''}${Math.abs(cents)} ${Math.abs(cents) === 1 ? 'cent' : 'cents'}`
}

export function formatSemitones(semitones: number): string {
  const n = octavesToSemitones(semitones / 12)
  return `${n > 0 ? '+' : n < 0 ? '−' : ''}${Math.abs(n)} ${Math.abs(n) === 1 ? 'semitone' : 'semitones'}`
}

/** How far the speed alone moves the pitch in tape mode. */
export function tapeSemitones(speed: number): number {
  return Number((Math.log2(speed) * 12).toFixed(1)) || 0
}
