import { test, expect, type Page } from '@playwright/test'
import { bootApp } from './boot'
import { installNavidromeMock, seedMockCredentials } from './navidromeMock'

/** One complete load, so the next start has a saved library. */
async function saveLibrary(page: Page): Promise<void> {
  await installNavidromeMock(page)
  await bootApp(page)
  await seedMockCredentials(page)
  await page.reload()
  await expect(page.locator('main [data-track-id]')).toHaveCount(3)
}

const json = (body: Record<string, unknown>) => ({
  status: 200, contentType: 'application/json', headers: { 'Access-Control-Allow-Origin': '*' },
  body: JSON.stringify({ 'subsonic-response': { status: 'ok', version: '1.16.1', ...body } }),
})

test('the saved library is on screen and plays while the server has not answered', async ({ page }) => {
  await saveLibrary(page)
  let answer!: () => void
  const held = new Promise<void>((resolve) => { answer = resolve })
  await page.route('**/ping.view*', async (route) => {
    await held
    await route.fulfill(json({}))
  })
  await page.reload()

  await expect(page.locator('main [data-track-id]')).toHaveCount(3)
  await expect(page.locator('[data-app-ready]')).toBeAttached()
  await expect(page.getByText('Connecting to server…')).toBeVisible()
  await page.locator('main [data-track-id="navidrome-mock-3"] button').first().click()
  await expect(page.getByTestId('mini-player')).toContainText('Paper Planes')
  await expect(page.getByTestId('mini-player').getByRole('button', { name: 'Pause' })).toBeVisible()

  // The answer arrives behind the user's back and leaves playback alone.
  answer()
  await expect(page.getByText('Connecting to server…')).toBeHidden()
  await expect(page.getByTestId('mini-player')).toContainText('Paper Planes')
  await expect(page.locator('main [data-track-id]')).toHaveCount(3)
})

test('songs the server gained since the last load appear without a restart', async ({ page }) => {
  await saveLibrary(page)
  let answer!: () => void
  const held = new Promise<void>((resolve) => { answer = resolve })
  await page.route('**/getScanStatus.view*', (route) => route.fulfill(json({ scanStatus: { lastScan: '2030-01-01T00:00:00Z' } })))
  await page.route('**/search3.view*', async (route) => {
    await held
    const song = (id: string, title: string) => ({ id, title, artist: 'A', album: 'B', duration: 200, suffix: 'flac', starred: 'false' })
    await route.fulfill(json({ searchResult3: { song: [song('mock-1', 'Midnight Drive'), song('new', 'Brand New')] } }))
  })
  await page.reload()
  await expect(page.locator('main [data-track-id]')).toHaveCount(3)
  answer()
  await expect(page.locator('main')).toContainText('Brand New')
  await expect(page.locator('main [data-track-id]')).toHaveCount(2)
})
