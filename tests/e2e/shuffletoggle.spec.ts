import { test, expect, type Locator, type Page } from '@playwright/test'
import { bootSongLibrary } from './thumbflowHelpers'

/**
 * EVERY shuffle control is ONE kind of control (2026-11-29b): an enabled toggle
 * that SAYS whether it is on.
 *
 * There are two shuffle switches and three transport placements of the first:
 *  - the AUTO queue's shuffle (`toggleShuffle()`, a `random` sort tier) —
 *    rendered by the player and by both queue islands (`shuffle-transport` /
 *    `shuffle-queue-transport`);
 *  - the Up-next pill (`shuffle-user-queue`), which permutes the stored user
 *    rows and is the REFERENCE switch: `aria-pressed`, accent when on, muted
 *    when off.
 *
 * The transport buttons used to expose their state ONLY through color: a
 * screen reader heard "Toggle shuffle" whether shuffle was on or off, and
 * nothing in the DOM distinguished an armed switch from a fresh one. They now
 * carry the same `aria-pressed` + accent/muted contract, and none of them is
 * ever disabled — least of all in the state where the reference switch is
 * enabled. These pins live in e2e because the contract IS the rendered
 * control: ARIA state, enablement and the treatment, driven by real presses.
 */

const SONGS = Array.from({ length: 5 }, (_, i) => ({
  id: `st-${i}`,
  title: `St Song ${i}`,
  artist: 'St Artist',
  album: 'St Album',
  duration: 180,
  track: i + 1,
  suffix: 'mp3',
  bitRate: 320,
  size: 8000000,
  albumId: 'st-album',
  path: `Music/St/Track ${i}.mp3`,
}))

const titleOf = (trackId: string): string => {
  const bare = trackId.replace(/^navidrome-/, '')
  return SONGS.find((s) => s.id === bare)?.title ?? bare
}

/**
 * The PAINTED text color of a control, straight from the running app.
 *
 * The mission's claim is "same active/inactive visual treatment as the
 * reference control", so it must be MEASURED, not inferred from the class
 * list: a class that no longer exists, or a `text-accent` whose token resolves
 * to the muted grey, would pass a `toHaveClass` assertion and show nothing.
 * Computed `color` is the final resolution of the whole cascade.
 */
async function colorOf(locator: Locator): Promise<string> {
  // Park the pointer OFF the control before reading: these buttons carry hover
  // paints (`hover:text-accent` when on, `hover:text-primary` when off), and a
  // click leaves the cursor sitting right on the button — a measurement taken
  // then reports the HOVER paint, and `text-primary` is white in this theme,
  // which is indistinguishable from the default accent. The resting treatment
  // is the one the design contract names.
  await locator.page().mouse.move(0, 0)
  return locator.evaluate((el) => getComputedStyle(el).color)
}

/**
 * The color a design token actually PAINTS, resolved through the real
 * stylesheet: an off-screen probe carrying the class is measured and removed.
 * This keeps "paints the accent" a measurement of the app's own tokens rather
 * than of a class name, without borrowing another control whose accessible
 * name may resolve ambiguously.
 */
function tokenPaint(page: Page, className: 'text-accent' | 'text-muted'): Promise<string> {
  return page.evaluate((cls) => {
    const probe = document.createElement('span')
    probe.className = cls
    probe.style.position = 'absolute'
    probe.style.visibility = 'hidden'
    document.body.appendChild(probe)
    const color = getComputedStyle(probe).color
    probe.remove()
    return color
  }, className)
}

