/** The file is not a well-formed image of the kind it looks like; the upload is rejected (not a storage error). */
export class InvalidImageError extends Error {}

/**
 * Remove location and other metadata from a JPEG (EXIF incl. GPS, XMP, IPTC, comments).
 * The orientation tag is kept in a minimal EXIF block so rotated phone photos still display upright.
 * Throws on a file that is not a well-formed JPEG; the caller rejects the upload.
 * Anything after the end-of-image marker (Motion Photo video, second JPEG with its own GPS) is cut.
 */
export function stripJpegMetadata(input: Buffer): Buffer {
  if (input.length < 4 || input[0] !== 0xff || input[1] !== 0xd8) throw new InvalidImageError('Not a JPEG')
  const kept: Buffer[] = []
  let orientation: number | null = null
  let i = 2
  let sawScan = false
  while (i + 2 <= input.length) {
    if (input[i] !== 0xff) throw new InvalidImageError('Malformed JPEG')
    const marker = input[i + 1]
    if (marker === 0xff) { i++; continue } // fill byte
    if (marker === 0xda) {
      // Start of scan. In entropy-coded data 0xFF is always stuffed (FF00) or a restart marker, so the first FFD9 is the real end.
      const eoi = input.indexOf(Buffer.from([0xff, 0xd9]), i + 2)
      kept.push(input.subarray(i, eoi === -1 ? input.length : eoi + 2))
      sawScan = true
      break
    }
    if (marker === 0xd9) { kept.push(input.subarray(i, i + 2)); sawScan = true; break }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { kept.push(input.subarray(i, i + 2)); i += 2; continue }
    if (i + 4 > input.length) throw new InvalidImageError('Malformed JPEG')
    const len = input.readUInt16BE(i + 2)
    if (len < 2 || i + 2 + len > input.length) throw new InvalidImageError('Malformed JPEG')
    const seg = input.subarray(i, i + 2 + len)
    if (marker === 0xe1) {
      const payload = seg.subarray(4)
      if (payload.subarray(0, 6).toString('latin1') === 'Exif\0\0') orientation = readOrientation(payload.subarray(6))
      // every APP1 (EXIF, XMP) is dropped
    } else if (marker === 0xed || marker === 0xfe || (marker >= 0xe3 && marker <= 0xec) || (marker === 0xe2 && seg.subarray(4, 8).toString('latin1') === 'MPF\0')) {
      // IPTC/Photoshop, comments, APP3-APP12 (vendor data, content credentials) and multi-picture index are dropped; ICC (APP2) and Adobe (APP14) stay
    } else {
      kept.push(seg)
    }
    i += 2 + len
  }
  if (!sawScan) throw new InvalidImageError('Malformed JPEG')
  const parts: Buffer[] = [input.subarray(0, 2)]
  const head = kept[0]
  const afterJfif = head && head[1] === 0xe0 ? 1 : 0 // keep JFIF first, as readers expect
  parts.push(...kept.slice(0, afterJfif))
  if (orientation && orientation !== 1) parts.push(orientationOnlyExif(orientation))
  parts.push(...kept.slice(afterJfif))
  return Buffer.concat(parts)
}

function readOrientation(tiff: Buffer): number | null {
  if (tiff.length < 14) return null
  const le = tiff.toString('latin1', 0, 2) === 'II'
  if (!le && tiff.toString('latin1', 0, 2) !== 'MM') return null
  const u16 = (o: number) => (le ? tiff.readUInt16LE(o) : tiff.readUInt16BE(o))
  const u32 = (o: number) => (le ? tiff.readUInt32LE(o) : tiff.readUInt32BE(o))
  const ifd = u32(4)
  if (ifd + 2 > tiff.length) return null
  const n = u16(ifd)
  for (let k = 0; k < n; k++) {
    const e = ifd + 2 + k * 12
    if (e + 12 > tiff.length) return null
    if (u16(e) === 0x0112 && u16(e + 2) === 3) {
      const v = u16(e + 8)
      return v >= 1 && v <= 8 ? v : null
    }
  }
  return null
}

function orientationOnlyExif(o: number): Buffer {
  const tiff = Buffer.alloc(26)
  tiff.write('MM', 0, 'latin1')
  tiff.writeUInt16BE(0x002a, 2)
  tiff.writeUInt32BE(8, 4) // IFD0 offset
  tiff.writeUInt16BE(1, 8) // one entry
  tiff.writeUInt16BE(0x0112, 10) // Orientation
  tiff.writeUInt16BE(3, 12) // SHORT
  tiff.writeUInt32BE(1, 14) // count
  tiff.writeUInt16BE(o, 18)
  const seg = Buffer.alloc(4 + 6 + 26)
  seg[0] = 0xff
  seg[1] = 0xe1
  seg.writeUInt16BE(2 + 6 + 26, 2)
  seg.write('Exif\0\0', 4, 'latin1')
  tiff.copy(seg, 10)
  return seg
}
