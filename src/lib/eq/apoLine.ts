/**
 * One line of an Equalizer APO config, read by Equalizer APO's own rules.
 *
 * The rules follow how Equalizer APO behaves (its reference and its source,
 * read for behaviour; no code is copied). Equalizer APO drops a line it cannot
 * read without a word. This module says why, so the screen can put the reason
 * on the row.
 */

import { expressionFault } from './apoExpression'
import type { EqPoint } from './eqTypes'

export type FilterShape =
  | 'peak'
  | 'lowpass'
  | 'highpass'
  | 'bandpass'
  | 'lowshelf'
  | 'highshelf'
  | 'notch'
  | 'allpass'

/** How wide a filter is: Q, bandwidth in octaves, or a shelf's dB per octave. */
export interface FilterWidth {
  by: 'q' | 'octaves' | 'slope'
  value: number
  /** False when the line leaves it out and Equalizer APO's default applies. */
  given: boolean
}

export interface ApoFilter {
  kind: 'filter'
  /** The type as written: PK, PEQ, LSC … */
  type: string
  shape: FilterShape
  fc: number
  gainDb: number
  width: FilterWidth
  /** LS and HS with a Q or a slope name the corner of the shelf, not its centre. */
  corner: boolean
}

export interface CopyTerm {
  /** Null for a plain number, which is an offset and not a channel. */
  channel: string | null
  factor: number
}

export type ApoCommand =
  | { kind: 'preamp'; gainDb: number }
  | ApoFilter
  /** y[n] from b (input) and a (output), a[0] first. Not normalised. */
  | { kind: 'iir'; b: number[]; a: number[] }
  | { kind: 'graphic'; points: EqPoint[] }
  | { kind: 'channel'; names: string[] }
  | { kind: 'copy'; assignments: { to: string; from: CopyTerm[] }[] }
  | { kind: 'delay'; amount: number; unit: 'ms' | 'samples' }
  | { kind: 'include'; path: string }
  | { kind: 'device'; pattern: string }
  | { kind: 'stage'; stages: string[] }
  | { kind: 'convolution'; path: string }
  | { kind: 'if'; test: string }
  | { kind: 'elseif'; test: string }
  | { kind: 'else' }
  | { kind: 'endif' }
  | { kind: 'eval'; expression: string }
  /** A line with `expressions` in it, before they are calculated. */
  | { kind: 'calculated'; name: string; value: string }
  | { kind: 'unsupported'; name: string }

export interface ApoLine {
  /**
   * - `on`: a command Equalizer APO reads. With a `problem` it cannot apply it.
   * - `off`: a command behind `#`, or a filter written `OFF`.
   * - `empty`: a blank line, or a filter slot set to `None`.
   * - `note`: anything else. Equalizer APO passes over it.
   */
  state: 'on' | 'off' | 'empty' | 'note'
  command: ApoCommand | null
  /** Why the command cannot be applied. */
  problem?: string
  /** What part of an applied command is left out. */
  remark?: string
}

const EMPTY: ApoLine = { state: 'empty', command: null }
const NOTE: ApoLine = { state: 'note', command: null }
const on = (command: ApoCommand, remark?: string): ApoLine =>
  remark ? { state: 'on', command, remark } : { state: 'on', command }
const broken = (problem: string): ApoLine => ({ state: 'on', command: null, problem })

/**
 * Where each number sits in the text after `Filter:`, as [before, number].
 * `apoLineEdit` uses the same patterns, so an edit lands on the number that is
 * read here. Equalizer APO reads them case-sensitively, units included.
 */
export const FILTER_NUMBERS = {
  fc: /(\s+Fc\s*)([-+0-9.eE\u00A0]+)\s*H\s*z/,
  gain: /(\s+Gain\s*)([-+0-9.eE]+)\s*dB/,
  q: /(\s+Q\s*)([-+0-9.eE]+)/,
  octaves: /(\s+BW\s+Oct\s*)([-+0-9.eE]+)/,
  slope: /^(\s*(?:ON|OFF)\s+[A-Za-z]+\s*)([-+0-9.eE]+)\s*dB/,
} as const

/** ON or OFF, then the type. */
export const FILTER_TYPE = /^(\s*(?:ON|OFF)\s+)([A-Za-z]+)/

interface FilterType {
  shape: FilterShape
  /** Reads a gain and is not valid without one. */
  gain?: boolean
  /** The width when the line gives none. Without a default the line is not valid. */
  width?: Omit<FilterWidth, 'given'>
  corner?: boolean
}

const PASS_WIDTH = { by: 'q', value: Math.SQRT1_2 } as const
/** Equalizer APO's shelf slope of 0.9, where 1 is 12 dB per octave. */
const SHELF_WIDTH = { by: 'slope', value: 10.8 } as const

