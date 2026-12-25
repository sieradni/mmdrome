<script lang="ts">
  import { onMount, tick } from 'svelte'
  import { library, metadataCache, autoQueueScope, currentTrack } from '../stores/appState'
  import { restoreViewState } from '../lib/viewState'
  import { navigate } from '../lib/navigation'
  import { ESTIMATED_ROW_H, computeWindow, endOffsetPx, scrollTopForIndex, startOffsetPx } from '../lib/virtualWindow'
  import { computeGridWindow, endGapPx, gridCellCssPx, measureGridRowPx, scrollTopForCell, startGapPx, syncGridCols } from '../lib/gridWindow'
  import { createScrollWindow, firstRowMeasure } from '../lib/scrollWindow'
  import { libraryFilters, applyFilterSort, makeGroupAggregates } from '../lib/libraryFilters'
  import { offlineAvailableIds } from '../stores/offlineDownloads'
  import { parseSearchQuery, fieldsMatchQuery, trackMatchesQuery, highlightSegments, type HighlightSegment } from '../lib/searchCore'
  import { foldMapForSearch } from '../lib/matchNormalize'
  import { albumKeyOf, describeAlbum, groupAlbums } from '../lib/albumCore'
  import LibraryDetailHeader from '../components/LibraryDetailHeader.svelte'
  import LibraryEmptyState from '../components/LibraryEmptyState.svelte'

  import { playbackManager } from '../lib/playbackManager'
  import { queueManager } from '../lib/queueManager'
  import type { Track } from '../stores/appState'
  import TrackDetailsModal from '../components/TrackDetailsModal.svelte'
  import LazyThumb from '../components/LazyThumb.svelte'
  import TrackRow from '../components/TrackRow.svelte'
  import FilterSortBar from '../components/FilterSortBar.svelte'
  import JumpToCurrentButton from '../components/JumpToCurrentButton.svelte'
  import ScrollTopButton from '../components/ScrollTopButton.svelte'
  import { contextMenuTrigger } from '../lib/contextMenuTrigger'
  import { openContextMenu } from '../lib/contextMenuStore'
  import { selection, syncSelectionOrder } from '../stores/selectionStore'
  import SelectionBar from '../components/SelectionBar.svelte'

  /** `openKey` is the `albumCore` key of the open album; navigation owns it. */
  let { searchQuery = '', openKey }: { searchQuery?: string; openKey?: string } = $props()

  /** The active query's tokens — empty when not searching (plain render). */
  let searchTokens = $derived(parseSearchQuery(searchQuery))

  /** Best-effort highlight segments for a group field (verify-gated — never wrong). */
  function fieldSegs(text: string): HighlightSegment[] {
    const { folded, mapStart, mapEnd } = foldMapForSearch(text)
    return highlightSegments(text, folded, searchTokens, mapStart, mapEnd)
  }

  const viewName = 'albums'

  let selectedKey = $derived(openKey ?? null)
  let detailsTrack: Track | null = $state(null)

  type AlbumGroup = {
    key: string
    album: string
    artist: string
    tracks: Track[]
    thumbnailTrackId: string
    rating: number
    avgRating: number
    lovedCount: number
    year: number | null
    length: number
    latestAdded: number
  }

  function getRating(trackId: string): number {
    return $metadataCache.get(trackId)?.rating ?? 0
  }

  function getLoved(trackId: string): boolean {
    return $metadataCache.get(trackId)?.loved ?? false
  }

  let albums = $derived(groupAlbums($library))

  let albumGroups = $derived.by(() => {
    const tokens = searchTokens
    // Group fields OR any contained track matches: searching a song title
    // surfaces the album holding it.
    const matching = tokens.length === 0 ? albums : albums.filter(
      (g) =>
        fieldsMatchQuery([g.album, g.artist], tokens) ||
        g.tracks.some((t) => trackMatchesQuery(t, tokens, $metadataCache.get(t.trackId)?.searchText)),
    )
    return matching.map((g): AlbumGroup => {
      let bestTrack = g.tracks[0]
      let bestRating = -1
      for (const t of g.tracks) {
        const r = getRating(t.trackId)
        if (r > bestRating) { bestRating = r; bestTrack = t }
      }
      return { ...g, thumbnailTrackId: bestTrack.trackId, rating: bestRating, ...makeGroupAggregates(g.tracks, getRating, getLoved, g.key) }
    })
  })

  let visibleGroups = $derived(applyFilterSort(albumGroups, $libraryFilters, getRating, getLoved, (id) => $offlineAvailableIds.has(id)))

  // Virtual grid window (2026-09-28; the SongsView model applied to the grid):
  // a CELL exists iff its index is inside `gridWin` — no growth sentinel, no
  // grow-only memory. Cuts are ROW-exact (gridWindow.ts) so the model agrees
  // with the CSS grid; row spacers keep the scroll height at the full grid
  // height, so restore is a plain scrollTop write and the old
  // restore-before-sentinel ordering is structurally gone.
  let gridWin = $state({ startCell: 0, endCell: 0, startRow: 0, endRow: 0 })
  let gridRowPx = $state(260)
  let gridCols = $state(2)
  /** The scroller's CSS width — the grid is full-width with `px-4`/`gap-4`, so
   *  one cell is `gridCellCssPx` (gridWindow.ts). Seeded from the viewport so
   *  the FIRST window's covers already request the right rendition (a 0-width
   *  seed would ask 96 and then upsize every cell). */
  let gridViewportW = $state(typeof window === 'undefined' ? 0 : window.innerWidth)
  let gridCellPx = $derived(gridCellCssPx({ viewportWidth: gridViewportW, cols: gridCols }))
  let renderedGroups = $derived(visibleGroups.slice(gridWin.startCell, gridWin.endCell))
  let gridTopGap = $derived(startGapPx(gridWin, { totalCells: visibleGroups.length, cols: gridCols, rowPx: gridRowPx, gridPadTop: 0 }))
  let gridBottomGap = $derived(endGapPx(gridWin, { totalCells: visibleGroups.length, cols: gridCols, rowPx: gridRowPx, gridPadTop: 0 }))

  // The shared scroll-window machine (see SongsView): one engine for the
  // throttled scroll + trailing derive, view-state save, consume-once
  // restore, and ResizeObserver re-derive. The measure closure syncs the
  // column count and measures rowPx from a FULLY-VISIBLE cell only (the
  // 2026-09-28 oscillator contract, now living in gridWindow.ts).
  const gridMachine = createScrollWindow<{ startCell: number; endCell: number; startRow: number; endRow: number }>({
    getTotal: () => visibleGroups.length,
    getViewport: () => scrollContainer,
    getWindow: () => gridWin,
    setWindow: (w) => {
      gridWin = w
    },
    getRowH: () => gridRowPx,
    setRowH: (h) => {
      gridRowPx = h
    },
    compute: ({ total, scrollTop, viewportH, rowH }) =>
      computeGridWindow({
        totalCells: total,
        cols: gridCols,
        scrollTop,
        viewportH,
        rowPx: rowH,
        gridPadTop: 16,
      }),
    measure: (el, currentRowPx) => {
      const grid = el.querySelector<HTMLElement>('.grid')
      if (!grid) return currentRowPx
      const cols = syncGridCols(grid)
      if (cols !== null) gridCols = cols
      return measureGridRowPx(el, grid, '[data-album]', currentRowPx)
    },
    viewKey: viewName,
    scrollTopField: 'listScrollTop',
  })

  $effect(() => {
    void visibleGroups
    void scrollContainer
    gridMachine.deriveNow()
    return gridMachine.observeResize()
  })

  // From the full album list: a search narrows the grid, never the open album.
  let selectedAlbum = $derived(selectedKey ? albums.find((g) => g.key === selectedKey) ?? null : null)
  let selectedTracks = $derived(selectedAlbum?.tracks ?? [])

  // The open album left the library (rescan, server id migration): the grid is
  // the honest place to be. An empty library is one that has not loaded yet.
  $effect(() => {
    if (selectedKey && $library.length > 0 && !selectedAlbum) navigate.drop({ at: 'albums', open: selectedKey })
  })

  let scrollContainer = $state<HTMLDivElement | null>(null)
  let detailScrollContainer = $state<HTMLDivElement | null>(null)

  let currentKey = $derived($currentTrack ? albumKeyOf($currentTrack) : null)
  let canJumpList = $derived(currentKey ? visibleGroups.some((g) => g.key === currentKey) : false)
  let canJumpDetail = $derived(
    $currentTrack ? selectedTracks.some((t) => t.trackId === $currentTrack.trackId) : false
  )

  let jumpScrollPending = $state(false)

  function jumpToCurrent() {
    // The grid jump IS a scrollTop write (the window derives around it); the
    // smooth-center pass below is polish. No limit-growth pre-step — the
    // target cell renders by derivation.
    if (selectedKey) {
      const idx = selectedTracks.findIndex((t) => t.trackId === $currentTrack?.trackId)
      if (idx >= 0 && detailScrollContainer) {
        detailScrollContainer.scrollTop = scrollTopForIndex(idx, detailScrollContainer.clientHeight, detailRowH)
        detailMachine.deriveNow()
      }
    } else {
      const idx = currentKey ? visibleGroups.findIndex((g) => g.key === currentKey) : -1
      if (idx >= 0 && scrollContainer) {
        scrollContainer.scrollTop = scrollTopForCell(idx, scrollContainer.clientHeight, { totalCells: visibleGroups.length, cols: gridCols, rowPx: gridRowPx, gridPadTop: 16 })
        gridMachine.deriveNow()
      }
    }
    jumpScrollPending = true
  }

  $effect(() => {
    if (!jumpScrollPending) return
    const inDetail = selectedKey !== null
    const container = inDetail ? detailScrollContainer : scrollContainer
    const id = inDetail ? $currentTrack?.trackId : currentKey
    if (!container || !id) {
      jumpScrollPending = false
      return
    }
    tick().then(() => {
      requestAnimationFrame(() => {
        const el = container.querySelector(inDetail ? `[data-track-id="${CSS.escape(id)}"]` : `[data-album-key="${CSS.escape(id)}"]`)
        if (el) el.scrollIntoView({ behavior: 'smooth', block: 'center' })
        jumpScrollPending = false
      })
    })
  })

  // ── Detail view (album track list) window: same model as SongsView ──
  let detailWin = $state({ start: 0, end: 0 })
  let detailRowH = $state(ESTIMATED_ROW_H)
  let detailRows = $derived(selectedTracks.slice(detailWin.start, detailWin.end))
  let detailTopPad = $derived(startOffsetPx(detailWin.start, detailRowH))
  let detailBottomPad = $derived(endOffsetPx(selectedTracks.length, detailWin.end, detailRowH))

  // Multi-select domain for the detail list: the FULL album order (never the
  // mounted window), and an EMPTY domain when the detail view closes — which
  // ends a selection that belonged to it instead of leaving an invisible one
  // armed for the next surface.
  $effect(() => {
    syncSelectionOrder('library', selectedTracks.map((t) => t.trackId))
  })

  // Detail list rides the SAME machine (list compute + first-row measure).
  const detailMachine = createScrollWindow<{ start: number; end: number }>({
    getTotal: () => selectedTracks.length,
    getViewport: () => detailScrollContainer,
    getWindow: () => detailWin,
    setWindow: (w) => {
      detailWin = w
    },
    getRowH: () => detailRowH,
    setRowH: (h) => {
      detailRowH = h
    },
    compute: ({ total, scrollTop, viewportH, rowH }) => computeWindow({ total, scrollTop, viewportH, rowH }),
    measure: firstRowMeasure('[data-track-id]'),
    viewKey: viewName,
    scrollTopField: 'detailScrollTop',
  })

  $effect(() => {
    void selectedTracks
    void detailScrollContainer
    detailMachine.deriveNow()
  })

  let scrollRestorePending = $state(false)

  // Re-arm the scroll restore when the list branch remounts after a detail view
  // is closed (back button), otherwise the remounted list starts at the top.
  let wasInDetail = $state(false)
  $effect(() => {
    if (selectedKey) {
      wasInDetail = true
    } else if (wasInDetail) {
      wasInDetail = false
      scrollRestorePending = true
    }
  })

  // Restore: the scroll height is ALWAYS the full list/grid (windowed
  // spacers), so both surfaces restore as a plain scrollTop write through the
  // machines' consume-once restore. The legacy `listGridLimit` field in old
  // persisted state is ignored — the window derives from the restored
  // scrollTop.
  $effect(() => {
    if (!scrollRestorePending) return
    if (selectedKey) {
      if (!detailScrollContainer || selectedTracks.length === 0) return
      const saved = restoreViewState<{ detailScrollTop: number }>(viewName)
      if (saved?.detailScrollTop) detailMachine.armRestore(saved.detailScrollTop)
      detailMachine.restoreIfReady()
      scrollRestorePending = false
    } else {
      if (!scrollContainer || visibleGroups.length === 0) return
      const saved = restoreViewState<{ listScrollTop: number }>(viewName)
      if (saved?.listScrollTop) gridMachine.armRestore(saved.listScrollTop)
      gridMachine.restoreIfReady()
      scrollRestorePending = false
    }
  })

  function scopeTo(group: { key: string; album: string }) {
    autoQueueScope.set({ albumScope: { key: group.key, name: group.album } })
  }

  function handlePlayFromAlbum(trackId: string) {
    if (selectedAlbum) scopeTo(selectedAlbum)
    playbackManager.playTrackById(trackId)
  }

  function playAlbum(group: { key: string; album: string; tracks: Track[] }) {
    if (group.tracks.length === 0) return
    scopeTo(group)
    // D12/G4: the import reports what it could resolve. Never start playback on
    // a deferral or an empty result — the previous queue keeps playing.
    const report = queueManager.playAll(group.tracks.map((t) => t.trackId))
    if (report.deferred || report.accepted.length === 0) return
    playbackManager.playTrackAt(0)
  }

  /** Hold / right-click on an album CELL. "Play album" reuses the in-album
   *  Play All semantics (scope + validated import); the menu's other commands
   *  (play next / add to queue) run through the bulk queue reducers. */
  function openAlbumMenu(group: { key: string; album: string; tracks: Track[] }, position: { x: number; y: number }, trigger: HTMLElement) {
    openContextMenu({
      target: {
        kind: 'album',
        album: group.album,
        tracks: group.tracks,
        onPlayAll: () => playAlbum(group),
      },
      x: position.x,
      y: position.y,
      trigger,
    })
  }

  /** The album DETAIL header is an album surface too: it opens the same menu. */
  function openSelectedAlbumMenu(position: { x: number; y: number }, trigger: HTMLElement) {
    if (selectedAlbum) openAlbumMenu(selectedAlbum, position, trigger)
  }

  onMount(() => {
    scrollRestorePending = restoreViewState(viewName) !== null
  })

