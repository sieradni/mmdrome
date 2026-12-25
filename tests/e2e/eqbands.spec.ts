import { test, expect, type Page } from '@playwright/test'
import { EQ_SONG, bandGains, dragBy, expectEngine, gotoEqualizer, openEqualizer, openEqualizerFromSettings, presetSelect, relaunch, waitForPersistedSetting, waitForSession } from './eqHelpers'
import { bootSongLibrary } from './thumbflowHelpers'

// The debug panel sits at the bottom right. In a wide window it covers nothing here.
test.use({ viewport: { width: 1700, height: 900 } })

// The Bands tab on the production bundle: ten knobs, the presets, and that the
// engine plays what the knobs show, after every way of changing them.
//
// Every one of these transitions once moved the controls and left the engine
// on the previous preset (the 2026-10 audit), so each test reads both.

const V_SHAPE = [5, 4, 2, -1, -3, -3, -1, 2, 4.5, 6]
const FLAT = Array<number>(10).fill(0)
const lowered = (gains: number[], db: number) => gains.map((g) => g - db)
const band = (page: Page, hz: number) => page.locator(`[data-eq-band="${hz}"]`)

/** The place on a band's column where a gain is. */
async function spotOf(page: Page, hz: number, db: number): Promise<{ x: number; y: number }> {
  return band(page, hz).evaluate((el, gain) => {
    const column = el.querySelector('rect')!.getBoundingClientRect()
    // 34 px above and below are for the numbers.
    const perDb = (column.height - 68) / 24
    return { x: column.x + column.width / 2, y: column.y + 34 + (12 - gain) * perDb }
  }, db)
}

test('a preset is what the engine plays, with and without headroom', async ({ page }) => {
  await openEqualizer(page)
  await expectEngine(page, FLAT)

  await presetSelect(page).selectOption('v_shape')
  expect(await bandGains(page)).toEqual(V_SHAPE)
  await expect(page.getByTestId('eq-headroom')).toContainText('−6.0 dB')
  await expectEngine(page, lowered(V_SHAPE, 6))

  await page.getByRole('switch', { name: 'Headroom' }).click()
  await expect(page.getByTestId('eq-headroom')).toContainText('Loud songs can distort. The curve goes up to +6.0 dB.')
  await expectEngine(page, V_SHAPE)

  await presetSelect(page).selectOption('flat')
  await expect(page.getByTestId('eq-headroom')).toContainText('Keeps boosts from distorting.')
  await expectEngine(page, FLAT)
})

test('a knob is pressed, dragged, stepped by keys and put back by a double click', async ({ page }) => {
  await openEqualizer(page)
  const gain = (hz: number) => band(page, hz).getAttribute('aria-valuenow').then(Number)

  // A press anywhere in the column jumps there.
  const spot = await spotOf(page, 1000, -8)
  await page.mouse.click(spot.x, spot.y)
  expect(await gain(1000)).toBe(-8)
  await expect(band(page, 1000)).toBeFocused()

  // A drag follows, in half steps, and stays with its band when it leaves the column.
  const from = await spotOf(page, 62, 0)
  const to = await spotOf(page, 250, 4.5)
  await page.mouse.move(from.x, from.y)
  await page.mouse.down()
  await page.mouse.move(to.x, to.y, { steps: 10 })
  await page.mouse.up()
  expect(await bandGains(page)).toEqual([0, 4.5, 0, 0, 0, -8, 0, 0, 0, 0])

  await page.keyboard.press('ArrowUp')
  await page.keyboard.press('PageUp')
  expect(await gain(62)).toBe(8)
  await page.keyboard.press('End')
  expect(await gain(62)).toBe(12)
  await page.keyboard.press('Delete')
  expect(await gain(62)).toBe(0)

  await page.waitForTimeout(350)
  await page.mouse.dblclick(spot.x, spot.y)
  expect(await gain(1000)).toBe(0)

  await band(page, 16000).focus()
  await page.keyboard.press('Home')
  await expectEngine(page, [0, 0, 0, 0, 0, 0, 0, 0, 0, -12])
})

test('two fingers move two bands', async ({ browser }) => {
  const context = await browser.newContext({ hasTouch: true, viewport: { width: 390, height: 780 } })
  const page = await context.newPage()
  await bootSongLibrary(page, EQ_SONG)
  await openEqualizerFromSettings(page)

  const cdp = await context.newCDPSession(page)
  const touch = async (type: 'touchStart' | 'touchMove' | 'touchEnd', low: number, high: number) => {
    const spots = [await spotOf(page, 31, low), await spotOf(page, 8000, high)]
    await cdp.send('Input.dispatchTouchEvent', { type, touchPoints: type === 'touchEnd' ? [] : spots.map((s, id) => ({ ...s, id })) })
  }
  await touch('touchStart', 0, 0)
  await touch('touchMove', 3, -2)
  await touch('touchMove', 6, -4)
  await touch('touchEnd', 6, -4)
  expect(await bandGains(page)).toEqual([6, 0, 0, 0, 0, 0, 0, 0, -4, 0])
  await context.close()
})

