<script lang="ts">
  /**
   * The equalizer: ten bands, or an Equalizer APO config. The open tab is the
   * one that is heard, and each keeps its own setting. Changes go to the store
   * and nowhere else: the engine follows it by itself (eqEngineSync).
   */
  import { onMount } from 'svelte'
  import EqBands from '../components/EqBands.svelte'
  import EqConfig from '../components/EqConfig.svelte'
  import EqHeadroom from '../components/EqHeadroom.svelte'
  import EqSheetModal from '../components/EqSheetModal.svelte'
  import ToggleSwitch from '../components/ToggleSwitch.svelte'
  import { engine } from '../lib/engineFacade'
  import { bandsConfig, BUILTIN_PRESETS, NO_CONFIG, type EqMode, type EqPreset } from '../lib/eq/eqModel'
  import { hasUnsavedWork, isEdited, openDraft } from '../lib/eq/eqSession'
  import {
    applyEq,
    deleteEqPreset,
    editEq,
    eqBypassed,
    eqSession,
    openEqMode,
    resetEq,
    savedPresets,
    saveEq,
    saveEqAs,
  } from '../lib/eq/eqStore'
  import { SpectrumSampler } from '../lib/eq/spectrumSampler'

  let { onback, oncloseall }: { onback: () => void; oncloseall: () => void } = $props()

  const MODES: { id: EqMode; label: string }[] = [
    { id: 'bands', label: 'Bands' },
    { id: 'config', label: 'Config' },
  ]

  const session = $derived($eqSession)
  const mode = $derived(session.mode)
  const draft = $derived(openDraft(session))
  const edited = $derived(isEdited(draft))
  const presets = $derived([...BUILTIN_PRESETS, ...$savedPresets].filter((p) => p.mode === mode))
  const nameOf = (preset: EqPreset) => preset.name || 'New config'
  const isSaved = (preset: EqPreset) => $savedPresets.some((p) => p.id === preset.id)
  const nothing = $derived(draft.state.mode === 'config' && !draft.state.files.some((f) => f.text.trim()))

  let resets = $state(0)

  function reset(): void {
    void resetEq()
    resets++
  }

  // ── Tabs ──────────────────────────────────────────────────────────────

  function stepTab(event: KeyboardEvent & { currentTarget: HTMLElement }): void {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
    event.preventDefault()
    const other = mode === 'bands' ? 'config' : 'bands'
    void openEqMode(other)
    event.currentTarget.querySelector<HTMLElement>(`#eq-tab-${other}`)?.focus()
  }

  // ── Dialogs ───────────────────────────────────────────────────────────

  /** Something that would drop the unsaved work of a mode, until the user has decided. */
  let question = $state.raw<{ mode: EqMode; go: () => void } | null>(null)
  let saving = $state.raw<{ mode: EqMode; then?: () => void } | null>(null)
  let deleting = $state.raw<EqPreset | null>(null)
  let name = $state('')
  let failed = $state(false)

  function leave(from: EqMode, go: () => void): void {
    if (hasUnsavedWork(session[from])) question = { mode: from, go }
    else go()
  }

  function choose(event: Event & { currentTarget: HTMLSelectElement }): void {
    const preset = presets.find((p) => p.id === event.currentTarget.value)
    // The list shows what is open, also while the question is.
    event.currentTarget.value = draft.base.id
    if (preset) leave(mode, () => void applyEq(preset))
  }

  function answer(saveFirst: boolean): void {
    const asked = question
    question = null
    if (!asked) return
    if (saveFirst) askName(asked.mode, asked.go)
    else asked.go()
  }

  function confirmDelete(): void {
    const preset = deleting
    deleting = null
    if (preset) void deleteEqPreset(preset.id)
  }

  function askName(from: EqMode, then?: () => void): void {
    const { base } = session[from]
    name = base.id ? `${base.name} (modified)` : nameOf(base)
    failed = false
    saving = { mode: from, then }
  }

  async function save(write: (from: EqMode) => Promise<void>): Promise<void> {
    if (!saving) return
    const { mode: from, then } = saving
    try {
      await write(from)
      saving = null
      then?.()
    } catch (err) {
      console.error('Failed to save the preset:', err)
      failed = true
    }
  }

  function saveNew(event: SubmitEvent): void {
    event.preventDefault()
    if (name.trim()) void save((from) => saveEqAs(from, name.trim()))
  }

  function openAsConfig(): void {
    if (draft.state.mode !== 'bands') return
    const config = bandsConfig(edited ? `${draft.base.name} (edited)` : draft.base.name, draft.state.gains)
    leave('config', () => void applyEq(config))
  }

  // ── The spectrum behind the curve ─────────────────────────────────────

  let spectrum = $state.raw<Float32Array | null>(null)

  onMount(() => {
    const sampler = new SpectrumSampler(
      { readSpectrumBands: (out) => engine.readSpectrumBands(out) },
      (levels) => (spectrum = levels.some((level) => level > 0.001) ? levels.slice() : null),
      engine.isNative
    )
    sampler.start()
    return () => sampler.stop()
  })
