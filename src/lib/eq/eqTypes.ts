/** A file of a config as it was pasted or picked. The text is never reformatted. */
export interface EqFile {
  name: string
  text: string
  /** The bytes of a sound file, for `Convolution`. Its text is empty. */
  audio?: Uint8Array<ArrayBuffer>
}

/** One point of a `GraphicEQ` curve. */
export interface EqPoint {
  frequency: number
  gainDb: number
}
