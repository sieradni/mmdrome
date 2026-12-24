import { test, expect, type Page } from '@playwright/test'
import { wavFile } from '../wavFile'
import { bootSongLibrary } from './thumbflowHelpers'
import {
  AUTOEQ,
  EQ_SONG,
  configLine,
  dragBy,
  enableDebugHud,
  expectEngine,
  gotoEqualizer,
  openEqualizer,
  pasteConfig,
  presetSelect,
  readEngineEq,
  readPersistedSetting,
  relaunch,
  storedTexts,
  waitForSession,
} from './eqHelpers'

// The debug panel sits at the bottom right. In a wide window it covers nothing here.
test.use({ viewport: { width: 1700, height: 900 } })

// The Config tab on the production bundle: an Equalizer APO config is pasted or
// picked, every line says what became of it, and an edit on the screen changes
// one line of the text and nothing else.

const textFile = (name: string, text: string) => ({ name, mimeType: 'text/plain', buffer: Buffer.from(text) })
const soundFile = (name: string, channels: number[][], rate: number) => ({
  name,
  mimeType: 'audio/wav',
  buffer: Buffer.from(wavFile(channels, { rate, bits: 24 })),
})

/** Choose files as the config, the way they are on the disk. */
async function pickConfig(page: Page, files: ReturnType<typeof textFile>[]): Promise<void> {
  await page.getByRole('tab', { name: 'Config' }).click()
  await page.getByTestId('eq-file-picker').setInputFiles(files)
}

const levels = (at: Partial<Record<number, number>>, rest = 0) => Array.from({ length: 10 }, (_, i) => at[i] ?? rest)

/** Waits until the app has stored a text, and returns the lines that differ from `before`. */
async function changedLines(page: Page, before: string): Promise<string[]> {
  await expect.poll(async () => (await storedTexts(page))[0]).not.toBe(before)
  const [now] = await storedTexts(page)
  const old = before.split('\n')
  expect(now.split('\n')).toHaveLength(old.length)
  return now.split('\n').filter((line, i) => line !== old[i])
}

test('a pasted AutoEq config is applied, and an off line can be switched on', async ({ page }) => {
  await openEqualizer(page)
  await pasteConfig(page, AUTOEQ)

  await expect(page.locator('[data-eq-line]')).toHaveCount(5)
  await expect(page.getByText('4 lines applied, 1 off.')).toBeVisible()
  await expect(configLine(page, 2)).toContainText('Peak 105 Hz')
  await expect(configLine(page, 2)).toContainText('−2.4 dB')
  await expect(presetSelect(page).locator('option:checked')).toHaveText('Pasted config (not saved)')

  const before = await readEngineEq(page)
  expect(before.on).toBe(true)
  // 8 kHz is far from the filters that are on: the Preamp, and a little headroom.
  expect(Math.abs(before.left[8] + 6.2)).toBeLessThan(0.5)

  const last = configLine(page, 5)
  await expect(last.getByRole('switch')).not.toBeChecked()
  await last.getByRole('switch').click()
  await expect(page.getByText('Every line is applied.')).toBeVisible()
  await expect.poll(async () => (await readEngineEq(page)).left[8] - before.left[8]).toBeCloseTo(-9, 0)
  expect(await changedLines(page, AUTOEQ)).toEqual(['Filter 4: ON PK Fc 8000 Hz Gain -9 dB Q 2'])
})

test('dragging a point changes the numbers of its line and nothing else', async ({ page }) => {
  await openEqualizer(page)
  // Odd spacing, a comment, a decimal comma and Windows line breaks have to survive.
  const text = '#  my  headphones\r\nPreamp:   -3,5 dB\r\nFilter 1:  ON  PK   Fc 1000 Hz   Gain 6,0 dB  Q 1,41   \r\n'
  await pickConfig(page, [textFile('hp.txt', text)])

  await dragBy(page, page.locator('[data-eq-dot="2"]'), 0, 40)
  const [moved] = await changedLines(page, text)
  expect(moved).toMatch(/^Filter 1: {2}ON {2}PK {3}Fc 1000 Hz {3}Gain -?\d+(,\d)? dB {2}Q 1,41 {3}\r$/)
  const gain = Number(/Gain (\S+) dB/.exec(moved)![1].replace(',', '.'))
  expect(gain).toBeLessThan(5)

  // The dot stays the one that has the keyboard.
  await expect(page.locator('[data-eq-dot="2"]')).toBeFocused()
  await page.keyboard.press('ArrowDown')
  await expect.poll(async () => (await storedTexts(page))[0]).toContain(`Gain ${(gain - 0.5).toFixed(1).replace('.', ',')} dB`)

  await page.getByRole('button', { name: 'Reset' }).click()
  await expect.poll(async () => (await storedTexts(page))[0]).toBe(text)
})

