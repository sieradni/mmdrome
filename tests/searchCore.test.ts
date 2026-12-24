// Pins the pure keyword-search core (searchCore.ts) shared by the
// Songs/Albums/Artists views and the auto-queue filter predicate: query
// tokenization (whitespace + quoted phrases), the AND-across-tokens /
// OR-across-fields matcher, and the normalizeForSearch folding
// (punctuation, diacritics; CJK voicing marks preserved).

import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  fieldsMatchQuery,
  foldTrackFields,
  highlightSegments,
  parseSearchQuery,
  rankTrackMatch,
  foldTrackSearchForms,
  trackMatchesQuery,
  trackMatchesQueryFast,
} from '../src/lib/searchCore'
import { foldMapForSearch } from '../src/lib/matchNormalize'
import { emptyFilterRuleSet, matchesFilterRuleSet } from '../src/lib/filterCore'
import { navidromeSongToTrack } from '../src/lib/navidromeApi'
import type { Track } from '../src/stores/appState'

const track = (over: Partial<Track> = {}): Track => ({
  trackId: 't1',
  title: 'Hey Jude',
  artist: 'The Beatles',
  album: 'Abbey Road',
  duration: 100,
  fileType: 'mp3',
  ...over,
})

// ── parseSearchQuery ───────────────────────────────────────────────────

test('parseSearchQuery: splits on whitespace, folds case/punctuation/diacritics, keeps order', () => {
  assert.deepEqual(parseSearchQuery('  Hey   JUDE '), ['hey', 'jude'])
  assert.deepEqual(parseSearchQuery("Don't Stop"), ['dont', 'stop'])
  assert.deepEqual(parseSearchQuery('Beyoncé'), ['beyonce'])
  assert.deepEqual(parseSearchQuery('AC/DC'), ['acdc'])
  assert.deepEqual(parseSearchQuery('バビロン'), ['バビロン'], 'CJK survives intact (voicing marks preserved)')
})

test('parseSearchQuery: quoted phrases become one token', () => {
  assert.deepEqual(parseSearchQuery('"hey jude" beatles'), ['hey jude', 'beatles'])
  assert.deepEqual(parseSearchQuery('"Don\'t Stop Me Now"'), ['dont stop me now'])
})

test('parseSearchQuery: empty and all-symbol queries yield no tokens', () => {
  assert.deepEqual(parseSearchQuery(''), [])
  assert.deepEqual(parseSearchQuery('   '), [])
  assert.deepEqual(parseSearchQuery('!!! 🎵'), [], 'tokens folding to "" are dropped — .includes("") would match everything')
  assert.deepEqual(parseSearchQuery('"!!! "'), [])
})

test('parseSearchQuery: unbalanced quote degrades gracefully', () => {
  assert.deepEqual(parseSearchQuery('"hey jude'), ['hey', 'jude'])
})

// ── fieldsMatchQuery ───────────────────────────────────────────────────

test('fieldsMatchQuery: AND across tokens, OR across fields, order-independent', () => {
  const fields = ['Hey Jude', 'The Beatles', 'Abbey Road']
  assert.equal(fieldsMatchQuery(fields, ['hey', 'beat']), true)
  assert.equal(fieldsMatchQuery(fields, ['beat', 'hey']), true, 'token order irrelevant')
  assert.equal(fieldsMatchQuery(fields, ['hey jude', 'abbey']), true, 'one token can span within one field')
  assert.equal(fieldsMatchQuery(fields, ['hey', 'stones']), false, 'every token must hit some field')
  assert.equal(fieldsMatchQuery(fields, ['abbey jude']), false, 'a token cannot span FIELD boundaries')
})

test('fieldsMatchQuery: empty token list passes everything; empty tokens are dropped', () => {
  assert.equal(fieldsMatchQuery(['Anything'], []), true)
  assert.equal(fieldsMatchQuery(['Anything'], ['!!!']), false, 'raw unnormalized tokens are taken literally — callers pass parseSearchQuery output, which drops all-symbol tokens before they get here')
  assert.equal(fieldsMatchQuery([], ['x']), false, 'no fields can never match a real token')
})

test('fieldsMatchQuery: folding applies to both sides', () => {
  assert.equal(fieldsMatchQuery(["Don't Stop Me Now"], ['dont stop']), true)
  assert.equal(fieldsMatchQuery(['Beyoncé'], ['beyonce']), true)
  assert.equal(fieldsMatchQuery(['AC/DC'], ['ac', 'dc']), true, 'separate tokens hit the punctuation-stripped field')
  assert.equal(fieldsMatchQuery(['AC/DC'], ['acdc']), true)
  assert.equal(fieldsMatchQuery(['AC/DC'], ['ac dc']), false, 'a phrase token must appear verbatim in ONE folded field — "ac dc" ⊄ "acdc"')
})

