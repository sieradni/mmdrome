import { test, expect, type Page } from '@playwright/test'
import { bootApp } from './boot'
import { openSettingsSection } from './libraryHarness'

// The Phase 3 sync pipeline (connectNavidrome → planNavidromeLoad → library +
// metadata seeding) is wired through Dexie + fetch, which the Node suites can't
// exercise. These specs run the REAL bundle against a route-mocked Subsonic
// server: Playwright fulfills at the network layer, so the cross-origin fake
// host never reaches CORS. A fresh connect seeds the library; a reconnect whose
// scan timestamp still matches serves the persisted cache (marked "(from
// cache)") instead of re-paginating — the browser-level proof that the
// cached-connect branch (which 3.2 gates seeding against) is wired.

const NAV_BASE = 'https://navidrome.test'

const SONGS = [
  { id: 's1', title: 'Song One', artist: 'Artist A', album: 'Album X', duration: 180, starred: true, userRating: 5 },
  { id: 's2', title: 'Song Two', artist: 'Artist B', album: 'Album Y', duration: 240, starred: '2026-01-01T00:00:00Z', userRating: 3 },
]

/** Minimal Subsonic envelope with the requested body fields merged in. */
function subsonic(extra: Record<string, unknown>): Record<string, unknown> {
  return { 'subsonic-response': { status: 'ok', version: '1.16.1', ...extra } }
}

async function openSources(page: Page): Promise<void> {
  // The landing menu lists the sections; the harness helper tolerates the
  // session-restored tab landing directly INSIDE a section after a reload.
  await openSettingsSection(page, 'sources')
}

async function fillCredentials(page: Page): Promise<void> {
  await page.getByTestId('navidrome-url').fill(NAV_BASE)
  await page.getByTestId('navidrome-user').fill('user')
  await page.getByTestId('navidrome-password').fill('pass')
}

/** Mock the Subsonic REST surface; counts search3 (song pagination) calls. */
async function mockOnline(page: Page, songs: typeof SONGS = SONGS): Promise<{ search3Calls: () => number }> {
  let search3Calls = 0
  await page.route('**/rest/**', async (route) => {
    const endpoint = new URL(route.request().url()).pathname.split('/').pop()
    let extra: Record<string, unknown> = {}
    if (endpoint === 'ping.view') extra = { serverVersion: '0.50.0' }
    else if (endpoint === 'getScanStatus.view') extra = { scanStatus: { lastScan: '2026-01-01T00:00:00Z' } }
    else if (endpoint === 'search3.view') {
      search3Calls++
      extra = { searchResult3: { song: songs } }
    }
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(subsonic(extra)),
    })
  })
  return { search3Calls: () => search3Calls }
}

/** A first-ever load has no usable cache: the source verdict must remain
 *  visible instead of being mistaken for an empty or filtered library. */
async function mockFailedFirstLoad(page: Page, failure: 'auth' | 'unreachable'): Promise<void> {
  await page.route('**/rest/**', (route) => {
    if (failure === 'auth') {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          'subsonic-response': {
            status: 'failed',
            version: '1.16.1',
            error: { code: 40, message: 'Wrong username or password' },
          },
        }),
      })
    }
    return route.fulfill({
      status: 503,
      contentType: 'application/json',
      body: '{}',
    })
  })
}

/** Hold song pagination so a test can cancel while a partial result is in
 *  flight. The gate is released by the caller in finally. */
async function mockDelayedSearch3(page: Page, songs: typeof SONGS = SONGS): Promise<{
  started: Promise<void>
  release: () => void
}> {
  let releaseSearch3!: () => void
  const search3Gate = new Promise<void>((resolve) => { releaseSearch3 = resolve })
  let markSearch3Started!: () => void
  const search3Started = new Promise<void>((resolve) => { markSearch3Started = resolve })

  await page.route('**/rest/**', async (route) => {
    const endpoint = new URL(route.request().url()).pathname.split('/').pop()
    let extra: Record<string, unknown> = {}
    if (endpoint === 'ping.view') extra = { serverVersion: '0.50.0' }
    else if (endpoint === 'getScanStatus.view') extra = { scanStatus: { lastScan: '2026-01-01T00:00:00Z' } }
    else if (endpoint === 'search3.view') {
      markSearch3Started()
      await search3Gate
      extra = { searchResult3: { song: songs } }
    }
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(subsonic(extra)),
    })
  })

  return { started: search3Started, release: releaseSearch3 }
}

