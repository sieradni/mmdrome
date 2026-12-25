<script lang="ts">
  import { engine } from '../lib/engineFacade'
  import AppSlider from '../components/AppSlider.svelte'
  import SheetHeader from '../components/SheetHeader.svelte'

  let { onback, oncloseall }: { onback: () => void; oncloseall: () => void } = $props()

  let sliderVal = $state(speedToSlider(engine.speed))
  let pitch = $state(engine.pitchOctaves)
  let tapeMode = $state(engine.tapeMode)
  let snapTolerance = $state(engine.snapTolerance)

  let speed = $derived(sliderToSpeed(sliderVal))

  function sliderToSpeed(val: number): number {
    if (val <= 50) return 0.2 * Math.pow(5, val / 50)
    return Math.pow(4, (val - 50) / 50)
  }

  function speedToSlider(s: number): number {
    if (s <= 1) return 50 * Math.log(s / 0.2) / Math.log(5)
    return 50 + 50 * Math.log(s) / Math.log(4)
  }

  function updateSpeed() {
    engine.setSpeed(speed)
  }

  function updatePitch() {
    engine.setPitchOctaves(pitch)
    // Reflect the snapped value back so the thumb sticks to the semitone grid
    // (the engine may quantize the raw slider value to the nearest semitone).
    pitch = engine.pitchOctaves
  }

  function updateSnapTolerance() {
    engine.setSnapTolerance(snapTolerance)
    // Widening the tolerance can re-snap the current pitch — reflect the
    // effective value so the slider/display never show a stale off-grid pitch.
    pitch = engine.pitchOctaves
  }

  function toggleTape() {
    tapeMode = !tapeMode
    engine.setTapeMode(tapeMode)
  }

  function resetAll() {
    sliderVal = 50
    pitch = 0
    engine.setSpeed(1)
    engine.setPitchOctaves(0)
  }
</script>

<div class="flex h-full flex-col bg-background">
  <SheetHeader title="Pitch & Speed" onhome={oncloseall} onclose={onback}>
    <button
      onclick={resetAll}
      class="rounded-lg px-2 py-1 text-xs text-muted transition-colors hover:text-primary"
      aria-label="Reset speed and pitch"
    >Reset</button>
  </SheetHeader>

  <div class="ui-column flex-1 space-y-8 overflow-y-auto">
    <!-- Speed -->
    <div class="space-y-3">
      <div class="flex items-center justify-between">
        <p class="text-xs font-medium text-muted uppercase tracking-wider">Speed</p>
        <span class="text-sm tabular-nums text-primary">{speed.toFixed(2)}x</span>
      </div>
      <AppSlider
        bind:value={sliderVal}
        min={0}
        max={100}
        step={0.1}
        label="Playback speed"
        valueText={() => `${speed.toFixed(2)}x`}
        onInput={updateSpeed}
        class="w-full"
      />
      <div class="flex justify-between text-xs text-muted">
        <span>0.2x</span>
        <span>1x</span>
        <span>4x</span>
      </div>
    </div>

    <!-- Pitch -->
    <div class="space-y-3" class:opacity-40={tapeMode}>
      <div class="flex items-center justify-between">
        <p class="text-xs font-medium text-muted uppercase tracking-wider">Pitch</p>
        <span class="text-sm tabular-nums text-primary">{pitch > 0 ? '+' : ''}{pitch.toFixed(2)} oct</span>
      </div>
      <AppSlider
        bind:value={pitch}
        min={-2}
        max={2}
        step={0.01}
        label="Pitch"
        valueText={(v) => `${v > 0 ? '+' : ''}${v.toFixed(2)} oct`}
        onInput={updatePitch}
        disabled={tapeMode}
        class="w-full"
      />
      <div class="flex justify-between text-xs text-muted">
        <span>-2</span>
        <span>0</span>
        <span>+2</span>
      </div>
    </div>

    <!-- Snap Tolerance -->
    <div class="space-y-3" class:opacity-40={tapeMode}>
      <div class="flex items-center justify-between">
        <div>
          <p class="text-sm font-medium text-primary">Snap Tolerance</p>
          <p class="text-xs text-muted">Pitch snaps to semitones when close</p>
        </div>
        <span class="text-sm tabular-nums text-primary">{snapTolerance.toFixed(2)} st</span>
      </div>
      <AppSlider
        bind:value={snapTolerance}
        min={0}
        max={0.5}
        step={0.01}
        label="Snap tolerance"
        onInput={updateSnapTolerance}
        disabled={tapeMode}
        class="w-full"
      />
      <div class="flex justify-between text-xs text-muted">
        <span>Off</span>
        <span>0.25 st</span>
        <span>Always</span>
      </div>
    </div>

    <!-- Tape Mode -->
    <div class="space-y-3 pt-2">
      <div class="flex items-center justify-between">
        <div>
          <p class="text-sm font-medium text-primary">Tape Mode</p>
          <p class="text-xs text-muted">Pitch follows speed when enabled</p>
        </div>
        <button
          onclick={toggleTape}
          aria-label={tapeMode ? 'Disable tape mode' : 'Enable tape mode'}
          class={"relative h-6 w-11 rounded-full transition-colors" + (tapeMode ? ' bg-accent' : ' bg-white/20')}
        >
          <span class={"absolute left-0.5 top-0.5 h-5 w-5 rounded-full bg-white transition-transform" + (tapeMode ? ' translate-x-5' : '')}></span>
        </button>
      </div>
    </div>
  </div>
</div>