test('fieldsMatchQuery: CJK queries are plain substrings (voicing exact)', () => {
  assert.equal(fieldsMatchQuery(['ビートルズ - Let It Be'], ['ビートルズ']), true)
  assert.equal(fieldsMatchQuery(['バビロン'], ['ハビロン']), false, 'unvoiced variant must NOT match (dakuten not folded)')
  assert.equal(fieldsMatchQuery(['バビロン'], ['バビ']), true)
})

// ── trackMatchesQuery ──────────────────────────────────────────────────

test('trackMatchesQuery: multi-token cross-field match (the headline case)', () => {
  assert.equal(trackMatchesQuery(track(), parseSearchQuery('hey beatles')), true)
  assert.equal(trackMatchesQuery(track(), parseSearchQuery('beatles jude')), true)
  assert.equal(trackMatchesQuery(track(), parseSearchQuery('jude stones')), false)
})

test('trackMatchesQuery: searches title/artist/album/composer/albumArtist', () => {
  // (the registry also covers the server role credits — see the next case)
  const tokens = parseSearchQuery('lennon white')
  assert.equal(
    trackMatchesQuery(track({ composer: 'John Lennon', albumArtist: 'Various Artists', album: 'The White Album' }), tokens),
    true
  )
  assert.equal(trackMatchesQuery(track({ composer: 'John Lennon' }), tokens), false, 'each token needs its own field hit')
  assert.equal(
    trackMatchesQuery(track({ albumArtist: 'Various Artists' }), parseSearchQuery('various hey')),
    true,
    'albumArtist searchable (compilations)'
  )
})

// ── memoized folding + fast path ──────────────────────────────────────

test('trackMatchesQuery: every role credit the server reports is searchable', () => {
  // A credit that exists only as a role tag (no composer) must still be
  // findable — the registry treats each role as an equal-weight field.
  assert.equal(trackMatchesQuery(track({ lyricist: 'PSYQUI' }), parseSearchQuery('psyqui')), true)
  assert.equal(trackMatchesQuery(track({ producer: 'PSYQUI' }), parseSearchQuery('psyqui')), true)
  assert.equal(trackMatchesQuery(track({ performer: 'PSYQUI' }), parseSearchQuery('psyqui')), true)
  assert.equal(trackMatchesQuery(track({ composer: 'PSYQUI' }), parseSearchQuery('psyqui')), true)
  assert.equal(trackMatchesQuery(track(), parseSearchQuery('psyqui')), false)
})

test('a song is found by the credits Navidrome sends, without any file tags', () => {
  const t = navidromeSongToTrack({
    id: 'a', title: 'Song', artist: 'Singer', album: 'Album', duration: 100,
    displayComposer: 'Yoko Kanno',
    contributors: [
      { role: 'composer', artist: { id: '1', name: 'Yoko Kanno' } },
      { role: 'lyricist', artist: { id: '2', name: 'Tim Jensen' } },
    ],
  })
  assert.equal(trackMatchesQueryFast(t, parseSearchQuery('kanno')), true)
  assert.equal(trackMatchesQueryFast(t, parseSearchQuery('song jensen')), true)
  assert.equal(trackMatchesQueryFast(t, parseSearchQuery('uematsu')), false)

  const byComposer = (query: string) => matchesFilterRuleSet(
    t,
    { ...emptyFilterRuleSet(), clauses: [{ id: 'c', kind: 'text', field: 'composer', query }] },
    { ratingOf: () => 0, lovedOf: () => false },
  )
  assert.equal(byComposer('kanno'), true)
  assert.equal(byComposer('jensen'), false, 'the lyricist is not the composer')
})

test('trackMatchesQuery: the file-metadata extras text is a searchable field (weight 1)', () => {
  const t = track({ title: 'パスファインダー' })
  const extras = 'Composer: PSYQUI Lyricist: ななひら https://example.com/x'
  assert.equal(trackMatchesQuery(t, parseSearchQuery('psyqui')), false, 'without the extras it is unreachable')
  assert.equal(trackMatchesQuery(t, parseSearchQuery('psyqui'), extras), true)
  assert.equal(trackMatchesQuery(t, parseSearchQuery('psyqui clarinet'), extras), false, 'extras are one more field, not an always-match')
  // Ranking still prefers the real fields; extras are supporting evidence.
  const extrasOnly = rankTrackMatch(track({ title: 'X', artist: 'Y', album: 'Z' }), parseSearchQuery('psyqui'), extras)
  const titleHit = rankTrackMatch(track({ title: 'PSYQUI', artist: 'Y', album: 'Z' }), parseSearchQuery('psyqui'), extras)
  assert.ok(titleHit > extrasOnly, `${titleHit} > ${extrasOnly}`)
})

