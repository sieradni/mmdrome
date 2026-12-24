<script lang="ts">
  /** One line of a config: its numbers, its curve and its text. Every change is heard at once. */
  import { describeCommand, filterDot, pointDots, SHAPE_NAMES } from '../lib/eq/apoDescribe'
  import { filterHasGain, isCalculated, type ApoCommand, type FilterShape, type FilterWidth } from '../lib/eq/apoLine'
  import {
    FILTER_SHAPES,
    setFilterFrequency,
    setFilterGain,
    setFilterShape,
    setFilterWidth,
    setGraphicGain,
    setLeadingNumber,
    shownWidth,
    switchLine,
  } from '../lib/eq/apoLineEdit'
  import type { ApoProgram, ApoRow } from '../lib/eq/apoProgram'
  import { roundFrequency } from '../lib/eq/eqGraph'
  import EqCurve from './EqCurve.svelte'
  import EqNumberField from './EqNumberField.svelte'
  import EqSheetModal from './EqSheetModal.svelte'
  import EqTextField from './EqTextField.svelte'

  interface Props {
    text: string
    row: ApoRow
    program: ApoProgram
    dimmed?: boolean
    onchange: (text: string) => void
    ondelete: () => void
    onclose: () => void
  }

  let { text, row, program, dimmed = false, onchange, ondelete, onclose }: Props = $props()

  // svelte-ignore state_referenced_locally -- the line as it was when this opened
  const before = text

  /** The last command the text made, so that a typing error does not take the fields away. */
  let command = $state.raw<ApoCommand | null>(null)
  $effect.pre(() => {
    if (row.command) command = row.command
  })

  const broken = $derived(!row.command)
  /** Its numbers are made by `expressions`. There is nothing in the text to put another one in. */
  const calculated = $derived(isCalculated(text))
  const title = $derived(row.command ? describeCommand(row.command).name : 'Config line')
  const dots = $derived(command?.kind === 'graphic' ? pointDots(row) : [filterDot(row)].filter((d) => d !== null))
  const drawn = $derived(command?.kind === 'filter' || command?.kind === 'graphic' || command?.kind === 'preamp')

  const tenths = (value: number) => Math.round(value * 10) / 10
  const hundredths = (value: number) => Math.round(value * 100) / 100

  const WIDTHS: Record<FilterWidth['by'], { label: string; unit: string; min: number; max: number }> = {
    q: { label: 'Q', unit: '', min: 0.1, max: 30 },
    octaves: { label: 'Width', unit: 'octaves', min: 0.05, max: 6 },
    slope: { label: 'Slope', unit: 'dB/oct', min: 1, max: 24 },
  }

  function drag(key: string, hz: number, db: number | null): void {
    if (command?.kind === 'graphic') return onchange(setGraphicGain(text, Number(key), db ?? 0))
    const moved = command?.kind === 'filter' && hz !== command.fc ? setFilterFrequency(text, hz) : text
    onchange(db === null ? moved : setFilterGain(moved, db))
  }
</script>

<EqSheetModal open {title} {onclose}>
  <div class="space-y-3">
    {#if row.state === 'off'}
      <div class="flex items-center gap-3">
        <p class="flex-1 text-sm text-muted">This line is off, so it is not heard.</p>
        <button type="button" onclick={() => onchange(switchLine(text, true))} class="btn-secondary btn-sm shrink-0">Switch on</button>
      </div>
    {/if}
    {#if drawn}
      <div class="grid h-32 [&>*]:h-full {broken ? 'opacity-40' : ''}">
        <EqCurve ops={program.ops} sampleRate={program.sampleRate} {dots} {dimmed} fit={before} ondrag={drag} />
      </div>
    {/if}

    {#if calculated}
      <p class="text-xs text-muted">Values on this line are calculated from expressions. Change them in its text.</p>
    {:else if command?.kind === 'filter'}
      {@const width = shownWidth(command)}
      <div class="space-y-1">
        <label class="flex items-center gap-2 pb-2 text-sm text-primary">
          <span class="flex-1">Shape</span>
          <select
            value={command.shape}
            disabled={broken}
            onchange={(event) => onchange(setFilterShape(text, event.currentTarget.value as FilterShape))}
            class="h-9 w-40 rounded-lg bg-white/5 px-3 text-primary disabled:opacity-40"
          >
            {#each FILTER_SHAPES as shape (shape)}
              <option value={shape}>{SHAPE_NAMES[shape]}</option>
            {/each}
          </select>
        </label>
        <EqNumberField
          label="Frequency"
          unit="Hz"
          value={command.fc}
          min={20}
          max={20000}
          log
          disabled={broken}
          round={roundFrequency}
          onchange={(hz) => onchange(setFilterFrequency(text, hz))}
        />
        {#if filterHasGain(command.shape)}
          <EqNumberField
            label="Gain"
            unit="dB"
            value={command.gainDb}
            min={-24}
            max={24}
            disabled={broken}
            round={tenths}
            onchange={(db) => onchange(setFilterGain(text, db))}
          />
        {/if}
        <EqNumberField
          {...WIDTHS[width.by]}
          value={width.value}
          log
          disabled={broken}
          round={hundredths}
          onchange={(value) => onchange(setFilterWidth(text, value))}
        />
      </div>
    {:else if command?.kind === 'preamp'}
      <EqNumberField
        label="Level"
        unit="dB"
        value={command.gainDb}
        min={-24}
        max={24}
        disabled={broken}
        round={tenths}
        onchange={(db) => onchange(setLeadingNumber(text, db))}
      />
    {:else if command?.kind === 'graphic'}
      <p class="text-xs text-muted">Drag a point to change its level. Pinch or scroll on the graph to zoom in.</p>
    {/if}

    <div>
      <p class="pb-1.5 text-sm text-primary">Text</p>
      <EqTextField
        value={text}
        label="Text of this line"
        rows={command?.kind === 'graphic' ? 4 : 2}
        invalid={row.state === 'problem'}
        onapply={(typed) => onchange(typed.replace(/[\r\n]+/g, ' '))}
      />
      {#if row.message}
        <p role="status" class="pt-1.5 text-xs {row.state === 'problem' ? 'text-amber-300' : 'text-muted'}">{row.message}</p>
      {/if}
    </div>

    <!-- Always in reach: what is above can be taller than a phone. -->
    <div class="sticky bottom-0 -mx-4 -mb-3.5 flex items-center gap-2 border-t border-white/10 bg-surface px-4 py-3">
      <button type="button" onclick={ondelete} class="btn-quiet btn-md -ml-4 text-red-400!">Delete line</button>
      <span class="flex-1"></span>
      {#if text !== before}
        <button type="button" onclick={() => onchange(before)} class="btn-secondary btn-md">Undo</button>
      {/if}
      <button type="button" onclick={onclose} class="btn-primary btn-md">Done</button>
    </div>
  </div>
</EqSheetModal>
