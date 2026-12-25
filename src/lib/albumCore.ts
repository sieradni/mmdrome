import type { Track } from '../stores/appState'

/**
 * What an album IS and the order its songs play in: the one answer shared by
 * the Albums and Artists views, album playback, the auto-queue scope and the
 * Downloads groups. Pure.
 *
 * Identity is the server's `albumId`. Two different records called "Greatest
 * Hits" are two albums, and only the server knows how the tags were grouped.
 * The name is a fallback for a server that sends no id.
 */

export interface AlbumIdentity {
  album: string
  albumId?: string
  albumArtist?: string
}

export interface AlbumOf<T> {
  key: string
  album: string
  artist: string
  /** In playing order. */
  tracks: T[]
}

/** The label for an album whose songs share no artist. */
export const VARIOUS_ARTISTS = 'Various Artists'

const collator = new Intl.Collator(undefined, { numeric: true })

/** Name order a person expects: "Vol. 2" comes before "Vol. 10". */
export function compareNames(a: string, b: string): number {
  return collator.compare(a, b)
}

export function albumKeyOf(item: AlbumIdentity): string {
  if (item.albumId) return `id:${item.albumId}`
  return `name:${JSON.stringify([item.album, item.albumArtist ?? ''])}`
}

/** Disc, then track number. A song without a number follows the numbered ones
 *  of its disc; a song without a disc is on the first. */
export function compareAlbumTracks(a: Track, b: Track): number {
  return (
    (a.discNumber || 1) - (b.discNumber || 1) ||
    (a.trackNumber || Infinity) - (b.trackNumber || Infinity) ||
    compareNames(a.title, b.title) ||
    compareNames(a.trackId, b.trackId)
  )
}

/** The value more than half of `values` agree on. */
function majority(values: string[]): string | undefined {
  const counts = new Map<string, number>()
  for (const value of values) {
    const count = (counts.get(value) ?? 0) + 1
    if (count * 2 > values.length) return value
    counts.set(value, count)
  }
  return undefined
}

/** The tagged album artist. Without one, the artist of most of the songs, so a
 *  few guest features do not turn an album into a compilation. */
export function albumArtistOf(tracks: readonly Track[]): string {
  const tagged = tracks.find((t) => t.albumArtist)?.albumArtist
  return tagged ?? majority(tracks.map((t) => t.artist)) ?? VARIOUS_ARTISTS
}

/** Albums in name order, each with its songs in playing order. */
export function groupAlbums(tracks: readonly Track[]): AlbumOf<Track>[] {
  const byKey = new Map<string, Track[]>()
  for (const track of tracks) {
    const key = albumKeyOf(track)
    const group = byKey.get(key)
    if (group) group.push(track)
    else byKey.set(key, [track])
  }
  return [...byKey]
    .map(([key, group]) => ({
      key,
      album: group[0].album,
      artist: albumArtistOf(group),
      tracks: group.sort(compareAlbumTracks),
    }))
    .sort((a, b) => compareNames(a.album, b.album) || compareNames(a.artist, b.artist) || compareNames(a.key, b.key))
}

/**
 * Downloaded files under the album they belong to, in the same order as the
 * Albums view. A file whose song has left the library keeps the names it was
 * saved with and sorts after the songs that are still known.
 */
export function groupDownloads<R extends AlbumIdentity & { trackId: string; title: string; artist: string }>(
  rows: readonly R[],
  trackFor: (trackId: string) => Track | undefined,
): AlbumOf<R>[] {
  const known: Track[] = []
  const rowById = new Map<string, R>()
  const orphans = new Map<string, R[]>()
  for (const row of rows) {
    const track = trackFor(row.trackId)
    if (track) {
      known.push(track)
      rowById.set(row.trackId, row)
    } else {
      const key = albumKeyOf(row)
      const list = orphans.get(key)
      if (list) list.push(row)
      else orphans.set(key, [row])
    }
  }
  const groups = groupAlbums(known).map((group): AlbumOf<R> => ({
    ...group,
    tracks: [...group.tracks.map((t) => rowById.get(t.trackId)!), ...(orphans.get(group.key) ?? [])],
  }))
  const shown = new Set(groups.map((g) => g.key))
  for (const [key, list] of orphans) {
    if (shown.has(key)) continue
    groups.push({
      key,
      album: list[0].album || 'Unknown album',
      artist: majority(list.map((r) => r.artist)) ?? VARIOUS_ARTISTS,
      tracks: list.sort((a, b) => compareNames(a.title, b.title)),
    })
  }
  return groups.sort((a, b) => compareNames(a.album, b.album) || compareNames(a.artist, b.artist))
}

/** An artist's songs as a discography: albums by year, each kept whole and in
 *  playing order. */
export function orderByAlbum(tracks: readonly Track[]): Track[] {
  const yearOf = (group: AlbumOf<Track>) =>
    group.tracks.reduce((min, t) => (t.year ? Math.min(min, t.year) : min), Infinity)
  return groupAlbums(tracks)
    .map((group) => ({ group, year: yearOf(group) }))
    // Stable, so albums of one year keep their name order. Undated ones last.
    .sort((a, b) => (a.year === b.year ? 0 : a.year - b.year))
    .flatMap(({ group }) => group.tracks)
}

/** "48 min", "1 hr 12 min". */
function describeLength(seconds: number): string {
  const minutes = Math.max(1, Math.round(seconds / 60))
  if (minutes < 60) return `${minutes} min`
  const rest = minutes % 60
  return `${Math.floor(minutes / 60)} hr${rest ? ` ${rest} min` : ''}`
}

/** The facts under an album's name: "2013 · 48 min". A compilation shows the
 *  years it spans, since no single one is right. */
export function describeAlbum(tracks: readonly Track[]): string {
  const years = tracks.flatMap((t) => t.year || [])
  const first = Math.min(...years)
  const last = Math.max(...years)
  const length = describeLength(tracks.reduce((sum, t) => sum + (t.duration || 0), 0))
  if (!years.length) return length
  return `${first === last ? first : `${first}–${last}`} · ${length}`
}
