import { test, expect, type Page } from '@playwright/test'
import { bootApp } from './boot'
import { openSettingsSection } from './libraryHarness'

/**
 * The browser-level pin of the COLD OFFLINE BOOT contract (2026-12-12).
 *
 * The offline specs that came before this one all started ONLINE and then
 * dropped the connection mid-session — the live preload store was already
 * populated by engine events, and the queue was already in memory. A cold
 * start is a different animal: the webview reload wipes the session stores, so
 * `preloadEntries` is EMPTY while Cache Storage still holds the bytes, and the
 * queue is restored from Dexie as a list of stream URLs. Before this fix that
 * produced the field-dump signature: dimmed rows that skip on the way through,
 * and a press on a cached track refused as "not downloaded".
 *
 * These three scenarios are the user-visible promises:
 *  1. offline from boot → the restored queue holds ONLY locally playable rows,
 *     and a press on a cached row plays instantly (blob src, moving playhead);
 *  2. offline from boot with nothing playable → the queue is gone and ONE
 *     notice says why (never a silent blank queue, never six dead rows);
 *  3. ONLINE reload → the full restored queue is untouched (the floor is an
 *     offline-only repair, not a general queue filter).
 *
 * How offline-from-boot is emulated: `navigator.onLine=false` via an init
 * script (so the store is false BEFORE module init, exactly like a real boot)
 * and every `/rest/**` request aborted. `context.setOffline(true)` is
 * deliberately NOT used — it would also block the app shell from the dev
 * server, which a warm webview never needs.
 */

const NAV_BASE = 'https://navidrome.test'

const SONGS = Array.from({ length: 6 }, (_, i) => ({
  id: `s${i + 1}`,
  title: `Song ${['One', 'Two', 'Three', 'Four', 'Five', 'Six'][i]}`,
  artist: `Artist ${String.fromCharCode(65 + i)}`,
  album: `Album ${String.fromCharCode(88 + i)}`,
  duration: 25,
  suffix: 'mp3',
  starred: false,
  userRating: 0,
}))

/** 8 kHz 16-bit mono PCM silence — small, and unconditionally decodable. */
function makeWav(seconds: number): Buffer {
  const sampleRate = 8000
  const data = Buffer.alloc(seconds * sampleRate * 2)
  const header = Buffer.alloc(44)
  header.write('RIFF', 0, 'ascii')
  header.writeUInt32LE(36 + data.length, 4)
  header.write('WAVE', 8, 'ascii')
  header.write('fmt ', 12, 'ascii')
  header.writeUInt32LE(16, 16)
  header.writeUInt16LE(1, 20) // PCM
  header.writeUInt16LE(1, 22) // mono
  header.writeUInt32LE(sampleRate, 24)
  header.writeUInt32LE(sampleRate * 2, 28) // byte rate
  header.writeUInt16LE(2, 32) // block align
  header.writeUInt16LE(16, 34) // bits per sample
  header.write('data', 36, 'ascii')
  header.writeUInt32LE(data.length, 40)
  return Buffer.concat([header, data])
}

const WAV = makeWav(25)

function subsonic(extra: Record<string, unknown>): Record<string, unknown> {
  return { 'subsonic-response': { status: 'ok', version: '1.16.1', ...extra } }
}

