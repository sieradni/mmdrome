import { get } from 'svelte/store'
import { persistQueue } from './queuePersistence'
import {
  handOrderRule,
  planAutoQueueFill,
  planRepeatPass,
  resolveHandOrder,
  selectAutoQueueFill,
  type AutoQueueFillPlan,
  type AutoQueuePlanState,
  type HandOrder,
} from './autoQueuePlan'
import { effectiveRecent, inscribeRecent, RECENT_LIMIT_MAX } from './recentWindow'
import { planUserQueueShuffle, planWrapShuffle } from './userQueueShuffle'
import { syncFillProvenance } from './queueProvenance'
import * as queueMutation from './queueMutation'
import {
  queue,
  library,
  autoQueueRecentLimit,
  autoQueueLength,
  autoQueueFilters,
  autoQueueSort,
  autoQueueEnabled,
  userQueueShuffle,
  metadataCache,
  queueWrapNotice,
  autoQueueEmptyNotice,
  navidromeLoadStatus,
  currentTrack,
  pendingAdvanceTrackId,
  playbackState,
} from '../stores/appState'
import type { Track, QueueState } from '../stores/appState'
import { offlineAvailableIds } from '../stores/offlineDownloads'
import { playableOfflineIds } from './offlineAvailability'
import { confirmedOffline } from './networkMode'

/**
 * The honest result of a bulk import (D12 / G4). `accepted` is exactly the
 * user section the queue now holds; `dropped` names the ids the library could
 * not resolve (shown to the user, never silently discarded); `deferred` means
 * NOTHING was applied because the library was still loading and an unresolved
 * id may only be unloaded. Callers must not start playback on an empty
 * `accepted` list or on a deferral.
 */
export interface BulkImportReport {
  accepted: string[]
  dropped: string[]
  deferred: boolean
}

/** Same order, same rows — the auto-section identity check a drag needs. */
function sameIds(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((id, i) => id === b[i])
}

class QueueManager {
  /**
   * Session-only: the user hand-ordered the auto tail with a drag, so the
   * ordered replenish must keep THEIR sequence and only append at its end
   * (2026-10-24c). Stored as DATA — the tail the drop asserted plus the rule it
   * was captured under — so its lifetime is decided by the state, not by call
   * sites (2026-10-24e): `resolveHandOrder` voids it on a filter/sort/shuffle
   * change, on a cleared/replaced tail, or on a row the drop never placed, and
   * `replenishAutoQueue` retires it the moment it cannot be honoured. The ONE
   * explicit ending is `endHandOrder()` — the user PICKING a position (a press,
   * a queue-row tap), which is what makes their sequence obsolete. NEVER
   * persisted: a fresh session re-derives from the rule.
   */
  private _handOrder: HandOrder | null = null

  /**
   * Ends a hand-ordered tail: the next fill re-derives from the live rule.
   * Call this where the user CHOOSES a position (a press, a queue-row tap).
   * A transport move — Next/Prev/end-of-track — deliberately does NOT end it:
   * the hand order is the continuation the user built, and stepping through it
   * is the point of it.
   */
  endHandOrder(): void {
    this._handOrder = null
  }

  getCombinedQueue(): string[] {
    const q = get(queue)
    return [...q.userQueue, ...q.autoQueue]
  }

  /**
   * The live auto-queue target length — a SETTING, not a constant (2026-11-04):
   * every fill site reads it through HERE, so the persisted value is the only
   * source of truth and a trim/fill can never disagree with Settings.
   */
  private _targetLength(): number {
    return get(autoQueueLength)
  }

  /**
   * Materializes a fill plan into the auto section the queue should hold
   * (D6): the kept prefix, the unique candidates this fill selected, and — only
   * when the pool ran out early — the repeat pass cycling the section it just
   * built. ONE place computes this, so replenish, the shuffle rebuild and the
   * fresh-context rebuild cannot disagree about what an exhausted pool means.
   */
  private _materializeAuto(plan: AutoQueueFillPlan, target: number): string[] {
    const needed = Math.max(0, target - plan.kept.length)
    const fill = needed > 0 ? selectAutoQueueFill(plan, needed) : []
    const nextAuto = [...plan.kept, ...fill.map((t) => t.trackId)]
    const repeats = planRepeatPass(nextAuto, target - nextAuto.length)
    return [...nextAuto, ...repeats]
  }

