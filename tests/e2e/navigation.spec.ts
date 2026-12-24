import { test, expect, devices, type Page } from '@playwright/test'
import { bootApp } from './boot'
import { installNavidromeMock, seedMockCredentials } from './navidromeMock'

async function boot(page: Page): Promise<void> {
  await installNavidromeMock(page)
  await bootApp(page)
  await seedMockCredentials(page)
  await page.reload()
  await expect(page.locator('main [data-track-id]')).toHaveCount(3)
}

const tab = (page: Page, name: string) => page.getByRole('navigation').getByRole('button', { name, exact: true })
const region = (page: Page, name: string) => page.getByRole('region', { name, exact: true })

async function play(page: Page): Promise<void> {
  await page.locator('main [data-track-id="navidrome-mock-1"] button').first().click()
  await expect(page.getByTestId('mini-player')).toContainText('Midnight Drive')
}

test('Back closes the queue, the options sheet and the player one at a time', async ({ page }) => {
  await boot(page)
  await play(page)
  await page.getByTestId('mini-player').click()
  await page.getByRole('button', { name: 'Open queue' }).click()
  await expect(region(page, 'Queue')).toBeVisible()
  await page.goBack()
  await expect(region(page, 'Queue')).toBeHidden()
  await page.getByRole('button', { name: 'Options', exact: true }).click()
  await page.getByRole('button', { name: /Equalizer/ }).first().click()
  await expect(region(page, 'Equalizer')).toBeVisible()
  await page.goBack()
  await expect(region(page, 'Track options')).toBeVisible()
  await page.goBack()
  await page.goBack()
  await expect(region(page, 'Player')).toBeHidden()
  await expect(page.locator('main [data-track-id]')).toHaveCount(3)
})

test('Back leaves an album for the grid, then the tab for Songs', async ({ page }) => {
  await boot(page)
  await tab(page, 'Albums').click()
  await page.locator('[data-album="Nightdrive"]').click()
  await expect(page.locator('main [data-track-id]')).toHaveCount(2)
  await page.goBack()
  await expect(page.locator('[data-album]')).toHaveCount(2)
  await page.goForward()
  await expect(page.locator('main [data-track-id]')).toHaveCount(2)
  await page.getByRole('button', { name: 'Back', exact: true }).click()
  await expect(page.locator('[data-album]')).toHaveCount(2)
  await page.goBack()
  await expect(tab(page, 'Songs')).toHaveAttribute('aria-current', 'page')
})

test('an open album is still there after visiting another tab, and gone once left', async ({ page }) => {
  await boot(page)
  await tab(page, 'Albums').click()
  await page.locator('[data-album="Nightdrive"]').click()
  await tab(page, 'Settings').click()
  await tab(page, 'Albums').click()
  await expect(page.locator('main [data-track-id]')).toHaveCount(2)
  await tab(page, 'Albums').click()
  await expect(page.locator('[data-album]')).toHaveCount(2)
  await tab(page, 'Songs').click()
  await tab(page, 'Albums').click()
  await expect(page.locator('[data-album]')).toHaveCount(2)
})

test('Back leaves a settings section for the settings menu', async ({ page }) => {
  await boot(page)
  await tab(page, 'Settings').click()
  await page.getByRole('button', { name: 'Open Playback settings' }).click()
  await expect(page.getByRole('heading', { name: 'Data & Network' })).toBeVisible()
  await page.goBack()
  await expect(page.getByRole('button', { name: 'Open Playback settings' })).toBeVisible()
})

test('Escape closes the player, but first whatever is open on it', async ({ page }) => {
  await boot(page)
  await play(page)
  await page.getByTestId('mini-player').click()
  await page.getByRole('button', { name: 'Volume', exact: true }).click()
  await expect(page.getByRole('dialog', { name: 'Volume' })).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(page.getByRole('dialog', { name: 'Volume' })).toBeHidden()
  await expect(region(page, 'Player')).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(region(page, 'Player')).toBeHidden()
})

test('Back puts away a details dialog and keeps the screen under it', async ({ page }) => {
  await boot(page)
  await tab(page, 'Albums').click()
  await page.locator('[data-album="Nightdrive"]').click()
  await page.locator('main [data-track-id="navidrome-mock-1"]').getByRole('button', { name: 'More options' }).click()
  await page.getByRole('menuitem', { name: 'Details' }).click()
  await expect(page.getByRole('dialog')).toBeVisible()
  await page.goBack()
  await expect(page.getByRole('dialog')).toBeHidden()
  await expect(page.locator('main [data-track-id]')).toHaveCount(2)
})