test('a line is edited by its numbers, and the change can be undone', async ({ page }) => {
  await openEqualizer(page)
  await pasteConfig(page, 'Filter: ON PK Fc 1000 Hz Gain -6 dB Q 1.41\n')

  await configLine(page, 1).locator('[data-eq-edit]').click()
  const editor = page.getByRole('dialog', { name: 'Peak 1000 Hz' })
  await editor.getByRole('textbox', { name: 'Gain' }).fill('-10')
  await page.keyboard.press('Enter')
  await expect(editor.getByLabel('Text of this line')).toHaveValue('Filter: ON PK Fc 1000 Hz Gain -10 dB Q 1.41')
  await expect.poll(async () => (await readEngineEq(page)).left[5]).toBeCloseTo(-10, 0)

  // The title follows what the line is now.
  await editor.getByLabel('Shape').selectOption('lowshelf')
  const shelf = page.getByRole('dialog', { name: 'Low shelf 1000 Hz' })
  await expect(shelf.getByLabel('Text of this line')).toHaveValue('Filter: ON LSC Fc 1000 Hz Gain -10 dB Q 0.71')
  await expect.poll(async () => (await readEngineEq(page)).left[0]).toBeCloseTo(-10, 0)

  await shelf.getByRole('button', { name: 'Undo' }).click()
  await editor.getByRole('button', { name: 'Done' }).click()
  await expect(configLine(page, 1)).toContainText('Peak 1000 Hz')
  await expect(page.getByRole('button', { name: 'Reset' })).toBeDisabled()

  // A typing error keeps the editor open and says what is wrong.
  await page.locator('[data-eq-dot="0"]').click()
  await editor.getByLabel('Text of this line').fill('Filter: ON PK Fc 1000 Hz Gain dB Q 1.41')
  await expect(page.getByRole('dialog').getByText('Gain is missing. Write it as "Gain 3 dB".')).toBeVisible()
  await page.getByRole('dialog').getByRole('button', { name: 'Delete line' }).click()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect(page.getByText('No config is loaded, so nothing is changed.')).toBeVisible()
  await expectEngine(page, levels({}))
})

test('a filter can be added to nothing', async ({ page }) => {
  await openEqualizer(page)
  await page.getByRole('tab', { name: 'Config' }).click()
  await page.getByRole('button', { name: 'Start with a filter' }).click()
  await page.getByRole('dialog').getByRole('textbox', { name: 'Gain' }).fill('−4,5')
  await page.getByRole('dialog').getByRole('button', { name: 'Done' }).click()
  await expect(configLine(page, 1)).toContainText('−4.5 dB')
  await expect.poll(async () => (await readEngineEq(page)).left[5]).toBeCloseTo(-4.5, 1)
})

test('a line that cannot be applied says why, and the rest is heard', async ({ page }) => {
  await openEqualizer(page)
  const filler = Array.from({ length: 30 }, (_, i) => `# note ${i}`).join('\n')
  await pasteConfig(page, `Preamp: -4 dB\n${filler}\nVSTPlugin: Library Reverb.dll\nFilter 2: ON PK Fc 2000 Hz Gain`)

  await expect(configLine(page, 32)).toContainText('VST plugins only run in Equalizer APO on Windows.')
  await expect(configLine(page, 33)).toContainText('Gain is missing. Write it as "Gain 3 dB".')
  await expectEngine(page, levels({}, -4))

  // The sentence above the lines leads to each of them in turn.
  const status = page.getByRole('button', { name: /2 lines cannot be applied/ })
  await expect(configLine(page, 32)).not.toBeInViewport()
  await status.click()
  await expect(configLine(page, 32)).toBeInViewport()
  await expect(configLine(page, 32).locator('[data-eq-edit]')).toBeFocused()
  await status.click()
  await expect(configLine(page, 33).locator('[data-eq-edit]')).toBeFocused()
})

