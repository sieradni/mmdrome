/**
 * Where the user is, as a stack of screens: the last one is what they see and
 * Back removes it. Pure; `navigation.ts` binds it to the browser history.
 *
 * Two kinds of screen. A PAGE is library content under the bottom bar; a LAYER
 * covers everything (player, queue, options). The stack always starts at Songs,
 * so Back from any tab leads there before it leaves the app.
 */

export type SettingsSection = 'sources' | 'scrobbling' | 'playback' | 'library' | 'appearance' | 'about'

export type Tab = 'songs' | 'albums' | 'artists' | 'settings'

/** `open` names what is open inside the tab: an `albumCore` key, an artist
 *  name, or a settings section. */
export type Page =
  | { at: 'songs' | 'downloads'; open?: undefined }
  | { at: 'albums' | 'artists'; open?: string }
  | { at: 'settings'; open?: SettingsSection }

const LAYERS = ['player', 'queue', 'trackOptions', 'pitchSpeed', 'eq', 'volume', 'detail'] as const
export type LayerName = (typeof LAYERS)[number]
export interface Layer {
  at: LayerName
}

export type Screen = Page | Layer
export type Stack = readonly Screen[]

export const HOME: Stack = [{ at: 'songs' }]

export function isLayer(screen: Screen): screen is Layer {
  return (LAYERS as readonly string[]).includes(screen.at)
}

export function sameScreen(a: Screen | undefined, b: Screen | undefined): boolean {
  const open = (s: Screen | undefined) => (s && !isLayer(s) ? s.open : undefined)
  return a?.at === b?.at && open(a) === open(b)
}

function pageIndex(stack: Stack): number {
  return stack.findLastIndex((s) => !isLayer(s))
}

/** The library page on screen, or under the layers that cover it. */
export function pageOf(stack: Stack): Page {
  return stack[pageIndex(stack)] as Page
}

/** The layers covering the page, bottom first. */
export function layersOf(stack: Stack): Layer[] {
  return stack.slice(pageIndex(stack) + 1) as Layer[]
}

export function push(stack: Stack, ...screens: Screen[]): Stack {
  return screens.reduce<Stack>((s, screen) => (sameScreen(s.at(-1), screen) ? s : [...s, screen]), stack)
}

export function back(stack: Stack): Stack {
  return stack.length > 1 ? stack.slice(0, -1) : stack
}

/** Open a layer, or return to it when it is already open further down. */
export function showLayer(stack: Stack, at: LayerName): Stack {
  const first = pageIndex(stack) + 1
  const open = layersOf(stack).findIndex((l) => l.at === at)
  return open >= 0 ? stack.slice(0, first + open + 1) : [...stack, { at }]
}

/** Go back to a page further down, or open it when it is not there. */
export function returnTo(stack: Stack, page: Page): Stack {
  const i = stack.findLastIndex((s) => sameScreen(s, page))
  return i >= 0 ? stack.slice(0, i + 1) : push(stack, page)
}

/** Close every layer. */
export function closeLayers(stack: Stack): Stack {
  return stack.slice(0, pageIndex(stack) + 1)
}

/**
 * A press on the bottom bar. A tab reopens what was `open` in it when the user
 * left; pressing the tab they are already in goes to its first page.
 */
export function openTab(stack: Stack, tab: Tab, open?: string): Stack {
  if (tab === 'songs') return HOME
  const root = { at: tab } as Page
  if (open === undefined || pageOf(stack).at === tab) return [...HOME, root]
  return [...HOME, root, { at: tab, open } as Page]
}

/** Remove a page that no longer exists (its album left the library). */
export function withoutPage(stack: Stack, page: Page): Stack {
  return stack.filter((s) => !sameScreen(s, page)).reduce<Stack>((s, screen) => push(s, screen), [])
}

/** How many screens two stacks share from the bottom. */
export function sharedDepth(a: Stack, b: Stack): number {
  let n = 0
  while (n < a.length && n < b.length && sameScreen(a[n], b[n])) n++
  return n
}
