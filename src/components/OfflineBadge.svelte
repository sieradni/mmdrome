<script lang="ts">
  import { offlineRows, offlineTransfers } from '../stores/offlineDownloads'

  /**
   * The one offline-state glyph (2026-12-07).
   *
   * Reads the persisted row + the live transfer map — never Dexie. Honest
   * states only: a transfer with no Content-Length renders an indeterminate
   * pulse (the `loadStatus` rule), and `failed`/`stale` are actionable
   * (the context menu offers retry / removal) rather than silent.
   */
  let { trackId, class: className = '' }: { trackId: string; class?: string } = $props()

  let row = $derived($offlineRows[trackId])
  let transfer = $derived($offlineTransfers[trackId])
  let progress = $derived.by(() => {
    if (!transfer || !transfer.total || transfer.total <= 0) return null
    return Math.min(1, Math.max(0, transfer.bytes / transfer.total))
  })
  let dash = $derived(progress === null ? 14 : 44 - 44 * progress)

  let label = $derived.by(() => {
    switch (row?.state) {
      case 'ready':
        return 'Downloaded for offline listening'
      case 'downloading':
        return progress === null ? 'Downloading' : `Downloading, ${Math.round((progress ?? 0) * 100)}%`
      case 'queued':
        return 'Waiting to download'
      case 'failed':
        return 'Download failed — open the menu to retry'
      case 'stale':
        return 'Downloaded, but this song is no longer in your library'
      default:
        return ''
    }
  })
</script>

{#if row}
  <span
    class={'flex h-4 w-4 flex-shrink-0 items-center justify-center ' + className}
    role="img"
    aria-label={label}
    title={label}
    data-offline-state={row.state}
  >
    {#if row.state === 'ready'}
      <svg class="h-4 w-4 text-accent" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
        <path d="M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm-2 15-5-5 1.41-1.41L10 14.17l7.59-7.59L19 8l-9 9z" />
      </svg>
    {:else if row.state === 'downloading'}
      <svg class="h-4 w-4 -rotate-90" viewBox="0 0 20 20" aria-hidden="true">
        <circle cx="10" cy="10" r="7" fill="none" stroke="currentColor" stroke-width="2" class="text-white/20" />
        <circle
          cx="10"
          cy="10"
          r="7"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
          class="text-accent"
          stroke-linecap="round"
          stroke-dasharray="44"
          stroke-dashoffset={dash}
        />
      </svg>
    {:else if row.state === 'queued'}
      <svg class="h-4 w-4 text-muted" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
        <path d="M12 2a10 10 0 100 20 10 10 0 000-20zm1 11H7v-2h4V6h2v7z" />
      </svg>
    {:else if row.state === 'failed'}
      <svg class="h-4 w-4 text-amber-400" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
        <path d="M12 2 1 21h22L12 2zm1 15h-2v-2h2v2zm0-4h-2V9h2v4z" />
      </svg>
    {:else}
      <svg class="h-4 w-4 text-amber-400" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
        <path d="M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm1 15h-2v-6h2v6zm0-8h-2V7h2v2z" />
      </svg>
    {/if}
  </span>
{/if}
