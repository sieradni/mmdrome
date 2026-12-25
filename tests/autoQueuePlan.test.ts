// Pins the pure auto-queue fill decision (the extracted half of the old
import { sortOf } from '../src/lib/sortCore'
// QueueManager._buildPool): the filter predicate, the shared-sort rank map,
// the anchor rotation, and the tier-1/2/3 admission + ordering plan. The
// manager glue (queue write + saveQueue + wrapNotice) is a thin interpreter
// of this plan, pinned separately by queueManagerFill.test.ts.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  matchesAutoQueueFilters,
  buildOrderRank,
  rotateAfterAnchor,
  handOrderRule,
  resolveHandOrder,
  planAutoQueueFill,
  planRepeatPass,
  planApplyLibraryToAutoQueue,
  type AutoQueuePlanState,
} from '../src/lib/autoQueuePlan'
import type { AutoQueueFilters, AutoQueueFilterFields, Track } from '../src/stores/appState'
import type { LibraryFilterState, LibrarySortKey } from '../src/lib/libraryFilters'
import type { LocalMetadataStore } from '../src/lib/db'
import {
  emptyFilterRuleSet,
  type RangeFilterClause,
  type RangeFilterField,
  type TextFilterClause,
  type TextFilterField,
} from '../src/lib/filterCore'

const track = (id: string, over: Partial<Track> = {}): Track => ({
  trackId: id,
  title: `T${id}`,
  artist: 'Artist A',
  album: 'Album X',
  duration: 100,
  fileType: 'mp3',
  ...over,
})

// `Record<string, unknown>` widens the string-numeral call sites (year/length
// bounds arrive as strings, exactly as the persisted row can contain them).
const filters = (over: Record<string, unknown> = {}): AutoQueueFilters => ({
  minRating: 0,
  maxRating: 100,
  lovedOnly: false,
  clauses: [],
  ...over,
}) as AutoQueueFilters

function textClause(field: TextFilterField, query: string): TextFilterClause {
  return { id: `c-${field}`, kind: 'text', field, query }
}

function rangeClause(field: RangeFilterField, min: number | null, max: number | null): RangeFilterClause {
  return { id: `c-${field}`, kind: 'range', field, min, max }
}

const metaOf = (rows: [string, number, boolean?][]): Map<string, LocalMetadataStore> =>
  new Map(rows.map(([trackId, rating, loved = false]) => [trackId, {
    trackId, rating, loved, fileType: 'mp3', syncStatus: 'synced' as const, lastModifiedLocally: 0,
  }]))

const lib = (ts: Track[]): Track[] => ts

// ── matchesAutoQueueFilters ────────────────────────────────────────────

test('rating: within range passes; out of range fails; unrated passes the default 0..100', () => {
  const meta = metaOf([['t2', 80], ['t3', 100]])
  assert.equal(matchesAutoQueueFilters(track('t1'), filters(), meta), true, 'unrated passes default range')
  assert.equal(matchesAutoQueueFilters(track('t2'), filters(), meta), true)
  assert.equal(matchesAutoQueueFilters(track('t2'), filters({ minRating: 90 }), meta), false, 'below min fails')
  assert.equal(matchesAutoQueueFilters(track('t3'), filters({ maxRating: 99 }), meta), false, 'above max fails')
  assert.equal(matchesAutoQueueFilters(track('t1'), filters({ minRating: 1 }), meta), false, 'unrated fails minRating >= 1')
  assert.equal(matchesAutoQueueFilters(track('t2'), filters({ minRating: 0, maxRating: 0 }), meta), false, 'the only-unrated filter excludes rated')
})

test('lovedOnly requires the cached loved flag', () => {
  const meta = metaOf([['t2', 0, true]])
  assert.equal(matchesAutoQueueFilters(track('t2'), filters({ lovedOnly: true }), meta), true)
  assert.equal(matchesAutoQueueFilters(track('t1'), filters({ lovedOnly: true }), meta), false, 'unloved/unrated fails')
})

test('an available-offline clause admits stored ids and fails closed without a snapshot', () => {
  const meta = metaOf([])
  const onlyOffline = filters({ clauses: [{ id: 'c-offline', kind: 'boolean', field: 'offline', value: true }] })
  assert.equal(matchesAutoQueueFilters(track('t1'), onlyOffline, meta, new Set(['t1'])), true)
  assert.equal(matchesAutoQueueFilters(track('t2'), onlyOffline, meta, new Set(['t1'])), false)
  assert.equal(matchesAutoQueueFilters(track('t1'), onlyOffline, meta), false, 'no snapshot → nothing matches')
  const exclude = filters({ clauses: [{ id: 'c-offline', kind: 'boolean', field: 'offline', value: false }] })
  assert.equal(matchesAutoQueueFilters(track('t2'), exclude, meta, new Set(['t1'])), true)
})

test('year bounds: out-of-range fails; a track without a year is excluded by EITHER bound', () => {
  const meta = metaOf([])
  const both = filters({ clauses: [rangeClause('year', 1990, 2010)] })
  assert.equal(matchesAutoQueueFilters(track('t1', { year: 2000 }), both, meta), true)
  assert.equal(matchesAutoQueueFilters(track('t1', { year: 1980 }), filters({ clauses: [rangeClause('year', 1990, null)] }), meta), false)
  assert.equal(matchesAutoQueueFilters(track('t1', { year: 2020 }), filters({ clauses: [rangeClause('year', null, 2010)] }), meta), false)
  // A missing year fails BOTH a lower and an upper bound — an unknown year
  // cannot honestly satisfy a year range.
  assert.equal(matchesAutoQueueFilters(track('t1'), filters({ clauses: [rangeClause('year', 1990, null)] }), meta), false)
  assert.equal(matchesAutoQueueFilters(track('t1'), filters({ clauses: [rangeClause('year', null, 2010)] }), meta), false)
  assert.equal(matchesAutoQueueFilters(track('t1'), both, meta), false)
})

