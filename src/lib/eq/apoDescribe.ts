/** What a config line says, in words for the screen. */

import { writeFrequency, writeWidth } from './apoLineEdit'
import { filterHasGain, type ApoCommand, type CopyTerm, type FilterShape, type FilterWidth } from './apoLine'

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
    case 'unsupported':
      return { name: command.name, value: '' }
  }
}

function termText({ channel, factor }: CopyTerm): string {
  const number = Number(factor.toFixed(3))
  if (channel === null) return `${number}`
  return number === 1 ? channel : `${number}*${channel}`
}

/** Without the long id Windows gives a device. */
export function deviceLabel(pattern: string): string {
  return pattern.replace(/\s*\{[0-9a-f-]+\}/gi, '').trim() || pattern
}
