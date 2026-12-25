import { test, expect, type Page } from '@playwright/test'
import { bootApp } from './boot'
import { installNavidromeMock, seedMockCredentials } from './navidromeMock'

// The library's filter and sort reach the auto queue only when asked (B7). The
// action stands in the dialog where the filter or sort is made, copies only
// that one, and can be undone there. Also the auto-queue sort editor in the
// queue's filter panel: always rendered, live and persisted while shuffle is
// on. That half runs against the Navidrome mock because the toggle needs an
// ACTIVE track.

async function openQueueFilter(page: Page, activeTrack = false): Promise<void> {
  // Idle boot: the empty mini-bar opens Now Playing, whose button opens the
  // queue. With an ACTIVE track the mini-bar itself opens the detail view —
  // same button, different surface (see openDetailFromMiniBar in the
  // persistence spec). Either way the queue button is one click from there.
  if (activeTrack) {
    const bar = page.getByRole('button', { name: /Midnight Drive The Orbitals/ })
    await bar.last().click()
  } else {
    await page.getByText('Not playing').first().click()
  }
  await page.getByRole('button', { name: 'Open queue' }).click()
  await page.getByRole('button', { name: 'Close queue' }).waitFor({ state: 'visible' })
  await page.getByRole('button', { name: 'Auto queue filters' }).click()
}

const useFor = (page: Page, part: 'filter' | 'sort') =>
  page.getByRole('dialog', { name: `Library ${part === 'filter' ? 'filters' : 'sort'}` }).getByRole('button', { name: 'Use for the auto queue' })

test('a library filter is offered to the auto queue, used, and undone', async ({ page }) => {
  await bootApp(page)
  await page.getByRole('button', { name: 'Filter', exact: true }).click()
  await expect(useFor(page, 'filter')).toHaveCount(0)

  await page.getByLabel('Loved tracks only').check()
  await useFor(page, 'filter').click()
  const dialog = page.getByRole('dialog', { name: 'Library filters' })
  await expect(dialog.getByText('The auto queue uses this filter.')).toBeVisible()
  await dialog.getByRole('button', { name: 'Undo' }).click()
  await expect(useFor(page, 'filter')).toBeVisible()

  await useFor(page, 'filter').click()
  await page.getByRole('button', { name: 'Close filters' }).click()
  await expect(page.getByRole('button', { name: 'Filter · 1', exact: true })).toBeVisible()
  await openQueueFilter(page)
  await expect(page.getByLabel('Loved tracks only')).toBeChecked()
})

test('using the sort leaves the auto queue filter alone', async ({ page }) => {
  await bootApp(page)
  await page.getByRole('button', { name: 'Filter', exact: true }).click()
  await page.getByLabel('Loved tracks only').check()
  await page.getByRole('button', { name: 'Close filters' }).click()
  await page.getByRole('button', { name: /^Sort/ }).click()
  await page.getByRole('button', { name: 'Year', exact: true }).first().click()
  await useFor(page, 'sort').click()
  await page.getByRole('button', { name: 'Close sort' }).click()
  await openQueueFilter(page)
  const dialog = page.getByRole('dialog', { name: 'Auto queue filters' })
  await expect(dialog.getByRole('button', { name: /^Year [↑↓]$/ })).toBeVisible()
  await expect(page.getByLabel('Loved tracks only')).not.toBeChecked()
})

test('the auto-queue sort editor stays visible and armed while shuffle is on', async ({ page }) => {
  await installNavidromeMock(page)
  await bootApp(page)
  await seedMockCredentials(page)
  await page.reload({ waitUntil: 'networkidle' })
  await expect(page.locator('[data-app-ready]')).toBeAttached({ timeout: 15_000 })

  // Activate a track so the queue island (with its shuffle toggle) renders.
  await page.getByText('Midnight Drive').first().click()
  await expect(page.getByText('Midnight Drive')).toHaveCount(2, { timeout: 10_000 })

  // Shuffle OFF: the sort editor is visible; picking Rating arms it (the
  // arrow marks the direction). The picker's accessible name grows the
  // arrow once selected ("Rating ↑"), so the arrow is asserted via the
  // modal body, not the button name.
  await openQueueFilter(page, true)
  const filterDialog = page.getByRole('dialog', { name: 'Auto queue filters' })
  await expect(page.getByText('Sort order')).toBeVisible()
  await page.getByRole('button', { name: 'Rating', exact: true }).click()
  // Rating arms DESCENDING by default (the library sort menu's convention:
  // length/year open ascending, everything else descending) — the picker's
  // accessible name grows the arrow.
  await expect(filterDialog.getByRole('button', { name: 'Rating ↓' })).toBeVisible()
  await page.keyboard.press('Escape')

  // Shuffle ON: the editor STAYS rendered (2026-10-24). Since the 2026-11-01
  // sort rework shuffle IS a sort — turning it on arms Random and remembers the
  // stack that was armed, so the honest state of this dialog is Random live with
  // its re-roll control, not a stale Rating chip that no longer orders anything.
  await page.getByRole('button', { name: 'Toggle shuffle', exact: true }).click()
  await page.getByRole('button', { name: 'Auto queue filters' }).click()
  const shuffleDialog = page.getByRole('dialog', { name: 'Auto queue filters' })
  await expect(shuffleDialog.getByText('Sort order')).toBeVisible()
  await expect(shuffleDialog.getByRole('button', { name: 'Random', exact: true })).toBeVisible()
  await expect(shuffleDialog.getByTestId('reroll-random')).toBeVisible()

  // …and it is still WRITABLE under shuffle: picking a real key exits random
  // (the button un-highlights, restore is dropped) and the next tap flips it,
  // so the arrows are live controls rather than stale badges.
  await shuffleDialog.getByRole('button', { name: 'Rating', exact: true }).click()
  await expect(shuffleDialog.getByRole('button', { name: 'Rating ↓' })).toBeVisible()
  await shuffleDialog.getByRole('button', { name: 'Rating ↓' }).click()
  await expect(shuffleDialog.getByRole('button', { name: 'Rating ↑' })).toBeVisible()
})
