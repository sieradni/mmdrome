/**
 * Changes to one line of a config. Only the number that changed is rewritten:
 * spacing, comments, decimal commas and everything else stay as pasted.
 */

import {
  FILTER_NUMBERS,
  FILTER_TYPE,
  filterHasGain,
  graphicNumbers,
  readApoLine,
  splitApoLine,
  type ApoFilter,
  type FilterShape,
  type FilterWidth,
} from './apoLine'
import type { EqPoint } from './eqTypes'

/** Numbers as they are written into a config. */
const written = (value: number, decimals: number) => String(Number(value.toFixed(decimals)) || 0)
/** Never three decimals: Equalizer APO reads `1.250` as 1250. */
export const writeFrequency = (hz: number) => written(hz, 2)
export const writeGain = (db: number) => written(db, 2)
export const writeWidth = (width: number) => written(width, 3)

interface Span {
  start: number
  end: number
}

function replaceSpan(text: string, { start, end }: Span, value: string): string {
  return text.slice(0, start) + value + text.slice(end)
}

/** Where the text after the colon starts. */
function valueStart(text: string): number {
  return text.length - (splitApoLine(text).value ?? '').length
}

function filterSpan(text: string, field: keyof typeof FILTER_NUMBERS): Span | null {
  const start = valueStart(text)
  const match = FILTER_NUMBERS[field].exec(text.slice(start).replaceAll(',', '.'))
  if (!match) return null
  const from = start + match.index + match[1].length
  return { start: from, end: from + match[2].length }
}

/** A whole number keeps its comma as well, or the next step of a drag would be written with a point. */
const withComma = (value: string) => (value.includes('.') ? value.replace('.', ',') : `${value},0`)

/** Write a number the way the one it replaces was written. */
function putNumber(text: string, span: Span, value: string): string {
  const comma = text.slice(span.start, span.end).includes(',')
  return replaceSpan(text, span, comma ? withComma(value) : value)
}

function filterOf(text: string): ApoFilter | null {
  const { command } = readApoLine(text)
  return command?.kind === 'filter' ? command : null
}

