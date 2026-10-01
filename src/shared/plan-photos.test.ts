import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPhotoChecksum, deletePlanPhoto, getPlanPhoto, listPlanPhotos, migratePlanPhotosFromBackup, savePlanPhoto } from './plan-photos'

const mocks = vi.hoisted(() => ({ invoke: vi.fn(), remove: vi.fn() }))
vi.mock('@tauri-apps/api/core', () => ({ invoke: mocks.invoke }))
let legacy: Map<string, Blob>
let native: Map<string, { id: string; size: number; mimeType: string; checksum: string; bytes: number[] }>
let uploads: Map<string, { id: string; size: number; mimeType: string; bytes: number[] }>
let migrated: boolean
const digest = (bytes: number[]) => { const checksum = createPhotoChecksum(); checksum.update(new Uint8Array(bytes)); return checksum.digest() }
const OriginalBlob = Blob
// jsdom's Blob lacks arrayBuffer/text. Use its actual bytes through FileReader.
class TestBlob extends OriginalBlob {
  arrayBuffer(): Promise<ArrayBuffer> {
    return new Promise((resolve, reject) => {
      const reader = new FileReader()
      reader.onload = () => resolve(reader.result as ArrayBuffer)
      reader.onerror = () => reject(reader.error)
      reader.readAsArrayBuffer(this)
    })
  }
  async text() { return new TextDecoder().decode(await this.arrayBuffer()) }
  slice(start?: number, end?: number, type?: string) {
    const result = super.slice(start, end, type)
    Object.setPrototypeOf(result, TestBlob.prototype)
    return result
  }
}
class TestFile extends TestBlob {
  name: string
  constructor(parts: BlobPart[], name: string, options?: FilePropertyBag) { super(parts, options); this.name = name }
}

beforeEach(() => {
  vi.clearAllMocks()
  Reflect.deleteProperty(globalThis, 'chrome')
  Object.defineProperty(window, '__TAURI_INTERNALS__', { configurable: true, value: {} })
  legacy = new Map()
  native = new Map()
  uploads = new Map()
  migrated = true
  vi.stubGlobal('Blob', TestBlob)
  vi.stubGlobal('File', TestFile)
  mocks.invoke.mockImplementation(async (command, args) => {
    if (command === 'read_local_photo_store') return { migrated, photos: [...native.values()].map(({ bytes: _bytes, ...info }) => info) }
    if (command === 'is_local_photo_migration_complete') return migrated
    if (command === 'read_local_photo_info') {
      const found = native.get(args.photoId)
      if (!found) return { migrated, photo: null }
      const { bytes: _bytes, ...info } = found
      return { migrated, photo: info }
    }
    if (command === 'begin_local_photo') uploads.set(args.uploadId, { id: args.photoId, size: args.size, mimeType: args.mimeType, bytes: [] })
    else if (command === 'append_local_photo') {
      const partial = uploads.get(args.uploadId)!
      if (partial.bytes.length !== args.offset) throw new Error('偏移错误')
      partial.bytes = partial.bytes.concat(args.bytes)
    } else if (command === 'finish_local_photo') {
      const partial = uploads.get(args.uploadId)!
      if (partial.size !== partial.bytes.length || args.checksum !== digest(partial.bytes)) throw new Error('校验失败')
      const photo = { ...partial, checksum: args.checksum }
      native.set(photo.id, photo)
      const { bytes: _bytes, ...info } = photo
      return info
    } else if (command === 'read_local_photo_chunk') return native.get(args.photoId)!.bytes.slice(args.offset, args.offset + 256 * 1024)
    else if (command === 'migrate_local_photos_from_backup') migrated = true
    else throw new Error(`Unexpected command: ${command}`)
  })
  vi.stubGlobal('indexedDB', { open: () => {
    const request: any = { result: { transaction: () => {
      const transaction: any = { objectStore: () => ({
        get: (id: string) => {
          const get: any = { result: legacy.has(id) ? { id, blob: legacy.get(id) } : undefined }
          queueMicrotask(() => { get.onsuccess(); transaction.oncomplete() })
          return get
        },
        openCursor: () => {
          const entries = [...legacy.entries()]
          const cursorRequest: any = {}
          let index = 0
          const next = () => queueMicrotask(() => {
            const entry = entries[index++]
            cursorRequest.result = entry ? { value: { id: entry[0], blob: entry[1] }, continue: next } : null
            cursorRequest.onsuccess()
            if (!entry) transaction.oncomplete()
          })
          next()
          return cursorRequest
        },
        delete: (id: string) => { mocks.remove(id); legacy.delete(id); queueMicrotask(() => transaction.oncomplete()) },
        put: ({ id, blob }: { id: string; blob: Blob }) => { legacy.set(id, blob); queueMicrotask(() => transaction.oncomplete()) },
      }) }
      return transaction
    }, close: vi.fn() } }
    queueMicrotask(() => request.onsuccess())
    return request
  } })
})
afterEach(() => {
  vi.unstubAllGlobals()
  Reflect.deleteProperty(window, '__TAURI_INTERNALS__')
})

function addNative(id: string, bytes: number[], mimeType = 'image/png') {
  native.set(id, { id, bytes, size: bytes.length, mimeType, checksum: digest(bytes) })
}

