<script lang="ts">
  import { engine } from '../lib/engineFacade'
  import { tooltip } from '../lib/tooltip'
  import AppSlider from './AppSlider.svelte'
  import PlayerPanel from './PlayerPanel.svelte'

  let { open, ontoggle, onclose }: { open: boolean; ontoggle: () => void; onclose: () => void } = $props()

  let trigger = $state<HTMLButtonElement | null>(null)
  let volume = $state(engine.volume)

  function toggle() {
    volume = engine.volume
    ontoggle()
  }
</script>

<button bind:this={trigger} use:tooltip onclick={toggle} class="rounded-full p-2.5 text-muted transition-colors hover:text-primary" aria-label="Volume" aria-haspopup="dialog" aria-expanded={open}>
  <svg class="h-6 w-6" viewBox="0 0 24 24" fill="currentColor">
    <path d="M3 9v6h4l5 5V4L7 9H3zm13.5 3c0-1.77-1.02-3.29-2.5-4.03v8.05c1.48-.73 2.5-2.25 2.5-4.02zM14 3.23v2.06c2.89.86 5 3.54 5 6.71s-2.11 5.85-5 6.71v2.06c4.01-.91 7-4.49 7-8.77s-2.99-7.86-7-8.77z"/>
  </svg>
</button>
{#if open}
  <PlayerPanel label="Volume" value="{Math.round(volume * 100)}%" {trigger} {onclose}>
    <!-- 5% steps: normal volume is one of them, so it is easy to come back to. -->
    <AppSlider
      bind:value={volume}
      min={0}
      max={2}
      step={0.05}
      mark={1}
      label="Volume"
      valueText={(v) => `${Math.round(v * 100)}%`}
      onInput={(v) => engine.setMasterVolume(v)}
    />
    <div class="grid grid-cols-3 text-xs text-muted">
      <span>0%</span><span class="text-center">100%</span><span class="text-right">200%</span>
    </div>
  </PlayerPanel>
{/if}
