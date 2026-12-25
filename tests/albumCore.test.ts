import { test } from 'node:test'
import assert from 'node:assert/strict'
import { VARIOUS_ARTISTS, albumArtistOf, albumKeyOf, describeAlbum, groupAlbums, groupDownloads, orderByAlbum } from '../src/lib/albumCore.ts'
import type { Track } from '../src/stores/appState.ts'

const track = (trackId: string, over: Partial<Track> = {}): Track => ({
  trackId, title: trackId, artist: 'Artist', album: 'Album', duration: 100, fileType: 'flac', ...over,
})
const ids = (tracks: { trackId: string }[]) => tracks.map((t) => t.trackId)

test('songs follow disc and track number, not the alphabet', () => {
  const [album] = groupAlbums([
    track('An Ending', { discNumber: 2, trackNumber: 1 }),
    track('B side', { trackNumber: 10 }),
    track('Middle', { discNumber: 1, trackNumber: 2 }),
    track('Zebra Intro', { discNumber: 1, trackNumber: 1 }),
  ])
  assert.deepEqual(ids(album.tracks), ['Zebra Intro', 'Middle', 'B side', 'An Ending'])
})

test('songs without a number follow the numbered ones, in natural name order', () => {
  const [album] = groupAlbums([track('Part 10'), track('Part 2'), track('Numbered', { trackNumber: 9 }), track('Zero', { trackNumber: 0 })])
  assert.deepEqual(ids(album.tracks), ['Numbered', 'Part 2', 'Part 10', 'Zero'])
})

test('two albums with one name stay two albums', () => {
  const groups = groupAlbums([
    track('q', { album: 'Greatest Hits', albumId: '1', artist: 'Queen' }),
    track('a', { album: 'Greatest Hits', albumId: '2', artist: 'ABBA' }),
  ])
  assert.deepEqual(groups.map((g) => [g.album, g.artist, ids(g.tracks)]), [['Greatest Hits', 'ABBA', ['a']], ['Greatest Hits', 'Queen', ['q']]])
})

test('without a server id the name and album artist identify the album', () => {
  assert.equal(albumKeyOf(track('a', { artist: 'X' })), albumKeyOf(track('b', { artist: 'Y' })))
  assert.notEqual(albumKeyOf(track('a', { albumArtist: 'X' })), albumKeyOf(track('b', { albumArtist: 'Y' })))
  assert.notEqual(albumKeyOf({ album: 'x' }), albumKeyOf({ album: 'y', albumId: 'x' }))
})

test('albums are listed in natural name order', () => {
  const names = groupAlbums(['Vol. 10', 'Vol. 2', 'Vol. 1'].map((album, i) => track(`${i}`, { album }))).map((g) => g.album)
  assert.deepEqual(names, ['Vol. 1', 'Vol. 2', 'Vol. 10'])
})

test('the album artist comes from the tag, then the artist of most songs', () => {
  assert.equal(albumArtistOf([track('a', { artist: 'Guest' }), track('b', { artist: 'Guest', albumArtist: 'Host' })]), 'Host')
  assert.equal(albumArtistOf([track('a', { artist: 'Host' }), track('b', { artist: 'Host' }), track('c', { artist: 'Host feat. Guest' })]), 'Host')
  assert.equal(albumArtistOf([track('a', { artist: 'One' }), track('b', { artist: 'Two' })]), VARIOUS_ARTISTS)
})

test('a discography runs by album year with each album whole, undated albums last', () => {
  const order = ids(orderByAlbum([
    track('late', { albumId: 'l', year: 2010 }),
    track('undated', { albumId: 'u' }),
    // A reissue whose bonus track carries a later year must not leave its album.
    track('early-2', { albumId: 'e', year: 2015, trackNumber: 2 }),
    track('early-1', { albumId: 'e', year: 1990, trackNumber: 1 }),
  ]))
  assert.deepEqual(order, ['early-1', 'early-2', 'late', 'undated'])
})

test('grouping does not reorder the library it was given', () => {
  const library = [track('b', { trackNumber: 2 }), track('a', { trackNumber: 1 })]
  groupAlbums(library)
  assert.deepEqual(ids(library), ['b', 'a'])
})

test('downloads group and order like the album, with songs gone from the library kept at the end', () => {
  const library = new Map([
    track('two', { albumId: 'x', trackNumber: 2 }),
    track('one', { albumId: 'x', trackNumber: 1 }),
  ].map((t) => [t.trackId, t]))
  const row = (trackId: string, albumId: string, album = 'Album') => ({ trackId, albumId, album, title: trackId, artist: 'Artist' })
  const groups = groupDownloads([row('gone', 'x'), row('two', 'x'), row('one', 'x'), row('lost', 'y', 'Elsewhere')], (id) => library.get(id))
  assert.deepEqual(groups.map((g) => [g.album, ids(g.tracks)]), [['Album', ['one', 'two', 'gone']], ['Elsewhere', ['lost']]])
})

test('an album is described by its year, or the years it spans, and its length', () => {
  const at = (duration: number, year?: number) => track(`${year}`, { duration, year })
  assert.equal(describeAlbum([at(240, 2013), at(200, 2013)]), '2013 · 7 min')
  assert.equal(describeAlbum([at(2160, 2015), at(2160, 1998), at(0)]), '1998–2015 · 1 hr 12 min')
  assert.equal(describeAlbum([at(3599)]), '1 hr')
  assert.equal(describeAlbum([at(20)]), '1 min')
})
