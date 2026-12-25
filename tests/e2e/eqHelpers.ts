import { expect, type Locator, type Page } from '@playwright/test'
import { bootSongLibrary } from './thumbflowHelpers'
import { openSettingsSection } from './libraryHarness'

// Shared harness for the equalizer specs: one song, the ways into the
// Equalizer, and what the ENGINE holds (the app's own diagnostic dump, which
// measures the response that is really played). A spec that compares it with
// what the screen shows asserts what the equalizer exists for: the curve you
// see is the sound you hear.

export const EQ_SONG = [
  {
    id: 'eq1',
    title: 'EQ Probe',
    artist: 'Artist A',
    album: 'Album X',
    duration: 180,
    track: 1,
    year: 2024,
    genre: 'Test',
    suffix: 'mp3',
    bitRate: 320,
    size: 8000000,
    starred: 'false',
    created: '2024-01-01T00:00:00Z',
    albumId: 'eqal',
    path: 'Music/Album X/EQ Probe.mp3',
  },
]

/** A config as AutoEq writes it, with one filter switched off by hand. */
export const AUTOEQ = `Preamp: -6.2 dB
Filter 1: ON PK Fc 105 Hz Gain -2.4 dB Q 0.70
Filter 2: ON LSC Fc 105 Hz Gain 6.5 dB Q 0.71
Filter 3: ON PK Fc 2110 Hz Gain 3.9 dB Q 1.44
# Filter 4: ON PK Fc 8000 Hz Gain -9 dB Q 2
`

/** The HUD's Copy dump is the app's own engine readout; enabling the HUD before
 *  boot makes it available without touching the audio path. */
export async function enableDebugHud(page: Page): Promise<void> {
  await page.addInitScript(() => localStorage.setItem('mmdrome:debugHud', '1'))
}

export const presetSelect = (page: Page): Locator => page.locator('[data-eq-preset-select]')

/** Navigate to the Equalizer from an already-booted library (also used after
 *  a reload, where the mock routes and IndexedDB are still in place). It plays
 *  the song, so there is a web audio graph. */
export async function gotoEqualizer(page: Page): Promise<void> {
  await expect(page.locator('[data-track-id]').first()).toBeVisible({ timeout: 20_000 })
  await page.locator('[data-track-id]').first().click()
  // The mini bar is the container that opens Now Playing; the Options entry
  // lives there (the mini bar itself only carries transport buttons). Click
  // its artwork corner so no nested transport button swallows the click.
  const miniBar = page.getByTestId('mini-player')
  await expect(miniBar).toContainText('EQ Probe', { timeout: 20_000 })
  await miniBar.click({ position: { x: 8, y: 8 } })
  const options = page.getByRole('button', { name: 'Options', exact: true })
  await expect(options).toBeEnabled({ timeout: 20_000 })
  await options.click()
  await page.getByRole('button', { name: 'Equalizer' }).click()
  await expect(presetSelect(page)).toBeVisible()
}

/** The Equalizer with a song playing and the engine readable. */
export async function openEqualizer(page: Page): Promise<void> {
  await enableDebugHud(page)
  await bootSongLibrary(page, EQ_SONG)
  await gotoEqualizer(page)
}

/** Settings → Playback → Equalizer: the entry that needs NO loaded track, so it
 *  is also the one that opens an EQ with no web audio graph behind it. */
export async function openEqualizerFromSettings(page: Page): Promise<void> {
  await openSettingsSection(page, 'playback')
  await page.getByRole('button', { name: 'Open Equalizer' }).click()
  await expect(presetSelect(page)).toBeVisible()
}

/** Reads one `userSettings` row straight out of IndexedDB. */
export async function readPersistedSetting(page: Page, key: string): Promise<unknown> {
  return page.evaluate(async (settingKey) => {
    const db: IDBDatabase = await new Promise((res, rej) => {
      const req = indexedDB.open('mmdrome')
      req.onsuccess = () => res(req.result)
      req.onerror = () => rej(req.error)
    })
    const value = await new Promise<unknown>((res) => {
      const req = db.transaction('userSettings', 'readonly').objectStore('userSettings').get(settingKey)
      req.onsuccess = () => res((req.result as { value?: unknown } | undefined)?.value)
      req.onerror = () => res(undefined)
    })
    db.close()
    return value
  }, key)
}

