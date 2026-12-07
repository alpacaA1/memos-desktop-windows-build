/**
 * 零依赖 JPEG EXIF 位置与拍摄日期解析器（纯本地、只作非阻塞提示）。
 * - 仅读取 JPEG APP1 Exif 段中的 GPS 经纬度（WGS-84）与拍摄日期（DateTimeOriginal）。
 * - 任何非 JPEG、缺失或损坏的 EXIF 均静默返回 null，绝不打断正常打卡。
 */

import { isValidLatLng, roundCoord } from './footprint-geo'

export interface PhotoExifInfo {
  lat?: number
  lng?: number
  /** YYYY-MM-DD */
  date?: string
}

function readAscii(view: DataView, offset: number, length: number): string {
  if (offset < 0 || length <= 0 || offset + length > view.byteLength) return ''
  let out = ''
  for (let i = 0; i < length; i += 1) {
    const code = view.getUint8(offset + i)
    if (code === 0) break
    out += String.fromCharCode(code)
  }
  return out.trim()
}

function readRational(view: DataView, offset: number, littleEndian: boolean): number | null {
  if (offset < 0 || offset + 8 > view.byteLength) return null
  const num = view.getUint32(offset, littleEndian)
  const den = view.getUint32(offset + 4, littleEndian)
  if (!den) return null
  return num / den
}

function readDms(view: DataView, offset: number, littleEndian: boolean): number | null {
  const deg = readRational(view, offset, littleEndian)
  const min = readRational(view, offset + 8, littleEndian)
  const sec = readRational(view, offset + 16, littleEndian)
  if (deg === null || min === null || sec === null) return null
  return deg + min / 60 + sec / 3600
}

function parseExifDate(raw: string): string | undefined {
  const m = /^(\d{4}):(\d{2}):(\d{2})/.exec(raw.trim())
  if (!m) return undefined
  const key = `${m[1]}-${m[2]}-${m[3]}`
  const parsed = Date.parse(key)
  if (!Number.isFinite(parsed) || new Date(parsed).toISOString().slice(0, 10) !== key) return undefined
  return key
}

