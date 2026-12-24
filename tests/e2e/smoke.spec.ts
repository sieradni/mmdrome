import { test, expect } from '@playwright/test'
import { bootApp } from './boot'

// Boots the production bundle (served by the webServer in playwright.config.ts)
// and asserts the app mounts and finishes its async init with no console
// errors and no uncaught exceptions. Complements the Node suites: they run
// source ESM (where a module-eval cycle throws a TDZ ReferenceError), while
// this exercises the bundled output (where such a cycle resolves to
// `undefined` and only fails at runtime).

test('app mounts and boots with no console errors', async ({ page }) => {
  // The header search input renders as soon as the Svelte shell is mounted —
  // an early signal that the bundle evaluated — checked before the async boot
  // chain (initStores → initEqStore → playbackManager.init)
  // finishes, which `data-app-ready` marks. Icon-only search since the UI
  // finalization: the label lives on aria-label, not placeholder text.
  await bootApp(page, {
    beforeReady: async () => {
      await expect(page.locator('input[aria-label^="Fuzzy search"]')).toBeVisible()
    },
  })
})

test('boot does not download the tag library', async ({ page }) => {
  const requested: string[] = []
  page.on('request', (request) => requested.push(request.url()))
  await bootApp(page)
  // Proves the listener saw this boot's assets, so the empty list below means something.
  expect(requested.some((url) => /assets\/App-.*\.js/.test(url))).toBe(true)
  expect(requested.filter((url) => /taglib|\.wasm/.test(url))).toEqual([])
})