/**
 * Waits until a stored row is readable with the expected value.
 *
 * Persistence is fire-and-forget by design (the store calls `setSetting`, whose
 * Dexie commit is asynchronous), so a reload issued in the same instant as a
 * change can beat the commit — that window is a kill, not a restore, and the
 * app cannot close it. Once the row is visible the contract the specs assert
 * begins: a relaunch must restore that value. Without this wait the CI run of
 * 2026-10-27 read a default because the reload landed first.
 */
export async function waitForPersistedSetting(page: Page, key: string, matches: (value: unknown) => boolean): Promise<void> {
  await expect.poll(async () => matches(await readPersistedSetting(page, key)), { timeout: 5_000, message: `the row "${key}"` }).toBe(true)
}

interface StoredSession {
  mode: string
  bands: { base: { id: string }; state: { gains: number[] } }
  config: { base: { id: string }; state: { files: { name: string; text: string }[] } }
}

/** The texts of the config's files as the app keeps them. */
export async function storedTexts(page: Page): Promise<string[]> {
  const session = (await readPersistedSetting(page, 'eq_session')) as StoredSession | undefined
  return session?.config.state.files.map((f) => f.text) ?? []
}

export async function waitForSession(page: Page, matches: (session: StoredSession) => boolean): Promise<void> {
  await waitForPersistedSetting(page, 'eq_session', (value) => !!value && matches(value as StoredSession))
}

export async function relaunch(page: Page): Promise<void> {
  await page.reload({ waitUntil: 'networkidle' })
  await expect(page.locator('[data-app-ready]')).toBeAttached({ timeout: 15_000 })
}

/** What every band's knob says, from 31 Hz to 16 kHz. */
export async function bandGains(page: Page): Promise<number[]> {
  return page.locator('[data-eq-band]').evaluateAll((els) => els.map((el) => Number(el.getAttribute('aria-valuenow'))))
}

export interface EngineEq {
  on: boolean
  /** dB at the ten band frequencies. */
  left: number[]
  right: number[]
}

const FLAT: EngineEq = { on: false, left: Array(10).fill(0), right: Array(10).fill(0) }

/** The response the engine plays, from the app's Copy dump (captured at copy time). */
export async function readEngineEq(page: Page): Promise<EngineEq> {
  const eq = await page.evaluate(() => {
    const w = window as unknown as { __debugHudText?: string }
    w.__debugHudText = undefined
    const copy = [...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Copy')
    if (!copy) throw new Error('DebugHud Copy button missing — call enableDebugHud before boot')
    copy.click()
    return w.__debugHudText ? (JSON.parse(w.__debugHudText).engineDebug?.eq as unknown) : null
  })
  if (!eq) throw new Error('the dump carried no equalizer (no web audio graph yet)')
  return { ...FLAT, ...(eq as Partial<EngineEq>) }
}

/** Waits for the engine to play these levels on both sides, or on each side.
 *  It gets there one crossfade after the screen. */
export async function expectEngine(page: Page, left: number[], right = left): Promise<void> {
  const near = (levels: number[], wanted: number[]) => levels.every((db, i) => Math.abs(db - wanted[i]) <= 0.1)
  let last: EngineEq = FLAT
  await expect
    .poll(
      async () => {
        last = await readEngineEq(page)
        return near(last.left, left) && near(last.right, right)
      },
      { timeout: 5_000, message: `the engine plays ${left}` }
    )
    .toBe(true)
    .catch((err) => {
      throw new Error(`the engine plays ${JSON.stringify(last)}, wanted ${left} | ${right}`, { cause: err })
    })
}

/** Open the Config tab and put a text in with a real paste. */
export async function pasteConfig(page: Page, text: string): Promise<void> {
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write'])
  await page.getByRole('tab', { name: 'Config' }).click()
  await page.evaluate((t) => navigator.clipboard.writeText(t), text)
  await page.getByLabel('Config text').focus()
  await page.keyboard.press('ControlOrMeta+V')
}

/** A row of the config, by the number of its line from 1. */
export const configLine = (page: Page, line: number): Locator => page.locator(`[data-eq-line="${line - 1}"]`)

/** Press, move and let go, in steps like a hand. */
export async function dragBy(page: Page, target: Locator, dx: number, dy: number): Promise<void> {
  const box = (await target.boundingBox())!
  const [x, y] = [box.x + box.width / 2, box.y + box.height / 2]
  await page.mouse.move(x, y)
  await page.mouse.down()
  await page.mouse.move(x + dx, y + dy, { steps: 8 })
  await page.mouse.up()
}