</script>

<div class="flex h-full flex-col bg-background">
  <div class="flex items-center gap-2 px-4 py-3">
    <h2 class="flex-1 text-sm font-medium text-primary">Equalizer</h2>
    {#if $eqBypassed}<span class="text-xs text-muted">Off</span>{/if}
    <ToggleSwitch checked={!$eqBypassed} label="Equalizer" testid="eq-power" onchange={(on) => ($eqBypassed = !on)} />
    <button onclick={oncloseall} class="ml-2 rounded-full p-2 text-muted transition-colors hover:text-primary" aria-label="Library">
      <svg class="h-6 w-6" viewBox="0 0 24 24" fill="currentColor"><path d="M10 20v-6h4v6h5v-8h3L12 3 2 12h3v8z" /></svg>
    </button>
    <button onclick={onback} class="rounded-full p-2 text-muted transition-colors hover:text-primary" aria-label="Close">
      <svg class="h-6 w-6" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M6 6l12 12M18 6l-12 12" /></svg>
    </button>
  </div>

  <div class="min-h-0 flex-1 overflow-y-auto">
    <div class="mx-auto flex min-h-full w-full max-w-3xl flex-col px-4 pb-4">
      <div role="tablist" aria-label="Equalizer mode" tabindex="-1" onkeydown={stepTab} class="flex shrink-0 rounded-lg bg-surface p-1">
        {#each MODES as { id, label } (id)}
          <button
            type="button"
            role="tab"
            id="eq-tab-{id}"
            aria-selected={mode === id}
            aria-controls="eq-panel"
            tabindex={mode === id ? 0 : -1}
            onclick={() => openEqMode(id)}
            class="h-9 flex-1 rounded-md text-sm transition-colors {mode === id ? 'bg-surface-raised text-primary' : 'text-muted hover:text-primary'}"
          >{label}</button>
        {/each}
      </div>

      <div role="tabpanel" id="eq-panel" aria-labelledby="eq-tab-{mode}" class="flex flex-1 flex-col pt-3">
        <select data-eq-preset-select aria-label={mode === 'bands' ? 'Preset' : 'Config'} value={draft.base.id} onchange={choose} class="h-10 w-full shrink-0 truncate rounded-lg bg-white/5 px-3 text-primary">
          {#if !draft.base.id}
            <option value="">{nothing && draft.base === NO_CONFIG ? 'No config' : `${nameOf(draft.base)} (not saved)`}</option>
          {/if}
          {#each presets as preset (preset.id)}
            <option value={preset.id}>{preset.name}</option>
          {/each}
        </select>

        <div class="flex shrink-0 items-center gap-2 py-3">
          {#if mode === 'config'}
            <button type="button" disabled={nothing} onclick={() => leave('config', () => void applyEq(NO_CONFIG))} class="btn-secondary btn-sm">New</button>
          {/if}
          <button type="button" disabled={nothing} onclick={() => askName(mode)} class="btn-secondary btn-sm">Save</button>
          <button type="button" disabled={!edited} onclick={reset} class="btn-secondary btn-sm">Reset</button>
          {#if isSaved(draft.base)}
            <button type="button" onclick={() => (deleting = draft.base)} class="btn-secondary btn-sm">Delete</button>
          {/if}
          <span class="flex-1 text-right text-xs text-amber-300" role="status">{edited && draft.base.id ? 'Edited' : ''}</span>
        </div>

        {#if draft.state.mode === 'bands'}
          {@const bands = draft.state}
          <div class="grid max-h-[28rem] min-h-60 flex-1 [&>*]:h-full">
            <EqBands gains={bands.gains} dimmed={$eqBypassed} {spectrum} onchange={(gains) => void editEq({ ...bands, gains })} />
          </div>
          <EqHeadroom setting={bands} />
          <button type="button" onclick={openAsConfig} class="btn-secondary btn-md mt-2 w-full shrink-0">Open as config</button>
        {:else}
          <EqConfig
            draft={session.config}
            dimmed={$eqBypassed}
            {spectrum}
            {resets}
            onedit={(config) => void editEq(config)}
            onload={(config) => void applyEq(config)}
          />
        {/if}
      </div>
    </div>
  </div>
</div>

{#if question}
  {@const { base } = session[question.mode]}
  <EqSheetModal open title="Unsaved changes" onclose={() => (question = null)}>
    <p class="text-sm text-muted">
      {base.id ? `“${base.name}” has changes that are not saved.` : `“${nameOf(base)}” is not saved.`}
    </p>
    <div class="space-y-2 pt-4">
      <button type="button" class="btn-primary btn-md w-full" onclick={() => answer(true)}>Save first</button>
      <button type="button" class="btn-secondary btn-md w-full" onclick={() => answer(false)}>Discard and continue</button>
      <button type="button" class="btn-quiet btn-md w-full" onclick={() => (question = null)}>Keep editing</button>
    </div>
  </EqSheetModal>
{/if}

{#if saving}
  {@const { base } = session[saving.mode]}
  <EqSheetModal open title="Save preset" onclose={() => (saving = null)}>
    {#if isSaved(base)}
      <button type="button" class="btn-primary btn-md w-full" onclick={() => save(saveEq)}>
        <span class="truncate">Save to “{base.name}”</span>
      </button>
      <p class="pb-1 pt-5 text-sm text-muted">Or keep it as it was and save a new one:</p>
    {/if}
    <form onsubmit={saveNew} class="space-y-3">
      <label class="block text-sm text-primary">
        <span class="block pb-1.5">Name</span>
        <input type="text" bind:value={name} maxlength="80" class="h-10 w-full rounded-lg bg-white/5 px-3 text-primary" />
      </label>
      <button type="submit" disabled={!name.trim()} class="{isSaved(base) ? 'btn-secondary' : 'btn-primary'} btn-md w-full">{isSaved(base) ? 'Save as new' : 'Save'}</button>
    </form>
    {#if failed}
      <p role="alert" class="pt-3 text-xs text-red-400">This could not be saved. It stays open and works until the app is closed.</p>
    {/if}
  </EqSheetModal>
{/if}

{#if deleting}
  <EqSheetModal open title="Delete preset" onclose={() => (deleting = null)}>
    <p class="text-sm text-muted">“{deleting.name}” will be gone for good.</p>
    <div class="flex justify-end gap-2 pt-4">
      <button type="button" class="btn-secondary btn-md" onclick={() => (deleting = null)}>Cancel</button>
      <button type="button" class="btn-secondary btn-md text-red-400!" onclick={confirmDelete}>Delete</button>
    </div>
  </EqSheetModal>
{/if}
