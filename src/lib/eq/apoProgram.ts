/**
 * A whole Equalizer APO config: its files, in the order Equalizer APO runs
 * them, turned into steps for the engine, and one row per line that says what
 * became of it. A line is never dropped without a reason on its row.
 */

import { filterCoefficients, iirCoefficients } from './eqBiquad'
import { readApoLine, type ApoCommand, type ApoLine, type CopyTerm } from './apoLine'
import { STEREO, type EqOp } from './eqOps'
import type { EqFile } from './eqTypes'

export interface ApoRow {
  /** Where the line was reached: "4", or "4/2" for line 2 of the file line 4 includes. */
  key: string
  /** Index of the file, and of the line in it. */
  file: number
  line: number
  /** How many files deep. */
  depth: number
  /**
   * - `applied`: heard.
   * - `off`: switched off in the text.
   * - `idle`: nothing wrong with it, but it is not for this song or device.
   * - `problem`: it cannot be applied. `message` says why.
   * - `note`: not a command.
   */
  state: 'applied' | 'off' | 'idle' | 'problem' | 'note'
  command: ApoCommand | null
  message?: string
  /** The included file that has to be added. */
  missingFile?: string
  /** What the line acts on, as output channels. */
  channels: number[]
}

export interface ApoProgram {
  sampleRate: number
  ops: EqOp[]
  rows: ApoRow[]
  /** The devices the config tells apart. */
  devices: string[]
  /** The device it is run for. Null while the user still has to choose. */
  device: string | null
}

export interface ApoOptions {
  sampleRate: number
  /** One of `devices`. Only needed when there are several. */
  device?: string
}

const ONE_DEVICE = 'This config names one device, so its lines apply everywhere here.'
const MAX_DELAY_SECONDS = 1
/** Far beyond any real config. Stops files that include each other over and over. */
const MAX_STEPS = 2000

export function splitLines(text: string): string[] {
  return text.split('\n').map((line) => (line.endsWith('\r') ? line.slice(0, -1) : line))
}

const fileName = (path: string) => path.split(/[\\/]/).at(-1)!.trim().toLowerCase()

/** An included file is found by its name: a picked file does not tell its folder. */
export function findIncluded(files: EqFile[], path: string): number {
  return files.findIndex((f) => fileName(f.name) === fileName(path))
}

/** `Device: Speakers; Headphones Realtek` names two devices. */
function deviceNames(pattern: string): string[] {
  return pattern.split(';').map((d) => d.trim().replace(/\s+/g, ' ')).filter(Boolean)
}

const isAll = (name: string) => name.toLowerCase() === 'all'

/** Every device named in the config and in the files it reaches. */
function listDevices(files: EqFile[]): string[] {
  const devices = new Map<string, string>()
  const seen = new Set<number>()
  const visit = (index: number) => {
    if (index < 0 || index >= files.length || seen.has(index)) return
    seen.add(index)
    for (const text of splitLines(files[index].text)) {
      const { state, command } = readApoLine(text)
      if (state !== 'on') continue
      if (command?.kind === 'include') visit(findIncluded(files, command.path))
      if (command?.kind !== 'device') continue
      for (const name of deviceNames(command.pattern)) {
        if (!isAll(name)) devices.set(name.toLowerCase(), devices.get(name.toLowerCase()) ?? name)
      }
    }
  }
  visit(0)
  return [...devices.values()]
}

/** All words of one of the names have to appear in the device. */
function matchesDevice(pattern: string, device: string | null): boolean {
  const target = device?.toLowerCase()
  return deviceNames(pattern).some(
    (name) => isAll(name) || (!!target && name.toLowerCase().split(' ').every((w) => target.includes(w)))
  )
}

/** Equalizer APO takes the back for the side and the other way round. */
const STAND_INS: Record<string, string> = { SL: 'RL', SR: 'RR', RL: 'SL', RR: 'SR', SUB: 'LFE' }

/** The channels of one stage: left, right, and what `Copy` adds. */
class ChannelList {
  readonly names = ['L', 'R']

  find(name: string): number {
    if (/^\d/.test(name)) {
      const index = Number.parseInt(name, 10) - 1
      return index >= 0 && index < this.names.length ? index : -1
    }
    const index = this.names.indexOf(name)
    return index >= 0 ? index : this.names.indexOf(STAND_INS[name] ?? name)
  }