test('length bounds: out-of-range fails; fully open bounds pass', () => {
  const meta = metaOf([])
  assert.equal(matchesAutoQueueFilters(track('t1', { duration: 200 }), filters({ clauses: [rangeClause('length', 100, 300)] }), meta), true)
  assert.equal(matchesAutoQueueFilters(track('t1', { duration: 50 }), filters({ clauses: [rangeClause('length', 100, null)] }), meta), false)
  assert.equal(matchesAutoQueueFilters(track('t1', { duration: 400 }), filters({ clauses: [rangeClause('length', null, 300)] }), meta), false)
  assert.equal(matchesAutoQueueFilters(track('t1', { duration: 400 }), filters({ clauses: [rangeClause('length', null, null)] }), meta), true, 'an open clause is a no-op')
})

test('album/artist scopes match exactly; absent scope passes', () => {
  const meta = metaOf([])
  const t = track('t1', { album: 'Album X', albumId: 'x', artist: 'Artist A' })
  assert.equal(matchesAutoQueueFilters(t, filters({ albumScope: { key: 'id:x', name: 'Album X' } }), meta), true)
  assert.equal(matchesAutoQueueFilters(t, filters({ albumScope: { key: 'id:y', name: 'Album X' } }), meta), false)
  assert.equal(matchesAutoQueueFilters(t, filters({ artistScope: 'Artist A' }), meta), true)
  assert.equal(matchesAutoQueueFilters(t, filters({ artistScope: 'Artist B' }), meta), false)
  assert.equal(matchesAutoQueueFilters(t, filters(), meta), true)
})

test('a genre clause is fuzzy and scoped to the genre field', () => {
  const meta = metaOf([])
  assert.equal(matchesAutoQueueFilters(track('t1', { genre: 'Alt Rock / Indie' }), filters({ clauses: [textClause('genre', 'alt roc')] }), meta), true)
  assert.equal(matchesAutoQueueFilters(track('t1', { genre: 'Jazz' }), filters({ clauses: [textClause('genre', 'rock')] }), meta), false)
  assert.equal(matchesAutoQueueFilters(track('t1', { title: 'Rock', genre: 'Jazz' }), filters({ clauses: [textClause('genre', 'rock')] }), meta), false, 'a title hit cannot satisfy a genre filter')
  assert.equal(matchesAutoQueueFilters(track('t1', { genre: 'Jazz' }), filters({ clauses: [textClause('genre', '"jass"')] }), meta), false, 'quoted = exact')
})

test('searchQuery matches title/artist/album/composer substrings, case- and trim-insensitive', () => {
  const meta = metaOf([])
  assert.equal(matchesAutoQueueFilters(track('t1', { title: 'Hey Jude' }), filters({ searchQuery: 'hey' }), meta), true)
  assert.equal(matchesAutoQueueFilters(track('t2', { artist: 'The Beatles' }), filters({ searchQuery: '  beatles ' }), meta), true)
  assert.equal(matchesAutoQueueFilters(track('t3', { album: 'Abbey Road' }), filters({ searchQuery: 'abbey' }), meta), true)
  assert.equal(matchesAutoQueueFilters(track('t4', { composer: 'Lennon' }), filters({ searchQuery: 'lennon' }), meta), true)
  assert.equal(matchesAutoQueueFilters(track('t5', { title: 'Hey Jude' }), filters({ searchQuery: 'strawberry' }), meta), false)
  assert.equal(matchesAutoQueueFilters(track('t6'), filters({ searchQuery: '' }), meta), true, 'empty search passes')
  assert.equal(matchesAutoQueueFilters(track('t6'), filters({ searchQuery: undefined }), meta), true)
})

test('searchQuery is keyword-token based: every token must hit some field, order-free', () => {
  const meta = metaOf([])
  const t = track('t1', { title: 'Hey Jude', artist: 'The Beatles', album: 'Abbey Road' })
  assert.equal(matchesAutoQueueFilters(t, filters({ searchQuery: 'hey beatles' }), meta), true)
  assert.equal(matchesAutoQueueFilters(t, filters({ searchQuery: 'beatles jude' }), meta), true)
  assert.equal(matchesAutoQueueFilters(t, filters({ searchQuery: 'beat abbey' }), meta), true, 'tokens are field substrings')
  assert.equal(matchesAutoQueueFilters(t, filters({ searchQuery: 'hey stones' }), meta), false, 'every token must match somewhere')
  assert.equal(matchesAutoQueueFilters(t, filters({ searchQuery: '"hey jude" beatles' }), meta), true, 'quoted phrase stays one token')
  assert.equal(matchesAutoQueueFilters(t, filters({ searchQuery: '"jude hey" beatles' }), meta), false, 'a phrase must be contiguous within one field')
})

