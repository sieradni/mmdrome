<script lang="ts">
  import { onMount, tick } from 'svelte'
  import { get } from 'svelte/store'
  import { library, metadataCache, currentTrack, navidromeConnection, navidromeLoadStatus } from '../stores/appState'
  import { clearSelection, selection, syncSelectionOrder } from '../stores/selectionStore'
  import SelectionBar from '../components/SelectionBar.svelte'
  import { restoreViewState } from '../lib/viewState'
  import { libraryFilters, clearAllLibraryFilters } from '../lib/libraryFilters'
  import { matchesFilterRuleSet, filterRuleSetActive } from '../lib/filterCore'
  import { sortWithTiers, trackSortCmp } from '../lib/sortCore'
  import { parseSearchQuery, rankTrackMatch } from '../lib/searchCore'
  import {
    ESTIMATED_ROW_H,
    computeWindow,
    endOffsetPx,
    scrollTopForIndex,
    startOffsetPx,
  } from '../lib/virtualWindow'
  import { createScrollWindow, firstRowMeasure } from '../lib/scrollWindow'
  import type { Track } from '../stores/appState'
  import TrackDetailsModal from '../components/TrackDetailsModal.svelte'
  import TrackRow from '../components/TrackRow.svelte'
  import FilterSortBar from '../components/FilterSortBar.svelte'
  import JumpToCurrentButton from '../components/JumpToCurrentButton.svelte'
  import ScrollTopButton from '../components/ScrollTopButton.svelte'
  import { offlineAvailableIds } from '../stores/offlineDownloads'
  import { deriveLibraryEmptyState } from '../lib/libraryEmptyState'

  let { searchQuery = '' }: { searchQuery?: string } = $props()

  const viewName = 'songs'

  let detailsTrack: Track | null = $state(null)

  let emptyState = $derived(deriveLibraryEmptyState({
    libraryEmpty: $library.length === 0,
    loading: $navidromeConnection.checking || $navidromeLoadStatus.loading,
    connected: $navidromeConnection.connected,
    cached: $navidromeLoadStatus.cached,
    cancelled: $navidromeLoadStatus.cancelled,
    error: $navidromeConnection.error ?? $navidromeLoadStatus.error,
    failure: $navidromeConnection.failure ?? $navidromeLoadStatus.failure,
  }))

  let listContainer = $state<HTMLDivElement | null>(null)

  // ── Filter / sort / search (unchanged semantics) ────────────────────

  function getMeta(trackId: string) {
    return $metadataCache.get(trackId)
  }

  function getRating(trackId: string): number {
    return getMeta(trackId)?.rating ?? 0
  }

  function getLoved(trackId: string): boolean {
    return getMeta(trackId)?.loved ?? false
  }

  /** The active query's tokens — empty when not searching (plain render). */
  let searchTokens = $derived(parseSearchQuery(searchQuery))

  let processed = $derived.by(() => {
    const f = $libraryFilters
    let list = $library
    const tokens = searchTokens
    if (tokens.length > 0) {
      // Relevance order while searching (rank 0 = no match). Array.sort is
      // stable, so score ties keep library order; an active shared sort
      // below overrides the relevance order by re-sorting afterward.
      const scored = list
        .map((t) => ({ t, rank: rankTrackMatch(t, tokens, getMeta(t.trackId)?.searchText) }))
        .filter((s) => s.rank > 0)
      scored.sort((a, b) => b.rank - a.rank)
      list = scored.map((s) => s.t)
    }
    // The SHARED rule-set predicate (filterCore): rating range, loved switch
    // and every elemental AND clause. The same function decides the queue
    // fill and album/artist groups, so a filter can never mean two things.
    list = list.filter((t) => matchesFilterRuleSet(t, f, {
      ratingOf: getRating,
      lovedOf: getLoved,
      offlineOf: (id) => $offlineAvailableIds.has(id),
    }))
    // The shared two-tier comparator (sortCore) — the ONE sort implementation
    // this list and the auto-queue rank map both use. Random is a SEEDED order
    // (per-id hash), so a store write never reshuffles the list underneath the
    // user; "New random order" is the only thing that re-rolls it.
    return sortWithTiers(list, {
      sort: f.sort,
      cmp: (key, a, b) => trackSortCmp(key, a, b, { ratingOf: getRating, lovedOf: getLoved }),
      idOf: (t) => t.trackId,
    })
  })

  /**
   * The selection's DOMAIN is exactly what the user sees (search + filters +
   * sort), so a Shift range never reaches a hidden row and "Select all" cannot
   * silently queue songs the view is filtering out. The store prunes keys that
   * leave this order on its own.
   */
  const libraryOrder = $derived(processed.map((t) => t.trackId))
  $effect(() => {
    syncSelectionOrder('library', libraryOrder)
  })

  let currentIndex = $derived(
    $currentTrack ? processed.findIndex((t) => t.trackId === $currentTrack.trackId) : -1
  )
  let canJumpToCurrent = $derived(currentIndex >= 0)

  // ── Virtual window (2026-09-28) ─────────────────────────────────────
  // Replaces the grow-only CHUNK/limit + IntersectionObserver sentinel: a row
  // exists in the DOM if and only if its index is inside `win`. The window is
  // re-derived on every throttled scroll frame and on content/viewport
  // changes; the spacers keep the scroll height at the FULL list height at
  // all times, so restore is a plain scrollTop write and there is no
  // restore-before-sentinel ordering problem. The pure math lives in
  // virtualWindow.ts (unit-pinned); this view is the thin adapter.
  let win = $state<{ start: number; end: number }>({ start: 0, end: 0 })
  let rowH = $state(ESTIMATED_ROW_H)

  let visibleRows = $derived(processed.slice(win.start, win.end))
  let topPad = $derived(startOffsetPx(win.start, rowH))
  let bottomPad = $derived(endOffsetPx(processed.length, win.end, rowH))

  // The engine (throttled scroll + trailing derive, view-state save,
  // consume-once restore, ResizeObserver re-derive) lives in the shared
  // `scrollWindow.ts`; this view keeps the reactive holders, the derived
  // slice/pads, and the pure compute. The accessor arrows hand the machine
  // REAL signal access — reads/writes compile at THIS call site — so no
  // runes are imported in the machine or here.
  const machine = createScrollWindow<{ start: number; end: number }>({
    getTotal: () => processed.length,
    getViewport: () => listContainer,
    getWindow: () => win,
    setWindow: (w) => {
      win = w
    },
    getRowH: () => rowH,
    setRowH: (h) => {
      rowH = h
    },
    compute: ({ total, scrollTop, viewportH, rowH: h }) => computeWindow({ total, scrollTop, viewportH, rowH: h }),
    measure: firstRowMeasure('[data-track-id]'),
    viewKey: viewName,
    scrollTopField: 'scrollTop',
  })

  // Re-derive on content changes (library load, filter/sort/search edits —
  // the list identity changes with none of the scroll signals), consume the
  // restore once the list has content, and own the ResizeObserver lifecycle
  // (rotation, keyboard). Reads only `processed` + `listContainer`; the
  // writes (win/rowH) are not read here, so the effect cannot self-trigger.
  $effect(() => {
    void processed
    void listContainer
    machine.deriveNow()
    machine.restoreIfReady()
    return machine.observeResize()
  })

  // Restore arm: the saved scrollTop lands exactly because the scroll height
  // is ALWAYS the full list (spacers sized for every row) — set once real
  // content exists. The legacy `limit` field in old persisted state is
  // simply ignored.
  onMount(() => {
    const saved = restoreViewState<{ scrollTop: number }>(viewName)
    if (saved?.scrollTop) machine.armRestore(saved.scrollTop)
    // A queue selection is occurrence-keyed and meaningless here; the surfaces
    // never share one selection flag (see selectionStore).
    if (get(selection).surface === 'queue') clearSelection()
  })

  // ── Jump-to-current ──────────────────────────────────────────────────
  // Under the window model the jump IS a scrollTop write (scrollTopForIndex
  // centers the row; the scroll event derives the window around it). The
  // pending effect then smooth-centers the now-rendered row — the same
  // polish as before, minus the limit-growth pre-step (there is no limit;
  // the row renders by derivation).
  function jumpToCurrent() {
    if (currentIndex < 0) return
    const el = listContainer
    if (!el) return
    el.scrollTop = scrollTopForIndex(currentIndex, el.clientHeight, rowH)
    machine.deriveNow()
    jumpScrollPending = true
  }

  let jumpScrollPending = $state(false)

  $effect(() => {
    if (!jumpScrollPending) return
    const id = $currentTrack?.trackId
    if (!id) {
      jumpScrollPending = false
      return
    }
    tick().then(() => {
      requestAnimationFrame(() => {
        const el = listContainer?.querySelector(`[data-track-id="${CSS.escape(id)}"]`)
        if (el) el.scrollIntoView({ behavior: 'smooth', block: 'center' })
        jumpScrollPending = false
      })
    })
  })
