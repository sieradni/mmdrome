<script lang="ts">
  import { ICONS } from '../lib/icons'
  import { tooltip } from '../lib/tooltip'

  /** Plays the whole page (album, artist, downloads). The round shape is the
   *  app's sign for play; the bright one is left to the song that is on. */
  let { onclick, testid }: { onclick: () => void; testid?: string } = $props()
</script>

<button
  type="button"
  use:tooltip
  {onclick}
  class="flex h-11 w-11 flex-shrink-0 items-center justify-center rounded-full bg-surface-raised text-primary transition-colors hover:bg-surface-raised-hover"
  aria-label="Play all"
  data-testid={testid}
>
  <svg class="h-6 w-6" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d={ICONS.play} /></svg>
</button>
