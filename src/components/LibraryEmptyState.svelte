<script lang="ts">
  import { library, navidromeConnection, navidromeLoadStatus, settings } from '../stores/appState'
  import { libraryFilters, clearAllLibraryFilters } from '../lib/libraryFilters'
  import { filterRuleSetActive } from '../lib/filterCore'
  import { deriveLibraryEmptyState, noMatchLabel } from '../lib/libraryEmptyState'
  import { goTo } from '../lib/navigation'

  /**
   * What Songs, Albums and Artists show in place of rows: why there are none,
   * and the press that changes it. The reason comes from `libraryEmptyState`;
   * this is its only renderer.
   */
  let { noun, count, searchQuery = '' }: {
    noun: 'songs' | 'albums' | 'artists'
    /** How many rows the view shows after search and filters. */
    count: number
    searchQuery?: string
  } = $props()

  // The settings store is `{}` until storage has been read; until then nobody
  // knows whether a server is set up, so nothing is claimed.
  let settingsRead = $derived(Object.keys($settings).length > 0)

  let emptyState = $derived(deriveLibraryEmptyState({
    libraryEmpty: $library.length === 0,
    configured: Boolean($settings.navidromeUrl?.trim()),
    loading: $navidromeConnection.checking || $navidromeLoadStatus.loading,
    connected: $navidromeConnection.connected,
    cached: $navidromeLoadStatus.cached,
    cancelled: $navidromeLoadStatus.cancelled,
    error: $navidromeConnection.error ?? $navidromeLoadStatus.error,
    failure: $navidromeConnection.failure ?? $navidromeLoadStatus.failure,
  }))

  let query = $derived(searchQuery.trim())
  let filtering = $derived(filterRuleSetActive($libraryFilters))

  const openSources = () => goTo.settings('sources')
</script>

{#if settingsRead && (emptyState.kind !== 'content' || count === 0)}
  <div class="flex flex-col items-center px-6 py-12 text-center">
    {#if emptyState.kind === 'loading'}
      <p role="status" class="text-sm text-muted">Loading library…</p>
    {:else if emptyState.kind === 'setup'}
      <h2 class="text-lg font-bold text-primary">Connect your music</h2>
      <p class="mt-2 max-w-xs text-sm text-muted">mmdrome plays the library on your Navidrome server. Add its address and sign in to see your {noun} here.</p>
      <button type="button" onclick={openSources} class="btn-primary btn-lg mt-5">Connect to Navidrome</button>
    {:else if emptyState.kind === 'cancelled' || emptyState.kind === 'source-error'}
      <p role="status" class="text-sm text-muted">{emptyState.label}</p>
      <button type="button" onclick={openSources} class="btn-secondary btn-md mt-4">Open server settings</button>
    {:else if emptyState.kind === 'empty'}
      <p class="text-sm text-muted">Your library is empty. Scan your music to get started.</p>
    {:else}
      <p role="status" class="max-w-full text-sm text-muted [overflow-wrap:anywhere]">{noMatchLabel(noun, query, filtering)}</p>
      <!-- No button for the search: its box, in view above, has one. -->
      {#if filtering}
        <button type="button" onclick={clearAllLibraryFilters} class="btn-secondary btn-md mt-4">Clear filters</button>
      {/if}
    {/if}
  </div>
{/if}