</script>

<div class="relative flex h-full flex-col">
  <FilterSortBar />
  <JumpToCurrentButton show={canJumpToCurrent} onclick={jumpToCurrent} />
  <ScrollTopButton target={listContainer} posClass={canJumpToCurrent ? 'bottom-20 right-4' : 'bottom-5 right-4'} />

  <!-- Selection bar floats over the list (the list keeps its pb-24 clearance),
       so the shelf of batch verbs never covers the last row or the mini player. -->
  {#if $selection.mode && $selection.surface === 'library'}
    <SelectionBar variant="library" class="absolute inset-x-3 bottom-2 z-20 shadow-2xl" />
  {/if}

  <div bind:this={listContainer} class="flex-1 overflow-y-auto overflow-anchor-none pb-24" onscroll={machine.onScroll}>
    <div class="px-4 pt-2 pb-1">
      <!-- Virtual window: two estimated spacers + the rendered slice. The
           spacer sum is always ≈ full-list height, so the scrollbar is
           honest at every position and restore is a plain scrollTop write. -->
      <div style="height:{topPad}px" aria-hidden="true"></div>
      {#each visibleRows as track (track.trackId)}
        <TrackRow {track} showAlbum={false} windowed playing={track.trackId === $currentTrack?.trackId} ondetails={() => detailsTrack = track} highlightTokens={searchTokens} />
      {/each}
      <div style="height:{bottomPad}px" aria-hidden="true"></div>

      <div class="py-6 text-center">
        {#if emptyState.kind === 'loading'}
          <p role="status" class="text-sm text-muted">Loading library…</p>
        {:else if emptyState.kind === 'cancelled'}
          <p role="status" class="text-sm text-muted">{emptyState.label}</p>
        {:else if emptyState.kind === 'source-error'}
          <p role="status" class="text-sm text-muted">{emptyState.label}</p>
        {:else if emptyState.kind === 'empty'}
          <p class="text-sm text-muted">Your library is empty. Scan your music to get started.</p>
        {:else if processed.length === 0}
          <p role="status" class="text-sm text-muted">No songs match the current filters</p>
          {#if filterRuleSetActive($libraryFilters)}
            <button type="button" onclick={clearAllLibraryFilters} class="btn-secondary btn-md mt-3">Clear filters</button>
          {/if}
        {:else}
          <p class="text-sm text-muted">{processed.length} {processed.length === 1 ? 'track' : 'tracks'}</p>
        {/if}
      </div>
    </div>
  </div>
</div>

{#if detailsTrack}
  <TrackDetailsModal track={detailsTrack} onclose={() => detailsTrack = null} />
{/if}
