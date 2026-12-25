import { test, expect, type Page } from '@playwright/test'
import { bootApp } from './boot'
import { installNavidromeMock, seedMockCredentials } from './navidromeMock'

// The player's two small panels share one component (PlayerPanel), and the
// Pitch & Speed page counts in semitones, with cents for what lies between.

async function openPlayer(page: Page): Promise<void> {
  await installNavidromeMock(page)
  await bootApp(page)
  await seedMockCredentials(page)
  await page.reload({ waitUntil: 'networkidle' })
  await page.locator('main [data-track-id="navidrome-mock-1"]').click()
  await page.getByTestId('mini-player').click()
}

const panel = (page: Page, name: string) => page.getByRole('dialog', { name })
const button = (page: Page, name: string) => page.getByRole('region', { name: 'Player' }).getByRole('button', { name, exact: true })

test('one panel at a time, closed by its button, a press outside, and Escape', async ({ page }) => {
  await openPlayer(page)
  await button(page, 'Volume').click()
  await expect(page.getByRole('slider', { name: 'Volume' })).toBeFocused()
  await button(page, 'Sleep timer').click()
  await expect(panel(page, 'Volume')).toBeHidden()
  await expect(panel(page, 'Sleep timer')).toBeVisible()
  await button(page, 'Volume').click()
  await expect(panel(page, 'Sleep timer')).toBeHidden()
  await expect(page.getByRole('slider', { name: 'Volume' })).toBeFocused()
  await button(page, 'Volume').click()
  await expect(panel(page, 'Volume')).toBeHidden()
  await button(page, 'Volume').click()
  await page.getByText('Now Playing').click()
  await expect(panel(page, 'Volume')).toBeHidden()
  await button(page, 'Volume').click()
  await page.keyboard.press('Escape')
  await expect(panel(page, 'Volume')).toBeHidden()
  await expect(button(page, 'Volume')).toBeFocused()
})

test('the volume slider steps by 5% and shows the value', async ({ page }) => {
  await openPlayer(page)
  await button(page, 'Volume').click()
  const slider = page.getByRole('slider', { name: 'Volume' })
  await expect(slider).toHaveAttribute('aria-valuetext', '100%')
  await slider.press('ArrowLeft')
  await expect(slider).toHaveAttribute('aria-valuetext', '95%')
})

test('one press starts the sleep timer, the button shows what is left, and it can be turned off', async ({ page }) => {
  await openPlayer(page)
  await button(page, 'Sleep timer').click()
  await panel(page, 'Sleep timer').getByRole('button', { name: '30 min' }).click()
  await expect(panel(page, 'Sleep timer')).toBeHidden()
  await expect(page.getByTestId('sleep-left')).toHaveText('30 min')
  await button(page, 'Sleep timer').click()
  await expect(panel(page, 'Sleep timer').getByRole('button', { name: '30 min' })).toHaveAttribute('aria-pressed', 'true')
  await panel(page, 'Sleep timer').getByRole('button', { name: 'End of track' }).click()
  await expect(page.getByTestId('sleep-left')).toHaveText('Track')
  await button(page, 'Sleep timer').click()
  await panel(page, 'Sleep timer').getByRole('button', { name: 'Turn off' }).click()
  await expect(page.getByTestId('sleep-left')).toHaveCount(0)
})

test('the sleep timer takes any number of minutes', async ({ page }) => {
  await openPlayer(page)
  await button(page, 'Sleep timer').click()
  const field = page.getByLabel('Other time, in minutes')
  const start = panel(page, 'Sleep timer').getByRole('button', { name: 'Start' })
  await expect(start).toBeDisabled()
  await field.fill('0')
  await expect(start).toBeDisabled()
  await field.fill('37')
  await field.press('Enter')
  await expect(panel(page, 'Sleep timer')).toBeHidden()
  await expect(page.getByTestId('sleep-left')).toHaveText('37 min')
})

test('Pitch & Speed: presets, semitones, cents, tape mode, reset, and a reload', async ({ page }) => {
  await openPlayer(page)
  const open = async () => {
    await button(page, 'Options').click()
    await page.getByRole('button', { name: 'Pitch & Speed' }).click()
  }
  await open()
  const speed = page.getByTestId('speed-value')
  const pitch = page.getByTestId('pitch-value')
  await page.getByRole('button', { name: '0.5×' }).click()
  await expect(speed).toHaveText('0.5×')
  await page.getByRole('button', { name: 'Faster' }).click()
  await expect(speed).toHaveText('0.55×')
  for (let i = 0; i < 2; i++) await page.getByRole('button', { name: 'Higher', exact: true }).click()
  await page.getByRole('slider', { name: 'Pitch' }).press('ArrowRight')
  await expect(pitch).toHaveText('+3 semitones')
  // Between two semitones: nothing may pull it back onto one.
  const fine = page.getByRole('slider', { name: 'Fine tune' })
  await fine.press('PageDown')
  await expect(pitch).toHaveText('+2.9 semitones')
  await page.getByRole('button', { name: 'A little lower' }).click()
  await expect(page.getByTestId('cents-value')).toHaveText('−11 cents')
  await expect(pitch).toHaveText('+2.89 semitones')

  await page.getByRole('button', { name: '0.5×' }).click()
  await page.getByRole('switch', { name: 'Tape mode' }).click()
  await expect(pitch).toHaveText('−12 semitones')
  await expect(page.getByRole('button', { name: 'Higher', exact: true })).toBeDisabled()
  await page.getByRole('switch', { name: 'Tape mode' }).click()
  await expect(pitch).toHaveText('+2.89 semitones')

  // The store writes in the background; the value has to survive a restart.
  await page.waitForTimeout(500)
  await page.reload({ waitUntil: 'networkidle' })
  await page.locator('main [data-track-id="navidrome-mock-1"]').click()
  await page.getByTestId('mini-player').click()
  await open()
  await expect(speed).toHaveText('0.5×')
  await expect(pitch).toHaveText('+2.89 semitones')
  await page.getByRole('button', { name: 'Reset speed and pitch' }).click()
  await expect(speed).toHaveText('1×')
  await expect(pitch).toHaveText('0 semitones')
  await expect(page.getByTestId('cents-value')).toHaveText('0 cents')
})
