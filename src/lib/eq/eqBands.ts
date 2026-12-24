/** The ten fixed bands of the Bands mode. */

export const BAND_FREQUENCIES = [31, 62, 125, 250, 500, 1000, 2000, 4000, 8000, 16000]
export const BAND_MAX_DB = 12
export const BAND_STEP_DB = 0.5

export const FLAT_BANDS: number[] = BAND_FREQUENCIES.map(() => 0)

export function clampBandGain(db: number): number {
  const stepped = Math.round(db / BAND_STEP_DB) * BAND_STEP_DB
  // `|| 0` turns −0 into 0.
  return Math.min(BAND_MAX_DB, Math.max(-BAND_MAX_DB, stepped)) || 0
}
