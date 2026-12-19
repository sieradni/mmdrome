import type { ConnectFailure } from './authHealth'

export interface LibraryEmptyStateInput {
  libraryEmpty: boolean
  loading: boolean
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
  // A cancelled load is a user-intent landing, not a source failure. A
  // successful ping can still be connected when pagination was cancelled, so
  // this flag must be read before the connected/cached error gates.
  if (input.cancelled) return { kind: 'cancelled', label: CANCELLED_LOAD_LABEL }
  if (input.connected || input.cached || !input.error) return { kind: 'empty' }
  return { kind: 'source-error', label: sourceErrorLabel(input.failure) }
}
