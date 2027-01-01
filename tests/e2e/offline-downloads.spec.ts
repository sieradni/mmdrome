import { test, expect, type Page } from '@playwright/test'
import { bootApp } from './boot'
import { openSettingsSection } from './libraryHarness'

/**
 * Browser-level pin for user-owned offline downloads (2026-12-07).
 *
 * The Node suites pin the policy (selection planning, capacity, reconcile,
 * advance) and the store derivations. This spec proves the wiring a user
 * actually feels:
 *  1. a "Download" command stores the RAW bytes under the dedicated
 *     `mmdrome-offline-v1` cache, surviving a reload on its own (the preload
 *     cache is wiped first, so a hit can only be the download);
 *  2. removal is explicit and deletes both the row and its bytes;
 *  3. with the connection genuinely dead (Chromium offline, not just an
 *     aborted route), advancing past a row that is NOT downloaded skips to the
 *     downloaded one instead of stranding playback.
 *
 * The stream route serves a decodable WAV (the offline-advance spec's reason:
 * Chromium clocks silence without an output device).
 */

const NAV_BASE = 'https://navidrome.test'

const SONGS = Array.from({ length: 4 }, (_, i) => ({
  id: `s${i + 1}`,
  title: `Song ${['One', 'Two', 'Three', 'Four'][i]}`,
  artist: `Artist ${String.fromCharCode(65 + i)}`,
  album: `Album ${String.fromCharCode(88 + i)}`,
  duration: 25,
  suffix: 'mp3',
  starred: false,
  userRating: 0,
}))

function makeWav(seconds: number): Buffer {
  const sampleRate = 8000
  const data = Buffer.alloc(seconds * sampleRate * 2)
  const header = Buffer.alloc(44)
  header.write('RIFF', 0, 'ascii')
  header.writeUInt32LE(36 + data.length, 4)
  header.write('WAVE', 8, 'ascii')
  header.write('fmt ', 12, 'ascii')
  header.writeUInt32LE(16, 16)
  header.writeUInt16LE(1, 20)
  header.writeUInt16LE(1, 22)
  header.writeUInt32LE(sampleRate, 24)
  header.writeUInt32LE(sampleRate * 2, 28)
  header.writeUInt16LE(2, 32)
  header.writeUInt16LE(16, 34)
  header.write('data', 36, 'ascii')
  header.writeUInt32LE(data.length, 40)
  return Buffer.concat([header, data])
}

const WAV = makeWav(25)

function subsonic(extra: Record<string, unknown>): Record<string, unknown> {
  return { 'subsonic-response': { status: 'ok', version: '1.16.1', ...extra } }
}

async function mockServer(page: Page): Promise<void> {
  await page.route('**/rest/**', async (route) => {
    const endpoint = new URL(route.request().url()).pathname.split('/').pop()
    let extra: Record<string, unknown> = {}
    if (endpoint === 'ping.view') extra = { serverVersion: '0.50.0' }
    else if (endpoint === 'getScanStatus.view') extra = { scanStatus: { lastScan: '2026-01-01T00:00:00Z' } }
    else if (endpoint === 'search3.view') extra = { searchResult3: { song: SONGS } }
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(subsonic(extra)) })
  })
  await page.route('**/rest/stream.view*', async (route) => {
    await route.fulfill({ status: 200, contentType: 'audio/wav', body: WAV })
  })
}

async function instrumentMediaSrc(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const w = window as unknown as { __mediaSrcs: string[]; __mediaEls: HTMLMediaElement[] }
    w.__mediaSrcs = []
    w.__mediaEls = []
    const desc = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'src')!
    Object.defineProperty(HTMLMediaElement.prototype, 'src', {
      set(v: string) {
        w.__mediaSrcs.push(String(v))
        if (!w.__mediaEls.includes(this)) w.__mediaEls.push(this)
        desc.set!.call(this, v)
      },
      get() {
        return desc.get!.call(this)
      },
    })
  })
}

function mediaSrcs(page: Page): Promise<string[]> {
  return page.evaluate(() => (window as unknown as { __mediaSrcs: string[] }).__mediaSrcs)
}

