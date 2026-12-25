<script lang="ts">
  import { onMount } from 'svelte'
  import { get } from 'svelte/store'
  import { autoQueueScope, library, queue, settings, updateSetting } from '../stores/appState'
  import {
    offlineNotice,
    offlinePaused,
    offlineRows,
    offlineStats,
    offlineStorage,
    offlineTransfers,
  } from '../stores/offlineDownloads'
  import { groupDownloads } from '../lib/albumCore'
  import { formatBytes } from '../lib/offline/offlineCore'
  import type { OfflineRow } from '../lib/offline/types'
  import {
    refreshOfflineStorage,
    removeAllOfflineDownloads,
    removeOfflineDownload,
    removeStaleOfflineDownloads,
    retryOfflineDownload,
    setOfflinePaused,
  } from '../lib/offlineManager'
  import ModalShell from '../components/ModalShell.svelte'
  import ToggleSwitch from '../components/ToggleSwitch.svelte'
  import OfflineBadge from '../components/OfflineBadge.svelte'
  import { Capacitor } from '@capacitor/core'
  import { playLibraryTrack } from '../lib/queueCommands'
  import { queueManager } from '../lib/queueManager'
  import { playbackManager } from '../lib/playbackManager'

  /**
   * Downloads (2026-12-07): the ONE surface that answers "what is on this
   * device, how much room does it take, and what is happening right now".
   *
   * Rows come from the persisted store; the live progress map only decorates
   * them. Nothing here downloads by itself — this surface manages, playback
   * surfaces (rows, menus, the player) start downloads, so the feature has one
   * entry vocabulary. Completed files are grouped by album; transfers and
   * failures stay a flat, ordered list so the active row never moves.
   *
   * It is also a PLAYING surface: a ready row plays through the normal library
   * path (so downloads-first resolution applies), and "Play all" replaces the
   * queue with the downloaded songs in the order shown. That is the offline
   * listening entry point: no network, no stream URL, no skipped rows.
   */
  let { onclose }: { onclose: () => void } = $props()

  const GIGABYTE = 1024 * 1024 * 1024
  const LIMITS = [1, 2, 5, 10]

  let isNative = Capacitor.isNativePlatform()
  let confirmingRemoveAll = $state(false)

  let rows = $derived(
    Object.values($offlineRows).sort((a, b) => {
      const rank = (state: string) => (state === 'downloading' ? 0 : state === 'queued' ? 1 : state === 'failed' ? 2 : state === 'ready' ? 3 : 4)
      const byState = rank(a.state) - rank(b.state)
      return byState !== 0 ? byState : b.addedAt - a.addedAt
    }),
  )
  let activeRows = $derived(rows.filter((row) => row.state !== 'ready'))
  let trackById = $derived(new Map($library.map((t) => [t.trackId, t])))
  let completedGroups = $derived(groupDownloads(rows.filter((row) => row.state === 'ready'), (id) => trackById.get(id)))

  let transferFor = (trackId: string) => $offlineTransfers[trackId]
  let trackFor = (trackId: string) => trackById.get(trackId)

  /** Downloaded tracks still in the library, in the order this view shows them. */
  let playableOrder = $derived(
    completedGroups.flatMap((group) => group.tracks.map((row) => row.trackId)).filter((id) => trackFor(id) !== undefined),
  )

  function canPlay(row: OfflineRow): boolean {
    return row.state === 'ready' && trackFor(row.trackId) !== undefined
  }

  function playDownloaded(trackId: string): void {
    if (!trackFor(trackId)) return
    playLibraryTrack(trackId)
  }

  /** Replaces the queue with every downloaded song, so Next stays offline. */
  function playAllDownloads(): void {
    const ids = playableOrder
    if (ids.length === 0) return
    autoQueueScope.set({})
    queueManager.replaceUserQueue(ids)
    const q = get(queue)
    const index = [...q.userQueue, ...q.autoQueue].indexOf(ids[0])
    if (index >= 0) void playbackManager.playTrackAt(index)
  }

  let limitBytes = $derived($offlineStats.limitBytes)
  let usedBytes = $derived($offlineStats.usedBytes)
  let usedPct = $derived(limitBytes > 0 ? Math.min(100, (usedBytes / limitBytes) * 100) : 0)
  let limitGb = $derived(Math.round(limitBytes / GIGABYTE))

  function setLimit(gb: number): void {
    updateSetting('offlineByteLimit', gb * GIGABYTE)
  }

  function progressLabel(trackId: string): string {
    const transfer = transferFor(trackId)
    if (!transfer || transfer.total === null || transfer.total <= 0) return 'Downloading…'
    return `${formatBytes(transfer.bytes)} of ${formatBytes(transfer.total)}`
  }

  onMount(() => {
    void refreshOfflineStorage()
  })
</script>