test('searchQuery folds punctuation and diacritics; all-symbol tokens pass everything', () => {
  const meta = metaOf([])
  assert.equal(matchesAutoQueueFilters(track('t1', { title: "Don't Stop Me Now" }), filters({ searchQuery: 'dont stop' }), meta), true)
  assert.equal(matchesAutoQueueFilters(track('t2', { artist: 'Beyoncé' }), filters({ searchQuery: 'beyonce' }), meta), true)
  assert.equal(matchesAutoQueueFilters(track('t3', { artist: 'AC/DC' }), filters({ searchQuery: 'ac dc' }), meta), true)
  assert.equal(matchesAutoQueueFilters(track('t4', { title: 'バビロン' }), filters({ searchQuery: 'バビロン' }), meta), true, 'CJK voicing preserved')
  assert.equal(matchesAutoQueueFilters(track('t5', { title: 'Anything' }), filters({ searchQuery: '!!!' }), meta), true, 'all-symbol tokens are dropped (never a vacuous includes(""))')
})

// ── buildOrderRank ─────────────────────────────────────────────────────

test('buildOrderRank: no sort keeps library order; ranks are SORTED POSITIONS (the B7 fix)', () => {
  const ts = [track('a'), track('b'), track('c')]
  const meta = metaOf([['a', 10], ['b', 90], ['c', 10]])
  const none = buildOrderRank(ts, sortOf(null, true), meta)
  assert.deepEqual([...none.entries()], [['a', 0], ['b', 1], ['c', 2]], 'no sort = library order')
  const asc = buildOrderRank(ts, sortOf('rating', true), meta)
  assert.deepEqual([...asc.entries()], [['a', 0], ['c', 1], ['b', 2]], 'rating asc ranks by sorted position (a,c tie broken by index)')
  const desc = buildOrderRank(ts, sortOf('rating', false), meta)
  assert.deepEqual([...desc.entries()], [['b', 0], ['c', 1], ['a', 2]], 'rating desc ranks by sorted position; TIES MIRROR THE ARROW (c before a)')
  const year = buildOrderRank(ts, sortOf('year', true), meta)
  assert.deepEqual([...year.entries()], [['a', 0], ['b', 1], ['c', 2]], 'missing years tie → library order')
})

test('buildOrderRank: added sorts by createdAt; undated tracks are oldest', () => {
  const ts = [
    track('old', { createdAt: 1000 }),
    track('new', { createdAt: 5000 }),
    track('mid', { createdAt: 3000 }),
    track('undated'),
  ]
  const meta = metaOf([])
  const asc = buildOrderRank(ts, sortOf('added', true), meta)
  assert.deepEqual([...asc.keys()], ['undated', 'old', 'mid', 'new'], 'asc = oldest first, undated (0) leads')
  const desc = buildOrderRank(ts, sortOf('added', false), meta)
  assert.deepEqual([...desc.keys()], ['new', 'mid', 'old', 'undated'], 'desc = newest first, undated last')
})

test('buildOrderRank: a fully-tied library mirrors the arrow (the "flip does nothing" fix)', () => {
  // Unrated library: every comparison ties, so the tie-break IS the order.
  const ts = [track('a'), track('b'), track('c'), track('d')]
  const meta = metaOf([])
  const asc = buildOrderRank(ts, sortOf('rating', true), meta)
  const desc = buildOrderRank(ts, sortOf('rating', false), meta)
  assert.deepEqual([...asc.keys()], ['a', 'b', 'c', 'd'], 'asc = library order')
  assert.deepEqual([...desc.keys()], ['d', 'c', 'b', 'a'], 'desc = REVERSED library order — the arrow must always answer')
})

// ── rotateAfterAnchor ──────────────────────────────────────────────────

// --- D6 repeat pass (queue step 6) ----------------------------------------

test('planRepeatPass cycles the section in order, balanced from its head', () => {
  // Unique candidates are admitted by the planner; the repeat pass is what
  // makes an exhausted pool still fill. Cycling from the HEAD (not repeating
  // the last row) is what keeps the copies balanced.
  assert.deepEqual(planRepeatPass(['a', 'b', 'c'], 5), ['a', 'b', 'c', 'a', 'b'])
  assert.deepEqual(planRepeatPass(['a'], 3), ['a', 'a', 'a'], 'a one-row section repeats that row')
})

test('planRepeatPass never invents a row: nothing to cycle or no vacancy yields []', () => {
  assert.deepEqual(planRepeatPass([], 10), [], 'an empty filter match means an empty tail, not a phantom row')
  assert.deepEqual(planRepeatPass(['a', 'b'], 0), [])
  assert.deepEqual(planRepeatPass(['a', 'b'], -1), [])
})

test('planRepeatPass is deterministic and does not mutate its input', () => {
  const section = ['x', 'y']
  const frozen = JSON.stringify(section)
  assert.deepEqual(planRepeatPass(section, 4), planRepeatPass(section, 4))
  assert.equal(JSON.stringify(section), frozen)
})