test('trackMatchesQueryFast agrees with trackMatchesQuery; foldTrackFields memoizes per object', () => {
  const t = track({ composer: 'John Lennon' })
  const tokens = parseSearchQuery('hey lennon')
  assert.equal(trackMatchesQueryFast(t, tokens), trackMatchesQuery(t, tokens))
  assert.deepEqual(
    foldTrackFields(t),
    // Registry order: title, artist, album, composer, albumArtist,
    // lyricist, producer, performer.
    ['hey jude', 'the beatles', 'abbey road', 'john lennon', '', '', '', '']
  )
  assert.equal(foldTrackFields(t), foldTrackFields(t), 'same array identity on repeat calls (memo hit)')
})

test('extras participate in the memo KEY: a changed extras string re-folds, the same one is a memo hit', () => {
  const t = track()
  const tokens = parseSearchQuery('psyqui')
  assert.equal(trackMatchesQueryFast(t, tokens), false)
  // The metadata row can gain its search text AFTER the track object was first
  // folded (a refresh mid-session) — the memo must not hide it.
  assert.equal(trackMatchesQueryFast(t, tokens, 'Composer: PSYQUI'), true)
  const withExtras = foldTrackSearchForms(t, 'Composer: PSYQUI')
  assert.equal(foldTrackSearchForms(t, 'Composer: PSYQUI'), withExtras, 'same extras = memo hit')
  assert.notEqual(foldTrackSearchForms(t, 'Composer: OTHER'), withExtras, 'different extras = fresh fold')
  assert.equal(foldTrackFields(t).length, 8, 'the base fold stays extras-free')
})

test('foldTrackFields: a NEW track object folds fresh (library reload), old objects collect via WeakMap', () => {
  assert.deepEqual(foldTrackFields(track({ title: 'A' })), ['a', 'the beatles', 'abbey road', '', '', '', '', ''])
})

// ── relevance ranking ─────────────────────────────────────────────────

test('rankTrackMatch: 0 means no match, verdict identical to the predicate', () => {
  assert.equal(rankTrackMatch(track(), parseSearchQuery('stones')), 0)
  assert.ok(rankTrackMatch(track(), parseSearchQuery('hey beatles')) > 0)
})

test('rankTrackMatch: exact field > word-start > substring at the same field weight', () => {
  const tokens = parseSearchQuery('jude')
  const exact = rankTrackMatch(track({ title: 'Jude' }), tokens)
  const wordStart = rankTrackMatch(track({ title: 'Jude Law' }), tokens)
  const substring = rankTrackMatch(track({ title: 'Prejudice' }), tokens)
  assert.ok(exact > wordStart, `${exact} > ${wordStart}`)
  assert.ok(wordStart > substring, `${wordStart} > ${substring}`)
})

test('rankTrackMatch: title hits outrank artist hits at the same quality', () => {
  const tokens = parseSearchQuery('beatles')
  const titleHit = rankTrackMatch(track({ title: 'Beatles' }), tokens)
  const artistHit = rankTrackMatch(track({ title: 'X', artist: 'The Beatles' }), tokens)
  assert.ok(titleHit > artistHit, `${titleHit} > ${artistHit}`)
})

test('rankTrackMatch: score sums over tokens — more field hits outrank fewer weaker ones', () => {
  const tokens = parseSearchQuery('jude beatles')
  const twoStrongHits = rankTrackMatch(track(), tokens) // title jude + artist beatles
  const twoWeakHits = rankTrackMatch(track({ title: 'X', composer: 'Jude' }), tokens) // composer jude + artist beatles
  assert.ok(twoStrongHits > twoWeakHits, `${twoStrongHits} > ${twoWeakHits}`)
})

// ── highlightSegments ─────────────────────────────────────────────────

/** Helper: build the fold map, highlight, and render to a marked-up string. */
function render(raw: string, query: string): string {
  const tokens = parseSearchQuery(query)
  const { folded, mapStart, mapEnd } = foldMapForSearch(raw)
  return highlightSegments(raw, folded, tokens, mapStart, mapEnd)
    .map((s) => (s.match ? `[${s.text}]` : s.text))
    .join('')
}

