// TODO 6.7/6.10/6.11/6.12 lifecycle harness — tests the scanner/WebDAV/Dexie
// glue that was previously [not test-pinned]. The harness injects mock
// implementations of `buildWebdavFileIndexDetailed` and `readFileMetadata` via
// `__setScannerDeps`, provides in-memory Dexie stubs so the scanner's
// persistence layer works in Node (no IndexedDB), and resets ALL scanner
// module state between tests so ordering can never mask a regression.
//
// Pure-core logic (scoring, fingerprinting, mtime) is pinned by
// `metadataCore.test.ts`; this suite covers the async state-machine glue.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { get } from 'svelte/store'
import {
  library,
  metadataCache,
  metadataScanState,
  settings,
  updateMetadata,
} from '../src/stores/appState'
import type { Track } from '../src/stores/appState'
import { db } from '../src/lib/db'
import type { FileMetadata } from '../src/lib/metadataReader'
import type { WebdavFileEntry, FileTagCacheEntry } from '../src/lib/db'
import {
  __setScannerDeps,
  __resetScannerDeps,
  __resetScannerState,
  refreshIndex,
  ensureTagProbe,
  cancelTagProbeIfActive,
  scanAll,
  setWebdavCredentials,
  cancelScan,
  wipeMetadataForRelink,
  resetMetadataAndRelink,
  tagProbeState,
  refreshSearchMetadata,
  listUnresolvedMatches,
  searchWebdavFiles,
  bindTrackToFile,
  unbindTrack,
} from '../src/lib/metadataScanner'

// ── Helpers ─────────────────────────────────────────────────────────────────

function track(over: Partial<Track> = {}): Track {
  return {
    trackId: 't1',
    title: 'Song',
    artist: 'Artist',
    album: 'Album',
    duration: 200,
    fileType: 'flac',
    size: 12345,
    trackNumber: 1,
    ...over,
  }
}

function entry(over: Partial<WebdavFileEntry> = {}): WebdavFileEntry {
  return {
    path: '/dav/files/user/Song.flac',
    filename: 'Song.flac',
    size: 12345,
    lastModified: 'Mon, 01 Jan 2024 00:00:00 GMT',
    ...over,
  }
}

function fileMeta(over: Partial<FileMetadata> = {}): FileMetadata {
  return {
    rating: 0,
    loved: false,
    title: 'Song',
    artist: 'Artist',
    album: 'Album',
    trackNumber: 1,
    ...over,
  }
}

// ── Mock state ──────────────────────────────────────────────────────────────

let mockEntries: WebdavFileEntry[] = []
let mockComplete = true
let mockMeta: Record<string, FileMetadata> = {}
let buildCallCount = 0
let readCallCount = 0
/** When set, the mock PROPFIND blocks until `releaseBuild` runs — used to hold
 *  a probe genuinely mid-flight while a credential swap lands. */
let buildGate: Promise<void> | null = null
let releaseBuild: (() => void) | null = null
/** When set, the mock file read blocks until `releaseRead` runs — used to hold
 *  a manual re-read mid-fetch so a dismissal can land while it is in flight. */
let readGate: Promise<void> | null = null
let releaseRead: (() => void) | null = null
/** When set, the mock PROPFIND rejects — used to pin the reset's behavior when
 *  the re-link scan cannot even build the index (wipe already happened). */
let buildFails = false

function setupMocks() {
  buildCallCount = 0
  readCallCount = 0
  mockEntries = []
  mockComplete = true
  mockMeta = {}
  buildGate = null
  releaseBuild = null
  readGate = null
  releaseRead = null
  buildFails = false
  __setScannerDeps({
    buildIndex: async () => {
      buildCallCount++
      const gate = buildGate
      if (gate) await gate
      if (buildFails) throw new Error('mock PROPFIND failure')
      return { entries: mockEntries, complete: mockComplete }
    },
    readFile: async (_baseUrl: string, filePath: string, _user: string, _token: string, _fileType: string) => {
      readCallCount++
      const gate = readGate
      if (gate) await gate
      const meta = mockMeta[filePath]
      if (!meta) throw new Error(`No mock metadata for ${filePath}`)
      return meta
    },
  })
}

function teardown() {
  __resetScannerDeps()
  __resetScannerState()
  for (const m of Object.values(memStores)) m.clear()
  library.set([])
  metadataCache.set(new Map())
  metadataScanState.set({ status: 'idle', progress: { scanned: 0, total: 0, failed: 0, notFound: 0, missing: 0, duplicateMatches: 0 } })
}

function initWebdav() {
  settings.set({ webdavUrl: 'http://test.com', webdavUser: 'user', webdavToken: 'token' })
  setWebdavCredentials('http://test.com', 'user', 'token')
}

// ── Dexie stubs (Node has no IndexedDB) ────────────────────────────────────
// F3: all tables on a Dexie instance share ONE prototype. Patch the
// prototype methods once and dispatch on `this.name` for table-specific
// behavior. In-memory Maps back the reads/writes so the scanner's
// persistence round-trips work.

type MemEntry = Record<string, unknown>
const memStores: Record<string, Map<string, MemEntry>> = {
  webdavFileIndex: new Map(),
  webdavFileTags: new Map(),
  localMetadata: new Map(),
  playQueue: new Map(),
  songLibraryCache: new Map(),
  userSettings: new Map(),
}

// Each table's primary-key FIELD (not its name) — localMetadata rows carry
// `trackId`, not an `id`, so the original entry?.id check silently dropped
// every metadata write and made the wipe/persistence assertions vacuous.
const KEY_OF: Record<string, string> = {
  localMetadata: 'trackId',
  webdavFileIndex: 'id',
  webdavFileTags: 'id',
  playQueue: 'id',
  songLibraryCache: 'id',
  userSettings: 'key',
}

// Patch Dexie table prototype methods once (all tables share the prototype).
const tableProto = Object.getPrototypeOf(db.webdavFileIndex)

tableProto.get = async function (this: { name: string }, key: string) {
  return memStores[this.name]?.get(key) ?? undefined
}

tableProto.put = async function (this: { name: string }, entry: MemEntry) {
  const store = memStores[this.name]
  const keyOf = KEY_OF[this.name]
  const key = keyOf ? entry?.[keyOf] : entry?.id
  if (store && key != null) store.set(String(key), { ...entry })
}

tableProto.bulkPut = async function (this: { name: string }, items: MemEntry[]) {
  const store = memStores[this.name]
  const keyOf = KEY_OF[this.name]
  if (!store || !keyOf) return
  for (const item of items) {
    if (item?.[keyOf] != null) store.set(String(item[keyOf]), { ...item })
  }
}

tableProto.delete = async function (this: { name: string }, key: string) {
  memStores[this.name]?.delete(String(key))
}

tableProto.clear = async function (this: { name: string }) {
  memStores[this.name]?.clear()
}

tableProto.update = async function (this: { name: string }, key: string, changes: Record<string, unknown>) {
  const store = memStores[this.name]
  const entry = store?.get(String(key))
  if (entry) Object.assign(entry, changes)
}

tableProto.toArray = async function (this: { name: string }) {
  const store = memStores[this.name]
  return store ? [...store.values()] : []
}

tableProto.bulkDelete = async function (this: { name: string }, ids: string[]) {
  const store = memStores[this.name]
  if (store) for (const id of ids) store.delete(String(id))
}

tableProto.where = function (this: { name: string }, field: string) {
  const store = memStores[this.name]
  return {
    equals: (value: unknown) => ({
      toArray: async () => {
        if (!store) return []
        return [...store.values()].filter((e) => e[field] === value)
      },
      delete: async () => {
        if (!store) return
        for (const [k, v] of store) {
          if (v[field] === value) store.delete(k)
        }
      },
      count: async () => {
        if (!store) return 0
        return [...store.values()].filter((e) => e[field] === value).length
      },
    }),
  }
}

// ── Tests ───────────────────────────────────────────────────────────────────

test('overlapping ensureTagProbe() calls deduplicate (same generation)', async () => {
  setupMocks()
  initWebdav()
  library.set([track()])

  const p1 = ensureTagProbe()
  const p2 = ensureTagProbe()

  // Second call chains onto the first — different reference, same underlying probe
  assert.notEqual(p1, p2, 'chained promise, not reference-equal')

  const [r1, r2] = await Promise.all([p1, p2])
  assert.ok(r1 instanceof Set, 'first call resolves')
  assert.ok(r2 instanceof Set, 'second call resolves')

  // The one underlying probe builds the index exactly once — the second call
  // must not start a competing PROPFIND.
  assert.equal(buildCallCount, 1, 'single underlying probe, single build')

  teardown()
})

test('credential swap mid-probe discards the stale build and starts a new probe', async () => {
  setupMocks()
  initWebdav()
  library.set([track()])

  // Hold the first PROPFIND so the probe is genuinely mid-flight when the
  // credential swap lands.
  buildGate = new Promise((resolve) => { releaseBuild = resolve })
  const p1 = ensureTagProbe()
  await Promise.resolve() // let the probe operation start and capture the OLD session
  assert.equal(buildCallCount, 1, 'old-session probe started its build')

  // Swap credentials while the probe is blocked mid-build
  settings.set({ webdavUrl: 'http://new.com', webdavUser: 'user2', webdavToken: 'token2' })
  setWebdavCredentials('http://new.com', 'user2', 'token2')

  // A call after the swap must wait for the stale probe to settle, then start
  // a fresh probe for the new session.
  const p2 = ensureTagProbe()
  assert.notEqual(p1, p2, 'credential swap produces a different promise')

  releaseBuild!()
  await Promise.all([p1, p2])

  // The old-session build was discarded (its session no longer current) and
  // the new session rebuilt the index from scratch.
  assert.equal(buildCallCount, 2, 'stale build discarded, new session rebuilt')

  teardown()
})

test('token-only credential change invalidates live index', async () => {
  setupMocks()
  mockEntries = [entry()]
  initWebdav()

  const ok1 = await refreshIndex()
  assert.equal(ok1, true)
  assert.equal(buildCallCount, 1)

  // Change only the token (same URL + user)
  settings.set({ webdavUrl: 'http://test.com', webdavUser: 'user', webdavToken: 'newtoken' })
  setWebdavCredentials('http://test.com', 'user', 'newtoken')

  const ok2 = await refreshIndex()
  assert.equal(ok2, true)
  assert.equal(buildCallCount, 2, 'token change forces rebuild')

  teardown()
})

test('partial index allows auto-binds with tag verification', async () => {
  setupMocks()
  initWebdav()
  library.set([track()])

  mockEntries = [entry()]
  mockComplete = false // partial!
  mockMeta = {
    '/dav/files/user/Song.flac': fileMeta({ title: 'Song', artist: 'Artist' }),
  }

  await scanAll('force')

  // The probe read the file's tags and auto-bound the unclaimed track.
  const bound = get(metadataCache).get('t1')
  assert.equal(bound?.webdavPath, '/dav/files/user/Song.flac', 'tag-verified auto-bind lands from a partial index')
  assert.equal(bound?.matchSource, undefined, 'auto-bind is not a manual binding')

  teardown()
})

// ── LDM mid-session transitions (A13) ──────────────────────────────────────
// The engage edge aborts an ACTIVE probe (the boot/restore probe and the
// post-scan tail both run while metadataScanState is terminal, so the
// scan-status guard alone misses them); the lift edge does NOT re-probe —
// no make-up backlog exists, the next natural trigger covers it.
test('LDM engage aborts an ACTIVE tag probe mid-flight', async () => {
  setupMocks()
  initWebdav()
  library.set([track()])
  mockEntries = [entry()]
  mockMeta = {
    '/dav/files/user/Song.flac': fileMeta({ title: 'Song', artist: 'Artist' }),
  }

  try {
    // Hold the tag READ so the probe parks mid-flight (past its build and
    // state write, inside the read loop) when the cancel lands. `active`
    // flips true only AFTER the index build completes, so poll for it.
    readGate = new Promise((resolve) => { releaseRead = resolve })
    const p = ensureTagProbe()
    for (let i = 0; i < 50 && !get(tagProbeState).active; i++) await new Promise((r) => setTimeout(r, 0))
    assert.equal(get(tagProbeState).active, true, 'probe is mid-flight')

    cancelTagProbeIfActive()

    // The in-flight read still completes (the gate release), but the probe's
    // generation guard rejects the result — no bind, state reset to idle.
    releaseRead!()
    await p
    assert.equal(get(tagProbeState).active, false, 'probe reported idle after the cancel')
    assert.equal(get(metadataCache).get('t1')?.webdavPath, undefined, 'the aborted probe must not auto-bind')
  } finally {
    teardown()
  }
})

