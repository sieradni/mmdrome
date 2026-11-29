import { test, expect } from '@playwright/test'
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

  // Press 1: ON — the switch says so, and it wears the reference accent.
  await shuffle.click()
  await expect(shuffle).toHaveAttribute('aria-pressed', 'true')
  await expect(shuffle).toHaveClass(/(^|\s)text-accent($|\s)/)
  await expect(shuffle).not.toHaveClass(/(^|\s)text-muted($|\s)/)
  await expect(shuffle).toBeEnabled()

  // Press 2: OFF again — the same control turns shuffle off (a toggle, not a
  // one-way command button), back to the muted treatment.
  await shuffle.click()
  await expect(shuffle).toHaveAttribute('aria-pressed', 'false')
  await expect(shuffle).toHaveClass(/(^|\s)text-muted($|\s)/)
  await expect(shuffle).not.toHaveClass(/(^|\s)text-accent($|\s)/)
  await expect(shuffle).toBeEnabled()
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

  // The queue transport toggles exactly like the player's: on, then off.
  await transport.click()
  await expect(transport).toHaveAttribute('aria-pressed', 'true')
  await expect(transport).toHaveClass(/(^|\s)text-accent($|\s)/)
  // …and it did NOT disable or flip the other shuffle: the two switches are
  // independent (auto-queue sort vs. the stored user-row permutation).
  await expect(reference).toBeEnabled()
  await expect(reference).toHaveAttribute('aria-pressed', 'false')

  await transport.click()
  await expect(transport).toHaveAttribute('aria-pressed', 'false')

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
