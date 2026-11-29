/**
 * Live `window.devicePixelRatio` (2026-11-29, DPR-aware covers).
 *
 * Cover renditions are sized from `cssPx × devicePixelRatio` (coverSizes.ts),
 * so the value cannot be read once at boot: dragging the window to a display
 * with another scale factor, or zooming the page, changes it. The store
 * re-arms a `(resolution: Ndppx)` media query after every change — the query
 * itself contains the ratio, so it has to be rebuilt to observe the next edge.
 *
 * `readable` starts on the first subscriber and stops on the last, so the
 * listener exists exactly while some LazyThumb is mounted. Node (tests) has no
 * window: the fallback is 1.
 */

import { readable } from 'svelte/store'

/** The current ratio, floored to 1 for anything unusable. */
export function currentDevicePixelRatio(): number {
  if (typeof window === 'undefined') return 1
  const dpr = window.devicePixelRatio
  return Number.isFinite(dpr) && dpr > 0 ? dpr : 1
}

export const devicePixelRatio = readable(currentDevicePixelRatio(), (set) => {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return
  }

  let query: MediaQueryList | null = null

  const onChange = () => {
    set(currentDevicePixelRatio())
    arm()
  }

  const arm = () => {
    if (query) query.removeEventListener('change', onChange)
    query = window.matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`)
    query.addEventListener('change', onChange)
  }

  arm()

  return () => {
    if (query) query.removeEventListener('change', onChange)
    query = null
  }
})