test('rotateAfterAnchor truth table', () => {
  const pos = new Map([['a', 0], ['b', 1], ['c', 2]])
  // splitAt > 0: rotate so the first track after the anchor leads.
  assert.deepEqual(rotateAfterAnchor([{ trackId: 'a' }, { trackId: 'b' }, { trackId: 'c' }], pos, 'a').pool.map((t) => t.trackId), ['b', 'c', 'a'])
  assert.equal(rotateAfterAnchor([{ trackId: 'a' }, { trackId: 'b' }], pos, 'a').wrapNotice, false)
  // splitAt === 0: first candidate already follows the anchor — unchanged.
  assert.deepEqual(rotateAfterAnchor([{ trackId: 'b' }, { trackId: 'c' }], pos, 'a').pool.map((t) => t.trackId), ['b', 'c'])
  // splitAt < 0: nothing ranks after the anchor — wrap notice.
  assert.deepEqual(rotateAfterAnchor([{ trackId: 'a' }, { trackId: 'b' }], pos, 'c').pool.map((t) => t.trackId), ['a', 'b'])
  assert.equal(rotateAfterAnchor([{ trackId: 'a' }, { trackId: 'b' }], pos, 'c').wrapNotice, true)
  // No anchor / unknown anchor / empty pool: unchanged, no notice.
  assert.equal(rotateAfterAnchor([{ trackId: 'a' }], pos, undefined).wrapNotice, false)
  assert.equal(rotateAfterAnchor([{ trackId: 'a' }], pos, 'zzz').wrapNotice, false)
  assert.deepEqual(rotateAfterAnchor([], pos, 'a'), { pool: [], wrapNotice: false })
})

// ── planAutoQueueFill ──────────────────────────────────────────────────

function state(over: Partial<AutoQueuePlanState> = {}): AutoQueuePlanState {
  return {
    library: [],
    userQueue: [],
    autoQueue: [],
    recentTrackIds: [],
    activeId: undefined,
    activeAutoIndex: -1,
    sort: sortOf(),
    filters: filters(),
    meta: new Map(),
    ...over,
  }
}

test('tier 1: fresh tracks fill first; the user-queued track is excluded', () => {
  // shuffle: true pins the RAW tier order — non-shuffle mode re-sorts the pool
  // by rank (even with no sort: library order), which is asserted separately.
  const ts = lib(['t1', 't2', 't3', 't4', 't5', 't6'].map((id) => track(id)))
  const plan = planAutoQueueFill(state({ library: ts, userQueue: ['t1'], activeId: 't1', sort: sortOf('random') }), 50, { keepAuto: true })
  assert.deepEqual(plan.kept, [])
  assert.deepEqual(plan.pool.map((t) => t.trackId), ['t2', 't3', 't4', 't5', 't6'], 'user-queued t1 excluded (activeId + tier 1)')
  assert.equal(plan.shuffle, true)
  assert.equal(plan.wrapNotice, false)
  assert.deepEqual(plan.tiers, { 1: ['t2', 't3', 't4', 't5', 't6'], 2: [], 3: [] }, 'all fresh admits are tier 1')
})

test('tier 2 admits cooling-down tracks when the fresh pool is short', () => {
  const ts = lib(['t1', 't2', 't3', 't4', 't5', 't6'].map((id) => track(id)))
  const plan = planAutoQueueFill(state({ library: ts, recentTrackIds: ['t4', 't5'], sort: sortOf('random') }), 50, { keepAuto: true })
  // tier1 = t1,t2,t3,t6 (t4,t5 cooling); tier2 appends t4,t5 in library order.
  assert.deepEqual(plan.pool.map((t) => t.trackId), ['t1', 't2', 't3', 't6', 't4', 't5'])
  assert.deepEqual(plan.tiers, { 1: ['t1', 't2', 't3', 't6'], 2: ['t4', 't5'], 3: [] })
})

test('tier 3 recycles user-queued + recent tracks and excludes the active id (B4)', () => {
  const ts = lib(['t1', 't2', 't3', 't4', 't5', 't6'].map((id) => track(id)))
  const plan = planAutoQueueFill(state({
    library: ts,
    userQueue: ['t1'],
    autoQueue: ['t2'],
    recentTrackIds: ['t3', 't4'],
    activeId: 't2',
    sort: sortOf('random'),
  }), 50, { keepAuto: true })
  // kept = [t2]; inAuto excludes t2 from every tier.
  // tier1 = t5,t6 (t1 inUser, t2 inAuto, t3/t4 recent)
  // tier2 = t3,t4; tier3 = t1 (user-queued recycling); t2 (activeId) never re-enters.
  assert.deepEqual(plan.kept, ['t2'])
  assert.deepEqual(plan.pool.map((t) => t.trackId), ['t5', 't6', 't3', 't4', 't1'])
  assert.deepEqual(plan.tiers, { 1: ['t5', 't6'], 2: ['t3', 't4'], 3: ['t1'] })
})

