import { test } from 'node:test'
import assert from 'node:assert/strict'
import { get } from 'svelte/store'
import {
  HOME, back, closeLayers, layersOf, openTab, pageOf, push, returnTo, showLayer, withoutPage, type Stack,
} from '../src/lib/navigationCore.ts'
import { createHistoryStack } from '../src/lib/navigation.ts'

const names = (stack: Stack) => stack.map((s) => ('open' in s && s.open ? `${s.at}/${s.open}` : s.at)).join(' > ')

test('layers cover the page they were opened on', () => {
  const s = showLayer(showLayer(push(HOME, { at: 'albums' }), 'player'), 'trackOptions')
  assert.equal(pageOf(s).at, 'albums')
  assert.deepEqual(layersOf(s).map((l) => l.at), ['player', 'trackOptions'])
  assert.equal(names(closeLayers(s)), 'songs > albums')
})

test('a layer that is already open is returned to, not opened again', () => {
  const s = showLayer(showLayer(HOME, 'player'), 'queue')
  assert.equal(names(showLayer(s, 'player')), 'songs > player')
  // The player under an album opened FROM it is covered, so this is a new one.
  const album = push(showLayer(HOME, 'player'), { at: 'albums', open: 'x' })
  assert.equal(names(showLayer(album, 'player')), 'songs > player > albums/x > player')
  assert.equal(names(back(album)), 'songs > player')
})

test('Back stops at Songs', () => {
  assert.equal(names(back(HOME)), 'songs')
})

test('a tab replaces the tab before it and reopens what was open in it', () => {
  const albums = openTab(HOME, 'albums', 'x')
  assert.equal(names(albums), 'songs > albums > albums/x')
  assert.equal(names(openTab(albums, 'albums', 'x')), 'songs > albums', 'pressing the tab again goes to its first page')
  assert.equal(names(openTab(albums, 'artists')), 'songs > artists')
  assert.equal(names(openTab(albums, 'songs')), 'songs')
})

test('opening the screen the user is already on changes nothing', () => {
  const s = push(HOME, { at: 'albums', open: 'x' })
  assert.equal(push(s, { at: 'albums', open: 'x' }), s)
})

test('returning to a page pops to it, or opens it when it is not below', () => {
  const s = push(HOME, { at: 'settings' }, { at: 'settings', open: 'library' }, { at: 'settings', open: 'sources' })
  assert.equal(names(returnTo(s, { at: 'settings' })), 'songs > settings')
  assert.equal(names(returnTo(HOME, { at: 'settings' })), 'songs > settings')
})

test('a page that stopped existing leaves the stack and nothing else moves', () => {
  const s = showLayer(push(HOME, { at: 'albums' }, { at: 'albums', open: 'gone' }), 'player')
  assert.equal(names(withoutPage(s, { at: 'albums', open: 'gone' })), 'songs > albums > player')
})

/** A browser session history: `go` lands later, as in a real browser. */
function fakeHistory() {
  const entries: unknown[] = [null]
  let at = 0
  let pending: number | null = null
  return {
    pushState(state: unknown) { entries.splice(++at, Infinity, state) },
    replaceState(state: unknown) { entries[at] = state },
    go(delta: number) { pending = at + delta },
    /** Deliver the traversal that is under way. */
    land(nav: { onPopState(state: unknown): void }) {
      if (pending === null) return
      at = pending
      pending = null
      nav.onPopState(entries[at])
    },
    userMove(nav: { onPopState(state: unknown): void }, delta: number) {
      at += delta
      nav.onPopState(entries[at])
    },
    held: () => entries.map((e) => names((e as { nav: Stack }).nav)),
    current: () => names((entries[at] as { nav: Stack }).nav),
  }
}

test('Back and Forward move through what the user opened', () => {
  const h = fakeHistory()
  const nav = createHistoryStack(h)
  nav.start()
  nav.set(showLayer(HOME, 'player'))
  nav.set(showLayer(get(nav.stack), 'queue'))
  assert.deepEqual(h.held(), ['songs', 'songs > player', 'songs > player > queue'])
  h.userMove(nav, -1)
  assert.equal(names(get(nav.stack)), 'songs > player')
  h.userMove(nav, 1)
  assert.equal(names(get(nav.stack)), 'songs > player > queue')
})

test('closing in the app removes the entries, so Back does not reopen them', () => {
  const h = fakeHistory()
  const nav = createHistoryStack(h)
  nav.start()
  nav.set(showLayer(showLayer(HOME, 'player'), 'trackOptions'))
  nav.set(HOME)
  assert.equal(names(get(nav.stack)), 'songs', 'the screen does not wait for the browser')
  h.land(nav)
  assert.equal(h.current(), 'songs')
})

test('a screen opened while the browser is still going back is not lost', () => {
  const h = fakeHistory()
  const nav = createHistoryStack(h)
  nav.start()
  nav.set(showLayer(showLayer(HOME, 'player'), 'queue'))
  nav.set(HOME)
  nav.set(push(HOME, { at: 'downloads' }))
  h.land(nav)
  assert.equal(h.current(), 'songs > downloads')
  assert.equal(names(get(nav.stack)), 'songs > downloads')
  h.userMove(nav, -1)
  assert.equal(names(get(nav.stack)), 'songs')
})

test('switching tabs does not pile up history', () => {
  const h = fakeHistory()
  const nav = createHistoryStack(h)
  nav.start()
  for (const tab of ['albums', 'artists', 'settings', 'albums'] as const) nav.set(openTab(get(nav.stack), tab))
  assert.deepEqual(h.held(), ['songs', 'songs > albums'])
})

test('Back that puts away a menu keeps the screen and its history entry', () => {
  const h = fakeHistory()
  let menuOpen = true
  const nav = createHistoryStack(h, () => { const move = !menuOpen; menuOpen = false; return move })
  nav.start()
  nav.set(showLayer(HOME, 'player'))
  h.userMove(nav, -1)
  assert.equal(names(get(nav.stack)), 'songs > player')
  assert.equal(h.current(), 'songs > player')
  h.userMove(nav, -1)
  assert.equal(names(get(nav.stack)), 'songs')
})
