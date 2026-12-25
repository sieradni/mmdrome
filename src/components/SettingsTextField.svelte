<script lang="ts">
  import type { HTMLInputAttributes } from 'svelte/elements'

  /**
   * A labelled text setting. The label stays visible once the field is filled
   * in: a placeholder alone left three anonymous boxes to tell apart.
   * Addresses and names are never auto-capitalised or spell-checked.
   */
  let { label, value, oninput, type = 'text', placeholder, autocomplete = 'off', testId }: {
    label: string
    value: string | undefined
    oninput: (event: Event) => void
    type?: 'text' | 'url' | 'password'
    placeholder?: string
    autocomplete?: HTMLInputAttributes['autocomplete']
    testId?: string
  } = $props()
</script>

<label class="block">
  <span class="mb-1 block text-sm text-muted">{label}</span>
  <input
    {type}
    {placeholder}
    {autocomplete}
    {oninput}
    value={value ?? ''}
    autocapitalize="none"
    spellcheck="false"
    data-testid={testId}
    class="w-full rounded-lg bg-surface-hover px-4 py-2 text-sm text-primary placeholder-muted outline-none ring-1 ring-transparent transition-colors focus:ring-accent-ring"
  />
</label>