{#snippet downloadRow(row: OfflineRow)}
  {@const track = trackFor(row.trackId)}
  <li class="flex items-center gap-2 py-2.5">
    <button
      type="button"
      onclick={() => playDownloaded(row.trackId)}
      disabled={!canPlay(row)}
      class="flex min-w-0 flex-1 items-center gap-3 rounded-lg py-1 pl-1 pr-2 text-left transition-colors enabled:hover:bg-white/5 disabled:cursor-default"
      aria-label={`Play ${track?.title ?? row.title}`}
      data-testid={`play-download-${row.trackId}`}
    >
      <OfflineBadge trackId={row.trackId} />
      <div class="min-w-0 flex-1">
        <p class="truncate text-sm text-primary">{track?.title ?? row.title}</p>
        <p class="truncate text-xs text-muted">
          {track?.artist ?? row.artist}
          {#if row.state === 'downloading'}
            · {progressLabel(row.trackId)}
          {:else if row.state === 'queued'}
            · {$offlinePaused ? 'Paused' : 'Waiting to download'}
          {:else if row.state === 'failed'}
            · {row.lastError ?? 'Download failed'}
          {:else if row.state === 'stale'}
            · No longer in your library
          {:else if row.bytes}
            · {formatBytes(row.bytes)}
          {/if}
        </p>
      </div>
    </button>

    {#if row.state === 'failed'}
      <button
        type="button"
        onclick={() => void retryOfflineDownload(row.trackId)}
        class="rounded-full px-3 py-1 text-xs font-medium text-accent ring-1 ring-accent-ring hover:bg-accent-soft"
      >Retry</button>
    {:else if row.state === 'queued' || row.state === 'downloading'}
      <button
        type="button"
        onclick={() => void removeOfflineDownload(row.trackId)}
        class="rounded-full px-3 py-1 text-xs font-medium text-muted ring-1 ring-white/10 hover:text-primary"
      >Cancel</button>
    {:else}
      <button
        type="button"
        onclick={() => void removeOfflineDownload(row.trackId)}
        class="rounded-full p-2 text-muted transition-colors hover:text-red-400"
        aria-label={`Remove download for ${track?.title ?? row.title}`}
      >
        <svg class="h-4 w-4" viewBox="0 0 24 24" fill="currentColor"><path d="M19 6.41 17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z" /></svg>
      </button>
    {/if}
  </li>
{/snippet}

<div class="flex min-h-0 flex-1 flex-col overflow-hidden">
  <header class="ui-column flex items-center gap-2 py-2">
    <button
      type="button"
      onclick={onclose}
      class="rounded-full p-2 text-muted transition-colors hover:text-primary"
      aria-label="Back to library"
    >
      <svg class="h-6 w-6" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M19 12H5m7-7-7 7 7 7" /></svg>
    </button>
    <h1 class="text-lg font-semibold text-primary">Downloads</h1>
    {#if $offlinePaused}
      <button
        type="button"
        onclick={() => setOfflinePaused(false)}
        class="ml-2 rounded-full px-3 py-1 text-xs font-medium text-accent ring-1 ring-accent-ring hover:bg-accent-soft"
        data-testid="resume-downloads"
      >Resume</button>
    {:else if $offlineStats.active > 0}
      <button
        type="button"
        onclick={() => setOfflinePaused(true)}
        class="ml-2 rounded-full px-3 py-1 text-xs font-medium text-muted ring-1 ring-white/10 hover:text-primary"
        data-testid="pause-downloads"
      >Pause</button>
    {/if}
    {#if playableOrder.length > 0}
      <button
        type="button"
        onclick={playAllDownloads}
        class="ml-2 rounded-full px-3 py-1 text-xs font-medium text-accent ring-1 ring-accent-ring hover:bg-accent-soft"
        data-testid="play-all-downloads"
      >Play all</button>
    {/if}
    <span class="ml-auto text-sm text-muted" data-testid="downloads-count">
      {$offlineStats.count} {$offlineStats.count === 1 ? 'song' : 'songs'}
    </span>
  </header>

  <div class="ui-column min-h-0 flex-1 overflow-y-auto pb-8">
    {#if $offlineNotice}
      <div class="mb-3 flex items-start gap-2 rounded-lg bg-amber-500/10 px-3 py-2 text-sm text-amber-200 ring-1 ring-amber-500/30" role="status">
        <span class="flex-1">{$offlineNotice}</span>
        <button type="button" onclick={() => offlineNotice.set(null)} class="text-amber-200/70 hover:text-amber-100" aria-label="Dismiss">✕</button>
      </div>
    {/if}

    <!-- Storage -->
    <section class="ui-island mb-4 p-4">
      <div class="flex items-baseline justify-between gap-3">
        <p class="text-sm text-primary">
          <span class="font-semibold" data-testid="downloads-used">{formatBytes(usedBytes)}</span>
          <span class="text-muted"> of {formatBytes(limitBytes)} used</span>
        </p>
        <!-- Web only: `navigator.storage.estimate()` describes the browser's
             quota, which says nothing about the native durable directory on
             iOS — showing it there would be a made-up "Device free". -->
        {#if !isNative && $offlineStorage.quotaBytes}
          <p class="text-xs text-muted">
            Device free: {formatBytes(Math.max(0, $offlineStorage.quotaBytes - ($offlineStorage.usageBytes ?? 0)))}
          </p>
        {/if}
      </div>
      <div class="mt-2 h-1.5 overflow-hidden rounded-full bg-white/10" aria-hidden="true">
        <div class="h-full rounded-full bg-accent transition-[width]" style="width: {usedPct}%"></div>
      </div>

      <p class="mb-2 mt-4 text-sm text-muted">Storage limit</p>
      <div class="flex flex-wrap gap-2">
        {#each LIMITS as gb}
          <button
            type="button"
            onclick={() => setLimit(gb)}
            class="btn-sm border border-white/15 hover:bg-white/5"
            class:chip-on={limitGb === gb}
            class:text-muted={limitGb !== gb}
          >{gb} GB</button>
        {/each}
      </div>

      <label class="mt-4 flex cursor-pointer items-center gap-3">
        <ToggleSwitch
          checked={$settings.offlineWifiOnly !== false}
          onchange={(v: boolean) => updateSetting('offlineWifiOnly', v)}
          testid="offline-wifi-only"
        />
        <div>
          <p class="text-base text-primary">Download on Wi-Fi only</p>
          <p class="text-sm text-muted">Downloads wait for Wi-Fi instead of using cellular data.</p>
        </div>
      </label>

      <p class="mt-3 text-xs text-muted">
        {#if isNative}
          Downloads are saved on this device and stay available until you remove them.
        {:else}
          Downloads are stored by your browser on this device. Browsers may clear them if storage runs
          low — keep this app installed for the best offline reliability.
        {/if}
        Offline playback uses the original files; streaming quality settings do not apply.
      </p>
    </section>

    {#if rows.length === 0}
      <div class="rounded-xl bg-white/5 px-4 py-8 text-center">
        <p class="text-sm text-primary">Nothing downloaded yet</p>
        <p class="mt-1 text-sm text-muted">
          Hold a song, album or selection and choose Download to keep it on this device.
        </p>
      </div>
    {:else}
      {#if activeRows.length > 0}
        <ul class="divide-y divide-white/5" data-testid="downloads-list">
          {#each activeRows as row (row.trackId)}
            {@render downloadRow(row)}
          {/each}
        </ul>
      {/if}

      {#each completedGroups as group (group.key)}
        <p class="mb-1 mt-4 truncate text-[11px] font-semibold uppercase tracking-widest text-muted">{group.album} · {group.artist}</p>
        <ul class="divide-y divide-white/5">
          {#each group.tracks as row (row.trackId)}
            {@render downloadRow(row)}
          {/each}
        </ul>
      {/each}

      <div class="mt-4 flex flex-wrap gap-2">
        {#if $offlineStats.stale > 0}
          <button
            type="button"
            onclick={() => void removeStaleOfflineDownloads()}
            class="rounded-full px-3 py-1.5 text-xs font-medium text-muted ring-1 ring-white/10 hover:text-primary"
          >Remove {$offlineStats.stale} unavailable</button>
        {/if}
        <button
          type="button"
          onclick={() => { confirmingRemoveAll = true }}
          class="rounded-full px-3 py-1.5 text-xs font-medium text-red-300/80 ring-1 ring-red-400/20 hover:bg-red-500/10 hover:text-red-200"
        >Remove all downloads</button>
      </div>
    {/if}
  </div>
</div>

{#if confirmingRemoveAll}
  <ModalShell ariaLabel="Remove all downloads" onclose={() => { confirmingRemoveAll = false }}>
    <div class="px-5 py-5">
      <h2 class="text-base font-bold text-primary">Remove all downloads?</h2>
      <p class="mt-2 text-sm text-muted">
        This removes {rows.length} {rows.length === 1 ? 'song' : 'songs'} ({formatBytes(usedBytes)}) from this device. They stay on your server, and you can download them again.
      </p>
      <div class="mt-5 flex justify-end gap-2">
        <button type="button" onclick={() => { confirmingRemoveAll = false }} class="btn-secondary btn-md">Keep downloads</button>
        <button
          type="button"
          onclick={() => { confirmingRemoveAll = false; void removeAllOfflineDownloads() }}
          class="btn-md rounded-lg bg-red-500/15 font-medium text-red-300 ring-1 ring-red-400/30 transition-colors hover:bg-red-500/25"
        >Remove all</button>
      </div>
    </div>
  </ModalShell>
{/if}