function playingMediaTime(page: Page): Promise<number> {
  return page.evaluate(() => {
    const els = (window as unknown as { __mediaEls?: HTMLMediaElement[] }).__mediaEls ?? []
    let t = 0
    for (const el of els) if (!el.paused && el.currentTime > t) t = el.currentTime
    return t
  })
}

/** URLs in a named Cache Storage cache, optionally filtered. */
function cacheUrls(page: Page, cacheName: string, fragment = ''): Promise<string[]> {
  return page.evaluate(
    async ({ name, frag }) => {
      if (!(await caches.keys()).includes(name)) return []
      const cache = await caches.open(name)
      const urls: string[] = []
      for (const req of await cache.keys()) if (req.url.includes(frag)) urls.push(req.url)
      return urls
    },
    { name: cacheName, frag: fragment },
  )
}

async function connectAndLoad(page: Page): Promise<void> {
  await openSettingsSection(page, 'sources')
  await page.getByTestId('navidrome-url').fill(NAV_BASE)
  await page.getByTestId('navidrome-user').fill('user')
  await page.getByTestId('navidrome-password').fill('pass')
  await page.getByRole('button', { name: 'Connect & Load Songs' }).click()
  await expect(page.getByText('Loaded 4 song(s), 0 failed')).toBeVisible({ timeout: 30_000 })
  await openSettingsSection(page, 'playback')
}

async function setPreloadOff(page: Page): Promise<void> {
  const section = page.locator('section', { has: page.getByRole('heading', { name: 'Preloading' }) })
  await section.getByRole('button', { name: 'Off', exact: true }).click()
}

async function songRow(page: Page, title: string) {
  return page.getByRole('button', { name: new RegExp(title) }).first()
}

/** Right-click a library row and pick Download — the real entry point. */
async function downloadSong(page: Page, title: string): Promise<void> {
  const row = await songRow(page, title)
  await row.click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Download', exact: true }).click()
}

/** The mini-bar Next button (the overlay renders a duplicate earlier in DOM). */
function miniNext(page: Page) {
  return page
    .getByTestId('mini-player')
    .getByRole('button', { name: 'Next track' })
}

test('a download survives a reload on its own bytes, and removal is explicit', async ({ page }) => {
  test.setTimeout(120_000)
  await instrumentMediaSrc(page)
  await bootApp(page)
  await mockServer(page)
  await connectAndLoad(page)

  // No preload: every blob src in this spec must come from the download cache.
  await setPreloadOff(page)
  await page.getByRole('button', { name: 'Songs', exact: true }).click()
  await (await songRow(page, 'Song One')).click()
  await expect.poll(() => playingMediaTime(page), { timeout: 15_000 }).toBeGreaterThan(0)

  await downloadSong(page, 'Song One')
  await expect
    .poll(() => cacheUrls(page, 'mmdrome-offline-v1', '/__offline/navidrome-s1'), { timeout: 30_000, intervals: [500, 1_000] })
    .toHaveLength(1)
  // The row reports completion honestly (ready, not a permanent "Downloading").
  await expect(page.locator('[data-offline-state="ready"]').first()).toBeVisible({ timeout: 15_000 })

  // Wipe every OTHER cache (preload/app shell) so only the download can answer.
  await page.evaluate(async () => {
    for (const name of await caches.keys()) {
      if (name !== 'mmdrome-offline-v1') await caches.delete(name)
    }
  })

  await page.reload({ waitUntil: 'networkidle' })
  await expect(page.locator('[data-app-ready]')).toBeAttached({ timeout: 15_000 })
  await page.getByRole('button', { name: 'Songs', exact: true }).click()
  await (await songRow(page, 'Song One')).click()

  await expect
    .poll(async () => (await mediaSrcs(page)).filter((s) => s.startsWith('blob:')).length, { timeout: 20_000 })
    .toBeGreaterThanOrEqual(1)
  const srcs = await mediaSrcs(page)
  expect(srcs[srcs.length - 1], 'the downloaded track resolves to a cached blob').toMatch(/^blob:/)
  expect(srcs.filter((s) => s.includes('id=s1')), 'it never re-streams the raw URL').toEqual([])
  await expect.poll(() => playingMediaTime(page), { timeout: 15_000 }).toBeGreaterThan(0)

  // Management surface: the Downloads view lists it and removes it explicitly.
  await page.getByTestId('open-downloads').click()
  await expect(page.getByTestId('downloads-count')).toContainText('1 song')
  await page.getByRole('button', { name: 'Remove download for Song One' }).click()
  await expect(page.getByTestId('downloads-count')).toContainText('0 songs')
  await expect
    .poll(() => cacheUrls(page, 'mmdrome-offline-v1', '/__offline/navidrome-s1'), { timeout: 15_000 })
    .toHaveLength(0)
})

