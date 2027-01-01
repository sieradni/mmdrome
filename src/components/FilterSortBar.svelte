<script lang="ts">
  import { libraryFilters, distinctGenres } from '../lib/libraryFilters'
  import { describeSort, type SortState } from '../lib/sortCore'
  import { addedBoundsOf, downloadedOnly, filterRuleCount, toggleDownloadedOnly, type FilterRuleSet } from '../lib/filterCore'
  import { confirmedOffline } from '../lib/networkMode'
  import SortStackEditor from './SortStackEditor.svelte'
  import { library } from '../stores/appState'
  import ModalShell from './ModalShell.svelte'
  import SavedViewsPanel from './SavedViewsPanel.svelte'
  import SavedViewsStrip from './SavedViewsStrip.svelte'
  import FilterRulesEditor from './FilterRulesEditor.svelte'
  import UseForAutoQueue from './UseForAutoQueue.svelte'

  /**
   * The head of Songs, Albums and Artists: Filter, Sort, the saved views, and
   * how many rows are left. Always ONE row, however many views are saved: they
   * scroll sideways. `ListFrame` puts it over the list and takes it away while
   * the user scrolls down.
   */
  let { noun, count, onopen }: {
    /** What the list holds, in the singular. */
    noun: string
    /** How many rows the view shows after search and filters. */
    count: number
    onopen?: () => void
  } = $props()

  let genres = $derived(distinctGenres($library))
  let addedBounds = $derived(addedBoundsOf($library))

  function toggleFilter() {
    libraryFilters.update((f) => ({ ...f, filterOpen: !f.filterOpen, sortOpen: false }))
    onopen?.()
  }

  function toggleSort() {
    libraryFilters.update((f) => ({ ...f, sortOpen: !f.sortOpen, filterOpen: false }))
    onopen?.()
  }

  function closeFilter() {
    libraryFilters.update((f) => ({ ...f, filterOpen: false }))
  }

  function closeSort() {
    libraryFilters.update((f) => ({ ...f, sortOpen: false }))
  }

  // The shared rule-set editor writes rating / loved / clauses; spreading the
  // result keeps the sort and the dialog flags on this store.
  function setRules(next: FilterRuleSet) {
    libraryFilters.update((f) => ({ ...f, ...next }))
  }

  // Without a connection this is the filter people want, so it gets a press of
  // its own. It stays while it is on, so it can always be taken off again.
  let onlyDownloaded = $derived(downloadedOnly($libraryFilters))

  function toggleDownloaded() {
    libraryFilters.update((f) => ({ ...f, ...toggleDownloadedOnly(f) }))
    onopen?.()
  }

  // The stack editor (2026-11-01) writes the WHOLE sort state: picking a key
  // applies it and KEEPS the menu open (flip through directions and compare
  // the list without re-opening). Closing stays on X / backdrop / Esc /
  // the Sort button.
  function setSort(next: SortState) {
    libraryFilters.update((f) => ({ ...f, sort: next }))
    onopen?.()
  }

  // On the button, so a set-but-closed filter is never invisible.
  const filterCount = $derived(filterRuleCount($libraryFilters))
</script>

{#if $libraryFilters.filterOpen}
  <ModalShell ariaLabel="Library filters" onclose={closeFilter}>
    <div class="flex shrink-0 items-center justify-between border-b border-white/10 px-5 py-3">
      <span class="text-base font-bold text-primary">Filters</span>
      <button
        onclick={closeFilter}
        class="-my-1 -mr-2.5 rounded-full p-2.5 text-muted transition-colors hover:text-primary"
        aria-label="Close filters"
      >
        <svg class="h-5 w-5" viewBox="0 0 24 24" fill="currentColor"><path d="M19 6.41L17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z"/></svg>
      </button>
    </div>
    <div class="min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4">
      <FilterRulesEditor
        rules={$libraryFilters}
        onchange={setRules}
        {genres}
        {addedBounds}
      />
      <SavedViewsPanel />
    </div>
    <UseForAutoQueue part="filter" />
  </ModalShell>
{/if}

{#if $libraryFilters.sortOpen}
  <ModalShell ariaLabel="Library sort" onclose={closeSort}>
    <div class="flex shrink-0 items-center justify-between border-b border-white/10 px-5 py-3">
      <span class="text-base font-bold text-primary">Sort by</span>
      <button
        onclick={closeSort}
        class="-my-1 -mr-2.5 rounded-full p-2.5 text-muted transition-colors hover:text-primary"
        aria-label="Close sort"
      >
        <svg class="h-5 w-5" viewBox="0 0 24 24" fill="currentColor"><path d="M19 6.41L17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z"/></svg>
      </button>
    </div>
    <div class="min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4">
      <SortStackEditor state={$libraryFilters.sort} onchange={setSort} />
    </div>
    <UseForAutoQueue part="sort" />
  </ModalShell>
{/if}

<div class="flex h-full items-center gap-2 pl-4 pr-2">
  <div class="ui-strip -ml-4 flex h-full min-w-0 flex-1 items-center gap-2 pl-4 pr-4">
    {#if $confirmedOffline || onlyDownloaded}
      <button
        onclick={toggleDownloaded}
        aria-pressed={onlyDownloaded}
        data-testid="downloaded-only"
        class={'h-9 flex-shrink-0 rounded-full px-3.5 text-sm font-medium transition-colors ' + (onlyDownloaded ? 'chip-on' : 'bg-surface-raised text-primary hover:bg-surface-raised-hover')}
      >Downloaded</button>
    {/if}
    <button
      onclick={toggleFilter}
      aria-haspopup="dialog"
      aria-expanded={$libraryFilters.filterOpen}
      class={'h-9 flex-shrink-0 rounded-full px-3.5 text-sm font-medium transition-colors ' + (filterCount ? 'chip-on' : 'bg-surface-raised text-primary hover:bg-surface-raised-hover')}
    >Filter{filterCount ? ` · ${filterCount}` : ''}</button>
    <button
      onclick={toggleSort}
      aria-haspopup="dialog"
      aria-expanded={$libraryFilters.sortOpen}
      class="h-9 max-w-44 flex-shrink-0 rounded-full bg-surface-raised px-3.5 text-sm font-medium text-primary transition-colors hover:bg-surface-raised-hover"
    ><span class="block truncate">Sort{$libraryFilters.sort.tiers.length ? `: ${describeSort($libraryFilters.sort)}` : ''}</span></button>
    <SavedViewsStrip />
  </div>
  <h2 class="flex-shrink-0 text-sm tabular-nums text-muted">{count} {noun}{count === 1 ? '' : 's'}</h2>
</div>