test('highlightSegments: plain and highlighted segments bracket the folded match', () => {
  assert.equal(render('/dav/Beatles/01 - Hey Jude.flac', 'jude'), '/dav/Beatles/01 - Hey [Jude].flac')
  assert.equal(render('/dav/Beatles/01 - Hey Jude.flac', 'beatles jude'), '/dav/[Beatles]/01 - Hey [Jude].flac')
  assert.equal(render("Don't Stop Me Now.mp3", 'dont'), "[Don't] Stop Me Now.mp3", 'the apostrophe is bracketed by its folded neighbors')
})

test('highlightSegments: no tokens or no match → one plain segment', () => {
  assert.equal(render('/a/b.flac', '!!!'), '/a/b.flac')
  assert.equal(render('/a/b.flac', 'xyz'), '/a/b.flac')
  assert.equal(render('', 'x'), '')
})

test('highlightSegments: CJK token highlights exactly the voiced characters', () => {
  assert.equal(render('/バビロン/01 - 曲名.flac', 'バビ'), '/[バビ]ロン/01 - 曲名.flac')
})

test('highlightSegments: a mismatched map degrades to one plain segment (never wrong highlights)', () => {
  const raw = 'Hey Jude'
  assert.deepEqual(
    highlightSegments(raw, 'wrong-fold', ['hey'], [0], [3]),
    [{ text: raw, match: false }],
  )
  assert.deepEqual(
    highlightSegments(raw, 'heyjude', ['hey'], [0], [1, 2]),
    [{ text: raw, match: false }],
    'wrong-length map also degrades',
  )
})

// ── Romanized search (Japanese script bridging, 2026-11-16) ────────────

test('romaji queries reach kana fields — tuyu / tsuyu / TUYU / つゆ all find ツユ', () => {
  const t = track({ title: 'ツユ', artist: 'ツユ', album: 'くらべられっ子' })
  for (const q of ['tuyu', 'tsuyu', 'TUYU', 'つゆ']) {
    assert.equal(trackMatchesQuery(t, parseSearchQuery(q)), true, q)
  }
  assert.equal(trackMatchesQueryFast(t, parseSearchQuery('tuyu')), true)
  assert.ok(rankTrackMatch(t, parseSearchQuery('tuyu')) > 0)
})

test('katakana and hiragana are the same title to search', () => {
  assert.equal(trackMatchesQuery(track({ title: 'つゆ' }), parseSearchQuery('tsuyu')), true)
  assert.equal(trackMatchesQuery(track({ title: 'ツユ' }), parseSearchQuery('tsuyu')), true)
})

test('a kana query reaches a Latin field (the reading is the bridge)', () => {
  assert.equal(trackMatchesQuery(track({ title: 'Tsuyu' }), parseSearchQuery('つゆ')), true)
})

test('romanized search keeps voicing exact and does not invent kanji readings', () => {
  assert.equal(trackMatchesQuery(track({ title: 'バビロン' }), parseSearchQuery('babiron')), true)
  assert.equal(trackMatchesQuery(track({ title: 'バビロン' }), parseSearchQuery('habiron')), false)
  assert.equal(trackMatchesQuery(track({ title: 'ハビロン' }), parseSearchQuery('babiron')), false)
  // Kanji has no reading dictionary: a real kana reading works, a guessed kanji
  // reading does not (the documented limit of the kana bridge).
  assert.equal(trackMatchesQuery(track({ title: '日本語のタイトル' }), parseSearchQuery('taitoru')), true)
  assert.equal(trackMatchesQuery(track({ title: '日本語のタイトル' }), parseSearchQuery('nihongo')), false)
})

test('Latin search keeps its literal semantics (no romaji rewrite of Latin fields)', () => {
  assert.equal(trackMatchesQuery(track({ title: 'Tuesday' }), parseSearchQuery('tuesday')), true)
  assert.equal(trackMatchesQuery(track({ title: 'Tuesday' }), parseSearchQuery('tsuesday')), false)
})

test('rank agrees with the predicate on romaji hits (a positive score is exactly a match)', () => {
  const tokens = parseSearchQuery('tuyu')
  for (const title of ['ツユ', 'Tsuyu', 'TUYU', 'Hey Jude']) {
    const t = track({ title })
    assert.equal(rankTrackMatch(t, tokens) > 0, trackMatchesQueryFast(t, tokens), title)
  }
})

test('File Matching fields get the same bridge (kana path, romaji query)', () => {
  const fields = ['/dav/files/user/ミュージック/ツユ - くらべられっ子.flac']
  assert.equal(fieldsMatchQuery(fields, parseSearchQuery('tuyu')), true)
  assert.equal(fieldsMatchQuery(fields, parseSearchQuery('kurabe')), true)
  assert.equal(fieldsMatchQuery(fields, parseSearchQuery('ramen')), false)
})
