<script lang="ts">
  import type { Snippet } from 'svelte'
  import { containTab } from '../lib/focusTrap'

  /**
   * The one small panel of the player (volume, sleep timer). It opens over the
   * nearest positioned ancestor, the utility row, so every panel has the same
   * place and width whichever button opened it. Escape, a press outside and the
   * button itself close it.
   */
  let { label, value, trigger, onclose, children }: {
    label: string
    /** What is set now, beside the name. */
    value?: string
    /** The button that opened it: gets the focus back. Safari does not focus a
     *  pressed button, so it cannot be read from `document.activeElement`. */
    trigger: HTMLElement | null
    onclose: () => void
    children: Snippet
  } = $props()

  function panel(node: HTMLElement) {
    ;(node.querySelector<HTMLElement>('[role="slider"]') ?? node).focus({ preventScroll: true })
    const outside = (event: MouseEvent) => {
      const target = event.target as Node
      if (!node.contains(target) && !trigger?.contains(target)) onclose()
    }
    const keys = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        onclose()
      } else containTab(event, node)
    }
    document.addEventListener('click', outside)
    document.addEventListener('keydown', keys)
    return {
      destroy() {
        document.removeEventListener('click', outside)
        document.removeEventListener('keydown', keys)
        if (trigger?.isConnected) trigger.focus({ preventScroll: true })
      },
    }
  }
</script>

<div
  use:panel
  role="dialog"
  aria-label={label}
  tabindex="-1"
  class="absolute inset-x-4 bottom-full z-50 mb-1 rounded-2xl bg-surface-hover p-4 shadow-2xl outline-none ring-1 ring-white/10 sm:left-auto sm:w-96"
>
  <div class="mb-2 flex items-baseline justify-between gap-3">
    <h3 class="text-sm font-medium text-primary">{label}</h3>
    {#if value}<span class="text-sm tabular-nums text-muted">{value}</span>{/if}
  </div>
  {@render children()}
</div>