test('kept is pruned when filters tighten, and a full queue keeps every row in place', () => {
  const ts = lib(['t1', 't2', 't3', 't4', 't5', 't6'].map((id) => track(id)))
  const meta = metaOf([['t2', 80]])
  // First pass at default filters: everything auto-queued except t1 (which is
  // the playing track — activeId excludes it from the rotation tier).
  const loose = planAutoQueueFill(state({ library: ts, userQueue: ['t1'], meta, activeId: 't1' }), 50, { keepAuto: true })
  assert.deepEqual(loose.pool.map((t) => t.trackId), ['t2', 't3', 't4', 't5', 't6'])
  assert.deepEqual(loose.tiers[1], ['t2', 't3', 't4', 't5', 't6'], 'default filters: everything fresh is tier 1')
  // Tighten to minRating 50: only t2 (rating 80) matches — kept = [t2], pool empty.
  const tight = planAutoQueueFill(state({ library: ts, userQueue: ['t1'], autoQueue: ['t2', 't3', 't4', 't5', 't6'], meta, activeId: 't1', filters: filters({ minRating: 50 }) }), 50, { keepAuto: true })
  assert.deepEqual(tight.kept, ['t2'])
  assert.deepEqual(tight.pool, [])
  assert.equal(tight.wrapNotice, false, 'empty pool never carries a wrap hint')
  // Queue already full of MATCHING tracks (50 queued of a 60-track library).
  // The ordered fill always derives the continuation (that is how it knows the
  // queued rows are still in place), so there is no early-return shortcut:
  // every queued row stays, and the pool is what comes AFTER them (the caller
  // takes `needed === 0` of it).
  const many = lib(Array.from({ length: 60 }, (_, i) => track(`t${i + 1}`)))
  const full = planAutoQueueFill(state({ library: many, autoQueue: Array.from({ length: 50 }, (_, i) => `t${i + 1}`) }), 50, { keepAuto: true })
  assert.deepEqual(full.kept, Array.from({ length: 50 }, (_, i) => `t${i + 1}`), 'all 50 queued tracks are still the head of the order')
  assert.deepEqual(full.pool.map((t) => t.trackId), Array.from({ length: 10 }, (_, i) => `t${i + 51}`), 'the pool continues after the kept run')
  assert.equal(full.wrapNotice, false)
})

test('searchQuery is a persisted filter: it constrains the pool like any other field', () => {
  const ts = lib([
    track('b1', { artist: 'The Beatles' }),
    track('s1', { artist: 'The Stones' }),
  ])
  const plan = planAutoQueueFill(state({ library: ts, filters: filters({ searchQuery: 'beat' }) }), 50, { keepAuto: true })
  assert.deepEqual(plan.pool.map((t) => t.trackId), ['b1'])
})

test('non-shuffle ordering follows the shared sort and rotates after the last user entry', () => {
  // Library order is deliberately SCRAMBLED vs. the rating-sorted order so the
  // B7 fix (rank by sorted position) is observable — with the old library-
  // index ranks this pool came out in scrambled order with no wrap hint.
  const ts = lib(['c', 'e', 'a', 'f', 'b', 'd'].map((id) => track(id)))
  const meta = metaOf([['a', 10], ['b', 20], ['c', 30], ['d', 40], ['e', 50], ['f', 100]])
  const plan = planAutoQueueFill(state({
    library: ts, userQueue: ['f'], meta,
    sort: sortOf('rating', true),
  }), 50, { keepAuto: true })
  // Fresh tier = c,e,a,b,d (f is user-queued); the rotation tier recycles f
  // (B4) because the pool is short. Sorted by rating asc → a..f; nothing ranks
  // after the anchor f, so the rotation wraps from the top (wrapNotice).
  assert.deepEqual(plan.pool.map((t) => t.trackId), ['a', 'b', 'c', 'd', 'e', 'f'])
  assert.equal(plan.wrapNotice, true)
})

test('shuffle is reported as data, not applied', () => {
  const ts = lib(['t1', 't2', 't3'].map((id) => track(id)))
  const plan = planAutoQueueFill(state({ library: ts, sort: sortOf('random') }), 50, { keepAuto: true })
  assert.equal(plan.shuffle, true)
  assert.equal(plan.wrapNotice, false, 'shuffle clears the wrap hint')
  assert.deepEqual([...plan.pool].map((t) => t.trackId).sort(), ['t1', 't2', 't3'], 'pool intact; permutation is the caller\'s job')
})

test('rebuild (keepAuto false) admits the old auto tracks as ordinary pool members', () => {
  const ts = lib(['t1', 't2', 't3', 't4'].map((id) => track(id)))
  const plan = planAutoQueueFill(state({ library: ts, autoQueue: ['t1', 't2'] }), 50, { keepAuto: false })
  assert.deepEqual(plan.kept, [])
  assert.deepEqual(plan.pool.map((t) => t.trackId), ['t1', 't2', 't3', 't4'], 'old auto tracks re-enter on a rebuild')
})

// ── apply-to-auto-queue plan (2026-09-29 decoupling) ───────────────────

const libFilters = (over: Partial<LibraryFilterState> = {}): LibraryFilterState => ({
  filterOpen: false, sortOpen: false,
  ...emptyFilterRuleSet(),
  sort: sortOf(null, true),
  ...over,
})

const autoFields = (over: Partial<AutoQueueFilterFields> = {}): AutoQueueFilterFields => ({
  ...emptyFilterRuleSet(),
  ...over,
})

const autoSortOf = (key: LibrarySortKey | null, asc = true) => sortOf(key, asc)

const autoQueueSettingsDiffer = (...args: Parameters<typeof planApplyLibraryToAutoQueue>): boolean =>
  Object.keys(planApplyLibraryToAutoQueue(...args)).length > 0

test('differ: identical settings → false; any shared field drift → true', () => {
  const f = autoFields()
  const s = autoSortOf(null)
  assert.equal(autoQueueSettingsDiffer(libFilters(), f, s), false, 'defaults agree')
  assert.equal(autoQueueSettingsDiffer(libFilters({ minRating: 40 }), f, s), true)
  assert.equal(autoQueueSettingsDiffer(libFilters({ maxRating: 60 }), f, s), true)
  assert.equal(autoQueueSettingsDiffer(libFilters({ lovedOnly: true }), f, s), true)
  assert.equal(autoQueueSettingsDiffer(libFilters({ clauses: [textClause('genre', 'Rock')] }), f, s), true)
  assert.equal(autoQueueSettingsDiffer(libFilters({ clauses: [rangeClause('year', 1990, null)] }), f, s), true)
  assert.equal(autoQueueSettingsDiffer(libFilters({ clauses: [rangeClause('length', 90, null)] }), f, s), true)
  assert.equal(autoQueueSettingsDiffer(libFilters({ sort: sortOf('year', true) }), f, s), true)
  // Direction with NO active key is meaningless — not a difference.
  assert.equal(autoQueueSettingsDiffer(libFilters({ sort: sortOf() }), f, s), false, 'sortAsc ignored without a key')
})

