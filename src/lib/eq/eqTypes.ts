/** A config file as it was pasted or picked. The text is never reformatted. */
export interface EqFile {
  name: string
  text: string
}

/** One point of a `GraphicEQ` curve. */
export interface EqPoint {
  frequency: number
  gainDb: number
}
