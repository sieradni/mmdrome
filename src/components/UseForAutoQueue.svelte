<script lang="ts">
  import { autoQueueEnabled, autoQueueFilterFields, autoQueueSort } from '../stores/appState'
  import { planApplyLibraryToAutoQueue } from '../lib/autoQueuePlan'
  import { filterRuleSetActive } from '../lib/filterCore'
  import { libraryFilters } from '../lib/libraryFilters'

  /**
   * Hands the library's filter, or its sort, to the auto queue, which has its
   * own (B7). It stands in the dialog where that filter or sort is made and
   * stays in sight below its fields, and
   * copies only what that dialog shows: copying both from either one switched
   * shuffle off for somebody who only wanted a filter.
   */
  let { part }: { part: 'filter' | 'sort' } = $props()

  let plan = $derived(planApplyLibraryToAutoQueue($libraryFilters, $autoQueueFilterFields, $autoQueueSort))
  let isSet = $derived(part === 'filter' ? filterRuleSetActive($libraryFilters) : $libraryFilters.sort.tiers.length > 0)
  let differs = $derived((part === 'filter' ? plan.filters : plan.sort) !== undefined)
  let undo = $state<(() => void) | null>(null)

  function use() {
    if (part === 'filter' && plan.filters) {
      const before = $autoQueueFilterFields
      autoQueueFilterFields.set({ ...before, ...plan.filters })
      undo = () => autoQueueFilterFields.set(before)
    } else if (part === 'sort' && plan.sort) {
      const before = $autoQueueSort
      autoQueueSort.set(plan.sort)
      undo = () => autoQueueSort.set(before)
    }
  }
</script>

{#if isSet && $autoQueueEnabled}
  <div class="shrink-0 border-t border-white/10 px-5 py-3" data-testid="use-for-auto-queue">
    {#if differs}
      <button type="button" onclick={use} class="btn-secondary btn-md w-full">Use for the auto queue</button>
      <p class="mt-1.5 text-xs text-muted">It picks what plays after your own songs.</p>
    {:else}
      <p class="flex min-h-10 items-center justify-between gap-3 text-sm text-muted" role="status">
        The auto queue uses this {part}.
        {#if undo}
          <button type="button" onclick={() => { undo?.(); undo = null }} class="btn-quiet btn-md">Undo</button>
        {/if}
      </p>
    {/if}
  </div>
{/if}
