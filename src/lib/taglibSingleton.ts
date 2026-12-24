import type { TagLib } from 'taglib-wasm'

let loading: Promise<TagLib> | null = null

/**
 * The tag library, loaded by the first file read or write. It is a large
 * WebAssembly download that only WebDAV work needs, so nothing may request it
 * at boot. A failed load (no connection) is forgotten, so the next caller
 * tries again instead of inheriting the failure for the whole session.
 */
export function getTagLib(): Promise<TagLib> {
  loading ??= import('taglib-wasm')
    .then(({ TagLib }) => TagLib.initialize())
    .catch((err: unknown) => {
      loading = null
      throw err
    })
  return loading
}
