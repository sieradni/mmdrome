import type { PlaybackState } from '../stores/appState'

/**
 * The accessible name for the button that invokes togglePlayPause.
 * Playing and buffering pause; paused and stopped play.
 */
export function transportToggleLabel(state: PlaybackState): 'Play' | 'Pause' {
  return state === 'playing' || state === 'buffering' ? 'Pause' : 'Play'
}
