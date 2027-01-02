import { test, expect } from '@playwright/test'
import { bootSongLibrary } from './thumbflowHelpers'

// A29: after the last song the element must hold no source. An emptied `src`
// reads back as the page's address, and every Play then failed in silence. Only
// a real browser shows that.

type MediaWindow = { __els: HTMLMediaElement[] }

test('after the queue finished, one press on Play plays', async ({ page }) => {
  await page.addInitScript(() => {
    const els: HTMLMediaElement[] = []
    Object.assign(window, { __els: els })
    const play = HTMLMediaElement.prototype.play
    HTMLMediaElement.prototype.play = function () {
      if (!els.includes(this)) els.push(this)
      return play.call(this)
    }
  })
  await bootSongLibrary(page, [{
    id: 'only', title: 'Only Song', artist: 'A', album: 'L', duration: 60, track: 1, year: 2023, genre: 'Test',
    suffix: 'mp3', bitRate: 320, size: 8000000, starred: 'false', created: '2023-01-01T00:00:00Z', albumId: 'al', path: 'only.mp3',
  }])
  const audible = () => page.evaluate(() => (window as unknown as MediaWindow).__els.some((e) => !e.paused && !e.ended))
  const button = (name: 'Play' | 'Pause') => page.getByTestId('mini-player').getByRole('button', { name, exact: true })

  await page.locator('[data-track-id]').first().click()
  await expect.poll(audible).toBe(true)
  await expect(button('Pause')).toBeVisible()

  // The mock's audio is far longer than the test: report the end instead.
  await page.evaluate(() => {
    const el = (window as unknown as MediaWindow).__els.find((e) => !e.paused)!
    el.pause()
    Object.defineProperty(el, 'currentTime', { configurable: true, get: () => 60, set() {} })
    Object.defineProperty(el, 'ended', { configurable: true, get: () => true })
    el.dispatchEvent(new Event('ended'))
    delete (el as unknown as Record<string, unknown>).currentTime
    delete (el as unknown as Record<string, unknown>).ended
  })
  await expect(button('Play')).toBeVisible()
  expect(await audible()).toBe(false)

  await button('Play').click()
  await expect.poll(audible).toBe(true)
  await expect(button('Pause')).toBeVisible()
})
