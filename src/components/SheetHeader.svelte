<script lang="ts">
  import type { Snippet } from 'svelte'

  /** The head of a full-screen sheet opened from the player: its name, any
   *  action of its own, straight to the library, and close. */
  let { title, onhome, onclose, children }: {
    title: string
    onhome: () => void
    onclose: () => void
    children?: Snippet
  } = $props()
</script>

<div class="ui-column flex items-center justify-between py-3">
  <h2 class="text-base font-bold text-primary">{title}</h2>
  <div class="flex items-center gap-1">
    {@render children?.()}
    <button type="button" onclick={onhome} class="rounded-full p-2.5 text-muted transition-colors hover:text-primary" aria-label="Library">
      <svg class="h-6 w-6" viewBox="0 0 24 24" fill="currentColor"><path d="M10 20v-6h4v6h5v-8h3L12 3 2 12h3v8z" /></svg>
    </button>
    <button type="button" onclick={onclose} class="-mr-2.5 rounded-full p-2.5 text-muted transition-colors hover:text-primary" aria-label="Close">
      <svg class="h-6 w-6" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M6 6l12 12M18 6l-12 12" /></svg>
    </button>
  </div>
</div>
