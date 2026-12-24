<script lang="ts">
  import { engine } from '../lib/engineFacade'
  import EqGraph from '../components/EqGraph.svelte'
  import EqSlider from '../components/EqSlider.svelte'
  import AppSlider from '../components/AppSlider.svelte'
  import EqSheetModal from '../components/EqSheetModal.svelte'
  import {
    activePresetId,
    userPresets,
    eqBypassed,
    workingEq,
    editWorkingEq,
    resetWorkingEq,
    deleteUserPreset,
    saveEqSession,
    applyPreset,
    findPresetById,
  } from '../lib/eq/eqStore'
  import { parseEqText } from '../lib/eq/eqParser'
  import { WEB_EQ_PLATFORM, hasCurveStack, resolveAppliedEq } from '../lib/eq/eqEffective'
  import { BUILTIN_PRESETS, mergeFiltersIntoDefaultGrid } from '../lib/eq/builtInPresets'
  import {
    insertBandAt,
    removeBandAt,
    withExplicitCurve,
    flipAllCurveTypes,
    hasGraphicBands,
    suggestInsertFrequency,
  } from '../lib/eq/eqCurveTopology'
  import type { EqPreset } from '../lib/eq/eqTypes'
  import { SpectrumSampler } from '../lib/eq/spectrumSampler'

  let { onback, oncloseall }: { onback: () => void; oncloseall: () => void } = $props()

  /** Bumped whenever a NEW preset-shaped state loads (apply/import/reset):
   *  the graph auto-fits its vertical scale ONCE per load — the scale is
   *  otherwise manual (the graph's side ± control), so dragging a band can
   *  never rescale the axis under the user's finger. */
  let graphFitToken = $state(0)

  let showImport = $state(false)
  let importText = $state('')
  /** The import panel's one result line. `applied` separates "what parsed is
   *  now playing, these lines were skipped" from "nothing in this paste could
   *  be applied" — the two cases the parser's line notices mean. */
  let importNotice = $state<{ applied: boolean; lines: string[] } | null>(null)

  // ── Spectrum overlay (2026-09-15) ──────────────────────────────────────
  // Lives ONLY while this view is mounted (the sampler owns an rAF loop).
  // `spectrumFrame` is the smoothed per-band 0..1 ladder the graph renders;
  // `spectrumLive` gates the overlay so a paused/absent engine decays to
  // nothing instead of freezing. Native uses a 20 Hz bridge cadence (the
  // sampler coalesces), web reads the analyser every frame.
  let spectrumFrame = $state<Float32Array | null>(null)
  let spectrumLive = $state(false)
  const spectrumSampler = new SpectrumSampler(
    { readSpectrumBands: (out) => engine.readSpectrumBands(out) },
    (levels) => {
      spectrumFrame = levels.slice()
      spectrumLive = true
    },
    engine.isNative
  )
  $effect(() => {
    spectrumSampler.start()
    return () => spectrumSampler.stop()
  })

  const presets = $derived([...BUILTIN_PRESETS, ...$userPresets])
  /** A session-only base (an imported EQ, a legacy state row) has no preset
   *  row to match, so without its own entry the select names the preset it
   *  replaced — or renders EMPTY when that base id is restored from disk.
   *  It appears as the current value but cannot be picked: it is what you are
   *  on, not a preset to switch to. */
  const baseIsPreset = $derived(presets.some((p) => p.id === $workingEq.base.id))
  const presetOptions = $derived(
    baseIsPreset ? presets : [...presets, { id: $workingEq.base.id, name: $workingEq.base.name }]
  )

  // The working session is THE source of truth: edits persist automatically
  // (debounced Dexie write in the store layer), so leaving the view loses
  // nothing and no unmount hooks exist.
  const eqState = $derived($workingEq.state)
  const preampDb = $derived($workingEq.state.preampDb)

  /** WHAT THE ENGINE WILL APPLY — one projection (eqEffective), read by the
   *  graph, the band rows and the notices. The same function feeds the engine
   *  push (engineFacade.applyEq via eqEngineSync), so the drawn response and
   *  the audible one come from one derivation. Anything the engine cannot
   *  honor (a disabled band, a band past the platform's limit, a curve this
   *  platform has no convolver for) is described from here rather than
   *  re-derived per surface. */
  const applied = $derived(resolveAppliedEq(eqState, WEB_EQ_PLATFORM, $eqBypassed))
  /** The imported curve stack IS the sound on this platform (web). */
  const curveStack = $derived(applied.path === 'curve')
  /** The state HAS a curve stack but this platform cannot render it. */
  const curveApproximated = $derived(hasCurveStack(eqState) && applied.path !== 'curve')

  // ── Edit paths: the view writes the SESSION and nothing else. The engine
  //    follows it through eqEngineSync's single subscription (instant — store
  //    subscriptions are synchronous), so no handler here can apply the state
  //    it forgot to push. ──

  function setGain(index: number, value: number) {
    editWorkingEq((st) => {
      const f = st.filters[index]
      if (f) f.gain = value
      return st
    })
  }

  function onPreampChange(value: number) {
    editWorkingEq((st) => {
      st.preampDb = value
      return st
    })
  }

  function toggleBypass() {
    // The `persisted` store layer owns the Dexie write; the sync subscription
    // owns the engine push.
    eqBypassed.set(!$eqBypassed)
  }

  // ── Flexible band editing (graph + list share the working state) ────────

  function moveFilter(index: number, frequency: number, gain: number) {
    // A drag writes the session; the engine gets it as a live per-band write
    // (eqEffective.liveBandChanges — no chain rebuild per event). Gain is
    // clamped to the engine's ±12 range HERE too — the state must never drift
    // from what the engine applies (the graph's dB scale can exceed ±12 when
    // big boosts widen it).
    const clampedGain = Math.max(-12, Math.min(12, gain))
    editWorkingEq((st) => {
      const f = st.filters[index]
      if (f) {
        f.frequency = Math.round(frequency)
        f.gain = clampedGain
      }
      return st
    })
  }

  function setBandEnabled(index: number, enabled: boolean) {
    editWorkingEq((st) => {
      const f = st.filters[index]
      if (f) f.enabled = enabled
      return st
    })
  }

  function setBandQ(index: number, q: number) {
    if (!eqState.filters[index]) return
    // Q only shapes the biquad — graphic points are curve samples.
    editWorkingEq((st) => {
      const band = st.filters[index]
      if (band) band.q = q
      return st
    })
  }

  function addBand(frequency: number): number {
    let newIndex = -1
    editWorkingEq((st) => {
      const next = insertBandAt(st.filters, frequency, { gain: 0 })
      // insertBandAt SORTS by frequency — the new band's row index must be
      // found in the RESULT (identity of the inserted object), not assumed.
      const before = new Set(st.filters)
      newIndex = next.findIndex((f) => !before.has(f))
      st.filters = next
      return st
    })
    return newIndex
  }

  function removeBand(index: number) {
    editWorkingEq((st) => {
      st.filters = removeBandAt(st.filters, index)
      return st
    })
  }

  function toggleBandCurve(index: number) {
    const f = eqState.filters[index]
    if (!f) return
    const next = f.curve === 'graphic' ? 'parametric' : 'graphic'
    editWorkingEq((st) => {
      st.filters = withExplicitCurve(st.filters, index, next)
      return st
    })
  }

  function flipAllCurves() {
    editWorkingEq((st) => {
      st.filters = flipAllCurveTypes(st.filters)
      return st
    })
  }

  const canFlipCurves = $derived(!curveStack && eqState.filters.length > 0)
  const anyGraphic = $derived(hasGraphicBands(eqState.filters))

  // ── Band editor MODAL (2026-09-15): tapping a graph dot (with its new
  //    22px hit target) or a band's frequency label opens the FULL editor —
  //    frequency, gain, width (Q), curve kind, remove — as a centered modal.
  //    The old cramped SVG popover (value + × only) and the inline
  //    shifting-UI rows are gone. ──
  let bandModalIndex = $state<number | null>(null)
  let bandFreqDraft = $state('')
  let bandGainDraft = $state('')

  const modalBand = $derived(bandModalIndex !== null ? eqState.filters[bandModalIndex] : undefined)

  function openBandEditor(i: number) {
    const f = eqState.filters[i]
    if (!f || curveStack) return
    bandModalIndex = i
    bandFreqDraft = String(f.frequency)
    bandGainDraft = String(f.gain)
  }

  function closeBandModal() {
    bandModalIndex = null
  }

  function commitModalFreq() {
    const i = bandModalIndex
    const f = modalBand
    if (i === null || !f) return
    const parsed = Number(bandFreqDraft)
    if (!Number.isFinite(parsed)) {
      bandFreqDraft = String(f.frequency)
      return
    }
    const freq = Math.min(20000, Math.max(20, Math.round(parsed)))
    moveFilter(i, freq, f.gain)
    bandFreqDraft = String(freq)
  }

  function commitModalGain() {
    const i = bandModalIndex
    const f = modalBand
    if (i === null || !f) return
    const parsed = Number(bandGainDraft)
    if (!Number.isFinite(parsed)) {
      bandGainDraft = String(f.gain)
      return
    }
    const gain = Math.min(12, Math.max(-12, Math.round(parsed * 2) / 2))
    moveFilter(i, f.frequency, gain)
    bandGainDraft = String(gain)
  }

  function modalGainChip(v: number) {
    const i = bandModalIndex
    const f = modalBand
    if (i === null || !f) return
    moveFilter(i, f.frequency, v)
    bandGainDraft = String(v)
  }

  function removeModalBand() {
    const i = bandModalIndex
    closeBandModal()
    if (i !== null) removeBand(i)
  }

  // ── Save MODAL (2026-09-15): the two explicit choices live in a real
  //    centered modal instead of an inline block that shifted the UI. The
  //    SESSION BASE decides (same rule as the store): the base is the
  //    session's own identity, while the selection can name an imported EQ
  //    that has no preset row to overwrite. ──
  const basePreset = $derived(presets.find((p) => p.id === $workingEq.base.id))
  const baseIsUserPreset = $derived(!!basePreset && !basePreset.isBuiltin && $workingEq.base.id !== 'imported')
  let saveDialogOpen = $state(false)
  let newPresetName = $state('')

  /** Preset id to apply once the save modal finishes (Save → switch, Cancel → stay). */
  let pendingSwitchAfterSave: string | null = null

  function onSaveTap() {
    // Never disabled: even a CLEAN session offers Save as New, which is how
    // an existing preset gets DUPLICATED (user request — copying must work).
    newPresetName = ''
    saveDialogOpen = true
  }

  function closeSaveDialog() {
    saveDialogOpen = false
    newPresetName = ''
  }

  function finishSaveAndPendingSwitch() {
    saveDialogOpen = false
    newPresetName = ''
    const target = pendingSwitchAfterSave
    pendingSwitchAfterSave = null
    if (target) void applyPreset(target)
  }

  function saveOverwrite() {
    void saveEqSession(undefined, 'auto').then(finishSaveAndPendingSwitch)
  }

  function saveAsNew() {
    void saveEqSession(newPresetName, 'new').then(finishSaveAndPendingSwitch)
  }

  // ── Add-band MODAL (was an inline prompt row): the user picks the
  //    frequency; graph taps still add at the tapped spot. ──
  let addBandPrompt = $state(false)
  let addBandFreq = $state(1000)

  function onAddBandTap() {
    addBandFreq = Math.round(suggestInsertFrequency(eqState.filters))
    addBandPrompt = true
  }

  function confirmAddBand() {
    const freq = Math.min(20000, Math.max(20, Math.round(addBandFreq)))
    if (!Number.isFinite(freq)) return
    const idx = addBand(freq)
    addBandPrompt = false
    if (idx >= 0) openBandEditor(idx)
  }

  // ── Preset flows ────────────────────────────────────────────────────
  // CLASSIC SWITCH (2026-09-15, user decision — replaces the continuous
  // re-base): selecting a preset APPLIES it immediately (sound + engine +
  // select); with unsaved edits a confirm dialog offers Keep (stay),
  // Discard (apply anyway), or Save first (opens the save modal — after a
  // save the switch is applied). The native <select> can't be cancelled, so
  // the dialog reverts the select visually until a choice is made.

  let switchModal = $state<{ targetId: string } | null>(null)

  function selectPreset(id: string) {
    if (id === $activePresetId && !$workingEq.dirty) return // no-op selection
    if ($workingEq.dirty) {
      // Park the select on the CURRENT base while the user decides —
      // otherwise it shows the target preset as if already applied.
      const sel = document.querySelector<HTMLSelectElement>('[data-eq-preset-select]')
      if (sel) sel.value = $activePresetId
      switchModal = { targetId: id }
      return
    }
    void applyPreset(id).then(() => {
      graphFitToken++
    })
  }

  function handlePresetChange(e: Event) {
    selectPreset((e.target as HTMLSelectElement).value)
  }

  function confirmSwitchDiscard() {
    const target = switchModal?.targetId
    switchModal = null
    if (target) void applyPreset(target)
  }

  function confirmSwitchSave() {
    const target = switchModal?.targetId
    if (!target) return
    switchModal = null
    // Reopen the save dialog; finishing it applies the pending switch.
    pendingSwitchAfterSave = target
    onSaveTap()
  }

  function confirmSwitchKeep() {
    switchModal = null
  }

  function resetAll() {
    // Reset = the session's BASE: the active preset (edits dropped), or flat
    // for an imported EQ. The old graphic-reset path left the convolver
    // curves un-zeroed (audible EQ unchanged) — flat here means genuinely
    // flat: zeroed filters, no curve stack.
    const base = $workingEq.base
    const target: EqPreset =
      base.id === 'imported'
        ? {
            ...base,
            preampDb: 0,
            filters: base.filters.map((f) => ({ ...f, gain: 0 })),
            graphicEqCurves: undefined,
          }
        : structuredClone(base)
    resetWorkingEq(target)
    graphFitToken++
  }

  async function removePreset(id: string) {
    await deleteUserPreset(id)
  }

  function handleImport() {
    const result = parseEqText(importText)
    // Every filter it could read is applied even when other lines were
    // unreadable: real AutoEQ/EqualizerAPO files routinely carry a line this
    // parser cannot read, and rejecting the whole profile over one of them
    // silently discarded the import (the 2026-10 audit's measured case).
    if (result.filters.length === 0) {
      importNotice = {
        applied: false,
        lines: result.errors.length > 0 ? result.errors : ['No EQ filters found in that text.'],
      }
      return
    }

    let imported: EqPreset
    if (result.graphicEqCurves?.length) {
      // A parsed GraphicEQ body: raw curve stack via convolution (no grid
      // merging). Keyed on the CURVE, not `mode` — a GraphicEQ line that
      // yielded no readable point still sets the mode, and must not change the
      // shape of an import made of parametric lines.
      imported = {
        id: 'imported',
        name: 'Imported',
        mode: 'graphic',
        preampDb: result.preampDb,
        filters: result.filters,
        graphicEqCurves: result.graphicEqCurves,
      }
    } else {
      // Parametric/AutoEQ: merge onto the 10-band grid; unmatched filters
      // are appended as first-class bands (now visible/editable rows).
      const { baseFilters, extraFilters } = mergeFiltersIntoDefaultGrid(result.filters)
      imported = {
        id: 'imported',
        name: 'Imported',
        mode: 'parametric',
        preampDb: result.preampDb,
        filters: [...baseFilters, ...extraFilters],
      }
    }

    resetWorkingEq(imported)
    graphFitToken++
    // A skipped line keeps the panel open so the warning sits with the result
    // it explains; a clean paste closes it like before.
    importNotice = result.errors.length > 0 ? { applied: true, lines: result.errors } : null
    if (!importNotice) {
      showImport = false
      importText = ''
    }
  }

  function freqLabel(f: number): string {
    if (f >= 1000) return `${(f / 1000).toFixed(f >= 10000 ? 0 : 1).replace(/\.0$/, '')}k`
    return `${Math.round(f)}`
  }

  function formatDb(v: number): string {
    return `${v > 0 ? '+' : ''}${v.toFixed(1)}`
  }
