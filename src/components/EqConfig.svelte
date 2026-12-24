<script lang="ts">
  /**
   * An Equalizer APO config: its curve, its lines with a switch each, and its
   * text. The text is what counts. Everything here changes one line of it.
   */
  import { tick } from 'svelte'
  import { engine } from '../lib/engineFacade'
  import { describeCommand, describeProgram, deviceLabel, filterDot } from '../lib/eq/apoDescribe'
  import {
    appendLine,
    newFilterLine,
    removeLine,
    replaceLine,
    setFilterFrequency,
    setFilterGain,
    switchLine,
  } from '../lib/eq/apoLineEdit'
  import { splitLines, type ApoRow } from '../lib/eq/apoProgram'
  import { configFromFiles, isTooLarge, readFile, withFiles, withFileText } from '../lib/eq/eqFiles'
  import type { ConfigPreset } from '../lib/eq/eqModel'
  import type { EqDraft } from '../lib/eq/eqSession'
  import { configProgram } from '../lib/eq/eqSound'
  import type { EqFile } from '../lib/eq/eqTypes'
  import EqCurve from './EqCurve.svelte'
  import EqHeadroom from './EqHeadroom.svelte'
  import EqLineEditor from './EqLineEditor.svelte'
  import EqTextField from './EqTextField.svelte'
  import ToggleSwitch from './ToggleSwitch.svelte'

  interface Props {
    draft: EqDraft<ConfigPreset>
    /** Nothing here is heard, because the equalizer is off. */
    dimmed?: boolean
    spectrum?: Float32Array | null
    /** Counts how often the draft was reset, which fits the graph again. */
    resets: number
    /** An edit of this config. */
    onedit: (config: ConfigPreset) => void
    /** Another config in its place. */
    onload: (config: ConfigPreset) => void
  }

  let { draft, dimmed = false, spectrum = null, resets, onedit, onload }: Props = $props()

  /** More lines than any config by hand. A pasted log file has them. */
  const MANY_LINES = 200

  const { sampleRate } = engine
  const config = $derived(draft.state)
  const files = $derived(config.files)
  const program = $derived(configProgram(config, $sampleRate))
  const rows = $derived(program.rows)
  const status = $derived(describeProgram(program))
  const empty = $derived(!files.some((f) => f.text.trim()))
  const dots = $derived(rows.map(filterDot).filter((d) => d !== null))

  let asText = $state(false)
  let openFile = $state(0)
  let showAll = $state(false)
  let copied = $state(false)
  let notice = $state('')
  /** Changes of the text fit the graph again. Changes of a line do not. */
  let texts = $state(0)
  let editing = $state<{ file: number; line: number; key: string } | null>(null)
  /**
   * The line the editor writes to. It outlives the editor, which hands over
   * what was typed last as it closes, but not the line.
   */
  let target: { file: number; line: number } | null = null

  const showText = $derived(asText || empty)
  /** The files that have a text. The first one always does. */
  const textFiles = $derived(files.flatMap(({ name, audio }, index) => (audio ? [] : { name, index })))
  const textFile = $derived(textFiles.some((f) => f.index === openFile) ? openFile : 0)
  const shown = $derived(showAll ? rows : rows.slice(0, MANY_LINES))
  // Values of their own, so that an edit of a line makes no new `fit`.
  const base = $derived(draft.base)
  const device = $derived(config.device)
  const fit = $derived({ base, device, resets, texts })
  /** An emptied line has no row, and its editor stays open all the same. */
  const editedRow = $derived(
    editing && (rows.find((r) => r.key === editing?.key) ?? { ...editing, depth: 0, state: 'note' as const, command: null, channels: [] })
  )

  const lines = $derived(files.map((f) => splitLines(f.text)))
  const textOf = (file: number, line: number) => lines[file][line]
  /** The side a line is for, when it is not for both. */
  const sideName = ({ command, channels }: ApoRow) =>
    channels.length === 1 && command?.kind !== 'channel' ? (['L', 'R'][channels[0]] ?? '') : ''

  function setText(file: number, text: string): void {
    onedit(withFileText(config, file, text))
  }

  function setLine(file: number, line: number, text: string): void {
    setText(file, replaceLine(files[file].text, line, text))
  }

  function drag(key: string, hz: number, db: number | null): void {
    const row = rows.find((r) => r.key === key)
    if (row?.command?.kind !== 'filter') return
    const text = textOf(row.file, row.line)
    const moved = hz === row.command.fc ? text : setFilterFrequency(text, hz)
    setLine(row.file, row.line, db === null ? moved : setFilterGain(moved, db))
  }

  function edit({ file, line, key }: Pick<ApoRow, 'file' | 'line' | 'key'>): void {
    editing = { file, line, key }
    target = { file, line }
  }

  function setEdited(text: string): void {
    if (target) setLine(target.file, target.line, text)
  }

  function deleteEdited(): void {
    if (!target) return
    const { file, line } = target
    target = null
    editing = null
    setText(file, removeLine(files[file].text, line))
  }

  function addFilter(): void {
    const { text, index } = appendLine(files[0]?.text ?? '', newFilterLine())
    asText = false
    setText(0, text)
    edit({ file: 0, line: index, key: `${index}` })
  }

  let list: HTMLElement | undefined = $state()
  let lastProblem = -1

  /** Show the next line that cannot be applied, from the top again after the last. */
  async function showProblem(): Promise<void> {
    asText = false
    showAll ||= rows.slice(MANY_LINES).some((r) => r.state === 'problem')
    await tick()
    const problems = [...list!.querySelectorAll<HTMLElement>('[data-state="problem"]')]
    lastProblem = (lastProblem + 1) % problems.length
    problems[lastProblem].scrollIntoView({ block: 'center' })
    problems[lastProblem].querySelector<HTMLElement>('[data-eq-edit]')?.focus({ preventScroll: true })
  }

  function typeText(text: string): void {
    // Typing the first line must not swap the field for the list.
    if (empty) asText = true
    texts++
    setText(textFile, text)
  }

  function loadText(text: string): void {
    asText = false
    notice = ''
    onload({ id: '', name: 'Pasted config', mode: 'config', files: withFileText(config, textFile, text).files })
  }

  const canPaste = 'readText' in (navigator.clipboard ?? {})

  async function paste(): Promise<void> {
    try {
      const text = await navigator.clipboard.readText()
      if (text.trim()) loadText(text)
      else notice = 'There is no text to paste.'
    } catch {
      notice = 'The clipboard cannot be read here. Paste into the field instead.'
    }
  }

  async function copy(): Promise<void> {
    try {
      await navigator.clipboard.writeText(files[textFile].text)
      copied = true
      setTimeout(() => (copied = false), 1500)
    } catch {
      notice = 'This could not be copied. Select the text and copy it by hand.'
    }
  }

  // ── Files ─────────────────────────────────────────────────────────────

  let picker: HTMLInputElement | undefined = $state()
  /** The file a line needs, or empty for a new config. */
  let wanted = ''

  function pick(missing = ''): void {
    wanted = missing
    picker?.click()
  }

  async function picked(): Promise<void> {
    const chosen = [...(picker?.files ?? [])]
    // The same file can be picked again.
    if (picker) picker.value = ''
    if (!chosen.length) return
    const read: EqFile[] = []
    for (const chosenFile of chosen) {
      const { name, size } = chosenFile
      const file = isTooLarge(size) ? null : readFile(name, new Uint8Array(await chosenFile.arrayBuffer()))
      if (!file) {
        notice = `${name} is too large for a config.`
        return
      }
      read.push(file)
    }
    notice = ''
    if (wanted) return onedit(withFiles(config, read, wanted))
    const { config: loaded, unused } = configFromFiles(read)
    asText = false
    onload(loaded)
    if (unused.length) notice = `Not part of ${loaded.files[0].name} and left out: ${unused.join(', ')}.`
  }