  /**
   * The availability half of every fill's options (2026-12-11).
   *
   * `availableOffline` is what the "Available offline" FILTER clause sees —
   * downloads only, online or off (that field means "saved to this device").
   * `requirePlayableOffline` exists ONLY while the connection is confirmed
   * down: then the tail may hold nothing that cannot play. Online it is absent,
   * so the fill is exactly what it was before this rule existed.
   */
  private _fillAvailability(): {
    availableOffline: ReadonlySet<string>
    requirePlayableOffline?: ReadonlySet<string>
  } {
    const availableOffline = get(offlineAvailableIds)
    return get(confirmedOffline)
      ? { availableOffline, requirePlayableOffline: get(playableOfflineIds) }
      : { availableOffline }
  }

  /** Publishes the two fill notices for a materialized section. An empty
   *  section is the ONLY way "nothing matches" shows now that an exhausted
   *  pool repeats instead of starving (D6), so the notice cannot lie. */
  private _publishFillNotices(plan: AutoQueueFillPlan, autoIds: string[]): void {
    queueWrapNotice.set(plan.wrapNotice)
    autoQueueEmptyNotice.set(autoIds.length === 0)
  }

  /** Snapshot of every store the fill plan reads — the thin-glue seam. The
   *  combined queue is derived from the SAME snapshot `q`, so `activeId` can
   *  never disagree with the userQueue/autoQueue the plan is built against. */
  private _planState(): AutoQueuePlanState {
    const q = get(queue)
    const combined = [...q.userQueue, ...q.autoQueue]
    const recentLimit = get(autoQueueRecentLimit)
    return {
      library: get(library),
      userQueue: q.userQueue,
      autoQueue: q.autoQueue,
      recentTrackIds: effectiveRecent(q.recentTrackIds, recentLimit),
      activeId: combined[q.activeIndex],
      // Where the audible occurrence sits RIGHT NOW: between an anchor move and
      // its post-load promotion it is still an AUTO row, and the ordered fill
      // must pin it there (see AutoQueuePlanState.activeAutoIndex).
      activeAutoIndex: q.activeIndex >= q.userQueue.length ? q.activeIndex - q.userQueue.length : -1,
      // The auto queue follows its OWN sort (2026-09-29 decoupling) — the
      // shared library sort is a view concern and never re-ranks the fill.
      // Random lives INSIDE this stack now (2026-11-01), so there is no
      // separate shuffle flag that could disagree with it.
      sort: get(autoQueueSort),
      recentLimit,
      filters: get(autoQueueFilters),
      meta: get(metadataCache),
    }
  }

  findTrack(trackId: string): Track | undefined {
    return get(library).find((t) => t.trackId === trackId)
  }

  /**
   * Single-write choke point for ANCHOR-PRESERVING queue edits — user-initiated
   * mutations that must not move the playing-track anchor. The mutation algebra
   * (section rewrites, OCCURRENCE re-anchor, `null` no-op, dev invariant
   * assert) lives in the pure `queueMutation` module; this method only binds it
   * to the store and persists.
   *
   * Scope boundary: anchor-CHANGING writes are a separate single-writer family
   * and must NOT route here — `advanceTo` (and the native re-adopt in
   * playbackManager) move the active id, so re-anchoring would target the
   * retired track; `removeFromUserQueue` anchors to position, not id (the id is
   * gone — `indexOf` fails by construction).
   */
  private _mutateQueue(mutate: (q: QueueState) => queueMutation.QueueMutation | null): void {
    queue.update((q) => {
      const updated = queueMutation.applyQueueMutation(q, mutate)
      if (updated === null) return q
      persistQueue('mutateQueue', updated)
      return updated
    })
  }

  /** Appends a NEW occurrence of a track to the end of the user queue (D2:
   *  duplicates are legal — pressing + twice queues the song twice). */
  addToUserQueue(trackId: string): void {
    this._mutateQueue((q) => queueMutation.addToUserQueue(q, trackId))
  }

  /**
   * "Play next" (press-driven insert, D2/step 2): adds a NEW user occurrence
   * right after the active row. It never relocates an existing copy — a copy
   * above the anchor is history, and moving it would rewrite the log.
   */
  playNext(trackId: string): void {
    this._mutateQueue((q) => queueMutation.playNext(q, trackId))
  }

  /** Bulk append in ONE write (album/artist menus, future multi-select). */
  addManyToUserQueue(trackIds: readonly string[]): void {
    this._mutateQueue((q) => queueMutation.addManyToUserQueue(q, trackIds))
  }

  /** Bulk insert after the active row, preserving the given order. */
  playNextMany(trackIds: readonly string[]): void {
    this._mutateQueue((q) => queueMutation.playNextMany(q, trackIds))
  }

