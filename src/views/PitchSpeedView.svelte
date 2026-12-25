<script lang="ts">
  import { engine } from '../lib/engineFacade'
  import {
    CENTS_MAX,
    SEMITONES_MAX,
    SPEED_PRESETS,
    SPEED_STOPS,
    clampSemitones,
    formatCents,
    formatSemitones,
    formatSpeed,
    nextStop,
    octavesToSemitones,
    speedToStop,
    splitPitch,
    stopToSpeed,
    tapeSemitones,
  } from '../lib/pitchSpeed'
  import AppSlider from '../components/AppSlider.svelte'
  import SheetHeader from '../components/SheetHeader.svelte'
  import ToggleSwitch from '../components/ToggleSwitch.svelte'

  let { onback, oncloseall }: { onback: () => void; oncloseall: () => void } = $props()

  let speed = $state(engine.speed)
  // Two values, not one split on the fly: at +50 cents the split flips to the
  // next semitone, and the slider under the finger would jump.
  let pitch = $state(splitPitch(octavesToSemitones(engine.pitchOctaves)))
  let tapeMode = $state(engine.tapeMode)
  let semitones = $derived(clampSemitones(pitch.whole + pitch.cents / 100))
  let changed = $derived(speed !== 1 || semitones !== 0)

  function setSpeed(next: number) {
    speed = next
    engine.setSpeed(next)
  }

  function setPitch(whole: number, cents = pitch.cents) {
    const w = clampSemitones(whole)
    pitch = { whole: w, cents: Math.min(CENTS_MAX, Math.max(-CENTS_MAX, Math.round((clampSemitones(w + cents / 100) - w) * 100))) || 0 }
    engine.setPitchOctaves(semitones / 12)
  }

  function setTape(on: boolean) {
    tapeMode = on
    engine.setTapeMode(on)
  }

  // Not tape mode: it is a choice of how speed works, not a value to undo.
  function resetAll() {
    setSpeed(1)
    setPitch(0, 0)
  }
</script>

{#snippet step(label: string, sign: '+' | '−', onclick: () => void, disabled: boolean)}
  <button
    type="button"
    aria-label={label}
    {disabled}
    {onclick}
    class="flex h-11 w-11 flex-shrink-0 items-center justify-center rounded-full bg-surface-raised text-primary transition-colors hover:bg-surface-raised-hover disabled:opacity-40"
  >
    <svg class="h-5 w-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d={sign === '+' ? 'M12 5v14M5 12h14' : 'M5 12h14'} /></svg>
  </button>
{/snippet}

<div class="flex h-full flex-col bg-background">
  <SheetHeader title="Pitch & Speed" onhome={oncloseall} onclose={onback}>
    <button onclick={resetAll} disabled={!changed} class="btn-quiet btn-md" aria-label="Reset speed and pitch">Reset</button>
  </SheetHeader>

  <div class="ui-column flex-1 space-y-10 overflow-y-auto pt-4">
    <section>
      <div class="flex items-baseline justify-between">
        <h3 class="text-base font-medium text-primary">Speed</h3>
        <span class="text-2xl font-semibold tabular-nums text-primary" data-testid="speed-value">{formatSpeed(speed)}</span>
      </div>
      <div class="mt-2 flex items-center gap-3">
        {@render step('Slower', '−', () => setSpeed(nextStop(speed, -1)), speed <= SPEED_STOPS[0])}
        <AppSlider
          value={speedToStop(speed)}
          min={0}
          max={SPEED_STOPS.length - 1}
          step={1}
          mark={speedToStop(1)}
          fromMark
          label="Playback speed"
          valueText={(stop) => formatSpeed(stopToSpeed(stop))}
          onInput={(stop) => setSpeed(stopToSpeed(stop))}
        />
        {@render step('Faster', '+', () => setSpeed(nextStop(speed, 1)), speed >= SPEED_STOPS[SPEED_STOPS.length - 1])}
      </div>
      <div class="mt-3 grid grid-cols-6 gap-2">
        {#each SPEED_PRESETS as preset (preset)}
          <button
            type="button"
            onclick={() => setSpeed(preset)}
            aria-pressed={speed === preset}
            class="h-11 rounded-lg text-sm font-medium tabular-nums {speed === preset ? 'chip-on' : 'bg-surface text-muted hover:text-primary'}"
          >{formatSpeed(preset)}</button>
        {/each}
      </div>
    </section>

    <section>
      <div class="flex items-baseline justify-between">
        <h3 class="text-base font-medium text-primary">Pitch</h3>
        <span class="text-2xl font-semibold tabular-nums {tapeMode ? 'text-muted' : 'text-primary'}" data-testid="pitch-value">{formatSemitones(tapeMode ? tapeSemitones(speed) : semitones)}</span>
      </div>
      <div class="mt-2 flex items-center gap-3">
        {@render step('Lower', '−', () => setPitch(pitch.whole - 1), tapeMode || pitch.whole <= -SEMITONES_MAX)}
        <AppSlider
          value={tapeMode ? tapeSemitones(speed) : pitch.whole}
          min={-SEMITONES_MAX}
          max={SEMITONES_MAX}
          step={1}
          mark={0}
          fromMark
          label="Pitch"
          valueText={formatSemitones}
          onInput={(whole) => setPitch(whole)}
          disabled={tapeMode}
        />
        {@render step('Higher', '+', () => setPitch(pitch.whole + 1), tapeMode || pitch.whole >= SEMITONES_MAX)}
      </div>
      <div class="mt-4 flex items-baseline justify-between">
        <h4 class="text-sm font-medium text-muted">Fine tune</h4>
        <span class="text-sm tabular-nums text-muted" data-testid="cents-value">{formatCents(tapeMode ? 0 : pitch.cents)}</span>
      </div>
      <div class="flex items-center gap-3">
        {@render step('A little lower', '−', () => setPitch(pitch.whole, pitch.cents - 1), tapeMode || pitch.cents <= -CENTS_MAX)}
        <AppSlider
          value={tapeMode ? 0 : pitch.cents}
          min={-CENTS_MAX}
          max={CENTS_MAX}
          step={1}
          mark={0}
          fromMark
          label="Fine tune"
          valueText={formatCents}
          onInput={(cents) => setPitch(pitch.whole, cents)}
          disabled={tapeMode}
        />
        {@render step('A little higher', '+', () => setPitch(pitch.whole, pitch.cents + 1), tapeMode || pitch.cents >= CENTS_MAX)}
      </div>
    </section>

    <div class="flex items-center justify-between gap-4">
      <div>
        <p class="text-base font-medium text-primary">Tape mode</p>
        <p class="text-sm text-muted">Speed changes the pitch too, like a tape or a record</p>
      </div>
      <ToggleSwitch checked={tapeMode} label="Tape mode" onchange={setTape} />
    </div>
  </div>
</div>