describe('native immutable photo storage', () => {
  it('matches known FNV-1a 64 vectors and incremental chunks', () => {
    expect(digest([])).toBe('cbf29ce484222325')
    expect(digest([97, 98, 99])).toBe('e71fa2190541574b')
    const bytes = Array.from({ length: 2048 }, (_, index) => index % 256)
    let reference = 0xcbf29ce484222325n
    for (const byte of bytes) reference = BigInt.asUintN(64, (reference ^ BigInt(byte)) * 0x100000001b3n)
    const checksum = createPhotoChecksum()
    checksum.update(new Uint8Array(bytes.slice(0, 57)))
    checksum.update(new Uint8Array(bytes.slice(57)))
    expect(checksum.digest()).toBe(reference.toString(16).padStart(16, '0'))
  })

  it('writes and reads a photo larger than two chunks without touching IndexedDB', async () => {
    const bytes = new Uint8Array(700 * 1024).map((_, index) => index % 251)
    const file = new File([bytes], 'original.png', { type: 'image/png' })
    const id = await savePlanPhoto(file)
    expect(legacy.size).toBe(0)
    expect(mocks.invoke.mock.calls.filter(([command]) => command === 'append_local_photo').map(([, args]) => args.offset)).toEqual([0, 262144, 524288])
    const blob = await getPlanPhoto(id)
    expect(blob?.type).toBe('image/png')
    expect(new Uint8Array(await blob!.arrayBuffer())).toEqual(bytes)
    expect(await listPlanPhotos()).toEqual([{ id, size: bytes.length, mimeType: 'image/png' }])
  })

  it('does not publish an incomplete upload or report it as saved', async () => {
    const implementation = mocks.invoke.getMockImplementation()!
    mocks.invoke.mockImplementation(async (command, args) => {
      if (command === 'append_local_photo') throw new Error('磁盘已满')
      return implementation(command, args)
    })
    await expect(savePlanPhoto(new File(['abc'], 'p.png', { type: 'image/png' }))).rejects.toThrow('磁盘已满')
    expect(await listPlanPhotos()).toEqual([])
    expect(mocks.invoke.mock.calls.some(([command]) => command === 'finish_local_photo')).toBe(false)
    mocks.invoke.mockImplementation(implementation)
    expect(await savePlanPhoto(new File(['abc'], 'p.png', { type: 'image/png' }))).toBeTruthy()
  })

  it('detects same-size corruption and truncated or invalid downloaded chunks', async () => {
    addNative('photo-1', [1, 2, 3])
    native.get('photo-1')!.bytes[2] = 4
    await expect(getPlanPhoto('photo-1')).rejects.toThrow('内容校验失败')
    native.get('photo-1')!.bytes.pop()
    await expect(getPlanPhoto('photo-1')).rejects.toThrow('分块不完整')
  })

  it('reads a thumbnail by ID without asking for a full photo inventory', async () => {
    addNative('photo-1', [1, 2, 3])
    expect(await getPlanPhoto('photo-1')).toBeTruthy()
    expect(mocks.invoke.mock.calls.some(([command]) => command === 'read_local_photo_store')).toBe(false)
    expect(mocks.invoke).toHaveBeenCalledWith('read_local_photo_info', { photoId: 'photo-1' })
  })

  it('unions native and legacy originals before migration and ignores retained IndexedDB afterwards', async () => {
    migrated = false
    legacy.set('old-photo', new Blob(['old'], { type: 'image/jpeg' }))
    addNative('new-photo', [1, 2])
    expect(await listPlanPhotos()).toEqual([
      { id: 'new-photo', size: 2, mimeType: 'image/png' }, { id: 'old-photo', size: 3, mimeType: 'image/jpeg' },
    ])
    expect(await (await getPlanPhoto('old-photo'))!.text()).toBe('old')
    await migratePlanPhotosFromBackup('backup-1')
    expect(legacy.has('old-photo')).toBe(true)
    expect(await getPlanPhoto('old-photo')).toBe(null)
    expect(await listPlanPhotos()).toHaveLength(1)
  })

  it('never falls back to a legacy copy when native metadata is corrupt', async () => {
    legacy.set('photo-1', new Blob(['old'], { type: 'image/png' }))
    mocks.invoke.mockRejectedValue(new Error('照片迁移清单损坏'))
    await expect(getPlanPhoto('photo-1')).rejects.toThrow('照片迁移清单损坏')
    await expect(listPlanPhotos()).rejects.toThrow('照片迁移清单损坏')
  })

  it('rejects metadata whose MIME would be changed by Blob construction', async () => {
    addNative('photo-1', [1, 2, 3], 'image/PNG')
    await expect(getPlanPhoto('photo-1')).rejects.toThrow('清单无效')
    native.get('photo-1')!.mimeType = 'image/png\n'
    await expect(listPlanPhotos()).rejects.toThrow('清单无效')
  })

  it('blocks mismatched old and native metadata, and retains all native originals until GC exists', async () => {
    migrated = false
    legacy.set('photo-1', new Blob(['old'], { type: 'image/jpeg' }))
    addNative('photo-1', [1, 2, 3])
    await expect(listPlanPhotos()).rejects.toThrow('新旧副本不一致')
    await deletePlanPhoto('photo-1')
    await deletePlanPhoto('unused-photo')
    expect(native.has('photo-1')).toBe(true)
    expect(legacy.has('photo-1')).toBe(true)
    expect(mocks.remove).not.toHaveBeenCalled()
  })

  it('keeps browser preview on IndexedDB, including actual cleanup', async () => {
    Reflect.deleteProperty(window, '__TAURI_INTERNALS__')
    const id = await savePlanPhoto(new File(['abc'], 'p.png', { type: 'image/png' }))
    expect(await (await getPlanPhoto(id))!.text()).toBe('abc')
    expect(await listPlanPhotos()).toMatchObject([{ id, size: 3 }])
    await deletePlanPhoto(id)
    expect(await getPlanPhoto(id)).toBeNull()
    expect(mocks.invoke).not.toHaveBeenCalled()
  })
})