const FILTER_TYPES: Record<string, FilterType> = {
  PK: { shape: 'peak', gain: true },
  PEQ: { shape: 'peak', gain: true },
  Modal: { shape: 'peak', gain: true },
  LP: { shape: 'lowpass', width: PASS_WIDTH },
  LPQ: { shape: 'lowpass', width: PASS_WIDTH },
  HP: { shape: 'highpass', width: PASS_WIDTH },
  HPQ: { shape: 'highpass', width: PASS_WIDTH },
  BP: { shape: 'bandpass', width: PASS_WIDTH },
  LS: { shape: 'lowshelf', gain: true, width: SHELF_WIDTH, corner: true },
  LSC: { shape: 'lowshelf', gain: true, width: SHELF_WIDTH },
  HS: { shape: 'highshelf', gain: true, width: SHELF_WIDTH, corner: true },
  HSC: { shape: 'highshelf', gain: true, width: SHELF_WIDTH },
  NO: { shape: 'notch', width: { by: 'q', value: 30 } },
  AP: { shape: 'allpass' },
}

/** True for the filter types that raise or lower the level. */
export function filterHasGain(shape: FilterShape): boolean {
  return shape === 'peak' || shape === 'lowshelf' || shape === 'highshelf'
}

function parseFilter(raw: string): ApoLine {
  // Same length, so positions still match the text as written.
  const text = raw.replaceAll(',', '.')
  const head = FILTER_TYPE.exec(text)
  if (!head) {
    return /^\s*(on|off)\s+[a-z]/i.test(text) ? broken('Write ON in capitals.') : NOTE
  }
  if (head[2] === 'None') return EMPTY
  const parsed = head[2] === 'IIR' ? parseIir(text) : parseBiquad(text, head[2])
  if (!/^\s*OFF\s/.test(text)) return parsed
  return parsed.command ? { state: 'off', command: parsed.command } : NOTE
}

/**
 * Room EQ Wizard writes 8000 as `8.000`: five or more characters with a dot
 * fourth from the end is a thousands separator. `apoLineEdit` never writes a
 * frequency with three decimals for this reason.
 */
function readFrequency(token: string): number {
  const digits = token.replaceAll('\u00A0', '')
  const value = Number.parseFloat(digits)
  const thousands = digits.length >= 5 && !/e/i.test(digits) && digits.at(-4) === '.'
  return thousands ? value * 1000 : value
}

function parseBiquad(text: string, token: string): ApoLine {
  if (!Object.hasOwn(FILTER_TYPES, token)) return broken(`"${token}" is not a filter type.`)
  const type = FILTER_TYPES[token]

  const fcToken = FILTER_NUMBERS.fc.exec(text)?.[2]
  if (fcToken === undefined) return broken('Fc is missing. Write it as "Fc 1000 Hz".')
  const fc = readFrequency(fcToken)
  if (!Number.isFinite(fc) || fc <= 0) return broken('Fc has to be above 0 Hz.')

  let gainDb = 0
  if (type.gain) {
    const gain = FILTER_NUMBERS.gain.exec(text)?.[2]
    if (gain === undefined) return broken('Gain is missing. Write it as "Gain 3 dB".')
    gainDb = Number.parseFloat(gain)
    if (!Number.isFinite(gainDb)) return broken(`"${gain}" is not a gain.`)
  }

  const width = readWidth(text, type)
  if (!width) return broken('Q is missing. Write it as "Q 1.41".')
  if (!Number.isFinite(width.value) || width.value <= 0) {
    return broken(width.by === 'octaves' ? 'The bandwidth has to be above 0.' : 'Q has to be above 0.')
  }
  return on({
    kind: 'filter',
    type: token,
    shape: type.shape,
    fc,
    gainDb,
    width,
    corner: !!type.corner && width.given,
  })
}

/** Equalizer APO takes the last of Q, bandwidth and slope. A 0 counts as left out. */
function readWidth(text: string, type: FilterType): FilterWidth | null {
  const shelf = type.shape === 'lowshelf' || type.shape === 'highshelf'
  const candidates = [
    { by: 'q', token: FILTER_NUMBERS.q.exec(text)?.[2] },
    { by: 'octaves', token: shelf ? undefined : FILTER_NUMBERS.octaves.exec(text)?.[2] },
    { by: 'slope', token: shelf ? FILTER_NUMBERS.slope.exec(text)?.[2] : undefined },
  ] as const
  const last = candidates.findLast((c) => c.token !== undefined)
  const value = last ? Number.parseFloat(last.token!) : 0
  if (last && value !== 0) return { by: last.by, value, given: true }
  return type.width ? { ...type.width, given: false } : null
}

