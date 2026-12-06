/**
 * Search-only text derived from FILE tags (2026-12-06).
 *
 * A song can carry its credits somewhere the documented tag fields cannot
 * hold them — e.g. a WebDAV dump whose `DESCRIPTION` free text reads
 * `Composer: PSYQUI` with no `COMPOSER` frame at all. Search could never see
 * it: `metadataCore`'s tags stay IDENTITY-only (title/artist/album/…), and the
 * row's `comments` belongs to the push/reconcile concern. This module owns the
 * ONE derivation of that extra searchable string, so every writer (probe read,
 * scan bind, manual re-read, the explicit refresh) produces identical text and
 * every search surface reads it the same way.
 *
 * Pure: no DOM, no Dexie, no network. Type-only imports.
 */

import type { FileMetadata } from './metadataReader'

/**
 * The tag keys a role/free-text value may arrive under.
 *
 * Aliases are REQUIRED, not belt-and-braces: this taglib-wasm build exposes raw
 * frame ids for some formats (DEVLOG 2026-08-22: ID3 arrives as `TIT2`/`TPE1`),
 * and MP4 stores the description in `©cmt` while its canonical property name is
 * `COMMENT`. `collectTagText` matches keys case- and space-insensitively, so
 * `Love Rating`-style spellings resolve too.
 */
export const COMPOSER_TAG_KEYS = ['COMPOSER', 'TCOM', '©wrt', 'WRITER'] as const
export const LYRICIST_TAG_KEYS = ['LYRICIST', 'TEXT', 'TEXTWRITER'] as const
export const PRODUCER_TAG_KEYS = ['PRODUCER', 'TPRO', 'TIPL', 'PRODUCEDBY'] as const
export const DESCRIPTION_TAG_KEYS = [
  'DESCRIPTION',
  'SYNOPSIS',
  'LONGDESCRIPTION',
  '©cmt',
] as const

/** Characters of derived text kept per row. Bounds the fold cost, the
 *  IndexedDB footprint and the memo's churn — a 2000-char description is
 *  already far more than any real credit block. */
export const SEARCH_TEXT_CAP = 2000

/** `http(s)://…` and `www.…` runs: links in a description are noise in search
 *  (and a `https` token would otherwise match half the library). */
const URL_RE = /\b(?:https?:\/\/|www\.)\S+/gi

/** A tag property value, flattened into its non-empty string parts. */
function propValues(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap((entry) => propValues(entry))
  if (typeof value === 'string') {
    const trimmed = value.trim()
    return trimmed ? [trimmed] : []
  }
  if (typeof value === 'number') return [String(value)]
  return []
}

/** Key collision form: case- and whitespace-insensitive. */
function keyForm(key: string): string {
  return key.replace(/\s+/g, '').toUpperCase()
}

/**
 * EVERY value carried under any of `keys` (case/space-insensitive), in key
 * order, deduplicated. Unlike `metadataReader`'s `getPropValue` — which returns
 * the first hit because identity fields are single-valued — this gathers all
 * aliases, because a file may legitimately hold the credit in more than one
 * frame (and a dump that shows `DESCRIPTION` next to `SYNOPSIS` should search
 * both). `undefined` when nothing was found.
 */
export function collectTagText(
  props: Record<string, unknown>,
  keys: readonly string[],
): string | undefined {
  const wanted = new Set(keys.map(keyForm))
  const out: string[] = []
  const seen = new Set<string>()
  for (const propKey of Object.keys(props)) {
    if (!wanted.has(keyForm(propKey))) continue
    for (const value of propValues(props[propKey])) {
      const dedupe = value.toLowerCase()
      if (seen.has(dedupe)) continue
      seen.add(dedupe)
      out.push(value)
    }
  }
  return out.length > 0 ? out.join(' ') : undefined
}

/** The fields that make up the derived search text. */
export type SearchableFileFields = Pick<
  FileMetadata,
  'composer' | 'lyricist' | 'producer' | 'description'
>

/**
 * Compose the one search-only string: the role values plus the free-text
 * description, URLs removed, whitespace collapsed, capped.
 *
 * Returns '' when nothing is present — callers store `undefined`, never an
 * empty string (an empty field would be a no-op in search but a real row
 * change, and `.includes('')`-shaped bugs start with empty haystacks).
 */
export function buildSearchText(
  fields: SearchableFileFields,
  cap: number = SEARCH_TEXT_CAP,
): string {
  const parts = [fields.composer, fields.lyricist, fields.producer, fields.description]
  const joined = parts
    .filter((part): part is string => typeof part === 'string' && part.trim().length > 0)
    .join(' ')
  if (!joined) return ''
  const stripped = joined.replace(URL_RE, ' ').replace(/\s+/g, ' ').trim()
  if (cap <= 0 || stripped.length <= cap) return stripped
  return stripped.slice(0, cap).trimEnd()
}

/** The derived search text for one file read. */
export function searchTextOf(meta: SearchableFileFields): string {
  return buildSearchText(meta)
}

/**
 * The ONE projection onto a stored row: sets `searchText` and NOTHING else.
 *
 * This is what makes a Navidrome re-seed, a rating edit, a probe read or a scan
 * bind safe: every one of those rebuilds the full `LocalMetadataStore` row, so
 * each must carry the derived text through — and none of them may disturb the
 * row's rating/loved/comments/syncStatus/identity. Returns the SAME object when
 * nothing changes, so callers can skip the write.
 */
export function applySearchText<T extends object>(
  row: T,
  meta: SearchableFileFields,
): T & { searchText?: string } {
  const text = searchTextOf(meta)
  const next = text.length > 0 ? text : undefined
  const current = (row as { searchText?: string }).searchText
  if (current === next) return row as T & { searchText?: string }
  return { ...row, searchText: next }
}
