<script lang="ts">
  import { contextMenuTrigger } from '../lib/contextMenuTrigger'
  import PlayAllButton from './PlayAllButton.svelte'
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

<div class="ui-edge-top relative z-10 flex items-center gap-2 px-4 py-2">
  <button onclick={navigate.back} class="-ml-2.5 rounded-full p-2.5 text-muted transition-colors hover:text-primary" aria-label="Back">
    <svg class="h-6 w-6" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M19 12H5m7-7-7 7 7 7"/></svg>
  </button>
  <div class="min-w-0 flex-1" use:contextMenuTrigger={{ onOpen: onmenu }}>
    <h2 class="line-clamp-2 text-lg font-bold leading-tight text-primary">{title}</h2>
    {#each lines as line, i (i)}
      <p class="truncate text-xs text-muted">{line}</p>
    {/each}
  </div>
  <PlayAllButton onclick={onplayall} />
</div>
