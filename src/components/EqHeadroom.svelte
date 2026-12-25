<script lang="ts">
  /** The level that is taken away so that boosts have room. */
  import { engine } from '../lib/engineFacade'
  import { formatDb } from '../lib/eq/apoDescribe'
  import type { EqPreset } from '../lib/eq/eqModel'
  import { settingHeadroomDb } from '../lib/eq/eqSound'
  import { eqHeadroom } from '../lib/eq/eqStore'
  import ToggleSwitch from './ToggleSwitch.svelte'

  let { setting }: { setting: EqPreset } = $props()

  const { sampleRate } = engine
  const over = $derived(settingHeadroomDb(setting, $sampleRate))
  /** A tenth of a dB is not worth a warning. */
  const loud = $derived(!$eqHeadroom && over >= 0.1)
</script>

<div class="flex items-center gap-3 py-2" data-testid="eq-headroom">
  <div class="min-w-0 flex-1">
    <p class="text-sm text-primary">Headroom</p>
    <p class="text-xs {loud ? 'text-amber-300' : 'text-muted'}">
      {loud ? `Loud songs can distort. The curve goes up to ${formatDb(over)}.` : 'Keeps boosts from distorting.'}
    </p>
  </div>
  {#if $eqHeadroom}
    <span class="shrink-0 text-sm tabular-nums text-primary">{formatDb(-over)}</span>
  {/if}
  <ToggleSwitch checked={$eqHeadroom} label="Headroom" onchange={(on) => ($eqHeadroom = on)} />
</div>