test('Connect & Load seeds the library from a mocked Subsonic server', async ({ page }) => {
  await bootApp(page)
  await openSources(page)
  await fillCredentials(page)
  await mockOnline(page)

  await page.getByRole('button', { name: 'Connect & Load Songs' }).click()
  await expect(page.getByText('Connected (0.50.0)')).toBeVisible()
  await expect(page.getByText('Loaded 2 song(s), 0 failed')).toBeVisible()
})

test('a scan-timestamp-matching reconnect serves the cache without re-paginating', async ({ page }) => {
  await bootApp(page)
  await openSources(page)
  await fillCredentials(page)
  const mock = await mockOnline(page)

  await page.getByRole('button', { name: 'Connect & Load Songs' }).click()
  await expect(page.getByText('Loaded 2 song(s), 0 failed')).toBeVisible()

  // Reload with the server still reachable and the scan timestamp unchanged:
  // the boot auto-connect (forceRefresh=false) must serve the persisted cache
  // rather than re-paginate search3 — the cached-connect path that 3.2 gates
  // seeding against. The "(from cache)" marker is only rendered on that path.
  await page.reload({ waitUntil: 'networkidle' })
  await expect(page.locator('[data-app-ready]')).toBeAttached({ timeout: 15_000 })

  await openSources(page)
  await expect(page.getByText('Loaded 2 song(s), 0 failed (from cache)')).toBeVisible()
  expect(mock.search3Calls(), 'the cached reconnect must not re-paginate search3').toBe(1)
})

test('a rejected credential is reported as a sign-in failure, not as being offline', async ({ page }) => {
  await bootApp(page)
  await openSources(page)
  await fillCredentials(page)
  await mockOnline(page)

  // Seed the library cache with one successful connect: the fallback needs a
  // usable snapshot for this server, which is exactly the situation the report
  // came from (a saved library plus a password that changed).
  await page.getByRole('button', { name: 'Connect & Load Songs' }).click()
  await expect(page.getByText('Loaded 2 song(s), 0 failed')).toBeVisible()

  // The server now answers the ping with the authoritative rejection (Subsonic
  // code 40) while the cached library is still on disk.
  await page.unroute('**/rest/**')
  await page.route('**/rest/**', (route) => {
    const endpoint = new URL(route.request().url()).pathname.split('/').pop()
    const body = endpoint === 'ping.view'
      ? { 'subsonic-response': { status: 'failed', version: '1.16.1', error: { code: 40, message: 'Wrong username or password' } } }
      : subsonic({})
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) })
  })

  await page.reload({ waitUntil: 'networkidle' })
  await expect(page.locator('[data-app-ready]')).toBeAttached({ timeout: 15_000 })

  // The boot connect fails on credentials and the cached library is served: the
  // Settings surface names the verdict in its existing error line and says the
  // library on screen is the cached one (D-04 auth case), instead of leaving
  // the user to guess at a network problem.
  await openSources(page)
  await expect(page.getByText('Sign-in failed — Wrong username or password', { exact: true })).toBeVisible()
  await expect(
    page.getByText('Showing the cached library — sign-in failed: Wrong username or password', { exact: true }),
  ).toBeVisible()

  // …and the activity strip (the same single slot that used to read
  // "Offline — browsing cached library") carries the truthful label.
  await page.getByRole('button', { name: 'Songs', exact: true }).click()
  await expect(page.getByTestId('app-activity-status')).toContainText('Sign-in failed — browsing cached library')

  // A successful Test Connection is authoritative about the credentials: the
  // stale load-status failure must not keep the strip (and its sign-in verdict)
  // on screen. The library is still the cached one until the next load, but
  // there is no failure left to report.
  await page.unroute('**/rest/**')
  await page.route('**/rest/**', (route) => {
    const endpoint = new URL(route.request().url()).pathname.split('/').pop()
    const extra = endpoint === 'ping.view' ? { serverVersion: '0.50.0' } : {}
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(subsonic(extra)) })
  })
  await openSources(page)
  // Two Test Connection buttons share the Sources tab (Navidrome first, then
  // WebDAV) — this is the Navidrome one.
  await page.getByRole('button', { name: 'Test Connection' }).first().click()
  await expect(page.getByText('Connected (0.50.0)')).toBeVisible()
  await page.getByRole('button', { name: 'Songs', exact: true }).click()
  await expect(page.getByTestId('app-activity-status')).toHaveCount(0)
})

