<script lang="ts">
  import { sleepTimer } from '../stores/appState'
  import { sleepTimerManager } from '../lib/sleepTimer'
  import { tooltip } from '../lib/tooltip'
  import PlayerPanel from './PlayerPanel.svelte'

  let { open, ontoggle, onclose }: { open: boolean; ontoggle: () => void; onclose: () => void } = $props()

  const PRESETS = [15, 30, 45, 60, 90, 120]
  const LONGEST = 24 * 60

  let trigger = $state<HTMLButtonElement | null>(null)
  // Empty until the user types: a filled-in number would look like a setting.
  let custom = $state<number | null>(null)
  let customOk = $derived(custom !== null && Number.isInteger(custom) && custom >= 1 && custom <= LONGEST)
  let left = $derived(Math.ceil($sleepTimer.remainingSeconds / 60))
  let endOfTrack = $derived($sleepTimer.active && $sleepTimer.mode === 'endOfTrack')
  let status = $derived(!$sleepTimer.active ? undefined : endOfTrack ? 'Stops after this track' : `Stops in ${left} min`)

  function start(mode: 'minutes' | 'endOfTrack', minutes: number) {
    void sleepTimerManager.set(mode, minutes, true)
    onclose()
  }

  function startCustom(event: SubmitEvent) {
    event.preventDefault()
    if (custom === null || !customOk) return
    start('minutes', custom)
    custom = null
  }

  function turnOff() {
    void sleepTimerManager.set('minutes', $sleepTimer.minutes, false)
    onclose()
  }
</script>

<!-- A running timer shows what is left beside the moon: the panel closes on the
     press that starts it, and this is the answer that it did. -->
<button bind:this={trigger} use:tooltip onclick={ontoggle} class="flex items-center gap-1 rounded-full p-2.5 transition-colors" class:text-accent={$sleepTimer.active} class:text-muted={!$sleepTimer.active} class:hover:text-primary={!$sleepTimer.active} aria-label="Sleep timer" aria-haspopup="dialog" aria-expanded={open}>
  <svg class="h-6 w-6" viewBox="0 0 24 24" fill="currentColor"><path d="M12 3a9 9 0 1 0 9 9c0-.46-.04-.92-.1-1.36a5.389 5.389 0 0 1-4.4 2.26 5.403 5.403 0 0 1-3.14-9.8c-.44-.06-.9-.1-1.36-.1z"/></svg>
  {#if $sleepTimer.active}
    <span class="text-xs font-medium tabular-nums" data-testid="sleep-left">{endOfTrack ? 'Track' : `${left} min`}</span>
  {/if}
</button>
{#if open}
  <PlayerPanel label="Sleep timer" value={status} {trigger} {onclose}>
    <div class="grid grid-cols-3 gap-2">
      {#each PRESETS as minutes (minutes)}
        {@const on = $sleepTimer.active && !endOfTrack && $sleepTimer.minutes === minutes}
        <button onclick={() => start('minutes', minutes)} aria-pressed={on} class="h-11 rounded-lg text-sm font-medium {on ? 'chip-on' : 'bg-surface-raised text-primary hover:bg-surface-raised-hover'}">{minutes} min</button>
      {/each}
      <button onclick={() => start('endOfTrack', 0)} aria-pressed={endOfTrack} class="{$sleepTimer.active ? 'col-span-2' : 'col-span-3'} h-11 rounded-lg text-sm font-medium {endOfTrack ? 'chip-on' : 'bg-surface-raised text-primary hover:bg-surface-raised-hover'}">End of track</button>
      {#if $sleepTimer.active}
        <button onclick={turnOff} class="h-11 rounded-lg text-sm font-medium text-muted hover:text-primary">Turn off</button>
      {/if}
    </div>
    <form onsubmit={startCustom} class="mt-2 grid grid-cols-3 gap-2">
      <input
        type="number"
        inputmode="numeric"
        min="1"
        max={LONGEST}
        bind:value={custom}
        placeholder="Other time, in minutes"
        aria-label="Other time, in minutes"
        class="col-span-2 h-11 rounded-lg px-3 text-primary placeholder:text-sm placeholder:text-muted"
      />
      <button type="submit" disabled={!customOk} class="h-11 rounded-lg bg-surface-raised text-sm font-medium text-primary hover:bg-surface-raised-hover disabled:opacity-40">Start</button>
    </form>
  </PlayerPanel>
{/if}
