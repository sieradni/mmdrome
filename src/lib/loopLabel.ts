import type { LoopMode } from '../stores/appState'

/** Accessible name for the three-state loop transport button. */
export function loopToggleLabel(mode: LoopMode): string {
  return mode === 'none' ? 'Toggle loop: off' : mode === 'one' ? 'Toggle loop: one' : 'Toggle loop: all'
}