test('a cancelled load lands as honest copy (no resume button) and Connect & Load re-runs it', async ({ page }) => {
  await bootApp(page)
  await openSources(page)
  await fillCredentials(page)

  // Same surface as mockOnline, but search3 answers after a delay so the
  // cancel can land mid-pagination.
  await page.route('**/rest/**', async (route) => {
    const endpoint = new URL(route.request().url()).pathname.split('/').pop()
    let extra: Record<string, unknown> = {}
    if (endpoint === 'ping.view') extra = { serverVersion: '0.50.0' }
    else if (endpoint === 'getScanStatus.view') extra = { scanStatus: { lastScan: '2026-01-01T00:00:00Z' } }
    else if (endpoint === 'search3.view') {
      await new Promise((resolve) => setTimeout(resolve, 1500))
      extra = { searchResult3: { song: SONGS } }
    }
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(subsonic(extra)) })
  })

  await page.getByRole('button', { name: 'Connect & Load Songs' }).click()
  await expect(page.getByText('Stop loading — your current library stays unchanged')).toBeVisible()
  await page.getByRole('button', { name: 'Stop loading — your current library stays unchanged' }).click()

  // The cancelled load's honest landing: the library is untouched (a partial
  // page-set is never applied) and the copy says so — deliberately styled as
  // information, not a red error, and with NO dedicated resume button: the
  // continuation-affordance rule (AGENTS §4.C) — the existing Connect & Load
  // button already calls the same handler, nothing partial survives, and
  // "Resume" would imply progress exists to continue.
  await expect(page.getByText(/Load cancelled — your current library is unchanged/)).toBeVisible({ timeout: 10_000 })
  await expect(page.getByRole('button', { name: 'Resume load' })).toHaveCount(0)

  const cancelledCopy = 'Load cancelled — Connect & Load Songs to retry'
  for (const [tab, noMatch] of [
    ['Songs', 'No songs match the current filters'],
    ['Albums', 'No albums match the current filters'],
    ['Artists', 'No artists match the current filters'],
  ] as const) {
    await page.getByRole('button', { name: tab, exact: true }).click()
    await expect(page.locator('main').getByText(cancelledCopy, { exact: true })).toBeVisible()
    await expect(page.getByText('Server unreachable', { exact: true })).toHaveCount(0)
    await expect(page.getByText(noMatch, { exact: true })).toHaveCount(0)
    await expect(
      page.getByText('Your library is empty. Scan your music to get started.', { exact: true }),
    ).toHaveCount(0)
  }
  const activity = page.getByTestId('app-activity-status')
  await expect(activity).toContainText(cancelledCopy)
  await expect(activity.locator('.animate-spin')).toHaveCount(0)

  // Re-run via the ordinary button: for a load, "resume" IS a fresh run.
  await openSources(page)
  await page.getByRole('button', { name: 'Connect & Load Songs' }).click()
  await expect(page.getByText('Loaded 2 song(s), 0 failed')).toBeVisible({ timeout: 30_000 })
  await expect(page.getByText(/Load cancelled/)).toHaveCount(0)
})

