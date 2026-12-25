import { test, expect, type Page } from '@playwright/test'
import { bootSongLibrary } from './thumbflowHelpers'
import { AUTOEQ, EQ_SONG, bandGains, configLine, openEqualizerFromSettings, pasteConfig, presetSelect } from './eqHelpers'

// The EQ dialogs used to be a second, hand-rolled modal: a `fixed inset-0 z-50`
// overlay with `role="dialog" aria-modal="true"`. The attribute was untrue in
// practice — the audit measured focus still on the trigger OUTSIDE it and 42
// background buttons still tabbable — because nothing but a native `<dialog>`
// opened with showModal() actually contains focus and inerts the background.
// They now render through ModalShell (the app's one modal primitive).
//
// These are the audit's own measurements on the built bundle: after opening a
// dialog the active element is inside it, no background control can take focus,
// Tab never escapes, and closing returns focus to what opened it.

/** What the audit measured, taken from the live page. */
async function modalProbe(page: Page) {
  return page.evaluate(() => {
    const modal = document.querySelector('dialog:modal')
    const active = document.activeElement
    if (!modal) return { modalDialogs: 0, focusInside: false, backgroundFocusable: -1 }
    // Inertness is UA-level (no attribute to read), so probe it the way a user
    // would: try to focus each visible background control and see if it takes.
    let backgroundFocusable = 0
    const candidates = document.querySelectorAll<HTMLElement>(
      'button:not(:disabled), a[href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex="0"]'
    )
    for (const el of candidates) {
      if (modal.contains(el) || el.getClientRects().length === 0) continue
      el.focus()
      if (document.activeElement === el) backgroundFocusable++
    }
    ;(modal as HTMLElement).focus()
    return {
      modalDialogs: document.querySelectorAll('dialog:modal').length,
      focusInside: Boolean(active && modal.contains(active)),
      backgroundFocusable,
    }
  })
}

test('the line editor is a real modal: focus enters, the background is inert, focus returns to the row', async ({ page }) => {
  await bootSongLibrary(page, EQ_SONG)
  await openEqualizerFromSettings(page)
  await pasteConfig(page, AUTOEQ)

  const row = configLine(page, 2).locator('[data-eq-edit]')
  await row.click()
  await expect(page.getByRole('dialog', { name: 'Peak 105 Hz' })).toBeVisible()

  const probe = await modalProbe(page)
  expect(probe.modalDialogs, 'one native modal dialog').toBe(1)
  expect(probe.focusInside, 'focus starts inside the dialog').toBe(true)
  expect(probe.backgroundFocusable, 'no control behind the dialog can take focus').toBe(0)

  // Tab can never reach the EQ behind it.
  for (let i = 0; i < 24; i++) {
    await page.keyboard.press('Tab')
    expect((await modalProbe(page)).focusInside, `focus escaped after ${i + 1} tabs`).toBe(true)
  }

  await page.keyboard.press('Escape')
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect(row).toBeFocused()
})

test('a point opens the same editor, and gets the focus back (SVG trigger)', async ({ page }) => {
  await bootSongLibrary(page, EQ_SONG)
  await openEqualizerFromSettings(page)
  await pasteConfig(page, AUTOEQ)

  // The point is an SVG `<g tabindex="0">`, not a button: a pointer tap does
  // not focus it by itself, and ModalShell's old `instanceof HTMLElement` guard
  // refused to hand focus back to it — closing dropped focus on <body>.
  const dot = page.locator('[data-eq-dot="3"]')
  await dot.click()
  await expect(page.getByRole('dialog', { name: 'Peak 2110 Hz' })).toBeVisible()
  expect((await modalProbe(page)).focusInside, 'focus starts inside the dialog').toBe(true)

  await page.keyboard.press('Escape')
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect(dot, 'focus returns to the SVG dot that opened it').toBeFocused()

  await page.keyboard.press('Enter')
  await expect(page.getByRole('dialog', { name: 'Peak 2110 Hz' })).toBeVisible()
})

test('switching away from unsaved changes asks first', async ({ page }) => {
  await bootSongLibrary(page, EQ_SONG)
  await openEqualizerFromSettings(page)
  const question = page.getByRole('dialog', { name: 'Unsaved changes' })
  const band = page.locator('[data-eq-band="1000"]')
  await band.focus()
  await page.keyboard.press('PageUp')

  // Keep editing: nothing changes, and the list still shows what is open.
  await presetSelect(page).selectOption('bass_boost')
  await expect(question).toContainText('“Flat” has changes that are not saved.')
  await question.getByRole('button', { name: 'Keep editing' }).click()
  await expect(presetSelect(page)).toHaveValue('flat')
  expect((await bandGains(page))[5]).toBe(3)

  // Save first: a new preset, and then the one that was picked.
  await presetSelect(page).selectOption('bass_boost')
  await question.getByRole('button', { name: 'Save first' }).click()
  await expect(page.getByLabel('Name')).toHaveValue('Flat (modified)')
  await page.getByRole('dialog').getByRole('button', { name: 'Save', exact: true }).click()
  await expect(presetSelect(page)).toHaveValue('bass_boost')
  await expect(presetSelect(page).locator('option', { hasText: 'Flat (modified)' })).toHaveCount(1)

  // Discard: the picked one, and the edit is gone.
  await band.focus()
  await page.keyboard.press('PageUp')
  await presetSelect(page).selectOption('v_shape')
  await question.getByRole('button', { name: 'Discard and continue' }).click()
  await expect(presetSelect(page)).toHaveValue('v_shape')
  await presetSelect(page).selectOption('bass_boost')
  expect((await bandGains(page))[5]).toBe(0)
})

test('a pasted config is unsaved work, and the bands ask before they replace it', async ({ page }) => {
  await bootSongLibrary(page, EQ_SONG)
  await openEqualizerFromSettings(page)
  await pasteConfig(page, AUTOEQ)
  await page.getByRole('tab', { name: 'Bands' }).click()
  await page.getByRole('button', { name: 'Open as config' }).click()

  const question = page.getByRole('dialog', { name: 'Unsaved changes' })
  await expect(question).toContainText('“Pasted config” is not saved.')
  await question.getByRole('button', { name: 'Keep editing' }).click()
  await expect(page.getByRole('tab', { name: 'Bands' })).toHaveAttribute('aria-selected', 'true')

  await page.getByRole('button', { name: 'Open as config' }).click()
  await question.getByRole('button', { name: 'Discard and continue' }).click()
  await expect(page.locator('[data-eq-line]')).toHaveCount(1)
  await expect(configLine(page, 1)).toContainText('GraphicEQ')
})
