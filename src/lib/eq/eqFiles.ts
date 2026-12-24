/** The files of a config: read from the disk, put together, and changed. */

import { readApoLine } from './apoLine'
import { findIncluded, splitLines } from './apoProgram'
import { CONFIG_FILE_NAME, type ConfigPreset } from './eqModel'
import type { EqFile } from './eqTypes'

/** The same config with another text in one of its files. */
export function withFileText(config: ConfigPreset, index: number, text: string): ConfigPreset {
  if (!config.files.length) return { ...config, files: [{ name: CONFIG_FILE_NAME, text }] }
  return { ...config, files: config.files.map((f, i) => (i === index ? { ...f, text } : f)) }
}

/** Add picked files to a config that asks for `wanted`, which is one of them, whatever its name on the disk. */
export function withFiles(config: ConfigPreset, picked: EqFile[], wanted: string): ConfigPreset {
  const found = findIncluded(picked, wanted) >= 0
  const added = found ? picked : picked.map((f, i) => (i ? f : { ...f, name: wanted }))
  return { ...config, files: [...config.files, ...added.filter((f) => findIncluded(config.files, f.name) < 0)] }
}

/** The text of a file: UTF-8, or what Windows programs write instead. */
export function decodeText(bytes: Uint8Array): string {
  const [first, second] = bytes
  if (first === 0xff && second === 0xfe) return new TextDecoder('utf-16le').decode(bytes)
  if (first === 0xfe && second === 0xff) return new TextDecoder('utf-16be').decode(bytes)
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    return new TextDecoder('windows-1252').decode(bytes)
  }
}

/** The files a file includes, as far as they are here. */
function includedBy(files: EqFile[], index: number): number[] {
  return splitLines(files[index].text).flatMap((text) => {
    const { state, command } = readApoLine(text)
    if (state !== 'on' || command?.kind !== 'include') return []
    const found = findIncluded(files, command.path)
    return found < 0 || found === index ? [] : [found]
  })
}

/**
 * The config that files picked together make. It starts with the file that no
 * other one includes. Files it never reaches are named in `unused`.
 */
export function configFromFiles(picked: EqFile[]): { config: ConfigPreset; unused: string[] } {
  const includes = picked.map((_, i) => includedBy(picked, i))
  const roots = picked.map((_, i) => i).filter((i) => !includes.some((list) => list.includes(i)))
  const starts = roots.length ? roots : picked.map((_, i) => i)
  const first =
    starts.find((i) => picked[i].name.toLowerCase() === CONFIG_FILE_NAME) ??
    starts.find((i) => includes[i].length) ??
    starts[0]

  const reached = new Set([first])
  // A set also visits what is added to it on the way.
  for (const index of reached) for (const next of includes[index]) reached.add(next)
  return {
    config: {
      id: '',
      name: picked[first].name.replace(/\.[^.]+$/, ''),
      mode: 'config',
      files: [...reached].map((i) => picked[i]),
    },
    unused: picked.filter((_, i) => !reached.has(i)).map((f) => f.name),
  }
}
