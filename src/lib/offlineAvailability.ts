/**
 * "Playable offline" — the ONE answer the whole app shares (2026-12-11).
 *
 * A track can be heard with no connection when EITHER
 *  - its download row is `ready` (durable bytes, `offlineAvailableIds`), or
 *  - its preload entry is `cached` (the rolling preload cache holds the file).
 *
 * …plus whatever the BOOT CACHE PROBE proved (2026-12-12): a cold start scans
 * the local stores (web Cache Storage; the native loader's in-memory cache and
 * durable files) because the live `preloadEntries` store is fed by engine/
 * preloader EVENTS and is empty until those run. Without the probe a reload
 * with no connection refused a press on a track whose bytes were sitting on
 * the device — the exact "the loader still has it but the app says no" bug.
 *
 * The probe is EVIDENCE, not a copy of the download set: it is replaced at
 * every boot, and a removed download drops its id (`forgetProbedOfflineId`).
 * It is TRI-STATE: `null` means NOT PROBED / UNKNOWN (an older native build
 * without the bridge method, unreadable storage). Unknown is not "nothing is
 * stored" — the policy treats those ids as "may not be playable" for a load,
 * and the cold queue floor refuses to trim rows on a guess.
 *
 * The DOWNLOAD set keeps its own meaning (badges, the "Available offline"
 * filter, the native queue snapshot) — a preloaded row is playable now, not
 * saved, so it must never look like a download.
 */

import { derived, get, writable } from 'svelte/store'
import { offlineAvailableIds } from '../stores/offlineDownloads'
import { preloadEntries } from '../stores/loadStatus'

/** Track ids a boot scan proved are stored on this device (session only).
 *  `null` = the probe never ran or could not read → UNKNOWN, not empty. */
export const probedOfflineIds = writable<ReadonlySet<string> | null>(null)

export function setProbedOfflineIds(ids: Iterable<string>): void {
  probedOfflineIds.set(new Set(ids))
}

/** A removed download/cache entry must stop counting as playable NOW. */
export function forgetProbedOfflineId(trackId: string): void {
  probedOfflineIds.update((current) => {
    if (!current?.has(trackId)) return current
    const next = new Set(current)
    next.delete(trackId)
    return next
  })
}

/**
 * A load attempt FAILED with no network: the claim "this device can play it"
 * was wrong for this id (2026-12-12 field dump — the boot probe named 168
 * tracks, and every one the engine then engaged opened a NETWORK writer and
 * died with `notConnected`).
 *
 * ONLY the probe is withdrawn, because only the probe is a guess: it names any
 * readable cache file, while the engine can serve a cached file only when its
 * VARIANT covers the request (a cached opus transcode never satisfies a raw
 * request — that path upgrades over the network, which offline is impossible).
 * A `ready` download or a live `cached` preload is evidence the engine itself
 * owns; its failure is a file problem for the download row / preloader to
 * report, not a probe bug, and forgetting it would hide a real copy forever.
 *
 * Callers pair this with the advance skip, so one dead row costs ONE attempt
 * instead of a retry ladder plus a place in the next skip.
 */
export function disproveLocalPlayability(trackId: string): void {
  if (get(offlineAvailableIds).has(trackId)) return
  if (get(preloadEntries)[trackId]?.state === 'cached') return
  forgetProbedOfflineId(trackId)
}

/**
 * The probe is evidence about bytes the ROLLING CACHE holds, so it must not
 * outlive them: when the preloader evicts a row (FIFO trim, per-track cleanup,
 * the transcode sweep) or marks it dead, that boot evidence is stale and a
 * press would be attempted against a URL with nothing behind it. A `fetching`
 * entry KEEPS its claim — the bytes may still be there while a re-fetch
 * overwrites them, and a false refusal is the worse error. A ready download is
 * never affected: it stays playable through `offlineAvailableIds`.
 */
let probedCached: ReadonlySet<string> = new Set()
preloadEntries.subscribe(($entries) => {
  const now = new Set<string>()
  for (const [trackId, entry] of Object.entries($entries)) {
    if (entry.state === 'cached') now.add(trackId)
  }
  for (const trackId of probedCached) {
    const entry = $entries[trackId]
    if (!entry || entry.state === 'dead') forgetProbedOfflineId(trackId)
  }
  probedCached = now
})

/** Ready downloads plus completed preloads plus boot-probed bytes — the live
 *  playable set. */
export const playableOfflineIds = derived(
  [offlineAvailableIds, preloadEntries, probedOfflineIds],
  ([$downloads, $preloads, $probed]) => {
    const ids = new Set<string>($downloads)
    for (const [trackId, entry] of Object.entries($preloads)) {
      if (entry.state === 'cached') ids.add(trackId)
    }
    for (const trackId of $probed ?? []) ids.add(trackId)
    return ids
  },
)