  /**
   * A PRESS on a song outside the queue (D1): start THAT song. Drops the id's
   * auto occurrence(s), appends a new user occurrence at the tail, anchors it
   * and cools the previous audible row. No-op when the press IS the audible
   * row (the manager resumes/restarts it instead).
   *
   * Anchor-CHANGING write by design (the anchor moves to the appended row), so
   * it bypasses `_mutateQueue`'s preserve-the-audible-occurrence contract and
   * persists through the same choke point every other write uses.
   */
  selectTrack(trackId: string): void {
    let wrote = false
    queue.update((q) => {
      const updated = queueMutation.pressTrack(q, trackId)
      if (updated === null) return q
      persistQueue('selectTrack', updated)
      wrote = true
      return updated
    })
    // A press also puts the anchor ahead of the audio (the appended row is
    // loading) — a quick Next after it must advance, not re-load the press.
    if (wrote) {
      // A press is an explicit "play this now": it ENDS a hand-dragged tail
      // (2026-10-24d), so the fill re-derives from the pressed row's place in
      // the live filter+sort. A drag still outranks the order until then, and
      // a plain advance/Next never ends the intent.
      this.endHandOrder()
      pendingAdvanceTrackId.set(trackId)
    }
  }

  /** Moves the auto OCCURRENCE at `autoIndex` to the end of the user queue
   *  (promoting the in-window active occurrence is a plain promote). */
  promoteToUser(autoIndex: number): void {
    this._mutateQueue((q) => queueMutation.promoteToUser(q, autoIndex))
  }

  /**
   * Moves the auto OCCURRENCE at `autoIndex` to the slot right after the
   * active row. When that occurrence IS the active row, this degrades to a
   * plain promote — the playing track can only leave auto by being promoted.
   */
  promoteToUserNext(autoIndex: number): void {
    const q = get(queue)
    if (q.activeIndex === q.userQueue.length + autoIndex) {
      this.promoteActiveTrack()
      return
    }
    this._mutateQueue((q) => queueMutation.promoteToUserNext(q, autoIndex))
  }

  /** Row-scoped reorder: moves the user OCCURRENCE at `index` right after the
   *  active row. The row index is the ONLY reorder identity — an id names
   *  several rows once duplicates exist, so no id-taking reorder exists. */
  moveRowToNext(index: number): void {
    this._mutateQueue((q) => queueMutation.moveUserRowToNext(q, index))
  }

  /** Row-scoped reorder: moves the user OCCURRENCE at `index` to the end. */
  moveRowToEnd(index: number): void {
    this._mutateQueue((q) => queueMutation.moveUserRowToEnd(q, index))
  }

  /**
   * The Up-next header's SHUFFLE switch (2026-11-14). Turning it ON applies one
   * shuffle IMMEDIATELY — a switch whose only effect waits for the next loop
   * reads as broken — and turning it OFF stops future passes from reshuffling.
   *
   * OFF deliberately does NOT restore a pre-shuffle order: the user section is
   * a user-editable listening log, so a remembered snapshot would silently
   * discard every row added, removed or dragged while the shuffle was on. What
   * the user sees after pressing is the queue's real order.
   */
  toggleUserQueueShuffle(): void {
    const next = !get(userQueueShuffle)
    userQueueShuffle.set(next)
    if (next) this.shuffleUserQueue()
  }

  /**
   * ONE fresh shuffle of the rows still to come (the audible user row and the
   * played rows above it never move — `userQueueShuffle` owns the rule). The
   * anchor is unchanged by construction, so this is an anchor-PRESERVING edit:
   * it does not end a hand-dragged auto tail, it does not touch the anti-repeat
   * window, and it never needs a re-anchor hint. An inert press (fewer than two
   * movable rows) writes nothing.
   */
  shuffleUserQueue(): void {
    queue.update((q) => {
      const userQueue = planUserQueueShuffle(q.userQueue, q.activeIndex)
      if (userQueue === null) return q
      const updated: QueueState = { ...q, userQueue }
      persistQueue('shuffleUserQueue', updated)
      return updated
    })
  }