/** Open the shared Filters dialog (Songs/Albums/Artists all render it). */
async function openFilters(page: Page): Promise<void> {
  await page.getByRole('button', { name: /^Filter( · \d+)?$/ }).click()
  await expect(page.getByRole('dialog', { name: 'Library filters' })).toBeVisible()
}

async function closeFilters(page: Page): Promise<void> {
  await page.getByRole('button', { name: 'Close filters' }).click()
  await expect(page.getByRole('dialog', { name: 'Library filters' })).toHaveCount(0)
}

async function addFilterField(page: Page, field: string): Promise<void> {
  await page.getByTestId('add-filter').click()
  await page.locator(`[data-add-filter="${field}"]`).click()
}

test('Play all builds an offline queue and Next advances to another stored song', async ({ page }) => {
  test.setTimeout(120_000)
  await instrumentMediaSrc(page)
  await bootApp(page)
  await mockServer(page)
  await connectAndLoad(page)
  await setPreloadOff(page)
  await page.getByRole('button', { name: 'Songs', exact: true }).click()

  await downloadSong(page, 'Song Two')
  await downloadSong(page, 'Song Four')
  await expect
    .poll(() => cacheUrls(page, 'mmdrome-offline-v1', '/__offline/'), { timeout: 30_000 })
    .toHaveLength(2)

  // Dead connection from here on: only the downloads can answer.
  await page.context().setOffline(true)
  await expect.poll(() => page.evaluate(() => navigator.onLine), { timeout: 10_000 }).toBe(false)

  await page.getByTestId('open-downloads').click()
  await expect(page.getByTestId('play-all-downloads')).toBeVisible()
  await page.screenshot({ path: 'test-results/offline-ui/01-downloads.png' })
  await page.getByTestId('play-all-downloads').click()

  // Album order (W before Y): Song Four leads, then Song Two.
  const mini = page.getByTestId('mini-player')
  await expect(mini.getByText('Song Four', { exact: true })).toBeVisible({ timeout: 20_000 })
  await expect.poll(() => playingMediaTime(page), { timeout: 20_000 }).toBeGreaterThan(0.3)
  await page.screenshot({ path: 'test-results/offline-ui/02-play-all.png' })

  const before = (await mediaSrcs(page)).length
  await miniNext(page).click()
  await expect(mini.getByText('Song Two', { exact: true })).toBeVisible({ timeout: 20_000 })
  await expect.poll(async () => (await mediaSrcs(page)).length, { timeout: 20_000 }).toBeGreaterThan(before)
  await expect.poll(() => playingMediaTime(page), { timeout: 20_000 }).toBeGreaterThan(0.2)
  const srcs = await mediaSrcs(page)
  expect(srcs[srcs.length - 1], 'Next played stored bytes').toMatch(/^blob:/)
  expect(srcs.filter((s) => s.includes('id=s2') || s.includes('id=s4')), 'no stream request for either download').toEqual([])
  await page.screenshot({ path: 'test-results/offline-ui/03-next-downloaded.png' })
})

