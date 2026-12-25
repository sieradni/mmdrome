<script lang="ts">
  import { ICONS } from '../lib/icons'
  import { tooltip } from '../lib/tooltip'
  let { show, onclick }: { show: boolean; onclick: () => void } = $props()
</script>

{#if show}
  <button
    use:tooltip
    onclick={onclick}
    class="absolute bottom-5 right-4 z-20 flex h-12 w-12 items-center justify-center rounded-full bg-[#0f0f0f] text-muted ring-1 ring-white/10 transition-colors hover:text-primary hover:ring-white/20"
    aria-label="Jump to currently playing track"
  >
    <svg class="h-5 w-5" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d={ICONS.locate}/></svg>
  </button>
{/if}