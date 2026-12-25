/**
 * When the controls over a list step aside. Scrolling down is reading: they
 * go. Turning back up is looking for something else: they return.
 */
export interface ScrollAway {
  away: boolean
  /** The furthest point reached in the current direction. Null until the first
   *  scroll, which is often the list being put back where it was left: that is
   *  not a gesture and hides nothing. */
  turn: number | null
}

export const SCROLL_START: ScrollAway = { away: false, turn: null }

/** This far in one direction before anything moves, so a resting thumb or the
 *  bounce at the end of a list does not make the controls flicker. */
export const TURN_PX = 24
/** The space the controls leave at the top of the list. While it is in view
 *  they stay, or there would be a hole. */
export const HEAD_PX = 48

export function nextScrollAway(state: ScrollAway, scrollTop: number, maxScrollTop: number): ScrollAway {
  // iOS reports positions past both ends while the list bounces.
  const y = Math.min(Math.max(0, maxScrollTop), Math.max(0, scrollTop))
  if (state.turn === null || y <= HEAD_PX) return { away: false, turn: y }
  if (state.away) {
    return state.turn - y >= TURN_PX ? { away: false, turn: y } : { away: true, turn: Math.max(state.turn, y) }
  }
  return y - state.turn >= TURN_PX ? { away: true, turn: y } : { away: false, turn: Math.min(state.turn, y) }
}
