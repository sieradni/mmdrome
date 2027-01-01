/**
 * Pure background-activity & connection status selector for the main library
 * views (Phase 1B of docs/plans/2026-10-18-holistic-polish-and-roadmap.md).
 *
 * Design contract (Rule C8 / minimal chrome):
 *  - Returns `null` when idle and healthy so the status strip takes ZERO
 *    height in normal browsing.
 *  - Precedence (highest urgency / active user-visible operation first):
 *    1. `pushing` — WebDAV file tag push in progress (`done/total`).
 *    2. `loading-library` — Navidrome connection check or song pagination in flight.
 *    3. `scanning` — WebDAV metadata scan in flight (`scanned/total`).
 *    4. `probing` — Background WebDAV tag probe reading identity tags (`done / done+remaining`).
 *    5. `cancelled` — an empty library whose load was cancelled by the user;
 *       Connect & Load Songs is the retry, not a source failure.
 *    6. `source-error` — a disconnected source failed with an empty library and
 *       no cached fallback; the strip points to Sources instead of claiming an
 *       empty or filtered library.
 *    7. `cached-offline` — The device has no connection, or the library was
 *       loaded from local cache because the connect
 *       failed (`cached: true` + connection error). The LABEL distinguishes the
 *       verdict: a rejected credential says so instead of claiming the device
 *       is offline (the same strip slot, a different truth).
 */

import type { ConnectFailure } from './authHealth'
import { CANCELLED_LOAD_LABEL, sourceErrorLabel } from './libraryEmptyState'

export interface ActivityStatusInput {
  navChecking: boolean
  navLoading: boolean
  /** A successful connection clears stale source and cached-fallback errors. */
  navConnected: boolean
  /** The new source-error state applies only to a genuinely empty library. */
  libraryEmpty: boolean
  navCached?: boolean
  /** The load ended because the user cancelled it, not because the source failed. */
  navCancelled?: boolean
  navError?: string
  /** The classified failure behind a source error or cached fallback (`auth`
   *  says the credentials were rejected; absent/`unreachable` means the server
   *  could not be reached). */
  navFailure?: ConnectFailure
  scanStatus: 'idle' | 'scanning' | 'complete' | 'error'
  scanScanned: number
  scanTotal: number
  probeActive: boolean
  probeDone: number
  probeRemaining: number
  pushActive: boolean
  pushDone: number
  pushTotal: number
  /** The device itself has no connection, whatever the last connect said. */
  deviceOffline?: boolean
  /** How many songs of the library can play right now with no network
   *  (`playableOfflineIds`), so the strip and the rows never disagree. */
  offlineCount?: number
}

export type ActivityStatusKind =
  | 'pushing'
  | 'loading-library'
  | 'scanning'
  | 'probing'
  | 'cancelled'
  | 'source-error'
  | 'cached-offline'

export interface ActivityStatus {
  kind: ActivityStatusKind
  label: string
  /** Optional [0..100] progress percentage; `null` = no numeric progress. */
  progressPct: number | null
  /** Where a tap on the status pill leads: a settings section, or Downloads. */
  targetTab: 'sources' | 'library' | 'downloads'
}

function clampPct(done: number, total: number): number | null {
  if (total <= 0) return null
  return Math.min(100, Math.max(0, Math.round((done / total) * 100)))
}

export function deriveActivityStatus(input: ActivityStatusInput): ActivityStatus | null {
  if (input.pushActive) {
    const pct = clampPct(input.pushDone, input.pushTotal)
    const counts = input.pushTotal > 0 ? ` (${input.pushDone}/${input.pushTotal})` : ''
    return {
      kind: 'pushing',
      label: `Writing tags to files${counts}…`,
      progressPct: pct,
      targetTab: 'library',
    }
  }

  if (input.navChecking || input.navLoading) {
    return {
      kind: 'loading-library',
      label: input.navChecking ? 'Connecting to server…' : 'Loading library…',
      progressPct: null,
      targetTab: 'sources',
    }
  }

  if (input.scanStatus === 'scanning') {
    const pct = clampPct(input.scanScanned, input.scanTotal)
    const counts = input.scanTotal > 0 ? ` (${input.scanScanned}/${input.scanTotal})` : ''
    return {
      kind: 'scanning',
      label: `Scanning file tags${counts}…`,
      progressPct: pct,
      targetTab: 'library',
    }
  }

  if (input.probeActive) {
    const total = input.probeDone + input.probeRemaining
    const pct = clampPct(input.probeDone, total)
    const counts = total > 0 ? ` (${input.probeDone}/${total})` : ''
    return {
      kind: 'probing',
      label: `Reading file tags${counts}…`,
      progressPct: pct,
      targetTab: 'library',
    }
  }

  // Cancellation is user intent, not a connection failure. In particular a
  // successful ping can leave navConnected true while pagination is cancelled,
  // so do not hide this state behind the connected/cached error gates.
  if (input.libraryEmpty && input.navCancelled) {
    return {
      kind: 'cancelled',
      label: CANCELLED_LOAD_LABEL,
      progressPct: null,
      targetTab: 'sources',
    }
  }

  if (input.libraryEmpty && !input.navConnected && !input.navCached && input.navError) {
    return {
      kind: 'source-error',
      label: sourceErrorLabel(input.navFailure),
      progressPct: null,
      targetTab: 'sources',
    }
  }

  const cachedFallback = !input.navConnected && input.navCached && input.navError
  if (cachedFallback || (input.deviceOffline && !input.libraryEmpty)) {
    const authFailed = input.navFailure === 'auth' && !input.deviceOffline
    const offline = input.offlineCount ?? 0
    return {
      kind: 'cached-offline',
      label:
        authFailed
          ? 'Sign-in failed — browsing cached library'
          : offline > 0
            ? `Offline — ${offline} ${offline === 1 ? 'song' : 'songs'} available`
            : 'Offline — browsing cached library',
      progressPct: null,
      // Without a connection there is nothing to fix in the sources.
      targetTab: input.deviceOffline ? 'downloads' : 'sources',
    }
  }

  return null
}
