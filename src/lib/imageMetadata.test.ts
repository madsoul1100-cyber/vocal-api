import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { InvalidImageError } from './jpegMetadata.js'
import { stripImageMetadata, stripPngMetadata, stripWebpMetadata } from './imageMetadata.js'

const pngChunk = (type: string, data: Buffer) => {
  const b = Buffer.alloc(12 + data.length)
  b.writeUInt32BE(data.length, 0); b.write(type, 4, 'latin1'); data.copy(b, 8) // CRC left zero: we copy chunks verbatim
  return b
}
const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const png = (...chunks: Buffer[]) => Buffer.concat([PNG_SIG, pngChunk('IHDR', Buffer.alloc(13)), ...chunks, pngChunk('IEND', Buffer.alloc(0))])

const riff = (...chunks: Buffer[]) => {
  const body = Buffer.concat(chunks)
  const h = Buffer.alloc(12); h.write('RIFF', 0, 'latin1'); h.writeUInt32LE(body.length + 4, 4); h.write('WEBP', 8, 'latin1')
  return Buffer.concat([h, body])
}
const webpChunk = (type: string, data: Buffer) => {
  const pad = data.length % 2 ? Buffer.alloc(1) : Buffer.alloc(0)
  const h = Buffer.alloc(8); h.write(type, 0, 'latin1'); h.writeUInt32LE(data.length, 4)
  return Buffer.concat([h, data, pad])
}

describe('PNG', () => {
  it('drops text/EXIF/time chunks, keeps pixels and colour data', () => {
    const input = png(pngChunk('tEXt', Buffer.from('Comment\0GPSMARK-17.38N')), pngChunk('eXIf', Buffer.from('GPSMARK-exif')), pngChunk('tIME', Buffer.alloc(7)), pngChunk('gAMA', Buffer.alloc(4)), pngChunk('IDAT', Buffer.from('PIXELS')))
    const out = stripPngMetadata(input)
    assert.ok(!out.includes('GPSMARK'))
    assert.ok(out.includes('PIXELS'))
    assert.ok(out.includes('gAMA'))
    assert.ok(!out.includes('tIME'))
  })
  it('drops content-credential chunks (caBX)', () => {
    assert.ok(!stripPngMetadata(png(pngChunk('caBX', Buffer.from('C2PA-LOCATION')), pngChunk('IDAT', Buffer.from('PIXELS')))).includes('C2PA'))
  })
  it('rejects non-PNG and truncated files', () => {
    assert.throws(() => stripPngMetadata(Buffer.from('not a png at all, really not')), /Not a PNG/)
    assert.throws(() => stripPngMetadata(png().subarray(0, 30)), /Malformed/)
  })
})

describe('WebP', () => {
  it('drops EXIF and XMP chunks, clears their flags, fixes the RIFF size', () => {
    const vp8x = Buffer.alloc(10); vp8x[0] = 0x08 | 0x04 | 0x10
    const input = riff(webpChunk('VP8X', vp8x), webpChunk('EXIF', Buffer.from('GPSMARK-17.38N!')), webpChunk('XMP ', Buffer.from('<x GPSMARK/>')), webpChunk('VP8 ', Buffer.from('PIXELS')))
    const out = stripWebpMetadata(input)
    assert.ok(!out.includes('GPSMARK'))
    assert.ok(out.includes('PIXELS'))
    assert.equal(out.readUInt32LE(4), out.length - 8)
    assert.equal(out[12 + 8], 0x10, 'only the unrelated flag remains')
  })
  it('ignores junk after the declared size instead of failing', () => {
    const input = Buffer.concat([riff(webpChunk('VP8 ', Buffer.from('PIXELS')), webpChunk('EXIF', Buffer.from('GPSMARK'))), Buffer.from('TRAILING-JUNK-BYTES')])
    const out = stripWebpMetadata(input)
    assert.ok(out.includes('PIXELS') && !out.includes('GPSMARK') && !out.includes('JUNK'))
  })
  it('rejects non-WebP', () => assert.throws(() => stripWebpMetadata(Buffer.from('RIFFxxxxWAVEfmt ......')), /Not a WebP/))
})

describe('stripImageMetadata', () => {
  it('leaves unsupported formats alone (null), whatever type the client claimed', () => {
    const heic = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypheic'), Buffer.alloc(16)])
    assert.equal(stripImageMetadata(heic), null)
  })
  it('picks the parser from the file bytes', () => {
    assert.ok(!stripImageMetadata(png(pngChunk('tEXt', Buffer.from('GPSMARK'))))!.includes('GPSMARK'))
    assert.throws(() => stripImageMetadata(Buffer.from([0xff, 0xd8, 1, 2, 3, 4])), InvalidImageError)
  })
})