test('LDM lift does NOT re-probe — the next natural trigger does (no make-up)', async () => {
  setupMocks()
  initWebdav()
  library.set([track()])

  try {
    cancelTagProbeIfActive() // the lift edge's only scanner action is nothing
    assert.equal(buildCallCount, 0, 'no probe was started on lift')

    // The next natural trigger (a scan tail / File Matching open) probes again.
    mockEntries = [entry()]
    mockMeta = {
      '/dav/files/user/Song.flac': fileMeta({ title: 'Song', artist: 'Artist' }),
    }
    await ensureTagProbe()
    assert.equal(buildCallCount, 1, 'a natural trigger still probes after LDM')
  } finally {
    teardown()
  }
})

test('probe publishes resolved count for tag auto-binds, reset per run', async () => {
  setupMocks()
  initWebdav()
  library.set([track()])

  mockEntries = [entry()]
  mockComplete = true
  mockMeta = {
    '/dav/files/user/Song.flac': fileMeta({ title: 'Song', artist: 'Artist' }),
  }

  await ensureTagProbe()
  const s1 = get(tagProbeState)
  assert.equal(s1.active, false, 'probe finished')
  assert.equal(s1.resolved, 1, 'the tag-bound track is reported as resolved')
  assert.equal(get(metadataCache).get('t1')?.webdavPath, '/dav/files/user/Song.flac', 'auto-bind landed')

  // A second probe with nothing left unclaimed must not echo the previous
  // run's count — the counter is reset at probe start and only re-published.
  await ensureTagProbe()
  const s2 = get(tagProbeState)
  assert.equal(s2.active, false, 'second probe finished')
  assert.equal(s2.resolved, 0, 'resolved resets to 0 for an empty run')

  teardown()
})

test('inline probe binds are not attributed to the post-scan tail', async () => {
  setupMocks()
  initWebdav()
  library.set([track()])

  mockEntries = [entry()]
  mockComplete = true
  mockMeta = {
    '/dav/files/user/Song.flac': fileMeta({ title: 'Song', artist: 'Artist' }),
  }

  await scanAll('force')

  // The inline probe bound t1 before the drain, so the drain never saw it as
  // unmatched. The drain-start reset zeroes the counter: the status line must
  // never attribute inline binds to the post-scan background probe (which, with
  // nothing left unclaimed, also publishes 0).
  assert.equal(get(tagProbeState).resolved, 0, 'inline binds are not double-counted')
  assert.equal(get(metadataCache).get('t1')?.webdavPath, '/dav/files/user/Song.flac', 'inline auto-bind landed')

  teardown()
})

test('unresolved rows carry a per-row no-match reason from the probe cache', async () => {
  setupMocks()
  initWebdav()
  library.set([track()])

  // Same-size file whose tags were never read → the row must say "not probed",
  // not silently look permanent.
  mockEntries = [entry({ path: '/dav/files/user/Whatever.flac', filename: 'Whatever.flac', size: 12345, tags: undefined })]
  mockComplete = true

  await refreshIndex()
  const result = await listUnresolvedMatches()
  const row = result.rows.find((r) => r.kind === 'no-match')
  assert.ok(row, 'the unclaimed track lists as no-match')
  assert.equal(row.reason, 'not-probed', 'reason derived from missing tag evidence')
  assert.equal(row.candidates.length, 1, 'the size-only file stays a suggestion')

  teardown()
})

test('a probed-but-empty candidate reports no-identity-tags, not not-probed (2026-08-21)', async () => {
  setupMocks()
  initWebdav()
  library.set([track()])

  // The file IS read (probe succeeds) but carries no identity title. The row
  // must not tell the user to rescan — rescanning cannot add identity that
  // the file does not have.
  mockEntries = [entry({ path: '/dav/files/user/Whatever.flac', filename: 'Whatever.flac', size: 12345 })]
  mockComplete = true
  mockMeta = {
    '/dav/files/user/Whatever.flac': fileMeta({ title: undefined, artist: undefined, album: undefined } as Partial<FileMetadata>),
  }

  await scanAll('force')
  const result = await listUnresolvedMatches()
  const row = result.rows.find((r) => r.kind === 'no-match')
  assert.ok(row, 'the unclaimed track lists as no-match')
  assert.equal(row.reason, 'no-identity-tags', 'probed-empty is honest, not "not read yet"')

  teardown()
})

test('hint-gated probing rotates: unhinted files are read even when hints matched (2026-08-21)', async () => {
  setupMocks()
  initWebdav()
  library.set([track()])

  // One size-hinted file whose tags name a DIFFERENT song (never binds, keeps
  // the track unclaimed) plus 600 unhinted files (no size/filename signal).
  // 600 > the 500 sweep-all floor, so the probe runs hint-gated. The old
  // fallback only fired when NO hint matched, so the 600 were abandoned
  // forever; the rotation reads a bounded window of them per scan.
  const ORPHANS = 600
  mockEntries = [
    entry({ path: '/dav/files/user/Hinted.flac', filename: 'Hinted.flac', size: 12345 }),
    ...Array.from({ length: ORPHANS }, (_, i) =>
      entry({ path: `/dav/files/user/Orphan ${String(i).padStart(3, '0')}.flac`, filename: `Orphan ${String(i).padStart(3, '0')}.flac`, size: 999000 + i })),
  ]
  mockComplete = true
  mockMeta = {
    '/dav/files/user/Hinted.flac': fileMeta({ title: 'Different Song', artist: 'Someone Else' }),
    ...Object.fromEntries(
      Array.from({ length: ORPHANS }, (_, i) => [
        `/dav/files/user/Orphan ${String(i).padStart(3, '0')}.flac`,
        fileMeta({ title: `Unrelated ${i}`, artist: 'Various' }),
      ]),
    ),
  }

  await scanAll('modified')
  const firstRunReads = readCallCount
  // 1 hinted + the 100-file unhinted window — NOT all 601, NOT zero.
  assert.ok(firstRunReads >= 100 && firstRunReads < ORPHANS, `bounded unhinted window flows alongside the hinted one (got ${firstRunReads})`)

  // Second scan: probed files left the pool, so the window rotates forward.
  await scanAll('modified')
  assert.ok(readCallCount > firstRunReads, `rotation advances coverage (run1=${firstRunReads}, total=${readCallCount})`)

  // The track was never bound (its candidate contradicts) — the point is
  // coverage progress, not a bind.
  assert.equal(get(metadataCache).get('t1')?.webdavPath, undefined)

  teardown()
})

test('scan-complete line reports the probe-matched count and the no-match WHY breakdown', async () => {
  setupMocks()
  initWebdav()

  // Two tracks: one the probe auto-binds by its tags (secondary matching —
  // it never enters the drain queue), one whose only candidate's tags name a
  // different song (a no-safe-match with a derivable reason).
  library.set([track({ trackId: 't1', title: 'Tagged Song' }), track({ trackId: 't2', title: 'Lost Song' })])
  mockEntries = [
    entry({ path: '/dav/files/user/Tagged.flac', filename: 'Tagged.flac', size: 1 }),
    entry({ path: '/dav/files/user/Wrong.flac', filename: 'Wrong.flac', size: 2 }),
  ]
  mockComplete = true
  mockMeta = {
    '/dav/files/user/Tagged.flac': fileMeta({ title: 'Tagged Song', artist: 'Artist' }),
    '/dav/files/user/Wrong.flac': fileMeta({ title: 'Completely Different', artist: 'Other' }),
  }

  await scanAll('modified')
  const s = get(metadataScanState)
  assert.equal(s.status, 'complete')
  // The probe bound t1 by tags BEFORE the drain; t2 hit the drain and missed.
  assert.equal(s.progress.probeMatched, 1, 'the probe auto-bind is reported as its own outcome')
  assert.equal(s.progress.notFound, 1)
  assert.equal(s.progress.noMatchReasons?.['tags-contradict'], 1, 'the WHY breakdown rides the completion')
  // t1 is really bound — the count is not cosmetic.
  assert.equal(get(metadataCache).get('t1')?.webdavPath, '/dav/files/user/Tagged.flac')
  assert.equal(get(metadataCache).get('t2')?.webdavPath, undefined)

  teardown()
})

test('modified scan re-queues unmatched rows while unprobed files remain, even with stable fingerprints (2026-08-21)', async () => {
  setupMocks()
  initWebdav()

  // An ignored row is excluded from the probe's unclaimed set (probe no-ops,
  // writes nothing), so both fingerprints stay stable across scans — the old
  // gate skipped the drain entirely ("0 scanned / no changes") while the
  // files backing the row were never read.
  library.set([track()])
  updateMetadata({
    trackId: 't1',
    rating: 0,
    loved: false,
    fileType: 'flac',
    syncStatus: 'synced',
    lastModifiedLocally: Date.now(),
    ignored: true,
  })
  mockEntries = [
    entry({ path: '/dav/files/user/A.flac', filename: 'A.flac', size: 1 }),
    entry({ path: '/dav/files/user/B.flac', filename: 'B.flac', size: 2 }),
  ]
  mockComplete = true
  mockMeta = {
    '/dav/files/user/A.flac': fileMeta({ title: 'Unrelated A' }),
    '/dav/files/user/B.flac': fileMeta({ title: 'Unrelated B' }),
  }

  await scanAll('modified')
  const first = get(metadataScanState)
  assert.equal(first.status, 'complete')
  assert.equal(first.progress.total, 1, 'first scan queues the unmatched row')

  await scanAll('modified')
  const second = get(metadataScanState)
  assert.equal(second.status, 'complete')
  assert.equal(second.progress.total, 1, 'second scan still queues the row while files remain unprobed')
  assert.equal(second.progress.scanned, 1, 'not a 0/0 "no changes" short-circuit')

  teardown()
})

test('partial index blocks vanished-path clearing', async () => {
  setupMocks()
  initWebdav()

  const t = track()
  library.set([t])
  updateMetadata({
    trackId: 't1',
    rating: 80,
    loved: true,
    fileType: 'flac',
    syncStatus: 'synced',
    lastModifiedLocally: Date.now(),
    webdavPath: '/dav/files/user/Song.flac',
    webdavLastModified: 'Mon, 01 Jan 2024 00:00:00 GMT',
    webdavBase: 'test.com|user',
  })

  // Partial index that doesn't include the bound path
  mockEntries = [entry({ path: '/dav/files/user/Other.flac', filename: 'Other.flac' })]
  mockComplete = false

  await scanAll('force')

  // Binding should NOT be cleared — path might be in unreadable dir
  const meta = get(metadataCache).get('t1')
  assert.equal(meta?.webdavPath, '/dav/files/user/Song.flac', 'vanished-path guard preserves binding on partial index')

  teardown()
})

test('empty complete index drains existing bindings', async () => {
  setupMocks()
  initWebdav()

  const t = track()
  library.set([t])
  updateMetadata({
    trackId: 't1',
    rating: 80,
    loved: true,
    fileType: 'flac',
    syncStatus: 'synced',
    lastModifiedLocally: Date.now(),
    webdavPath: '/dav/files/user/Song.flac',
    webdavLastModified: 'Mon, 01 Jan 2024 00:00:00 GMT',
    webdavBase: 'test.com|user',
  })

  // Empty but COMPLETE index
  mockEntries = []
  mockComplete = true

  await scanAll('force')

  // Binding should be cleared — path gone from complete index
  const meta = get(metadataCache).get('t1')
  assert.equal(meta?.webdavPath, undefined, 'empty complete index clears vanished binding')
  assert.equal(meta?.rating, 80, 'rating preserved after path clear')

  teardown()
})

test('probe failure does not break scan, TTL allows retry', async () => {
  setupMocks()
  initWebdav()
  library.set([track({ trackId: 't2', title: 'Other' })])

  // File whose read will fail
  mockEntries = [entry({ path: '/dav/files/user/Bad.flac', filename: 'Bad.flac' })]
  mockComplete = true
  mockMeta = {} // no metadata → readFile throws

  await scanAll('force')

  const state = get(metadataScanState)
  assert.equal(state.status, 'complete', 'scan completes despite probe read failure')

  teardown()
})

test('refreshIndex builds index and populates live store', async () => {
  setupMocks()
  mockEntries = [entry()]
  mockComplete = true
  initWebdav()

  const ok = await refreshIndex()
  assert.equal(ok, true)
  assert.equal(buildCallCount, 1, 'buildIndex called once')

  teardown()
})

// ── searchWebdavFiles: keyword-token semantics (searchCore adoption) ────

