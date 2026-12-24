import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { injectBuild } from '../scripts/swManifest.mjs'

/**
 * Runs the REAL public/sw.js against an in-memory Cache Storage. The browser
 * half (registration, claim, a real update) is tests/e2e/serviceworker.spec.ts.
 */

const ORIGIN = 'https://host.test'
const SCOPE = `${ORIGIN}/mmdrome/`
const FILES = ['index.html', 'soundtouch-processor.js', 'assets/index-new.js']
const ENTRY = 'assets/index-new.js'

type Net = (url: string) => Response | Promise<Response>

function bare(url: string): string {
  return url.split('?')[0]
}

class FakeCache {
  entries = new Map<string, Response>()
  async match(url: string, options: { ignoreSearch?: boolean } = {}): Promise<Response | undefined> {
    const key = options.ignoreSearch ? bare(url) : url
    return this.entries.get(key)?.clone()
  }
  async put(url: string, response: Response): Promise<void> {
    this.entries.set(url, response)
  }
}

function boot(net: Net, existing: Record<string, Record<string, string>> = {}, version = 'new') {
  const store = new Map<string, FakeCache>()
  for (const [name, entries] of Object.entries(existing)) {
    const cache = new FakeCache()
    for (const [url, body] of Object.entries(entries)) cache.entries.set(url, new Response(body))
    store.set(name, cache)
  }
  const caches = {
    keys: async () => [...store.keys()],
    delete: async (name: string) => store.delete(name),
    open: async (name: string) => {
      if (!store.has(name)) store.set(name, new FakeCache())
      return store.get(name)!
    },
  }
  const requests: string[] = []
  const handlers = new Map<string, (event: unknown) => void>()
  const timers: Array<() => void> = []
  let skipped = false
  const self = {
    location: { href: `${SCOPE}sw.js`, origin: ORIGIN },
    addEventListener: (type: string, fn: (event: unknown) => void) => handlers.set(type, fn),
    skipWaiting: async () => { skipped = true },
    clients: { claim: async () => {} },
  }
  runInNewContext(injectBuild(readFileSync('public/sw.js', 'utf8'), { version, entry: ENTRY, files: FILES }), {
    self,
    caches,
    URL,
    Request,
    Response,
    fetch: async (request: Request | { url: string }) => {
      requests.push(request.url)
      return net(request.url)
    },
    setTimeout: (fn: () => void) => timers.push(fn),
    clearTimeout: () => {},
  })
  async function lifecycle(type: 'install' | 'activate'): Promise<void> {
    let work: Promise<unknown> = Promise.resolve()
    handlers.get(type)!({ waitUntil: (p: Promise<unknown>) => { work = p } })
    await work
  }
  function request(path: string, mode = 'cors', method = 'GET'): Promise<Response> | null {
    let answer: Promise<Response> | null = null
    const url = new URL(path, SCOPE).href
    handlers.get('fetch')!({ request: { url, mode, method }, respondWith: (p: Promise<Response>) => { answer = p } })
    return answer
  }
  return {
    lifecycle,
    request,
    requests,
    cacheNames: () => [...store.keys()],
    cache: (name: string) => store.get(name),
    skipped: () => skipped,
    /** Let every pending network timeout elapse. */
    expire: () => timers.splice(0).forEach((fn) => fn()),
  }
}

const online: Net = (url) =>
  new Response(url.endsWith('index.html') || url.endsWith('/mmdrome/') ? `net <script src="/mmdrome/${ENTRY}">` : `net ${bare(url)}`)
const offline: Net = () => { throw new TypeError('Failed to fetch') }
const hung: Net = () => new Promise<Response>(() => {})

test('an update never deletes a cache that is not an app shell', async () => {
  const sw = boot(online, {
    'mmdrome-v1': {},
    'mmdrome-preload-cache': {},
    'mmdrome-offline-v1': {},
    'mmdrome-offline-art-v1': {},
    'another-app-on-this-origin': {},
  })
  await sw.lifecycle('install')
  await sw.lifecycle('activate')
  for (const kept of ['mmdrome-preload-cache', 'mmdrome-offline-v1', 'mmdrome-offline-art-v1', 'another-app-on-this-origin']) {
    assert.ok(sw.cacheNames().includes(kept), `${kept} must survive`)
  }
})

test('activation keeps the current shell and the one it replaces, and drops older ones', async () => {
  const sw = boot(online, { 'mmdrome-v1': {}, 'mmdrome-shell-a': {}, 'mmdrome-shell-b': {} })
  await sw.lifecycle('install')
  await sw.lifecycle('activate')
  assert.deepEqual(sw.cacheNames(), ['mmdrome-shell-b', 'mmdrome-shell-new'])
})

