<script lang="ts">
  import { ICONS } from '../lib/icons'
  import SheetHeader from '../components/SheetHeader.svelte'

  type Destination = 'pitchSpeed' | 'eq' | 'detail' | 'settings'

  let { onclose, oncloseall, onnavigate }: { onclose: () => void; oncloseall: () => void; onnavigate: (page: Destination) => void } = $props()

  // Links only. Rating, heart and volume are on the player this opens from;
  // Details has the fine rating slider.
  const links: { to: Destination; label: string; icon: string }[] = [
    { to: 'pitchSpeed', label: 'Pitch & Speed', icon: 'M20.38 8.57l-1.23 1.85a8 8 0 0 1-.22 7.58H5.07A8 8 0 0 1 15.58 6.85l1.85-1.23A10 10 0 0 0 3.35 19a2 2 0 0 0 1.72 1h13.85a2 2 0 0 0 1.74-1 10 10 0 0 0-.27-10.44zm-9.79 6.84a2 2 0 0 0 2.83 0l5.66-8.49-8.49 5.66a2 2 0 0 0 0 2.83z' },
    { to: 'eq', label: 'Equalizer', icon: 'M3 17v2h6v-2H3zM3 5v2h10V5H3zm10 16v-2h8v-2h-8v-2h-2v6h2zM7 9v2H3v2h4v2h2V9H7zm14 4v-2H11v2h10zm-6-4h2V7h4V5h-4V3h-2v6z' },
    { to: 'detail', label: 'Details', icon: ICONS.details },
    { to: 'settings', label: 'Settings', icon: 'M19.14 12.94c.04-.3.06-.61.06-.94 0-.32-.02-.64-.07-.94l2.03-1.58a.49.49 0 00.12-.61l-1.92-3.32a.488.488 0 00-.59-.22l-2.39.96c-.5-.38-1.03-.7-1.62-.94l-.36-2.54a.484.484 0 00-.48-.41h-3.84c-.24 0-.43.17-.47.41l-.36 2.54c-.59.24-1.13.57-1.62.94l-2.39-.96c-.22-.08-.47 0-.59.22L2.74 8.87c-.12.21-.08.47.12.61l2.03 1.58c-.05.3-.07.62-.07.94s.02.64.07.94l-2.03 1.58a.49.49 0 00-.12.61l1.92 3.32c.12.22.37.29.59.22l2.39-.96c.5.38 1.03.7 1.62.94l.36 2.54c.05.24.24.41.48.41h3.84c.24 0 .44-.17.47-.41l.36-2.54c.59-.24 1.13-.56 1.62-.94l2.39.96c.22.08.47 0 .59-.22l1.92-3.32c.12-.22.07-.47-.12-.61l-2.01-1.58zM12 15.6c-1.98 0-3.6-1.62-3.6-3.6s1.62-3.6 3.6-3.6 3.6 1.62 3.6 3.6-1.62 3.6-3.6 3.6z' },
  ]
</script>

<div class="flex h-full flex-col bg-background">
  <SheetHeader title="Options" onhome={oncloseall} {onclose} />

  <div class="ui-column flex-1 overflow-y-auto">
    {#each links as link (link.to)}
      <button onclick={() => onnavigate(link.to)} class="flex w-full items-center gap-3 rounded-lg py-3 text-base text-primary transition-colors hover:bg-surface-hover">
        <svg class="h-6 w-6 text-muted" viewBox="0 0 24 24" fill="currentColor"><path d={link.icon} /></svg>
        <span>{link.label}</span>
        <svg class="ml-auto h-4 w-4 text-muted/60" viewBox="0 0 24 24" fill="currentColor"><path d="M10 6L8.59 7.41 13.17 12l-4.58 4.59L10 18l6-6z"/></svg>
      </button>
    {/each}
  </div>
</div>
