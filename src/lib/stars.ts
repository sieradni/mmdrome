export type StarSegment = 'full' | 'half' | 'empty'

/** The app's 0–100 rating as five stars. */
export function starSegments(rating: number): StarSegment[] {
  return Array.from({ length: 5 }, (_, i) => {
    const fill = rating / 20 - i
    return fill >= 0.75 ? 'full' : fill >= 0.25 ? 'half' : 'empty'
  })
}

/** The rating as a number of stars, for a row too narrow to draw five: 90 is 4.5. */
export function starCount(rating: number): number {
  return Math.round(rating / 2) / 10
}

/** Pressing the star that already ends the rating clears it. */
export function ratingAfterStarPress(rating: number, star: number): number {
  return rating === star * 20 ? 0 : star * 20
}