function parseIir(text: string): ApoLine {
  const order = Number(/\s*Order\s+([0-9]+)/.exec(text)?.[1])
  if (!(order >= 1)) return broken('Order is missing. Write it as "Order 2".')
  const list = /\s+Coefficients((?: [-+0-9.eE]+)+)/.exec(text)?.[1] ?? ''
  const values = list.split(' ').filter(Boolean).map(Number.parseFloat)
  const needed = 2 * (order + 1)
  if (values.length !== needed) {
    return broken(`Order ${order} needs ${needed} coefficients. This line has ${values.length}.`)
  }
  const b = values.slice(0, order + 1)
  const a = values.slice(order + 1)
  if (!values.every(Number.isFinite) || a[0] === 0) return broken('A coefficient cannot be used.')
  return on({ kind: 'iir', b, a })
}

function parsePreamp(raw: string): ApoLine {
  const gainDb = Number.parseFloat(raw.replaceAll(',', '.'))
  return Number.isFinite(gainDb)
    ? on({ kind: 'preamp', gainDb })
    : broken('The gain is missing. Write it as "Preamp: -6 dB".')
}

/** The numbers of a GraphicEQ line with their place in the text. */
export function graphicNumbers(raw: string): { start: number; end: number; value: number }[] {
  // A decimal comma counts only when the line has no point at all.
  const text = raw.includes('.') ? raw : raw.replaceAll(',', '.')
  return [...text.matchAll(/[-+0-9.eE]+/g)].map((m) => ({
    start: m.index,
    end: m.index + m[0].length,
    value: Number.parseFloat(m[0]) || 0,
  }))
}

function parseGraphic(raw: string): ApoLine {
  const numbers = graphicNumbers(raw)
  const points: EqPoint[] = []
  for (let i = 0; i + 1 < numbers.length; i += 2) {
    points.push({ frequency: numbers[i].value, gainDb: numbers[i + 1].value })
  }
  if (!points.length) return broken('There are no points. Write them as "25 0; 40 -2".')
  if (points.some((p) => p.frequency <= 0)) return broken('Every frequency has to be above 0 Hz.')
  points.sort((a, b) => a.frequency - b.frequency)
  return on(
    { kind: 'graphic', points },
    numbers.length % 2 ? 'The last frequency has no gain and is left out.' : undefined
  )
}

const words = (text: string) => text.split(' ').filter(Boolean)

