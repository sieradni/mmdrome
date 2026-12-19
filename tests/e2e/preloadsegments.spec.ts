import { test, expect } from '@playwright/test'
import { bootSongLibrary, makeLibrary } from './thumbflowHelpers'
import { openSettingsSection } from './libraryHarness'

test('duplicate queue occurrences have distinct Now Playing preload segment keys', async ({ page }) => {
  test.setTimeout(120_000)
  const pageErrors: string[] = []
  page.on('pageerror', (err) => pageErrors.push(String(err)))

  await bootSongLibrary(page, makeLibrary(1, 5))

  // The strip is ambient and hidden with the default preload setting of zero.
  // Enable the real setting through Settings → Playback before playing.
  await openSettingsSection(page, 'playback')
  const preload = page.locator('section', { has: page.getByRole('heading', { name: 'Preloading' }) })
  await preload.getByRole('button', { name: '5', exact: true }).click()
  await page.getByRole('button', { name: 'Songs', exact: true }).click()

  // Play the first song, then add TWO more occurrences of that same song.
  await page.locator('[data-track-id]').first().click()
  await expect(page.getByTestId('mini-player')).toBeVisible()
  const add = page.getByRole('button', { name: 'Add to queue', exact: true }).first()
  await add.click()
  await add.click()
  await page.waitForTimeout(300)

  await page.getByTestId('mini-player').click()

  // Both occurrences must render. The old id-keyed each block can throw
  // each_key_duplicate here even though duplicate queue rows are legal.
  const strip = page.locator('[role="img"][aria-label*="upcoming tracks downloaded"]')
  await expect(strip).toBeVisible()
  const duplicateSegments = strip.locator('[title="Track 0 of Album 0"]')
  await expect(duplicateSegments.first()).toBeVisible()
  expect(await duplicateSegments.count()).toBeGreaterThanOrEqual(2)
  expect(pageErrors.filter((error) => /each_key_duplicate|Duplicate key/i.test(error))).toEqual([])
})