test('differ: UI flags, searchQuery and scope are never compared', () => {
  const f = autoFields({ searchQuery: 'beatles' })
  const s = autoSortOf(null)
  assert.equal(autoQueueSettingsDiffer(libFilters({ filterOpen: true, sortOpen: true }), f, s), false, 'panel flags ignored')
  // Auto-only state (searchQuery here; the session scope never reaches the
  // fields row) must not make the button appear.
  assert.equal(autoQueueSettingsDiffer(libFilters(), f, s), false)
})

test('apply plan: copies only the store that differs; searchQuery preserved', () => {
  const f = autoFields({ searchQuery: 'beatles', clauses: [rangeClause('length', 60, null)] })
  const s = autoSortOf(null)
  const plan = planApplyLibraryToAutoQueue(libFilters({ clauses: [rangeClause('length', 120, null)] }), f, s)
  assert.ok(plan.filters, 'filter drift → filters planned')
  const length = plan.filters?.clauses.find((c) => c.field === 'length')
  assert.ok(length?.kind === 'range')
  assert.equal(length.min, 120, 'the library value wins')
  assert.equal(length.max, null, 'an open side stays open')
  assert.equal('searchQuery' in (plan.filters ?? {}), false, 'searchQuery is NOT part of the plan shape')
  assert.equal(plan.sort, undefined, 'no sort drift → no sort write')

  const sortOnly = planApplyLibraryToAutoQueue(libFilters({ sort: sortOf('year', false) }), autoFields(), s)
  assert.equal(sortOnly.filters, undefined, 'no filter drift → no filter write')
  assert.deepEqual(sortOnly.sort, sortOf('year', false))
})

test('apply plan: identical settings plan nothing (the button is hidden)', () => {
  const plan = planApplyLibraryToAutoQueue(libFilters({ sort: sortOf('rating', true) }), autoFields(), autoSortOf('rating', true))
  assert.equal(plan.filters, undefined)
  assert.equal(plan.sort, undefined)
  assert.equal(autoQueueSettingsDiffer(libFilters({ sort: sortOf('rating', true) }), autoFields(), autoSortOf('rating', true)), false)
})

test('apply plan: direction-only drift under an active key plans a sort write', () => {
  const plan = planApplyLibraryToAutoQueue(libFilters({ sort: sortOf('rating', false) }), autoFields(), autoSortOf('rating', true))
  assert.deepEqual(plan.sort, sortOf('rating', false))
})

test('apply plan: clause IDs and clause ORDER are not part of the comparison', () => {
  const a = autoFields({ clauses: [{ id: 'one', kind: 'range', field: 'year', min: 1990, max: null }] })
  const b = libFilters({ clauses: [{ id: 'two', kind: 'range', field: 'year', min: 1990, max: null }] })
  assert.equal(autoQueueSettingsDiffer(b, a, autoSortOf(null)), false, 'the same filter under another id is the same filter')
})

// ── the ordered continuation (2026-10-24) ──────────────────────────────
// Non-shuffle keepAuto is not "keep whatever is queued": the tail is the next
// rows of the filtered+sorted set from the anchor (the user-queue tail), and
// `kept` is only the leading run that order still starts with.

const AQ = (): Track[] => [
  track('aq1', { createdAt: Date.parse('2023-03-01T00:00:00Z') }),
  track('aq2', { createdAt: Date.parse('2023-01-01T00:00:00Z') }),
  track('aq3', { createdAt: Date.parse('2023-06-01T00:00:00Z') }),
  track('aq4', { createdAt: Date.parse('2023-02-01T00:00:00Z') }),
  track('aq5', { createdAt: Date.parse('2023-05-01T00:00:00Z') }),
  track('aq6', { createdAt: Date.parse('2023-04-01T00:00:00Z') }),
]
const ADDED_DESC = sortOf('added', false)
const ids = (ts: Track[]): string[] => ts.map((t) => t.trackId)

test('a moved anchor re-derives the kept run instead of keeping the stale prefix', () => {
  // Playing aq1 with Added ↓ leaves the tail aq4, aq2, aq3, aq5, aq6 (the
  // order continues from aq1). A press on aq5 moves the anchor there.
  const ts = AQ()
  const plan = planAutoQueueFill(state({
    library: ts,
    userQueue: ['aq1', 'aq5'],
    autoQueue: ['aq4', 'aq2', 'aq3', 'aq6'],
    recentTrackIds: ['aq1'],
    activeId: 'aq5',
    sort: ADDED_DESC,
  }), 50, { keepAuto: true })

  // Added ↓ = aq3, aq5, aq6, aq1, aq4, aq2 → after aq5: aq6, aq1 (user), aq4,
  // aq2, wrap aq3; the short pool recycles the user-queued aq1 last (B4).
  assert.deepEqual(ids(plan.pool), ['aq6', 'aq4', 'aq2', 'aq3', 'aq1'])
  assert.deepEqual(plan.kept, [], 'none of the stale prefix is still in place')
  assert.equal(plan.wrapNotice, false, 'aq6 ranks after aq5 — no wrap')

  // Reading the SORT is what produces that order: with no sort the pool is
  // library order (aq6 first, then aq2, aq3, aq4), a different set of rows.
  const unsorted = planAutoQueueFill(state({
    library: ts,
    userQueue: ['aq1', 'aq5'],
    autoQueue: ['aq4', 'aq2', 'aq3', 'aq6'],
    recentTrackIds: ['aq1'],
    activeId: 'aq5',
  }), 50, { keepAuto: true })
  assert.deepEqual(ids(unsorted.pool), ['aq6', 'aq2', 'aq3', 'aq4', 'aq1'])
})