const FACTOR = /^[-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?(db)?$/i

/** "0.5", "-6dB", or null when it is not a number. */
function readFactor(text: string): number | null {
  const match = FACTOR.exec(text)
  if (!match) return null
  const value = Number.parseFloat(text)
  return match[1] ? 10 ** (value / 20) : value
}

function readCopyTerm(text: string): CopyTerm | string {
  const parts = text.split('*').filter(Boolean)
  if (parts.length === 1) {
    // "2" is the second channel; "0" and anything with a point are numbers.
    const constant = parts[0] === '0' || parts[0].includes('.')
    if (!constant) return { channel: parts[0], factor: 1 }
    const value = readFactor(parts[0])
    return value === null ? `"${parts[0]}" is not a number.` : { channel: null, factor: value }
  }
  if (parts.length !== 2) return `"${text}" is not a channel or a number times a channel.`
  const factor = readFactor(parts[0])
  if (factor === null) return `"${parts[0]}" is not a number. Copy needs a decimal point.`
  return { channel: parts[1], factor }
}

function parseCopy(raw: string): ApoLine {
  const assignments: { to: string; from: CopyTerm[] }[] = []
  let left: string | undefined
  for (const token of words(raw.trim())) {
    const [to, source, ...rest] = token.split('=')
    const terms = (source ?? '').split('+').filter(Boolean).map(readCopyTerm)
    const wrong = terms.find((t) => typeof t === 'string')
    if (!to || !terms.length || rest.length) {
      left ??= `"${token}" is left out. Write it without spaces, like "L=0.5*L+0.5*R".`
    } else if (typeof wrong === 'string') {
      left ??= wrong
    } else {
      assignments.push({ to, from: terms as CopyTerm[] })
    }
  }
  if (!assignments.length) return broken(left ?? 'Write what to copy, like "L=0.5*L+0.5*R".')
  return on({ kind: 'copy', assignments }, left)
}

function parseDelay(raw: string): ApoLine {
  const match = /^\s*([-+0-9.eE]+)\s*(\S+)/.exec(raw.replaceAll(',', '.'))
  const amount = match ? Number.parseFloat(match[1]) : Number.NaN
  const unit = match?.[2].toLowerCase()
  if (!Number.isFinite(amount) || (unit !== 'ms' && unit !== 'samples')) {
    return broken('Write the delay as "10 ms" or "100 samples".')
  }
  return amount < 0 ? broken('A delay cannot be negative.') : on({ kind: 'delay', amount, unit })
}

const STAGES = ['pre-mix', 'post-mix', 'capture']

function parseStage(raw: string): ApoLine {
  const stages = words(raw.trim().toLowerCase())
  const unknown = stages.find((s) => !STAGES.includes(s))
  if (!stages.some((s) => STAGES.includes(s))) {
    return broken('Write "pre-mix", "post-mix" or "capture".')
  }
  return on({ kind: 'stage', stages }, unknown && `"${unknown}" is not a stage.`)
}

/** An If that is written wrongly still opens its block, so the command stays with the problem. */
function withExpression(command: ApoCommand, expression: string): ApoLine {
  const problem = expressionFault(expression)
  return problem ? { state: 'on', command, problem } : on(command)
}

const parsePath = (kind: 'include' | 'convolution', example: string) => (raw: string): ApoLine =>
  raw.trim() ? on({ kind, path: raw.trim() }) : broken(`Write the file name, like "${example}".`)

const unsupported = (name: string, problem: string) => (): ApoLine => ({
  state: 'on',
  command: { kind: 'unsupported', name },
  problem,
})

const COMMANDS: Record<string, (raw: string) => ApoLine> = {
  Preamp: parsePreamp,
  Filter: parseFilter,
  GraphicEQ: parseGraphic,
  Channel: (raw) => on({ kind: 'channel', names: words(raw.trim().toUpperCase()) }),
  Copy: parseCopy,
  Delay: parseDelay,
  Include: parsePath('include', 'Include: headphones.txt'),
  Convolution: parsePath('convolution', 'Convolution: room.wav'),
  Device: (raw) => on({ kind: 'device', pattern: raw.trim() }),
  Stage: parseStage,
  If: (raw) => withExpression({ kind: 'if', test: raw.trim() }, raw),
  ElseIf: (raw) => withExpression({ kind: 'elseif', test: raw.trim() }, raw),
  Else: () => on({ kind: 'else' }),
  EndIf: () => on({ kind: 'endif' }),
  Eval: (raw) => withExpression({ kind: 'eval', expression: raw.trim() }, raw),
  VSTPlugin: unsupported('VSTPlugin', 'VST plugins only run in Equalizer APO on Windows.'),
  LoudnessCorrection: unsupported('LoudnessCorrection', 'Loudness correction is not supported.'),
}

/** The command a line's key names. Filters may carry a number: `Filter 3`. */
function commandName(key: string): string | null {
  if (key.startsWith('Filter')) return 'Filter'
  return Object.hasOwn(COMMANDS, key) ? key : null
}

export function parseApoCommand(key: string, value: string): ApoLine {
  const name = commandName(key)
  if (name) return COMMANDS[name](value)
  const meant = Object.keys(COMMANDS).find((c) => c.toLowerCase() === key.toLowerCase())
  return meant ? broken(`Write "${meant}". Capitals matter.`) : NOTE
}

/** Equalizer APO reads these as they are written, backticks included. */
const TAKEN_LITERALLY = ['Device', 'If', 'ElseIf', 'Else', 'EndIf']

/** What a line with backticks says is only known when the config runs (apoProgram). */
function parseCalculated(key: string, value: string): ApoLine {
  const name = commandName(key)
  if (!name || TAKEN_LITERALLY.includes(name)) return parseApoCommand(key, value)
  const off = name === 'Filter' && /^\s*OFF\s/.test(value)
  return { state: off ? 'off' : 'on', command: { kind: 'calculated', name, value: value.trim() } }
}

export const isCalculated = (text: string) => readApoLine(text).command?.kind === 'calculated'

export interface ApoLineParts {
  /** The `#` marks in front and the spaces around them, or ''. */
  marks: string
  key: string
  /** Everything after the first colon. Null when the line has no colon. */
  value: string | null
}

export function splitApoLine(text: string): ApoLineParts {
  const marks = /^\s*#[#\s]*/.exec(text)?.[0] ?? ''
  const body = text.slice(marks.length)
  const colon = body.indexOf(':')
  return colon < 0
    ? { marks, key: body.trim(), value: null }
    : { marks, key: body.slice(0, colon).trim(), value: body.slice(colon + 1) }
}

/** Read one line, without its line break. */
export function readApoLine(text: string): ApoLine {
  if (!text.trim()) return EMPTY
  const { marks, key, value } = splitApoLine(text)
  if (value === null) return !marks && /^(Else|EndIf)$/i.test(key) ? broken('A colon is missing at the end.') : NOTE
  const line = value.includes('`') ? parseCalculated(key, value) : parseApoCommand(key, value)
  if (!marks) return line
  // A comment is a switched-off command only if it would do something when on.
  const { command, problem } = line
  return command && (!problem || command.kind === 'unsupported') ? { state: 'off', command } : NOTE
}
