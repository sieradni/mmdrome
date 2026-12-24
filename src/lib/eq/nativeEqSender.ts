/**
 * Brings the equalizer to the iOS engine.
 *
 * A response fits only the sample rate it was made for. Which one the engine
 * runs at is known from its answer, and that can change when the engine is
 * rebuilt, also in the background, where no JavaScript runs. So the engine
 * gets the setting for every usual rate and picks the one that fits.
 *
 * While a knob is dragged only the rate in use is sent. One call is on its way
 * at a time, and of the changes that come meanwhile only the last one is sent.
 */

import type { NativeEqResponse } from '../nativePlugin'
import type { EqImpulse } from './eqCompile'

const USUAL_RATES = [44100, 48000]
/** A change is over when no other one followed for this long. */
const SETTLED_MS = 300

export interface NativeEqBridge {
  setEq(options: { responses: NativeEqResponse[] }): Promise<{ sampleRate: number }>
}

export class NativeEqSender {
  private readonly bridge: NativeEqBridge
  private readonly onRate: (sampleRate: number) => void
  private make: (sampleRate: number) => EqImpulse | null = () => null
  private rate: number | null = null
  private due: 'rate in use' | 'every rate' | null = null
  private sending = false
  private settled: ReturnType<typeof setTimeout> | undefined

  /** `onRate` is told the engine's sample rate whenever it is a new one. */
  constructor(bridge: NativeEqBridge, onRate: (sampleRate: number) => void) {
    this.bridge = bridge
    this.onRate = onRate
  }

  set(make: (sampleRate: number) => EqImpulse | null): void {
    this.make = make
    clearTimeout(this.settled)
    if (this.rate === null) {
      void this.send('every rate')
      return
    }
    void this.send('rate in use')
    this.settled = setTimeout(() => void this.send('every rate'), SETTLED_MS)
  }

  /** The engine tells the rate it runs at, in an answer or after a rebuild. */
  setRate(sampleRate: number): void {
    if (sampleRate === this.rate || !(sampleRate > 0)) return
    const covered = this.rate === null && USUAL_RATES.includes(sampleRate)
    this.rate = sampleRate
    this.onRate(sampleRate)
    if (!covered) void this.send('every rate')
  }

  private async send(what: 'rate in use' | 'every rate'): Promise<void> {
    if (this.due !== 'every rate') this.due = what
    if (this.sending) return
    this.sending = true
    while (this.due) {
      const rates = new Set(this.due === 'every rate' ? USUAL_RATES : [])
      if (this.rate !== null) rates.add(this.rate)
      this.due = null
      const responses = [...rates].map((rate) => this.make(rate)).filter((impulse) => impulse !== null)
      try {
        this.setRate((await this.bridge.setEq({ responses: responses.map(encode) })).sampleRate)
      } catch {
        // The engine keeps what it plays. The next change is sent as usual.
      }
    }
    this.sending = false
  }
}

function encode({ sampleRate, channels }: EqImpulse): NativeEqResponse {
  const samples = new Float32Array(channels.length * channels[0].length)
  channels.forEach((channel, i) => samples.set(channel, i * channel.length))
  const bytes = new Uint8Array(samples.buffer)
  let text = ''
  for (let i = 0; i < bytes.length; i += 8192) text += String.fromCharCode(...bytes.subarray(i, i + 8192))
  return { sampleRate, paths: channels.length, data: btoa(text) }
}
