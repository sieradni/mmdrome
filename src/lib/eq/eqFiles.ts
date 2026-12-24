/** The files of a config: read from the disk, put together, and changed. */

import { readApoLine } from './apoLine'
import { findFile, splitLines } from './apoProgram'
import { CONFIG_FILE_NAME, type ConfigPreset } from './eqModel'
import type { EqFile } from './eqTypes'

/** The same config with another text in one of its files. */
export function withFileText(config: ConfigPreset, index: number, text: string): ConfigPreset {
  if (!config.files.length) return { ...config, files: [{ name: CONFIG_FILE_NAME, text }] }
  return { ...config, files: config.files.map((f, i) => (i === index ? { ...f, text } : f)) }
}

/**
 * Add picked files to a config that asks for `wanted`, which is one of them,
 * whatever its name on the disk. It takes the place of one that cannot be read.
 */
export function withFiles(config: ConfigPreset, picked: EqFile[], wanted: string): ConfigPreset {
  const found = findFile(picked, wanted) >= 0
  const added = found ? picked : picked.map((f, i) => (i ? f : { ...f, name: wanted }))
  const old = findFile(config.files, wanted)
  const files = config.files.map((f, i) => (i && i === old ? added[findFile(added, wanted)] : f))
  return { ...config, files: [...files, ...added.filter((f) => findFile(files, f.name) < 0)] }
}

/** UTF-16 starts with a mark. */
function utf16Of([first, second]: Uint8Array): string | null {
  if (first === 0xff && second === 0xfe) return 'utf-16le'
  return first === 0xfe && second === 0xff ? 'utf-16be' : null
}

/** The text of a file: UTF-8, or what Windows programs write instead. */
export function decodeText(bytes: Uint8Array): string {
  const utf16 = utf16Of(bytes)
  if (utf16) return new TextDecoder(utf16).decode(bytes)
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    return new TextDecoder('windows-1252').decode(bytes)
  }
}

const MAX_TEXT_BYTES = 1_000_000
const MAX_SOUND_BYTES = 8_000_000

/** No config or impulse response is larger. Told before the bytes are read. */
export const isTooLarge = (bytes: number) => bytes > MAX_SOUND_BYTES

/** A picked file, or null when it is too large for a config. */
export function readFile(name: string, bytes: Uint8Array<ArrayBuffer>): EqFile | null {
  // Every sound file has zeros in its first bytes, and only text in UTF-16 has any.
  const isText = !!utf16Of(bytes) || !bytes.subarray(0, 1000).includes(0)
  if (!isText) return isTooLarge(bytes.length) ? null : { name, text: '', audio: bytes }
  return bytes.length > MAX_TEXT_BYTES ? null : { name, text: decodeText(bytes) }
}

/** The files a file opens, as far as they are here. Those on lines that are off count: they can be switched on. */
function openedBy(files: EqFile[], index: number): number[] {
  const others = files.map((_, i) => i).filter((i) => i !== index)
  return splitLines(files[index].text).flatMap((text) => {
    const { command } = readApoLine(text)
    // Which one this is turns out when the config runs.
    if (command?.kind === 'calculated' && ['Include', 'Convolution'].includes(command.name)) return others
    if (command?.kind !== 'include' && command?.kind !== 'convolution') return []
    const found = findFile(files, command.path)
    return others.includes(found) ? [found] : []
  })
}

const withoutEnding = (name: string) => name.replace(/\.[^.]+$/, '')

/**
 * The config that files picked together make. It starts with the text that no
 * other one opens. Files it never reaches are named in `unused`.
 */
export function configFromFiles(picked: EqFile[]): { config: ConfigPreset; unused: string[] } {
  const texts = picked.map((_, i) => i).filter((i) => !picked[i].audio)
  // Impulse responses alone are a config as well: one that uses them.
  if (!texts.length) {
    const text = picked.map(({ name }) => `Convolution: ${name}\n`).join('')
    const { config } = configFromFiles([{ name: CONFIG_FILE_NAME, text }, ...picked])
    return { config: { ...config, name: withoutEnding(picked[0].name) }, unused: [] }
  }

  const opened = picked.map((_, i) => openedBy(picked, i))
  const roots = texts.filter((i) => !opened.some((list) => list.includes(i)))
  const starts = roots.length ? roots : texts
  const first =
    starts.find((i) => picked[i].name.toLowerCase() === CONFIG_FILE_NAME) ??
    starts.find((i) => opened[i].length) ??
    starts[0]

  const reached = new Set([first])
  // A set also visits what is added to it on the way.
  for (const index of reached) for (const next of opened[index]) reached.add(next)
  return {
    config: {
      id: '',
      name: withoutEnding(picked[first].name),
      mode: 'config',
      files: [...reached].map((i) => picked[i]),
    },
    unused: picked.filter((_, i) => !reached.has(i)).map((f) => f.name),
  }
}
