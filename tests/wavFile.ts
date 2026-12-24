/** Makes WAV files for the tests of `Convolution` lines. */

interface WavOptions {
  rate?: number
  bits?: 8 | 16 | 24 | 32 | 64
  float?: boolean
  /** The longer header that newer programs write. */
  extensible?: boolean
  /** Written in place of the real size of the sound. */
  statedSize?: number
}

export function wavFile(channels: number[][], options: WavOptions = {}): Uint8Array<ArrayBuffer> {
  const { rate = 48000, bits = 32, float = bits >= 32, extensible = false, statedSize } = options
  const bytes = bits / 8
  const size = channels.length * channels[0].length * bytes
  const headerSize = extensible ? 40 : 16
  // A chunk with an odd size and its padding, as a title would be.
  const title = 'LIST\x03\0\0\0abc\0'
  const view = new DataView(new ArrayBuffer(12 + title.length + 8 + headerSize + 8 + size))
  let at = 0
  const text = (value: string) => value.split('').forEach((c) => view.setUint8(at++, c.charCodeAt(0)))
  const number = (value: number, width: 2 | 4) => {
    if (width === 2) view.setUint16(at, value, true)
    else view.setUint32(at, value, true)
    at += width
  }
  const tag = float ? 3 : 1

  text('RIFF')
  number(view.byteLength - 8, 4)
  text(`WAVE${title}fmt `)
  number(headerSize, 4)
  number(extensible ? 0xfffe : tag, 2)
  number(channels.length, 2)
  number(rate, 4)
  number(rate * channels.length * bytes, 4)
  number(channels.length * bytes, 2)
  number(bits, 2)
  if (extensible) {
    number(22, 2)
    number(bits, 2)
    number(0, 4)
    number(tag, 2)
    text('\0\0\0\0\x10\0\x80\0\0\xaa\0\x38\x9b\x71')
  }
  text('data')
  number(statedSize ?? size, 4)
  channels[0].forEach((_, i) => {
    for (const channel of channels) {
      const value = channel[i] ?? 0
      const whole = Math.round(value * 2 ** (bits - 1))
      if (float && bits === 32) view.setFloat32(at, value, true)
      else if (float) view.setFloat64(at, value, true)
      else if (bits === 8) view.setUint8(at, whole + 128)
      else if (bits === 16) view.setInt16(at, whole, true)
      else if (bits === 32) view.setInt32(at, whole, true)
      else {
        view.setUint16(at, whole & 0xffff, true)
        view.setInt8(at + 2, whole >> 16)
      }
      at += bytes
    }
  })
  return new Uint8Array(view.buffer)
}