async function mockOnline(page: Page): Promise<void> {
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

/**
 * Instrument EVERY media src assignment before app code runs: the engine's a/b
 * elements are `new Audio()` — never in the DOM, so the element log is the only
 * way to see what was told to play (a `blob:` src means Cache Storage answered).
 */
async function instrumentMediaSrc(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const w = window as unknown as {
      __mediaSrcs: string[]
      __mediaEls: HTMLMediaElement[]
    }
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

/** The playhead of the PLAYING element (never the last-assigned standby). */
function playingMediaTime(page: Page): Promise<number> {
  return page.evaluate(() => {
    const els = (window as unknown as { __mediaEls?: HTMLMediaElement[] }).__mediaEls ?? []
    let t = 0
    for (const el of els) if (!el.paused && el.currentTime > t) t = el.currentTime
    return t
  })
}

/** True once any preload-cache entry's URL contains `fragment`. */
function preloadCacheHas(page: Page, fragment: string): Promise<boolean> {
  return page.evaluate(async (frag) => {
    for (const name of await caches.keys()) {
      const cache = await caches.open(name)
      for (const req of await cache.keys()) if (req.url.includes(frag)) return true
    }
    return false
  }, fragment)
}

/** Empty every Cache Storage bucket (a true "nothing on this device" boot). */
async function clearAllCaches(page: Page): Promise<void> {
  await page.evaluate(async () => {
    for (const name of await caches.keys()) await caches.delete(name)
  })
}

/**
 * Connects the mocked server, sets the preload window, and presses Song One so
 * the queue is `[s1] + auto[s2…s6]` with s2…s6 landed in the preload cache.
 * Returns with track 1 streaming from the raw URL.
 */
async function bootAndPlay(page: Page, preloadCount: number): Promise<void> {
  await openSettingsSection(page, 'sources')
  await page.getByTestId('navidrome-url').fill(NAV_BASE)
  await page.getByTestId('navidrome-user').fill('user')
  await page.getByTestId('navidrome-password').fill('pass')
  await mockOnline(page)
  await page.getByRole('button', { name: 'Connect & Load Songs' }).click()
  await expect(page.getByText('Loaded 6 song(s), 0 failed')).toBeVisible({ timeout: 30_000 })

  await openSettingsSection(page, 'playback')
  const preloadSection = page.locator('section', { has: page.getByRole('heading', { name: 'Preloading' }) })
  await preloadSection
    .getByRole('button', { name: preloadCount === 0 ? 'Off' : String(preloadCount), exact: true })
    .click()

  await page.getByRole('button', { name: 'Songs', exact: true }).click()
  await page.getByRole('button', { name: /Song One/ }).first().click()

  await expect.poll(async () => (await mediaSrcs(page)).length).toBeGreaterThan(0)
  await expect.poll(() => playingMediaTime(page), { timeout: 10_000 }).toBeGreaterThan(0)
}

/**
 * Reload with the network down from boot. LIFO route order: this aborting
 * handler is registered LAST, so it wins over `mockOnline`'s fulfilled one.
 */
async function coldOfflineReload(page: Page): Promise<void> {
  await page.addInitScript(() => {
    Object.defineProperty(Navigator.prototype, 'onLine', { configurable: true, get: () => false })
  })
  await page.route('**/rest/**', (route) => route.abort('internetdisconnected'))
  await page.reload()
  await expect(page.locator('[data-app-ready]')).toBeVisible({ timeout: 30_000 })
}

/** Right-click a library row and pick Download — the real entry point. */
async function downloadSong(page: Page, title: string): Promise<void> {
  await page.getByRole('button', { name: new RegExp(title) }).first().click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Download', exact: true }).click()
}

/** Entry URLs of one named cache bucket. */
function cacheUrls(page: Page, name: string, fragment: string): Promise<string[]> {
  return page.evaluate(
    async ({ cacheName, frag }) => {
      const cache = await caches.open(cacheName)
      return (await cache.keys()).map((r) => r.url).filter((u) => u.includes(frag))
    },
    { cacheName: name, frag: fragment },
  )
}

/** Opens the queue through the mini player (the idle-safe path in). */
async function openQueue(page: Page): Promise<void> {
  await page.locator('[data-testid="mini-player"]').click()
  await page.getByRole('button', { name: 'Open queue' }).click()
}

/**
 * Track ids of the VISIBLE queue rows, top to bottom, deduped.
 *
 * The app mounts more than one queue list at a time (the overlay, the queue
 * view, the now-playing panel), so an unscoped query sees every copy. Only the
 * on-screen list is what the user reads; the fixtures use unique ids, so
 * deduping by id cannot hide a real duplicate occurrence here.
 */
function queueTrackIds(page: Page): Promise<string[]> {
  return page.$$eval('.queue-track-item', (els) => {
    const out: string[] = []
    for (const el of els) {
      const box = el.getBoundingClientRect()
      if (box.width === 0 && box.height === 0) continue
      const id = el.getAttribute('data-track-id')
      if (id && !out.includes(id)) out.push(id)
    }
    return out
  })
}

// ── 1. The restored queue is playable-only, and a cached press plays ───

test('a cold offline boot restores only playable rows, and a cached row plays on press', async ({ page }) => {
  test.setTimeout(120_000)
  await instrumentMediaSrc(page)
  await bootApp(page)
  await bootAndPlay(page, 5)

  // The preload window lands in queue order, one fetch per 1 s tick, so the
  // WHOLE window has to be waited for: whatever has not landed yet is legitimately
  // not playable offline and the boot floor will (correctly) drop it.
  for (const id of ['s2', 's3', 's4', 's5', 's6']) {
    await expect.poll(() => preloadCacheHas(page, `id=${id}`), { timeout: 45_000, intervals: [500, 1_000] }).toBe(true)
  }

  await coldOfflineReload(page)

  await openQueue(page)
  // The queue the user sees holds only rows that can actually play: Song One
  // was never downloaded or preloaded (it was the streamed track), so it must
  // be GONE — not dimmed at the top of a six-row list.
  await expect.poll(async () => (await queueTrackIds(page)).join(',')).toBe('navidrome-s2,navidrome-s3,navidrome-s4,navidrome-s5,navidrome-s6')
  // No alarm: the queue still has something to play.
  await expect(page.getByText(/nothing on this device is downloaded/)).toHaveCount(0)

  // A press on a cached row plays NOW — the boot probe (not the empty live
  // store) is what makes it playable, and the load resolves through Cache
  // Storage to a blob src even though the stream URL is dead.
  await page.locator('.queue-track-item[data-track-id="navidrome-s2"]:visible').first().locator('button').first().click()
  await expect
    .poll(async () => (await mediaSrcs(page)).filter((s) => s.startsWith('blob:')).length, { timeout: 15_000 })
    .toBeGreaterThanOrEqual(1)
  await expect.poll(() => playingMediaTime(page), { timeout: 15_000 }).toBeGreaterThan(0.5)
  const srcs = await mediaSrcs(page)
  expect(srcs[srcs.length - 1], 'the press ended on a cached blob src').toMatch(/^blob:/)
  expect(srcs.filter((s) => s.includes('id=s2')), 'the cached row never touches the dead stream URL').toEqual([])
  // And never a refusal notice over a track that IS on the device.
  await expect(page.getByText(/is not downloaded/)).toHaveCount(0)
})

// ── 2. Nothing playable: empty queue, ONE notice ────────────────────────

test('a cold offline boot with nothing playable empties the queue and explains once', async ({ page }) => {
  test.setTimeout(120_000)
  await instrumentMediaSrc(page)
  await bootApp(page)
  // Preloading OFF and no downloads: this device genuinely has nothing.
  await bootAndPlay(page, 0)
  await clearAllCaches(page)

  await coldOfflineReload(page)

  await expect(page.getByText(/nothing on this device is downloaded/)).toBeVisible({ timeout: 30_000 })
  // ONE notice (the banner is rendered once, never stacked per skipped row).
  await expect(page.getByText(/nothing on this device is downloaded/)).toHaveCount(1)
  await expect(page.getByText(/is not downloaded — connect to play it/)).toHaveCount(0)

  await openQueue(page)
  await expect(page.getByText('Queue is empty').first()).toBeVisible()
  expect(await queueTrackIds(page), 'no undownloaded row survives the boot floor').toEqual([])
})

// ── 3. Durable downloads answer the cold boot on their own ─────────────

test('a cold offline boot keeps downloaded rows and plays one from durable bytes', async ({ page }) => {
  test.setTimeout(120_000)
  await instrumentMediaSrc(page)
  await bootApp(page)
  // Preload OFF: the ONLY thing this device will hold is a user download.
  await bootAndPlay(page, 0)
  await page.getByRole('button', { name: 'Songs', exact: true }).click()
  await downloadSong(page, 'Song Two')
  await downloadSong(page, 'Song Four')
  await expect
    .poll(() => cacheUrls(page, 'mmdrome-offline-v1', '/__offline/'), { timeout: 30_000, intervals: [500, 1_000] })
    .toHaveLength(2)
  // Wipe the preload bucket so only the durable downloads can answer: this is
  // the "two storage shapes" case, on the shape that survives an app update.
  await page.evaluate(async () => {
    for (const name of await caches.keys()) {
      if (name !== 'mmdrome-offline-v1') await caches.delete(name)
    }
  })

  await coldOfflineReload(page)
  await openQueue(page)

  await expect.poll(async () => (await queueTrackIds(page)).join(',')).toBe('navidrome-s2,navidrome-s4')
  await expect(page.getByText(/nothing on this device is downloaded/)).toHaveCount(0)

  await page.locator('.queue-track-item[data-track-id="navidrome-s4"]:visible').first().locator('button').first().click()
  await expect
    .poll(async () => (await mediaSrcs(page)).filter((s) => s.startsWith('blob:')).length, { timeout: 15_000 })
    .toBeGreaterThanOrEqual(1)
  await expect.poll(() => playingMediaTime(page), { timeout: 15_000 }).toBeGreaterThan(0.5)
  const srcs = await mediaSrcs(page)
  expect(srcs[srcs.length - 1], 'the download plays from its stored bytes').toMatch(/^blob:/)
  expect(srcs.filter((s) => s.includes('id=s4')), 'no dead stream URL for a downloaded row').toEqual([])
})

// ── 4. Online reload is untouched (the floor is offline-only) ──────────

test('an ONLINE reload restores the full queue with the played row intact', async ({ page }) => {
  test.setTimeout(120_000)
  await instrumentMediaSrc(page)
  await bootApp(page)
  await bootAndPlay(page, 0)

  // Same reload, connection alive: no floor, no trimming, no notice.
  await page.reload()
  await expect(page.locator('[data-app-ready]')).toBeVisible({ timeout: 30_000 })
  await openQueue(page)

  await expect.poll(async () => (await queueTrackIds(page)).join(',')).toBe(
    'navidrome-s1,navidrome-s2,navidrome-s3,navidrome-s4,navidrome-s5,navidrome-s6',
  )
  await expect(page.getByText(/nothing on this device is downloaded/)).toHaveCount(0)
})