/** Off puts a `#` in front. On takes it away, and turns a filter's OFF into ON. */
export function switchLine(text: string, on: boolean): string {
  const { state } = readApoLine(text)
  if (on ? state !== 'off' : state !== 'on') return text
  if (!on) return `# ${text}`
  const open = text.replace(/^(?:\s*#)+\s?/, '')
  const start = valueStart(open)
  return open.slice(0, start) + open.slice(start).replace(/^(\s*)OFF(?=\s)/, '$1ON')
}

export function setFilterFrequency(text: string, hz: number): string {
  const span = filterSpan(text, 'fc')
  return span ? putNumber(text, span, writeFrequency(hz)) : text
}

export function setFilterGain(text: string, db: number): string {
  const span = filterSpan(text, 'gain')
  return span ? putNumber(text, span, writeGain(db)) : text
}

/** The width `setFilterWidth` changes: the one on the line, or the Q that sounds like the default. */
export function shownWidth({ width, gainDb }: ApoFilter): Pick<FilterWidth, 'by' | 'value'> {
  if (width.given || width.by === 'q') return width
  const a = 10 ** (gainDb / 40)
  return { by: 'q', value: 1 / Math.sqrt((a + 1 / a) * (12 / width.value - 1) + 2) }
}

/** Changes the Q, bandwidth or slope the line uses, or gives it a Q. */
export function setFilterWidth(text: string, width: number): string {
  const filter = filterOf(text)
  if (!filter) return text
  if (filter.width.given) return putNumber(text, filterSpan(text, filter.width.by)!, writeWidth(width))
  // A bare LS or HS names its centre. With a Q it would name its corner.
  const typed = filter.type === 'LS' || filter.type === 'HS' ? replaceType(text, `${filter.type}C`) : text
  return `${typed.trimEnd()} Q ${writeWidth(width)}`
}

function replaceType(text: string, type: string): string {
  const start = valueStart(text)
  const match = FILTER_TYPE.exec(text.slice(start))
  if (!match) return text
  const from = start + match[1].length
  return replaceSpan(text, { start: from, end: from + match[2].length }, type)
}

/** The width a new filter of a shape starts with. */
const USUAL_Q: Record<FilterShape, number> = {
  peak: 1.41,
  bandpass: 1.41,
  lowshelf: 0.71,
  highshelf: 0.71,
  lowpass: 0.71,
  highpass: 0.71,
  allpass: 0.71,
  notch: 10,
}

const TYPE_NAMES: Record<FilterShape, string> = {
  peak: 'PK',
  lowshelf: 'LSC',
  highshelf: 'HSC',
  lowpass: 'LPQ',
  highpass: 'HPQ',
  bandpass: 'BP',
  notch: 'NO',
  allpass: 'AP',
}

/** The shapes in the order they are offered. */
export const FILTER_SHAPES = Object.keys(TYPE_NAMES) as FilterShape[]

/** A new shape is a new filter at the same place, so its numbers are written afresh. */
export function setFilterShape(text: string, shape: FilterShape): string {
  const filter = filterOf(text)
  if (!filter || filter.shape === shape) return text
  const start = valueStart(text)
  const state = /^\s*OFF\s/.test(text.slice(start)) ? 'OFF' : 'ON'
  return `${text.slice(0, start)} ${filterText(shape, filter.fc, filter.gainDb, state)}`
}

function filterText(shape: FilterShape, hz: number, db: number, state = 'ON'): string {
  const gain = filterHasGain(shape) ? ` Gain ${writeGain(db)} dB` : ''
  return `${state} ${TYPE_NAMES[shape]} Fc ${writeFrequency(hz)} Hz${gain} Q ${writeWidth(USUAL_Q[shape])}`
}

export const newFilterLine = (hz = 1000) => `Filter: ${filterText('peak', hz, 0)}`

/** A `GraphicEQ` line through these points. */
export function graphicLine(points: EqPoint[]): string {
  const sorted = [...points].sort((a, b) => a.frequency - b.frequency)
  return `GraphicEQ: ${sorted.map((p) => `${writeFrequency(p.frequency)} ${writeGain(p.gainDb)}`).join('; ')}`
}

/** The one number of a `Preamp` or `Delay` line. */
export function setLeadingNumber(text: string, value: number): string {
  const start = valueStart(text)
  const match = /^(\s*)([-+]?[0-9.,]+)/.exec(text.slice(start))
  if (!match) return text
  const from = start + match[1].length
  return putNumber(text, { start: from, end: from + match[2].length }, writeGain(value))
}

/** `index` counts the points from low to high frequency, as they are read. */
export function setGraphicGain(text: string, index: number, db: number): string {
  const start = valueStart(text)
  const value = text.slice(start)
  const numbers = graphicNumbers(value)
  const points = []
  for (let i = 0; i + 1 < numbers.length; i += 2) points.push({ hz: numbers[i].value, gain: numbers[i + 1] })
  points.sort((a, b) => a.hz - b.hz)
  const gain = points[index]?.gain
  if (!gain) return text
  // One point in the line makes every comma a separator.
  const comma = !value.includes('.') && value.includes(',')
  const number = comma ? withComma(writeGain(db)) : writeGain(db)
  return replaceSpan(text, { start: start + gain.start, end: start + gain.end }, number)
}

// ── Lines in a file ─────────────────────────────────────────────────────

/** Replace one line. Its line break stays as it was. */
export function replaceLine(fileText: string, index: number, line: string): string {
  const lines = fileText.split('\n')
  if (index < 0 || index >= lines.length) return fileText
  lines[index] = line + (lines[index].endsWith('\r') ? '\r' : '')
  return lines.join('\n')
}

export function removeLine(fileText: string, index: number): string {
  return fileText.split('\n').filter((_, i) => i !== index).join('\n')
}

/** Add a line at the end and return its index too. A trailing empty line stays last. */
export function appendLine(fileText: string, line: string): { text: string; index: number } {
  const lineBreak = fileText.includes('\r\n') ? '\r\n' : '\n'
  const body = fileText.trimEnd()
  if (!body) return { text: `${line}${lineBreak}`, index: 0 }
  return { text: `${body}${lineBreak}${line}${lineBreak}`, index: body.split('\n').length }
}
