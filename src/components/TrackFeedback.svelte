<script lang="ts">
  import { metadataCache, type Track } from '../stores/appState'
  import { commitFeedback } from '../lib/feedbackService'
  import { ratingAfterStarPress, starSegments } from '../lib/stars'
  import { tooltip } from '../lib/tooltip'

  /** Rate and love a song in one press. The sheets keep the slider for the
   *  half stars this cannot set. */
  let { track }: { track: Track } = $props()

  let meta = $derived($metadataCache.get(track.trackId))
  let rating = $derived(meta?.rating ?? 0)
  let loved = $derived(meta?.loved ?? false)
</script>

<div class="flex items-center justify-between">
  <div class="-ml-1.5 flex" role="group" aria-label="Rating">
    {#each starSegments(rating) as segment, i (i)}
      {@const star = i + 1}
      <button
        type="button"
        class="rounded-full p-1.5 transition-transform active:scale-90"
        aria-label={star === 1 ? 'Rate 1 star' : `Rate ${star} stars`}
        aria-pressed={rating === star * 20}
        onclick={() => commitFeedback(track, ratingAfterStarPress(rating, star), loved)}
      >
        <svg class="h-6 w-6" viewBox="0 0 24 24" aria-hidden="true">
          <defs>
            <linearGradient id="now-playing-half-star">
              <stop offset="50%" stop-color="#facc15" />
              <stop offset="50%" stop-color="transparent" />
            </linearGradient>
          </defs>
          <path
            d="M12 2L15.09 8.26L22 9.27L17 14.14L18.18 21.02L12 17.77L5.82 21.02L7 14.14L2 9.27L8.91 8.26Z"
            fill={segment === 'full' ? '#facc15' : segment === 'half' ? 'url(#now-playing-half-star)' : 'none'}
            stroke={segment === 'empty' ? '#666' : '#facc15'}
            stroke-width="1.25"
          />
        </svg>
      </button>
    {/each}
  </div>
  <button
    type="button"
    use:tooltip
    class="-mr-2 rounded-full p-2 transition-colors {loved ? 'text-red-400' : 'text-muted hover:text-primary'}"
    aria-label="Loved"
    aria-pressed={loved}
    onclick={() => commitFeedback(track, rating, !loved)}
  >
    <svg class="h-7 w-7" viewBox="0 0 24 24" fill={loved ? 'currentColor' : 'none'} stroke="currentColor" stroke-width="1.75" aria-hidden="true">
      <path d="M12 21.35l-1.45-1.32C5.4 15.36 2 12.28 2 8.5 2 5.42 4.42 3 7.5 3c1.74 0 3.41.81 4.5 2.09C13.09 3.81 14.76 3 16.5 3 19.58 3 22 5.42 22 8.5c0 3.78-3.4 6.86-8.55 11.54L12 21.35z" />
    </svg>
  </button>
</div>