</script>

{#if selectedKey}
  <div class="relative flex h-full flex-col">
    <LibraryDetailHeader
      title={selectedAlbum?.album ?? ''}
      lines={selectedAlbum ? [selectedAlbum.artist, describeAlbum(selectedTracks)] : []}
      onplayall={() => { if (selectedAlbum) playAlbum(selectedAlbum) }}
      onmenu={openSelectedAlbumMenu}
    />
    <div bind:this={detailScrollContainer} class="flex-1 overflow-y-auto overflow-anchor-none pb-24"
         onscroll={detailMachine.onScroll}>    <div class="px-4 pt-2 pb-1">
        <div style="height:{detailTopPad}px" aria-hidden="true"></div>
        {#each detailRows as track (track.trackId)}
          <TrackRow {track} showAlbum={false} windowed playing={track.trackId === $currentTrack?.trackId} ondetails={() => detailsTrack = track} onplay={handlePlayFromAlbum} highlightTokens={searchTokens} />
        {/each}
        <div style="height:{detailBottomPad}px" aria-hidden="true"></div>
      </div>
    </div>
    <JumpToCurrentButton show={canJumpDetail} onclick={jumpToCurrent} />
    <ScrollTopButton target={detailScrollContainer} posClass={canJumpDetail ? 'bottom-20 right-4' : 'bottom-5 right-4'} />
    {#if $selection.mode && $selection.surface === 'library'}
      <SelectionBar variant="library" class="absolute inset-x-3 bottom-2 z-20 shadow-2xl" />
    {/if}
  </div>

{#if detailsTrack}
  <TrackDetailsModal track={detailsTrack} onclose={() => detailsTrack = null} />
{/if}
{:else}
  <div class="relative flex h-full flex-col">
    <FilterSortBar />
    <div class="border-b border-white/10 px-4 py-3">
      <h2 class="text-xs font-medium uppercase tracking-wider text-muted">Albums · {visibleGroups.length}</h2>
    </div>
    <div bind:this={scrollContainer} bind:clientWidth={gridViewportW} class="flex-1 overflow-y-auto overflow-anchor-none pb-24"
         onscroll={gridMachine.onScroll}>
      <div style="height:{gridTopGap}px" aria-hidden="true"></div>
      <div class="grid grid-cols-2 gap-4 px-4 py-4 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5">
        {#each renderedGroups as group (group.key)}
          <button
            onclick={() => navigate.to({ at: 'albums', open: group.key })}
            data-album={group.album}
            data-album-key={group.key}
            class="group text-left transition-transform hover:scale-[1.02]"
            use:contextMenuTrigger={{ onOpen: (position, trigger) => openAlbumMenu(group, position, trigger) }}
          >
            <LazyThumb track={group.tracks.find(t => t.trackId === group.thumbnailTrackId) || group.tracks[0]} cssPx={gridCellPx} surface="grid" windowed wrapperClass="mb-2 aspect-square w-full rounded-lg" />
            <p class="truncate text-sm font-bold text-primary">
              {#if searchTokens.length > 0}
                {#each fieldSegs(group.album) as seg, i (i)}{#if seg.match}<mark class="rounded-sm bg-yellow-300/40 px-0 text-primary">{seg.text}</mark>{:else}{seg.text}{/if}{/each}
              {:else}
                {group.album}
              {/if}
            </p>
            <p class="truncate text-xs text-muted">
              {#if searchTokens.length > 0}
                {#each fieldSegs(group.artist) as seg, i (i)}{#if seg.match}<mark class="rounded-sm bg-yellow-300/40 px-0 text-primary">{seg.text}</mark>{:else}{seg.text}{/if}{/each}
              {:else}
                {group.artist}
              {/if}
              · {group.tracks.length} {group.tracks.length === 1 ? 'track' : 'tracks'}
            </p>
          </button>
        {/each}
      </div>
      <div style="height:{gridBottomGap}px" aria-hidden="true"></div>
      <LibraryEmptyState noun="albums" count={visibleGroups.length} {searchQuery} />
    </div>
    <JumpToCurrentButton show={canJumpList} onclick={jumpToCurrent} />
    <ScrollTopButton target={scrollContainer} posClass={canJumpList ? 'bottom-20 right-4' : 'bottom-5 right-4'} />
  </div>
{/if}