test('searchWebdavFiles: each token may hit a different field (path OR filename), folding applies', async () => {
  setupMocks()
  mockEntries = [
    entry({ path: '/dav/files/user/Beatles/01 - Hey Jude.flac', filename: '01 - Hey Jude.flac' }),
    entry({ path: '/dav/files/user/Beach Boys/01 - Good Vibrations.flac', filename: '01 - Good Vibrations.flac' }),
  ]
  mockComplete = true
  initWebdav()
  await refreshIndex()

  // Widened semantics: token 1 hits the path, token 2 hits the filename.
  assert.deepEqual(
    searchWebdavFiles('beatles jude', 'flac').map((e) => e.filename),
    ['01 - Hey Jude.flac'],
    'cross-field token hits — the old whole-query substring could never match this',
  )
  // Every token must hit somewhere: 'stones' has no home → no match.
  assert.deepEqual(searchWebdavFiles('beatles stones', 'flac'), [])
  // Folding: punctuation-stripped field vs tokenized query.
  assert.equal(searchWebdavFiles('hey jude', 'flac').length, 1, 'multi-token hits one field')
  // Extension filter still applies.
  assert.deepEqual(searchWebdavFiles('jude', 'mp3'), [])
  // Path-sorted, capped at 50.
  assert.deepEqual(
    searchWebdavFiles('beatles', 'flac').map((e) => e.path),
    ['/dav/files/user/Beatles/01 - Hey Jude.flac'],
  )

  teardown()
})

test('searchWebdavFiles: quoted phrase stays one token; empty/all-symbol query yields nothing', async () => {
  setupMocks()
  mockEntries = [entry({ path: '/dav/files/user/AC-DC/Back In Black.mp3', filename: 'Back In Black.mp3' })]
  mockComplete = true
  initWebdav()
  await refreshIndex()

  assert.deepEqual(searchWebdavFiles('"back in black"', 'mp3').length, 1, 'quoted phrase is one token, contiguous within the filename')
  assert.deepEqual(searchWebdavFiles('"black in back"', 'mp3'), [], 'a phrase must appear contiguously — reversed it does not match')
  assert.deepEqual(searchWebdavFiles('in back', 'mp3').length, 1, 'UNQUOTED tokens are order-free and may split across fields')
  assert.deepEqual(searchWebdavFiles('!!!', 'mp3'), [], 'all-symbol tokens are dropped → empty result, never the whole index')
  assert.deepEqual(searchWebdavFiles('   ', 'mp3'), [], 'whitespace-only query yields nothing')

  teardown()
})

test('force scan skips pending_sync rows — binding and local edits untouched (D4)', async () => {
  setupMocks()
  initWebdav()

  const t = track()
  library.set([t])
  // A row with a pending local edit (rating changed, not yet pushed): the file
  // exists in the index and matches by size, so WITHOUT the D4 skip the drain
  // would re-read it and clobber the edit.
  updateMetadata({
    trackId: 't1',
    rating: 80,
    loved: false,
    fileType: 'flac',
    syncStatus: 'pending_sync',
    lastModifiedLocally: Date.now(),
    webdavPath: '/dav/files/user/Song.flac',
    webdavLastModified: 'Mon, 01 Jan 2024 00:00:00 GMT',
    webdavBase: 'http://test.com|user',
  })
  mockEntries = [entry()]
  mockComplete = true
  mockMeta = {
    '/dav/files/user/Song.flac': fileMeta({ rating: 90, loved: true }),
  }

  await scanAll('force')

  const row = get(metadataCache).get('t1')
  assert.equal(row?.webdavPath, '/dav/files/user/Song.flac', 'binding untouched by scan')
  assert.equal(row?.syncStatus, 'pending_sync', 'pending edit survives a force rescan')
  assert.equal(row?.rating, 80, 'local rating not clobbered by the file tag')
  assert.equal(readCallCount, 0, 'pending row never re-read')
  assert.equal(get(metadataScanState).status, 'complete', 'scan completed')

  teardown()
})

// ── Pending-but-unlinked rows (2026-10-27 field report) ────────────────────
// A row that carries an un-pushed edit and owns NO file must be LINKABLE: its
// binding is the only thing that makes the edit pushable. The D4 skip below
// used to cover every pending row, so Scan could not link one and the user had
// to pick the file by hand.

test('a scan binds a pending row that owns no file and keeps every value of the edit (D4 narrowed)', async () => {
  setupMocks()
  initWebdav()

  const t = track()
  library.set([t])
  // Rated (or hand-unlinked) while nothing was bound: the row is pending with
  // no path — exactly the shape Push reports as `skipped-no-path`.
  updateMetadata({
    trackId: 't1',
    rating: 80,
    loved: true,
    comments: 'kept',
    fileType: 'flac',
    syncStatus: 'pending_sync',
    lastModifiedLocally: 1,
    title: 'Song',
    artist: 'Artist',
  })
  mockEntries = [entry()]
  mockComplete = true
  mockMeta = {
    '/dav/files/user/Song.flac': fileMeta({ rating: 90, loved: false, comments: 'file' }),
  }

  await scanAll('force')

  const row = get(metadataCache).get('t1')
  assert.equal(row?.webdavPath, '/dav/files/user/Song.flac', 'the unlinked edit acquires its file')
  assert.equal(row?.webdavBase, 'http://test.com|user', 'stamped for the current server (Push requires it)')
  assert.equal(row?.syncStatus, 'pending_sync', 'the edit is still awaiting Push')
  assert.equal(row?.rating, 80, 'the local rating is NOT overwritten by the file tag')
  assert.equal(row?.loved, true, 'the local loved flag survives')
  assert.equal(row?.comments, 'kept', 'the local comments survive')
  assert.equal(row?.title, 'Song', 'the identity snapshot survives')
  assert.equal(get(metadataScanState).status, 'complete')

  teardown()
})

test('a filename-only match links a pending, tag-less row (the drain path, not only the probe)', async () => {
  setupMocks()
  initWebdav()

  const t = track()
  library.set([t])
  updateMetadata({
    trackId: 't1',
    rating: 70,
    loved: false,
    fileType: 'flac',
    syncStatus: 'pending_sync',
    lastModifiedLocally: 1,
  })
  mockEntries = [entry()]
  mockComplete = true
  // No identity tags at all (a filename-named download): the probe's reverse
  // binder has nothing to match on, so ONLY the drain's filename match can
  // link this row — the two bind sites must both honour a pending edit.
  mockMeta = {
    '/dav/files/user/Song.flac': fileMeta({
      title: undefined, artist: undefined, album: undefined, trackNumber: undefined,
      rating: 90, loved: true,
    }),
  }

  await scanAll('force')

  const row = get(metadataCache).get('t1')
  assert.equal(row?.webdavPath, '/dav/files/user/Song.flac', 'the drain links the unlinked edit')
  assert.equal(row?.syncStatus, 'pending_sync', 'still awaiting Push')
  assert.equal(row?.rating, 70, 'the file tag did not overwrite the edit')
  assert.equal(row?.loved, false, 'nor the loved flag')

  teardown()
})

test('an edit landing mid auto-match read still binds, and the edit survives (async race)', async () => {
  setupMocks()
  initWebdav()

  const t = track()
  library.set([t])
  mockEntries = [entry()]
  mockComplete = true
  mockMeta = {
    '/dav/files/user/Song.flac': fileMeta({ rating: 90, loved: true }),
  }

  // Hold the file read in flight, then commit a rating while it runs: the row
  // is pending and unlinked at the exact moment the bind verdict lands.
  readGate = new Promise((resolve) => { releaseRead = resolve })
  const scanPromise = scanAll('force')
  for (let i = 0; i < 500 && readCallCount === 0; i++) {
    await new Promise((resolve) => setTimeout(resolve, 1))
  }
  assert.equal(readCallCount, 1, 'the file read is in flight')
  updateMetadata({
    trackId: 't1',
    rating: 30,
    loved: false,
    fileType: 'flac',
    syncStatus: 'pending_sync',
    lastModifiedLocally: Date.now(),
  })
  releaseRead!()
  await scanPromise

  const row = get(metadataCache).get('t1')
  assert.equal(row?.webdavPath, '/dav/files/user/Song.flac', 'the in-flight bind still lands')
  assert.equal(row?.syncStatus, 'pending_sync', 'the mid-read edit is preserved, not flattened')
  assert.equal(row?.rating, 30, 'the file tag did not clobber the newer edit')
  assert.equal(row?.loved, false, 'nor the loved flag')
  assert.equal(get(metadataScanState).status, 'complete')

  teardown()
})

test('rescans leave a linked pending row alone — no re-read, no re-link, edit intact', async () => {
  setupMocks()
  initWebdav()

  const t = track()
  library.set([t])
  updateMetadata({
    trackId: 't1',
    rating: 80,
    loved: false,
    fileType: 'flac',
    syncStatus: 'pending_sync',
    lastModifiedLocally: 1,
  })
  mockEntries = [entry()]
  mockComplete = true
  mockMeta = {
    '/dav/files/user/Song.flac': fileMeta({ rating: 90, loved: true }),
  }

  await scanAll('force')
  const firstPath = get(metadataCache).get('t1')?.webdavPath
  assert.equal(firstPath, '/dav/files/user/Song.flac', 'first scan links it')
  const readsAfterFirst = readCallCount

  // Re-scan (force, so the heal pass and the full queue both run): the now
  // BOUND pending row is out of scope for both — nothing may move or re-read it.
  await scanAll('force')

  const row = get(metadataCache).get('t1')
  assert.equal(row?.webdavPath, firstPath, 'binding is stable')
  assert.equal(row?.syncStatus, 'pending_sync', 'still awaiting Push after re-scans')
  assert.equal(row?.rating, 80, 'the edit is untouched')
  assert.equal(readCallCount, readsAfterFirst, 'a bound pending row is never re-read')

  teardown()
})

test('a scan never overwrites a manual link on a pending row, and never links a dismissed one', async () => {
  setupMocks()
  initWebdav()

  const t1 = track({ trackId: 't1', title: 'Song A', artist: 'Artist', size: 111 })
  const t2 = track({ trackId: 't2', title: 'Song B', artist: 'Artist', size: 222 })
  library.set([t1, t2])

  const pathA = '/dav/files/user/Song A.flac'
  const pathB = '/dav/files/user/Song B.flac'
  // t1: pending AND manually linked — the user's own pick is the push target.
  updateMetadata({
    trackId: 't1', rating: 40, loved: false, fileType: 'flac', syncStatus: 'pending_sync',
    lastModifiedLocally: 1, webdavPath: pathA, webdavLastModified: 'Mon, 01 Jan 2024 00:00:00 GMT',
    webdavBase: 'http://test.com|user', matchSource: 'manual',
  })
  // t2: pending AND dismissed, with no binding — a dismissal outranks a bind.
  updateMetadata({
    trackId: 't2', rating: 60, loved: false, fileType: 'flac', syncStatus: 'pending_sync',
    lastModifiedLocally: 1, ignored: true,
  })
  mockEntries = [
    { path: pathA, filename: 'Song A.flac', size: 111, lastModified: 'Mon, 01 Jan 2024 00:00:00 GMT' },
    { path: pathB, filename: 'Song B.flac', size: 222, lastModified: 'Mon, 01 Jan 2024 00:00:00 GMT' },
  ]
  mockComplete = true
  mockMeta = {
    [pathA]: fileMeta({ title: 'Song A', artist: 'Artist', rating: 90, loved: true }),
    [pathB]: fileMeta({ title: 'Song B', artist: 'Artist', rating: 90, loved: true }),
  }

  await scanAll('force')

  const rowA = get(metadataCache).get('t1')
  const rowB = get(metadataCache).get('t2')
  assert.equal(rowA?.webdavPath, pathA, 'the manual pick stays the push target')
  assert.equal(rowA?.matchSource, 'manual', 'still a manual link')
  assert.equal(rowA?.syncStatus, 'pending_sync', 'the edit still waits for Push')
  assert.equal(rowA?.rating, 40, 'the manual row is not re-read into the file tag')
  assert.equal(rowB?.webdavPath, undefined, 'a dismissed row is never bound')
  assert.equal(rowB?.ignored, true, 'still dismissed')
  assert.equal(rowB?.rating, 60, 'its pending edit is untouched')
  assert.equal(readCallCount, 0, 'neither pending row was read')

  teardown()
})

test('manual binding is re-read but never re-matched (D8 issue-1 guard)', async () => {
  setupMocks()
  initWebdav()

  const t = track()
  library.set([t])
  // The user manually bound this track to Song.flac at a rating of 40.
  updateMetadata({
    trackId: 't1',
    rating: 40,
    loved: false,
    fileType: 'flac',
    syncStatus: 'synced',
    lastModifiedLocally: Date.now(),
    webdavPath: '/dav/files/user/Song.flac',
    webdavLastModified: 'Mon, 01 Jan 2024 00:00:00 GMT',
    webdavBase: 'http://test.com|user',
    matchSource: 'manual',
  })
  mockEntries = [entry()]
  mockComplete = true
  // The bound file's tags changed since the bind (MusicBee edit) — a scan must
  // re-read THE BOUND FILE to propagate them.
  mockMeta = {
    '/dav/files/user/Song.flac': fileMeta({ rating: 90, loved: true }),
  }

  await scanAll('force')

  const row = get(metadataCache).get('t1')
  assert.equal(row?.webdavPath, '/dav/files/user/Song.flac', 'manual binding never re-matched')
  assert.equal(row?.matchSource, 'manual', 'manual marker preserved')
  assert.equal(row?.rating, 90, 'bound file re-read propagates MusicBee edits')
  assert.equal(row?.loved, true, 'loved propagated from the bound file')
  assert.equal(readCallCount, 1, 'exactly one read: the bound file only')

  teardown()
})