</script>

<div class="z-10 -mx-4 grid h-48 shrink-0 bg-background px-4 pb-2 sm:h-60 [&>*]:h-full [@media(min-height:36rem)]:sticky [@media(min-height:36rem)]:top-0">
  <EqCurve ops={program.ops} sampleRate={program.sampleRate} {dots} {dimmed} {spectrum} {fit} ondrag={drag} onpick={(key) => edit(rows.find((r) => r.key === key)!)} />
</div>

<EqHeadroom setting={config} />

{#if program.devices.length > 1}
  <label class="flex items-center gap-3 border-t border-white/10 py-2 text-sm text-primary">
    <span class="flex-1">Device</span>
    <select
      value={program.device ?? ''}
      onchange={(event) => onedit({ ...config, device: event.currentTarget.value })}
      class="h-9 min-w-0 max-w-[65%] truncate rounded-lg bg-white/5 px-3 text-primary"
    >
      {#if !program.device}<option value="" disabled>Choose yours</option>{/if}
      {#each program.devices as device (device)}
        <option value={device}>{deviceLabel(device)}</option>
      {/each}
    </select>
  </label>
{/if}

<div class="flex min-h-12 items-center gap-3 border-t border-white/10 py-2">
  <div class="min-w-0 flex-1 text-xs" role="status">
    {#if empty}
      <p class="text-muted">No config is loaded, so nothing is changed.</p>
    {:else if rows.some((r) => r.state === 'problem')}
      <button type="button" onclick={showProblem} class="min-h-8 text-left text-amber-300">
        {status.text} <span class="underline underline-offset-2">Show</span>
      </button>
    {:else}
      <p class={status.complete ? 'text-muted' : 'text-amber-300'}>{status.text}</p>
    {/if}
    {#if notice}<p class="text-amber-300">{notice}</p>{/if}
  </div>
  {#if !empty}
    <button type="button" onclick={() => (asText = !asText)} class="btn-secondary btn-sm shrink-0">
      {asText ? 'Show lines' : 'Edit text'}
    </button>
  {/if}
</div>

<input bind:this={picker} type="file" multiple accept=".txt,.cfg,.wav,text/plain,audio/wav" onchange={picked} class="hidden" data-testid="eq-file-picker" />

{#if showText}
  <div class="space-y-3">
    {#if empty}
      <div class="flex gap-2">
        {#if canPaste}<button type="button" onclick={paste} class="btn-primary btn-md flex-1">Paste</button>{/if}
        <button type="button" onclick={() => pick()} class="{canPaste ? 'btn-secondary' : 'btn-primary'} btn-md flex-1">Choose files</button>
      </div>
    {/if}
    {#if textFiles.length > 1}
      <select value={textFile} onchange={(event) => (openFile = Number(event.currentTarget.value))} aria-label="File" class="h-9 w-full rounded-lg bg-white/5 px-3 text-primary">
        {#each textFiles as { name, index } (index)}<option value={index}>{name}</option>{/each}
      </select>
    {/if}
    <EqTextField
      value={files[textFile]?.text ?? ''}
      label="Config text"
      placeholder={'Paste an Equalizer APO or AutoEq config, for example:\n\nPreamp: -6.2 dB\nFilter 1: ON PK Fc 105 Hz Gain 5.0 dB Q 0.70\nGraphicEQ: 20 0; 200 -2; 2000 3'}
      nowrap={!empty}
      onapply={(text, pasted) => (pasted && empty ? loadText(text) : typeText(text))}
      class="h-[45dvh] min-h-56"
    />
    {#if empty}
      <button type="button" onclick={addFilter} class="btn-secondary btn-md w-full">Start with a filter</button>
    {:else}
      <button type="button" onclick={copy} class="btn-secondary btn-md w-full">{copied ? 'Copied' : 'Copy text'}</button>
    {/if}
  </div>
{:else}
  <ul bind:this={list} aria-label="Lines of the config">
    {#each shown as row (row.key)}
      {@const text = textOf(row.file, row.line).trim()}
      {@const words = row.command ? describeCommand(row.command) : { name: text, value: '' }}
      <li class="border-t border-white/10" style:padding-left="{Math.min(row.depth, 5)}rem" data-eq-line={row.key} data-state={row.state}>
        {#if row.state === 'note'}
          <p class="truncate py-2 text-xs text-muted">{text}</p>
        {:else}
          <div class="flex min-h-12 items-center gap-3">
            <ToggleSwitch
              checked={row.state !== 'off'}
              label={words.name}
              onchange={(on) => setLine(row.file, row.line, switchLine(textOf(row.file, row.line), on))}
            />
            <button type="button" data-eq-edit onclick={() => edit(row)} class="flex min-h-12 min-w-0 flex-1 flex-col justify-center py-1.5 text-left">
              <span class="flex w-full items-center gap-3">
                <span class="min-w-0 flex-1 truncate text-sm {row.state === 'applied' ? 'text-primary' : 'text-muted'}">{words.name}</span>
                <span class="max-w-[60%] shrink-0 truncate whitespace-pre text-xs tabular-nums text-muted">
                  {row.state === 'idle' ? row.message : [sideName(row), words.value].filter(Boolean).join('  ')}
                </span>
              </span>
              {#if row.message && row.state !== 'idle'}
                <span class="text-xs {row.state === 'problem' ? 'text-amber-300' : 'text-muted'}">{row.message}</span>
              {/if}
            </button>
            {#if row.missingFile}
              <button type="button" onclick={() => pick(row.missingFile)} class="btn-secondary btn-sm shrink-0">Choose file</button>
            {/if}
          </div>
        {/if}
      </li>
    {/each}
  </ul>
  {#if rows.length > shown.length}
    <button type="button" onclick={() => (showAll = true)} class="btn-secondary btn-md w-full">Show all {rows.length} lines</button>
  {/if}
  <button type="button" onclick={addFilter} class="btn-secondary btn-md mt-2 w-full">Add filter</button>
{/if}

{#if editing && editedRow}
  <EqLineEditor
    text={textOf(editing.file, editing.line)}
    row={editedRow}
    {program}
    {dimmed}
    onchange={setEdited}
    ondelete={deleteEdited}
    onclose={() => (editing = null)}
  />
{/if}
