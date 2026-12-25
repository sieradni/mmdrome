<script lang="ts">
  import { contextMenuTrigger } from '../lib/contextMenuTrigger'
  import { ICONS } from '../lib/icons'
  import { navigate } from '../lib/navigation'

  /** The head of an open album or artist: its name, and Play all. */
  let { title, lines = [], onplayall, onmenu }: {
    title: string
    /** Facts under the title, one line each. */
    lines?: string[]
    onplayall: () => void
    /** Hold / right-click on the title opens the group's menu (C12). */
    onmenu: (position: { x: number; y: number }, trigger: HTMLElement) => void
  } = $props()
</script>

<div class="flex items-center gap-3 border-b border-white/10 px-4 py-2">
  <button onclick={navigate.back} class="rounded-full p-2 text-muted transition-colors hover:text-primary" aria-label="Back">
    <svg class="h-6 w-6" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M19 12H5m7-7-7 7 7 7"/></svg>
  </button>
  <div class="min-w-0 flex-1" use:contextMenuTrigger={{ onOpen: onmenu }}>
    <h2 class="line-clamp-2 text-lg font-bold leading-tight text-primary">{title}</h2>
    {#each lines as line, i (i)}
      <p class="truncate text-xs text-muted">{line}</p>
    {/each}
  </div>
  <button onclick={onplayall} class="flex flex-shrink-0 items-center gap-1.5 rounded-full bg-surface-hover px-4 py-2 text-sm font-medium text-primary transition-opacity hover:opacity-80" aria-label="Play all">
    <svg class="h-4 w-4" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d={ICONS.play} /></svg>
    Play All
  </button>
</div>