  findOrAdd(name: string): number {
    const index = this.find(name)
    return index >= 0 ? index : this.names.push(name) - 1
  }
}

type Outcome = Pick<ApoRow, 'state' | 'message' | 'missingFile'> & { channels?: number[] }

const applied = (message?: string): Outcome => ({ state: 'applied', message })
const problem = (message: string): Outcome => ({ state: 'problem', message })
const idle = (message: string): Outcome => ({ state: 'idle', message })

/** Runs the config once, for one of Equalizer APO's stages. */
class StageRun {
  readonly ops: EqOp[] = []
  readonly rows: ApoRow[] = []
  private readonly channels = new ChannelList()
  private selected = STEREO
  /** Why the selected channels are none, for the rows that follow. */
  private noChannel = ''
  private readonly open: number[] = []
  private readonly files: EqFile[]
  private readonly stage: string
  private readonly device: string | null
  private readonly sampleRate: number
  /** The config names no other device. */
  private readonly oneDevice: boolean

  constructor(files: EqFile[], stage: string, device: string | null, sampleRate: number, oneDevice: boolean) {
    this.files = files
    this.stage = stage
    this.device = device
    this.sampleRate = sampleRate
    this.oneDevice = oneDevice
  }

  /** `stageOn` carries into an included file, and what it does there stays there. */
  runFile(index: number, keyPrefix: string, stageOn: boolean): void {
    this.open.push(index)
    let deviceOn = true
    let stageNote = 'For another stage.'
    /** Inside an If block, which cannot be decided here. */
    let blocks = 0
    splitLines(this.files[index].text).forEach((text, line) => {
      const read = readApoLine(text)
      if (read.state === 'empty') return
      const row: ApoRow = {
        key: `${keyPrefix}${line}`,
        file: index,
        line,
        depth: this.open.length - 1,
        state: read.state === 'off' ? 'off' : 'note',
        command: read.command,
        channels: [],
      }
      this.rows.push(row)
      if (read.state !== 'on') return
      const { command } = read

      const settle = (outcome: Outcome) => {
        row.state = outcome.state
        row.message = outcome.message
        row.missingFile = outcome.missingFile
        row.channels = outcome.channels ?? []
      }

      if (command?.kind === 'device') {
        deviceOn = matchesDevice(command.pattern, this.device)
        if (!deviceOn) return settle(idle('For another device.'))
        const named = !deviceNames(command.pattern).some(isAll)
        return settle(applied(this.oneDevice && named ? ONE_DEVICE : undefined))
      }
      if (!deviceOn) return settle(idle('For another device.'))
      if (command?.kind === 'unsupported') {
        if (command.name === 'If') blocks++
        if (command.name === 'EndIf') blocks = Math.max(0, blocks - 1)
        return settle(problem(read.problem!))
      }
      if (blocks) return settle(problem('Inside an If block, which is not supported.'))
      // Equalizer APO opens an included file even in a stage that does not match.
      if (command?.kind === 'include') return settle(this.include(command.path, row.key, stageOn))
      if (command?.kind === 'stage') {
        stageOn = command.stages.includes(this.stage)
        stageNote = command.stages.every((s) => s === 'capture') ? 'For recording only.' : 'For another stage.'
        return settle(applied(read.remark))
      }
      if (!stageOn) return settle(idle(stageNote))
      settle(command ? this.apply(command, read) : problem(read.problem!))
    })
    this.open.pop()
  }

  private include(path: string, key: string, stageOn: boolean): Outcome {
    const index = findIncluded(this.files, path)
    if (index < 0) {
      return { ...problem('This file has not been added.'), missingFile: path.split(/[\\/]/).at(-1)! }
    }
    if (this.open.includes(index)) return problem('A file cannot include itself.')
    if (this.ops.length > MAX_STEPS) return problem('This config is too large.')
    const { selected, noChannel } = this
    this.runFile(index, `${key}/`, stageOn)
    this.selected = selected
    this.noChannel = noChannel
    return applied()
  }

  private apply(command: ApoCommand, { remark }: ApoLine): Outcome {
    switch (command.kind) {
      case 'channel':
        return this.select(command.names)
      case 'copy':
        return this.copy(command.assignments, remark)
      default: {
        const step = this.step(command)
        if (typeof step === 'string') return problem(step)
        if (!this.selected.length) return idle(this.noChannel)
        if (this.ops.length > MAX_STEPS) return problem('This config is too large.')
        this.ops.push(step)
        return { ...applied(remark), channels: this.selected }
      }
    }
  }