  /**
   * The repeat-all WRAP hook (2026-11-14): the pass just ended and playback has
   * re-entered at the top of the user queue. With the switch ON the new pass
   * starts in a fresh order, never with the song that just finished.
   *
   * The anchor is set to 0 IN THE SAME WRITE as the reorder, so no observer can
   * ever see an anchor naming a row the shuffle already moved. Returns whether
   * it wrote, so the caller skips its own redundant `activeIndex = 0` write.
   *
   * `justPlayedId` is the finished song (optional: a wrap driven by a manual
   * Next at the tail may have no current track on some degraded paths).
   */
  reshuffleForWrap(justPlayedId?: string | null): boolean {
    if (!get(userQueueShuffle)) return false
    let wrote = false
    queue.update((q) => {
      const userQueue = planWrapShuffle(q.userQueue, justPlayedId)
      if (userQueue === null) return q
      const updated: QueueState = { ...q, userQueue, activeIndex: 0 }
      persistQueue('reshuffleForWrap', updated)
      wrote = true
      return updated
    })
    return wrote
  }

  /**
   * Promotes the active track out of the auto queue — the post-load success
   * path. Appends a NEW user occurrence at the boundary (D5) and slices the
   * auto tail after the promoted row; an older user copy of the same id stays
   * where it is as history. No-op (null, no write) when the active occurrence
   * isn't in auto.
   */
  promoteActiveTrack(): void {
    this._mutateQueue((q) => queueMutation.promoteActiveTrack(q))
  }

  /**
   * Marks a track as recently heard/skipped — the single write path for the
   * anti-repeat window. Callers that can fold the mark into the same update as
   * an index change should prefer `advanceTo` over this (one saveQueue, one
   * native queue-sync per transition).
   */
  markRecent(trackId: string): void {
    queue.update((q) => {
      const updated = { ...q, recentTrackIds: inscribeRecent(q.recentTrackIds, trackId, RECENT_LIMIT_MAX) }
      persistQueue('markRecent', updated)
      return updated
    })
  }

  /**
   * Sets the active index and optionally marks the leaving track in the same
   * queue update. `markRecentId` should be the track that held the active slot
   * before the jump (ended, skipped, or jumped away from) — or undefined when
   * the active track stays (loop-one restart, plain index fixes).
   */
  advanceTo(index: number, markRecentId?: string): void {
    queue.update((q) => {
      const updated = {
        ...q,
        activeIndex: index,
        recentTrackIds: markRecentId ? inscribeRecent(q.recentTrackIds, markRecentId, RECENT_LIMIT_MAX) : q.recentTrackIds,
      }
      persistQueue('advanceTo', updated)
      return updated
    })
    // D10: the anchor is now ahead of the audio until this row's load lands.
    // The fact is validated against the anchor at read time, so any other
    // anchor write silently invalidates it.
    pendingAdvanceTrackId.set(this.getCombinedQueue()[index] ?? null)
  }

  /**
   * Drops the anti-repeat window entirely. Used by explicit bulk replay flows
   * (Play All) — the user's overt "play this now" supersedes recency memory.
   */
  resetRecentWindow(): void {
    queue.update((q) => {
      if (q.recentTrackIds.length === 0) return q
      const updated = { ...q, recentTrackIds: [] }
      persistQueue('resetRecentWindow', updated)
      return updated
    })
  }

  /**
   * "Not now": removes the auto OCCURRENCE at `autoIndex` and cools it down so the next fill
   * doesn't immediately re-suggest it (replenish excludes the window; only a
   * short pool admits it back). When the target IS the in-window active row,
   * this degrades to a plain promote — the playing track can only leave the
   * auto side by being promoted up. The recency mark folds into the same write
   * (single saveQueue per mutation).
   */
  removeFromAutoQueue(autoIndex: number): void {
    const q = get(queue)
    if (autoIndex < 0 || autoIndex >= q.autoQueue.length) return
    if (q.activeIndex === q.userQueue.length + autoIndex) {
      this.promoteActiveTrack()
      return
    }
    this._mutateQueue((q) => queueMutation.removeFromAutoQueue(q, autoIndex))
  }

  /**
   * Removes a user-queue row; the removed track cools down too, so it can't
   * instantly re-enter through auto-fill (removal intent is "not now").
   * DELIBERATE DEVIATION from the `_mutateQueue` re-anchor rule: removal
   * anchors to POSITION, not the id — the id may be gone (removing the active
   * row), so `indexOf` would fail by construction. Semantics live in the pure
   * `queueMutation.removeFromUserQueue` (2.4 option b: removing the active row
   * keeps the index so the highlight slides to the next playable row).
   * Returns the removed track id (undefined for an out-of-range no-op) so the
   * caller can react when the PLAYING row was removed (2.7: skip now, both
   * platforms).
   */
  removeFromUserQueue(index: number): string | undefined {
    const removedId = get(queue).userQueue[index]
    queue.update((q) => {
      const updated = queueMutation.removeFromUserQueue(q, index)
      if (updated === null) return q
      persistQueue('removeFromUserQueue', updated)
      return updated
    })
    return removedId
  }

