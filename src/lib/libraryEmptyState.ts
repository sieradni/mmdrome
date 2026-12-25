import type { ConnectFailure } from './authHealth'

export interface LibraryEmptyStateInput {
  libraryEmpty: boolean
  loading: boolean
  /** False when no server address was ever entered. */
  configured?: boolean
  /** A successful connection is authoritative and clears stale load errors. */
  connected: boolean
  /** A cached fallback keeps its existing representation; it is not a new
   *  source error even when the fallback happened to contain zero rows. */
  cached?: boolean
  /** The load ended because the user cancelled it, not because the source failed. */
  cancelled?: boolean
  error?: string
  failure?: ConnectFailure
}

export type LibraryEmptyState =
  | { kind: 'content' }
  | { kind: 'loading' }
  | { kind: 'setup' }
  | { kind: 'empty' }
  | { kind: 'cancelled'; label: string }
  | { kind: 'source-error'; label: string }

export const CANCELLED_LOAD_LABEL = 'Load cancelled — Connect & Load Songs to retry'

/** Concise source verdict copy for library views and the compact activity
 *  strip. Raw server details stay in Settings; never interpolate them here. */
export function sourceErrorLabel(failure: ConnectFailure | undefined): string {
  return failure === 'auth' ? 'Sign-in failed' : 'Server unreachable'
}

/** Derive only the library-empty presentation. Nonempty libraries always keep
 *  their normal list/filter rendering, even if a stale source error remains. */
export function deriveLibraryEmptyState(input: LibraryEmptyStateInput): LibraryEmptyState {
  if (!input.libraryEmpty) return { kind: 'content' }
  if (input.loading) return { kind: 'loading' }
  // Nothing to scan, retry or reach yet: the next step is entering a server.
  if (input.configured === false && !input.connected) return { kind: 'setup' }
  // A cancelled load is a user-intent landing, not a source failure. A
  // successful ping can still be connected when pagination was cancelled, so
  // this flag must be read before the connected/cached error gates.
  if (input.cancelled) return { kind: 'cancelled', label: CANCELLED_LOAD_LABEL }
  if (input.connected || input.cached || !input.error) return { kind: 'empty' }
  return { kind: 'source-error', label: sourceErrorLabel(input.failure) }
}

/** A nonempty library with nothing to show. Names what is hiding the rows: a
 *  search must not be blamed on filters the user never set. */
export function noMatchLabel(noun: string, query: string, filtering: boolean): string {
  if (!query) return `No ${noun} match the current filters`
  return `No ${noun} match “${query}”${filtering ? ' with the current filters' : ''}`
}