test('the keyboard stays in the player while it is open and returns to what opened it', async ({ page }) => {
  await boot(page)
  await play(page)
  const open = page.getByTestId('mini-player').getByRole('button', { name: /Midnight Drive/ })
  await open.focus()
  await page.keyboard.press('Enter')
  await expect(region(page, 'Player')).toBeFocused()
  for (let i = 0; i < 20; i++) {
    await page.keyboard.press('Tab')
    const where = await page.evaluate(() => {
      const el = document.activeElement
      return el === document.body ? 'outside the page' : el?.closest('[data-layer]')?.getAttribute('data-layer') ?? 'behind'
    })
    expect(where).not.toBe('behind')
  }
  await page.keyboard.press('Escape')
  await expect(open).toBeFocused()
})

test('the keyboard can use the mini player transport without opening the player', async ({ page }) => {
  await boot(page)
  await play(page)
  const mini = page.getByTestId('mini-player')
  await mini.getByRole('button', { name: 'Pause' }).focus()
  await page.keyboard.press('Enter')
  await expect(mini.getByRole('button', { name: 'Play', exact: true })).toBeVisible()
  await page.keyboard.press('Space')
  await expect(mini.getByRole('button', { name: 'Pause' })).toBeVisible()
  await expect(region(page, 'Player')).toBeHidden()
})

test('a song leads to its album and artist, and Back returns to where it was', async ({ page }) => {
  await boot(page)
  await page.locator('main [data-track-id="navidrome-mock-2"]').getByRole('button', { name: 'More options' }).click()
  await page.getByRole('menuitem', { name: 'Go to album' }).click()
  await expect(page.getByRole('heading', { name: 'Nightdrive' })).toBeVisible()
  await expect(tab(page, 'Albums')).toHaveAttribute('aria-current', 'page')
  await page.goBack()
  await expect(tab(page, 'Songs')).toHaveAttribute('aria-current', 'page')

  await play(page)
  await page.getByTestId('mini-player').click()
  await page.getByRole('button', { name: 'Go to artist The Orbitals' }).click()
  await expect(page.getByRole('heading', { name: 'The Orbitals' })).toBeVisible()
  await expect(region(page, 'Player')).toBeHidden()
  await page.goBack()
  await expect(region(page, 'Player')).toBeVisible()
})

test('the player rates and loves the playing song', async ({ page }) => {
  await boot(page)
  await play(page)
  await page.getByTestId('mini-player').click()
  const player = region(page, 'Player')
  await player.getByRole('button', { name: 'Rate 4 stars' }).click()
  await player.getByRole('button', { name: 'Loved' }).click()
  await expect(player.getByRole('button', { name: 'Rate 4 stars' })).toHaveAttribute('aria-pressed', 'true')
  await expect(player.getByRole('button', { name: 'Loved' })).toHaveAttribute('aria-pressed', 'true')
  // The same store every other rating control reads.
  await player.getByTestId('now-playing-track').click({ button: 'right' })
  await expect(page.getByRole('menuitemcheckbox', { name: 'Remove from loved' })).toHaveAttribute('aria-checked', 'true')
  await page.keyboard.press('Escape')
  await player.getByRole('button', { name: 'Rate 4 stars' }).click()
  await expect(player.getByRole('button', { name: 'Rate 4 stars' })).toHaveAttribute('aria-pressed', 'false')
  await expect(player.getByRole('button', { name: 'Loved' })).toHaveAttribute('aria-pressed', 'true')
})

test('the shortcuts button is shown only where there can be a keyboard', async ({ page, browser }) => {
  await bootApp(page)
  await expect(page.getByRole('button', { name: 'Keyboard shortcuts' })).toBeVisible()
  const phone = await browser.newContext({ ...devices['Pixel 7'], baseURL: test.info().project.use.baseURL })
  const phonePage = await phone.newPage()
  await bootApp(phonePage)
  await expect(phonePage.getByRole('button', { name: 'Downloads' })).toBeVisible()
  await expect(phonePage.getByRole('button', { name: 'Keyboard shortcuts' })).toBeHidden()
  await phone.close()
})

test('the player fits a small phone without its parts overlapping', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 667 })
  await boot(page)
  await play(page)
  await page.getByTestId('mini-player').click()
  const player = region(page, 'Player')
  const art = (await player.locator('.aspect-square').first().boundingBox())!
  const loop = (await player.getByRole('button', { name: /Toggle loop/ }).boundingBox())!
  const options = (await player.getByRole('button', { name: 'Options', exact: true }).boundingBox())!
  expect(Math.abs(art.width - art.height)).toBeLessThan(1)
  expect(art.y + art.height).toBeLessThanOrEqual(loop.y)
  expect(options.y + options.height).toBeLessThanOrEqual(667)
})
