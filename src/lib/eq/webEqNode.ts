/**
 * The equalizer in the web audio graph: one convolver that plays the compiled
 * response, or a plain wire when there is nothing to change.
 *
 * A new setting gets its own convolver and is faded in, so a change never
 * clicks. While a fade runs only the latest request waits, which also keeps a
 * slider drag from compiling more than about twenty settings a second.
 */

import type { EqImpulse } from './eqCompile'

const FADE_SECONDS = 0.03
/** What a new response may still miss when its fade starts: about 1 dB for the worst tone. */
const MISSING = 0.1
/** Very narrow bass filters ring for seconds. A change must not take that long to be heard. */
const LONGEST_BUILD_UP_SECONDS = 0.3

/**
 * A convolver starts empty. This is how long it plays unheard until it sounds
 * like its setting. Without the wait, narrow bass filters would sag on every
 * change, also when it is another filter that is dragged.
 */
export function buildUpSeconds({ channels, sampleRate }: EqImpulse): number {
  const samples = channels.map((response) => {
    const total = response.reduce((sum, v) => sum + Math.abs(v), 0)
    const allowed = MISSING * Math.min(1, total)
    // A delay moves the loudest sample, and has to pass before anything is heard.
    const loudest = response.reduce((best, v, i) => (Math.abs(v) > Math.abs(response[best]) ? i : best), 0)
    let end = response.length
    for (let missing = 0; end > loudest; end--) {
      missing += Math.abs(response[end - 1])
      if (missing > allowed) break
    }
    return Math.min(end, loudest + LONGEST_BUILD_UP_SECONDS * sampleRate)
  })
  return Math.max(...samples) / sampleRate
}

/** From the input to the output, with its own fader. */
interface Path {
  convolver: ConvolverNode | null
  fader: GainNode
}

export class WebEqNode {
  readonly input: GainNode
  readonly output: GainNode
  private readonly ctx: AudioContext
  private path: Path
  private playing: EqImpulse | null
  /** Asked for while a fade runs. Only the latest counts. */
  private next: (() => EqImpulse | null) | null = null
  private timer: ReturnType<typeof setTimeout> | null = null

  constructor(ctx: AudioContext, impulse: EqImpulse | null) {
    this.ctx = ctx
    this.input = ctx.createGain()
    this.output = ctx.createGain()
    // A one-sided or mono song still has to reach both sides of the response.
    this.input.channelCount = 2
    this.input.channelCountMode = 'explicit'
    this.playing = impulse
    this.path = this.open(impulse)
    this.path.fader.gain.value = 1
  }

  /** What is played now. Null leaves the sound alone. */
  get impulse(): EqImpulse | null {
    return this.playing
  }

  /** `make` runs when the setting is about to be heard, and not at all if a later one replaces it. */
  set(make: () => EqImpulse | null): void {
    if (this.timer !== null) {
      this.next = make
      return
    }
    const impulse = make()
    if (impulse === this.playing) return
    const from = this.path
    const to = this.open(impulse)
    this.path = to
    this.playing = impulse
    if (this.ctx.state !== 'running') {
      to.fader.gain.value = 1
      this.close(from)
      return
    }
    const start = this.ctx.currentTime + (impulse ? buildUpSeconds(impulse) : 0)
    const end = start + FADE_SECONDS
    // Both carry the same song, so a straight fade keeps the level steady.
    from.fader.gain.setValueAtTime(1, start)
    from.fader.gain.linearRampToValueAtTime(0, end)
    to.fader.gain.setValueAtTime(0, start)
    to.fader.gain.linearRampToValueAtTime(1, end)
    this.finishAt(end, from, to)
  }

  dispose(): void {
    if (this.timer !== null) clearTimeout(this.timer)
    this.timer = null
    this.next = null
    this.close(this.path)
    this.input.disconnect()
    this.output.disconnect()
  }

  private finishAt(end: number, from: Path, to: Path): void {
    this.timer = setTimeout(() => {
      // The audio clock can lag behind the timer, and stands still while suspended.
      if (this.ctx.state === 'running' && this.ctx.currentTime < end) {
        this.finishAt(end, from, to)
        return
      }
      this.timer = null
      to.fader.gain.cancelScheduledValues(0)
      to.fader.gain.value = 1
      this.close(from)
      const next = this.next
      this.next = null
      if (next) this.set(next)
    }, Math.max(5, (end - this.ctx.currentTime) * 1000))
  }

  private open(impulse: EqImpulse | null): Path {
    const fader = this.ctx.createGain()
    fader.gain.value = 0
    fader.connect(this.output)
    if (!impulse) {
      this.input.connect(fader)
      return { convolver: null, fader }
    }
    const convolver = this.ctx.createConvolver()
    // Before the buffer, which is scaled as it is set.
    convolver.normalize = false
    convolver.buffer = this.bufferOf(impulse)
    this.input.connect(convolver)
    convolver.connect(fader)
    return { convolver, fader }
  }

  private bufferOf({ channels, sampleRate }: EqImpulse): AudioBuffer {
    // Two equal channels instead of one: every browser keeps the sides apart then.
    const sides = channels.length === 1 ? [channels[0], channels[0]] : channels
    const buffer = this.ctx.createBuffer(sides.length, sides[0].length, sampleRate)
    sides.forEach((side, i) => buffer.copyToChannel(side, i))
    return buffer
  }

  private close({ convolver, fader }: Path): void {
    this.input.disconnect(convolver ?? fader)
    convolver?.disconnect()
    fader.disconnect()
  }
}
