// Pins the search-only file-tag text core (searchTextCore.ts): alias
// gathering (this taglib build exposes raw frame ids for some formats), URL
// stripping, the cap, and the ONE row projection that every writer uses.
//
// The example that motivated the feature: a file whose ONLY credit is inside
// the WebDAV DESCRIPTION free text (`Composer: PSYQUI`) with no COMPOSER frame.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  applySearchText,
  buildSearchText,
  collectTagText,
  COMPOSER_TAG_KEYS,
  DESCRIPTION_TAG_KEYS,
  SEARCH_TEXT_CAP,
  searchTextOf,
} from '../src/lib/searchTextCore'

// ── collectTagText ─────────────────────────────────────────────────────

test('collectTagText: gathers EVERY alias, deduped, case- and space-insensitive', () => {
  const props = {
    COMPOSER: 'PSYQUI',
    TCOM: ['PSYQUI', 'Another Writer'],
    'Love Rating': 'L',
  }
  assert.equal(collectTagText(props, COMPOSER_TAG_KEYS), 'PSYQUI Another Writer')
  // Key spelling differences (a frame id vs the canonical name) still resolve.
  assert.equal(collectTagText({ '©wrt': 'PSYQUI' }, COMPOSER_TAG_KEYS), 'PSYQUI')
  assert.equal(collectTagText({ Writer: 'PSYQUI' }, COMPOSER_TAG_KEYS), 'PSYQUI')
  assert.equal(collectTagText({ title: 'x' }, COMPOSER_TAG_KEYS), undefined)
})

test('collectTagText: an MP4 file exposes the description only as ©cmt', () => {
  const props = { '©cmt': 'Composer: PSYQUI', '©nam': 'パスファインダー' }
  assert.equal(collectTagText(props, DESCRIPTION_TAG_KEYS), 'Composer: PSYQUI')
  assert.equal(collectTagText(props, COMPOSER_TAG_KEYS), undefined, 'no role frame exists')
})

test('collectTagText: the user dump — credits live only in DESCRIPTION/SYNOPSIS', () => {
  // Copied shape of the reported file: role lines inside the description, a
  // date-only `date`, and no composer/lyricist/producer frames at all.
  const props: Record<string, unknown> = {
    album: 'TWO-DIMENSIONAL',
    artist: 'PSYQUI',
    date: '20261126',
    DESCRIPTION: 'Lyricist: ななひら\nComposer: PSYQUI\nProducer: PSYQUI',
    SYNOPSIS: 'DJ release',
    ENCODER: 'Lavf',
    language: 'jpn',
    PURL: 'https://example.com/release',
    title: 'パスファインダー',
  }
  assert.equal(collectTagText(props, COMPOSER_TAG_KEYS), undefined)
  assert.equal(
    collectTagText(props, DESCRIPTION_TAG_KEYS),
    'Lyricist: ななひら\nComposer: PSYQUI\nProducer: PSYQUI DJ release',
  )
  const text = searchTextOf({
    composer: undefined,
    lyricist: undefined,
    producer: undefined,
    description: collectTagText(props, DESCRIPTION_TAG_KEYS),
  })
  assert.match(text, /PSYQUI/)
  assert.match(text, /ななひら/)
})

// ── buildSearchText ────────────────────────────────────────────────────

test('buildSearchText: joins roles + description, strips URLs, collapses whitespace', () => {
  const text = buildSearchText({
    composer: 'PSYQUI',
    lyricist: ' ななひら ',
    producer: undefined,
    description: 'See https://example.com/x and\n\n  www.example.org/y  for credits',
  })
  assert.equal(text, 'PSYQUI ななひら See and for credits')
})

test('buildSearchText: nothing present yields the empty string (never a blank field)', () => {
  assert.equal(buildSearchText({}), '')
  assert.equal(buildSearchText({ composer: '   ', description: '' }), '')
})

test('buildSearchText: caps the text so a huge description cannot bloat the index', () => {
  const text = buildSearchText({ description: 'x'.repeat(SEARCH_TEXT_CAP * 2) })
  assert.equal(text.length, SEARCH_TEXT_CAP)
  const short = buildSearchText({ description: 'x'.repeat(SEARCH_TEXT_CAP * 2) }, 10)
  assert.equal(short.length, 10)
  assert.equal(buildSearchText({ description: 'abc' }, 0).length, 3, 'cap 0 = uncapped, not empty')
})

// ── applySearchText ───────────────────────────────────────────────────

test('applySearchText: sets searchText and NOTHING else; same object when unchanged', () => {
  const row = {
    trackId: 't1',
    rating: 90,
    loved: true,
    comments: 'user note',
    syncStatus: 'pending_sync' as const,
    webdavPath: '/a.flac',
  }
  const next = applySearchText(row, { description: 'Composer: PSYQUI' })
  assert.notEqual(next, row)
  assert.equal(next.searchText, 'Composer: PSYQUI')
  // Every other field survives verbatim — this is what makes the projection
  // safe on a pending-edit row (D4) and on a Navidrome re-seed.
  assert.deepEqual({ ...next, searchText: undefined }, { ...row, searchText: undefined })
  assert.equal(next.rating, 90)
  assert.equal(next.loved, true)
  assert.equal(next.comments, 'user note')
  assert.equal(next.syncStatus, 'pending_sync')

  const again = applySearchText(next, { description: 'Composer: PSYQUI' })
  assert.equal(again, next, 'identical text = no write')

  const cleared = applySearchText(next, {})
  assert.equal(cleared.searchText, undefined)
  assert.equal(cleared.rating, 90)
})