test('the player shuffle is a toggle: aria-pressed flips on and off, always enabled, accent when on', async ({ page }) => {
  test.setTimeout(120_000)
  await bootSongLibrary(page, SONGS)
  await page.waitForTimeout(600)

  // Activate a track, then open the player surface from the mini bar.
  await page.locator('[data-track-id]').first().click()
  await expect(page.getByTestId('mini-player')).toContainText(titleOf('st-0'))
  await page.getByTestId('mini-player').click()
  await expect(page.getByRole('button', { name: 'Close player' })).toBeVisible()

  const shuffle = page.getByTestId('shuffle-transport')
  await expect(shuffle).toBeVisible()
  await expect(shuffle).toBeEnabled()
  await expect(shuffle).toHaveAttribute('aria-pressed', 'false')
  await expect(shuffle).toHaveClass(/(^|\s)text-muted($|\s)/)

  // MEASURED paints: the app's own tokens, resolved through the real
  // stylesheet. The accent must be a different color from muted (otherwise
  // "on" would be invisible), and the OFF control must paint muted.
  const mutedPaint = await tokenPaint(page, 'text-muted')
  const accentPaint = await tokenPaint(page, 'text-accent')
  expect(accentPaint, 'the accent token resolves differently from muted').not.toBe(mutedPaint)
  // `transition-colors` FADES between the two paints, so every color assertion
  // POLLS to its settled value instead of sampling a mid-fade frame.
  await expect.poll(() => colorOf(shuffle)).toBe(mutedPaint)

  // Press 1: ON — the switch says so, and it wears the accent PAINT (measured,
  // not just the class: the accent token must actually resolve differently
  // from muted in the running app).
  await shuffle.click()
  await expect(shuffle).toHaveAttribute('aria-pressed', 'true')
  await expect(shuffle).toHaveClass(/(^|\s)text-accent($|\s)/)
  await expect(shuffle).not.toHaveClass(/(^|\s)text-muted($|\s)/)
  await expect(shuffle).toBeEnabled()
  await expect.poll(() => colorOf(shuffle), { message: 'the ON state paints the accent token' }).toBe(accentPaint)

  // Press 2: OFF again — the same control turns shuffle off (a toggle, not a
  // one-way command button), back to the muted treatment and its exact paint.
  await shuffle.click()
  await expect(shuffle).toHaveAttribute('aria-pressed', 'false')
  await expect(shuffle).toHaveClass(/(^|\s)text-muted($|\s)/)
  await expect(shuffle).not.toHaveClass(/(^|\s)text-accent($|\s)/)
  await expect(shuffle).toBeEnabled()
  await expect.poll(() => colorOf(shuffle), { message: 'OFF repaints the muted token' }).toBe(mutedPaint)
})

test('the queue shuffle is the same toggle and neither shuffle is disabled where the other is enabled', async ({ page }) => {
  test.setTimeout(120_000)
  await bootSongLibrary(page, SONGS)
  await page.waitForTimeout(600)

  // A real queue: song 0 plays, three more rows are queued behind it, so the
  // Up-next header (and with it the REFERENCE switch) renders.
  await page.locator('[data-track-id]').first().click()
  await expect(page.getByTestId('mini-player')).toContainText(titleOf('st-0'))
  const add = page.getByRole('button', { name: 'Add to queue' })
  for (const i of [1, 2, 3]) await add.nth(i).click()

  await page.getByTestId('mini-player').click()
  await page.getByRole('button', { name: 'Open queue' }).click()
  await expect(page.getByRole('button', { name: 'Close queue' })).toBeVisible()
  await page.waitForTimeout(500)

  const reference = page.getByTestId('shuffle-user-queue')
  const transport = page.getByTestId('shuffle-queue-transport')
  await expect(reference).toBeVisible()
  await expect(transport).toBeVisible()

  // Both are switches in the OFF state, both pressable, both muted.
  await expect(reference).toHaveAttribute('aria-pressed', 'false')
  await expect(transport).toHaveAttribute('aria-pressed', 'false')
  await expect(reference).toBeEnabled()
  await expect(transport).toBeEnabled()
  await expect(transport).toHaveClass(/(^|\s)text-muted($|\s)/)
  const mutedPaint = await tokenPaint(page, 'text-muted')
  const accentPaint = await tokenPaint(page, 'text-accent')
  expect(accentPaint).not.toBe(mutedPaint)
  await expect.poll(() => colorOf(transport), { message: 'OFF paints the muted token' }).toBe(mutedPaint)

  // The queue transport toggles exactly like the player's: on, then off.
  await transport.click()
  await expect(transport).toHaveAttribute('aria-pressed', 'true')
  await expect(transport).toHaveClass(/(^|\s)text-accent($|\s)/)
  await expect.poll(() => colorOf(transport), { message: 'ON paints the accent token' }).toBe(accentPaint)
  // …and it did NOT disable or flip the other shuffle: the two switches are
  // independent (auto-queue sort vs. the stored user-row permutation).
  await expect(reference).toBeEnabled()
  await expect(reference).toHaveAttribute('aria-pressed', 'false')

  await transport.click()
  await expect(transport).toHaveAttribute('aria-pressed', 'false')
  await expect.poll(() => colorOf(transport), { message: 'OFF repaints the muted token' }).toBe(mutedPaint)

  // The reference switch flips on with the same semantics, and doing so leaves
  // the transport shuffle enabled — the state the mission forbids is "one
  // shuffle live, the other rendered dead".
  await reference.click()
  await expect(reference).toHaveAttribute('aria-pressed', 'true')
  await expect(reference).toHaveClass(/(^|\s)text-accent($|\s)/)
  await expect(transport).toBeEnabled()
  await expect(transport).toHaveAttribute('aria-pressed', 'false')

  // And it turns back off with a second press.
  await reference.click()
  await expect(reference).toHaveAttribute('aria-pressed', 'false')
  await expect(transport).toBeEnabled()
})

