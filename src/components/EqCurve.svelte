<script lang="ts">
  /**
   * The curve of a config, with the points of it that can be dragged.
   *
   * It shows the level before headroom. The levels in view stay as they are
   * while a point is dragged: a scale that follows the curve moves every other
   * point under the finger. Only when the curve has left the view does it grow,
   * once the finger is up.
   */
  import { untrack } from 'svelte'
  import { shortHz } from '../lib/eq/apoDescribe'
  import {
    fitRange,
    frequencyAt,
    frequencyLines,
    FULL_VIEW,
    levelLines,
    panView,
    pastSlop,
    positionOf,
    roundFrequency,
    spectrumOutline,
    stepRange,
    zoomView,
    type CurveDot,
    type GraphView,
    type LevelRange,
  } from '../lib/eq/eqGraph'
  import type { EqOp } from '../lib/eq/eqOps'
  import { logFrequencies, MAX_FREQUENCY, MIN_FREQUENCY, responseDb } from '../lib/eq/eqResponse'

  interface Props {
    ops: EqOp[]
    sampleRate: number
    dots?: CurveDot[]
    /** Nothing here is heard, because the equalizer is off. */
    dimmed?: boolean
    spectrum?: Float32Array | null
    /** A new value fits the levels to the curve and shows all frequencies. */
    fit: unknown
    /** The point's new place. `db` is null for one without a gain. */
    ondrag?: (key: string, hz: number, db: number | null) => void
    onpick?: (key: string) => void
  }

  let { ops, sampleRate, dots = [], dimmed = false, spectrum = null, fit, ondrag, onpick }: Props = $props()

  const LEFT = 30
  /** Room for the zoom buttons, which would hide a point on the plot. */
  const RIGHT = 30
  const TOP = 8
  const BOTTOM = 20
  /** How close a finger has to be to a point to take it. */
  const REACH = 22
  const MAX_DRAG_DB = 24
  const ZOOMS = [
    { steps: -1, label: 'Zoom in vertically', icon: 'M12 5v14M5 12h14' },
    { steps: 1, label: 'Zoom out vertically', icon: 'M5 12h14' },
  ] as const

  let svg: SVGSVGElement | undefined = $state()
  let width = $state(340)
  let height = $state(180)
  const plotWidth = $derived(Math.max(1, width - LEFT - RIGHT))
  const plotHeight = $derived(Math.max(1, height - TOP - BOTTOM))

  let view = $state.raw<GraphView>(FULL_VIEW)
  let range = $state.raw<LevelRange>({ low: -6, high: 6 })
  let dragging = $state<string | null>(null)

  const whole = $derived.by(() => {
    const { left, right } = responseDb(ops, sampleRate, logFrequencies(200))
    return fitRange([...left, ...right])
  })
  let known: LevelRange | null = null
  let fitted: unknown

  $effect.pre(() => {
    if (dragging !== null) return
    const before = known
    known = whole
    if (!before || fit !== fitted) {
      fitted = fit
      range = whole
      view = FULL_VIEW
    } else if (whole.low < before.low || whole.high > before.high) {
      const now = untrack(() => range)
      range = { low: Math.min(now.low, whole.low), high: Math.max(now.high, whole.high) }
    }
  })

  /** Inside the plot, which is a frame of its own and cuts off what is out of view. */
  const xOf = $derived((hz: number) => positionOf(view, hz) * plotWidth)
  const yOf = $derived((db: number) => ((range.high - db) / (range.high - range.low)) * plotHeight)

  const shownDots = $derived(dots.filter((d) => d.hz >= view.from && d.hz <= view.to))
  /** The points are on the grid themselves, so each one sits exactly on its curve. */
  const grid = $derived(
    Float64Array.from([...logFrequencies(400, view.from, view.to), ...shownDots.map((d) => d.hz)]).sort()
  )
  const response = $derived(responseDb(ops, sampleRate, grid))
  const levelAt = $derived((dot: CurveDot) => (dot.side ? response.right : response.left)[grid.indexOf(dot.hz)])

  function curve(levels: Float64Array): string {
    // Far outside the plot is far enough. A notch would reach −200 dB.
    const near = (db: number) => Math.min(range.high + 12, Math.max(range.low - 12, db))
    return `M${Array.from(levels, (db, i) => `${xOf(grid[i]).toFixed(1)} ${yOf(near(db)).toFixed(1)}`).join('L')}`
  }
  const left = $derived(curve(response.left))
  const right = $derived(response.right === response.left ? '' : curve(response.right))

  const inPlot = (y: number) => Math.min(plotHeight, Math.max(0, y))
  const levelText = (db: number) => (db > 0 ? `+${db}` : `${db}`.replace('-', '−'))
  const highest = $derived(Math.max(...response.left, ...response.right))

  // ── Fingers and the mouse ─────────────────────────────────────────────

  interface Spot {
    x: number
    y: number
  }
  const pointers = new Map<number, Spot>()
  let drag: { dot: CurveDot; from: Spot; slop: number } | null = null
  let focused = $state<string | null>(null)
  /** The point a press without a drag was on. */
  let tapped: string | null = null

  const active = $derived(dots.find((d) => d.key === (dragging ?? focused)))

  function spotOf(event: MouseEvent): Spot {
    const box = svg!.getBoundingClientRect()
    return { x: event.clientX - box.left - LEFT, y: event.clientY - box.top - TOP }
  }

  function nearestDot({ x, y }: Spot): CurveDot | null {
    const distance = (d: CurveDot) => Math.hypot(xOf(d.hz) - x, inPlot(yOf(levelAt(d))) - y)
    const nearest = shownDots.reduce<CurveDot | null>((best, d) => (!best || distance(d) < distance(best) ? d : best), null)
    return nearest && distance(nearest) <= REACH ? nearest : null
  }

  function press(event: PointerEvent): void {
    if (event.button !== 0) return
    const spot = spotOf(event)
    pointers.set(event.pointerId, spot)
    try {
      svg!.setPointerCapture(event.pointerId)
    } catch {
      // A pointer that is already up again. The drag just ends at the edge.
    }
    tapped = null
    drag = null
    dragging = null
    const dot = pointers.size === 1 ? nearestDot(spot) : null
    if (!dot) return
    event.preventDefault()
    drag = { dot, from: spot, slop: event.pointerType === 'mouse' ? 3 : 8 }
    tapped = dot.key
    svg!.querySelector<SVGElement>(`[data-eq-dot="${dot.key}"]`)?.focus({ preventScroll: true })
  }

  function move(event: PointerEvent): void {
    const before = pointers.get(event.pointerId)
    if (!before) return
    const spot = spotOf(event)
    pointers.set(event.pointerId, spot)
    if (drag) return dragTo(spot)
    if (pointers.size === 1) view = panView(view, (before.x - spot.x) / plotWidth)
    if (pointers.size === 2) pinch(event.pointerId, before, spot)
  }

  function dragTo(spot: Spot): void {
    if (!drag || !ondrag) return
    const { dot, from, slop } = drag
    const across = dot.fixed ? 0 : pastSlop(spot.x - from.x, slop)
    const up = dot.db === null ? 0 : pastSlop(from.y - spot.y, slop)
    if (!dragging && !across && !up) return
    dragging = dot.key
    tapped = null
    const hz = across ? roundFrequency(frequencyAt(view, positionOf(view, dot.hz) + across / plotWidth)) : dot.hz
    const db = dot.db === null ? null : dot.db + (up / plotHeight) * (range.high - range.low)
    put(dot, hz, db)
  }

  function put(dot: CurveDot, hz: number, db: number | null): void {
    const limit = Math.max(MAX_DRAG_DB, Math.abs(dot.db ?? 0))
    const level = db === null ? null : Math.round(Math.min(limit, Math.max(-limit, db)) * 10) / 10
    ondrag?.(dot.key, Math.min(MAX_FREQUENCY, Math.max(MIN_FREQUENCY, hz)), level)
  }

  /** Two fingers side by side zoom the frequencies, one above the other the levels. */
  function pinch(id: number, before: Spot, now: Spot): void {
    const other = [...pointers].find(([key]) => key !== id)![1]
    const spread = (spot: Spot) => Math.hypot(spot.x - other.x, spot.y - other.y)
    const factor = spread(before) / Math.max(1, spread(now))
    if (Math.abs(now.x - other.x) >= Math.abs(now.y - other.y)) {
      view = zoomView(view, factor, (now.x + other.x) / 2 / plotWidth)
      return
    }
    levelPinch *= factor
    if (levelPinch > 0.75 && levelPinch < 1.33) return
    range = stepRange(range, levelPinch > 1 ? 1 : -1)
    levelPinch = 1
  }
  let levelPinch = 1

  function release(event: PointerEvent): void {
    pointers.delete(event.pointerId)
    drag = null
    dragging = null
    if (event.type === 'pointercancel') tapped = null
  }

  /** A click comes after the release, so a dialog that opens here is not hit by it. */
  function click(): void {
    if (tapped !== null) onpick?.(tapped)
    tapped = null
  }

  function wheel(event: WheelEvent): void {
    const next = zoomView(view, Math.exp(event.deltaY * 0.0018), spotOf(event).x / plotWidth)
    // At its limits the wheel belongs to the page again.
    if (next === view) return
    event.preventDefault()
    view = next
  }

  function key(event: KeyboardEvent, dot: CurveDot): void {
    const semitones = event.shiftKey ? 0.25 : 1
    const step = event.shiftKey ? 0.1 : 0.5
    if (event.key === 'Enter' || event.key === ' ') onpick?.(dot.key)
    else if (event.key === 'ArrowUp' && dot.db !== null) put(dot, dot.hz, dot.db + step)
    else if (event.key === 'ArrowDown' && dot.db !== null) put(dot, dot.hz, dot.db - step)
    else if (event.key === 'ArrowRight' && !dot.fixed) put(dot, roundFrequency(dot.hz * 2 ** (semitones / 12)), dot.db)
    else if (event.key === 'ArrowLeft' && !dot.fixed) put(dot, roundFrequency(dot.hz / 2 ** (semitones / 12)), dot.db)
    else return
    event.preventDefault()
  }
