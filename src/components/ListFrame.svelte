<script lang="ts">
  import type { Snippet } from 'svelte'
  import { ICONS } from '../lib/icons'
  import { nextScrollAway, SCROLL_START, type ScrollAway } from '../lib/scrollAway'
  import { tooltip } from '../lib/tooltip'

  /**
   * What sits over a scrolling list, and how it behaves while the list moves:
   * the head (Filter, Sort), the two jump buttons, and the soft lower edge. All
   * of them follow one rule (`scrollAway.ts`), so nothing covers a song while
   * the user reads down the list, and one flick up brings everything back.
   *
   * The scroller is the child. With a head it needs `pt-12 scroll-pt-12`: the head lies over
   * the list, because a head that changed the list's height would move the rows
   * under the finger.
   */
  let { target, head, currentRow = null, rows, onjump, children }: {
    /** The scrolling element inside `children`. */
    target: HTMLElement | null
    head?: Snippet
    /** Selector of the playing row or card, when this list holds it. */
    currentRow?: string | null
    /** The list's data: a filter can move the playing row without a scroll. */
    rows?: unknown
    onjump?: () => void
    children: Snippet
  } = $props()

  const FAR_PX = 400

  let scroll = $state<ScrollAway>(SCROLL_START)
  let far = $state(false)
  let currentInView = $state(true)

  function rowInView(el: HTMLElement): boolean {
    const row = currentRow ? el.querySelector(currentRow) : null
    if (!row) return false
    const box = el.getBoundingClientRect()
    const r = row.getBoundingClientRect()
    return r.bottom > box.top && r.top < box.bottom
  }

  $effect(() => {
    if (target) scroll = SCROLL_START
  })

  $effect(() => {
    const el = target
    void currentRow
    void rows
    if (!el) return
    let frame = 0
    const look = () => {
      frame = 0
      far = el.scrollTop > FAR_PX
      currentInView = rowInView(el)
    }
    const later = () => {
      if (!frame) frame = requestAnimationFrame(look)
    }
    const onScroll = () => {
      scroll = nextScrollAway(scroll, el.scrollTop, el.scrollHeight - el.clientHeight)
      later()
    }
    later()
    el.addEventListener('scroll', onScroll, { passive: true })
    return () => {
      cancelAnimationFrame(frame)
      el.removeEventListener('scroll', onScroll)
    }
  })
</script>

{#snippet jump(label: string, onclick: () => void, icon: Snippet)}
  <button
    use:tooltip
    {onclick}
    class="flex h-12 w-12 items-center justify-center rounded-full bg-surface-raised text-primary shadow-lg transition-colors hover:bg-surface-raised-hover"
    aria-label={label}
  >{@render icon()}</button>
{/snippet}
{#snippet up()}<svg class="h-5 w-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M12 19V5m-7 7 7-7 7 7"/></svg>{/snippet}
{#snippet locate()}<svg class="h-5 w-5" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d={ICONS.locate}/></svg>{/snippet}

<div class="relative flex min-h-0 flex-1 flex-col">
  {@render children()}

  {#if head}
    <!-- right-2 leaves the scrollbar uncovered. Focus brings a head that is
         away back: Tab must never land on something out of sight. -->
    <div
      class="ui-edge-top absolute left-0 right-2 top-0 z-10 h-12 bg-background transition-transform duration-200 motion-reduce:transition-none {scroll.away ? '-translate-y-full' : ''}"
      onfocusin={() => (scroll = SCROLL_START)}
    >{@render head()}</div>
  {/if}

  <div class="ui-edge-bottom absolute bottom-0 left-0 right-2 z-10" aria-hidden="true"></div>

  <!-- Side by side: stacked, they covered the buttons of two rows. -->
  <div class="absolute bottom-5 right-4 z-20 flex gap-2 transition-[opacity,visibility] duration-150 {scroll.away ? 'invisible opacity-0' : ''}">
    {#if onjump && currentRow && !currentInView}{@render jump('Jump to currently playing track', onjump, locate)}{/if}
    {#if far}{@render jump('Scroll to top', () => target?.scrollTo({ top: 0, behavior: 'smooth' }), up)}{/if}
  </div>
</div>
