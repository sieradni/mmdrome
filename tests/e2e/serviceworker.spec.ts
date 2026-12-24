import { test, expect, type Page } from '@playwright/test'
import { createServer, type Server } from 'node:http'
import { existsSync, readFileSync } from 'node:fs'
import { extname, join } from 'node:path'
import type { AddressInfo } from 'node:net'

/**
 * The real worker, in a real browser, from the built bundle. main.ts does not
 * register it on `localhost`, so the app is opened on a `*.localhost` name:
 * Chromium resolves those to loopback and treats them as a secure context.
 *
 * The server is this spec's own because the failures under test are the
 * server's: gone, or accepting connections and never answering.
 */

const TYPES: Record<string, string> = {
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.html': 'text/html',
  '.wasm': 'application/wasm',
  '.png': 'image/png',
  '.webmanifest': 'application/manifest+json',
  '.woff2': 'font/woff2',
}

interface AppHost {
  url: string
  mode: 'up' | 'down' | 'hung'
  /** Rewrites the build version inside sw.js: what a browser sees of a release. */
  release: string | null
  close(): Promise<void>
}

async function serveDist(): Promise<AppHost> {
  const server: Server = createServer((req, res) => {
    if (host.mode === 'hung') return
    if (host.mode === 'down') { req.socket.destroy(); return }
    const path = new URL(req.url!, 'http://x').pathname.replace(/^\/mmdrome\//, '') || 'index.html'
    const file = join('dist', path)
    if (path.includes('..') || !existsSync(file)) { res.writeHead(404).end(); return }
    let body = readFileSync(file)
    if (path === 'sw.js' && host.release) {
      body = Buffer.from(body.toString('utf8').replace(/"version":"[^"]*"/, `"version":"${host.release}"`))
    }
    res.writeHead(200, { 'content-type': TYPES[extname(path)] ?? 'application/octet-stream', 'cache-control': 'no-cache' }).end(body)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const host: AppHost = {
    url: `http://app.localhost:${(server.address() as AddressInfo).port}/mmdrome/`,
    mode: 'up',
    release: null,
    close: () => new Promise((resolve) => { server.closeAllConnections(); server.close(() => resolve()) }),
  }
  return host
}

let host: AppHost
test.beforeEach(async () => { host = await serveDist() })
test.afterEach(async () => { await host.close() })

async function firstVisit(page: Page): Promise<void> {
  await page.goto(host.url)
  await expect(page.locator('[data-app-ready]')).toBeAttached({ timeout: 15_000 })
  await page.evaluate(() => navigator.serviceWorker.ready)
}

const cacheNames = (page: Page) => page.evaluate(() => caches.keys())

test('one online visit is enough to open the app with the server gone', async ({ page }) => {
  await firstVisit(page)
  host.mode = 'down'
  await page.reload()
  await expect(page.locator('[data-app-ready]')).toBeAttached({ timeout: 15_000 })
  await expect(page.getByRole('navigation').getByRole('button', { name: 'Albums' })).toBeVisible()
})

test('a server that accepts the connection and never answers does not hold the start', async ({ page }) => {
  await firstVisit(page)
  host.mode = 'hung'
  await page.reload({ timeout: 10_000 })
  await expect(page.locator('[data-app-ready]')).toBeAttached({ timeout: 15_000 })
})

test('a new release replaces the shell and leaves downloads alone', async ({ page }) => {
  await firstVisit(page)
  await page.evaluate(async () => {
    for (const name of ['mmdrome-offline-v1', 'mmdrome-offline-art-v1', 'mmdrome-preload-cache']) {
      await (await caches.open(name)).put('/__offline/navidrome-s1', new Response('bytes'))
    }
  })
  const [before] = (await cacheNames(page)).filter((name) => name.startsWith('mmdrome-shell-'))

  host.release = 'next'
  const updated = page.evaluate(() => new Promise<void>((resolve) => {
    navigator.serviceWorker.addEventListener('controllerchange', () => resolve(), { once: true })
  }))
  await page.evaluate(async () => { await (await navigator.serviceWorker.getRegistration())!.update() })
  await updated

  const names = await cacheNames(page)
  // The replaced shell stays for pages still running the old build.
  expect(names).toEqual(expect.arrayContaining([before, 'mmdrome-shell-next']))
  expect(names).toEqual(expect.arrayContaining(['mmdrome-offline-v1', 'mmdrome-offline-art-v1', 'mmdrome-preload-cache']))
  const stored = await page.evaluate(async () => (await (await caches.open('mmdrome-offline-v1')).match('/__offline/navidrome-s1'))?.text())
  expect(stored).toBe('bytes')
})