  /**
   * Replaces the user queue with `trackIds` (multi-select "Set as user
   * queue"). The `playAll` validation boundary applies verbatim (D12/G4):
   * unknown ids are dropped and reported, a deferred library load writes
   * nothing, and an empty resolution leaves the queue untouched. The anchor
   * rule differs from `playAll` on purpose — this is an EDIT, not a replay, so
   * the loaded track survives (at the top, when it is not in the selection)
   * and the anti-repeat window is kept. The suggestion tail keeps its rows
   * except copies of the songs just queued explicitly; the next replenish
   * brings it back to the target length.
   */
  replaceUserQueue(trackIds: readonly string[]): BulkImportReport {
    const known = (id: string) => this.findTrack(id) !== undefined
    const accepted = trackIds.filter(known)
    const dropped = trackIds.filter((id) => !known(id))
    if (dropped.length > 0 && get(navidromeLoadStatus).loading) {
      return { accepted: [], dropped: [...trackIds], deferred: true }
    }
    if (accepted.length === 0) return { accepted: [], dropped, deferred: false }
    const keepId = get(playbackState) === 'stopped' ? undefined : get(currentTrack)?.trackId
    const updated = queueMutation.replaceUserQueue(get(queue), accepted, keepId)
    if (updated === null) return { accepted: [], dropped, deferred: false }
    queue.set(updated)
    persistQueue('replaceUserQueue', updated)
    this.endHandOrder()
    return { accepted, dropped, deferred: false }
  }

  /**
   * Removes several rows in ONE write (multi-select). Indices are section-local
   * and belong to the CURRENT queue — the caller resolves entry ids first. The
   * pure reducer owns the position anchor rule and the cool-down.
   */
  removeRows(userIndices: readonly number[], autoIndices: readonly number[]): void {
    queue.update((q) => {
      const updated = queueMutation.removeRows(q, userIndices, autoIndices)
      if (updated === null) return q
      persistQueue('removeRows', updated)
      return updated
    })
  }

  /** Bulk promote (multi-select): auto occurrences → appended user rows. */
  promoteManyToUser(autoIndices: readonly number[]): void {
    this._mutateQueue((q) => queueMutation.promoteManyToUser(q, autoIndices))
  }

  /** "Convert up to here": the suggestion prefix through `autoIndex` becomes
   *  user rows, in order, with the rest of the tail left as suggestions.
   *  Anchor-preserving via `_mutateQueue` (the combined order is unchanged). */
  convertAutoUpTo(autoIndex: number): void {
    this._mutateQueue((q) => queueMutation.convertAutoUpTo(q, autoIndex))
  }

  /**
   * The auto queue LENGTH setting changed (2026-11-04). Shrinking TRIMS the
   * tail in one write but never below the audible row — deleting the playing
   * row from the queue would strand the anchor; growing replenishes to the new
   * target. Not a rule change: the anti-repeat window and the hand order are
   * untouched (a filled tail that violates the hand order is retired by the
   * next replenish on its own).
   */
  resizeAutoQueue(): void {
    if (get(autoQueueEnabled) === false) return
    const target = this._targetLength()
    const q = get(queue)
    const activeAuto = q.activeIndex >= q.userQueue.length ? q.activeIndex - q.userQueue.length : -1
    const keep = Math.min(q.autoQueue.length, Math.max(target, activeAuto + 1))
    if (keep < q.autoQueue.length) {
      queue.update((live) => {
        const cut = Math.min(live.autoQueue.length, keep)
        if (cut >= live.autoQueue.length) return live
        const updated: QueueState = { ...live, autoQueue: live.autoQueue.slice(0, cut) }
        persistQueue('resizeAutoQueue', updated)
        return updated
      })
      return
    }
    this.replenishAutoQueue()
  }

  /**
   * Empties the queue down to the actively playing track (kept at user[0]).
   * The anti-repeat window is deliberately PRESERVED — a clear is an explicit
   * queue edit, not a "just heard it" event (asymmetric by intent vs. the
   * Play All flows, which reset the window).
   */
  clearQueue(): void {
    // No explicit intent reset: the emptied auto tail can no longer honour a
    // hand order, and the next fill retires it (`resolveHandOrder`).
    this._mutateQueue((q) => queueMutation.clearQueue(q))
  }

  /** Removes user-queue rows above the active row (the played pile). */
  clearUserAboveActive(): void {
    this._mutateQueue((q) => queueMutation.clearUserAboveActive(q))
  }