test('the Available offline filter narrows Songs, Albums and Artists and never leaks the library', async ({ page }) => {
  test.setTimeout(120_000)
  await instrumentMediaSrc(page)
  await bootApp(page)
  await mockServer(page)
  await connectAndLoad(page)
  await setPreloadOff(page)
  await page.getByRole('button', { name: 'Songs', exact: true }).click()

  // Empty case first: nothing is downloaded, so the filter must show NOTHING.
  await openFilters(page)
  await addFilterField(page, 'offline')
  await expect(page.getByText('Only downloaded tracks')).toBeVisible()
  await page.screenshot({ path: 'test-results/offline-ui/04-filter-empty-dialog.png' })
  await closeFilters(page)
  await expect(page.getByText('No songs match the current filters')).toBeVisible()
  await page.screenshot({ path: 'test-results/offline-ui/05-songs-empty.png' })

  // Clear, download one song, then re-apply the storage filter.
  await page.getByRole('button', { name: 'Clear filters' }).click()
  await expect(page.getByRole('button', { name: /Song One/ }).first()).toBeVisible()
  await downloadSong(page, 'Song Two')
  await expect
    .poll(() => cacheUrls(page, 'mmdrome-offline-v1', '/__offline/navidrome-s2'), { timeout: 30_000 })
    .toHaveLength(1)

  await openFilters(page)
  await addFilterField(page, 'offline')
  await closeFilters(page)
  await expect(page.getByRole('button', { name: /Song Two/ }).first()).toBeVisible()
  await expect(page.getByRole('button', { name: /Song One/ })).toHaveCount(0)
  await expect(page.getByRole('button', { name: /Song Three/ })).toHaveCount(0)
  await page.screenshot({ path: 'test-results/offline-ui/06-songs-filtered.png' })

  // Interaction with another clause: Artist A excludes the download, Artist B
  // admits it — the two clauses are ANDed, never widening the result.
  await openFilters(page)
  await addFilterField(page, 'artist')
  // Quoted = exact substring, so a one-letter token cannot fuzzy-match the
  // other artist (`Artist A` would otherwise admit anything containing "a").
  await page.getByRole('textbox', { name: 'Artist filter' }).fill('"Artist A"')
  await closeFilters(page)
  await expect(page.getByText('No songs match the current filters')).toBeVisible()
  await openFilters(page)
  await page.getByRole('textbox', { name: 'Artist filter' }).fill('"Artist B"')
  await closeFilters(page)
  await expect(page.getByRole('button', { name: /Song Two/ }).first()).toBeVisible()
  await page.screenshot({ path: 'test-results/offline-ui/07-songs-two-clauses.png' })

  // Albums: only the downloaded song's album; Artists: only its artist.
  await page.getByRole('button', { name: 'Albums', exact: true }).click()
  await expect(page.locator('[data-album="Album Y"]')).toBeVisible()
  await expect(page.locator('[data-album="Album X"]')).toHaveCount(0)
  await page.screenshot({ path: 'test-results/offline-ui/08-albums-filtered.png' })

  await page.getByRole('button', { name: 'Artists', exact: true }).click()
  await expect(page.locator('[data-artist="Artist B"]')).toBeVisible()
  await expect(page.locator('[data-artist="Artist A"]')).toHaveCount(0)
  await page.screenshot({ path: 'test-results/offline-ui/09-artists-filtered.png' })

  // Removing the download must empty the filtered list (no stale availability)
  // and remove its badge.
  await page.getByTestId('open-downloads').click()
  await page.getByRole('button', { name: 'Remove download for Song Two' }).click()
  await expect(page.getByTestId('downloads-count')).toContainText('0 songs')
  await page.getByRole('button', { name: 'Back to library' }).click()
  await page.getByRole('button', { name: 'Songs', exact: true }).click()
  await expect(page.getByText('No songs match the current filters')).toBeVisible()
  await expect(page.locator('[data-offline-state="ready"]')).toHaveCount(0)
  await page.screenshot({ path: 'test-results/offline-ui/10-songs-after-removal.png' })
})

test('with the connection dead, the Downloads view plays a stored song', async ({ page }) => {
  test.setTimeout(120_000)
  await instrumentMediaSrc(page)
  await bootApp(page)
  await mockServer(page)
  await connectAndLoad(page)
  await setPreloadOff(page)
  await page.getByRole('button', { name: 'Songs', exact: true }).click()

  await downloadSong(page, 'Song Two')
  await expect
    .poll(() => cacheUrls(page, 'mmdrome-offline-v1', '/__offline/navidrome-s2'), { timeout: 30_000, intervals: [500, 1_000] })
    .toHaveLength(1)

  // A REAL dead connection before the user reaches for a stored song.
  await page.context().setOffline(true)
  await expect.poll(() => page.evaluate(() => navigator.onLine), { timeout: 10_000 }).toBe(false)

  await page.getByTestId('open-downloads').click()
  await page.screenshot({ path: 'test-results/offline-ui/11-downloads-offline.png' })
  await page.getByTestId('play-download-navidrome-s2').click()

  // Only the download can answer now: the src is a blob and never the stream.
  await expect
    .poll(async () => (await mediaSrcs(page)).filter((s) => s.startsWith('blob:')).length, { timeout: 20_000 })
    .toBeGreaterThanOrEqual(1)
  const srcs = await mediaSrcs(page)
  expect(srcs.filter((s) => s.includes('id=s2')), 'the stream URL is never requested').toEqual([])
  await expect.poll(() => playingMediaTime(page), { timeout: 20_000 }).toBeGreaterThan(0.3)
})