test('a dismissal landing mid manual re-read survives the full-row replace (D8)', async () => {
  setupMocks()
  initWebdav()

  const t = track()
  library.set([t])
  updateMetadata({
    trackId: 't1',
    rating: 40,
    loved: false,
    fileType: 'flac',
    syncStatus: 'synced',
    lastModifiedLocally: Date.now(),
    webdavPath: '/dav/files/user/Song.flac',
    webdavLastModified: 'Mon, 01 Jan 2024 00:00:00 GMT',
    webdavBase: 'http://test.com|user',
    matchSource: 'manual',
  })
  mockEntries = [entry()]
  mockComplete = true
  mockMeta = {
    '/dav/files/user/Song.flac': fileMeta({ rating: 90, loved: true }),
  }

  // Hold the bound-file read in flight, then dismiss the row while it runs.
  readGate = new Promise((resolve) => { releaseRead = resolve })
  const scanPromise = scanAll('force')
  for (let i = 0; i < 500 && readCallCount === 0; i++) {
    await new Promise((resolve) => setTimeout(resolve, 1))
  }
  assert.equal(readCallCount, 1, 'manual re-read is in flight')
  updateMetadata({
    trackId: 't1',
    rating: 40,
    loved: false,
    fileType: 'flac',
    syncStatus: 'synced',
    lastModifiedLocally: Date.now(),
    webdavPath: '/dav/files/user/Song.flac',
    webdavBase: 'http://test.com|user',
    matchSource: 'manual',
    ignored: true,
  })
  releaseRead!()
  await scanPromise

  const row = get(metadataCache).get('t1')
  assert.equal(row?.ignored, true, 'dismissal survives the scan')
  assert.equal(row?.rating, 40, 'file tags did not clobber the dismissed row')
  assert.equal(get(metadataScanState).status, 'complete', 'scan completed')

  teardown()
})

test('wipeMetadataForRelink clears bindings, index snapshot and tag cache only', async () => {
  setupMocks()
  initWebdav()
  // initWebdav's credential config queued a deferred clearWebdavFileIndex on
  // the scanner's persistence chain (stale-index invalidation). Let it settle
  // so the seed below is what the pre-wipe assertions actually observe.
  await new Promise((resolve) => setTimeout(resolve, 0))
  library.set([track()])

  updateMetadata({
    trackId: 't1',
    rating: 80,
    loved: true,
    fileType: 'flac',
    syncStatus: 'synced',
    lastModifiedLocally: 1,
    webdavPath: '/dav/files/user/Song.flac',
    webdavLastModified: 'Mon, 01 Jan 2024 00:00:00 GMT',
    webdavBase: 'http://test.com|user',
    matchSource: 'manual',
  })
  await db.webdavFileIndex.put({ id: 'main', entries: [entry()], buildTimestamp: 1, complete: true })
  await db.webdavFileTags.put({
    id: 'http://test.com|user\u0000/dav/files/user/Song.flac',
    baseKey: 'http://test.com|user',
    path: '/dav/files/user/Song.flac',
    size: 12345,
    status: 'ok',
    probedAt: 1,
  })
  // Preservation witnesses: the queue, the catalog cache and user settings
  // must survive the wipe untouched (they are outside the recovery scope).
  await db.playQueue.put({ id: 'main', userQueue: ['t1'], autoQueue: [], recentTrackIds: [], activeIndex: 0 })
  await db.songLibraryCache.put({ id: 'main', tracks: [], lastScan: '2026-01-01T00:00:00Z' })
  await db.userSettings.put({ key: 'webdavUrl', value: 'http://test.com' })

  // The awaited put above flushed updateMetadata's fire-and-forget upsert, so
  // the metadata row is genuinely IN the Dexie stub — these assertions were
  // vacuous before the harness keyed localMetadata by trackId.
  assert.equal(memStores.localMetadata.size, 1, 'row round-trips through the Dexie stub (pre-wipe)')
  assert.equal(memStores.webdavFileIndex.size, 1, 'index snapshot present pre-wipe')
  assert.equal(memStores.webdavFileTags.size, 1, 'tag-cache row present pre-wipe')

  await wipeMetadataForRelink()

  assert.equal(memStores.localMetadata.size, 0, 'per-track metadata (bindings/ratings) wiped at the DB layer')
  assert.equal(memStores.webdavFileIndex.size, 0, 'persisted index snapshot wiped')
  assert.equal(memStores.webdavFileTags.size, 0, 'tag-probe cache wiped')
  assert.equal(get(metadataCache).size, 0, 'in-memory metadata cache cleared')
  assert.equal(get(metadataScanState).status, 'idle', 'scan state reset to idle')
  // Preservation: only the three metadata tables are in scope.
  assert.equal(memStores.playQueue.size, 1, 'play queue untouched')
  assert.equal(memStores.songLibraryCache.size, 1, 'song library cache untouched')
  assert.equal(memStores.userSettings.size, 1, 'user settings untouched')

  teardown()
})

test('resetMetadataAndRelink heals swapped auto bindings (wipe + full rescan)', async () => {
  setupMocks()
  initWebdav()

  const t1 = track({ trackId: 't1', title: 'Song A', artist: 'Artist', album: 'Album', size: 111 })
  const t2 = track({ trackId: 't2', title: 'Song B', artist: 'Artist', album: 'Album', size: 222 })
  library.set([t1, t2])

  // A previous bad pass SWAPPED the bindings: t1 owns B's file, t2 owns A's.
  // Both files still exist, so a plain force rescan alone can never heal this
  // (each bound path is excluded from the other track's candidate set) — only
  // wiping every binding at once makes each file claimable again.
  const pathA = '/dav/files/user/Song A.flac'
  const pathB = '/dav/files/user/Song B.flac'
  updateMetadata({
    trackId: 't1', rating: 60, loved: false, fileType: 'flac', syncStatus: 'synced',
    lastModifiedLocally: 1, webdavPath: pathB, webdavLastModified: 'Mon, 01 Jan 2024 00:00:00 GMT',
    webdavBase: 'http://test.com|user',
  })
  updateMetadata({
    trackId: 't2', rating: 80, loved: true, fileType: 'flac', syncStatus: 'synced',
    lastModifiedLocally: 1, webdavPath: pathA, webdavLastModified: 'Mon, 01 Jan 2024 00:00:00 GMT',
    webdavBase: 'http://test.com|user',
  })

  mockEntries = [
    { path: pathA, filename: 'Song A.flac', size: 111, lastModified: 'Mon, 01 Jan 2024 00:00:00 GMT' },
    { path: pathB, filename: 'Song B.flac', size: 222, lastModified: 'Mon, 01 Jan 2024 00:00:00 GMT' },
  ]
  mockComplete = true
  mockMeta = {
    [pathA]: fileMeta({ title: 'Song A', artist: 'Artist', album: 'Album', trackNumber: 1, rating: 90, loved: true }),
    [pathB]: fileMeta({ title: 'Song B', artist: 'Artist', album: 'Album', trackNumber: 1, rating: 60, loved: false }),
  }

  await resetMetadataAndRelink()

  const rowA = get(metadataCache).get('t1')
  const rowB = get(metadataCache).get('t2')
  assert.equal(rowA?.webdavPath, pathA, 't1 healed onto its own Song A file')
  assert.equal(rowA?.rating, 90, 't1 rating re-imported from the correct file')
  assert.equal(rowA?.loved, true, 't1 loved re-imported from the correct file')
  assert.equal(rowB?.webdavPath, pathB, 't2 healed onto its own Song B file')
  assert.equal(rowB?.rating, 60, 't2 rating re-imported from the correct file')
  assert.equal(rowB?.loved, false, 't2 loved re-imported from the correct file')
  assert.equal(get(metadataScanState).status, 'complete', 'reset scan completed')

  teardown()
})

test('resetMetadataAndRelink refuses to wipe when no library is loaded (nothing lost)', async () => {
  setupMocks()
  initWebdav()
  // Let initWebdav's queued stale-index clear settle before seeding (see the
  // wipe test for why).
  await new Promise((resolve) => setTimeout(resolve, 0))

  updateMetadata({
    trackId: 't1', rating: 80, loved: true, fileType: 'flac', syncStatus: 'synced',
    lastModifiedLocally: 1, webdavPath: '/dav/files/user/Song.flac',
    webdavLastModified: 'Mon, 01 Jan 2024 00:00:00 GMT', webdavBase: 'http://test.com|user',
  })
  await db.webdavFileIndex.put({ id: 'main', entries: [entry()], buildTimestamp: 1, complete: true })
  await db.webdavFileTags.put({
    id: 'http://test.com|user\u0000/dav/files/user/Song.flac',
    baseKey: 'http://test.com|user', path: '/dav/files/user/Song.flac',
    size: 12345, status: 'ok', probedAt: 1,
  })
  library.set([])

  await assert.rejects(
    resetMetadataAndRelink(),
    /No library loaded/,
    'reset refuses before wiping when the re-link scan would have nothing to match',
  )
  assert.equal(memStores.localMetadata.size, 1, 'metadata rows untouched by the refused reset')
  assert.equal(memStores.webdavFileIndex.size, 1, 'index snapshot untouched')
  assert.equal(memStores.webdavFileTags.size, 1, 'tag cache untouched')
  assert.equal(get(metadataCache).size, 1, 'in-memory cache untouched')

  teardown()
})

test('resetMetadataAndRelink throws an honest error when the re-link scan fails after the wipe', async () => {
  setupMocks()
  initWebdav()
  // Let initWebdav's queued stale-index clear settle before seeding (see the
  // wipe test for why).
  await new Promise((resolve) => setTimeout(resolve, 0))
  const t = track()
  library.set([t])

  updateMetadata({
    trackId: 't1', rating: 80, loved: true, fileType: 'flac', syncStatus: 'synced',
    lastModifiedLocally: 1, webdavPath: '/dav/files/user/Song.flac',
    webdavLastModified: 'Mon, 01 Jan 2024 00:00:00 GMT', webdavBase: 'http://test.com|user',
  })
  await db.webdavFileIndex.put({ id: 'main', entries: [entry()], buildTimestamp: 1, complete: true })
  await db.webdavFileTags.put({
    id: 'http://test.com|user\u0000/dav/files/user/Song.flac',
    baseKey: 'http://test.com|user', path: '/dav/files/user/Song.flac',
    size: 12345, status: 'ok', probedAt: 1,
  })

  // The WebDAV server dies between the wipe and the re-link PROPFIND. The
  // wipe already happened, so the reset must say so instead of resolving like
  // a success over a wiped library.
  buildFails = true
  await assert.rejects(resetMetadataAndRelink(), /re-link scan failed/, 'failure surfaces the post-wipe state')
  assert.equal(memStores.localMetadata.size, 0, 'wipe DID run before the scan failure')
  assert.equal(memStores.webdavFileIndex.size, 0, 'index snapshot wiped')
  assert.equal(memStores.webdavFileTags.size, 0, 'tag cache wiped')
  assert.equal(get(metadataScanState).status, 'error', 'scan error state is what the reset reacted to')

  teardown()
})

