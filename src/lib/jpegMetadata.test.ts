import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { stripJpegMetadata } from './jpegMetadata.js'

const seg = (marker: number, payload: Buffer) => {
  const h = Buffer.from([0xff, marker, 0, 0])
  h.writeUInt16BE(payload.length + 2, 2)
  return Buffer.concat([h, payload])
}

/** Little-endian EXIF: Orientation=6 and a GPS IFD holding a recognisable marker string. */
function exifWithGps(): Buffer {
  const gpsText = Buffer.from('GPSMARK-17.3850N-78.4867E\0')
  const tiff = Buffer.alloc(8 + 2 + 24 + 4 + 2 + 12 + 4 + gpsText.length)
  tiff.write('II', 0, 'latin1'); tiff.writeUInt16LE(42, 2); tiff.writeUInt32LE(8, 4)
  tiff.writeUInt16LE(2, 8)
  tiff.writeUInt16LE(0x0112, 10); tiff.writeUInt16LE(3, 12); tiff.writeUInt32LE(1, 14); tiff.writeUInt16LE(6, 18)
  const gpsIfd = 8 + 2 + 24 + 4
  tiff.writeUInt16LE(0x8825, 22); tiff.writeUInt16LE(4, 24); tiff.writeUInt32LE(1, 26); tiff.writeUInt32LE(gpsIfd, 30)
  tiff.writeUInt32LE(0, 34) // next IFD
  tiff.writeUInt16LE(1, gpsIfd)
  tiff.writeUInt16LE(0x0002, gpsIfd + 2); tiff.writeUInt16LE(2, gpsIfd + 4); tiff.writeUInt32LE(gpsText.length, gpsIfd + 6)
  tiff.writeUInt32LE(gpsIfd + 2 + 12 + 4, gpsIfd + 10)
  gpsText.copy(tiff, gpsIfd + 2 + 12 + 4)
  return seg(0xe1, Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), tiff]))
}

const jpeg = (...segments: Buffer[]) =>
  Buffer.concat([Buffer.from([0xff, 0xd8]), ...segments, seg(0xda, Buffer.from([0, 0])), Buffer.from('SCANDATA'), Buffer.from([0xff, 0xd9])])

describe('stripJpegMetadata', () => {
  const jfif = seg(0xe0, Buffer.from('JFIF\0\x01\x01\0\0\x01\0\x01\0\0'))

  it('cuts everything after the end-of-image marker (Motion Photo video, second JPEG with GPS)', () => {
    const trailer = Buffer.concat([Buffer.from('....ftypmp42'), exifWithGps(), Buffer.from('GPSMARK-IN-TRAILER')])
    const out = stripJpegMetadata(Buffer.concat([jpeg(jfif), trailer]))
    assert.ok(!out.includes('GPSMARK') && !out.includes('ftypmp42'))
    assert.ok(out.includes('SCANDATA'))
    assert.deepEqual([...out.subarray(-2)], [0xff, 0xd9])
  })

  it('drops vendor segments APP3-APP12 and the multi-picture index but keeps ICC colour data', () => {
    const out = stripJpegMetadata(jpeg(jfif, seg(0xe2, Buffer.from('MPF\0GPSMARK')), seg(0xeb, Buffer.from('C2PA-LOCATION')), seg(0xe3, Buffer.from('VENDOR-GPS')), seg(0xe2, Buffer.from('ICC_PROFILE\0COLOURS'))))
    for (const leak of ['GPSMARK', 'C2PA', 'VENDOR-GPS']) assert.ok(!out.includes(leak), `${leak} must be gone`)
    assert.ok(out.includes('ICC_PROFILE') && out.includes('SCANDATA'))
  })

  it('removes GPS, XMP, IPTC and comments but keeps the image data', () => {
    const input = jpeg(jfif, exifWithGps(), seg(0xe1, Buffer.from('http://ns.adobe.com/xap/1.0/\0<x:xmpmeta GPSMARK/>')), seg(0xed, Buffer.from('IPTC-NAME-RAVI')), seg(0xfe, Buffer.from('comment-PHONE')))
    assert.ok(input.includes('GPSMARK'))
    const out = stripJpegMetadata(input)
    for (const leak of ['GPSMARK', 'IPTC-NAME-RAVI', 'comment-PHONE', 'xmpmeta']) assert.ok(!out.includes(leak), `${leak} must be gone`)
    assert.ok(out.includes('SCANDATA'))
    assert.deepEqual([...out.subarray(0, 2)], [0xff, 0xd8])
    assert.deepEqual([...out.subarray(-2)], [0xff, 0xd9])
  })

  it('keeps the orientation so rotated photos stay upright, and keeps JFIF first', () => {
    const out = stripJpegMetadata(jpeg(jfif, exifWithGps()))
    assert.equal(out[2 + 1], 0xe0, 'JFIF stays first')
    const exifAt = out.indexOf(Buffer.from('Exif\0\0', 'latin1'))
    assert.ok(exifAt > 0)
    const tiff = out.subarray(exifAt + 6)
    assert.equal(tiff.toString('latin1', 0, 2), 'MM')
    assert.equal(tiff.readUInt16BE(10), 0x0112)
    assert.equal(tiff.readUInt16BE(18), 6)
    assert.equal(tiff.readUInt16BE(8), 1, 'exactly one tag survives')
  })

  it('a photo with no EXIF passes through unchanged', () => {
    const input = jpeg(jfif)
    assert.deepEqual(stripJpegMetadata(input), input)
  })

  it('rejects things that are not well-formed JPEGs', () => {
    assert.throws(() => stripJpegMetadata(Buffer.from('GIF89a......')), /Not a JPEG/)
    assert.throws(() => stripJpegMetadata(Buffer.concat([Buffer.from([0xff, 0xd8]), seg(0xe1, Buffer.from('Exif\0\0xx')).subarray(0, 6)])), /Malformed/)
    assert.throws(() => stripJpegMetadata(Buffer.from([0xff, 0xd8, 0xff, 0xe1, 0x00, 0x04, 0x01, 0x02])), /Malformed/)
  })
})
