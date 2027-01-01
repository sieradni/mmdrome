/**
 * "Playable offline" — the ONE answer the whole app shares (2026-12-11).
 *
 * A track can be heard with no connection when DEVICE EVIDENCE says its bytes
 * are here:
 *  - the BOOT CACHE PROBE proved it — a cold start scans the local stores (web
 *    Cache Storage; the native loader's cache and durable files) because the
 *    live `preloadEntries` store is fed by engine/preloader EVENTS and is empty
 *    until those run;
 *  - its preload entry is `cached` (a live engine completion); or
 *  - a download COMPLETED this session (`proveLocalPlayability`).
 *
 * A download row that says `ready` is NOT evidence on its own (2026-12-12i):
 * the record once outlived its bytes, and every queue pass then paid a -1009, a
 * pause and a skip for the same row. The record still drives the badge and the
 * "Available offline" filter; it no longer decides playability.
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
 * The device LISTED these durable files (the download reconcile): the same kind
 * of evidence as the boot probe, and newer. It never turns an unknown probe
 * into a known one, and it never clears a disproof.
 */
export function adoptStoredDownloads(trackIds: readonly string[]): void {
  probedOfflineIds.update((current) => {
    if (current === null) return current
    const missing = trackIds.filter((id) => !current.has(id))
    return missing.length === 0 ? current : new Set([...current, ...missing])
  })
}

/** This session's DISPROOFS: rows a load attempt proved unusable. */
export const disprovedOfflineIds = writable<ReadonlySet<string>>(new Set())

/**
 * A load attempt FAILED with no network: the claim "this device can play it"
 * was wrong for this id.
 *
 * EVIDENCE BEATS EVERY CLAIM (2026-12-12i). The disproof wins over a `ready`
 * download row, a live `cached` preload and the boot probe alike: letting a
 * record outlive its bytes cost a -1009, a pause and a skip on EVERY queue
 * pass for the same row. It lasts for the session and is cleared only by
 * `proveLocalPlayability`, the one event that makes the row true again.
 *
 * Callers pair this with the advance skip, so one dead row costs ONE attempt.
 */
export function disproveLocalPlayability(trackId: string): void {
  disprovedOfflineIds.update((current) =>
    current.has(trackId) ? current : new Set(current).add(trackId),
  )
}

/**
 * A download COMPLETED: its bytes landed, so this row is true again.
 *
 * The ONLY event that clears a disproof (2026-12-12i) — it is the event that
 * makes the claim a fact. A `ready` row alone must never clear it: that is the
 * record the disproof exists to distrust.
 */
export function proveLocalPlayability(trackId: string): void {
  probedOfflineIds.update((current) =>
    current === null || current.has(trackId) ? current : new Set(current).add(trackId),
  )
  disprovedOfflineIds.update((current) => {
    if (!current.has(trackId)) return current
    const next = new Set(current)
    next.delete(trackId)
    return next
  })
}

/**
 * The probe is evidence about bytes the ROLLING CACHE holds, so it must not
 * outlive them: when the preloader evicts a row (FIFO trim, per-track cleanup,
 * the transcode sweep) or marks it dead, that boot evidence is stale and a
 * press would be attempted against a URL with nothing behind it. A `fetching`
 * entry KEEPS its claim — the bytes may still be there while a re-fetch
 * overwrites them, and a false refusal is the worse error.
 *
 * A `ready` download KEEPS its claim: its bytes are a second, durable copy that
 * no eviction touches. Dropping it here made every downloaded song that had
 * once been preloaded read as "needs a connection" for the rest of the session.
 */
let probedCached: ReadonlySet<string> = new Set()
preloadEntries.subscribe(($entries) => {
  const now = new Set<string>()
  for (const [trackId, entry] of Object.entries($entries)) {
    if (entry.state === 'cached') now.add(trackId)
  }
  const downloads = get(offlineAvailableIds)
  for (const trackId of probedCached) {
    if (downloads.has(trackId)) continue
    const entry = $entries[trackId]
    if (!entry || entry.state === 'dead') forgetProbedOfflineId(trackId)
  }
  probedCached = now
})

/** Device evidence minus this session's disproofs — the live playable set. */
export const playableOfflineIds = derived(
  [offlineAvailableIds, preloadEntries, probedOfflineIds, disprovedOfflineIds],
  ([$downloads, $preloads, $probed, $disproved]) => {
    const ids = new Set<string>()
    // UNKNOWN probe: no evidence exists to contradict the download records, so
    // they stand in (never on their own when the probe answered).
    if ($probed === null) for (const id of $downloads) ids.add(id)
    else for (const id of $probed) ids.add(id)
    for (const [trackId, entry] of Object.entries($preloads)) {
      if (entry.state === 'cached') ids.add(trackId)
    }
    for (const id of $disproved) ids.delete(id)
    return ids
  },
)