test('navidrome-mode reset: file tags never replace server ratings; the re-seed restores them', async () => {
  setupMocks()
  // ratingSource 'navidrome' → the SERVER is authoritative for rating/loved.
  settings.set({
    webdavUrl: 'http://test.com', webdavUser: 'user', webdavToken: 'token', ratingSource: 'navidrome',
  })
  setWebdavCredentials('http://test.com', 'user', 'token')

  const t1 = track({
    trackId: 'navidrome-s1', title: 'Song A', artist: 'Artist', album: 'Album', size: 111,
    userRating: 5, starred: true,
  })
  const t2 = track({
    trackId: 'navidrome-s2', title: 'Song B', artist: 'Artist', album: 'Album', size: 222,
    userRating: 2, starred: false,
  })
  library.set([t1, t2])

  // Swapped bindings (the recovery case) with stale local ratings that must
  // NOT survive: the server (5★/100, 2★/40) always wins over file tags (60/90).
  const pathA = '/dav/files/user/Song A.flac'
  const pathB = '/dav/files/user/Song B.flac'
  updateMetadata({
    trackId: 'navidrome-s1', rating: 60, loved: false, fileType: 'flac', syncStatus: 'synced',
    lastModifiedLocally: 1, webdavPath: pathB, webdavLastModified: 'Mon, 01 Jan 2024 00:00:00 GMT',
    webdavBase: 'http://test.com|user',
  })
  updateMetadata({
    trackId: 'navidrome-s2', rating: 90, loved: true, fileType: 'flac', syncStatus: 'synced',
    lastModifiedLocally: 1, webdavPath: pathA, webdavLastModified: 'Mon, 01 Jan 2024 00:00:00 GMT',
    webdavBase: 'http://test.com|user',
  })

  mockEntries = [
    { path: pathA, filename: 'Song A.flac', size: 111, lastModified: 'Mon, 01 Jan 2024 00:00:00 GMT' },
    { path: pathB, filename: 'Song B.flac', size: 222, lastModified: 'Mon, 01 Jan 2024 00:00:00 GMT' },
  ]
  mockComplete = true
  mockMeta = {
    [pathA]: fileMeta({ title: 'Song A', artist: 'Artist', album: 'Album', trackNumber: 1, rating: 60, loved: false }),
    [pathB]: fileMeta({ title: 'Song B', artist: 'Artist', album: 'Album', trackNumber: 1, rating: 90, loved: true }),
  }

  await resetMetadataAndRelink()

  const rowA = get(metadataCache).get('navidrome-s1')
  const rowB = get(metadataCache).get('navidrome-s2')
  assert.equal(rowA?.webdavPath, pathA, 's1 healed onto its own file')
  assert.equal(rowA?.rating, 100, 's1 server rating (5★) wins over the file tag 60')
  assert.equal(rowA?.loved, true, 's1 starred survives as loved')
  assert.equal(rowB?.webdavPath, pathB, 's2 healed onto its own file')
  assert.equal(rowB?.rating, 40, 's2 server rating (2★) wins over the file tag 90')
  assert.equal(rowB?.loved, false, 's2 unstarred stays unloved')
  assert.equal(get(metadataScanState).status, 'complete', 'reset scan completed')

  teardown()
})

// ── Heal pass: force scans release provably-wrong AUTO links (2026-09-05) ──
// A binding whose bound file's own identity tags prove it wrong (the file is
// another track, or its title is unrelated) is released BEFORE the drain, so
// the freed file becomes claimable and the same scan re-links everyone
// correctly. This is what makes a plain "Rescan All Metadata" heal swapped
// bindings — previously only the wipe-then-relink reset could. Manual,
// ignored and pending rows never reach the heal candidates.

test('force scan heals swapped auto bindings in one pass (release + re-link), no wipe needed', async () => {
  setupMocks()
  initWebdav()

  const t1 = track({ trackId: 't1', title: 'Song A', artist: 'Artist', album: 'Album', size: 111 })
  const t2 = track({ trackId: 't2', title: 'Song B', artist: 'Artist', album: 'Album', size: 222 })
  library.set([t1, t2])

  // A previous bad pass SWAPPED the bindings: t1 owns B's file, t2 owns A's.
  const pathA = '/dav/files/user/Song A.flac'
  const pathB = '/dav/files/user/Song B.flac'
  updateMetadata({
    trackId: 't1', rating: 60, loved: false, fileType: 'flac', syncStatus: 'synced',
    lastModifiedLocally: 1, webdavPath: pathB, webdavLastModified: 'Mon, 01 Jan 2024 00:00:00 GMT',
    webdavBase: 'http://test.com|user',
  })
  updateMetadata({
    trackId: 't2', rating: 80, loved: true, fileType: 'flac', syncStatus: 'synced',
    lastModifiedLocally: 1, webdavPath: pathA, webdavLastModified: 'Mon, 01 Jan 2024 00:00:00 GMT',
    webdavBase: 'http://test.com|user',
  })

  mockEntries = [
    { path: pathA, filename: 'Song A.flac', size: 111, lastModified: 'Mon, 01 Jan 2024 00:00:00 GMT' },
    { path: pathB, filename: 'Song B.flac', size: 222, lastModified: 'Mon, 01 Jan 2024 00:00:00 GMT' },
  ]
  mockComplete = true
  mockMeta = {
    [pathA]: fileMeta({ title: 'Song A', artist: 'Artist', album: 'Album', trackNumber: 1, rating: 90, loved: true }),
    [pathB]: fileMeta({ title: 'Song B', artist: 'Artist', album: 'Album', trackNumber: 1, rating: 60, loved: false }),
  }

  await scanAll('force')

  const rowA = get(metadataCache).get('t1')
  const rowB = get(metadataCache).get('t2')
  assert.equal(rowA?.webdavPath, pathA, 't1 healed onto its own file without a wipe')
  assert.equal(rowA?.rating, 90, 't1 rating follows the healed file (webdav mode)')
  assert.equal(rowA?.loved, true, 't1 loved follows the healed file')
  assert.equal(rowB?.webdavPath, pathB, 't2 healed onto its own file without a wipe')
  assert.equal(rowB?.rating, 60, 't2 rating follows the healed file')
  assert.equal(rowB?.loved, false, 't2 loved follows the healed file')
  assert.equal(readCallCount, 2, 'exactly the two forced heal reads; the drain reuses the probe cache')
  assert.equal(get(metadataScanState).status, 'complete', 'scan completed')
  assert.equal(get(metadataScanState).progress.released, 2, 'the scan-complete line reports the two healed links')

  // A second force scan must be stable: correct bindings with fresh tag cache
  // produce no heal reads, no releases, no churn.
  await scanAll('force')
  assert.equal(get(metadataCache).get('t1')?.webdavPath, pathA, 't1 binding stable across rescans')
  assert.equal(get(metadataCache).get('t2')?.webdavPath, pathB, 't2 binding stable across rescans')
  assert.equal(readCallCount, 2, 'second scan added no heal reads')
  assert.equal(get(metadataScanState).status, 'complete', 'second scan completed')
  assert.equal(get(metadataScanState).progress.released, undefined, 'a healthy rescan reports no healing')

  teardown()
})

test('heal pass never touches a manual binding, even when the file tags prove another owner', async () => {
  setupMocks()
  initWebdav()

  const t1 = track({ trackId: 't1', title: 'Song A', artist: 'Artist', album: 'Album', size: 111 })
  const t2 = track({ trackId: 't2', title: 'Song B', artist: 'Artist', album: 'Album', size: 222 })
  library.set([t1, t2])

  const pathA = '/dav/files/user/Song A.flac'
  const pathB = '/dav/files/user/Song B.flac'
  // BOTH links are wrong by the file tags' own testimony: t1 (Song A) is
  // MANUALLY bound to B (tags Song B), t2 (Song B) is AUTO-bound to A (tags
  // Song A). The heal pass must release ONLY the auto row — the user's manual
  // verdict is never auto-cleared anywhere, even when provably wrong.
  updateMetadata({
    trackId: 't1', rating: 40, loved: false, fileType: 'flac', syncStatus: 'synced',
    lastModifiedLocally: 1, webdavPath: pathB, webdavLastModified: 'Mon, 01 Jan 2024 00:00:00 GMT',
    webdavBase: 'http://test.com|user', matchSource: 'manual',
  })
  updateMetadata({
    trackId: 't2', rating: 80, loved: true, fileType: 'flac', syncStatus: 'synced',
    lastModifiedLocally: 1, webdavPath: pathA, webdavLastModified: 'Mon, 01 Jan 2024 00:00:00 GMT',
    webdavBase: 'http://test.com|user',
  })

  mockEntries = [
    { path: pathA, filename: 'Song A.flac', size: 111, lastModified: 'Mon, 01 Jan 2024 00:00:00 GMT' },
    { path: pathB, filename: 'Song B.flac', size: 222, lastModified: 'Mon, 01 Jan 2024 00:00:00 GMT' },
  ]
  mockComplete = true
  mockMeta = {
    [pathA]: fileMeta({ title: 'Song A', artist: 'Artist', album: 'Album', trackNumber: 1, rating: 90, loved: true }),
    [pathB]: fileMeta({ title: 'Song B', artist: 'Artist', album: 'Album', trackNumber: 1, rating: 60, loved: false }),
  }

  await scanAll('force')

  const rowA = get(metadataCache).get('t1')
  const rowB = get(metadataCache).get('t2')
  assert.equal(rowA?.webdavPath, pathB, 'manual binding untouched by the heal pass')
  assert.equal(rowA?.matchSource, 'manual', 'manual marker preserved')
  // D8 manual re-read semantics: the LINK is the user's verdict, but in
  // webdav mode the bound file's tags still propagate (rating 40 → 60 follows
  // the re-read file). The heal pass never ran on this row — the re-read is
  // the ordinary manual-binding scan path.
  assert.equal(rowA?.rating, 60, 'manual row re-read follows the bound file (D8)')
  assert.equal(rowB?.webdavPath, undefined, 'the provably-wrong AUTO link was released (manual protection only)')
  assert.equal(rowB?.rating, 80, 'released auto row keeps its values when nothing re-matches')
  assert.equal(rowB?.loved, true, 'released auto row keeps its loved flag')
  assert.equal(get(metadataScanState).status, 'complete')

  teardown()
})

test('heal pass never releases a pending_sync row and never re-reads its file', async () => {
  setupMocks()
  initWebdav()

  const t1 = track({ trackId: 't1', title: 'Song A', artist: 'Artist', album: 'Album', size: 111 })
  const t2 = track({ trackId: 't2', title: 'Song B', artist: 'Artist', album: 'Album', size: 222 })
  library.set([t1, t2])

  const pathA = '/dav/files/user/Song A.flac'
  const pathB = '/dav/files/user/Song B.flac'
  // t1 holds an un-pushed local edit (pending_sync) — D4 says scans must skip
  // it entirely; the heal pass inherits that protection. t2's AUTO link to A
  // is provably wrong (A's tags name t1's song) and must be released.
  updateMetadata({
    trackId: 't1', rating: 40, loved: false, fileType: 'flac', syncStatus: 'pending_sync',
    lastModifiedLocally: 1, webdavPath: pathB, webdavLastModified: 'Mon, 01 Jan 2024 00:00:00 GMT',
    webdavBase: 'http://test.com|user',
  })
  updateMetadata({
    trackId: 't2', rating: 80, loved: true, fileType: 'flac', syncStatus: 'synced',
    lastModifiedLocally: 1, webdavPath: pathA, webdavLastModified: 'Mon, 01 Jan 2024 00:00:00 GMT',
    webdavBase: 'http://test.com|user',
  })

  mockEntries = [
    { path: pathA, filename: 'Song A.flac', size: 111, lastModified: 'Mon, 01 Jan 2024 00:00:00 GMT' },
    { path: pathB, filename: 'Song B.flac', size: 222, lastModified: 'Mon, 01 Jan 2024 00:00:00 GMT' },
  ]
  mockComplete = true
  mockMeta = {
    [pathA]: fileMeta({ title: 'Song A', artist: 'Artist', album: 'Album', trackNumber: 1, rating: 90, loved: true }),
    [pathB]: fileMeta({ title: 'Song B', artist: 'Artist', album: 'Album', trackNumber: 1, rating: 60, loved: false }),
  }

  await scanAll('force')

  const rowA = get(metadataCache).get('t1')
  const rowB = get(metadataCache).get('t2')
  assert.equal(rowA?.webdavPath, pathB, 'pending row keeps its link')
  assert.equal(rowA?.syncStatus, 'pending_sync', 'pending edit survives')
  assert.equal(rowA?.rating, 40, 'local rating not clobbered')
  assert.equal(rowB?.webdavPath, undefined, 'the provably-wrong auto sibling was still released')
  assert.equal(readCallCount, 1, 'only t2\'s file was heal-read (pending row never re-read)')
  assert.equal(get(metadataScanState).status, 'complete')

  teardown()
})

test('a modified scan never runs the heal pass (release is force-scan only)', async () => {
  setupMocks()
  initWebdav()

  const t1 = track({ trackId: 't1', title: 'Song A', artist: 'Artist', album: 'Album', size: 111 })
  const t2 = track({ trackId: 't2', title: 'Song B', artist: 'Artist', album: 'Album', size: 222 })
  library.set([t1, t2])

  const pathA = '/dav/files/user/Song A.flac'
  const pathB = '/dav/files/user/Song B.flac'
  updateMetadata({
    trackId: 't1', rating: 60, loved: false, fileType: 'flac', syncStatus: 'synced',
    lastModifiedLocally: 1, webdavPath: pathB, webdavLastModified: 'Mon, 01 Jan 2024 00:00:00 GMT',
    webdavBase: 'http://test.com|user',
  })
  updateMetadata({
    trackId: 't2', rating: 80, loved: true, fileType: 'flac', syncStatus: 'synced',
    lastModifiedLocally: 1, webdavPath: pathA, webdavLastModified: 'Mon, 01 Jan 2024 00:00:00 GMT',
    webdavBase: 'http://test.com|user',
  })

  mockEntries = [
    { path: pathA, filename: 'Song A.flac', size: 111, lastModified: 'Mon, 01 Jan 2024 00:00:00 GMT' },
    { path: pathB, filename: 'Song B.flac', size: 222, lastModified: 'Mon, 01 Jan 2024 00:00:00 GMT' },
  ]
  mockComplete = true
  mockMeta = {
    [pathA]: fileMeta({ title: 'Song A', artist: 'Artist', album: 'Album', trackNumber: 1 }),
    [pathB]: fileMeta({ title: 'Song B', artist: 'Artist', album: 'Album', trackNumber: 1 }),
  }

  await scanAll('modified')

  // Incremental scans are not the recovery action: unchanged stamps mean the
  // rows are not re-queued, no forced heal reads run, and the swap survives.
  assert.equal(get(metadataCache).get('t1')?.webdavPath, pathB, 'modified scan leaves bindings as-is')
  assert.equal(get(metadataCache).get('t2')?.webdavPath, pathA, 'modified scan leaves bindings as-is')
  assert.equal(readCallCount, 0, 'no heal reads on an incremental scan')
  assert.equal(get(metadataScanState).status, 'complete')

  teardown()
})

