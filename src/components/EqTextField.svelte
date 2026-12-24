<script lang="ts">
  /**
   * Config text to type into. It is applied once typing pauses, so that half a
   * number is never heard, and at once when text is pasted or the field is left.
   */
  import { onDestroy, untrack } from 'svelte'

  interface Props {
    value: string
    label: string
    onapply: (text: string, pasted: boolean) => void
    placeholder?: string
    rows?: number
    /** Long lines run on instead of wrapping. */
    nowrap?: boolean
    invalid?: boolean
    class?: string
  }

  let { value, label, onapply, placeholder, rows, nowrap = false, invalid = false, class: className = '' }: Props = $props()

  const PAUSE_MS = 400

  /** The browser knows one kind of line break only. A text with Windows line breaks gets them back. */
  const shown = $derived(value.replaceAll('\r\n', '\n'))
  const asBefore = (text: string) => (value.includes('\r\n') ? text.replaceAll('\n', '\r\n') : text)

  /** Typed and not applied yet. No $state: while a component is taken away, that still reads the value before. */
  let waiting: string | null = null
  let timer: ReturnType<typeof setTimeout> | undefined

  function apply(pasted = false): void {
    clearTimeout(timer)
    const text = waiting
    waiting = null
    if (text !== null) onapply(asBefore(text), pasted)
  }

  function input(event: Event & { currentTarget: HTMLTextAreaElement }): void {
    waiting = event.currentTarget.value
    clearTimeout(timer)
    if ((event as unknown as InputEvent).inputType === 'insertFromPaste') apply(true)
    else timer = setTimeout(apply, PAUSE_MS)
  }

  // Something else changed the text, like Reset. What was typed before does not come after it.
  $effect.pre(() => {
    void value
    untrack(() => {
      clearTimeout(timer)
      waiting = null
    })
  })

  onDestroy(() => apply())
</script>

<textarea
  value={shown}
  aria-label={label}
  aria-invalid={invalid}
  {placeholder}
  {rows}
  wrap={nowrap ? 'off' : 'soft'}
  spellcheck="false"
  autocapitalize="off"
  autocomplete="off"
  class="block w-full resize-none rounded-lg bg-white/5 px-3 py-2 font-mono leading-normal text-primary placeholder:text-muted/60 {className}"
  oninput={input}
  onblur={() => apply()}
></textarea>
