import { test, expect, type Page } from '@playwright/test'
import { bootApp } from './boot'
import { installNavidromeMock, seedMockCredentials } from './navidromeMock'

async function bootLibrary(page: Page): Promise<void> {
  await installNavidromeMock(page)
  await bootApp(page)
  await seedMockCredentials(page)
  await page.reload()
  await expect(page.locator('main [data-track-id]').first()).toBeVisible({ timeout: 15_000 })
}

test('a first run leads to the server fields, and offers no transport that cannot play', async ({ page }) => {
  await bootApp(page)
  const mini = page.getByTestId('mini-player')
  await expect(mini).toContainText('Queue is empty')
  for (const name of ['Previous track', 'Play', 'Next track']) {
    await expect(mini.getByRole('button', { name, exact: true })).toBeDisabled()
  }

  for (const tab of ['Albums', 'Artists', 'Songs']) {
    await page.getByRole('navigation').getByRole('button', { name: tab, exact: true }).click()
    await expect(page.getByRole('heading', { name: 'Connect your music' })).toBeVisible()
  }
  await page.getByRole('button', { name: 'Connect to Navidrome' }).click()
  await expect(page.getByTestId('navidrome-url')).toBeVisible()
  await expect(page.getByLabel('Password').first()).toHaveAttribute('type', 'password')
})

test('a search with no result names the search, not filters nobody set', async ({ page }) => {
  await bootLibrary(page)
  const search = page.getByLabel('Fuzzy search tracks, artists, albums')
  for (const tab of ['Songs', 'Albums', 'Artists']) {
    await page.getByRole('navigation').getByRole('button', { name: tab, exact: true }).click()
    await search.fill('zzqqxx')
    await expect(page.getByText(`No ${tab.toLowerCase()} match “zzqqxx”`, { exact: true })).toBeVisible()
    await expect(page.getByRole('button', { name: 'Clear filters' })).toHaveCount(0)
    await page.getByRole('button', { name: 'Clear search' }).click()
    await expect(page.locator('main [data-track-id], main [data-album], main [data-artist]').first()).toBeVisible()
  }
})

test('the buttons on a song row are wide enough to hit and as tall as the row', async ({ page }) => {
  await bootLibrary(page)
  const row = page.locator('main [data-track-id]').first()
  const height = (await row.boundingBox())!.height
  for (const button of [row.getByRole('button', { name: 'Add to queue' }), row.getByRole('button', { name: 'More options' })]) {
    const box = (await button.boundingBox())!
    expect(box.width).toBeGreaterThanOrEqual(40)
    expect(box.height).toBeGreaterThanOrEqual(Math.min(44, height - 2))
  }
})
