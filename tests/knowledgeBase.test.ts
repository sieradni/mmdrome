import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'

const core = readFileSync('AGENTS.md', 'utf8')
const areas = readdirSync('docs/knowledge').map((file) => ({
  file,
  text: readFileSync(`docs/knowledge/${file}`, 'utf8'),
}))
const idsIn = (text: string) => [...text.matchAll(/^- \*\*([A-F]\d+[a-z]?) — /gm)].map((m) => m[1])

/** "A4–A8 A10" → A4 A5 A6 A7 A8 A10 */
function expand(cell: string): string[] {
  return cell.trim().split(/\s+/).filter(Boolean).flatMap((part) => {
    const range = /^([A-F])(\d+)–[A-F](\d+)$/.exec(part)
    if (!range) return [part]
    const [, letter, from, to] = range
    return Array.from({ length: Number(to) - Number(from) + 1 }, (_, i) => `${letter}${Number(from) + i}`)
  })
}

test('AGENTS.md stays small enough to load into every session', () => {
  assert.ok(Buffer.byteLength(core) < 10_000, `${Buffer.byteLength(core)} bytes`)
})

test('a rule number names one rule', () => {
  const all = areas.flatMap((a) => idsIn(a.text))
  assert.deepEqual(all.filter((id, i) => all.indexOf(id) !== i), [])
})

test('the table in AGENTS.md lists every area file with exactly its rules', () => {
  const rows = [...core.matchAll(/^\|[^|]+\| \[[^\]]+\]\(docs\/knowledge\/([^)]+)\) \|([^|]*)\|$/gm)]
  assert.deepEqual(rows.map((r) => r[1]).sort(), areas.map((a) => a.file).sort())
  for (const [, file, cell] of rows) {
    const text = areas.find((a) => a.file === file)!.text
    // F2b sits inside "F1–F4"; suffixed rules are listed only outside a range.
    const listed = expand(cell)
    const actual = idsIn(text).filter((id) => listed.includes(id) || !/[a-z]$/.test(id))
    assert.deepEqual([...actual].sort(), [...listed].sort(), file)
  }
})

test('no rule points at a line number, which the next edit makes wrong', () => {
  const stale = areas.flatMap((a) => [...a.text.matchAll(/\b[\w/.]+\.(?:ts|svelte|mjs):\d+/g)].map((m) => `${a.file}: ${m[0]}`))
  assert.deepEqual(stale, [])
})