test('an edit, the switches and the preset it came from survive a reload', async ({ page }) => {
  await openEqualizer(page)
  await presetSelect(page).selectOption('v_shape')
  await band(page, 500).focus()
  await page.keyboard.press('ArrowUp')
  await expect(page.getByText('Edited', { exact: true })).toBeVisible()
  await page.getByRole('switch', { name: 'Headroom' }).click()
  const edited = V_SHAPE.with(4, -2.5)
  await expectEngine(page, edited)
  await waitForSession(page, (s) => s.bands.state.gains[4] === -2.5)
  await waitForPersistedSetting(page, 'eq_headroom', (value) => value === false)

  await relaunch(page)
  await gotoEqualizer(page)
  await expect(presetSelect(page)).toHaveValue('v_shape')
  await expect(page.getByText('Edited', { exact: true })).toBeVisible()
  expect(await bandGains(page)).toEqual(edited)
  await expectEngine(page, edited)

  await page.getByRole('button', { name: 'Reset' }).click()
  expect(await bandGains(page)).toEqual(V_SHAPE)
  await expect(page.getByRole('button', { name: 'Reset' })).toBeDisabled()
  await expectEngine(page, V_SHAPE)
})

test('an EQ that is off stays off after a reload, and comes back with its setting', async ({ page }) => {
  await openEqualizer(page)
  await presetSelect(page).selectOption('bass_boost')
  await page.getByTestId('eq-power').click()
  await waitForPersistedSetting(page, 'eq_bypassed', (value) => value === true)

  await relaunch(page)
  await gotoEqualizer(page)
  await expect(page.getByTestId('eq-power')).not.toBeChecked()
  await expectEngine(page, FLAT)
  await page.getByTestId('eq-power').click()
  await expectEngine(page, lowered([6, 5, 4, 2, 0, 0, 0, 0, 0, 0], 6))
})

test('a preset is saved, changed, saved again and deleted', async ({ page }) => {
  await openEqualizer(page)
  await dragBy(page, band(page, 4000).locator('circle').last(), 0, -60)
  const first = await bandGains(page)

  await page.getByRole('button', { name: 'Save', exact: true }).click()
  await page.getByLabel('Name').fill('Evening')
  await page.keyboard.press('Enter')
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect(presetSelect(page).locator('option:checked')).toHaveText('Evening')
  await expect(presetSelect(page)).toHaveValue(/^user_/)
  expect(await bandGains(page)).toEqual(first)

  // Into the same preset, from a second edit.
  await band(page, 31).focus()
  await page.keyboard.press('PageUp')
  await page.getByRole('button', { name: 'Save', exact: true }).click()
  await page.getByRole('button', { name: 'Save to “Evening”' }).click()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect(page.getByText('Edited', { exact: true })).toHaveCount(0)

  await relaunch(page)
  await gotoEqualizer(page)
  await expect(presetSelect(page).locator('option:checked')).toHaveText('Evening')
  expect(await bandGains(page)).toEqual(first.with(0, 3))

  await page.getByRole('button', { name: 'Delete', exact: true }).click()
  await page.getByRole('dialog').getByRole('button', { name: 'Delete', exact: true }).click()
  await expect(presetSelect(page)).toHaveValue('flat')
  await expect(presetSelect(page).locator('option', { hasText: 'Evening' })).toHaveCount(0)
  await expectEngine(page, FLAT)
})

test('the bands open as a config that sounds the same', async ({ page }) => {
  await openEqualizer(page)
  await presetSelect(page).selectOption('v_shape')
  await page.getByRole('button', { name: 'Open as config' }).click()

  await expect(page.getByRole('tab', { name: 'Config' })).toHaveAttribute('aria-selected', 'true')
  await expect(page.getByText('Every line is applied.')).toBeVisible()
  await expect(presetSelect(page).locator('option:checked')).toHaveText('V Shape (not saved)')
  await expectEngine(page, lowered(V_SHAPE, 6))

  // Each tab keeps its own setting.
  await page.getByRole('tab', { name: 'Bands' }).click()
  await expect(presetSelect(page)).toHaveValue('v_shape')
  expect(await bandGains(page)).toEqual(V_SHAPE)
})
