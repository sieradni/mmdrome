import { test, expect } from '@playwright/test'
import { bootSongLibrary } from './thumbflowHelpers'
import {
  EQ_SONG,
  bandGains,
  expectEngine,
  gotoEqualizer,
  openEqualizer,
  openEqualizerFromSettings,
  presetSelect,
} from './eqHelpers'

// The debug panel sits at the bottom right. In a wide window it covers nothing here.
test.use({ viewport: { width: 1700, height: 900 } })

// The Equalizer's entry points (2026-10-25c). Its only way in used to be the
// mini-bar → Now Playing → Options sheet, which does not exist until a track is
// loaded — so everything the EQ does was gated behind pressing play. Settings
// is the surface that always exists; it opens the SAME overlay the options
// sheet opens (one view, one piece of open state in App), and the EQ's back
// button returns to whichever surface opened it.

const BASS_BOOST = [6, 5, 4, 2, 0, 0, 0, 0, 0, 0]

test('the Equalizer opens from Settings with nothing playing, and a song played later has it', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('mmdrome:debugHud', '1'))
  await bootSongLibrary(page, EQ_SONG)
  // Nothing played yet: no current track, so the options sheet is unreachable.
  await expect(page.getByText('Not playing')).toBeVisible()

  await openEqualizerFromSettings(page)
  await presetSelect(page).selectOption('bass_boost')
  expect(await bandGains(page)).toEqual(BASS_BOOST)

  // There was no audio graph to change. The setting has to be there when one is built.
  await page.getByRole('button', { name: 'Library', exact: true }).click()
  await gotoEqualizer(page)
  await expectEngine(page, BASS_BOOST.map((db) => db - 6))
})

test('closing the EQ returns to the surface that opened it, and both entries share its state', async ({ page }) => {
  await bootSongLibrary(page, EQ_SONG)

  // From Settings: back lands on the Playback section it came from.
  await openEqualizerFromSettings(page)
  await presetSelect(page).selectOption('bass_boost')
  await page.getByRole('button', { name: 'Close', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Open Equalizer' })).toBeVisible()
  await expect(presetSelect(page)).toHaveCount(0)

  // From the mini-bar options sheet (the path that always worked): the SAME EQ,
  // still on the preset chosen a moment ago, and back returns to that sheet.
  await page.getByRole('button', { name: 'Songs', exact: true }).click()
  await gotoEqualizer(page)
  await expect(presetSelect(page)).toHaveValue('bass_boost')
  await page.getByRole('button', { name: 'Close', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Options', exact: true })).toBeVisible()
})

test('the EQ home button always lands on the library', async ({ page }) => {
  await bootSongLibrary(page, EQ_SONG)
  await openEqualizerFromSettings(page)

  // Opened from Settings, closing alone would land back on Settings — the home
  // button says "Library", so it goes there.
  await page.getByRole('button', { name: 'Library', exact: true }).click()
  await expect(page.locator('[data-track-id]').first()).toBeVisible()
  await expect(page.getByRole('button', { name: 'Open Equalizer' })).toHaveCount(0)
  await expect(presetSelect(page)).toHaveCount(0)
})

test('an EQ that is off changes nothing and says so in its Settings row', async ({ page }) => {
  await openEqualizer(page)
  await presetSelect(page).selectOption('bass_boost')
  await expectEngine(page, BASS_BOOST.map((db) => db - 6))

  await page.getByRole('switch', { name: 'Equalizer', exact: true }).click()
  await expectEngine(page, Array(10).fill(0))
  // The setting stays, and can be changed before it is heard again.
  expect(await bandGains(page)).toEqual(BASS_BOOST)

  await page.getByRole('button', { name: 'Library', exact: true }).click()
  await openEqualizerFromSettings(page)
  await page.getByRole('button', { name: 'Close', exact: true }).click()
  const row = page.getByTestId('open-equalizer')
  await expect(row.getByText('Off', { exact: true })).toBeVisible()

  await row.click()
  await page.getByRole('switch', { name: 'Equalizer', exact: true }).click()
  await expectEngine(page, BASS_BOOST.map((db) => db - 6))
  await page.getByRole('button', { name: 'Close', exact: true }).click()
  await expect(row.getByText('Off', { exact: true })).toHaveCount(0)
})
