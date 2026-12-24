/**
 * Fills the service worker's build manifest: which files make up the offline
 * shell, and a version derived from their CONTENT, so a new build always
 * installs a new shell and an identical build never does.
 *
 * The selection and the substitution are pure (tests/swManifest.test.ts);
 * `serviceWorkerManifest()` is the Vite plugin that runs them over `dist`.
 */
import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

/** Unhashed files the app needs to start and play. */
const STATIC_FILES = ['index.html', 'manifest.webmanifest', 'icon-192.png', 'soundtouch-processor.js', 'eq-processor.js']

/** The default typeface (`appearance.ts`). Every other face is cached the
 *  first time it is actually displayed. */
const DEFAULT_FONT = /^space-grotesk-latin-wght-normal-.*\.woff2$/

/** Kept out of the shell: the largest dependency, useful only while talking to
 *  a WebDAV server. Its chunks are recognised by what they contain, because
 *  the bundler names them after files inside the package. */
const ONLINE_ONLY = '/node_modules/taglib-wasm/'

const MARKER = /^const BUILD = \{[^\n]*\}$/m

/** @param {Record<string, { type: string, moduleIds?: string[] }>} bundle
 *  @returns {string[]} names inside `assets/` */
export function onlineOnlyChunks(bundle) {
  return Object.entries(bundle)
    .filter(([, output]) => output.moduleIds?.some((id) => id.replace(/\\/g, '/').includes(ONLINE_ONLY)))
    .map(([file]) => file.replace(/^assets\//, ''))
}

/**
 * Every script and stylesheet the app can run without a server.
 * @param {string[]} assets file names inside `assets/`
 * @param {string[]} [excluded]
 */
export function selectShellFiles(assets, excluded = []) {
  const code = assets.filter((name) => /\.(js|css)$/.test(name) && !excluded.includes(name))
  const font = assets.filter((name) => DEFAULT_FONT.test(name))
  if (font.length !== 1) throw new Error(`service worker: expected one default font file, found ${font.length}`)
  return [...STATIC_FILES, ...[...code, ...font].sort().map((name) => `assets/${name}`)]
}

/** The page's own module script, used to prove index.html is from this build.
 *  @param {string} html */
export function entryScript(html) {
  const entry = /<script[^>]*\bsrc="[^"]*?(assets\/[^"]+\.js)"/.exec(html)?.[1]
  if (!entry) throw new Error('service worker: index.html has no entry script')
  return entry
}

/** @param {string} source @param {{ version: string, entry: string, files: string[] }} build */
export function injectBuild(source, build) {
  if (!MARKER.test(source)) throw new Error('service worker: the BUILD line is missing from sw.js')
  return source.replace(MARKER, () => `const BUILD = ${JSON.stringify(build)}`)
}

/**
 * The shell files a deployed site fails to serve. The worker installs all of
 * them or nothing, so any entry here means the site does not work offline.
 * @param {string} base the site's URL, ending in a slash
 * @param {(url: string) => Promise<{ ok: boolean, text(): Promise<string> }>} get
 * @returns {Promise<string[]>}
 */
export async function missingShellFiles(base, get) {
  const worker = await get(new URL('sw.js', base).href)
  if (!worker.ok) return ['sw.js']
  const line = MARKER.exec(await worker.text())?.[0]
  const files = line ? JSON.parse(line.slice('const BUILD = '.length)).files : []
  if (files.length === 0) return ['sw.js']
  const served = await Promise.all(files.map(async (/** @type {string} */ file) => (await get(new URL(file, base).href)).ok))
  return files.filter((/** @type {string} */ _, /** @type {number} */ i) => !served[i])
}

/** @param {string} outDir @param {string[]} [excluded] */
export function writeServiceWorker(outDir, excluded) {
  const worker = join(outDir, 'sw.js')
  const source = readFileSync(worker, 'utf8')
  const files = selectShellFiles(readdirSync(join(outDir, 'assets')), excluded)
  const hash = createHash('sha256').update(source)
  for (const file of files) hash.update(file).update(readFileSync(join(outDir, file)))
  const entry = entryScript(readFileSync(join(outDir, 'index.html'), 'utf8'))
  writeFileSync(worker, injectBuild(source, { version: hash.digest('hex').slice(0, 12), entry, files }))
}

/** @returns {import('vite').Plugin} */
export function serviceWorkerManifest() {
  let outDir = 'dist'
  let failed = false
  /** @type {string[]} */
  let excluded = []
  return {
    name: 'mmdrome:service-worker-manifest',
    apply: 'build',
    configResolved(config) {
      outDir = resolve(config.root, config.build.outDir)
    },
    buildEnd(error) {
      failed = Boolean(error)
    },
    generateBundle(_options, bundle) {
      excluded = onlineOnlyChunks(bundle)
      if (excluded.length === 0) this.error('service worker: no tag library chunk found to leave out of the shell')
    },
    // After the public directory (sw.js itself) has been copied.
    closeBundle() {
      if (failed || !existsSync(join(outDir, 'sw.js'))) return
      writeServiceWorker(outDir, excluded)
    },
  }
}