test('config.txt is picked together with what it includes, and a missing file can be added', async ({ page }) => {
  await openEqualizer(page)
  await pickConfig(page, [
    textFile('room.txt', 'Preamp: -2 dB\n'),
    textFile('config.txt', 'Include: room.txt\nInclude: headphones\\bass.txt\nPreamp: -1 dB\n'),
    textFile('old.txt', 'Preamp: 20 dB\n'),
  ])

  await expect(presetSelect(page).locator('option:checked')).toHaveText('config (not saved)')
  await expect(page.getByText('Not part of config.txt and left out: old.txt.')).toBeVisible()
  await expectEngine(page, levels({}, -3))
  await expect(configLine(page, 2)).toContainText('This file has not been added.')

  const chooser = page.waitForEvent('filechooser')
  await configLine(page, 2).getByRole('button', { name: 'Choose file' }).click()
  await (await chooser).setFiles(textFile('bass copy.txt', 'Preamp: -4 dB\n'))
  await expect(page.getByText('Every line is applied.')).toBeVisible()
  await expectEngine(page, levels({}, -7))

  // An included line is changed in its own file.
  await page.locator('[data-eq-line="0/0"]').getByRole('switch').click()
  await expectEngine(page, levels({}, -5))
  await expect.poll(() => storedTexts(page)).toContain('# Preamp: -2 dB\n')
})

test('an impulse response is heard, on its own and from a config, and survives a reload', async ({ page }) => {
  await openEqualizer(page)
  // Half as loud on the left and a quarter on the right, at a rate the app does not play at.
  const room = soundFile('room.wav', [[0.5], [0.25]], 96000)
  await pickConfig(page, [room])
  await expect(presetSelect(page).locator('option:checked')).toHaveText('room (not saved)')
  await expect(page.getByText('Every line is applied.')).toBeVisible()
  await expectEngine(page, levels({}, -6), levels({}, -12))

  await pickConfig(page, [textFile('config.txt', 'Convolution: other.wav\nPreamp: -3 dB\n')])
  await expect(configLine(page, 1)).toContainText('This file has not been added.')
  await expectEngine(page, levels({}, -3))
  const chooser = page.waitForEvent('filechooser')
  await configLine(page, 1).getByRole('button', { name: 'Choose file' }).click()
  await (await chooser).setFiles(room)
  await expectEngine(page, levels({}, -9), levels({}, -15))

  await waitForSession(page, (s) => s.config.state.files.length === 2)
  await relaunch(page)
  await gotoEqualizer(page)
  await expectEngine(page, levels({}, -9), levels({}, -15))
})

test('a config for several devices asks for one', async ({ page }) => {
  await openEqualizer(page)
  await pasteConfig(page, 'Device: Speakers\nPreamp: -3 dB\nDevice: Headphones\nPreamp: -9 dB\nDevice: all\nPreamp: -1 dB\n')
  await expect(page.getByText('This config has settings for 2 devices. Choose yours.')).toBeVisible()
  await expectEngine(page, levels({}, -1))
  await page.getByRole('combobox', { name: 'Device' }).selectOption('Headphones')
  await expectEngine(page, levels({}, -10))
  await expect(configLine(page, 2)).toContainText('For another device.')
})

