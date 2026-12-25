const CONTROLS =
  'button:not(:disabled), a[href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex="0"]'

/** Keeps Tab inside an open dialog or panel: past the last control it goes to
 *  the first, and back. Call it from the node's own keydown. */
export function containTab(event: KeyboardEvent, node: HTMLElement): void {
  if (event.key !== 'Tab') return
  const controls = Array.from(node.querySelectorAll<HTMLElement>(CONTROLS)).filter((el) => el.getClientRects().length > 0)
  const first = controls[0]
  const last = controls.at(-1)
  if (!first || !last) {
    event.preventDefault()
    node.focus()
  } else if (event.shiftKey && (document.activeElement === first || document.activeElement === node)) {
    event.preventDefault()
    last.focus()
  } else if (!event.shiftKey && document.activeElement === last) {
    event.preventDefault()
    first.focus()
  }
}
