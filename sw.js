/**
 * mmdrome service worker: the OFFLINE APP SHELL, and nothing else.
 *
 * It caches the files this build consists of so the app opens with no
 * connection. Library data, audio, cover art and API calls never pass through
 * it — those have their own owners (IndexedDB, the preload cache, downloads,
 * the browser's HTTP cache).
 *
 * Three rules, each pinned by tests/serviceWorker.test.ts and, against the
 * real browser, tests/e2e/serviceworker.spec.ts:
 *
 *  1. ONLY SHELL CACHES ARE EVER DELETED. The cleanup used to keep an
 *     allowlist and delete the rest, so a bucket the list did not know about
 *     (offline downloads, `mmdrome-offline-v1`) would have been wiped by the
 *     first worker update after it shipped — along with every other app's
 *     caches on a shared origin such as github.io.
 *  2. A SHELL IS ATOMIC. It is installed complete or not at all, under a name
 *     derived from its content, so offline never serves an index.html whose
 *     hashed scripts are missing.
 *  3. ONE PREVIOUS SHELL SURVIVES. A page opened before an update still
 *     lazy-loads the old build's chunks, which the host no longer has.
 */

/* The build replaces this line (scripts/swManifest.mjs). The unbuilt worker is
   inert: main.ts never registers one on a development host. */
const BUILD = {"version":"f6baa63411b4","entry":"assets/index-BL7j1jzU.js","files":["index.html","manifest.webmanifest","icon-192.png","soundtouch-processor.js","eq-processor.js","assets/App-CRtmdhW7.css","assets/App-PnU_of03.js","assets/__vite-browser-external-BRyEmtFe.js","assets/index-BL7j1jzU.js","assets/index-IsYR9fHA.css","assets/nativePlugin-Im-IsT2r.js","assets/playbackManager-DoN-fs_p.js","assets/rolldown-runtime-Bh1tDfsg.js","assets/secureStore-CLJAnPJk.js","assets/space-grotesk-latin-wght-normal-BhU9QXUp.woff2"]}

const SHELL_PREFIX = 'mmdrome-shell-'
/** The single unversioned shell bucket used before 2026-12-23. */
const LEGACY_SHELL = 'mmdrome-v1'
const SHELL_CACHE = SHELL_PREFIX + BUILD.version

/** How long an online start may wait for the server before the installed copy
 *  is shown. A dead-but-connected network never rejects on its own. */
const NETWORK_TIMEOUT_MS = 3000

const SCOPE = new URL('./', self.location.href)
const INDEX_URL = new URL('index.html', SCOPE).href
const ASSET_PREFIX = new URL('assets/', SCOPE).pathname
const SHELL_PATHS = new Set(BUILD.files.map((file) => new URL(file, SCOPE).pathname))

const MATCH = { ignoreVary: true }

function isShellCache(name) {
  return name === LEGACY_SHELL || name.startsWith(SHELL_PREFIX)
}

/** Look a file up in the shell caches only: this build's, then newest first.
 *  Only caches that exist are opened, because opening one creates it. */
async function matchShell(url, options = MATCH) {
  const names = (await caches.keys()).filter(isShellCache).reverse()
  names.sort((a, b) => Number(b === SHELL_CACHE) - Number(a === SHELL_CACHE))
  for (const name of names) {
    const hit = await (await caches.open(name)).match(url, options)
    if (hit) return hit
  }
  return undefined
}

async function fetchShellFile(file) {
  const url = new URL(file, SCOPE)
  const hashed = url.pathname.startsWith(ASSET_PREFIX)
  // A hashed file is immutable, so an older shell's copy is this one.
  const reusable = hashed ? await matchShell(url.href) : undefined
  if (reusable) return reusable
  const response = await fetch(new Request(url.href, { cache: hashed ? 'default' : 'reload' }))
  if (!response.ok) throw new Error(`${file}: HTTP ${response.status}`)
  if (url.href === INDEX_URL && BUILD.entry) {
    // A CDN can publish the worker before the page. Caching that older page
    // would pair it with scripts this shell does not hold.
    const html = await response.clone().text()
    if (!html.includes(BUILD.entry)) throw new Error('index.html belongs to another build')
  }
  return response
}

async function installShell() {
  const files = await Promise.all(BUILD.files.map(async (file) => [file, await fetchShellFile(file)]))
  const cache = await caches.open(SHELL_CACHE)
  try {
    await Promise.all(files.map(([file, response]) => cache.put(new URL(file, SCOPE).href, response)))
  } catch (err) {
    await caches.delete(SHELL_CACHE)
    throw err
  }
}

/** `caches.keys()` answers in creation order, so the last other shell is the
 *  build this one replaces. */
async function pruneShells() {
  const others = (await caches.keys()).filter((name) => isShellCache(name) && name !== SHELL_CACHE)
  await Promise.all(others.slice(0, -1).map((name) => caches.delete(name)))
}

/** The network's answer, or the installed copy once the network has failed or
 *  taken too long. With nothing installed the network is all there is. */
async function networkFirst(request, fallbackUrl, options) {
  const network = fetch(request)
  network.catch(() => {})
  let timer
  const timeout = new Promise((resolve) => {
    timer = setTimeout(resolve, NETWORK_TIMEOUT_MS)
  })
  try {
    const response = await Promise.race([network, timeout])
    if (response && response.status < 500) return response
  } catch {
    // Unreachable: the installed copy below.
  } finally {
    clearTimeout(timer)
  }
  return (await matchShell(fallbackUrl, options)) ?? network
}

/** Hashed build output never changes, so the first copy is the answer. */
async function assetFirst(request) {
  const hit = await matchShell(request.url)
  if (hit) return hit
  const response = await fetch(request)
  if (response.status === 200) {
    const copy = response.clone()
    void caches.open(SHELL_CACHE).then((cache) => cache.put(request.url, copy)).catch(() => {})
  }
  return response
}

self.addEventListener('install', (event) => {
  event.waitUntil(installShell().then(() => self.skipWaiting()))
})

self.addEventListener('activate', (event) => {
  event.waitUntil(pruneShells().then(() => self.clients.claim()))
})

self.addEventListener('fetch', (event) => {
  const { request } = event
  if (request.method !== 'GET') return
  const url = new URL(request.url)
  if (url.origin !== self.location.origin) return

  if (request.mode === 'navigate') {
    // Only the app's own page: anything else on this origin (a server behind
    // the same proxy, the published SideStore manifest) is not ours.
    if (url.pathname === SCOPE.pathname || url.href.split(/[?#]/)[0] === INDEX_URL) {
      event.respondWith(networkFirst(request, INDEX_URL, MATCH))
    }
    return
  }
  if (url.pathname.startsWith(ASSET_PREFIX)) {
    event.respondWith(assetFirst(request))
    return
  }
  // Unhashed shell files (worklets, manifest, icon). The worklets carry a
  // `?v=` cache-bust, which the installed copy does not.
  if (SHELL_PATHS.has(url.pathname)) {
    event.respondWith(networkFirst(request, url.href, { ignoreVary: true, ignoreSearch: true }))
  }
})