test('a released row that cannot re-match keeps its rating and surfaces unresolved', async () => {
  setupMocks()
  initWebdav()

  const t1 = track({ trackId: 't1', title: 'Song A', artist: 'Artist', album: 'Album', size: 111 })
  library.set([t1])

  // The auto binding points at a file whose tags name something unrelated and
  // no library track owns — provably wrong, so it is released; the drain then
  // cannot re-match it (the file's tags contradict the only track), so the row
  // stays unbound for File Matching with its rating preserved.
  const pathX = '/dav/files/user/Completely.flac'
  updateMetadata({
    trackId: 't1', rating: 60, loved: true, fileType: 'flac', syncStatus: 'synced',
    lastModifiedLocally: 1, webdavPath: pathX, webdavLastModified: 'Mon, 01 Jan 2024 00:00:00 GMT',
    webdavBase: 'http://test.com|user',
  })

  mockEntries = [
    { path: pathX, filename: 'Completely.flac', size: 111, lastModified: 'Mon, 01 Jan 2024 00:00:00 GMT' },
  ]
  mockComplete = true
  mockMeta = {
    [pathX]: fileMeta({ title: 'A Different Song Entirely', artist: 'Someone', album: 'Elsewhere', trackNumber: 1, rating: 0, loved: false }),
  }

  await scanAll('force')

  const row = get(metadataCache).get('t1')
  assert.equal(row?.webdavPath, undefined, 'provably-wrong link released')
  assert.equal(row?.rating, 60, 'rating survives the release (no rebind, no clobber)')
  assert.equal(row?.loved, true, 'loved survives the release')
  assert.equal(row?.syncStatus, 'synced', 'row stays synced — surfaced to File Matching, not errored')
  assert.equal(get(metadataScanState).status, 'complete')

  teardown()
})

test('File Matching audits matched links from the tag cache: verified / conflict / not-read', async () => {
  setupMocks()
  initWebdav()
  // Let initWebdav's queued stale-index clear settle before refreshIndex
  // seeds the index snapshot.
  await new Promise((resolve) => setTimeout(resolve, 0))

  const t1 = track({ trackId: 't1', title: 'Song A', artist: 'Artist', size: 111 })
  const t2 = track({ trackId: 't2', title: 'Song B', artist: 'Artist', size: 222 })
  const t3 = track({ trackId: 't3', title: 'Song C', artist: 'Artist', size: 333 })
  library.set([t1, t2, t3])

  const pathA = '/dav/files/user/Song A.flac'
  const pathB = '/dav/files/user/Song B.flac'
  const pathC = '/dav/files/user/Song C.flac'
  // All three tracks are auto-bound on the CURRENT server.
  for (const [id, path] of [['t1', pathA], ['t2', pathB], ['t3', pathC]] as const) {
    updateMetadata({
      trackId: id, rating: 0, loved: false, fileType: 'flac', syncStatus: 'synced',
      lastModifiedLocally: 1, webdavPath: path, webdavLastModified: 'Mon, 01 Jan 2024 00:00:00 GMT',
      webdavBase: 'http://test.com|user',
    })
  }

  mockEntries = [
    { path: pathA, filename: 'Song A.flac', size: 111, lastModified: 'Mon, 01 Jan 2024 00:00:00 GMT' },
    { path: pathB, filename: 'Song B.flac', size: 222, lastModified: 'Mon, 01 Jan 2024 00:00:00 GMT' },
    { path: pathC, filename: 'Song C.flac', size: 333, lastModified: 'Mon, 01 Jan 2024 00:00:00 GMT' },
  ]
  mockComplete = true

  // Tag evidence lives in the persisted probe cache: A confirms its track, B
  // contradicts its track, C has never been read. The auditor must judge ALL
  // of them with ZERO file reads (listUnresolvedMatches never fetches).
  const base = 'http://test.com|user'
  const stamp = 'Mon, 01 Jan 2024 00:00:00 GMT'
  const mkTag = (path: string, meta: Partial<FileMetadata>): FileTagCacheEntry => ({
    id: `${base}\u0000${path}`,
    baseKey: base,
    path,
    size: path === pathA ? 111 : path === pathB ? 222 : 333,
    lastModified: stamp,
    metadata: fileMeta({ rating: 0, loved: false, ...meta }),
    status: 'ok',
    probedAt: 1,
  })
  await db.webdavFileTags.bulkPut([
    mkTag(pathA, { title: 'Song A', artist: 'Artist' }),
    mkTag(pathB, { title: 'Completely Different', artist: 'Someone' }),
  ])

  await refreshIndex()
  const result = await listUnresolvedMatches()

  const rowA = result.rows.find((r) => r.trackId === 't1')
  const rowB = result.rows.find((r) => r.trackId === 't2')
  const rowC = result.rows.find((r) => r.trackId === 't3')
  assert.equal(rowA?.kind, 'matched', 't1 stays a matched row')
  assert.equal(rowA?.verdict, 'verified', 'tags confirming the track verify the link')
  assert.equal(rowB?.verdict, 'conflict', 'contradicting tags surface as a conflict')
  assert.equal(rowB?.fileTitle, 'Completely Different', 'conflict reports the file title')
  assert.equal(rowC?.verdict, 'unknown', 'no evidence → honest unknown, never guessed')
  assert.equal(rowC?.readState, 'not-probed', 'and it says WHY: never read')
  assert.equal(result.counts.matched, 3, 'all three stay matched (audit never unlinks)')

  // Audit-worthy rows rank before the verified bulk so the display cap shows
  // the conflicts, not the healthy majority.
  const order = result.rows.map((r) => r.trackId)
  assert.ok(order.indexOf('t2') < order.indexOf('t1'), 'conflict sorts before verified')
  assert.ok(order.indexOf('t3') < order.indexOf('t1'), 'unknown sorts before verified')

  teardown()
})

test('File Matching flags exactly the conflicts a rescan will provably fix (`fixable`)', async () => {
  setupMocks()
  initWebdav()
  await new Promise((resolve) => setTimeout(resolve, 0))

  const t1 = track({ trackId: 't1', title: 'Song A', artist: 'Artist', size: 111 })
  const t2 = track({ trackId: 't2', title: 'Song B', artist: 'Artist', size: 222 })
  const t3 = track({ trackId: 't3', title: 'Album Track', artist: 'Artist', size: 333 })
  const t4 = track({ trackId: 't4', title: 'Song D', artist: 'Artist', size: 444 })
  const t5 = track({ trackId: 't5', title: 'Song E', artist: 'Artist', size: 555 })
  library.set([t1, t2, t3, t4, t5])

  // Swapped pair: t1 holds B's file, t2 holds A's file — both auto-bound and
  // BOTH provably wrong (each file's tags name the other track).
  const pathA = '/dav/files/user/Song A.flac'
  const pathB = '/dav/files/user/Song B.flac'
  // Same-release family variant under t3: "(Live)" is plausibly the same
  // file — the heal deliberately keeps it (D8 live/feat trap).
  const pathLive = '/dav/files/user/Album Track (Live).flac'
  // t4 is a MANUAL pick bound to a file tagged as another song (t5's title) —
  // provable-looking, but manual rows are the user's verdict and never
  // auto-cleared, so it must NOT be flagged fixable.
  const pathE = '/dav/files/user/Song E.flac'
  const stamp = 'Mon, 01 Jan 2024 00:00:00 GMT'
  const base = 'http://test.com|user'
  const bindings: Array<{ id: string; path: string; source?: 'auto' | 'manual' }> = [
    { id: 't1', path: pathB },
    { id: 't2', path: pathA },
    { id: 't3', path: pathLive },
    { id: 't4', path: pathE, source: 'manual' },
  ]
  for (const { id, path, source } of bindings) {
    updateMetadata({
      trackId: id, rating: 0, loved: false, fileType: 'flac', syncStatus: 'synced',
      lastModifiedLocally: 1, webdavPath: path, webdavLastModified: stamp,
      webdavBase: base, matchSource: source,
    })
  }

  mockEntries = [
    { path: pathA, filename: 'Song A.flac', size: 111, lastModified: stamp },
    { path: pathB, filename: 'Song B.flac', size: 222, lastModified: stamp },
    { path: pathLive, filename: 'Album Track (Live).flac', size: 333, lastModified: stamp },
    { path: pathE, filename: 'Song E.flac', size: 444, lastModified: stamp },
  ]
  mockComplete = true

  const mkTag = (path: string, size: number, title: string): FileTagCacheEntry => ({
    id: `${base}\u0000${path}`,
    baseKey: base,
    path,
    size,
    lastModified: stamp,
    metadata: fileMeta({ rating: 0, loved: false, title, artist: 'Artist' }),
    status: 'ok',
    probedAt: 1,
  })
  await db.webdavFileTags.bulkPut([
    mkTag(pathA, 111, 'Song A'),
    mkTag(pathB, 222, 'Song B'),
    mkTag(pathLive, 333, 'Album Track (Live)'),
    mkTag(pathE, 444, 'Song E'),
  ])

  await refreshIndex()
  const result = await listUnresolvedMatches()
  const byId = new Map(result.rows.map((r) => [r.trackId, r]))

  // Swapped pair: both auto conflicts whose file tags name the other track —
  // the exact rows the force-scan heal releases (D16). Promise kept.
  assert.equal(byId.get('t1')?.verdict, 'conflict')
  assert.equal(byId.get('t1')?.fixable, true, 'auto + file is provably another song → fixable')
  assert.equal(byId.get('t2')?.fixable, true, 'swap is fixable from either side')
  // Family variant: conflict, but the heal keeps it → never promised.
  assert.equal(byId.get('t3')?.verdict, 'conflict')
  assert.equal(byId.get('t3')?.fixable, undefined, 'family-title conflict is not flagged fixable')
  // Manual: the user's verdict — never fixable even when the file title names
  // another library track (t5).
  assert.equal(byId.get('t4')?.matchSource, 'manual')
  assert.equal(byId.get('t4')?.verdict, 'conflict')
  assert.equal(byId.get('t4')?.fixable, undefined, 'manual conflicts are never auto-fixed')
  assert.equal(result.counts.matched, 4, 'audit still never unlinks anything')

  teardown()
})

test('ensureTagProbe completes without deadlock when index is not built', async () => {
  setupMocks()
  initWebdav()
  library.set([track()])

  // This would have deadlocked before the fix (ensureTagProbe called
  // refreshIndex which called waitForCurrentTagProbe waiting for itself).
  // The state reset guarantees indexBuilt=false here — the deadlock path is
  // genuinely exercised, not skipped because an earlier test built the index.
  const result = await ensureTagProbe()
  assert.ok(result instanceof Set, 'probe completes without deadlock')
  assert.equal(buildCallCount, 1, 'probe built the missing index itself')

  teardown()
})

// ── Reset cancellation (2026-09-06) ─────────────────────────────────────────
// The wipe-then-relink reset is the longest DESTRUCTIVE operation, so it
// accepts an `isCancelled` closure checked between phases (pre-wipe, post-wipe,
// post-scan) and — for the scan phase — through the SAME cancelScan()
// machinery the scan Cancel button uses. A cancelled reset must land
// RESUMABLY: scanned files keep their fresh links, the scan state carries the
// honest "Cancelled — N of M" annotation, and a follow-up Rescan finishes the
// re-link. A scan stopped by ANY cancel source must never surface as a
// successful reset (scanAll now resolves { cancelled }).

