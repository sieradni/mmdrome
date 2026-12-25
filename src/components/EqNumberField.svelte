<script lang="ts">
  /** A number to type, and a slider to find it by ear. */
  import AppSlider from './AppSlider.svelte'

  interface Props {
    label: string
    unit?: string
    value: number
    /** What the slider covers. A typed number may go past it. */
    min: number
    max: number
    /** For a number that is heard in proportion, like a frequency. */
    log?: boolean
    disabled?: boolean
    round: (value: number) => number
    onchange: (value: number) => void
  }

  let { label, unit = '', value, min, max, log = false, disabled = false, round, onchange }: Props = $props()

  const position = $derived(log ? Math.log(value / min) / Math.log(max / min) : (value - min) / (max - min))
  const valueAt = (part: number) => round(log ? min * (max / min) ** part : min + part * (max - min))
  const text = $derived(String(Number(value.toFixed(3))))
  const signed = $derived(min < 0)

  function type(event: Event & { currentTarget: HTMLInputElement }): void {
    const field = event.currentTarget
    const number = Number(field.value.trim().replace(',', '.').replace('−', '-'))
    if (field.value.trim() && Number.isFinite(number) && (!log || number > 0)) onchange(number)
    field.value = text
  }
</script>

<div>
  <label class="flex items-center gap-2 text-sm text-primary">
    <span class="flex-1">{label}</span>
    <!-- The number pad of a phone has no minus. -->
    <input
      type="text"
      inputmode={signed ? 'text' : 'decimal'}
      value={text}
      {disabled}
      onchange={type}
      onfocus={(event) => event.currentTarget.select()}
      class="h-9 w-24 rounded-lg bg-white/5 px-2 text-right tabular-nums text-primary disabled:opacity-40"
    />
    <span class="w-14 text-xs text-muted">{unit}</span>
  </label>
  <AppSlider
    {label}
    min={0}
    max={1}
    step={0.004}
    {disabled}
    valueText={(part) => `${valueAt(part)} ${unit}`.trim()}
    bind:value={() => position, (part) => onchange(valueAt(part))}
  />
</div>
