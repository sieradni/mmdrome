import type { PlaybackState } from '../stores/appState'

/**
 * The accessible name for the button that invokes togglePlayPause.
 * Playing and buffering pause; paused and stopped play.
 */
export function transportToggleLabel(state: PlaybackState): 'Play' | 'Pause' {
  return state === 'playing' || state === 'buffering' ? 'Pause' : 'Play'
}

/**
 * What the player says while nothing is loaded. Suggestions alone are not "in
 * the queue" to the listener, but Play starts them, so it must not say empty.
 */
export function idleQueueLabel(queued: number, suggested: number): string {
  if (queued > 0) return queued === 1 ? '1 song in queue' : `${queued} songs in queue`
  return suggested > 0 ? 'Press play to start' : 'Queue is empty'
}