/**
 * The queue has TWO islands — active (a track is loaded) and idle (rows
 * restored, nothing playing) — and both render the shuffle transport. The
 * active one is driven above; the idle variant used to be covered only by
 * markup symmetry, so this test DRIVES it: a real reload puts the app in the
 * idle state (boot restores the queue but deliberately does not auto-activate
 * a track), and then the island's own `aria-pressed`, enabled state and PAINTED
 * color are measured against the reference Up-next pill, which is present and
 * enabled in exactly this state.
 */
test('the queue IDLE island shuffle toggles, stays enabled beside the reference pill, and paints the reference accent', async ({ page }) => {
  test.setTimeout(150_000)
  await bootSongLibrary(page, SONGS)
  await page.waitForTimeout(600)

  // Build a real user queue with a playing track first…
  await page.locator('[data-track-id]').first().click()
  await expect(page.getByTestId('mini-player')).toContainText(titleOf('st-0'))
  const add = page.getByRole('button', { name: 'Add to queue' })
  for (const i of [1, 2, 3]) await add.nth(i).click()
  await page.waitForTimeout(400)

  // …then reload: the queue comes back WITHOUT an active track, which is the
  // idle-island state (and the only way to reach it with rows to show).
  await page.reload({ waitUntil: 'networkidle' })
  await expect(page.locator('[data-app-ready]')).toBeAttached({ timeout: 15_000 })
  // The mini bar opens the player overlay; its header owns the queue entry.
  await page.getByTestId('mini-player').click()
  await page.getByRole('button', { name: 'Open queue' }).click()
  await expect(page.getByRole('button', { name: 'Close queue' })).toBeVisible()
  await page.waitForTimeout(500)

  // Proof this is the IDLE island, not the active one: the idle island's own
  // player button is the one labelled "Open the player" (the active island
  // renders transport controls instead, never that button).
  await expect(page.getByRole('button', { name: 'Open the player' })).toBeVisible()

  const transport = page.getByTestId('shuffle-queue-transport')
  const reference = page.getByTestId('shuffle-user-queue')
  await expect(transport, 'only the idle island is mounted').toHaveCount(1)
  await expect(reference).toBeVisible()
  // The mission's cross-control rule: the reference is enabled here, so the
  // transport shuffle must be too.
  await expect(reference).toBeEnabled()
  await expect(transport).toBeEnabled()
  await expect(transport).toHaveAttribute('aria-pressed', 'false')
  await expect(transport).toHaveClass(/(^|\s)text-muted($|\s)/)

  // The app's own tokens, measured through the real stylesheet. `text-accent`
  // must resolve differently from `text-muted`, or "on" would paint invisibly.
  const mutedPaint = await tokenPaint(page, 'text-muted')
  const accentPaint = await tokenPaint(page, 'text-accent')
  expect(accentPaint, 'the accent token resolves differently from muted').not.toBe(mutedPaint)

  // The reference paints those EXACT tokens (off → muted, on → accent). The
  // polls absorb the `transition-colors` fade rather than sampling mid-frame.
  await expect.poll(() => colorOf(reference), { message: 'reference OFF is muted' }).toBe(mutedPaint)
  await reference.click()
  await expect(reference).toHaveAttribute('aria-pressed', 'true')
  await expect.poll(() => colorOf(reference), { message: 'reference ON is the accent' }).toBe(accentPaint)
  await reference.click()
  await expect(reference).toHaveAttribute('aria-pressed', 'false')
  await expect.poll(() => colorOf(reference)).toBe(mutedPaint)

  // The idle transport starts in the SAME neutral paint as the reference.
  await expect.poll(() => colorOf(transport), { message: 'idle OFF is muted' }).toBe(mutedPaint)

  // ON: aria-pressed flips, the REAL accent arrives, the reference survives.
  await transport.click()
  await expect(transport).toHaveAttribute('aria-pressed', 'true')
  await expect.poll(() => colorOf(transport), { message: 'idle ON paints the reference accent' }).toBe(accentPaint)
  await expect(reference).toBeEnabled()

  // OFF: the same press turns it off again, back to the muted token.
  await transport.click()
  await expect(transport).toHaveAttribute('aria-pressed', 'false')
  await expect.poll(() => colorOf(transport), { message: 'idle OFF does not paint the accent' }).toBe(mutedPaint)
  await expect(transport).toBeEnabled()
  await expect(reference).toBeEnabled()
})