  /** Removes user-queue rows below the active row (everything queued after). */
  clearUserBelowActive(): void {
    this._mutateQueue((q) => queueMutation.clearUserBelowActive(q))
  }

  /**
   * Drag-and-drop resolution (2026-09-12; occurrence identity 2026-10-21): the
   * dragged row is an OCCURRENCE (`queueEntryId`) and the plan is computed from the drag-time sections (what the user
   * saw) then reconciled against the CURRENT store — never a verbatim write
   * of the drag-start snapshot. Writing the preview arrays back (the removed
   * pre-reconcile path) let any mutation landing mid-drag (natural advance,
   * promotion, fill re-rank) be overwritten by the stale order, and the stale
   * preloaded row played next. Anchor-preserving via `_mutateQueue`.
   */
  applyDragDrop(draggedEntryId: string, targetCombinedIndex: number, dragStartUser: string[], dragStartAuto: string[]): void {
    const before = get(queue).autoQueue
    this._mutateQueue((q) => queueMutation.applyDragDrop(q, draggedEntryId, targetCombinedIndex, dragStartUser, dragStartAuto))
    const after = get(queue).autoQueue
    // A drop that changed the auto section captures a hand-ordered tail: the
    // sequence it asserts (the tail the drop left) and the rule it was made
    // under. A drag that only touched the user section leaves the intent alone.
    if (!sameIds(before, after)) {
      const { filters, sort, recentLimit } = this._planState()
      this._handOrder = { tail: [...after], rule: handOrderRule({ filters, sort, recentLimit }) }
    }
  }

  /**
   * Full replacement for the Play All flows (album, artist, and — once it
   * lands — a server playlist import): the user queue becomes the RESOLVED
   * ids, the auto queue is cleared, and the active index points at the first
   * row. Deliberately NOT routed through `_mutateQueue`'s id re-anchor — the
   * previous active track is replaced wholesale, so the intended active id is
   * the new first row, not a survivor. Also resets the recency window:
   * explicit bulk replay supersedes anti-repeat memory.
   *
   * D12 / G4 — the import boundary is VALIDATED, never trusted:
   *  - order and duplicates are preserved verbatim (the queue is a log of
   *    occurrences, so a playlist that repeats a song is representable);
   *  - ids the library does not know are DROPPED from the queue and returned
   *    in the report, never silently queued (an unknown row used to strand the
   *    anchor on an unresolvable id);
   *  - nothing resolves → NO write at all. The queue and playback are left
   *    exactly as they were, and the caller gets an empty `accepted` list plus
   *    the dropped ids to show (never `activeIndex: 0` on an empty queue);
   *  - while the library is still loading, an unresolved id may simply not be
   *    loaded yet, so the whole import is DEFERRED (no write) instead of
   *    dropping rows the user can see in the source.
   */
  playAll(trackIds: string[]): BulkImportReport {
    const known = (id: string) => this.findTrack(id) !== undefined
    const accepted = trackIds.filter(known)
    const dropped = trackIds.filter((id) => !known(id))
    if (dropped.length > 0 && get(navidromeLoadStatus).loading) {
      return { accepted: [], dropped: [...trackIds], deferred: true }
    }
    if (accepted.length === 0) {
      return { accepted: [], dropped, deferred: false }
    }
    // No explicit intent reset: the replacement empties the auto tail, so the
    // next fill retires the intent (`resolveHandOrder`).
    const updated: QueueState = { ...get(queue), userQueue: accepted, autoQueue: [], activeIndex: 0 }
    queue.set(updated)
    persistQueue('playAll', updated)
    this.resetRecentWindow()
    return { accepted, dropped, deferred: false }
  }

  advanceQueue(): Track | null {
    const q = get(queue)
    const combined = this.getCombinedQueue()
    const playingId = get(currentTrack)?.trackId
    const currentId = q.activeIndex >= 0 && q.activeIndex < combined.length ? combined[q.activeIndex] : undefined
    const nextIndex = queueMutation.advanceTargetIndex(q, combined, playingId, get(pendingAdvanceTrackId))
    // The track leaving the active slot: normally `currentId` (the ended
    // track); after an active-row removal it's the removed PLAYING track
    // (already inscribed by the removal — re-inscribing is idempotent). Never
    // the next row: pre-marking it would cool it down before it plays.
    const leavingId = (playingId ?? currentId) ?? undefined
    if (nextIndex >= 0 && nextIndex < combined.length) {
      this.advanceTo(nextIndex, leavingId)
      this.replenishAutoQueue()
      return this.findTrack(combined[nextIndex]) ?? null
    }

    // Queue end reached: try to refill past the end. The heard track leaves the
    // active slot either way, so its mark folds into the advance write when a
    // refill exists; when nothing follows, mark it standalone (the caller may
    // wrap or stop) — it must enter the window even if playback halts here.
    this.replenishAutoQueue()
    const updatedCombined = this.getCombinedQueue()
    if (nextIndex >= 0 && nextIndex < updatedCombined.length) {
      this.advanceTo(nextIndex, leavingId)
      return this.findTrack(updatedCombined[nextIndex]) ?? null
    }

    if (currentId) this.markRecent(currentId)
    return null
  }

