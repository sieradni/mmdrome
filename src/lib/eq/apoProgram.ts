/**
 * A whole Equalizer APO config: its files, in the order Equalizer APO runs
 * them, turned into steps for the engine, and one row per line that says what
 * became of it. A line is never dropped without a reason on its row.
 */

import { evaluate, fillIn, isMet, type ApoResult, type ApoScope } from './apoExpression'
import { parseApoCommand, readApoLine, splitApoLine, type ApoCommand, type ApoLine, type CopyTerm } from './apoLine'
import { filterCoefficients, iirCoefficients } from './eqBiquad'
import { LONGEST_WAIT_SECONDS } from './eqCompile'
import { STEREO, waitsOf, type EqOp } from './eqOps'
import type { EqFile } from './eqTypes'
import { LONGEST_FILE_SECONDS, readImpulseFile, responseAt } from './eqWav'

export interface ApoRow {
  /** Where the line was reached: "4", or "4/2" for line 2 of the file line 4 includes. */
  key: string
  /** Index of the file, and of the line in it. */
  file: number
  line: number
  /** How many files and If blocks deep. */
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
  /** `expressions` made its values, so only its text can be edited. */
  calculated?: boolean
  message?: string
  /** The file this line needs: it was not added, or it cannot be read. */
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
const OTHER_DEVICE = 'For another device.'
const NOT_ADDED = 'This file has not been added.'
const MAX_DELAY_SECONDS = 1
/** Far beyond any real config. They stop files that include each other over and over. */
const MAX_STEPS = 2000
const MAX_ROWS = 20_000

export function splitLines(text: string): string[] {
  return text.split('\n').map((line) => (line.endsWith('\r') ? line.slice(0, -1) : line))
}

const fileName = (path: string) => path.split(/[\\/]/).at(-1)!.trim()

/** A file is found by its name: a picked file does not tell its folder. */
export function findFile(files: EqFile[], path: string): number {
  const wanted = fileName(path).toLowerCase()
  return files.findIndex((f) => fileName(f.name).toLowerCase() === wanted)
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
      if (command?.kind === 'include') visit(findFile(files, command.path))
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
const needsFile = (path: string, message: string): Outcome => ({ ...problem(message), missingFile: fileName(path) })

const NOT_MET = 'Its condition is not met.'

interface IfBlock {
  /** The row of its If. */
  row: ApoRow
  /** Why its lines are not used now. Null when they are. */
  note: string | null
  /** No later ElseIf or Else can be used. */
  decided: boolean
}

/** The If blocks that are open in one file. They end with the file. */
class IfBlocks {
  private readonly open: IfBlock[] = []

  /** How far a line is inside. The lines that divide a block stand where its If does. */
  depthOf(command: ApoCommand | null): number {
    const divides = command?.kind === 'elseif' || command?.kind === 'else' || command?.kind === 'endif'
    return divides ? Math.max(0, this.open.length - 1) : this.open.length
  }

  /** What becomes of a line because of the blocks. Null when it is used. */
  run(command: ApoCommand | null, row: ApoRow, scope: ApoScope): Outcome | null {
    switch (command?.kind) {
      case 'if':
        return this.begin(row, () => evaluate(command.test, scope))
      case 'elseif':
        return this.next(() => evaluate(command.test, scope))
      case 'else':
        return this.next()
      case 'endif':
        return this.open.pop() ? (this.unused() ?? applied()) : this.noIf()
      default:
        return this.unused()
    }
  }

  finish(): void {
    for (const { row } of this.open) row.message ??= 'The "EndIf:" for this is missing.'
  }

  private unused(): Outcome | null {
    const note = this.open.at(-1)?.note
    return note ? idle(note) : null
  }

  private noIf(): Outcome {
    return problem('There is no "If:" before this line.')
  }

  private begin(row: ApoRow, test: () => ApoResult): Outcome {
    const outer = this.unused()
    const block: IfBlock = { row, note: outer?.message ?? NOT_MET, decided: outer !== null }
    this.open.push(block)
    if (outer) return outer
    const outcome = this.decide(block, test())
    if (outcome.state === 'problem') {
      // As in Equalizer APO, its Else is not used either.
      block.note = 'Its condition cannot be read.'
      block.decided = true
    }
    return outcome
  }

  /** ElseIf, or Else when there is no `test`. */
  private next(test?: () => ApoResult): Outcome {
    const block = this.open.at(-1)
    if (!block) return this.noIf()
    if (block.decided) {
      block.note ??= 'An earlier condition is met.'
      return idle(block.note)
    }
    return this.decide(block, test ? test() : { value: true })
  }

  private decide(block: IfBlock, result: ApoResult): Outcome {
    if ('problem' in result) return problem(result.problem)
    if (!isMet(result.value)) return idle('This condition is not met.')
    block.note = null
    block.decided = true
    return applied()
  }
}

/** What the lines before have switched, for the rest of their file. */
interface FileState {
  deviceOn: boolean
  stageOn: boolean
  stageNote: string
  blocks: IfBlocks
}

const BLOCK_WORD = /^(if|elseif|else|endif)$/i

interface RunOptions {
  files: EqFile[]
  /** One of Equalizer APO's stages. */
  stage: string
  device: string | null
  /** The config names no other device. */
  oneDevice: boolean
  sampleRate: number
  /** Only files of this rate are used. Null for all. */
  fileRate: number | null
  /** The steps of all stages. */
  ops: EqOp[]
}

/** Runs the config once, for one stage. */
class StageRun {
  readonly rows: ApoRow[] = []
  /** The sample rates of the files that `Convolution` lines name. */
  readonly fileRates = new Set<number>()
  private readonly channels = new ChannelList()
  private selected = STEREO
  /** Why the selected channels are none, for the rows that follow. */
  private noChannel = ''
  private readonly open: number[] = []
  private readonly options: RunOptions
  /** Names keep their value from one file to the next. */
  private readonly scope: ApoScope

  constructor(options: RunOptions) {
    this.options = options
    const { sampleRate, stage } = options
    this.scope = {
      constants: { sampleRate, stage, inputChannelCount: 2, outputChannelCount: 2 },
      variables: new Map(),
    }
  }

  /** `stageOn` carries into an included file, and what it does there stays there. */
  runFile(index: number, keyPrefix: string, stageOn: boolean, depth: number): void {
    this.open.push(index)
    const state: FileState = { deviceOn: true, stageOn, stageNote: 'For another stage.', blocks: new IfBlocks() }
    splitLines(this.options.files[index].text).forEach((text, line) => {
      const read = readApoLine(text)
      if (read.state === 'empty') return
      const row: ApoRow = {
        key: `${keyPrefix}${line}`,
        file: index,
        line,
        depth: depth + state.blocks.depthOf(read.command),
        state: read.state === 'off' ? 'off' : 'note',
        command: read.command,
        channels: [],
      }
      this.rows.push(row)
      if (read.state !== 'on') return
      // An EndIf with a typing error matters also where lines are not used.
      const lostBlock = !read.command && state.deviceOn && BLOCK_WORD.test(splitApoLine(text).key)
      Object.assign(row, lostBlock ? problem(read.problem!) : this.runLine(read, row, state))
    })
    state.blocks.finish()
    this.open.pop()
  }

  /** In the order Equalizer APO asks: the device, the blocks, expressions, files, the stage, and then the command. */
  private runLine(read: ApoLine, row: ApoRow, state: FileState): Outcome {
    if (read.command?.kind === 'device') {
      const { pattern } = read.command
      state.deviceOn = matchesDevice(pattern, this.options.device)
      if (!state.deviceOn) return idle(OTHER_DEVICE)
      return applied(this.options.oneDevice && !deviceNames(pattern).some(isAll) ? ONE_DEVICE : undefined)
    }
    if (!state.deviceOn) return idle(OTHER_DEVICE)
    const unused = state.blocks.run(read.command, row, this.scope)
    if (unused) return unused

    const line = read.command?.kind === 'calculated' ? this.calculate(read.command, row) : read
    if (line.state !== 'on') return { state: line.state === 'off' ? 'off' : 'note' }
    const { command, remark } = line
    if (command?.kind === 'eval') {
      const result = evaluate(command.expression, this.scope)
      return 'problem' in result ? problem(result.problem) : applied(remark)
    }
    // Equalizer APO opens an included file even in a stage that does not match.
    if (command?.kind === 'include') return this.include(command.path, row, state.stageOn, remark)
    if (command?.kind === 'stage') {
      state.stageOn = command.stages.includes(this.options.stage)
      state.stageNote = command.stages.every((s) => s === 'capture') ? 'For recording only.' : 'For another stage.'
      return applied(remark)
    }
    if (!state.stageOn) return idle(state.stageNote)
    return command && !line.problem ? this.apply(command, line) : problem(line.problem!)
  }

  /** The line with the results of its `expressions` in it. */
  private calculate({ name, value }: { name: string; value: string }, row: ApoRow): ApoLine {
    const { text, problem: fault } = fillIn(value, this.scope)
    const line = parseApoCommand(name, text)
    row.calculated = true
    row.command = line.command ?? row.command
    if (!fault) return line
    return line.command && !line.problem ? { ...line, remark: fault } : { state: 'on', command: null, problem: fault }
  }

  private get tooLarge(): boolean {
    return this.options.ops.length > MAX_STEPS || this.rows.length > MAX_ROWS
  }

  private include(path: string, { key, depth }: ApoRow, stageOn: boolean, remark?: string): Outcome {
    const { files } = this.options
    const index = findFile(files, path)
    if (index < 0) return needsFile(path, NOT_ADDED)
    if (files[index].audio) return problem('This is a sound file. Write "Convolution" in place of "Include".')
    if (this.open.includes(index)) return problem('A file cannot include itself.')
    if (this.tooLarge) return problem('This config is too large.')
    const { selected, noChannel } = this
    this.runFile(index, `${key}/`, stageOn, depth + 1)
    this.selected = selected
    this.noChannel = noChannel
    return applied(remark)
  }

  private apply(command: ApoCommand, { remark }: ApoLine): Outcome {
    switch (command.kind) {
      case 'channel':
        return this.select(command.names)
      case 'copy':
        return this.copy(command.assignments, remark)
      case 'convolution':
        return this.convolve(command.path, remark)
      default: {
        const step = this.step(command)
        return typeof step === 'string' ? problem(step) : this.push(step, remark)
      }
    }
  }

  /** Add a step for the selected channels. */
  private push(step: EqOp, remark?: string): Outcome {
    const { ops, sampleRate } = this.options
    if (!this.selected.length) return idle(this.noChannel)
    if (this.tooLarge) return problem('This config is too large.')
    if (step.kind === 'delay' || step.kind === 'impulse') {
      const wait = Math.max(...waitsOf([...ops, step]))
      if (wait > LONGEST_WAIT_SECONDS * sampleRate) {
        return problem('All delays and files together can last 2 seconds. This one is too much.')
      }
    }
    ops.push(step)
    return { ...applied(remark), channels: this.selected }
  }

  /** The first selected channel gets the first channel of the file, and so on, from the start again after the last. */
  private convolve(path: string, remark?: string): Outcome {
    const { files, sampleRate, fileRate } = this.options
    if (!this.selected.length) return idle(this.noChannel)
    const index = findFile(files, path)
    if (index < 0) return needsFile(path, NOT_ADDED)
    const file = readImpulseFile(files[index].audio)
    if (typeof file === 'string') return needsFile(path, file)
    this.fileRates.add(file.sampleRate)
    if (fileRate !== null && file.sampleRate !== fileRate) return idle('For another sample rate.')
    const responses = this.selected.map((_, i) =>
      responseAt(file.channels[i % file.channels.length], file.sampleRate, sampleRate)
    )
    return this.push(
      { kind: 'impulse', channels: this.selected, responses: responses.map((r) => r.sound), lead: responses[0].lead },
      file.cut ? `Only its first ${LONGEST_FILE_SECONDS} seconds are used.` : remark
    )
  }

  /** The step for a command that acts on the selected channels, or why there is none. */
  private step(command: ApoCommand): EqOp | string {
    const channels = this.selected
    const { sampleRate } = this.options
    switch (command.kind) {
      case 'preamp':
        return { kind: 'gain', channels, db: command.gainDb }
      case 'graphic':
        return { kind: 'graphic', channels, points: command.points }
      case 'filter': {
        const coefficients = filterCoefficients(command, sampleRate)
        if (coefficients === 'too steep') return 'This slope is too steep for this gain.'
        if (coefficients === 'too high') return `This is too high. The audio ends at ${sampleRate / 2} Hz.`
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
          command.unit === 'ms' ? (sampleRate * command.amount) / 1000 + 0.5 : command.amount + 0.5
        )
        return samples > MAX_DELAY_SECONDS * sampleRate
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
    this.options.ops.push({ kind: 'copy', outputs: [...outputs].map(([to, from]) => ({ to, from })) })
    return applied(left)
  }
}

const hasStages = (files: EqFile[]) =>
  files.some((f) =>
    splitLines(f.text).some((text) => {
      const { marks, key, value } = splitApoLine(text)
      return !marks && key === 'Stage' && value !== null
    })
  )

/** One list of rows for both stages. Each line shows what it did in the one that used it. */
function mergeRows(first: ApoRow[], second: ApoRow[]): ApoRow[] {
  const before = new Map(first.map((row) => [row.key, row]))
  const known = new Set(second.map((row) => row.key))
  return second.flatMap((row) => {
    const other = before.get(row.key)
    if (row.state !== 'idle' || !other || other.state === 'idle') return [row]
    // A condition can open a file in the first stage only.
    return [other, ...first.filter(({ key }) => key.startsWith(`${row.key}/`) && !known.has(key))]
  })
}

/** The rate that is played at, or the next higher one, or the highest there is. */
function bestRate(rates: number[], sampleRate: number): number {
  const enough = rates.filter((rate) => rate >= sampleRate)
  return enough.length ? Math.min(...enough) : Math.max(...rates)
}

/**
 * Run a config. The first file is the config, the others are what it may
 * open. Music passes Equalizer APO's pre-mix stage and then its post-mix
 * stage, and lines outside any `Stage` belong to the second.
 */
export function runApoConfig(files: EqFile[], { sampleRate, device }: ApoOptions): ApoProgram {
  const devices = listDevices(files)
  const chosen = devices.length === 1 ? devices[0] : (devices.find((d) => d === device) ?? null)
  const stages = hasStages(files) ? ['pre-mix', 'post-mix'] : ['post-mix']
  const runAll = (fileRate: number | null) => {
    const ops: EqOp[] = []
    const runs = stages.map((stage) => {
      const run = new StageRun({ files, stage, device: chosen, oneDevice: devices.length === 1, sampleRate, fileRate, ops })
      if (files.length) run.runFile(0, '', stage === 'post-mix', 0)
      return run
    })
    return { ops, rows: runs.map((run) => run.rows).reduce(mergeRows), rates: runs.flatMap((run) => [...run.fileRates]) }
  }
  const all = runAll(null)
  // Equalizer APO passes over a file of another rate, so configs list the same
  // correction once for each rate. All of them together would be too much.
  const { ops, rows } = new Set(all.rates).size > 1 ? runAll(bestRate(all.rates, sampleRate)) : all
  return { sampleRate, ops, rows, devices, device: chosen }
}