</script>

<div class="flex h-full flex-col bg-background">
  <div class="flex items-center justify-between px-4 py-3">
    <span class="text-sm font-medium text-primary">Equalizer</span>
    <div class="flex items-center gap-2">
      <button
        onclick={toggleBypass}
        class={"rounded px-2.5 py-1 text-xs font-medium transition-colors " + ($eqBypassed ? 'bg-yellow-500/10 text-yellow-400' : 'bg-surface-hover text-primary')}
      >
        {$eqBypassed ? 'Bypassed' : 'Active'}
      </button>
      <button onclick={oncloseall} class="rounded-full p-2 text-muted transition-colors hover:text-primary" aria-label="Library">
        <svg class="h-6 w-6" viewBox="0 0 24 24" fill="currentColor"><path d="M10 20v-6h4v6h5v-8h3L12 3 2 12h3v8z" /></svg>
      </button>
      <button onclick={onback} class="rounded-full p-2 text-muted transition-colors hover:text-primary" aria-label="Close">
        <svg class="h-6 w-6" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M6 6l12 12M18 6l-12 12" /></svg>
      </button>
    </div>
  </div>

  <div class="flex-1 overflow-y-auto px-4 pb-6 space-y-4">

    <!-- PRESET SELECTOR: the select owns the full row width (2026-09-14:
         preset names were truncated by four squeeze-in buttons); the actions
         moved to their own row below. -->
    <div class="flex items-center gap-2">
      <div class="relative flex-1">
        <select
          data-eq-preset-select
          class="w-full appearance-none rounded-lg bg-surface px-3 py-2 text-xs text-primary outline-none ring-1 ring-white/10 focus:ring-primary/40"
          value={$activePresetId}
          onchange={handlePresetChange}
        >
          {#each presetOptions as p}
            <option value={p.id} disabled={!baseIsPreset && p.id === $workingEq.base.id}>{p.name}</option>
          {/each}
        </select>
        <svg class="pointer-events-none absolute right-2 top-1/2 h-3 w-3 -translate-y-1/2 text-muted" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M6 9l6 6 6-6" /></svg>
      </div>
      {#if $workingEq.dirty}
        <span class="shrink-0 text-[10px] font-medium text-amber-400" title="Unsaved changes over {findPresetById($workingEq.base.id)?.name ?? $workingEq.base.name} — they persist with the working state until you save or reset">(edited)</span>
      {/if}
    </div>

    <!-- ACTIONS ROW: one Save (opens the modal with both choices), Import,
         Delete. Labels are short so all three fit a 360px row. -->
    <div class="flex items-center gap-2">
      <button
        onclick={onSaveTap}
        class="flex-1 rounded-lg bg-sky-500/15 px-2.5 py-2 text-xs font-medium text-sky-400 ring-1 ring-sky-500/30 transition-colors hover:bg-sky-500/25"
      >
        Save
      </button>
      <button onclick={() => { showImport = !showImport; importText = ''; importNotice = null }} class="rounded-lg bg-surface px-2.5 py-2 text-xs text-muted transition-colors hover:text-primary ring-1 ring-white/10" title="Import AutoEQ/Parametric EQ text">
        {showImport ? 'Close' : 'Import'}
      </button>
      {#if presets.some(p => p.id === $activePresetId && !p.isBuiltin)}
        <button onclick={() => removePreset($activePresetId)} class="rounded-lg bg-surface px-2.5 py-2 text-xs text-red-400 transition-colors hover:bg-red-500/10 ring-1 ring-white/10" title="Delete preset">Delete</button>
      {/if}
    </div>

    <!-- AUTO EQ IMPORT TEXTBOX -->
    {#if showImport}
      <div class="rounded-lg bg-surface ring-1 ring-white/10">
        <textarea
          class="h-32 w-full resize-none bg-transparent p-3 text-xs font-mono text-primary outline-none placeholder:text-muted/30"
          placeholder="Paste AutoEQ / EqualizerAPO / Peace EQ config text here..."
          bind:value={importText}
          oninput={() => (importNotice = null)}
        ></textarea>
        {#if importNotice}
          <div role="status" class="px-3 pb-2 text-[10px] whitespace-pre-wrap {importNotice.applied ? 'text-amber-300/90' : 'text-red-400/80'}">
            {#if importNotice.applied}
              <p class="pb-1 font-medium">Applied everything it could read. These lines were skipped:</p>
            {/if}
            <p>{importNotice.lines.join('\n')}</p>
          </div>
        {/if}
        <div class="flex justify-end gap-2 px-3 pb-3">
          <button onclick={() => { showImport = false; importText = ''; importNotice = null }} class="rounded px-2.5 py-1 text-xs text-muted hover:text-primary">Cancel</button>
          <button onclick={handleImport} class="rounded bg-white/15 px-3 py-1 text-xs font-medium text-primary hover:bg-white/25">Apply</button>
        </div>
      </div>
    {/if}

    <!-- ENGINE REALITY (eqEffective): whatever this platform cannot apply is
         named here rather than left as a control that looks in effect. -->
    {#if applied.overLimit > 0}
      <p class="rounded-lg bg-amber-500/10 px-3 py-2 text-[10px] leading-relaxed text-amber-300/90 ring-1 ring-amber-500/20">
        This device runs at most {WEB_EQ_PLATFORM.maxBands} bands. {applied.overLimit}
        {applied.overLimit === 1 ? 'band is' : 'bands are'} beyond that and
        {applied.overLimit === 1 ? 'is' : 'are'} marked off.
      </p>
    {/if}
    {#if curveApproximated}
      <p class="rounded-lg bg-amber-500/10 px-3 py-2 text-[10px] leading-relaxed text-amber-300/90 ring-1 ring-amber-500/20">
        This device has no curve convolver: the import plays as {applied.filters.length}
        parametric bands, so its curve shape is approximated.
      </p>
    {/if}
    {#if curveStack}
      <p class="rounded-lg bg-surface px-3 py-2 text-[10px] leading-relaxed text-muted ring-1 ring-white/10">
        This import plays its stored curve verbatim — per-band gains are not applied. Re-import to change it.
      </p>
    {/if}

    <!-- PREAMP SLIDER -->
    <div class="flex items-center gap-3">
      <span class="w-14 text-[10px] text-muted/60">Preamp</span>
      <AppSlider
        value={preampDb}
        min={-12}
        max={12}
        step={0.5}
        label="Preamp"
        valueText={(v) => `${v > 0 ? '+' : ''}${v.toFixed(1)} dB`}
        onInput={onPreampChange}
        disabled={$eqBypassed}
        class="w-full"
      />
      <span class="w-14 text-right text-[10px] tabular-nums text-muted/60">{preampDb > 0 ? '+' : ''}{preampDb.toFixed(1)} dB</span>
    </div>

    <!-- FREQUENCY RESPONSE GRAPH (editable: drag points, tap a dot for the
         full band editor, tap empty space to add; drag = pan, wheel/pinch =
         zoom the frequency axis) -->
    <EqGraph
      preampDb={applied.preampDb}
      filters={eqState.filters}
      eqBypassed={$eqBypassed}
      path={applied.path}
      inertIndices={applied.inertIndices}
      graphicEqCurves={eqState.graphicEqCurves}
      editable={!curveStack}
      onMoveFilter={moveFilter}
      onAddFilter={(freq) => {
        const idx = addBand(freq)
        if (idx >= 0) openBandEditor(idx)
      }}
      onBandTap={openBandEditor}
      spectrum={spectrumFrame}
      spectrumLive={spectrumLive}
      fitToken={graphFitToken}
    />

    <!-- BAND EDITOR CONTROLS: each action says what it does -->
    <div class="flex items-center justify-between gap-2">
      <div class="flex items-center gap-2">
        <button
          onclick={onAddBandTap}
          class="rounded px-2.5 py-1 text-xs text-primary ring-1 ring-white/10 transition-colors hover:bg-white/10"
          title="Add a band — you pick the frequency (tapping the graph also adds a band at that spot)"
          disabled={$eqBypassed || curveStack}
        >+ Add Band</button>
        {#if WEB_EQ_PLATFORM.appliesCurves}
          <!-- Curve kinds are a web concept: iOS has no convolver, so every
               band is a parametric band and this control would do nothing. -->
          <button
            onclick={flipAllCurves}
            class="rounded px-2.5 py-1 text-xs ring-1 ring-white/10 transition-colors hover:bg-white/10 {anyGraphic ? 'text-accent' : 'text-muted'}"
            title="Convert every band: parametric (its own peak filter) ↔ graphic (a point the curve passes through)"
            disabled={$eqBypassed || !canFlipCurves}
          >{anyGraphic ? 'All Parametric' : 'All Graphic'}</button>
        {/if}
      </div>
      {#if anyGraphic && WEB_EQ_PLATFORM.appliesCurves}
        <span class="text-[10px] text-muted/60" title="■ = graphic point the curve passes through; ● = parametric band with its own peak">■ graphic · ● parametric</span>
      {/if}
    </div>

    <!-- BAND SLIDERS: one slim column per band — value / vertical slider /
         tappable frequency (opens the full band editor modal), so 12+
         columns stay readable on a phone. -->
    <div class="overflow-x-auto pb-1">
      <div class="flex items-stretch justify-between gap-1" style="height: 190px; min-width: min-content;">
        {#each eqState.filters as f, i (i)}
          {@const bandOff = applied.inertIndices.has(i)}
          {@const gainInert = bandOff || curveStack}
          <div class="flex min-w-9 flex-1 flex-col items-center gap-1">
            <span class="text-[10px] tabular-nums {gainInert ? 'text-muted/30' : 'text-muted/60'}">{formatDb(f.gain)}</span>
            <div class="flex min-h-0 w-full flex-1 justify-center py-1">
              <EqSlider
                value={f.gain}
                label="{freqLabel(f.frequency)} Hz band{bandOff ? ' (off)' : ''}"
                disabled={$eqBypassed || gainInert}
                onInput={(v) => setGain(i, v)}
              />
            </div>
            {#if !curveStack}
              <button
                onclick={() => openBandEditor(i)}
                class="rounded px-1 text-[10px] leading-tight {bandOff ? 'text-muted/40' : f.curve === 'graphic' ? 'text-accent' : 'text-muted/70'} hover:text-primary"
                title={bandOff ? 'Band is off — tap to switch it back on' : 'Band settings: frequency, gain, width (Q), curve kind, remove'}
                disabled={$eqBypassed}
              >{freqLabel(f.frequency)}{f.curve === 'graphic' ? ' ■' : ''}{bandOff ? ' off' : ''}</button>
            {:else}
              <span class="text-[10px] text-muted/50">{freqLabel(f.frequency)}{bandOff ? ' off' : ''}</span>
            {/if}
          </div>
        {/each}
      </div>
    </div>

    <!-- RESET -->
    <div class="flex justify-center">
      <button onclick={resetAll} class="rounded px-3 py-1.5 text-xs text-muted transition-colors hover:text-primary ring-1 ring-white/10">Reset All</button>
    </div>
  </div>
</div>

<!-- ══════════ MODALS (2026-09-15): centered sheets instead of inline rows
     that shifted the UI. Band editor / Save / Add-band / dirty-switch. ════ -->

<!-- BAND EDITOR MODAL -->
<EqSheetModal
  open={bandModalIndex !== null && !!modalBand}
  title={modalBand ? `Band · ${freqLabel(modalBand.frequency)} Hz` : 'Band'}
  onclose={closeBandModal}
>
  {#if modalBand && bandModalIndex !== null}
    <div class="space-y-4">
      <!-- Frequency + gain -->
      <div class="flex items-center gap-3">
        <label class="flex flex-1 items-center gap-1.5 text-[10px] text-muted">
          Freq
          <input
            type="number"
            min="20"
            max="20000"
            bind:value={bandFreqDraft}
            onchange={commitModalFreq}
            onkeydown={(e) => { if (e.key === 'Enter') commitModalFreq() }}
            class="w-24 rounded bg-white/5 px-2 py-1.5 text-sm tabular-nums text-primary outline-none ring-1 ring-white/10 focus:ring-primary/40"
          />
          Hz
        </label>
        <label class="flex flex-1 items-center gap-1.5 text-[10px] text-muted">
          Gain
          <input
            type="number"
            min="-12"
            max="12"
            step="0.5"
            bind:value={bandGainDraft}
            onchange={commitModalGain}
            onkeydown={(e) => { if (e.key === 'Enter') commitModalGain() }}
            class="w-20 rounded bg-white/5 px-2 py-1.5 text-sm tabular-nums text-primary outline-none ring-1 ring-white/10 focus:ring-primary/40"
          />
          dB
        </label>
      </div>

      <!-- Gain quick chips -->
      <div class="flex items-center gap-1.5">
        <span class="text-[10px] text-muted/60">Quick:</span>
        {#each [-6, -3, 0, 3, 6] as g}
          <button
            onclick={() => modalGainChip(g)}
            class="rounded px-2 py-1 text-[10px] tabular-nums ring-1 transition-colors {modalBand.gain === g ? 'bg-primary/15 text-primary ring-primary/40' : 'text-muted ring-white/10 hover:bg-white/10'}"
          >{g > 0 ? '+' : ''}{g}</button>
        {/each}
      </div>

      <!-- Width (Q) — parametric bands only -->
      {#if modalBand.curve !== 'graphic'}
        <div class="flex items-center gap-3">
          <span class="w-16 text-[10px] text-muted" title="Bandwidth: low = broad, high = narrow">Width (Q)</span>
          <AppSlider
            value={modalBand.q}
            min={0.2}
            max={8}
            step={0.1}
            label="Q for {freqLabel(modalBand.frequency)} Hz band"
            onInput={(v) => setBandQ(bandModalIndex ?? 0, v)}
            disabled={$eqBypassed}
            class="flex-1"
          />
          <span class="w-8 text-right text-[10px] tabular-nums text-muted/70">{modalBand.q.toFixed(1)}</span>
        </div>
      {/if}

      <!-- Curve kind: the two explicit choices with descriptions. Web only —
           iOS applies every band as a biquad, so the choice would be a
           control with no effect. -->
      {#if WEB_EQ_PLATFORM.appliesCurves}
        <div class="space-y-1.5">
          <span class="text-[10px] text-muted">Curve type</span>
          <button
            onclick={() => toggleBandCurve(bandModalIndex ?? 0)}
            class="w-full rounded-lg px-3 py-2 text-left text-xs ring-1 transition-colors {modalBand.curve === 'parametric' ? 'bg-primary/10 text-primary ring-primary/30' : 'text-muted ring-white/10 hover:bg-white/10'}"
          >
            ● Parametric
            <span class="block text-[10px] text-muted/70">Its own peak/biquad filter at this frequency</span>
          </button>
          <button
            onclick={() => toggleBandCurve(bandModalIndex ?? 0)}
            class="w-full rounded-lg px-3 py-2 text-left text-xs ring-1 transition-colors {modalBand.curve === 'graphic' ? 'bg-accent/10 text-accent ring-accent/30' : 'text-muted ring-white/10 hover:bg-white/10'}"
          >
            ■ Graphic
            <span class="block text-[10px] text-muted/70">A point the response curve passes through</span>
          </button>
        </div>
      {/if}

      <!-- On / off: an off band stays in the model (drawn off, slider inert)
           but the engine skips it. -->
      <button
        onclick={() => setBandEnabled(bandModalIndex ?? 0, !modalBand.enabled)}
        class="w-full rounded-lg px-3 py-2 text-left text-xs ring-1 transition-colors {modalBand.enabled
          ? 'text-primary ring-white/10 hover:bg-white/10'
          : 'bg-amber-500/10 text-amber-300 ring-amber-500/25'}"
        disabled={$eqBypassed}
      >
        {modalBand.enabled ? 'Band on' : 'Band off'}
        <span class="block text-[10px] opacity-70">{modalBand.enabled
          ? 'The engine applies this band'
          : 'Skipped by the engine — shown off in the graph and sliders'}</span>
      </button>

      <!-- Remove -->
      <button
        onclick={removeModalBand}
        class="w-full rounded-lg px-3 py-2 text-xs text-red-400 ring-1 ring-red-500/30 transition-colors hover:bg-red-500/10"
        disabled={$eqBypassed || eqState.filters.length <= 1}
      >
        Remove band
      </button>
    </div>
  {/if}
</EqSheetModal>

<!-- SAVE MODAL: both choices explicit — overwrite the active user preset,
     or save as a NEW preset (the copy path, always available) -->
<EqSheetModal open={saveDialogOpen} title="Save preset" onclose={closeSaveDialog}>
  <div class="space-y-3">
    {#if baseIsUserPreset}
      <button
        onclick={saveOverwrite}
        class="w-full rounded-lg bg-sky-500/15 px-3 py-2.5 text-left text-xs font-medium text-sky-400 ring-1 ring-sky-500/30 hover:bg-sky-500/25"
      >
        Save as Current
        <span class="block text-[10px] font-normal text-sky-400/70">Overwrite “{basePreset?.name}” with these settings</span>
      </button>
    {/if}
    <div>
      <div class="flex items-center gap-2">
        <input
          type="text"
          placeholder="New preset name…"
          bind:value={newPresetName}
          class="min-w-0 flex-1 rounded-lg bg-white/5 px-3 py-2 text-xs text-primary outline-none ring-1 ring-white/10 focus:ring-primary/40 placeholder:text-muted/50"
          onkeydown={(e) => { if (e.key === 'Enter') saveAsNew() }}
        />
        <button onclick={saveAsNew} class="shrink-0 rounded-lg bg-white/15 px-3 py-2 text-xs font-medium text-primary hover:bg-white/25">Save as New</button>
      </div>
      <p class="mt-1.5 text-[10px] text-muted/60">{newPresetName.trim() ? `“${newPresetName.trim()}”` : `“${$workingEq.base.name} (modified)”`} will be created — the current preset stays untouched.</p>
    </div>
    <div class="flex justify-end">
      <button onclick={closeSaveDialog} class="rounded px-3 py-1.5 text-xs text-muted hover:text-primary">Cancel</button>
    </div>
  </div>
</EqSheetModal>

<!-- ADD-BAND MODAL -->
<EqSheetModal open={addBandPrompt} title="Add band" onclose={() => (addBandPrompt = false)}>
  <div class="space-y-3">
    <div class="flex items-center gap-2">
      <span class="text-xs text-muted">New band at</span>
      <input
        type="number"
        min="20"
        max="20000"
        bind:value={addBandFreq}
        onkeydown={(e) => { if (e.key === 'Enter') confirmAddBand() }}
        class="w-28 rounded bg-white/5 px-2 py-1.5 text-sm tabular-nums text-primary outline-none ring-1 ring-white/10 focus:ring-primary/40"
      />
      <span class="text-xs text-muted">Hz</span>
    </div>
    <div class="flex justify-end gap-2">
      <button onclick={() => (addBandPrompt = false)} class="rounded px-3 py-1.5 text-xs text-muted hover:text-primary">Cancel</button>
      <button onclick={confirmAddBand} class="rounded-lg bg-white/15 px-4 py-1.5 text-xs font-medium text-primary hover:bg-white/25">Add</button>
    </div>
  </div>
</EqSheetModal>

<!-- DIRTY-SWITCH MODAL (classic switch, 2026-09-15): selecting a preset
     with unsaved edits asks — Keep (stay editing), Discard (apply the
     selection anyway), or Save first (the save modal opens and finishing
     it applies the selection). -->
<EqSheetModal open={switchModal !== null} title="Unsaved changes" onclose={confirmSwitchKeep}>
  <div class="space-y-3">
    <p class="text-xs leading-relaxed text-muted">
      You have unsaved edits. Switching to
      <span class="font-medium text-primary">“{findPresetById(switchModal?.targetId ?? '')?.name ?? ''}”</span>
      will discard them.
    </p>
    <div class="space-y-2">
      <button
        onclick={confirmSwitchSave}
        class="w-full rounded-lg bg-sky-500/15 px-3 py-2.5 text-left text-xs font-medium text-sky-400 ring-1 ring-sky-500/30 hover:bg-sky-500/25"
      >
        Save first, then switch
        <span class="block text-[10px] font-normal text-sky-400/70">Keep your edits in a preset, then apply the selection</span>
      </button>
      <button
        onclick={confirmSwitchDiscard}
        class="w-full rounded-lg px-3 py-2.5 text-left text-xs font-medium text-red-400 ring-1 ring-red-500/30 hover:bg-red-500/10"
      >
        Discard and switch
        <span class="block text-[10px] font-normal text-red-400/70">Drop the edits and apply the selection</span>
      </button>
      <button
        onclick={confirmSwitchKeep}
        class="w-full rounded-lg px-3 py-2.5 text-left text-xs font-medium text-primary ring-1 ring-white/10 hover:bg-white/10"
      >
        Keep editing
        <span class="block text-[10px] font-normal text-muted/70">Stay on the current preset with your edits</span>
      </button>
    </div>
  </div>
</EqSheetModal>

