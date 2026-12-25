<script lang="ts">
  import { libraryFilters } from '../lib/libraryFilters'
  import { filterPresets } from '../stores/appState'
  import { applyPresetById, presetIsActive } from '../lib/filterPresets'

  /**
   * Saved library views as chips — ONE tap applies a stored view without opening
   * the filter dialog. They follow Filter and Sort in the same row, which
   * scrolls sideways; the active view is highlighted.
   *
   * Applying writes `libraryFilters` ONLY (see `filterPresets`): a stored view
   * can never re-rank or refill the auto queue.
   */
  function applySavedView(id: string) {
    const next = applyPresetById($libraryFilters, $filterPresets, id)
    if (next) libraryFilters.set(next)
  }
</script>

{#if $filterPresets.length > 0}
  <div
    class="flex flex-shrink-0 gap-2 border-l border-white/15 pl-2"
    role="group"
    aria-label="Saved views"
  >
    {#each $filterPresets as preset (preset.id)}
      {@const active = presetIsActive(preset, $libraryFilters)}
      <button
        onclick={() => applySavedView(preset.id)}
        aria-pressed={active}
        data-preset-id={preset.id}
        class="h-9 shrink-0 rounded-full px-3.5 text-sm font-medium transition-colors {active ? 'chip-on' : 'bg-surface-hover text-muted hover:text-primary'}"
      >{preset.name}</button>
    {/each}
  </div>
{/if}
