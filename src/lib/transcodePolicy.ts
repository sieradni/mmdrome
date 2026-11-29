/**
 * Pure transcoding + low-data policy (F2: no stores, no DOM — pinned by
 * tests/transcodePolicy.test.ts). The manager/networkMode adapters feed it
 * inputs and apply the decision; this module owns ALL the rules.
 *
 * Server semantics verified against Navidrome master (core/stream/
 * legacy_client.go + consts/consts.go): an explicit `format` forces a
 * transcode profile at `maxBitRate`; bitrate-only caps downsample via the
 * server's DefaultDownsamplingFormat; source at/below the cap with no format
 * direct-plays raw. `format=raw` bypasses everything. Sending maxBitRate
 * universally is therefore free for files already under the cap.
 *
 * Default format is opus (user decision 2026-09-06, corroborated by
 * Navidrome's own `DefaultDownsamplingFormat = "opus"`); mp3 is an automatic
 * fallback ONLY when the per-device capability probe failed for the chosen
 * format — never a silent downgrade.
 */

import { stepDownThumbSize, type ThumbSurface } from './coverSizes'

export type TranscodeMode = 'off' | 'lowData' | 'always'

/** The formats Navidrome ships built-in transcode commands for (consts.go). */
export const BUILTIN_TRANSCODE_FORMATS = ['opus', 'mp3', 'aac', 'flac'] as const

/** Canonical cover sizes + the DPR-aware chooser live in `coverSizes.ts` —
 *  the one ladder (Navidrome caches resizes per size, so arbitrary values
 *  would trigger one-off resize jobs). */

/** Server fallback constant (consts.fallbackBitrate) — kept for UI hints. */
export const SERVER_FALLBACK_BITRATE = 256

export interface TranscodeInput {
  mode: TranscodeMode | undefined
  lowDataActive: boolean
  /** Credentials present — without a config there is no stream URL to decorate. */
  hasConfig: boolean
  /** Persisted capability-probe verdict for the CHOSEN format is 'unsupported'
   *  → the mp3 fallback applies (formatProbe.ts). */
  probeFailed?: boolean
}

export interface TranscodeParams {
  format: string
  maxBitRate: number
}

/**
 * The ONE decision every stream-URL call site uses. A `null` return means
 * "build the URL exactly as before" (byte-identical legacy behavior); a
 * non-null return carries the EFFECTIVE format (probe fallback already
 * resolved) and the bitrate cap.
 */
export function transcodeParams(input: TranscodeInput, chosenFormat: string | undefined, bitrate: number | undefined): TranscodeParams | null {
  if (!input.hasConfig) return null
  const mode = input.mode ?? 'off'
  if (mode === 'off') return null
  if (mode === 'lowData' && !input.lowDataActive) return null
  return { format: resolveTranscodeFormat(chosenFormat, !!input.probeFailed), maxBitRate: bitrate ?? 128 }
}

/**
 * Resolves the EFFECTIVE stream format: the user's choice, or mp3 when the
 * capability probe failed for it on this device (probe state carried by the
 * caller; `probeFailed` is only ever true after a real failed probe — no
 * probe pass, no fallback, ever). An EMPTY choice (the Custom chip persists
 * '' until the user types) resolves as the opus default — a bare `format=`
 * would be a malformed stream request.
 */
export function resolveTranscodeFormat(chosen: string | undefined, probeFailed: boolean): string {
  const fmt = (chosen ?? '').trim().toLowerCase()
  if (fmt === '') return 'opus'
  if (probeFailed && fmt !== 'mp3') return 'mp3'
  return fmt
}

/** Lossless targets ignore bitrate server-side — the UI hides the picker. */
export function isLosslessTranscodeFormat(format: string): boolean {
  return format === 'flac' || format === 'wav' || format === 'alac'
}

export interface ThumbSizeInput {
  /** The canonical size `chooseThumbSize` resolved for this surface (CSS size
   *  × device pixel ratio, snapped to the ladder). */
  size: number
  lowDataActive: boolean
  /** The surface family — `hero` art is the one LDM never softens. */
  surface?: ThumbSurface
}

/**
 * LDM steps a cover request DOWN one canonical level (1024→768→512→256→128→
 * 96; 96 floors). **Hero art is EXEMPT (2026-09-23 user decision, kept through
 * the 2026-11-29 DPR pass): Now Playing / Detail / Track Options never
 * soften.**
 *
 * The exemption used to be numeric ("512 and up"), which stopped being
 * meaningful once DPR-aware sizing made a GRID CELL ask for 512 on 2x/3x
 * devices: the number could no longer tell the hero panel from bulk art, and
 * a numeric exemption would have silently disabled the data saver on exactly
 * the surfaces it was quantified for (rows+grids carry the ~4 MB cold
 * full-library browse). It is the SURFACE's rule now, so a grid's 512 steps
 * to 256 while the hero keeps its pixels.
 *
 * Returns canonical sizes only so the server's disk-cached resizes are reused.
 */
export function effectiveThumbSize(input: ThumbSizeInput): number {
  if (!input.lowDataActive) return input.size
  if (input.surface === 'hero') return input.size
  return stepDownThumbSize(input.size)
}

export interface ThumbSwapInput {
  /** The size the thumbnail currently displays (0 = nothing loaded). */
  displayedSize: number
  /** The size the row context now wants (already LDM-adjusted). */
  wantedSize: number
}

/**
 * Whether a size change should RE-REQUEST an already-loaded thumbnail
 * (2026-09-17, the user's data call): a DOWNGRADE never does — replacing a
 * paid-for, already-decoded cover with a fresh smaller download spends data
 * for a worse image. The stepped-down size lands on the row's next arm
 * (re-entry after the unlatch), where it costs nothing extra; rows not yet
 * loaded just take the small size directly. An UPSIZE always applies —
 * restoring quality is explicit user intent, and the immutable path makes the
 * pre-LDM rendition a body-less cache hit. A first load (displayed 0) is not
 * a swap at all and always proceeds. Pure so the defer rule is pinned.
 */
export function shouldSwapThumbSize(input: ThumbSwapInput): boolean {
  if (input.displayedSize === 0) return true
  return input.wantedSize > input.displayedSize
}


