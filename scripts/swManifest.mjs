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

const MARKER = /^const BUILD = \{[^\n]*\}$/m

/**
 * Every script and stylesheet, minus the tag library: it is the largest chunk
 * and only useful while talking to a WebDAV server.
 * @param {string[]} assets file names inside `assets/`
 */
export function selectShellFiles(assets) {
  const code = assets.filter((name) => /\.(js|css)$/.test(name) && !name.startsWith('taglib'))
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

/** @param {string} outDir */
export function writeServiceWorker(outDir) {
  const worker = join(outDir, 'sw.js')
  const source = readFileSync(worker, 'utf8')
  const files = selectShellFiles(readdirSync(join(outDir, 'assets')))
  const hash = createHash('sha256').update(source)
  for (const file of files) hash.update(file).update(readFileSync(join(outDir, file)))
  const entry = entryScript(readFileSync(join(outDir, 'index.html'), 'utf8'))
  writeFileSync(worker, injectBuild(source, { version: hash.digest('hex').slice(0, 12), entry, files }))
}

/** @returns {import('vite').Plugin} */
export function serviceWorkerManifest() {
  let outDir = 'dist'
  let failed = false
  return {
    name: 'mmdrome:service-worker-manifest',
    apply: 'build',
    configResolved(config) {
      outDir = resolve(config.root, config.build.outDir)
    },
    buildEnd(error) {
      failed = Boolean(error)
    },
    // After the public directory (sw.js itself) has been copied.
    closeBundle() {
      if (failed || !existsSync(join(outDir, 'sw.js'))) return
      writeServiceWorker(outDir)
    },
  }
}