test('with the connection dead, advancing skips a missing download and plays the downloaded one', async ({ page }) => {
  test.setTimeout(120_000)
  await instrumentMediaSrc(page)
  await bootApp(page)
  await mockServer(page)
  await connectAndLoad(page)
  await setPreloadOff(page)
  await page.getByRole('button', { name: 'Songs', exact: true }).click()

  // Download Song Three only; Song One plays from the network, Song Two is
  // deliberately not downloaded.
  await downloadSong(page, 'Song Three')
  await expect
    .poll(() => cacheUrls(page, 'mmdrome-offline-v1', '/__offline/navidrome-s3'), { timeout: 30_000, intervals: [500, 1_000] })
    .toHaveLength(1)

  await (await songRow(page, 'Song One')).click()
  await expect.poll(() => playingMediaTime(page), { timeout: 15_000 }).toBeGreaterThan(0)

  // A REAL dead connection: navigator.onLine flips false and every fetch fails.
  // Wait for the app to observe it — the skip policy acts on CONFIRMED offline
  // only (§5), so a click racing the offline event would take the online path.
  await page.context().setOffline(true)
  await expect.poll(() => page.evaluate(() => navigator.onLine), { timeout: 10_000 }).toBe(false)
  await miniNext(page).click()

  // The skip planner jumped past s2 (not downloaded) onto s3's cached bytes.
  await expect
    .poll(async () => (await mediaSrcs(page)).filter((s) => s.startsWith('blob:')).length, { timeout: 20_000 })
    .toBeGreaterThanOrEqual(1)
  await expect.poll(() => playingMediaTime(page), { timeout: 20_000 }).toBeGreaterThan(0.5)
  const srcs = await mediaSrcs(page)
  expect(srcs.filter((s) => s.includes('id=s2')), 'the unavailable row is never loaded').toEqual([])
  expect(srcs[srcs.length - 1], 'playback landed on downloaded bytes').toMatch(/^blob:/)
})

test('with the connection dead, pressing a song that is not downloaded keeps the current track playing', async ({ page }) => {
  test.setTimeout(120_000)
  await instrumentMediaSrc(page)
  await bootApp(page)
  await mockServer(page)
  await connectAndLoad(page)
  await setPreloadOff(page)
  await page.getByRole('button', { name: 'Songs', exact: true }).click()

  await downloadSong(page, 'Song Three')
  await expect
    .poll(() => cacheUrls(page, 'mmdrome-offline-v1', '/__offline/navidrome-s3'), { timeout: 30_000, intervals: [500, 1_000] })
    .toHaveLength(1)

  // Song One streams from the server; then the connection dies under it.
  await (await songRow(page, 'Song One')).click()
  await expect.poll(() => playingMediaTime(page), { timeout: 15_000 }).toBeGreaterThan(0)
  await page.context().setOffline(true)
  await expect.poll(() => page.evaluate(() => navigator.onLine), { timeout: 10_000 }).toBe(false)

  const before = (await mediaSrcs(page)).length
  await (await songRow(page, 'Song Two')).click()

  // The press is refused WITH AN EXPLANATION, the playing song is untouched,
  // and the undownloaded row is never requested.
  await expect(page.getByText(/is not downloaded/).first()).toBeVisible({ timeout: 10_000 })
  const mini = page.getByTestId('mini-player')
  await expect(mini.getByText('Song One', { exact: true })).toBeVisible()
  expect((await mediaSrcs(page)).length, 'no new src was set by the refused press').toBe(before)
  expect((await mediaSrcs(page)).some((s) => s.includes('id=s2')), 'the undownloaded stream is never requested').toBe(false)
  const stillPlaying = await page.evaluate(() => {
    const els = (window as unknown as { __mediaEls?: HTMLMediaElement[] }).__mediaEls ?? []
    return els.some((el) => !el.paused && el.currentTime > 0)
  })
  expect(stillPlaying, 'the current song keeps playing').toBe(true)
})

