import { describe, expect, it } from 'vitest'
import { parseJpegExif } from './photo-exif'

function buildSyntheticExifJpeg(options: {
  littleEndian: boolean
  latDms: [number, number, number]
  latRef: 'N' | 'S'
  lngDms: [number, number, number]
  lngRef: 'E' | 'W'
  dateTime?: string
}): ArrayBuffer {
  const le = options.littleEndian
  const buf = new ArrayBuffer(512)
  const view = new DataView(buf)
  const bytes = new Uint8Array(buf)

  // JPEG SOI + APP1 marker
  view.setUint16(0, 0xffd8, false)
  view.setUint16(2, 0xffe1, false)
  view.setUint16(4, 300, false)
  // "Exif\0\0"
  bytes.set([0x45, 0x78, 0x69, 0x66, 0x00, 0x00], 6)

  const tiff = 12
  view.setUint16(tiff, le ? 0x4949 : 0x4d4d, false)
  view.setUint16(tiff + 2, 0x002a, le)
  view.setUint32(tiff + 4, 8, le) // IFD0 at tiff + 8

  const ifd0 = tiff + 8
  const exifIfdRel = 48
  const gpsIfdRel = 100
  const dateStrRel = 180
  const latDataRel = 210
  const lngDataRel = 240

  // IFD0: 2 entries (ExifIFD 0x8769, GPSIFD 0x8825)
  view.setUint16(ifd0, 2, le)
  // Entry 0: ExifIFD
  view.setUint16(ifd0 + 2, 0x8769, le)
  view.setUint16(ifd0 + 4, 4, le)
  view.setUint32(ifd0 + 6, 1, le)
  view.setUint32(ifd0 + 10, exifIfdRel, le)
  // Entry 1: GPSIFD
  view.setUint16(ifd0 + 14, 0x8825, le)
  view.setUint16(ifd0 + 16, 4, le)
  view.setUint32(ifd0 + 18, 1, le)
  view.setUint32(ifd0 + 22, gpsIfdRel, le)

  // ExifIFD: 1 entry (DateTimeOriginal 0x9003)
  const exifIfd = tiff + exifIfdRel
  if (options.dateTime) {
    view.setUint16(exifIfd, 1, le)
    view.setUint16(exifIfd + 2, 0x9003, le)
    view.setUint16(exifIfd + 4, 2, le)
    view.setUint32(exifIfd + 6, options.dateTime.length + 1, le)
    view.setUint32(exifIfd + 10, dateStrRel, le)
    for (let i = 0; i < options.dateTime.length; i += 1) {
      bytes[tiff + dateStrRel + i] = options.dateTime.charCodeAt(i)
    }
  } else {
    view.setUint16(exifIfd, 0, le)
  }

  // GPS IFD: 4 entries (LatRef, Lat, LngRef, Lng)
  const gpsIfd = tiff + gpsIfdRel
  view.setUint16(gpsIfd, 4, le)
  // LatRef
  view.setUint16(gpsIfd + 2, 0x0001, le)
  view.setUint16(gpsIfd + 4, 2, le)
  view.setUint32(gpsIfd + 6, 2, le)
  bytes[gpsIfd + 10] = options.latRef.charCodeAt(0)
  // Lat
  view.setUint16(gpsIfd + 14, 0x0002, le)
  view.setUint16(gpsIfd + 16, 5, le)
  view.setUint32(gpsIfd + 18, 3, le)
  view.setUint32(gpsIfd + 22, latDataRel, le)
  // LngRef
  view.setUint16(gpsIfd + 26, 0x0003, le)
  view.setUint16(gpsIfd + 28, 2, le)
  view.setUint32(gpsIfd + 30, 2, le)
  bytes[gpsIfd + 34] = options.lngRef.charCodeAt(0)
  // Lng
  view.setUint16(gpsIfd + 38, 0x0004, le)
  view.setUint16(gpsIfd + 40, 5, le)
  view.setUint32(gpsIfd + 42, 3, le)
  view.setUint32(gpsIfd + 46, lngDataRel, le)

  const writeDms = (rel: number, [d, m, s]: [number, number, number]) => {
    const base = tiff + rel
    view.setUint32(base, d, le); view.setUint32(base + 4, 1, le)
    view.setUint32(base + 8, m, le); view.setUint32(base + 12, 1, le)
    view.setUint32(base + 16, Math.round(s * 100), le); view.setUint32(base + 20, 100, le)
  }
  writeDms(latDataRel, options.latDms)
  writeDms(lngDataRel, options.lngDms)

  return buf
}

describe('JPEG EXIF GPS & date extractor', () => {
  it('extracts Suzhou WGS-84 GPS and DateTimeOriginal from little-endian JPEG EXIF', () => {
    const jpeg = buildSyntheticExifJpeg({
      littleEndian: true,
      latDms: [31, 19, 13.44],
      latRef: 'N',
      lngDms: [120, 42, 48.6],
      lngRef: 'E',
      dateTime: '2026:11:29 14:30:00',
    })
    const info = parseJpegExif(jpeg)
    expect(info).not.toBeNull()
    expect(info!.lat).toBeCloseTo(31.3204, 4)
    expect(info!.lng).toBeCloseTo(120.7135, 4)
    expect(info!.date).toBe('2026-11-29')
  })

  it('handles big-endian JPEG EXIF and S/W negative hemispheres', () => {
    const jpeg = buildSyntheticExifJpeg({
      littleEndian: false,
      latDms: [51, 30, 19.8],
      latRef: 'N',
      lngDms: [0, 5, 27.6],
      lngRef: 'W',
      dateTime: '2026:03:14 09:15:00',
    })
    const info = parseJpegExif(jpeg)
    expect(info).not.toBeNull()
    expect(info!.lat).toBeCloseTo(51.5055, 4)
    expect(info!.lng).toBeCloseTo(-0.091, 4)
    expect(info!.date).toBe('2026-03-14')
  })

  it('returns null safely for non-JPEG or truncated buffers', () => {
    expect(parseJpegExif(new ArrayBuffer(0))).toBeNull()
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    expect(parseJpegExif(png.buffer)).toBeNull()
  })
})