test('typed text is applied after a pause, and copying gives back exactly what is there', async ({ page }) => {
  await openEqualizer(page)
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write'])
  const text = 'Preamp: -3 dB   # really\r\n\r\n\tnot a command\r\n'
  await pickConfig(page, [textFile('config.txt', text)])
  await page.getByRole('button', { name: 'Edit text' }).click()
  await page.getByRole('button', { name: 'Copy text' }).click()
  await expect(page.getByRole('button', { name: 'Copied' })).toBeVisible()
  // Clipboards turn CRLF into LF and back, so only the words and spaces are compared.
  const copied = await page.evaluate(() => navigator.clipboard.readText())
  expect(copied.replaceAll('\r\n', '\n')).toBe(text.replaceAll('\r\n', '\n'))

  // A text field turns every line break into `\n`. The file keeps its own.
  const field = page.getByLabel('Config text')
  await field.press('ControlOrMeta+Home')
  await field.pressSequentially('# hi\n')
  await expect.poll(async () => (await storedTexts(page))[0]).toBe(`# hi\r\n${text}`)

  await field.fill('Preamp: -8 dB')
  await expectEngine(page, levels({}, -8))
  await expect(field).toBeVisible()
  await field.pressSequentially('\nPreamp: -1 dB')
  await page.getByRole('button', { name: 'Show lines' }).click()
  await expect(page.locator('[data-eq-line]')).toHaveCount(2)
  await expectEngine(page, levels({}, -9))
})

test('a config survives a reload, saved or not', async ({ page }) => {
  await openEqualizer(page)
  await pasteConfig(page, 'Preamp: -5 dB\n')
  await waitForSession(page, (s) => s.mode === 'config' && s.config.state.files[0]?.text === 'Preamp: -5 dB\n')
  await relaunch(page)
  await gotoEqualizer(page)
  await expect(page.getByRole('tab', { name: 'Config' })).toHaveAttribute('aria-selected', 'true')
  await expectEngine(page, levels({}, -5))

  await page.getByRole('button', { name: 'Save', exact: true }).click()
  await expect(page.getByLabel('Name')).toHaveValue('Pasted config')
  await page.getByLabel('Name').fill('HD 600')
  await page.getByRole('dialog').getByRole('button', { name: 'Save', exact: true }).click()
  await expect(presetSelect(page).locator('option:checked')).toHaveText('HD 600')

  // Saved, so starting over asks nothing, and it can be opened again.
  await page.getByRole('button', { name: 'New', exact: true }).click()
  await expect(presetSelect(page).locator('option:checked')).toHaveText('No config')
  await expectEngine(page, levels({}))
  await relaunch(page)
  await gotoEqualizer(page)
  await presetSelect(page).selectOption({ label: 'HD 600' })
  await expectEngine(page, levels({}, -5))
})

test('an update brings the presets of the old equalizer along', async ({ page }) => {
  await enableDebugHud(page)
  await bootSongLibrary(page, EQ_SONG)
  // What version 1.13 left behind: an imported curve that was saved, and then lowered by another dB.
  const old = {
    id: 'user_1',
    name: 'My headphones',
    isBuiltin: false,
    mode: 'graphic',
    preampDb: -3,
    filters: [{ type: 'peaking', frequency: 1000, gain: -2, q: 1, enabled: true }],
    graphicEqCurves: [[{ frequency: 20, gainDb: -2 }, { frequency: 20000, gainDb: -2 }]],
  }
  const rows = [
    { key: 'eq_user_preset_user_1', value: old },
    { key: 'current_eq_state', value: { ...old, preampDb: -4 } },
    { key: 'active_eq_preset', value: 'user_1' },
  ]
  await page.evaluate(async (put) => {
    const db: IDBDatabase = await new Promise((res, rej) => {
      const req = indexedDB.open('mmdrome')
      req.onsuccess = () => res(req.result)
      req.onerror = () => rej(req.error)
    })
    await new Promise<void>((res, rej) => {
      const write = db.transaction('userSettings', 'readwrite')
      write.objectStore('userSettings').delete('eq_session')
      for (const row of put) write.objectStore('userSettings').put(row)
      write.oncomplete = () => res()
      write.onerror = () => rej(write.error)
    })
    db.close()
  }, rows)

  await relaunch(page)
  await gotoEqualizer(page)
  await expect(presetSelect(page).locator('option:checked')).toHaveText('My headphones')
  await expect(page.getByText('Edited', { exact: true })).toBeVisible()
  await expectEngine(page, levels({}, -6))
  await page.getByRole('button', { name: 'Reset', exact: true }).click()
  await expectEngine(page, levels({}, -5))
  // An older version still finds its settings.
  expect(await readPersistedSetting(page, 'current_eq_state')).toEqual(rows[1].value)
})
