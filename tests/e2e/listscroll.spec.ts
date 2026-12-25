import { test, expect, type Page } from '@playwright/test'
import { bootSongLibrary, LIST_SCROLLER, QUEUE_SCROLLER } from './thumbflowHelpers'

// What lies over a list while it scrolls (ListFrame, scrollAway.ts): the head
// and the jump buttons leave on the way down and return on the way up. And the
// queue's section heads and bar.

const songs = Array.from({ length: 200 }, (_, i) => ({
  id: `ls-${i}`, title: `Scroll Song ${String(i).padStart(3, '0')}`, artist: `Artist ${i % 20}`, album: `Album ${i % 20}`,
  albumId: `lsal-${i % 20}`, duration: 180, track: i + 1, suffix: 'mp3', bitRate: 320, size: 8000000, created: '2024-01-01T00:00:00Z', path: `Music/${i}.mp3`,
}))

test.use({ viewport: { width: 390, height: 844 } })

/** Moves the way a finger does: many small events, not one jump. */
async function scrollTo(page: Page, scroller: string, top: number): Promise<void> {
  await page.evaluate(async ({ scroller, top }) => {
    const el = document.querySelector<HTMLElement>(scroller)!
    const from = el.scrollTop
    for (let i = 1; i <= 8; i++) {
      el.scrollTop = from + ((top - from) * i) / 8
      await new Promise((r) => requestAnimationFrame(r))
    }
  }, { scroller, top })
}

const filter = (page: Page) => page.getByRole('button', { name: /^Filter/ })
const jump = (page: Page) => page.locator('main').getByRole('button', { name: 'Jump to currently playing track' })
const toTop = (page: Page) => page.locator('main').getByRole('button', { name: 'Scroll to top' })

test('the head and the jump buttons leave on the way down and return on the way up', async ({ page }) => {
  await bootSongLibrary(page, songs)
  await page.locator('main [data-track-id] button').first().click()
  await expect(filter(page)).toBeInViewport()
  // The playing song is on screen: nothing to jump to.
  await expect(jump(page)).toHaveCount(0)

  await scrollTo(page, LIST_SCROLLER, 3000)
  await expect(filter(page)).not.toBeInViewport()
  await expect(jump(page)).toBeHidden()
  await expect(toTop(page)).toBeHidden()

  await scrollTo(page, LIST_SCROLLER, 2900)
  await expect(filter(page)).toBeInViewport()
  await expect(toTop(page)).toBeVisible()
  await jump(page).click()
  await expect(page.locator('main .ui-now-playing-row')).toBeInViewport()
  await expect(jump(page)).toHaveCount(0)
})

test('the keyboard brings a head that is away back', async ({ page }) => {
  await bootSongLibrary(page, songs)
  await scrollTo(page, LIST_SCROLLER, 3000)
  await expect(filter(page)).not.toBeInViewport()
  await filter(page).focus()
  await expect(filter(page)).toBeInViewport()
})

test('queue: the heads stick, the bar jumps to the auto queue from anywhere, and Clear asks what', async ({ page }) => {
  await bootSongLibrary(page, songs)
  const add = page.locator('main').getByRole('button', { name: 'Add to queue' })
  await page.locator('main [data-track-id] button').first().click()
  for (let i = 0; i < 3; i++) await add.nth(i + 2).click()
  await page.getByTestId('mini-player').getByRole('button', { name: 'Next track' }).click()
  await page.getByTestId('mini-player').click()
  await page.getByRole('button', { name: 'Open queue' }).click()
  const rows = page.getByRole('group', { name: 'User queue' }).locator('.queue-track-item')
  await expect(rows).toHaveCount(4)
  const bar = page.getByTestId('queue-bar')
  const head = page.getByTestId('auto-header')

  await scrollTo(page, QUEUE_SCROLLER, 1500)
  await expect(head).toBeInViewport()
  await bar.getByRole('button', { name: 'Jump to the auto queue' }).click()
  const first = page.getByRole('group', { name: 'Auto queue' }).locator('.queue-track-item').first()
  await expect(first).toBeInViewport({ ratio: 1 })
  await expect.poll(async () => {
    const [h, r] = [await head.boundingBox(), await first.boundingBox()]
    return Math.round(r!.y - (h!.y + h!.height))
  }).toBeGreaterThanOrEqual(8)

  const clear = bar.getByRole('button', { name: 'Clear queue' })
  await clear.click()
  await expect(rows).toHaveCount(4)
  await page.getByRole('menuitem', { name: 'Below: 2 songs' }).click()
  await expect(rows).toHaveCount(2)
  await clear.click()
  await page.getByRole('menuitem', { name: 'Above: 1 song' }).click()
  await expect(rows).toHaveCount(1)
  await add.nth(9).dispatchEvent('click')
  await expect(rows).toHaveCount(2)
  await clear.click()
  await page.getByRole('menuitem', { name: 'All but the current song' }).click()
  await expect(rows).toHaveCount(1)
})

test('nothing over the list covers the selection bar or the row that has the focus', async ({ page }) => {
  await bootSongLibrary(page, songs)
  await scrollTo(page, LIST_SCROLLER, 3000)
  await scrollTo(page, LIST_SCROLLER, 2900)
  await expect(toTop(page)).toBeVisible()
  const row = page.locator('main [data-track-id]').filter({ hasText: /Scroll Song/ }).nth(24)
  await row.click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Select' }).click()
  const loved = page.getByTestId('selection-bar').getByRole('button', { name: 'Toggle loved for the selection' })
  // A trial click fails when something else would take the press.
  await loved.click({ trial: true })
  await page.getByTestId('selection-bar').getByRole('button', { name: 'Clear selection' }).click()

  // Backwards through the rows, far enough to scroll the list up.
  await page.locator(LIST_SCROLLER).evaluate((el) => {
    const top = el.getBoundingClientRect().top
    const first = [...el.querySelectorAll<HTMLElement>('[data-track-id]')].find((r) => r.getBoundingClientRect().top > top + 48)!
    first.querySelector<HTMLElement>('button')!.focus({ preventScroll: true })
  })
  for (let i = 0; i < 9; i++) {
    await page.keyboard.press('Shift+Tab')
    await expect.poll(() => page.evaluate(() => {
      const head = document.querySelector('main .ui-edge-top')!.getBoundingClientRect()
      return document.activeElement!.closest('[data-track-id]')!.getBoundingClientRect().top - head.bottom
    })).toBeGreaterThanOrEqual(-1)
  }
})