test('Albums and Artists show Loading library… while an empty library is loading', async ({ page }) => {
  await bootApp(page)
  await openSources(page)
  await fillCredentials(page)

  let releaseSearch3!: () => void
  const search3Gate = new Promise<void>((resolve) => { releaseSearch3 = resolve })
  let markSearch3Started!: () => void
  const search3Started = new Promise<void>((resolve) => { markSearch3Started = resolve })

  // The same real-bundle Subsonic surface as the specs above, with only the
  // song-pagination response held back so the empty-library state is observable.
  await page.route('**/rest/**', async (route) => {
    const endpoint = new URL(route.request().url()).pathname.split('/').pop()
    let extra: Record<string, unknown> = {}
    if (endpoint === 'ping.view') extra = { serverVersion: '0.50.0' }
    else if (endpoint === 'getScanStatus.view') extra = { scanStatus: { lastScan: '2026-01-01T00:00:00Z' } }
    else if (endpoint === 'search3.view') {
      markSearch3Started()
      await search3Gate
      extra = { searchResult3: { song: SONGS } }
    }
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(subsonic(extra)),
    })
  })

  const loading = page.locator('main').getByText('Loading library…', { exact: true })
  try {
    await page.getByRole('button', { name: 'Connect & Load Songs' }).click()
    await search3Started

    await page.getByRole('button', { name: 'Albums', exact: true }).click()
    await expect(loading).toBeVisible()
    await expect(page.getByText('No albums match the current filters', { exact: true })).toHaveCount(0)

    await page.getByRole('button', { name: 'Artists', exact: true }).click()
    await expect(loading).toBeVisible()
    await expect(page.getByText('No artists match the current filters', { exact: true })).toHaveCount(0)
  } finally {
    // Always let the mocked request finish, including when an assertion fails.
    releaseSearch3()
  }

  await page.getByRole('button', { name: 'Albums', exact: true }).click()
  await expect(page.locator('[data-album="Album X"]')).toBeVisible({ timeout: 15_000 })
  await expect(loading).toHaveCount(0)

  await page.getByRole('button', { name: 'Artists', exact: true }).click()
  await expect(page.locator('[data-artist="Artist A"]')).toBeVisible()
  await expect(loading).toHaveCount(0)

  // Control: once the library is nonempty, a filter with no matches keeps the
  // existing no-match copy instead of being mistaken for the loading state.
  const search = page.getByLabel('Fuzzy search tracks, artists, albums')
  await search.fill('no-such-library-entry')
  await expect(page.getByText('No artists match “no-such-library-entry”', { exact: true })).toBeVisible()
  await expect(loading).toHaveCount(0)

  await page.getByRole('button', { name: 'Albums', exact: true }).click()
  await expect(page.getByText('No albums match “no-such-library-entry”', { exact: true })).toBeVisible()
  await page.getByRole('button', { name: 'Clear search' }).click()
  await expect(page.locator('[data-album="Album X"]')).toBeVisible()
})

for (const failure of ['auth', 'unreachable'] as const) {
  test(`a failed FIRST load with no cache shows an honest source-error state (${failure})`, async ({ page }) => {
    await bootApp(page)
    await openSources(page)
    await fillCredentials(page)
    await mockFailedFirstLoad(page, failure)

    await page.getByRole('button', { name: 'Connect & Load Songs' }).click()
    const label = failure === 'auth' ? 'Sign-in failed' : 'Server unreachable'
    const rawDetail = failure === 'auth' ? 'Wrong username or password' : 'HTTP 503'
    const views = [
      ['Songs', 'No songs match the current filters'],
      ['Albums', 'No albums match the current filters'],
      ['Artists', 'No artists match the current filters'],
    ] as const

    for (const [tab, noMatch] of views) {
      await page.getByRole('button', { name: tab, exact: true }).click()
      await expect(page.locator('main').getByText(label, { exact: true })).toBeVisible({ timeout: 15_000 })
      await expect(page.getByText(noMatch, { exact: true })).toHaveCount(0)
      await expect(
        page.getByText('Your library is empty. Scan your music to get started.', { exact: true }),
      ).toHaveCount(0)
    }

    const activity = page.getByTestId('app-activity-status')
    await expect(activity).toContainText(label)
    await expect(activity).not.toContainText(rawDetail)
    await activity.click()
    await expect(page.getByTestId('navidrome-url')).toBeVisible()

    if (failure === 'auth') {
      // The compact strip stays concise; the existing Settings line retains
      // the server's detail for the person correcting credentials.
      await expect(
        page.getByText('Sign-in failed — Wrong username or password', { exact: true }),
      ).toBeVisible()
    }
  })
}