</script>

<div class="relative" bind:clientWidth={width} bind:clientHeight={height}>
  <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_noninteractive_element_interactions -- each point has its own keys -->
  <svg
    bind:this={svg}
    role="group"
    aria-label="Response curve, highest point {levelText(Number(highest.toFixed(1)))} dB before headroom"
    class="absolute inset-0 h-full w-full touch-none select-none text-[11px] tabular-nums"
    onpointerdown={press}
    onpointermove={move}
    onpointerup={release}
    onpointercancel={release}
    onclick={click}
    onwheel={wheel}
  >
    {#each levelLines(range) as db (db)}
      <line x1={LEFT} x2={LEFT + plotWidth} y1={TOP + yOf(db)} y2={TOP + yOf(db)} class={db ? 'stroke-white/10' : 'stroke-white/30'} />
      <text x={LEFT - 6} y={TOP + yOf(db)} dy="0.35em" text-anchor="end" class="fill-muted">{levelText(db)}</text>
    {/each}
    {#each frequencyLines(view) as hz (hz)}
      <line x1={LEFT + xOf(hz)} x2={LEFT + xOf(hz)} y1={TOP} y2={TOP + plotHeight} class="stroke-white/10" />
      <text x={LEFT + xOf(hz)} y={height - 5} text-anchor="middle" class="fill-muted">{shortHz(hz)}</text>
    {/each}

    <svg x={LEFT} y={TOP} width={plotWidth} height={plotHeight}>
      {#if spectrum}
        <path class="fill-accent/15" d={spectrumOutline(spectrum, xOf, plotHeight, 0.6 * plotHeight)} />
      {/if}
      <g fill="none" stroke-width="2" stroke-linejoin="round" class="stroke-accent transition-opacity {dimmed ? 'opacity-40' : ''}">
        {#if right}<path d={right} stroke-dasharray="5 4" />{/if}
        <path d={left} />
      </g>
    </svg>

    <g transform="translate({LEFT} {TOP})" class="transition-opacity {dimmed ? 'opacity-40' : ''}">
      {#each shownDots as dot (dot.key)}
        {@const x = xOf(dot.hz)}
        {@const y = inPlot(yOf(levelAt(dot)))}
        <g
          role="button"
          tabindex="0"
          data-eq-dot={dot.key}
          aria-label="{dot.label}, edit"
          class="group cursor-grab outline-none active:cursor-grabbing"
          onkeydown={(event) => key(event, dot)}
          onfocus={() => (focused = dot.key)}
          onblur={() => (focused = null)}
        >
          <circle cx={x} cy={y} r="14" fill="transparent" />
          <circle cx={x} cy={y} r="10" fill="none" stroke-width="2" class="stroke-accent-ring-strong opacity-0 group-focus-visible:opacity-100" />
          <circle
            cx={x}
            cy={y}
            r={dot.key === dragging ? 7 : 5}
            stroke-width="2"
            class="stroke-accent {dot.key === active?.key ? 'fill-accent' : 'fill-background'}"
          />
        </g>
      {/each}
    </g>

    <g class="fill-primary stroke-background" stroke-width="4" paint-order="stroke">
      {#if active}
        <text x={LEFT + 6} y={TOP + 14}>{active.label}</text>
      {:else if right}
        <text x={LEFT + 6} y={TOP + 14}>Left solid, right dashed</text>
      {/if}
    </g>
  </svg>

  <div class="absolute -right-1 top-1 flex flex-col">
    {#each ZOOMS as { steps, label, icon } (label)}
      {@const next = stepRange(range, steps)}
      <button
        type="button"
        aria-label={label}
        title={label}
        disabled={next.low === range.low && next.high === range.high}
        onclick={() => (range = next)}
        class="flex h-9 w-8 items-center justify-center rounded-full text-muted transition-colors hover:text-primary disabled:opacity-40"
      >
        <svg class="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d={icon} /></svg>
      </button>
    {/each}
  </div>
  {#if view !== FULL_VIEW}
    <button
      type="button"
      onclick={() => (view = FULL_VIEW)}
      class="absolute right-9 top-3 rounded-full bg-surface-raised/90 px-2.5 py-1 text-xs text-primary"
    >All frequencies</button>
  {/if}
</div>
