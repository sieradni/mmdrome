<script lang="ts">
  /**
   * The ten bands: a knob for each, joined by the line that is heard.
   *
   * The whole height of a column is its slider, and a press jumps there, like
   * every slider in the app. Drawn here and not made of range inputs, which
   * browsers turn upright in three different ways or not at all.
   */
  import { formatDb, formatHz, shortHz } from '../lib/eq/apoDescribe'
  import { BAND_FREQUENCIES, BAND_MAX_DB, BAND_STEP_DB, clampBandGain } from '../lib/eq/eqBands'
  import { spectrumOutline } from '../lib/eq/eqGraph'

  interface Props {
    gains: number[]
    /** Nothing here is heard, because the equalizer is off. */
    dimmed?: boolean
    spectrum?: Float32Array | null
    onchange: (gains: number[]) => void
  }

  let { gains, dimmed = false, spectrum = null, onchange }: Props = $props()

  /** Room above for the values and below for the frequencies. */
  const TOP = 34
  const BOTTOM = 34
  const DOUBLE_TAP_MS = 300

  let svg: SVGSVGElement | undefined = $state()
  let width = $state(340)
  let height = $state(300)

  const column = $derived(width / BAND_FREQUENCIES.length)
  const middleOf = $derived((band: number) => column * (band + 0.5))
  const perDb = $derived((height - TOP - BOTTOM) / (2 * BAND_MAX_DB))
  const yOf = $derived((db: number) => TOP + (BAND_MAX_DB - db) * perDb)
  /** The bands are octaves apart, so the columns are a log axis as well. */
  const xOf = $derived((hz: number) => middleOf(Math.log2(hz / BAND_FREQUENCIES[0])))

  const line = $derived(
    [`M0 ${yOf(gains[0])}`, ...gains.map((db, i) => `L${middleOf(i)} ${yOf(db)}`), `L${width} ${yOf(gains[gains.length - 1])}`].join('')
  )

  /** The band each finger holds. */
  const held = new Map<number, number>()
  let lastTap = { band: -1, at: 0 }

  function set(band: number, db: number): void {
    const next = clampBandGain(db)
    if (next !== gains[band]) onchange(gains.map((g, i) => (i === band ? next : g)))
  }

  function at(event: PointerEvent): { band: number; db: number } {
    const box = svg!.getBoundingClientRect()
    const band = Math.floor((event.clientX - box.left) / column)
    return {
      band: Math.min(BAND_FREQUENCIES.length - 1, Math.max(0, band)),
      db: BAND_MAX_DB - (event.clientY - box.top - TOP) / perDb,
    }
  }

  function press(event: PointerEvent): void {
    if (event.button !== 0) return
    event.preventDefault()
    const { band, db } = at(event)
    svg!.querySelector<SVGElement>(`[data-eq-band="${BAND_FREQUENCIES[band]}"]`)?.focus({ preventScroll: true })
    const again = lastTap.band === band && event.timeStamp - lastTap.at < DOUBLE_TAP_MS
    lastTap = { band, at: again ? 0 : event.timeStamp }
    if (again) return set(band, 0)
    held.set(event.pointerId, band)
    try {
      svg!.setPointerCapture(event.pointerId)
    } catch {
      // A pointer that is already up again. The drag just ends at the edge.
    }
    set(band, db)
  }

  function drag(event: PointerEvent): void {
    const band = held.get(event.pointerId)
    if (band !== undefined) set(band, at(event).db)
  }

  function release(event: PointerEvent): void {
    held.delete(event.pointerId)
  }

  function step(event: KeyboardEvent, band: number): void {
    const to: Record<string, number> = {
      ArrowUp: gains[band] + BAND_STEP_DB,
      ArrowRight: gains[band] + BAND_STEP_DB,
      ArrowDown: gains[band] - BAND_STEP_DB,
      ArrowLeft: gains[band] - BAND_STEP_DB,
      PageUp: gains[band] + 3,
      PageDown: gains[band] - 3,
      Home: -BAND_MAX_DB,
      End: BAND_MAX_DB,
      Backspace: 0,
      Delete: 0,
    }
    if (!Object.hasOwn(to, event.key)) return
    event.preventDefault()
    set(band, to[event.key])
  }

  /** +6, −2.5, 0 */
  const shortDb = (db: number) => formatDb(db).replace(/(\.0)? dB$/, '')
</script>

<div class="relative" bind:clientWidth={width} bind:clientHeight={height}>
  <!-- svelte-ignore a11y_no_static_element_interactions -- each band is a slider with its own keys -->
  <svg
    bind:this={svg}
    class="absolute inset-0 h-full w-full cursor-ns-resize touch-none select-none text-[11px] tabular-nums transition-opacity {dimmed
      ? 'opacity-40'
      : ''}"
    onpointerdown={press}
    onpointermove={drag}
    onpointerup={release}
    onpointercancel={release}
  >
    {#if spectrum}
      <svg x="0" y={yOf(BAND_MAX_DB)} {width} height={yOf(-BAND_MAX_DB) - yOf(BAND_MAX_DB)}>
        <path
          class="fill-accent/15"
          d={spectrumOutline(spectrum, xOf, yOf(-BAND_MAX_DB) - yOf(BAND_MAX_DB), 0.6 * (yOf(-BAND_MAX_DB) - yOf(BAND_MAX_DB)))}
        />
      </svg>
    {/if}

    {#each [BAND_MAX_DB, BAND_MAX_DB / 2, 0, -BAND_MAX_DB / 2, -BAND_MAX_DB] as db (db)}
      <line x1="0" x2={width} y1={yOf(db)} y2={yOf(db)} class={db ? 'stroke-white/10' : 'stroke-white/30'} />
    {/each}
    {#each BAND_FREQUENCIES as hz, band (hz)}
      <line
        x1={middleOf(band)}
        x2={middleOf(band)}
        y1={yOf(BAND_MAX_DB)}
        y2={yOf(-BAND_MAX_DB)}
        stroke-width="3"
        stroke-linecap="round"
        class="stroke-white/15"
      />
    {/each}

    <path d={line} fill="none" stroke-width="2" stroke-linejoin="round" class="stroke-accent" />

    {#each BAND_FREQUENCIES as hz, band (hz)}
      {@const x = middleOf(band)}
      {@const db = gains[band]}
      <g
        role="slider"
        tabindex="0"
        data-eq-band={hz}
        aria-label={formatHz(hz)}
        aria-orientation="vertical"
        aria-valuemin={-BAND_MAX_DB}
        aria-valuemax={BAND_MAX_DB}
        aria-valuenow={db}
        aria-valuetext={formatDb(db)}
        class="group outline-none"
        onkeydown={(event) => step(event, band)}
      >
        <rect x={x - column / 2} y="0" width={column} {height} fill="transparent" />
        <text {x} y="14" text-anchor="middle" class={db ? 'fill-primary' : 'fill-muted'}>{shortDb(db)}</text>
        <circle cx={x} cy={yOf(db)} r="12" fill="none" stroke-width="2" class="stroke-accent-ring-strong opacity-0 group-focus-visible:opacity-100" />
        <circle cx={x} cy={yOf(db)} r="8" stroke-width="2" class="fill-accent stroke-background" />
        <text {x} y={height - 6} text-anchor="middle" class="fill-muted">{shortHz(hz)}</text>
      </g>
    {/each}
  </svg>
</div>
