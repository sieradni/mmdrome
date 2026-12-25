import { derived } from 'svelte/store'
import { engine } from '../engineFacade'
import { sameSetting, type EqPreset } from './eqModel'
import { openDraft } from './eqSession'
import { settingImpulse } from './eqSound'
import { eqBypassed, eqHeadroom, eqSession } from './eqStore'

/**
 * THE one place the equalizer reaches the audio engine.
 *
 * The session is the single writable EQ state and `applyEq` is the single
 * engine-facing write, so the two are joined HERE — by a subscription, not by
 * the callers. Every change (a dragged band, another preset or mode, a pasted
 * config, a deleted preset, the on/off switch, headroom) lands in this one
 * subscription, so no handler can change the state and forget to push it: the
 * 2026-10 audit found a preset switch that moved the sliders and the store
 * while the engine kept the previous preset until the next track load.
 *
 * Store subscriptions fire synchronously on `set`, so the engine still follows
 * a drag instantly; only writing to the database waits (eqStore). Subscribing
 * runs it once, which brings the restored setting to the engine at boot.
 */
const heard = derived([eqSession, eqBypassed, eqHeadroom], ([session, bypassed, headroom]): Heard => ({
  setting: openDraft(session).state,
  bypassed,
  headroom,
}))

interface Heard {
  setting: EqPreset
  bypassed: boolean
  headroom: boolean
}

let stop: (() => void) | null = null

/** Install the session → engine subscription (idempotent; returns a teardown
 *  for tests). Called once at boot, AFTER the native engine is engaged and the
 *  EQ session is restored. */
export function startEqEngineSync(): () => void {
  if (stop) return stop
  let last: Heard | null = null
  const unsubscribe = heard.subscribe((now) => {
    // Saving gives the setting a new name, which is nothing to hear.
    const same = last && last.bypassed === now.bypassed && last.headroom === now.headroom && sameSetting(last.setting, now.setting)
    last = now
    if (same) return
    const { setting, bypassed, headroom } = now
    engine.applyEq((sampleRate) => (bypassed ? null : settingImpulse(setting, sampleRate, headroom)))
  })
  stop = () => {
    unsubscribe()
    stop = null
  }
  return stop
}
