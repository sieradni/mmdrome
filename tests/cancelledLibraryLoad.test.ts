// A library load the user cancels must leave the saved library alone (A25). It
// holds only the pages fetched so far; saved, it becomes "the library" of every
// start without a connection, and the other downloads vanish from the lists.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { db } from '../src/lib/db'
import { connectNavidrome } from '../src/lib/syncEngine'

const saves: unknown[] = []
const proto = Object.getPrototypeOf(db.songLibraryCache)
proto.put = async (row: unknown) => { saves.push(row) }
proto.get = async (key: string) =>
  ({ navidromeUrl: 'https://srv.example', navidromeUser: 'u', navidromePassword: 'p' } as Record<string, string>)[key]
    && { key, value: ({ navidromeUrl: 'https://srv.example', navidromeUser: 'u', navidromePassword: 'p' } as Record<string, string>)[key] }

let pages = 0
globalThis.fetch = (async (input: string | URL | Request) => {
  const url = new URL(String(input instanceof Request ? input.url : input))
  const ok = (body: object) =>
    new Response(JSON.stringify({ 'subsonic-response': { status: 'ok', version: '1.16.1', serverVersion: '0.60.0', ...body } }))
  if (!url.pathname.includes('search3')) return ok({ scanStatus: { scanning: false, lastScan: 'now' } })
  pages++
  const count = pages <= 2 ? Number(url.searchParams.get('songCount')) : 0
  return ok({
    searchResult3: {
      song: Array.from({ length: count }, (_, i) => ({
        id: `p${pages}-${i}`, title: 'T', artist: 'A', album: 'Al', duration: 100, suffix: 'mp3',
      })),
    },
  })
}) as typeof fetch

test('a cancelled load is not saved as the library', async () => {
  const result = await connectNavidrome(true, { isCancelled: () => pages >= 1 })
  assert.ok(pages >= 1, 'the load had started')
  assert.deepEqual(result.songs, [])
  assert.equal(saves.length, 0)
})

test('a completed load is saved', async () => {
  pages = 0
  const result = await connectNavidrome(true)
  assert.ok(result.songs.length > 0)
  assert.equal(saves.length, 1)
})
