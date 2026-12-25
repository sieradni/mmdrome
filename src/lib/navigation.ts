import { derived, get, writable, type Readable } from 'svelte/store'
import {
  HOME, back, closeLayers, layersOf, openTab, pageOf, push, returnTo, sameScreen, sharedDepth, showLayer, withoutPage,
  type LayerName, type Page, type Screen, type SettingsSection, type Stack, type Tab,
} from './navigationCore'
import { albumKeyOf } from './albumCore'
import type { Track } from '../stores/appState'
import { restoreViewState, restoreViewStateSession, saveViewState, saveViewStateSession } from './viewState'

type HistoryLike = Pick<History, 'pushState' | 'replaceState' | 'go'>

/**
 * Keeps the browser history in step with a navigation stack, so the system Back
 * gesture and every close button in the app do the same thing.
 *
 * The STORE is the truth and changes at once. History follows: each entry
 * carries the whole stack it stands for, which makes Back, Forward and a reload
 * need no other bookkeeping. Going back in history is asynchronous, so a change
 * made while one is under way waits for it and is then applied in one go.
 */
export function createHistoryStack(history: HistoryLike, onUserMove: (from: Stack, to: Stack) => boolean = () => true) {
  const stack = writable<Stack>(HOME)
  /** What the current history entry stands for. */
  let entry: Stack = HOME
  let traversing = false

  function sync(): void {
    if (traversing) return
    const target = get(stack)
    const shared = sharedDepth(entry, target)
    if (shared < entry.length) {
      if (shared === entry.length - 1 && target.length >= entry.length) {
        entry = target.slice(0, entry.length)
        history.replaceState({ nav: entry }, '')
      } else {
        traversing = true
        history.go(shared - entry.length)
        return
      }
    }
    while (entry.length < target.length) {
      entry = target.slice(0, entry.length + 1)
      history.pushState({ nav: entry }, '')
    }
  }

  return {
    stack: { subscribe: stack.subscribe } as Readable<Stack>,
    /** Adopt the entry the document was opened on. */
    start(): void {
      entry = get(stack).slice(0, 1)
      history.replaceState({ nav: entry }, '')
      sync()
    },
    set(next: Stack): void {
      stack.set(next)
      sync()
    },
    /** `popstate`: either the traversal above landing, or the user's own. */
    onPopState(state: unknown): void {
      const nav = (state as { nav?: Stack } | null)?.nav
      entry = Array.isArray(nav) && nav.length > 0 ? nav : HOME
      if (!traversing && onUserMove(get(stack), entry)) stack.set(entry)
      traversing = false
      sync()
    },
  }
}

/** Where each tab keeps what was open in it, across visits and reloads. */
const memory: Partial<Record<Page['at'], { read(): string | undefined; write(open: string | null): void }>> = {
  albums: {
    read: () => restoreViewState<{ selectedKey?: string | null }>('albums')?.selectedKey ?? undefined,
    // The saved scroll position belongs to the album it was saved in.
    write: (open) => {
      if (open !== (memory.albums!.read() ?? null)) saveViewState('albums', { selectedKey: open, detailScrollTop: 0 })
    },
  },
  artists: {
    read: () => restoreViewState<{ selectedArtist?: string | null }>('artists')?.selectedArtist ?? undefined,
    write: (open) => {
      if (open !== (memory.artists!.read() ?? null)) saveViewState('artists', { selectedArtist: open, detailScrollTop: 0 })
    },
  },
  settings: {
    read: () => restoreViewStateSession<{ tab?: string | null }>('settings')?.tab ?? undefined,
    write: (open) => saveViewStateSession('settings', { tab: open }),
  },
}

/** A page the user is on is remembered; one they went Back out of is not. */
function remember(from: Stack, to: Stack): void {
  const left = pageOf(from)
  const page = pageOf(to)
  if (left.open && left.at !== page.at && !to.some((s) => sameScreen(s, left))) memory[left.at]?.write(null)
  memory[page.at]?.write(page.open ?? null)
}

/** Lets the app put away a menu or dialog instead of leaving the screen. */
let dismissOverlay: () => boolean = () => false

const nav = createHistoryStack(
  typeof window === 'undefined' ? { pushState() {}, replaceState() {}, go() {} } : window.history,
  (from, to) => {
    if (dismissOverlay()) return false
    remember(from, to)
    return true
  },
)

function move(change: (stack: Stack) => Stack): void {
  const from = get(nav.stack)
  const to = change(from)
  remember(from, to)
  nav.set(to)
}

export const navStack = nav.stack
export const currentPage = derived(nav.stack, pageOf)
export const currentLayers = derived(nav.stack, layersOf)

export function initNavigation(onDismissOverlay: () => boolean): () => void {
  dismissOverlay = onDismissOverlay
  nav.start()
  const onPopState = (event: PopStateEvent) => nav.onPopState(event.state)
  window.addEventListener('popstate', onPopState)
  return () => window.removeEventListener('popstate', onPopState)
}

export const navigate = {
  /** Open screens on top of this one; Back returns here. */
  to: (...screens: Screen[]) => move((s) => push(s, ...screens)),
  back: () => move(back),
  returnTo: (page: Page) => move((s) => returnTo(s, page)),
  tab: (tab: Tab) => {
    const from = get(nav.stack)
    const to = openTab(from, tab, memory[tab]?.read())
    // Going to the tab's first page forgets what was open; leaving for another
    // tab keeps it.
    if (pageOf(from).at === tab) remember(from, to)
    nav.set(to)
  },
  layer: (at: LayerName) => move((s) => showLayer(s, at)),
  closeLayers: () => move(closeLayers),
  drop: (page: Page) => move((s) => withoutPage(s, page)),
}

/** Open the page something belongs to. */
export const goTo = {
  album: (track: Track) => navigate.to({ at: 'albums', open: albumKeyOf(track) }),
  artist: (track: Track) => navigate.to({ at: 'artists', open: track.artist }),
  /** With the settings menu underneath, so Back leads there first. */
  settings: (section: SettingsSection) => navigate.to({ at: 'settings' }, { at: 'settings', open: section }),
}
