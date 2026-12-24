/** What a config line says, in words for the screen. */

import { writeFrequency, writeWidth } from './apoLineEdit'
import { filterHasGain, type ApoCommand, type CopyTerm, type FilterShape, type FilterWidth } from './apoLine'
import type { ApoProgram, ApoRow } from './apoProgram'
import type { CurveDot } from './eqGraph'

export const SHAPE_NAMES: Record<FilterShape, string> = {
  peak: 'Peak',
  lowshelf: 'Low shelf',
  highshelf: 'High shelf',
  lowpass: 'Low-pass',
  highpass: 'High-pass',
  bandpass: 'Band-pass',
  notch: 'Notch',
  allpass: 'All-pass',
}

/** +6.0 dB, −7.3 dB, 0.0 dB */
export function formatDb(db: number, decimals = 1): string {
  const text = Math.abs(db).toFixed(decimals)
  const sign = Number(text) === 0 ? '' : db < 0 ? '−' : '+'
  return `${sign}${text} dB`
}

export const formatHz = (hz: number) => `${writeFrequency(hz)} Hz`

/** 31, 500, 1k, 16k */
export const shortHz = (hz: number) => (hz >= 1000 ? `${Number((hz / 1000).toFixed(1))}k` : `${Math.round(hz)}`)

function formatWidth({ by, value, given }: FilterWidth): string {
  if (!given) return ''
  const number = writeWidth(value)
  return by === 'q' ? `Q ${number}` : by === 'octaves' ? `${number} oct` : `${number} dB/oct`
}

/** The left and the right half of a row. */
export function describeCommand(command: ApoCommand): { name: string; value: string } {
  switch (command.kind) {
    case 'preamp':
      return { name: 'Preamp', value: formatDb(command.gainDb) }
    case 'filter': {
      const gain = filterHasGain(command.shape) ? formatDb(command.gainDb) : ''
      const value = [gain, formatWidth(command.width)].filter(Boolean).join('  ')
      return { name: `${SHAPE_NAMES[command.shape]} ${formatHz(command.fc)}`, value }
    }
    case 'iir':
      return { name: 'IIR filter', value: `order ${command.a.length - 1}` }
    case 'graphic':
      return { name: 'GraphicEQ', value: `${command.points.length} ${command.points.length === 1 ? 'point' : 'points'}` }
    case 'channel':
      return { name: 'Channel', value: command.names.join(' ').replace(/^ALL$/, 'all') }
    case 'copy':
      return {
        name: 'Copy',
        value: command.assignments.map(({ to, from }) => `${to}=${from.map(termText).join('+')}`).join(' '),
      }
    case 'delay':
      return { name: 'Delay', value: `${command.amount} ${command.unit}` }
    case 'include':
      return { name: 'Include', value: command.path }
    case 'device':
      return { name: 'Device', value: deviceLabel(command.pattern) }
    case 'stage':
      return { name: 'Stage', value: command.stages.join(' ') }
    case 'convolution':
      return { name: 'Convolution', value: command.path }
    case 'if':
      return { name: `If ${command.test}`, value: '' }
    case 'elseif':
      return { name: `ElseIf ${command.test}`, value: '' }
    case 'else':
      return { name: 'Else', value: '' }
    case 'endif':
      return { name: 'EndIf', value: '' }
    case 'eval':
      return { name: `Eval ${command.expression}`, value: '' }
    case 'calculated':
      return { name: command.name, value: command.value }
    case 'unsupported':
      return { name: command.name, value: '' }
  }
}

function termText({ channel, factor }: CopyTerm): string {
  const number = Number(factor.toFixed(3))
  if (channel === null) return `${number}`
  return number === 1 ? channel : `${number}*${channel}`
}

const sideOf = ({ channels }: ApoRow) => (channels[0] === 1 ? 1 : 0)

/** The point of a filter on the curve. Only a filter that is heard and can be moved has one. */
export function filterDot(row: ApoRow): CurveDot | null {
  const { command, state, channels, calculated } = row
  if (state !== 'applied' || calculated || command?.kind !== 'filter' || !channels.length) return null
  const { name, value } = describeCommand(command)
  const db = filterHasGain(command.shape) ? command.gainDb : null
  return { key: row.key, hz: command.fc, db, side: sideOf(row), label: `${name}  ${value}`.trim() }
}

/** The points of a `GraphicEQ` line. Their frequencies are fixed. */
export function pointDots(row: ApoRow): CurveDot[] {
  if (row.calculated || row.command?.kind !== 'graphic') return []
  return row.command.points.map(({ frequency, gainDb }, i) => ({
    key: `${i}`,
    hz: frequency,
    db: gainDb,
    side: sideOf(row),
    fixed: true,
    label: `${formatHz(frequency)}  ${formatDb(gainDb)}`,
  }))
}

const lines = (count: number) => `${count} ${count === 1 ? 'line' : 'lines'}`

/** Whether all of a config is heard, in one sentence. */
export function describeProgram({ rows, devices, device }: ApoProgram): { complete: boolean; text: string } {
  const count = (state: ApoRow['state']) => rows.filter((row) => row.state === state).length
  const [applied, off, idle, problems] = [count('applied'), count('off'), count('idle'), count('problem')]
  if (problems) {
    return { complete: false, text: `${lines(problems)} cannot be applied.` }
  }
  if (devices.length > 1 && !device) {
    return { complete: false, text: `This config has settings for ${devices.length} devices. Choose yours.` }
  }
  if (!applied && !off && !idle) return { complete: false, text: 'There is no equalizer setting in this text.' }
  if (!off && !idle) return { complete: true, text: 'Every line is applied.' }
  const rest = [off && `${off} off`, idle && `${idle} not used here`].filter(Boolean).join(', ')
  return { complete: true, text: `${lines(applied)} applied, ${rest}.` }
}

/** Without the long id Windows gives a device. */
export function deviceLabel(pattern: string): string {
  return pattern.replace(/\s*\{[0-9a-f-]+\}/gi, '').trim() || pattern
}