function parseTiffBlock(view: DataView, tiffStart: number): PhotoExifInfo | null {
  if (tiffStart + 8 > view.byteLength) return null
  const byteOrder = view.getUint16(tiffStart, false)
  const littleEndian = byteOrder === 0x4949
  if (!littleEndian && byteOrder !== 0x4d4d) return null
  if (view.getUint16(tiffStart + 2, littleEndian) !== 0x002a) return null

  const ifd0Rel = view.getUint32(tiffStart + 4, littleEndian)
  const ifd0Offset = tiffStart + ifd0Rel
  if (ifd0Offset + 2 > view.byteLength) return null

  let exifIfdOffset: number | null = null
  let gpsIfdOffset: number | null = null
  let fallbackDate: string | undefined

  const readIfdEntries = (
    ifdOffset: number,
    onEntry: (tag: number, type: number, count: number, valueOffset: number) => void,
  ) => {
    if (ifdOffset < tiffStart || ifdOffset + 2 > view.byteLength) return
    const count = view.getUint16(ifdOffset, littleEndian)
    const maxEntries = Math.min(count, 256)
    for (let i = 0; i < maxEntries; i += 1) {
      const entry = ifdOffset + 2 + i * 12
      if (entry + 12 > view.byteLength) break
      const tag = view.getUint16(entry, littleEndian)
      const type = view.getUint16(entry + 2, littleEndian)
      const valCount = view.getUint32(entry + 4, littleEndian)
      const valOrOffset = entry + 8
      onEntry(tag, type, valCount, valOrOffset)
    }
  }

  readIfdEntries(ifd0Offset, (tag, _type, count, valOffset) => {
    if (tag === 0x8769) {
      exifIfdOffset = tiffStart + view.getUint32(valOffset, littleEndian)
    } else if (tag === 0x8825) {
      gpsIfdOffset = tiffStart + view.getUint32(valOffset, littleEndian)
    } else if (tag === 0x0132 && count >= 10) {
      const strOffset = count > 4 ? tiffStart + view.getUint32(valOffset, littleEndian) : valOffset
      fallbackDate = parseExifDate(readAscii(view, strOffset, Math.min(count, 32)))
    }
  })

  let originalDate: string | undefined
  if (exifIfdOffset !== null) {
    readIfdEntries(exifIfdOffset, (tag, _type, count, valOffset) => {
      if ((tag === 0x9003 || tag === 0x9004) && count >= 10 && !originalDate) {
        const strOffset = count > 4 ? tiffStart + view.getUint32(valOffset, littleEndian) : valOffset
        originalDate = parseExifDate(readAscii(view, strOffset, Math.min(count, 32)))
      }
    })
  }

  let latRef = ''
  let lngRef = ''
  let latVal: number | null = null
  let lngVal: number | null = null

  if (gpsIfdOffset !== null) {
    readIfdEntries(gpsIfdOffset, (tag, _type, count, valOffset) => {
      if (tag === 0x0001) {
        latRef = readAscii(view, valOffset, Math.min(count, 4)).toUpperCase()
      } else if (tag === 0x0003) {
        lngRef = readAscii(view, valOffset, Math.min(count, 4)).toUpperCase()
      } else if (tag === 0x0002 && count >= 3) {
        const dataOffset = tiffStart + view.getUint32(valOffset, littleEndian)
        latVal = readDms(view, dataOffset, littleEndian)
      } else if (tag === 0x0004 && count >= 3) {
        const dataOffset = tiffStart + view.getUint32(valOffset, littleEndian)
        lngVal = readDms(view, dataOffset, littleEndian)
      }
    })
  }

  let lat: number | undefined
  let lng: number | undefined
  if (latVal !== null && lngVal !== null) {
    const signedLat = latRef === 'S' ? -latVal : latVal
    const signedLng = lngRef === 'W' ? -lngVal : lngVal
    if (isValidLatLng(signedLat, signedLng) && (Math.abs(signedLat) > 0.0001 || Math.abs(signedLng) > 0.0001)) {
      lat = roundCoord(signedLat)
      lng = roundCoord(signedLng)
    }
  }

  const date = originalDate || fallbackDate
  if (lat === undefined && lng === undefined && !date) return null
  return { lat, lng, date }
}

/** 从 JPEG 字节缓冲区提取 EXIF GPS 与拍摄日期 */
export function parseJpegExif(buffer: ArrayBuffer): PhotoExifInfo | null {
  try {
    const view = new DataView(buffer)
    if (view.byteLength < 12 || view.getUint16(0, false) !== 0xffd8) return null
    let offset = 2
    while (offset + 4 <= view.byteLength) {
      if (view.getUint8(offset) !== 0xff) break
      const marker = view.getUint8(offset + 1)
      if (marker === 0xda || marker === 0xd9) break // SOS / EOI
      const segLength = view.getUint16(offset + 2, false)
      if (segLength < 2 || offset + 2 + segLength > view.byteLength) break
      if (marker === 0xe1 && segLength >= 14) {
        const header = readAscii(view, offset + 4, 6)
        if (header === 'Exif') {
          return parseTiffBlock(view, offset + 10)
        }
      }
      offset += 2 + segLength
    }
  } catch {
    return null
  }
  return null
}

/** 从图片 File / Blob 尝试读取 EXIF 位置与日期（只读前 256KB，速度快且不阻塞） */
export async function readPhotoExifFromBlob(blob: Blob): Promise<PhotoExifInfo | null> {
  if (!blob || (blob.type && !blob.type.includes('jpeg') && !blob.type.includes('jpg'))) {
    return null
  }
  try {
    const slice = blob.slice(0, 256 * 1024)
    const buffer = typeof slice.arrayBuffer === 'function'
      ? await slice.arrayBuffer()
      : await new Response(slice).arrayBuffer()
    return parseJpegExif(buffer)
  } catch {
    return null
  }
}
