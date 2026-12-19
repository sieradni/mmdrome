import { test, expect, type Locator } from '@playwright/test'
import { bootApp } from './boot'

const TAB_LABELS = ['Songs', 'Albums', 'Artists', 'Settings'] as const

async function expectCurrentTab(nav: Locator, current: string | null): Promise<void> {
  for (const label of TAB_LABELS) {
    const button = nav.getByRole('button', { name: label, exact: true })
    if (label === current) {
      await expect(button).toHaveAttribute('aria-current', 'page')
    } else {
      expect(await button.getAttribute('aria-current')).toBeNull()
    }
  }
}

test('bottom navigation exposes only the current destination with aria-current', async ({ page }) => {
  await bootApp(page)
  const nav = page.getByRole('navigation')

  await expectCurrentTab(nav, 'Songs')

  await nav.getByRole('button', { name: 'Albums', exact: true }).click()
  await expectCurrentTab(nav, 'Albums')

  // Downloads is a destination outside the tab list: no tab may retain a
  // stale current-page marker while it is open.
  await page.getByTestId('open-downloads').click()
  await expectCurrentTab(nav, null)

  await nav.getByRole('button', { name: 'Settings', exact: true }).click()
  await expectCurrentTab(nav, 'Settings')
})
