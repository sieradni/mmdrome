// Pins the canonical cover ladder + the DPR-aware chooser (2026-11-29, the
// "thumbnails look soft on 2x/3x screens" fix). The invariants:
// - the ladder only ever holds canonical sizes (Navidrome caches a resize per
//   size, so an arbitrary value costs a one-off job per cover);
// - a request is DERIVED from the rendered CSS box × device pixel ratio —
//   never typed per surface;
// - `row`/`hero` chase device pixels (a 40 px row at 3x is 128, not 96);
// - `grid` is the one bulk surface: capped at 2x and allowed to undershoot its
//   target by GRID_MIN_DEVICE_COVERAGE, which keeps a 268 px desktop cell on
//   512 instead of 768 while still lifting a phone cell off the old 256.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  CANONICAL_THUMB_SIZES,
  GRID_MIN_DEVICE_COVERAGE,
  MAX_THUMB_SIZE,
  MIN_THUMB_SIZE,
  chooseThumbSize,
  stepDownThumbSize,
} from '../src/lib/coverSizes'

test('the ladder is descending, canonical and spans 96…1024', () => {
  assert.deepEqual([...CANONICAL_THUMB_SIZES], [1024, 768, 512, 256, 128, 96])
  assert.equal(CANONICAL_THUMB_SIZES[0], MAX_THUMB_SIZE)
  assert.equal(CANONICAL_THUMB_SIZES[CANONICAL_THUMB_SIZES.length - 1], MIN_THUMB_SIZE)
  for (let i = 1; i < CANONICAL_THUMB_SIZES.length; i++) {
    assert.ok(CANONICAL_THUMB_SIZES[i] < CANONICAL_THUMB_SIZES[i - 1], 'strictly descending')
  }
})

// --- row: 40 px rows, 64 px push-dialog thumbs — exact device pixels ---------

test('a 40 px row chases the device pixels: 96 at 1x/2x, 128 at 3x', () => {
  assert.equal(chooseThumbSize({ cssPx: 40, dpr: 1, surface: 'row' }), 96, 'the ladder floors at 96')
  assert.equal(chooseThumbSize({ cssPx: 40, dpr: 2, surface: 'row' }), 96, '80 device px are covered by 96')
  assert.equal(chooseThumbSize({ cssPx: 40, dpr: 3, surface: 'row' }), 128, '120 device px → the next step up, never a softened 96')
})

test('the 64 px push-dialog thumb steps 128 → 256 with the ratio', () => {
  assert.equal(chooseThumbSize({ cssPx: 64, dpr: 2, surface: 'row' }), 128)
  assert.equal(chooseThumbSize({ cssPx: 64, dpr: 3, surface: 'row' }), 256, '192 device px')
})

// --- hero: the one large art panel -----------------------------------------

test('the 384 px Now Playing panel reaches the ladder top at 3x', () => {
  assert.equal(chooseThumbSize({ cssPx: 384, dpr: 1, surface: 'hero' }), 512)
  assert.equal(chooseThumbSize({ cssPx: 384, dpr: 2, surface: 'hero' }), 768, '768 exactly covers 2x — the reason the ladder extends past 512')
  assert.equal(chooseThumbSize({ cssPx: 384, dpr: 3, surface: 'hero' }), 1024, '1152 device px clamp to the ladder top')
})

test('the smaller hero panels are right-sized instead of over-requesting 512', () => {
  assert.equal(chooseThumbSize({ cssPx: 160, dpr: 1, surface: 'hero' }), 256, 'DetailView w-40 at 1x')
  assert.equal(chooseThumbSize({ cssPx: 160, dpr: 2, surface: 'hero' }), 512)
  assert.equal(chooseThumbSize({ cssPx: 192, dpr: 1, surface: 'hero' }), 256, 'TrackOptions w-48 at 1x')
  assert.equal(chooseThumbSize({ cssPx: 192, dpr: 2, surface: 'hero' }), 512)
  assert.equal(chooseThumbSize({ cssPx: 192, dpr: 3, surface: 'hero' }), 768, '576 device px')
})

// --- grid: the bulk surface ------------------------------------------------

test('a 171 px phone grid cell is 1:1 at 3x (512) instead of the old soft 256', () => {
  assert.equal(chooseThumbSize({ cssPx: 171, dpr: 1, surface: 'grid' }), 256)
  assert.equal(chooseThumbSize({ cssPx: 171, dpr: 2, surface: 'grid' }), 512, '342 device px: 256 would be 0.75 coverage')
  assert.equal(chooseThumbSize({ cssPx: 171, dpr: 3, surface: 'grid' }), 512, 'capped at 2x, and 512 ≈ the 513 device px a 3x phone needs')
})

test('a 268 px desktop cell stays on 512 rather than jumping to 768', () => {
  assert.equal(chooseThumbSize({ cssPx: 268, dpr: 1, surface: 'grid' }), 256)
  assert.equal(chooseThumbSize({ cssPx: 268, dpr: 2, surface: 'grid' }), 512, '536 device px: 512 is 0.955 coverage — 768 would be 1.43x the bytes')
})

test('the grid undershoot allowance is real, not aspirational', () => {
  const size = chooseThumbSize({ cssPx: 268, dpr: 2, surface: 'grid' })
  assert.ok(size / (268 * 2) >= GRID_MIN_DEVICE_COVERAGE, 'the chosen step still supplies the promised share of device pixels')
  assert.ok(size === 512)
})

test('a narrow-phone cell stays small (bytes first where the step is not needed)', () => {
  // 320 px viewport, 2 cols → (320 − 32 − 16) / 2 = 136 px
  assert.equal(chooseThumbSize({ cssPx: 136, dpr: 2, surface: 'grid' }), 256, '272 device px: 256 is 0.94 coverage')
})

// --- degenerate inputs -----------------------------------------------------

test('an unlaid-out box floors to the smallest rendition (never 0)', () => {
  assert.equal(chooseThumbSize({ cssPx: 0, dpr: 2, surface: 'row' }), 96)
  assert.equal(chooseThumbSize({ cssPx: Number.NaN, dpr: 2, surface: 'grid' }), 96)
})

test('an unusable ratio is treated as 1x', () => {
  assert.equal(chooseThumbSize({ cssPx: 40, dpr: 0, surface: 'row' }), 96)
  assert.equal(chooseThumbSize({ cssPx: 40, dpr: Number.NaN, surface: 'row' }), 96)
  assert.equal(chooseThumbSize({ cssPx: 384, dpr: 0, surface: 'hero' }), 512)
})

test('a very large panel clamps to the ladder top', () => {
  assert.equal(chooseThumbSize({ cssPx: 2000, dpr: 1, surface: 'hero' }), MAX_THUMB_SIZE)
  assert.equal(chooseThumbSize({ cssPx: 900, dpr: 3, surface: 'grid' }), MAX_THUMB_SIZE, '2x cap → 1800 device px')
})

// --- stepDownThumbSize (the LDM step) --------------------------------------

test('stepDownThumbSize walks exactly one canonical step, flooring at 96', () => {
  assert.equal(stepDownThumbSize(1024), 768)
  assert.equal(stepDownThumbSize(768), 512)
  assert.equal(stepDownThumbSize(512), 256)
  assert.equal(stepDownThumbSize(256), 128)
  assert.equal(stepDownThumbSize(128), 96)
  assert.equal(stepDownThumbSize(96), 96, '96 is the floor — nothing smaller exists')
})

test('stepDownThumbSize rounds an off-ladder size down to the next entry', () => {
  assert.equal(stepDownThumbSize(500), 256)
  assert.equal(stepDownThumbSize(0), 96)
})
