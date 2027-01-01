import { test, expect, type Page } from '@playwright/test'
import { bootApp } from './boot'
import { openSettingsSection } from './libraryHarness'

/**
 * The crossfade with real audio elements (A26). The unit tests use fakes, which
 * cannot show what a browser's `play()` does: a fade happens completely, or the
 * song plays to its end and the next one starts at its beginning.
 */

const DURATION = 20
const SONGS = ['One', 'Two'].map((name, i) => ({
  id: `s${i + 1}`, title: `Song ${name}`, artist: 'Artist', album: 'Album', track: i + 1,
  duration: DURATION, suffix: 'wav', starred: false, userRating: 0,
}))

function makeWav(seconds: number): Buffer {
  const rate = 8000
  const data = Buffer.alloc(seconds * rate * 2)
  const header = Buffer.alloc(44)
  header.write('RIFF', 0, 'ascii')
  header.writeUInt32LE(36 + data.length, 4)
  header.write('WAVEfmt ', 8, 'ascii')
  header.writeUInt32LE(16, 16)
  header.writeUInt16LE(1, 20)
  header.writeUInt16LE(1, 22)
  header.writeUInt32LE(rate, 24)
  header.writeUInt32LE(rate * 2, 28)
  header.writeUInt16LE(2, 32)
  header.writeUInt16LE(16, 34)
  header.write('data', 36, 'ascii')
  header.writeUInt32LE(data.length, 40)
  return Buffer.concat([header, data])
}

/** Every element that got a source, and a 50 ms log of what each one does. */
async function watchMedia(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const els: HTMLMediaElement[] = []
    const log: Array<Array<{ src: string; paused: boolean; time: number }>> = []
    Object.assign(window, { __els: els, __log: log })
    const desc = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'src')!
    Object.defineProperty(HTMLMediaElement.prototype, 'src', {
      configurable: true,
      get() { return desc.get!.call(this) },
      set(value: string) {
        if (!els.includes(this)) els.push(this)
        desc.set!.call(this, value)
      },
    })
    setInterval(() => {
      log.push(els.map((el) => ({ src: el.src, paused: el.paused || el.ended, time: el.currentTime })))
    }, 50)
  })
}

type Sample = { src: string; paused: boolean; time: number }
const mediaLog = (page: Page) => page.evaluate(() => (window as unknown as { __log: Sample[][] }).__log)
/** What is heard of a song: a paused background element may hold it as well. */
const of = (samples: Sample[], id: string) => {
  const all = samples.filter((s) => s.src.endsWith(`id=${id}`))
  return all.find((s) => !s.paused) ?? all[0]
}

async function playFirstSong(page: Page): Promise<void> {
  await openSettingsSection(page, 'sources')
  await page.getByTestId('navidrome-url').fill('https://navidrome.test')
  await page.getByTestId('navidrome-user').fill('user')
  await page.getByTestId('navidrome-password').fill('pass')
  await page.getByRole('button', { name: 'Connect & Load Songs' }).click()
  await expect(page.getByText('Loaded 2 song(s), 0 failed')).toBeVisible({ timeout: 30_000 })
  await openSettingsSection(page, 'playback')
  const preloading = page.locator('section', { has: page.getByRole('heading', { name: 'Preloading' }) })
  await preloading.getByRole('button', { name: 'Off', exact: true }).click()
  await page.getByRole('button', { name: 'Albums', exact: true }).click()
  await page.locator('[data-album="Album"]').click()
  await page.getByRole('button', { name: 'Play all' }).click()
  await expect(page.getByTestId('mini-player')).toContainText('Song One')
  await expect.poll(async () => of((await mediaLog(page)).at(-1) ?? [], 's1')?.time ?? 0).toBeGreaterThan(0.2)
  // Shortly before the fade, without waiting for the whole song.
  await page.evaluate((at) => {
    const el = (window as unknown as { __els: HTMLMediaElement[] }).__els.find((e) => !e.paused)!
    el.currentTime = at
  }, DURATION - 8)
  await expect.poll(async () => of((await mediaLog(page)).at(-1)!, 's1')?.time ?? 0).toBeGreaterThan(DURATION - 8.5)
}