test('resetMetadataAndRelink: cancel before the wipe runs nothing destructive', async () => {
  setupMocks()
  initWebdav()
  await new Promise((resolve) => setTimeout(resolve, 0))
  library.set([track()])

  updateMetadata({
    trackId: 't1', rating: 80, loved: true, fileType: 'flac', syncStatus: 'synced',
    lastModifiedLocally: 1, webdavPath: '/dav/files/user/Song.flac',
    webdavLastModified: 'Mon, 01 Jan 2024 00:00:00 GMT', webdavBase: 'http://test.com|user',
  })
  await db.webdavFileIndex.put({ id: 'main', entries: [entry()], buildTimestamp: 1, complete: true })
  await db.webdavFileTags.put({
    id: 'http://test.com|user\u0000/dav/files/user/Song.flac',
    baseKey: 'http://test.com|user', path: '/dav/files/user/Song.flac',
    size: 12345, status: 'ok', probedAt: 1,
  })

  const result = await resetMetadataAndRelink({ isCancelled: () => true })

  assert.equal(result.cancelled, true, 'reset reports the pre-wipe cancellation')
  assert.equal(buildCallCount, 0, 'no PROPFIND — the re-link scan never started')
  assert.equal(memStores.localMetadata.size, 1, 'metadata row untouched')
  assert.equal(memStores.webdavFileIndex.size, 1, 'index snapshot untouched')
  assert.equal(memStores.webdavFileTags.size, 1, 'tag cache untouched')
  assert.equal(get(metadataCache).size, 1, 'in-memory cache untouched')

  teardown()
})

test('resetMetadataAndRelink: mid-scan cancel keeps scanned links, discards in-flight work, and a follow-up scan finishes the re-link', async () => {
  setupMocks()
  initWebdav()
  await new Promise((resolve) => setTimeout(resolve, 0))

  const t1 = track({ trackId: 't1', title: 'Song A', artist: 'Artist', album: 'Album', size: 111 })
  const t2 = track({ trackId: 't2', title: 'Song B', artist: 'Artist', album: 'Album', size: 222 })
  const t3 = track({ trackId: 't3', title: 'Song C', artist: 'Artist', album: 'Album', size: 333 })
  library.set([t1, t2, t3])

  // Stale swapped bindings for t1/t2 — exactly the recovery case the reset
  // exists for; t3 has never been linked.
  const pathA = '/dav/files/user/Song A.flac'
  const pathB = '/dav/files/user/Song B.flac'
  const pathC = '/dav/files/user/Song C.flac'
  updateMetadata({
    trackId: 't1', rating: 60, loved: false, fileType: 'flac', syncStatus: 'synced',
    lastModifiedLocally: 1, webdavPath: pathB, webdavLastModified: 'Mon, 01 Jan 2024 00:00:00 GMT',
    webdavBase: 'http://test.com|user',
  })
  updateMetadata({
    trackId: 't2', rating: 80, loved: true, fileType: 'flac', syncStatus: 'synced',
    lastModifiedLocally: 1, webdavPath: pathA, webdavLastModified: 'Mon, 01 Jan 2024 00:00:00 GMT',
    webdavBase: 'http://test.com|user',
  })

  mockEntries = [
    { path: pathA, filename: 'Song A.flac', size: 111, lastModified: 'Mon, 01 Jan 2024 00:00:00 GMT' },
    { path: pathB, filename: 'Song B.flac', size: 222, lastModified: 'Mon, 01 Jan 2024 00:00:00 GMT' },
    { path: pathC, filename: 'Song C.flac', size: 333, lastModified: 'Mon, 01 Jan 2024 00:00:00 GMT' },
  ]
  mockComplete = true
  mockMeta = {
    [pathA]: fileMeta({ title: 'Song A', artist: 'Artist', album: 'Album', trackNumber: 1, rating: 90, loved: true }),
    [pathB]: fileMeta({ title: 'Song B', artist: 'Artist', album: 'Album', trackNumber: 1, rating: 60, loved: false }),
    [pathC]: fileMeta({ title: 'Song C', artist: 'Artist', album: 'Album', trackNumber: 1, rating: 70, loved: false }),
  }

  // Deterministic mid-scan cancel: the FIRST file read (t1's worker) blocks
  // on a one-shot gate while the other two workers complete their rows. This
  // per-test readFile override replaces the shared harness mock so the gate
  // hits exactly one worker (the shared readGate would freeze all three).
  let releaseFirst: (() => void) | null = null
  const firstReadGate = new Promise<void>((resolve) => { releaseFirst = resolve })
  let firstReadStarted = false
  let completedReads = 0
  __setScannerDeps({
    buildIndex: async () => ({ entries: mockEntries, complete: mockComplete }),
    readFile: async (_baseUrl: string, filePath: string) => {
      if (!firstReadStarted) {
        firstReadStarted = true
        await firstReadGate
      }
      completedReads++
      const meta = mockMeta[filePath]
      if (!meta) throw new Error(`No mock metadata for ${filePath}`)
      return meta
    },
  })

  let resetCancelled: boolean | null = null
  const resetPromise = resetMetadataAndRelink({ isCancelled: () => resetCancelled === true })
    .then((r) => { resetCancelled = r.cancelled; return r })

  // Wait for the two ungated workers to finish their re-links (the gated
  // worker holds t1's read in flight).
  for (let i = 0; i < 500 && completedReads < 2; i++) {
    await new Promise((resolve) => setTimeout(resolve, 1))
  }
  assert.equal(completedReads, 2, 'two workers completed their reads before the cancel')
  assert.equal(get(metadataCache).get('t2')?.webdavPath, pathB, 't2 re-linked while the scan ran')
  assert.equal(get(metadataCache).get('t3')?.webdavPath, pathC, 't3 bound while the scan ran')

  // Cancel mid-scan: the same two-step the view's Cancel button performs —
  // set the reset flag AND stop the scan via cancelScan().
  resetCancelled = true
  cancelScan()
  releaseFirst!()
  const result = await resetPromise

  assert.equal(result.cancelled, true, 'reset reports the mid-scan cancellation')
  assert.equal(get(metadataCache).get('t2')?.webdavPath, pathB, 't2 keeps its fresh link (processed rows survive)')
  assert.equal(get(metadataCache).get('t2')?.rating, 60, 't2 rating re-imported from its file before the cancel')
  assert.equal(get(metadataCache).get('t3')?.webdavPath, pathC, 't3 keeps its fresh binding')
  assert.equal(get(metadataCache).get('t1'), undefined, 'in-flight row was generation-dropped, not resurrected after the wipe')
  // The wipe-reset's scan reads files in its INLINE PROBE phase, whose
  // progress rides tagProbeState; cancelScan()'s gen bump then stops the run
  // before the drain queue is even built. So the scan-state landing is the
  // honest "0 of 0" (nothing reached the drain) while the PROBE-side  // bookkeeping (tagProbeState.done) carries the real work count.
  const scanState = get(metadataScanState)
  assert.equal(scanState.status, 'complete', 'cancelScan landed an honest complete state')
  assert.match(scanState.progress.annotation ?? '', /^Cancelled — /, 'annotation reports the cancellation')
  assert.equal(scanState.progress.total, 0, 'drain total is 0: the probe phase did the binding and the gen bump stopped the rest')
  assert.equal(get(tagProbeState).done, 2, 'probe-side bookkeeping counted the two completed file reads')
  assert.equal(scanState.progress.cancelledShape, 'force', 'the landing carries the interrupted scan shape for the Resume affordance')

  // Resumability: the follow-up ordinary scan finishes the re-link — t1's
  // file is claimable (its binding was wiped) and binds correctly.
  await scanAll('force')
  assert.equal(get(metadataCache).get('t1')?.webdavPath, pathA, 'follow-up scan re-links the cancelled track')
  assert.equal(get(metadataCache).get('t1')?.rating, 90, 't1 rating follows its healed file')
  assert.equal(get(metadataScanState).status, 'complete', 'follow-up scan completed')
  assert.equal(get(metadataScanState).progress.cancelledShape, undefined, 'a fresh scan landing clears the resume marker')

  teardown()
})

test('probe re-annotates CLAIMED files from fresh cache and re-reads claimed files whose failed read expired its TTL', async () => {
  setupMocks()
  initWebdav()
  // One bound (claimed) row — the "fully matched library" shape where the old
  // early-return and claimed-skip left the bound entry unannotated forever.
  const t1 = track({ trackId: 't1', title: 'Song', artist: 'Artist', album: 'Album', size: 12345 })
  library.set([t1])
  updateMetadata({
    trackId: 't1', rating: 80, loved: false, fileType: 'flac', syncStatus: 'synced',
    lastModifiedLocally: 1, webdavPath: '/dav/files/user/Song.flac',
    webdavLastModified: 'Mon, 01 Jan 2024 00:00:00 GMT', webdavBase: 'http://test.com|user',
  })
  mockEntries = [entry()]
  mockComplete = true
  // A FRESH 'ok' cache entry exists for the bound file — no network read is
  // owed, but the annotation must land.
  await db.webdavFileTags.put({
    id: 'http://test.com|user\u0000/dav/files/user/Song.flac',
    baseKey: 'http://test.com|user',
    path: '/dav/files/user/Song.flac',
    size: 12345,
    lastModified: 'Mon, 01 Jan 2024 00:00:00 GMT',
    status: 'ok',
    probedAt: Date.now(),
    metadata: { rating: 0, loved: false, title: 'Song', artist: 'Artist', album: 'Album', trackNumber: 1 },
  })
  mockMeta = { '/dav/files/user/Song.flac': fileMeta({ title: 'Song', artist: 'Artist' }) }

  await refreshIndex()
  readCallCount = 0
  await ensureTagProbe()

  assert.equal(readCallCount, 0, 'fresh cache evidence means no network read')
  assert.equal(get(tagProbeState).resolved, 0, 'a claimed file is never re-bound')

  // Now flip the cache entry to a FAILED read whose TTL has EXPIRED — the
  // probe owes this file a re-read (the LinkAudit copy's "retried
  // automatically" promise).
  await db.webdavFileTags.put({
    id: 'http://test.com|user\u0000/dav/files/user/Song.flac',
    baseKey: 'http://test.com|user',
    path: '/dav/files/user/Song.flac',
    size: 12345,
    lastModified: 'Mon, 01 Jan 2024 00:00:00 GMT',
    status: 'network-error',
    probedAt: Date.now() - 6 * 60 * 1000, // past the 5-min network-error TTL
  })
  readCallCount = 0
  await ensureTagProbe()

  assert.equal(readCallCount, 1, 'the expired failed read of the bound file was re-read')
  assert.equal(get(metadataCache).get('t1')?.webdavPath, '/dav/files/user/Song.flac', 'the binding survives the re-read')

  teardown()
})

test('cancelScan stamps the landing with the scan shape; ordinary scans do not carry it', async () => {
  setupMocks()
  initWebdav()
  await new Promise((resolve) => setTimeout(resolve, 0))

  const t1 = track({ trackId: 't1', title: 'Song A', artist: 'Artist', album: 'Album', size: 111 })
  const t2 = track({ trackId: 't2', title: 'Song B', artist: 'Artist', album: 'Album', size: 222 })
  library.set([t1, t2])

  const pathA = '/dav/files/user/Song A.flac'
  const pathB = '/dav/files/user/Song B.flac'
  mockEntries = [
    { path: pathA, filename: 'Song A.flac', size: 111, lastModified: 'Mon, 01 Jan 2024 00:00:00 GMT' },
    { path: pathB, filename: 'Song B.flac', size: 222, lastModified: 'Mon, 01 Jan 2024 00:00:00 GMT' },
  ]
  mockComplete = true
  mockMeta = {
    [pathA]: fileMeta({ title: 'Song A', artist: 'Artist', album: 'Album', trackNumber: 1 }),
    [pathB]: fileMeta({ title: 'Song B', artist: 'Artist', album: 'Album', trackNumber: 1 }),
  }

  // A plain MODIFIED scan with nothing cached: everything is unmatched → the
  // drain runs all rows. Cancel mid-drain via a read gate, then verify the
  // landing carries the MODIFIED shape (not force).
  let releaseA: (() => void) | null = null
  const gateA = new Promise<void>((resolve) => { releaseA = resolve })
  let gatedOnce = false
  let completed = 0
  __setScannerDeps({
    buildIndex: async () => ({ entries: mockEntries, complete: mockComplete }),
    readFile: async (_b: string, filePath: string) => {
      if (!gatedOnce) {
        gatedOnce = true
        await gateA
      }
      completed++
      return mockMeta[filePath]!
    },
  })
  const scanPromise = scanAll('modified')
  for (let i = 0; i < 500 && completed < 1; i++) {
    await new Promise((resolve) => setTimeout(resolve, 1))
  }
  assert.equal(completed, 1, 'one row completed before the cancel')
  cancelScan()
  releaseA!()
  const res = await scanPromise
  assert.equal(res.cancelled, true, 'the modified scan reports cancelled')
  assert.equal(get(metadataScanState).progress.cancelledShape, 'modified', 'landing carries the modified shape')

  // An ordinary completed scan (no cancel) does NOT carry the marker.
  await scanAll('modified')
  assert.equal(get(metadataScanState).progress.cancelledShape, undefined, 'completed scans have no resume marker')

  teardown()
})

