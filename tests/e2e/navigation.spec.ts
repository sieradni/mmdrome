import { test, expect, type Page } from '@playwright/test'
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