  /**
   * Replenishes the auto queue (keepAuto): the plan keeps the still-matching
   * queued prefix, fills up to MAX from its tiers, and reports the wrap hint.
   * The two no-op guards (queue already full; nothing addable and nothing
   * dropped) skip the Dexie write — the wrap hint is false for an empty pool,
   * so the old explicit resets in those guards are subsumed by plan.wrapNotice.
   */
  replenishAutoQueue(): void {
    // D9 gate: with the auto queue OFF the suggestion source is empty by
    // definition — no fill, no rebuild, and never the "nothing matches"
    // warning (that warning means the FILTERS are empty, which is a different
    // fact). The section is already empty, so there is nothing to write.
    if (get(autoQueueEnabled) === false) {
      autoQueueEmptyNotice.set(false)
      return
    }
    const state = this._planState()
    // Retirement happens HERE, at the one place the intent is read: an intent
    // the live state cannot honour (rule changed, tail replaced or emptied, a
    // row the drop never placed) is dropped for good, so no rebuild path has to
    // remember to clear it.
    if (this._handOrder && !resolveHandOrder(this._handOrder, state)) this._handOrder = null
    const target = this._targetLength()
    const plan = planAutoQueueFill(state, target, {
      keepAuto: true,
      handOrder: this._handOrder,
      ...this._fillAvailability(),
    })
    const autoIds = this._materializeAuto(plan, target)
    this._publishFillNotices(plan, autoIds)
    // A fill that changes nothing (full section, no drop, no repeat) skips the
    // Dexie write. Compared by CONTENT: the repeat pass makes a same-length
    // section non-identical, and the old length-only guard would have skipped
    // exactly those writes.
    if (sameIds(autoIds, state.autoQueue)) return
    queue.update((q) => {
      const updated = { ...q, autoQueue: autoIds }
      // Fill provenance (2026-09-27): mirror the plan's tier membership for
      // the HUD Copy dump. Inside the store update so the map always matches
      // the WRITTEN queue, never a racy pre-update snapshot. The plan's tier
      // arrays cover every candidate; only the SLICED fillIds land here, and
      // syncFillProvenance keeps kept-prefix rows on their older tier.
      syncFillProvenance(updated.autoQueue, plan.tiers)
      persistQueue('replenishAutoQueue', updated)
      return updated
    })
  }

  /**
   * D7 — a filter/sort edit is a FRESH CONTEXT, not a patch on the old tail.
   * ONE queue write that:
   *   1. promotes the audible AUTO occurrence (so the rewrite cannot move the
   *      anchor off the song playing) — the same reducer the post-load path
   *      uses, so the cooled consumed prefix matches by construction;
   *   2. clears the anti-repeat window: a fresh context may re-suggest what
   *      was just played (the deliberate, user-visible consequence);
   *   3. discards the kept prefix and rebuilds the pool (`keepAuto: false`) —
   *      the kept-prefix patch is the G1/G2 mechanism, so it has no meaning
   *      once the rule changed;
   *   4. rotates the rebuilt order after the anchor, which is now the promoted
   *      user row (`planAutoQueueFill` rotates after the user tail).
   *
   * This is the structural close for G1/G2: after the promotion the anchor
   * names a USER row, and the fill below only ever writes `autoQueue`.
   */
  rebuildForFreshContext(): void {
    // D9 gate: with the auto queue off there is no suggestion context to
    // rebuild. Turning it back on runs this very method (the off→on edge IS a
    // fresh context), so the reset cannot be skipped by the gate.
    if (get(autoQueueEnabled) === false) {
      autoQueueEmptyNotice.set(false)
      return
    }
    // A rule change supersedes a hand-ordered tail: the new order wins, and the
    // intent is void by construction (its rule no longer matches) — the next
    // replenish retires it, and this rebuild passes no intent at all.
    queue.update((live) => {
      const promoted = queueMutation.applyQueueMutation(live, (q) => queueMutation.promoteActiveTrack(q))
      const base: QueueState = { ...(promoted ?? live), recentTrackIds: [] }
      const combined = [...base.userQueue, ...base.autoQueue]
      const state: AutoQueuePlanState = {
        library: get(library),
        userQueue: base.userQueue,
        autoQueue: base.autoQueue,
        recentTrackIds: [],
        activeId: combined[base.activeIndex],
        activeAutoIndex: base.activeIndex >= base.userQueue.length ? base.activeIndex - base.userQueue.length : -1,
        sort: get(autoQueueSort),
        recentLimit: get(autoQueueRecentLimit),
        filters: get(autoQueueFilters),
        meta: get(metadataCache),
      }
      const target = this._targetLength()
      const plan = planAutoQueueFill(state, target, { keepAuto: false, ...this._fillAvailability() })
      const autoIds = this._materializeAuto(plan, target)
      this._publishFillNotices(plan, autoIds)
      const updated: QueueState = { ...base, autoQueue: autoIds }
      syncFillProvenance(updated.autoQueue, plan.tiers)
      persistQueue('rebuildForFreshContext', updated)
      return updated
    })
  }

