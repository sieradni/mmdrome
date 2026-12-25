import { test, expect, type Page } from '@playwright/test'
import { bootApp } from './boot'
import { installNavidromeMock, seedMockCredentials } from './navidromeMock'

// Song payloads carry the field names a real Navidrome sends (`discNumber`,
// `displayAlbumArtist`), in the alphabetical order it returns them.
const song = (id: string, title: string, album: string, albumId: string, track: number, extra: Record<string, unknown> = {}) => ({
  id, title, artist: 'Main Artist', album, albumId, track, duration: 200, year: 2021, genre: 'Electronic',
  suffix: 'flac', bitRate: 320, size: 1000, starred: 'false', created: '2024-02-15T00:00:00Z', path: `Music/${id}.flac`,
  displayAlbumArtist: 'Main Artist', ...extra,
})
const CATALOG = [
  song('t3', 'An Ending', 'Ordered', 'al-1', 1, { discNumber: 2 }),
  song('t2', 'Middle Song', 'Ordered', 'al-1', 2, { discNumber: 1, artist: 'A Guest', userRating: 5 }),
  song('t1', 'Zebra Intro', 'Ordered', 'al-1', 1, { discNumber: 1 }),
  song('g1', 'Hit A', 'Greatest Hits', 'al-2', 1, { artist: 'Queen', displayAlbumArtist: 'Queen' }),
  song('g2', 'Hit B', 'Greatest Hits', 'al-3', 1, { artist: 'ABBA', displayAlbumArtist: 'ABBA' }),
]

async function openAlbums(page: Page): Promise<void> {
  await installNavidromeMock(page, CATALOG)
  await bootApp(page)
  await seedMockCredentials(page)
  await page.reload()
  await expect(page.locator('[data-app-ready]')).toBeAttached({ timeout: 15_000 })
  await page.getByRole('navigation').getByRole('button', { name: 'Albums', exact: true }).click()
}

const rowOrder = (page: Page) =>
  page.locator('main [data-track-id]').evaluateAll((rows) => rows.map((el) => el.getAttribute('data-track-id')))

async function queueOrder(page: Page): Promise<(string | null)[]> {
  await page.getByTestId('mini-player').click()
  await page.getByRole('button', { name: 'Open queue' }).click()
  await expect(page.locator('[data-combined-index]').first()).toBeVisible()
  return page.locator('[data-combined-index]').evaluateAll((rows) => rows
    .sort((a, b) => Number(a.getAttribute('data-combined-index')) - Number(b.getAttribute('data-combined-index')))
    .map((el) => el.getAttribute('data-track-id')))
}

test('an album lists and plays in disc and track order, under its album artist', async ({ page }) => {
  await openAlbums(page)
  const card = page.locator('[data-album="Ordered"]')
  // The best-rated song is by a guest; the album is still the main artist's.
  await expect(card).toContainText('Main Artist')
  await card.click()
  const order = ['navidrome-t1', 'navidrome-t2', 'navidrome-t3']
  expect(await rowOrder(page)).toEqual(order)
  await page.getByRole('button', { name: 'Play all' }).click()
  await expect(page.getByTestId('mini-player')).toContainText('Zebra Intro')
  expect((await queueOrder(page)).slice(0, 3)).toEqual(order)
})

test('starting an album from a song continues with the next one', async ({ page }) => {
  await openAlbums(page)
  await page.locator('[data-album="Ordered"]').click()
  await page.locator('main [data-track-id="navidrome-t1"] button').first().click()
  await expect(page.getByTestId('mini-player')).toContainText('Zebra Intro')
  expect((await queueOrder(page)).slice(0, 3)).toEqual(['navidrome-t1', 'navidrome-t2', 'navidrome-t3'])
})

test('albums that share a name open separately', async ({ page }) => {
  await openAlbums(page)
  const cards = page.locator('[data-album="Greatest Hits"]')
  await expect(cards).toHaveCount(2)
  await cards.filter({ hasText: 'ABBA' }).click()
  expect(await rowOrder(page)).toEqual(['navidrome-g2'])
  await expect(page.locator('main')).toContainText('ABBA')
})

test('an album page names the album once, and each song keeps its own cover', async ({ page }) => {
  await openAlbums(page)
  await page.locator('[data-album="Ordered"]').click()
  await expect(page.locator('main')).toContainText('2021 · 10 min')
  const row = page.locator('main [data-track-id="navidrome-t2"]')
  await expect(row).toContainText('A Guest')
  await expect(row).not.toContainText('Ordered')
  await expect(row.locator('img')).toHaveCount(1)
})