test('install stores the whole shell and only then takes over', async () => {
  const sw = boot(online)
  await sw.lifecycle('install')
  assert.deepEqual([...sw.cache('mmdrome-shell-new')!.entries.keys()], FILES.map((f) => SCOPE + f))
  assert.equal(sw.skipped(), true)
})

test('an incomplete download installs nothing', async () => {
  const sw = boot((url) => (url.endsWith('index-new.js') ? new Response('gone', { status: 404 }) : online(url)))
  await assert.rejects(sw.lifecycle('install'), /404/)
  assert.deepEqual(sw.cacheNames(), [])
  assert.equal(sw.skipped(), false)
})

test('a page from another build is refused rather than cached with these scripts', async () => {
  const sw = boot((url) => (url.endsWith('index.html') ? new Response('<script src="/mmdrome/assets/index-old.js">') : online(url)))
  await assert.rejects(sw.lifecycle('install'), /another build/)
  assert.deepEqual(sw.cacheNames(), [])
})

test('unchanged hashed files are copied from the previous shell instead of downloaded', async () => {
  const sw = boot(online, { 'mmdrome-shell-a': { [SCOPE + ENTRY]: 'same bytes' } })
  await sw.lifecycle('install')
  assert.ok(!sw.requests.includes(SCOPE + ENTRY))
  assert.equal(await (await sw.cache('mmdrome-shell-new')!.match(SCOPE + ENTRY))!.text(), 'same bytes')
})

const INSTALLED = {
  'mmdrome-shell-new': {
    [`${SCOPE}index.html`]: 'cached page',
    [`${SCOPE}soundtouch-processor.js`]: 'cached worklet',
    [SCOPE + ENTRY]: 'cached entry',
  },
}

test('an online start shows the server\'s page', async () => {
  const sw = boot(online, INSTALLED)
  assert.match(await (await sw.request('./', 'navigate')!).text(), /^net/)
})

test('offline, the app page opens from the shell, query string included', async () => {
  const sw = boot(offline, INSTALLED)
  assert.equal(await (await sw.request('./', 'navigate')!).text(), 'cached page')
  assert.equal(await (await sw.request('./?debug', 'navigate')!).text(), 'cached page')
  assert.equal(await (await sw.request('index.html', 'navigate')!).text(), 'cached page')
})

test('a server that never answers, or answers 5xx, does not block the start', async () => {
  const stuck = boot(hung, INSTALLED)
  const answer = stuck.request('./', 'navigate')!
  await new Promise((resolve) => setImmediate(resolve))
  stuck.expire()
  assert.equal(await (await answer).text(), 'cached page')

  const broken = boot(() => new Response('bad gateway', { status: 502 }), INSTALLED)
  assert.equal(await (await broken.request('./', 'navigate')!).text(), 'cached page')
})

test('with no shell installed the network answer is passed through, errors included', async () => {
  const sw = boot(() => new Response('bad gateway', { status: 502 }))
  assert.equal((await sw.request('./', 'navigate')!).status, 502)
  await assert.rejects(boot(offline).request('./', 'navigate')!)
})

test('hashed assets come from the cache first, including the previous build\'s', async () => {
  const sw = boot(offline, { 'mmdrome-shell-old': { [`${SCOPE}assets/lazy-old.js`]: 'old chunk' }, ...INSTALLED })
  assert.equal(await (await sw.request(ENTRY)!).text(), 'cached entry')
  assert.equal(await (await sw.request('assets/lazy-old.js')!).text(), 'old chunk')
  assert.deepEqual(sw.requests, [])
})

test('an asset fetched on demand is kept, a failed one is not', async () => {
  const sw = boot((url) => (url.includes('missing') ? new Response('', { status: 404 }) : online(url)), INSTALLED)
  await sw.request('assets/font.woff2')!
  await sw.request('assets/missing.js')!
  await new Promise((resolve) => setImmediate(resolve))
  const kept = [...sw.cache('mmdrome-shell-new')!.entries.keys()]
  assert.ok(kept.includes(`${SCOPE}assets/font.woff2`))
  assert.ok(!kept.includes(`${SCOPE}assets/missing.js`))
})

test('the audio worklet loads offline despite its cache-busting query', async () => {
  const sw = boot(offline, INSTALLED)
  assert.equal(await (await sw.request('soundtouch-processor.js?v=1')!).text(), 'cached worklet')
})

test('everything that is not the app shell goes straight to the network', () => {
  const sw = boot(online, INSTALLED)
  assert.equal(sw.request('/rest/stream.view?id=1'), null)
  assert.equal(sw.request('/dav/music/a.flac'), null)
  assert.equal(sw.request('sidestore/apps.json'), null)
  assert.equal(sw.request('sidestore/', 'navigate'), null)
  assert.equal(sw.request('https://music.test/rest/getCoverArt.view'), null)
  assert.equal(sw.request('./', 'navigate', 'POST'), null)
})