test('a tail that still is the continuation is kept in place (no churn)', () => {
  const ts = AQ()
  const plan = planAutoQueueFill(state({
    library: ts,
    userQueue: ['aq1'],
    autoQueue: ['aq4', 'aq2', 'aq3', 'aq5', 'aq6'],
    activeId: 'aq1',
    sort: ADDED_DESC,
  }), 50, { keepAuto: true })

  assert.deepEqual(plan.kept, ['aq4', 'aq2', 'aq3', 'aq5', 'aq6'])
  assert.deepEqual(ids(plan.pool), [], 'nothing is left to fill')
})

test('the audible auto occurrence is pinned until its promotion', () => {
  // Between an advance and the post-load promotion the playing row still sits
  // in auto at index 0. Re-deriving the tail under it used to drop it, which
  // moved the anchor off the audible song before `promoteActiveTrack` ran.
  const ts = lib(['t1', 't2', 't3', 't4'].map((id) => track(id)))
  const plan = planAutoQueueFill(state({
    library: ts,
    userQueue: ['t1'],
    autoQueue: ['t2', 't3'],
    activeId: 't2',
    activeAutoIndex: 0,
  }), 50, { keepAuto: true })

  assert.deepEqual(plan.kept, ['t2', 't3'], 'the audible row and the row after it stay')
  assert.deepEqual(ids(plan.pool), ['t4', 't1'], 'the continuation starts after the pinned row (fresh before the tier-3 recycle)')

  // Control: with the audible row reconciled into the user queue (the normal
  // post-promotion state) nothing is pinned and the same order follows.
  const promoted = planAutoQueueFill(state({
    library: ts,
    userQueue: ['t1', 't2'],
    autoQueue: ['t3'],
    activeId: 't2',
    activeAutoIndex: -1,
  }), 50, { keepAuto: true })
  assert.deepEqual(promoted.kept, ['t3'])
  assert.deepEqual(ids(promoted.pool), ['t4', 't1'])
})

test('a hand-ordered tail is kept verbatim and the sort only appends after it', () => {
  // The user dragged aq6 to the second auto slot: aq4, aq6, aq2, aq3, aq5.
  const ts = AQ()
  const dragged = state({
    library: ts,
    userQueue: ['aq1'],
    autoQueue: ['aq4', 'aq6', 'aq2'],
    activeId: 'aq1',
    sort: ADDED_DESC,
  })

  const intent = { tail: ['aq4', 'aq6', 'aq2'], rule: handOrderRule(dragged) }
  const plan = planAutoQueueFill(dragged, 50, { keepAuto: true, handOrder: intent })
  assert.deepEqual(plan.kept, ['aq4', 'aq6', 'aq2'], 'the drag order survives the fill')
  // Appends continue from the LAST hand-placed row (aq2, the Added ↓ tail):
  // nothing ranks after it, so the pool wraps from the top, minus what is
  // already queued (aq4, aq6) and the user-queued aq1.
  assert.deepEqual(ids(plan.pool), ['aq3', 'aq5'], 'new rows follow the hand-placed order')

  // The SAME queue without the intent is not a continuation of the sorted set,
  // so the ordering owner re-derives it — that contrast is the whole rule.
  const derived = planAutoQueueFill(dragged, 50, { keepAuto: true })
  assert.deepEqual(derived.kept, ['aq4'], 'the derived order keeps only the row that already matched')
  // Added ↓ after aq1: aq4, aq2, wrap aq3, aq5, aq6 — the drag is undone from
  // the second slot on.
  assert.deepEqual(ids(derived.pool), ['aq2', 'aq3', 'aq5', 'aq6'])
})