  /**
   * The QUEUE VIEW's refresh button (2026-11-01): the user asked for this
   * exact tail again. Identical to what a random toggle does — re-derive the
   * tail from the anchor under the CURRENT rule (a fresh sampled order under
   * random, the continuing ordered pool otherwise) without resetting the
   * anti-repeat window. Not a rule change, so it never goes through
   * `rebuildForFreshContext`.
   */
  refreshAutoQueue(): void {
    this.rebuildAutoQueue()
  }

  /** Rebuilds the whole auto queue (keepAuto: false — a random toggle or the
   *  refresh button).
   *  The fill ALWAYS continues from the anchor (the last user-queue entry —
   *  the point playback is headed from) in the new order, so an explicit
   *  sort change keeps the current position and fills the upcoming songs
   *  exactly as a fresh library view would order them.
   *
   *  NOT a rule change (D7): shuffle reorders the same rule set, so it must
   *  not reset the anti-repeat window. Rule changes go through
   *  `rebuildForFreshContext`. */
  rebuildAutoQueue(): void {
    // D9 gate: an off auto queue has no tail to reorder, and turning shuffle
    // on/off must not resurrect one.
    if (get(autoQueueEnabled) === false) {
      autoQueueEmptyNotice.set(false)
      return
    }
    // A shuffle toggle replaces the tail wholesale (and changes the rule's
    // shuffle bit), so no hand order can survive; the next replenish retires it.
    const state = this._planState()
    const target = this._targetLength()
    const plan = planAutoQueueFill(state, target, { keepAuto: false, ...this._fillAvailability() })
    const autoIds = this._materializeAuto(plan, target)
    this._publishFillNotices(plan, autoIds)

    queue.update((q) => {
      const updated = { ...q, autoQueue: autoIds }
      syncFillProvenance(updated.autoQueue, plan.tiers)
      persistQueue('rebuildAutoQueue', updated)
      return updated
    })
  }

  /**
   * D9 — the auto queue's on/off switch. OFF is defined as the direct form of
   * "the filter matches nothing" (D8), so it must behave identically: the auto
   * section disappears in ONE write and nothing refills it.
   *
   * Turning OFF promotes the audible auto occurrence first, exactly like the
   * fresh-context rewrite: the song that is playing must stay queued as a USER
   * row, otherwise clearing the section would delete the audible row from the
   * queue and leave the anchor pointing past the user section. Turning ON is a
   * fresh context (D7): rebuild from the live rule and reset the anti-repeat
   * window, so the source starts clean instead of resuming a stale tail.
   */
  setAutoQueueEnabled(enabled: boolean): void {
    if (get(autoQueueEnabled) === enabled) return
    autoQueueEnabled.set(enabled)
    this.endHandOrder()
    if (!enabled) {
      queue.update((q) => {
        const promoted = queueMutation.promoteActiveTrack(q)
        const base = promoted
          ? queueMutation.applyQueueMutation(q, () => promoted) ?? q
          : q
        if (base.autoQueue.length === 0) return q
        const updated: QueueState = { ...base, autoQueue: [] }
        persistQueue('setAutoQueueEnabled', updated)
        return updated
      })
      queueWrapNotice.set(false)
      autoQueueEmptyNotice.set(false)
      return
    }
    this.rebuildForFreshContext()
  }

}

export const queueManager = new QueueManager()