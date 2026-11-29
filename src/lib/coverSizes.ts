/**
 * Canonical cover-art rendition sizes + the DPR-aware chooser (2026-11-29).
 *
 * Pure (F2: no stores, no DOM — pinned by tests/coverSizes.test.ts).
 *
 * Navidrome renders a resize per requested `size` and caches it, so every
 * cover URL must come from a short canonical ladder: an arbitrary value costs
 * a one-off resize job and its own cache entry for every cover.
 *
 * Before this module each surface passed a FIXED size and nothing scaled with
 * the device pixel ratio: a 256 rendition in a ~171 CSS px grid cell is 0.75
 * px-per-device-px at 2x and 0.5 at 3x (the "thumbnails look soft" report),
 * and the old 512 top step could not fill the 384 CSS px Now Playing panel at
 * 2x at all. Requests are now DERIVED from the rendered CSS box ×
 * `window.devicePixelRatio`, and the ladder reaches 1024 for exactly that
 * hero case.
 */

/** Canonical ladder, DESCENDING — also the failure walk's order. */
export const CANONICAL_THUMB_SIZES = [1024, 768, 512, 256, 128, 96] as const
export type CanonicalThumbSize = (typeof CANONICAL_THUMB_SIZES)[number]

/** Smallest rendition the ladder asks for (96 still fills a 40 px row at 2x). */
export const MIN_THUMB_SIZE: CanonicalThumbSize = 96
/** Largest rendition the ladder asks for (a 384 px hero panel at 3x). */
export const MAX_THUMB_SIZE: CanonicalThumbSize = 1024

/**
 * The three surface families, each with its own density rule:
 * - `row` — 40–64 px thumbs (TrackRow, queue rows, mini player, push dialog).
 *   Bytes are noise at this size and any shortfall is visible, so chase the
 *   device pixels exactly: a 40 px row at 3x is 120 → 128, never 96.
 * - `hero` — the one large art panel on screen (Now Playing, Detail, Track
 *   Options). Same exact rule, and the only family LDM never softens.
 * - `grid` — the Albums/Artists covers grid: HUNDREDS of renditions on a cold
 *   browse, where bytes dominate. Capped at 2x and allowed to undershoot the
 *   device target by up to 20% (GRID_MIN_DEVICE_COVERAGE).
 */
export type ThumbSurface = 'row' | 'grid' | 'hero'

/** Density ceiling per surface. `row`/`hero` take the real ratio, clamped to
 *  3x (the densest phone display; 3 × 384 px is already past the ladder's
 *  top). `grid` stops at 2x — 2x is the practical ceiling for photographic
 *  content, and at a ~171 px cell the 512 step is 1:1 at 3x anyway (513 device
 *  px), so asking for 768 there spends ~2.2× the bytes for nothing visible. */
const MAX_DPR: Record<ThumbSurface, number> = { row: 3, hero: 3, grid: 2 }

/** How much of the device-pixel target a GRID rendition may miss. 0.8 keeps a
 *  268 px desktop cell on 512 (0.955 of its 536 px 2x target) instead of
 *  jumping to 768, while still lifting a 171 px phone cell (342 at 2x) off the
 *  256 that started the softness report (0.75). */
export const GRID_MIN_DEVICE_COVERAGE = 0.8

export interface ThumbSizeRequest {
  /** The rendered box's CSS size (cover art is square: its width). 0/NaN
   *  (before layout) floors to the smallest rendition. */
  cssPx: number
  /** `window.devicePixelRatio`. 0/NaN floors to 1. */
  dpr: number
  surface: ThumbSurface
}

/**
 * The ONE size decision every cover request goes through. Returns a canonical
 * size only, so the server's per-size resize cache keeps being reused: the
 * smallest ladder step that covers the device-pixel target (exactly for
 * `row`/`hero`, within GRID_MIN_DEVICE_COVERAGE for `grid`), or the ladder's
 * top when even that cannot cover a very large panel.
 */
export function chooseThumbSize(req: ThumbSizeRequest): CanonicalThumbSize {
  // Before layout there is no box to cover: ask for the cheapest rendition and
  // let the real size land as an ordinary upsize. (Multiplying the 96 floor by
  // the ratio here would ask 256 for a box that may end up 40 px.)
  if (!Number.isFinite(req.cssPx) || req.cssPx <= 0) return MIN_THUMB_SIZE
  const dpr = Number.isFinite(req.dpr) && req.dpr > 0 ? req.dpr : 1
  const target = req.cssPx * Math.min(dpr, MAX_DPR[req.surface])
  const floor = req.surface === 'grid' ? target * GRID_MIN_DEVICE_COVERAGE : target
  // Descending ladder → the LAST step at/above the floor is the smallest one.
  let chosen: CanonicalThumbSize | null = null
  for (const size of CANONICAL_THUMB_SIZES) {
    if (size >= floor) chosen = size
  }
  return chosen ?? MAX_THUMB_SIZE
}

/**
 * One canonical step DOWN from `size` — the LDM step-down. An off-ladder value
 * rounds down to the next entry; 96 floors (nothing smaller exists). Returns a
 * canonical size only, so a stepped-down request is still a server cache hit.
 */
export function stepDownThumbSize(size: number): CanonicalThumbSize {
  for (const candidate of CANONICAL_THUMB_SIZES) {
    if (candidate < size) return candidate
  }
  return MIN_THUMB_SIZE
}