test('a hand order is void once the rule, the tail or a row stops being what the drop asserted', () => {
  // The intent's lifetime is decided by the state, not by call sites: every
  // branch below is what a rebuild/replacement/removal does to the queue, and
  // each one either keeps or voids the hand order WITHOUT a clear call.
  const ts = AQ()
  const captured = state({ library: ts, userQueue: ['aq1'], autoQueue: ['aq4', 'aq6', 'aq2'], activeId: 'aq1', sort: ADDED_DESC })
  const intent = { tail: ['aq4', 'aq6', 'aq2'], rule: handOrderRule(captured) }

  assert.equal(resolveHandOrder(intent, captured), intent, 'same rule, same rows → the hand order stands')
  assert.equal(resolveHandOrder(null, captured), null, 'no intent, nothing to honour')

  // A rule change: the same rows under a different sort are a different order.
  assert.equal(resolveHandOrder(intent, { ...captured, sort: sortOf('added', true) }), null, 'sort change voids it')
  // …and so does any other rule field, folded from the objects themselves.
  assert.equal(
    resolveHandOrder(intent, { ...captured, filters: { ...captured.filters, minRating: 50 } }),
    null,
    'filter change voids it',
  )
  assert.equal(resolveHandOrder(intent, { ...captured, sort: sortOf('random') }), null, 'a shuffle toggle voids it')

  // A replaced tail (Play All / a rebuild) and an emptied one (Clear): the
  // head is the replacement check, since rows only leave from the head and are
  // only appended at the end.
  assert.equal(resolveHandOrder(intent, { ...captured, autoQueue: ['aq3', 'aq5'] }), null, 'a head the drop never placed voids it')
  assert.equal(resolveHandOrder(intent, { ...captured, autoQueue: [] }), null, 'an emptied tail voids it')

  // Row removals keep the sequence: the remaining rows are still the ones the
  // drop placed, in the order it placed them.
  assert.equal(resolveHandOrder(intent, { ...captured, autoQueue: ['aq4', 'aq2'] }), intent, 'a removal inside the tail keeps it')
  assert.equal(resolveHandOrder(intent, { ...captured, autoQueue: ['aq6'] }), intent, 'consuming the head keeps it')
})

test('searchQuery reaches a Japanese title by its romaji reading', () => {
  const meta = metaOf([])
  const t = track('t1', { title: 'ツユ', artist: 'ツユ' })
  assert.equal(matchesAutoQueueFilters(t, filters({ searchQuery: 'tuyu' }), meta), true)
  assert.equal(matchesAutoQueueFilters(t, filters({ searchQuery: 'tsuyu' }), meta), true)
  assert.equal(matchesAutoQueueFilters(t, filters({ searchQuery: 'tuyu kurabe' }), meta), false, 'every token still needs a home')
})

test('searchQuery reaches the file-tag credits stored on the metadata row', () => {
  // The queue's search goes through the same searchCore call as the Songs box,
  // so a credit that exists only in a file's tags (searchText) must be
  // reachable here too — otherwise the two searches mean different things.
  const t = track('t1', { title: 'パスファインダー', artist: 'PSYQUI' })
  const without = metaOf([])
  const withText = new Map<string, LocalMetadataStore>([
    ['t1', {
      trackId: 't1', rating: 0, loved: false, fileType: 'mp3', syncStatus: 'synced' as const,
      lastModifiedLocally: 1, searchText: 'Composer: ゆかり  Producer: someone else',
    }],
  ])
  assert.equal(matchesAutoQueueFilters(t, filters({ searchQuery: 'someone' }), without), false)
  assert.equal(matchesAutoQueueFilters(t, filters({ searchQuery: 'someone' }), withText), true)
  assert.equal(matchesAutoQueueFilters(t, filters({ searchQuery: 'psyqui someone' }), withText), true, 'extras are one more field, not a separate namespace')
})

// --- Scope order: an album started from a song goes on to its next song -------

const albumLibrary = () => [
  // Library order is alphabetical, as Navidrome returns it.
  track('ending', { title: 'An Ending', albumId: 'x', trackNumber: 3 }),
  track('middle', { title: 'Middle Song', albumId: 'x', trackNumber: 2 }),
  track('other', { title: 'Other', albumId: 'y', trackNumber: 1 }),
  track('intro', { title: 'Zebra Intro', albumId: 'x', trackNumber: 1 }),
]
const albumScope = { key: 'id:x', name: 'Album X' }

test('an unsorted fill inside an album follows the track numbers from the playing song', () => {
  const plan = (over: Partial<AutoQueuePlanState>) =>
    planAutoQueueFill(state({ library: albumLibrary(), filters: filters({ albumScope }), ...over }), 2, { keepAuto: false }).pool.map((t) => t.trackId)
  assert.deepEqual(plan({ userQueue: ['intro'], activeId: 'intro' }), ['middle', 'ending'])
  assert.deepEqual(plan({ userQueue: ['middle'], activeId: 'middle' }), ['ending', 'intro'])
})

test('a sort the user chose still decides the fill inside an album', () => {
  const meta = metaOf([['ending', 100], ['middle', 20], ['intro', 60]])
  const plan = planAutoQueueFill(
    state({ library: albumLibrary(), filters: filters({ albumScope }), sort: sortOf('rating', false), meta }), 3, { keepAuto: false },
  )
  assert.deepEqual(plan.pool.map((t) => t.trackId), ['ending', 'intro', 'middle'])
})

test('an artist scope plays the discography: albums by year, each in track order', () => {
  const library = [
    track('b1', { title: 'A', albumId: 'late', year: 2020, trackNumber: 1 }),
    track('a2', { title: 'B', albumId: 'early', year: 1999, trackNumber: 2 }),
    track('a1', { title: 'C', albumId: 'early', year: 1999, trackNumber: 1 }),
    track('z', { artist: 'Someone Else' }),
  ]
  const plan = planAutoQueueFill(state({ library, filters: filters({ artistScope: 'Artist A' }) }), 3, { keepAuto: false })
  assert.deepEqual(plan.pool.map((t) => t.trackId), ['a1', 'a2', 'b1'])
})

test('without a scope an unsorted fill keeps the library order', () => {
  const plan = planAutoQueueFill(state({ library: albumLibrary() }), 4, { keepAuto: false })
  assert.deepEqual(plan.pool.map((t) => t.trackId), ['ending', 'middle', 'other', 'intro'])
})
