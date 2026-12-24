import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { entryScript, injectBuild, missingShellFiles, onlineOnlyChunks, selectShellFiles } from '../scripts/swManifest.mjs'

const ASSETS = [
  'App-B3.js',
  'App-CR.css',
  'index-DQ.js',
  'index-Dv.css',
  'taglib-web-Cg.wasm',
  'taglib-wrapper-XD.js',
  'fira-code-latin-400-normal-DG.woff2',
  'space-grotesk-latin-ext-wght-normal-D9.woff2',
  'space-grotesk-latin-wght-normal-Bh.woff2',
]

test('the shell is every script and stylesheet plus the default font, without the tag library', () => {
  const files = selectShellFiles(ASSETS, ['taglib-wrapper-XD.js'])
  for (const needed of ['index.html', 'manifest.webmanifest', 'soundtouch-processor.js', 'eq-processor.js']) {
    assert.ok(files.includes(needed), needed)
  }
  assert.deepEqual(
    files.filter((f) => f.startsWith('assets/')),
    [
      'assets/App-B3.js',
      'assets/App-CR.css',
      'assets/index-DQ.js',
      'assets/index-Dv.css',
      'assets/space-grotesk-latin-wght-normal-Bh.woff2',
    ],
  )
})

test('chunks of the tag library are recognised by content, whatever the bundler named them', () => {
  assert.deepEqual(
    onlineOnlyChunks({
      'assets/index.browser-R3.js': { type: 'chunk', moduleIds: ['C:\\app\\node_modules\\taglib-wasm\\dist\\index.browser.js'] },
      'assets/App-B3.js': { type: 'chunk', moduleIds: ['/app/src/App.svelte'] },
      'assets/App-CR.css': { type: 'asset' },
    }),
    ['index.browser-R3.js'],
  )
})

test('a build whose default font was renamed fails instead of shipping an unstyled offline shell', () => {
  assert.throws(() => selectShellFiles(ASSETS.filter((name) => !name.includes('latin-wght'))), /default font/)
})

test('the entry script is read from the built page, whatever the base path', () => {
  assert.equal(entryScript('<script type="module" crossorigin src="/mmdrome/assets/index-DQ.js"></script>'), 'assets/index-DQ.js')
  assert.equal(entryScript('<script type="module" crossorigin src="./assets/index-DQ.js"></script>'), 'assets/index-DQ.js')
  assert.throws(() => entryScript('<html></html>'), /entry script/)
})

test('the real worker source carries exactly one replaceable build line', () => {
  const source = readFileSync('public/sw.js', 'utf8')
  const build = { version: 'abc', entry: 'assets/$&.js', files: ['index.html'] }
  const out = injectBuild(source, build)
  assert.ok(out.includes(`const BUILD = ${JSON.stringify(build)}`))
  assert.ok(!out.includes("version: 'dev'"))
  assert.throws(() => injectBuild('self.x = 1', build), /BUILD line/)
})

test('a deployed site is checked for every file its offline shell installs', async () => {
  const worker = injectBuild(readFileSync('public/sw.js', 'utf8'), { version: 'abc', entry: 'assets/a.js', files: ['index.html', 'assets/__b.js'] })
  const site = (absent: string[]) => async (url: string) => ({
    ok: !absent.some((file) => url.endsWith(file)),
    text: async () => worker,
  })
  assert.deepEqual(await missingShellFiles('https://host/app/', site([])), [])
  // GitHub Pages under Jekyll: a leading underscore is a 404 (1.13.0).
  assert.deepEqual(await missingShellFiles('https://host/app/', site(['__b.js'])), ['assets/__b.js'])
  assert.deepEqual(await missingShellFiles('https://host/app/', site(['sw.js'])), ['sw.js'])
  const unbuilt = async () => ({ ok: true, text: async () => readFileSync('public/sw.js', 'utf8').replace(/^const BUILD.*$/m, '') })
  assert.deepEqual(await missingShellFiles('https://host/app/', unbuilt), ['sw.js'], 'an unreadable list is never a pass')
})