test('File Matching buckets: title-less auto link needs action, same-path Confirm resolves it, Clear reopens it', async () => {
  setupMocks()
  initWebdav()
  await new Promise((resolve) => setTimeout(resolve, 0))

  // t1: auto-bound to a file whose tags carry NO title (the 2026-09-09
  // report) — audit unknown/empty, bucket action.
  // t2: auto-bound, tags confirm — verified bucket.
  // t3: unbound, no file of its type on the server — no-match, action.
  // t4: dismissed — ignored bucket.
  const t1 = track({ trackId: 't1', title: 'Song A', artist: 'Artist', size: 111 })
  const t2 = track({ trackId: 't2', title: 'Song B', artist: 'Artist', size: 222 })
  const t3 = track({ trackId: 't3', title: 'Song C', artist: 'Artist', size: 333, fileType: 'mp3' })
  const t4 = track({ trackId: 't4', title: 'Song D', artist: 'Artist', size: 444 })
  library.set([t1, t2, t3, t4])

  const pathA = '/dav/files/user/Song A.flac'
  const pathB = '/dav/files/user/Song B.flac'
  const stamp = 'Mon, 01 Jan 2024 00:00:00 GMT'
  const base = 'http://test.com|user'
  updateMetadata({
    trackId: 't1', rating: 0, loved: false, fileType: 'flac', syncStatus: 'synced',
    lastModifiedLocally: 1, webdavPath: pathA, webdavLastModified: stamp, webdavBase: base,
  })
  updateMetadata({
    trackId: 't2', rating: 0, loved: false, fileType: 'flac', syncStatus: 'synced',
    lastModifiedLocally: 1, webdavPath: pathB, webdavLastModified: stamp, webdavBase: base,
  })
  updateMetadata({
    trackId: 't4', rating: 0, loved: false, fileType: 'flac', syncStatus: 'synced',
    lastModifiedLocally: 1, ignored: true,
  })

  mockEntries = [
    { path: pathA, filename: 'Song A.flac', size: 111, lastModified: stamp },
    { path: pathB, filename: 'Song B.flac', size: 222, lastModified: stamp },
  ]
  mockComplete = true
  await db.webdavFileTags.bulkPut([
    {
      id: `${base}\u0000${pathA}`, baseKey: base, path: pathA, size: 111, lastModified: stamp,
      metadata: fileMeta({ title: '', artist: '', album: '' }), status: 'empty', probedAt: 1,
    },
    {
      id: `${base}\u0000${pathB}`, baseKey: base, path: pathB, size: 222, lastModified: stamp,
      metadata: fileMeta({ title: 'Song B', artist: 'Artist' }), status: 'ok', probedAt: 1,
    },
  ])

  await refreshIndex()
  const before = await listUnresolvedMatches()
  const byId = new Map(before.rows.map((r) => [r.trackId, r]))
  assert.equal(byId.get('t1')?.kind, 'matched')
  assert.equal(byId.get('t1')?.verdict, 'unknown')
  assert.equal(byId.get('t1')?.readState, 'empty')
  assert.equal(byId.get('t1')?.bucket, 'action', 'title-less auto link needs action')
  assert.equal(byId.get('t2')?.bucket, 'verified')
  assert.equal(byId.get('t3')?.kind, 'no-match')
  assert.equal(byId.get('t3')?.bucket, 'action')
  assert.equal(byId.get('t4')?.bucket, 'ignored')
  assert.deepEqual(before.bucketCounts, { action: 2, confirmed: 0, verified: 1, ignored: 1 })
  const order = before.rows.map((r) => r.trackId)
  assert.ok(order.indexOf('t3') < order.indexOf('t1'), 'missing link sorts before audit confirmation')
  assert.ok(order.indexOf('t1') < order.indexOf('t2'), 'action sorts before verified')
  assert.ok(order.indexOf('t2') < order.indexOf('t4'), 'verified sorts before ignored')

  // Confirming the SAME file is the user's verdict: the audit stays
  // unknown/empty (honest — tags still have no title) but the row resolves.
  const bindRes = await bindTrackToFile('t1', pathA)
  assert.equal(bindRes.ok, true, 'same-path confirm binds')
  const afterConfirm = await listUnresolvedMatches()
  const confirmed = afterConfirm.rows.find((r) => r.trackId === 't1')
  assert.equal(confirmed?.matchSource, 'manual')
  assert.equal(confirmed?.verdict, 'unknown', 'audit evidence untouched by the confirm')
  assert.equal(confirmed?.readState, 'empty')
  assert.equal(confirmed?.bucket, 'confirmed', 'same-path Confirm resolves the row')
  assert.deepEqual(afterConfirm.bucketCounts, { action: 1, confirmed: 1, verified: 1, ignored: 1 })

  // Clearing reopens the row: back to unmatched + action with suggestions.
  await unbindTrack('t1')
  const afterClear = await listUnresolvedMatches()
  const cleared = afterClear.rows.find((r) => r.trackId === 't1')
  assert.equal(cleared?.kind, 'no-match')
  assert.equal(cleared?.bucket, 'action')
  assert.ok((cleared?.candidates.length ?? 0) > 0, 'cleared row offers suggestions again')

  teardown()
})

test('searchWebdavFiles: a romaji query reaches a kana directory and filename', async () => {
  setupMocks()
  mockEntries = [
    entry({ path: '/dav/files/user/ミュージック/ツユ - くらべられっ子.flac', filename: 'ツユ - くらべられっ子.flac' }),
    entry({ path: '/dav/files/user/Rock/Other.flac', filename: 'Other.flac' }),
  ]
  mockComplete = true
  initWebdav()
  await refreshIndex()

  assert.deepEqual(
    searchWebdavFiles('tuyu', 'flac').map((e) => e.filename),
    ['ツユ - くらべられっ子.flac'],
    'the romaji reading of the filename is searchable',
  )
  assert.equal(searchWebdavFiles('kurabe', 'flac').length, 1, 'any kana run in the path is searchable')
  assert.deepEqual(searchWebdavFiles('tuyu', 'mp3'), [], 'the extension filter still applies')

  teardown()
})

// ── Search metadata refresh (tag-only) ─────────────────────────────────────

test('refreshSearchMetadata: re-reads every file, re-stamps search text, binds nothing', async () => {
  setupMocks()
  initWebdav()
  await new Promise((resolve) => setTimeout(resolve, 0))

  const pathA = '/dav/files/user/Song A.flac'
  const stamp = 'Mon, 01 Jan 2024 00:00:00 GMT'
  // t1 owns the file; t2 is a duplicate-title track with NO binding — a
  // binding-mode probe would link it, so it is the "never binds" canary.
  const t1 = track({ trackId: 't1', title: 'Song A', artist: 'Artist', size: 111 })
  const t2 = track({ trackId: 't2', title: 'Song A', artist: 'Artist', size: 111 })
  library.set([t1, t2])
  updateMetadata({
    trackId: 't1', rating: 20, loved: true, fileType: 'flac', syncStatus: 'synced',
    lastModifiedLocally: 1, webdavPath: pathA, webdavLastModified: stamp,
    webdavBase: 'http://test.com|user', comments: 'user note',
  })

  mockEntries = [{ path: pathA, filename: 'Song A.flac', size: 111, lastModified: stamp }]
  mockComplete = true
  mockMeta = {
    [pathA]: fileMeta({
      title: 'Song A',
      artist: 'Artist',
      composer: 'PSYQUI',
      description: 'Composer: PSYQUI\nLyricist: ななひら https://example.com/x',
    }),
  }

  const res = await refreshSearchMetadata()
  assert.equal(res.ok, true)
  assert.equal(res.files, 1)
  assert.equal(res.read, 1)
  assert.equal(res.failed, 0)
  assert.equal(readCallCount, 1, 'exactly one read per indexed audio file')

  const row = get(metadataCache).get('t1')
  assert.ok(row?.searchText?.includes('PSYQUI'), 'file credits land in the search-only field')
  assert.ok(row?.searchText?.includes('ななひら'))
  assert.ok(!row?.searchText?.includes('example.com'), 'URLs are stripped')
  // The projection owns ONE field: everything the row held survives verbatim.
  assert.equal(row?.rating, 20)
  assert.equal(row?.loved, true)
  assert.equal(row?.comments, 'user note')
  assert.equal(row?.syncStatus, 'synced')
  assert.equal(row?.webdavPath, pathA)

  // bind:false — the duplicate-title track stays unlinked, and the file keeps
  // its existing owner.
  assert.equal(get(metadataCache).get('t2')?.webdavPath, undefined, 'a refresh never binds')
  assert.equal(get(metadataCache).get('t1')?.webdavPath, pathA)

  teardown()
})

test('refreshSearchMetadata: a FRESH tag-cache entry is still re-read (the backfill case)', async () => {
  setupMocks()
  initWebdav()
  await new Promise((resolve) => setTimeout(resolve, 0))

  const pathA = '/dav/files/user/Song A.flac'
  const stamp = 'Mon, 01 Jan 2024 00:00:00 GMT'
  const base = 'http://test.com|user'
  library.set([track({ trackId: 't1', title: 'Song A', artist: 'Artist', size: 111 })])
  updateMetadata({
    trackId: 't1', rating: 40, loved: false, fileType: 'flac', syncStatus: 'synced',
    lastModifiedLocally: 1, webdavPath: pathA, webdavLastModified: stamp, webdavBase: base,
  })
  mockEntries = [{ path: pathA, filename: 'Song A.flac', size: 111, lastModified: stamp }]
  mockComplete = true
  // A FRESH entry in the OLD read shape: cached by a build that did not read
  // the search extras. `keepOnFailure` deliberately keeps this row, so the
  // refresh must still FORCE the re-read — freshness alone would skip it and
  // the whole feature would be a no-op for every already-scanned library.
  await db.webdavFileTags.put({
    id: `${base}\u0000${pathA}`,
    baseKey: base,
    path: pathA,
    size: 111,
    lastModified: stamp,
    metadata: fileMeta({ title: 'Song A', artist: 'Artist' }),
    status: 'ok',
    probedAt: Date.now(),
  })
  mockMeta = {
    [pathA]: fileMeta({ title: 'Song A', artist: 'Artist', description: 'Composer: PSYQUI' }),
  }

  const res = await refreshSearchMetadata()
  assert.equal(readCallCount, 1, 'a fresh cached entry is forced, not skipped')
  assert.equal(res.read, 1)
  assert.ok(get(metadataCache).get('t1')?.searchText?.includes('PSYQUI'))
  const cached = await db.webdavFileTags.get(`${base}\u0000${pathA}`)
  assert.equal(cached?.metadata?.description, 'Composer: PSYQUI', 'the re-read replaces the cached metadata')

  teardown()
})

test('refreshSearchMetadata: a failed re-read keeps the previous tag evidence', async () => {
  setupMocks()
  initWebdav()
  await new Promise((resolve) => setTimeout(resolve, 0))

  const pathA = '/dav/files/user/Song A.flac'
  const stamp = 'Mon, 01 Jan 2024 00:00:00 GMT'
  const base = 'http://test.com|user'
  library.set([track({ trackId: 't1', title: 'Song A', artist: 'Artist', size: 111 })])
  updateMetadata({
    trackId: 't1', rating: 30, loved: false, fileType: 'flac', syncStatus: 'synced',
    lastModifiedLocally: 1, webdavPath: pathA, webdavLastModified: stamp, webdavBase: base,
  })
  mockEntries = [{ path: pathA, filename: 'Song A.flac', size: 111, lastModified: stamp }]
  mockComplete = true
  // Prior evidence the refresh must not destroy: an already-good cache entry.
  await db.webdavFileTags.put({
    id: `${base}\u0000${pathA}`,
    baseKey: base,
    path: pathA,
    size: 111,
    lastModified: stamp,
    metadata: fileMeta({ title: 'Song A', artist: 'Artist', composer: 'PSYQUI' }),
    status: 'ok',
    probedAt: 1,
  })
  // No mock metadata → the re-read throws (the offline/failed case).
  mockMeta = {}

  const res = await refreshSearchMetadata()
  assert.equal(res.ok, true)
  assert.equal(res.failed, 1, 'the failure is reported, not hidden')
  assert.equal(res.read, 0, 'a kept-on-failure file is not counted as read')

  const cached = await db.webdavFileTags.get(`${base}\u0000${pathA}`)
  assert.equal(cached?.status, 'ok', 'the failed read must not poison the entry')
  assert.equal(cached?.metadata?.composer, 'PSYQUI', 'prior tag evidence survives')
  assert.equal(cached?.metadata?.title, 'Song A')
  assert.equal(get(metadataCache).get('t1')?.rating, 30, 'the row is untouched by a failed read')

  teardown()
})
