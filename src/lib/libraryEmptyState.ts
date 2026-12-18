import type { ConnectFailure } from './authHealth'

export interface LibraryEmptyStateInput {
  libraryEmpty: boolean
  loading: boolean
  /** A successful connection is authoritative and clears stale load errors. */
  connected: boolean
  /** A cached fallback keeps its existing representation; it is not a new
   *  source error even when the fallback happened to contain zero rows. */
  cached?: boolean
  error?: string
  failure?: ConnectFailure
}

export type LibraryEmptyState =
  | { kind: 'content' }
  | { kind: 'loading' }
  | { kind: 'empty' }
  | { kind: 'source-error'; label: string }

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
  if (input.connected || input.cached || !input.error) return { kind: 'empty' }
  return { kind: 'source-error', label: sourceErrorLabel(input.failure) }
}
