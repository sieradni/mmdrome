import { test, expect, type Page } from '@playwright/test'
import { bootApp } from './boot'
import { installNavidromeMock, seedMockCredentials } from './navidromeMock'

// The lyrics view is only shown for a song that has lyrics, so it cannot be the
// one that loads them: from 2026-09-14 to 2026-12-25 it was, no load ever
// started, and lyrics were unreachable. The service's own tests passed.

const LINES = ['Low tide in the harbour', 'Someone left the light on']

async function openPlayer(page: Page): Promise<void> {
  await installNavidromeMock(page)
  await page.route('**/getLyricsBySongId*', (route) => {
    const has = !route.request().url().includes('mock-2')
    const line = LINES.map((value, i) => ({ start: i * 60_000, value }))
    return route.fulfill({
      headers: { 'Access-Control-Allow-Origin': '*' },
      json: {
        'subsonic-response': {
          status: 'ok',
          version: '1.16.1',
          lyricsList: { structuredLyrics: has ? [{ synced: true, lang: 'en', line }] : [] },
        },
      },
    })
  })
  await bootApp(page)
  await seedMockCredentials(page)
  await page.reload({ waitUntil: 'networkidle' })
  await page.locator('main [data-track-id="navidrome-mock-1"]').click()
  await page.getByTestId('mini-player').click()
}

test.describe('phone', () => {
  test.use({ viewport: { width: 390, height: 844 } })

  test('a song with lyrics offers them, and the next song without them returns to the artwork', async ({ page }) => {
    await openPlayer(page)
    const player = page.getByRole('region', { name: 'Player' })
    await player.getByRole('button', { name: 'Show lyrics' }).click()
    await expect(player.getByText(LINES[0])).toBeVisible()

    await player.getByRole('button', { name: 'Next track' }).click()
    await expect(player.getByText('Golden Hour')).toBeVisible()
    await expect(player.getByText(LINES[0])).toBeHidden()
    await expect(player.getByRole('button', { name: /^Show (lyrics|artwork)$/ })).toHaveCount(0)
  })
})

test('a wide window shows the lyrics beside the artwork', async ({ page }) => {
  await openPlayer(page)
  await expect(page.getByRole('region', { name: 'Player' }).getByText(LINES[1])).toBeVisible()
})
