/** The axes of the equalizer's graph: what is in view, its lines, and dragging on it. */

import { MAX_FREQUENCY, MIN_FREQUENCY } from './eqResponse'
import { SPECTRUM_BAND_COUNT, spectrumBandEdges } from './spectrumCore'

/** A point on the curve that can be dragged. */
export interface CurveDot {
  key: string
  hz: number
  /** Its own gain, or null when it has none and only moves sideways. */
  db: number | null
  /** The curve it sits on: 0 for left, 1 for right. */
  side: 0 | 1
  /** Only its gain can change. */
  fixed?: boolean
  /** What it is, with its values. */
  label: string
}

/** The frequencies in view, on a log axis. */
export interface GraphView {
  from: number
  to: number
}

export const FULL_VIEW: GraphView = { from: MIN_FREQUENCY, to: MAX_FREQUENCY }

const FULL_SPAN = Math.log10(MAX_FREQUENCY / MIN_FREQUENCY)
/** The closest zoom: a little more than an octave. */
const MIN_SPAN = 0.35

/** Where a frequency is, from 0 at the left edge to 1 at the right. */
export function positionOf(view: GraphView, hz: number): number {
  return Math.log(hz / view.from) / Math.log(view.to / view.from)
}

export function frequencyAt(view: GraphView, position: number): number {
  return view.from * (view.to / view.from) ** position
}

function viewOf(start: number, span: number): GraphView {
  const from = Math.min(Math.max(start, Math.log10(MIN_FREQUENCY)), Math.log10(MAX_FREQUENCY) - span)
  return span >= FULL_SPAN ? FULL_VIEW : { from: 10 ** from, to: 10 ** (from + span) }
}

/** Zoom about a position, which stays where it is. A factor below 1 zooms in. */
export function zoomView(view: GraphView, factor: number, position: number): GraphView {
  const span = Math.log10(view.to / view.from)
  const next = Math.min(FULL_SPAN, Math.max(MIN_SPAN, span * factor))
  return viewOf(Math.log10(view.from) + position * (span - next), next)
}

/** Move the view by a part of its width. */
export function panView(view: GraphView, by: number): GraphView {
  const span = Math.log10(view.to / view.from)
  return viewOf(Math.log10(view.from) + by * span, span)
}

/** 20, 50, 100, 200, 500, 1000 … as far as they are in view. */
export function frequencyLines({ from, to }: GraphView): number[] {
  const lines: number[] = []
  for (let decade = Math.floor(Math.log10(from)); decade <= Math.log10(to); decade++) {
    for (const step of [1, 2, 5]) {
      const hz = step * 10 ** decade
      if (hz >= from * 0.999 && hz <= to * 1.001) lines.push(hz)
    }
  }
  return lines
}

/** The levels in view, in dB. 0 dB is always one of them. */
export interface LevelRange {
  low: number
  high: number
}

const LEVEL_STEP = 6
const MAX_LEVEL = 48
/** A steep filter falls for ever. Below this the shape is all there is to see. */
const DEEPEST_FIT = 30

const stepUp = (db: number) => Math.ceil(db / LEVEL_STEP) * LEVEL_STEP

/** The range that shows a curve with a little air around it. */
export function fitRange(levels: ArrayLike<number>): LevelRange {
  let [low, high] = [Infinity, -Infinity]
  for (let i = 0; i < levels.length; i++) {
    low = Math.min(low, levels[i])
    high = Math.max(high, levels[i])
  }
  if (!levels.length) [low, high] = [0, 0]
  low = Math.max(low, high - DEEPEST_FIT)
  return {
    low: -Math.min(MAX_LEVEL, Math.max(LEVEL_STEP, stepUp(1 - low))),
    high: Math.min(MAX_LEVEL, Math.max(LEVEL_STEP, stepUp(high + 1))),
  }
}

/** One step more or less at both ends. */
export function stepRange({ low, high }: LevelRange, steps: 1 | -1): LevelRange {
  const step = (db: number) => Math.min(MAX_LEVEL, Math.max(LEVEL_STEP, db + steps * LEVEL_STEP))
  return { low: -step(-low), high: step(high) }
}

export function levelLines({ low, high }: LevelRange): number[] {
  const step = high - low > 36 ? 2 * LEVEL_STEP : LEVEL_STEP
  const lines: number[] = []
  for (let db = Math.ceil(low / step) * step; db <= high; db += step) lines.push(db || 0)
  return lines
}

/**
 * How far a drag counts on one axis. The first few pixels do not, so that a
 * tap moves nothing and a drag upwards does not also move sideways.
 */
export function pastSlop(distance: number, slop: number): number {
  return Math.abs(distance) <= slop ? 0 : distance - Math.sign(distance) * slop
}

const SPECTRUM_EDGES = spectrumBandEdges(SPECTRUM_BAND_COUNT)

/** The outline of the spectrum, one step for each band, standing on `floor`. */
export function spectrumOutline(
  levels: ArrayLike<number>,
  xOf: (hz: number) => number,
  floor: number,
  height: number
): string {
  let path = `M${xOf(SPECTRUM_EDGES[0]).toFixed(1)} ${floor}`
  for (let i = 0; i < levels.length; i++) {
    path += `V${(floor - levels[i] * height).toFixed(1)}H${xOf(SPECTRUM_EDGES[i + 1]).toFixed(1)}`
  }
  return `${path}V${floor}Z`
}

/** Three digits, which is finer than anyone hears. */
export const roundFrequency = (hz: number) => Number(hz.toPrecision(3))