  /** The step for a command that acts on the selected channels, or why there is none. */
  private step(command: ApoCommand): EqOp | string {
    const channels = this.selected
    switch (command.kind) {
      case 'preamp':
        return { kind: 'gain', channels, db: command.gainDb }
      case 'graphic':
        return { kind: 'graphic', channels, points: command.points }
      case 'filter': {
        const coefficients = filterCoefficients(command, this.sampleRate)
        if (coefficients === 'too steep') return 'This slope is too steep for this gain.'
        if (coefficients === 'too high') return `This is too high. The audio ends at ${this.sampleRate / 2} Hz.`
        return { kind: 'iir', channels, ...coefficients }
      }
      case 'iir': {
        const coefficients = iirCoefficients(command.b, command.a)
        return coefficients
          ? { kind: 'iir', channels, ...coefficients }
          : 'This filter never settles, so it cannot be used.'
      }
      case 'delay': {
        const samples = Math.floor(
          command.unit === 'ms' ? (this.sampleRate * command.amount) / 1000 + 0.5 : command.amount + 0.5
        )
        return samples > MAX_DELAY_SECONDS * this.sampleRate
          ? 'A delay can be 1 second at most.'
          : { kind: 'delay', channels, samples }
      }
      default:
        return 'This command is not supported.'
    }
  }

  private select(names: string[]): Outcome {
    if (names.includes('ALL')) {
      this.selected = this.channels.names.map((_, i) => i)
      return applied()
    }
    const unknown = names.filter((n) => this.channels.find(n) < 0)
    const found = names.map((n) => this.channels.find(n)).filter((i) => i >= 0)
    this.selected = [...new Set(found)].sort((a, b) => a - b)
    if (!names.length) {
      this.noChannel = 'No channel is selected.'
      return problem('Write which channels, like "Channel: L" or "Channel: all".')
    }
    const missing = unknown.length && `A stereo song has no channel ${unknown.join(' or ')}.`
    this.noChannel = missing || ''
    return this.selected.length ? { ...applied(missing || undefined), channels: this.selected } : idle(missing as string)
  }

  private copy(assignments: { to: string; from: CopyTerm[] }[], remark?: string): Outcome {
    let left = remark
    const outputs = new Map<number, { channel: number; gain: number }[]>()
    // Sources first: a channel this line creates cannot be one of its sources.
    const sources = assignments.map(({ from }) =>
      from.flatMap(({ channel, factor }) => {
        if (channel === null) {
          if (factor !== 0) left ??= 'A plain number would only shift the signal and is left out.'
          return []
        }
        const index = this.channels.find(channel)
        if (index >= 0) return [{ channel: index, gain: factor }]
        left ??= `There is no channel ${channel}.`
        return []
      })
    )
    assignments.forEach(({ to }, i) => outputs.set(this.channels.findOrAdd(to), sources[i]))
    this.ops.push({ kind: 'copy', outputs: [...outputs].map(([to, from]) => ({ to, from })) })
    return applied(left)
  }
}

const hasStages = (files: EqFile[]) =>
  files.some((f) => splitLines(f.text).some((text) => readApoLine(text).command?.kind === 'stage'))

/**
 * Run a config. The first file is the config, the others are what it may
 * include. Music passes Equalizer APO's pre-mix stage and then its post-mix
 * stage, and lines outside any `Stage` belong to the second.
 */
export function runApoConfig(files: EqFile[], { sampleRate, device }: ApoOptions): ApoProgram {
  const devices = listDevices(files)
  const chosen = devices.length === 1 ? devices[0] : (devices.find((d) => d === device) ?? null)
  const runs = (hasStages(files) ? ['pre-mix', 'post-mix'] : ['post-mix']).map((stage) => {
    const run = new StageRun(files, stage, chosen, sampleRate, devices.length === 1)
    if (files.length) run.runFile(0, '', stage === 'post-mix')
    return run
  })
  const rows = runs.at(-1)!.rows
  if (runs.length > 1) {
    const before = new Map(runs[0].rows.map((r) => [r.key, r]))
    rows.forEach((row, i) => {
      const other = before.get(row.key)
      if (row.state === 'idle' && other && other.state !== 'idle') rows[i] = other
    })
  }
  return { sampleRate, ops: runs.flatMap((r) => r.ops), rows, devices, device: chosen }
}