test('a connected empty catalog shows the empty-library state in every library view', async ({ page }) => {
  await bootApp(page)
  await openSources(page)
  await fillCredentials(page)
  await mockOnline(page, [])

  await page.getByRole('button', { name: 'Connect & Load Songs' }).click()
  await expect(page.getByText('Connected (0.50.0)')).toBeVisible()

  const emptyCopy = 'Your library is empty. Scan your music to get started.'
  for (const [tab, noMatch] of [
    ['Songs', 'No songs match the current filters'],
    ['Albums', 'No albums match the current filters'],
    ['Artists', 'No artists match the current filters'],
  ] as const) {
    await page.getByRole('button', { name: tab, exact: true }).click()
    await expect(page.locator('main').getByText(emptyCopy, { exact: true })).toBeVisible()
    await expect(page.getByText(noMatch, { exact: true })).toHaveCount(0)
  }
})

test('boot auto-connect cancellation never applies a partial page-set', async ({ page }) => {
  await bootApp(page)
  await openSources(page)
  await fillCredentials(page)
  await mockOnline(page)
  // Test Connection commits the credentials without loading a library, so the
  // following boot has an empty library and must exercise auto-connect.
  await page.getByRole('button', { name: 'Test Connection' }).first().click()
  await expect(page.getByText('Connected (0.50.0)')).toBeVisible()

  const delayed = await mockDelayedSearch3(page)
  try {
    await bootApp(page, {
      waitUntil: 'domcontentloaded',
      beforeReady: async () => {
        await delayed.started
        await openSources(page)
        try {
          await page.getByRole('button', { name: 'Stop loading — your current library stays unchanged' }).click()
        } finally {
          delayed.release()
        }
      },
    })
  } finally {
    delayed.release()
  }

  await expect(page.locator('[data-app-ready]')).toBeAttached()
  await expect(page.getByText('Load cancelled — your current library is unchanged')).toBeVisible()
  await expect(page.getByRole('button', { name: 'Resume load' })).toHaveCount(0)

  await page.getByRole('button', { name: 'Songs', exact: true }).click()
  const cancelledCopy = 'Load cancelled — Connect & Load Songs to retry'
  await expect(page.locator('main').getByText(cancelledCopy, { exact: true })).toBeVisible()
  await expect(page.getByText('Song One', { exact: true })).toHaveCount(0)
  await expect(page.getByTestId('app-activity-status')).toContainText(cancelledCopy)
})

test('a cancelled refresh keeps an existing cached library visible', async ({ page }) => {
  await bootApp(page)
  await openSources(page)
  await fillCredentials(page)
  await mockOnline(page)
  await page.getByRole('button', { name: 'Connect & Load Songs' }).click()
  await expect(page.getByText('Loaded 2 song(s), 0 failed')).toBeVisible()

  const delayed = await mockDelayedSearch3(page)
  try {
    // forceRefresh reaches pagination even though the cache is valid. The
    // existing in-memory library must survive cancellation.
    await page.getByRole('button', { name: 'Connect & Load Songs' }).click()
    await delayed.started
    await page.getByRole('button', { name: 'Stop loading — your current library stays unchanged' }).click()
  } finally {
    delayed.release()
  }

  await expect(page.getByText('Load cancelled — your current library is unchanged')).toBeVisible()
  const cancelledCopy = 'Load cancelled — Connect & Load Songs to retry'
  for (const [tab, expected] of [
    ['Songs', 'Song One'],
    ['Albums', 'Album X'],
    ['Artists', 'Artist A'],
  ] as const) {
    await page.getByRole('button', { name: tab, exact: true }).click()
    await expect(page.locator('main').getByText(expected, { exact: true })).toBeVisible()
    await expect(page.locator('main').getByText(cancelledCopy, { exact: true })).toHaveCount(0)
  }
  await expect(page.getByTestId('app-activity-status')).toHaveCount(0)
})

