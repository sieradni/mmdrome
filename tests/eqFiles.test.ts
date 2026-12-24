// Pins how picked files become one config, and how their bytes become text.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { configFromFiles, decodeText, readFile, withFiles, withFileText } from '../src/lib/eq/eqFiles'
import { NO_CONFIG } from '../src/lib/eq/eqModel'
import { wavFile } from './wavFile'

const file = (name: string, text = 'Preamp: -3 dB') => ({ name, text })
const sound = (name: string) => ({ name, text: '', audio: wavFile([[1]]) })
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
    file('Config.txt', 'Include: headphones\\hd560s.txt\r\n# Include: night.txt\r\n# see old.txt'),
    file('hd560s.txt', 'Include: curve.txt\nConvolution: room.wav'),
    file('old.txt'),
    // Its line is off and can be switched on.
    file('night.txt'),
    sound('Room.wav'),
  ]
  const { config, unused } = configFromFiles(picked)
  assert.equal(config.name, 'Config')
  assert.deepEqual(names(config.files), ['Config.txt', 'hd560s.txt', 'night.txt', 'curve.txt', 'Room.wav'])
  assert.deepEqual(unused, ['old.txt'])
})

test('a file whose name is calculated can be any of them', () => {
  const picked = [file('b.txt'), file('main.txt', 'Eval: n = "b"\nInclude: `n`.txt'), sound('c.wav')]
  const { config, unused } = configFromFiles(picked)
  assert.deepEqual([names(config.files), unused], [['main.txt', 'b.txt', 'c.wav'], []])
})

test('impulse responses alone become a config that uses them', () => {
  const picked = [sound('HD 560S 44100Hz.wav'), sound('HD 560S 48000Hz.wav')]
  const { config, unused } = configFromFiles(picked)
  assert.deepEqual([config.name, unused], ['HD 560S 44100Hz', []])
  assert.equal(config.files[0].text, 'Convolution: HD 560S 44100Hz.wav\nConvolution: HD 560S 48000Hz.wav\n')
  assert.deepEqual(config.files.slice(1), picked)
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

test('a file that cannot be read is replaced where it stands, but never the config itself', () => {
  const flac = { ...sound('room.wav'), audio: new TextEncoder().encode('fLaC') }
  const { config } = configFromFiles([file('a.txt', 'Convolution: room.wav\nInclude: b.txt'), flac, file('b.txt')])
  const { files } = withFiles(config, [sound('export.wav')], 'room.wav')
  assert.deepEqual(names(files), ['a.txt', 'room.wav', 'b.txt'])
  assert.deepEqual(files[1].audio, wavFile([[1]]))
  assert.equal(withFiles(config, [sound('x.wav')], 'a.txt').files[0], config.files[0])
})

test('a picked file is a sound file or text, whatever its name', () => {
  const wav = wavFile([[1]])
  assert.deepEqual(readFile('room.txt', wav), { name: 'room.txt', text: '', audio: wav })
  assert.equal(readFile('a.txt', new TextEncoder().encode('Preamp: 0 dB'))?.audio, undefined)
  const utf16 = Uint8Array.of(0xff, 0xfe, 0x41, 0)
  assert.deepEqual(readFile('a.txt', utf16), { name: 'a.txt', text: 'A' })
  assert.equal(readFile('log.txt', new Uint8Array(1_000_001).fill(65)), null)
  assert.notEqual(readFile('room.wav', new Uint8Array(1_000_001)), null)
  assert.equal(readFile('song.wav', new Uint8Array(8_000_001)), null)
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