async function serve(page: Page, secondSong: 'plays' | 'stalls' | 'broken'): Promise<void> {
  const reply = (extra: object) => ({
    status: 200, contentType: 'application/json',
    body: JSON.stringify({ 'subsonic-response': { status: 'ok', version: '1.16.1', ...extra } }),
  })
  const wav = makeWav(DURATION)
  let secondRequests = 0
  await page.route('**/rest/**', async (route) => {
    const url = new URL(route.request().url())
    const endpoint = url.pathname.split('/').pop()
    if (endpoint === 'search3.view') return route.fulfill(reply({ searchResult3: { song: SONGS } }))
    if (endpoint === 'getScanStatus.view') return route.fulfill(reply({ scanStatus: { lastScan: '2026-01-01T00:00:00Z' } }))
    if (endpoint !== 'stream.view') return route.fulfill(reply({ serverVersion: '0.50.0' }))
    if (url.searchParams.get('id') === 's2') {
      secondRequests++
      // Only the attempt of the fade goes wrong; the natural end loads it again.
      if (secondRequests === 1 && secondSong === 'stalls') return
      if (secondRequests === 1 && secondSong === 'broken') return route.fulfill({ status: 200, contentType: 'audio/wav', body: 'no audio' })
    }
    // Without ranges the browser cannot seek, and the song plays from the start.
    const from = Number(/bytes=(\d+)-/.exec(route.request().headers().range ?? '')?.[1] ?? 0)
    return route.fulfill({
      status: 206,
      contentType: 'audio/wav',
      headers: { 'accept-ranges': 'bytes', 'content-range': `bytes ${from}-${wav.length - 1}/${wav.length}` },
      body: wav.subarray(from),
    })
  })
}

test('the next song fades in from its beginning while the first one ends', async ({ page }) => {
  await watchMedia(page)
  await bootApp(page)
  await serve(page, 'plays')
  await playFirstSong(page)
  await expect(page.getByTestId('mini-player')).toContainText('Song Two', { timeout: 15_000 })
  await expect.poll(async () => of((await mediaLog(page)).at(-1)!, 's2')?.time ?? 0, { timeout: 15_000 }).toBeGreaterThan(5)

  const log = await mediaLog(page)
  const both = log.filter((s) => of(s, 's1')?.paused === false && of(s, 's2')?.paused === false)
  expect(both.length, 'the songs overlap').toBeGreaterThan(20)
  const first = log.find((s) => of(s, 's2')?.paused === false)!
  expect(of(first, 's2')!.time).toBeLessThan(0.5)
})

for (const problem of ['stalls', 'broken'] as const) {
  test(`when the next song ${problem === 'stalls' ? 'does not arrive' : 'cannot be decoded'}, the first plays to its end and the next starts at its beginning`, async ({ page }) => {
    test.setTimeout(45_000)
    await watchMedia(page)
    await bootApp(page)
    await serve(page, problem)
    await playFirstSong(page)
    await expect(page.getByTestId('mini-player')).toContainText('Song Two', { timeout: 20_000 })
    await expect.poll(async () => {
      const last = (await mediaLog(page)).at(-1)!
      return last.some((s) => s.src.includes('id=s2') && !s.paused && s.time > 0.5)
    }, { timeout: 20_000 }).toBe(true)

    const log = await mediaLog(page)
    const end = Math.max(...log.map((s) => of(s, 's1')?.time ?? 0))
    expect(end, 'nothing was cut off').toBeGreaterThan(DURATION - 0.3)
    const start = log.map((s) => s.find((e) => e.src.includes('id=s2') && !e.paused && e.time > 0)).find(Boolean)!
    expect(start.time, 'nothing was skipped').toBeLessThan(0.5)
  })
}