test('Remove all downloads asks first, and keeping them keeps the bytes', async ({ page }) => {
  await instrumentMediaSrc(page)
  await bootApp(page)
  await mockServer(page)
  await connectAndLoad(page)
  await setPreloadOff(page)
  await page.getByRole('button', { name: 'Songs', exact: true }).click()
  await downloadSong(page, 'Song One')
  await downloadSong(page, 'Song Two')
  const stored = () => cacheUrls(page, 'mmdrome-offline-v1', '/__offline/')
  await expect.poll(stored, { timeout: 30_000 }).toHaveLength(2)

  await page.getByTestId('open-downloads').click()
  const dialog = page.getByRole('dialog', { name: 'Remove all downloads' })
  await page.getByRole('button', { name: 'Remove all downloads' }).click()
  await expect(dialog).toContainText('This removes 2 songs')
  await dialog.getByRole('button', { name: 'Keep downloads' }).click()
  await expect(dialog).toHaveCount(0)
  await expect(page.getByTestId('downloads-count')).toContainText('2 songs')
  expect(await stored()).toHaveLength(2)

  await page.getByRole('button', { name: 'Remove all downloads' }).click()
  await dialog.getByRole('button', { name: 'Remove all', exact: true }).click()
  await expect(page.getByTestId('downloads-count')).toContainText('0 songs')
  await expect.poll(stored, { timeout: 15_000 }).toHaveLength(0)
})

test('without a connection one press narrows the list to the downloads, and the strip leads to them', async ({ page, context }) => {
  test.setTimeout(120_000)
  await bootApp(page)
  await mockServer(page)
  await connectAndLoad(page)
  await setPreloadOff(page)
  await page.getByRole('button', { name: 'Songs', exact: true }).click()
  await downloadSong(page, 'Song One')
  await expect(page.locator('[data-offline-state="ready"]').first()).toBeVisible({ timeout: 30_000 })

  const press = page.getByTestId('downloaded-only')
  await expect(press, 'nothing extra while connected').toHaveCount(0)

  await context.setOffline(true)
  await expect(press).toBeVisible()
  await expect(page.getByText('Song Two').first(), 'going offline hides nothing by itself').toBeVisible()
  await press.click()
  await expect(press).toHaveAttribute('aria-pressed', 'true')
  await expect(page.getByText('Song Two')).toHaveCount(0)
  await expect(page.getByText('Song One').first()).toBeVisible()
  await page.setViewportSize({ width: 375, height: 667 })
  await page.screenshot({ path: 'test-results/offline-downloaded.png' })

  await press.click()
  await expect(page.getByText('Song Two').first()).toBeVisible()
  await page.screenshot({ path: 'test-results/offline-all.png' })

  await page.getByRole('button', { name: /^Offline/ }).click()
  await expect(page.getByRole('heading', { name: 'Downloads' })).toBeVisible()

  await context.setOffline(false)
  await expect(page.getByRole('button', { name: /^Offline/ })).toHaveCount(0)
})

test('after a start without a server, the library is asked for when the connection returns', async ({ page, context }) => {
  test.setTimeout(60_000)
  await bootApp(page)
  await mockServer(page)
  await connectAndLoad(page)

  let reachable = false
  await page.route('**/rest/**', (route) => (reachable ? route.fallback() : route.abort()))
  await page.reload()
  await expect(page.locator('[data-app-ready]')).toBeAttached({ timeout: 15_000 })
  const strip = page.getByTestId('app-activity-status')
  await expect(strip).toContainText('Offline', { timeout: 20_000 })

  await context.setOffline(true)
  reachable = true
  await context.setOffline(false)
  await expect(strip).toHaveCount(0, { timeout: 15_000 })
})
