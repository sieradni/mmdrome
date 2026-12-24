// Pins how picked files become one config, and how their bytes become text.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { configFromFiles, decodeText, withFiles, withFileText } from '../src/lib/eq/eqFiles'
import { NO_CONFIG } from '../src/lib/eq/eqModel'

const file = (name: string, text = 'Preamp: -3 dB') => ({ name, text })
const names = (files: { name: string }[]) => files.map((f) => f.name)

test('one file is the config and gives it its name', () => {
  const { config, unused } = configFromFiles([file('HD 560 S ParametricEQ.txt')])
  assert.deepEqual([config.name, config.id, names(config.files), unused], [
    'HD 560 S ParametricEQ',
    '',
    ['HD 560 S ParametricEQ.txt'],
    [],
  ])
})

test('a config comes before what it includes, in whatever order they were picked', () => {
  const picked = [
    file('curve.txt'),
    file('Config.txt', 'Include: headphones\\hd560s.txt\r\n# Include: old.txt'),
    file('hd560s.txt', 'Include: curve.txt'),
    file('old.txt'),
  ]
  const { config, unused } = configFromFiles(picked)
  assert.equal(config.name, 'Config')
  assert.deepEqual(names(config.files), ['Config.txt', 'hd560s.txt', 'curve.txt'])
  assert.deepEqual(unused, ['old.txt'])
})

test('without a config.txt the file that includes others is the config', () => {
  const { config } = configFromFiles([file('other.txt'), file('b.txt'), file('main.txt', 'Include: b.txt')])
  assert.deepEqual(names(config.files), ['main.txt', 'b.txt'])
})

test('files that include each other still make a config', () => {
  const { config } = configFromFiles([file('a.txt', 'Include: b.txt'), file('b.txt', 'Include: a.txt\nInclude: b.txt')])
  assert.deepEqual(names(config.files), ['a.txt', 'b.txt'])
})

test('a changed text leaves the other files as they are, and starts a config when there is none', () => {
  const { config } = configFromFiles([file('a.txt', 'Include: b.txt'), file('b.txt')])
  const changed = withFileText(config, 1, 'Preamp: 0 dB')
  assert.equal(changed.files[0], config.files[0])
  assert.equal(changed.files[1].text, 'Preamp: 0 dB')
  assert.equal(config.files[1].text, 'Preamp: -3 dB')
  assert.deepEqual(withFileText(NO_CONFIG, 0, 'x').files, [file('config.txt', 'x')])
})

test('a file added for a missing include is found, whatever it is called', () => {
  const { config } = configFromFiles([file('a.txt', 'Include: eq\\b.txt')])
  assert.deepEqual(names(withFiles(config, [file('B.txt')], 'b.txt').files), ['a.txt', 'B.txt'])
  assert.deepEqual(names(withFiles(config, [file('b (1).txt'), file('c.txt')], 'b.txt').files), ['a.txt', 'b.txt', 'c.txt'])
  assert.deepEqual(names(withFiles(config, [file('b.txt'), file('a.txt')], 'b.txt').files), ['a.txt', 'b.txt'])
})

test('text is read in the encodings Windows programs write', () => {
  const text = 'Device: Kopfhörer'
  const utf16 = (littleEndian: boolean) => {
    const view = new DataView(new ArrayBuffer(2 + 2 * text.length))
    ;`\uFEFF${text}`.split('').forEach((c, i) => view.setUint16(2 * i, c.charCodeAt(0), littleEndian))
    return new Uint8Array(view.buffer)
  }
  assert.equal(decodeText(new TextEncoder().encode(text)), text)
  assert.equal(decodeText(new TextEncoder().encode(`\uFEFF${text}`)), text)
  assert.equal(decodeText(Uint8Array.from(text, (c) => c.charCodeAt(0))), text)
  assert.equal(decodeText(utf16(true)), text)
  assert.equal(decodeText(utf16(false)), text)
  assert.equal(decodeText(new Uint8Array()), '')
})
