/**
 * "Playable offline" — the ONE answer the whole app shares (2026-12-11).
 *
 * A track can be heard with no connection when EITHER
 *  - its download row is `ready` (durable bytes, `offlineAvailableIds`), or
 *  - its preload entry is `cached` (the rolling preload cache holds the file).
 *
 * Nothing else counts: `fetching` is a partial transfer, `dead` was refused by
 * the server, and an evicted row has no entry at all — none of them can serve a
 * load. The advance skip, the auto-queue fill and the row's "needs a connection"
 * dim all read THIS set, so they cannot disagree.
 *
 * The DOWNLOAD set keeps its own meaning (badges, the "Available offline"
 * filter, the native queue snapshot) — a preloaded row is playable now, not
 * saved, so it must never look like a download.
 */

import { derived } from 'svelte/store'
import { offlineAvailableIds } from '../stores/offlineDownloads'
import { preloadEntries } from '../stores/loadStatus'

/** Ready downloads plus completed preloads — the live playable set. */
export const playableOfflineIds = derived(
  [offlineAvailableIds, preloadEntries],
  ([$downloads, $preloads]) => {
    const ids = new Set<string>($downloads)
    for (const [trackId, entry] of Object.entries($preloads)) {
      if (entry.state === 'cached') ids.add(trackId)
    }
    return ids
  },
)
