import { stripJpegMetadata } from './jpegMetadata.js'

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
// Chunks that can carry location, device or text data. Everything else (pixels, palette, colour) is kept as is.
const PNG_DROP = new Set(['eXIf', 'tEXt', 'zTXt', 'iTXt', 'tIME'])

/** Drop metadata chunks from a PNG. Throws on a malformed file. */
export function stripPngMetadata(input: Buffer): Buffer {
  if (input.length < 8 + 12 || !input.subarray(0, 8).equals(PNG_SIG)) throw new Error('Not a PNG')
  const parts: Buffer[] = [input.subarray(0, 8)]
  let i = 8
  let sawEnd = false
  while (i + 12 <= input.length) {
    const len = input.readUInt32BE(i)
    const end = i + 12 + len
    if (end > input.length) throw new Error('Malformed PNG')
    const type = input.toString('latin1', i + 4, i + 8)
    if (!PNG_DROP.has(type)) parts.push(input.subarray(i, end))
    i = end
    if (type === 'IEND') { sawEnd = true; break }
  }
  if (!sawEnd) throw new Error('Malformed PNG')
  return Buffer.concat(parts)
}

/** Drop EXIF and XMP chunks from a WebP and clear their flags. Throws on a malformed file. */
export function stripWebpMetadata(input: Buffer): Buffer {
  if (input.length < 20 || input.toString('latin1', 0, 4) !== 'RIFF' || input.toString('latin1', 8, 12) !== 'WEBP') throw new Error('Not a WebP')
  const parts: Buffer[] = []
  let i = 12
  while (i + 8 <= input.length) {
    const type = input.toString('latin1', i, i + 4)
    const size = input.readUInt32LE(i + 4)
    const end = i + 8 + size + (size % 2)
    if (i + 8 + size > input.length) throw new Error('Malformed WebP')
    const chunk = input.subarray(i, Math.min(end, input.length))
    if (type === 'EXIF' || type === 'XMP ') {
      // dropped
    } else if (type === 'VP8X' && size >= 1) {
      const c = Buffer.from(chunk)
      c[8] &= ~(0x08 | 0x04) // EXIF and XMP flags
      parts.push(c)
    } else {
      parts.push(chunk)
    }
    i = end
  }
  const body = Buffer.concat(parts)
  const head = Buffer.alloc(12)
  head.write('RIFF', 0, 'latin1')
  head.writeUInt32LE(body.length + 4, 4)
  head.write('WEBP', 8, 'latin1')
  return Buffer.concat([head, body])
}

/** Metadata-free copy for the formats we can clean; null for formats we leave untouched (HEIC, GIF, ...). */
export function stripImageMetadata(input: Buffer, mime: string): Buffer | null {
  switch (mime.split(';')[0].trim().toLowerCase()) {
    case 'image/jpeg': return stripJpegMetadata(input)
    case 'image/png': return stripPngMetadata(input)
    case 'image/webp': return stripWebpMetadata(input)
    default: return null
  }
}
