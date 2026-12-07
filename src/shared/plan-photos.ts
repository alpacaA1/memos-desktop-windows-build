import { invoke } from '@tauri-apps/api/core'
import { usesNativeRecordStore } from './storage-adapter'

const DATABASE_NAME = 'memos-plan-photos'
const STORE_NAME = 'photos'
const PHOTO_CHUNK_BYTES = 256 * 1024

interface StoredPhoto {
  id: string
  blob: Blob
}

export interface PlanPhotoInfo {
  id: string
  size: number
  mimeType: string
}

interface NativePhotoInfo extends PlanPhotoInfo { checksum: string }
interface NativePhotoStore { migrated: boolean; photos: NativePhotoInfo[] }

function validateNativePhoto(photo: NativePhotoInfo): void {
  if (!photo || typeof photo.id !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(photo.id)
    || !Number.isSafeInteger(photo.size) || photo.size < 0 || typeof photo.mimeType !== 'string'
    || !/^[\x20-\x7e]*$/.test(photo.mimeType) || photo.mimeType !== photo.mimeType.toLowerCase()
    || (photo.mimeType !== '' && !photo.mimeType.startsWith('image/')) || !/^[a-f0-9]{16}$/.test(photo.checksum)) {
    throw new Error('照片存储清单无效')
  }
}

/** FNV-1a 64 for local corruption detection, matching the existing backup format. */
export function createPhotoChecksum() {
  let high = 0xcbf29ce4
  let low = 0x84222325
  return {
    update(bytes: Uint8Array) {
      for (const byte of bytes) {
        low = (low ^ byte) >>> 0
        const product = low * 435
        high = (high * 435 + low * 256 + Math.floor(product / 0x100000000)) >>> 0
        low = product >>> 0
      }
    },
    digest: () => high.toString(16).padStart(8, '0') + low.toString(16).padStart(8, '0'),
  }
}

async function readNativeStore(): Promise<NativePhotoStore> {
  const result = await invoke<NativePhotoStore>('read_local_photo_store')
  if (!result || typeof result.migrated !== 'boolean' || !Array.isArray(result.photos)) throw new Error('照片存储状态无效')
  const ids = new Set<string>()
  for (const photo of result.photos) {
    validateNativePhoto(photo)
    if (ids.has(photo.id)) throw new Error('照片存储清单无效')
    ids.add(photo.id)
  }
  return result
}

export async function arePlanPhotosMigrated(): Promise<boolean> {
  const migrated = await invoke<boolean>('is_local_photo_migration_complete')
  if (typeof migrated !== 'boolean') throw new Error('照片迁移状态无效')
  return migrated
}

/** Native import uses the verified backup originals; IndexedDB is retained for rollback. */
export async function migratePlanPhotosFromBackup(backupId: string): Promise<void> {
  await invoke('migrate_local_photos_from_backup', { backupId })
  if (!await arePlanPhotosMigrated()) throw new Error('照片迁移尚未完成')
}

function openDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('当前环境无法保存照片'))
      return
    }
    const request = indexedDB.open(DATABASE_NAME, 1)
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(STORE_NAME)) {
        request.result.createObjectStore(STORE_NAME, { keyPath: 'id' })
      }
    }
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error || new Error('照片库打开失败'))
  })
}

async function transact<T>(
  mode: IDBTransactionMode,
  operation: (store: IDBObjectStore, resolve: (value: T) => void) => void,
): Promise<T> {
  const database = await openDatabase()
  return new Promise<T>((resolve, reject) => {
    const transaction = database.transaction(STORE_NAME, mode)
    const store = transaction.objectStore(STORE_NAME)
    let result: T
    transaction.oncomplete = () => { database.close(); resolve(result) }
    transaction.onerror = () => { database.close(); reject(transaction.error || new Error('照片保存失败')) }
    transaction.onabort = () => { database.close(); reject(transaction.error || new Error('照片保存已取消')) }
    operation(store, (value) => { result = value })
  })
}

export const MEMO_IMAGE_MAX_BYTES = 10 * 1024 * 1024
export const MEMO_ALLOWED_IMAGE_MIMES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'] as const
const PHOTO_IN_MEMORY_MAX_BYTES = 64 * 1024 * 1024

function inferImageMimeType(file: Pick<File, 'type' | 'name'>): string {
  const raw = (file.type || '').trim().toLowerCase()
  if (raw.startsWith('image/')) return raw
  const ext = (file.name || '').split('.').pop()?.toLowerCase()
  switch (ext) {
    case 'jpg':
    case 'jpeg':
      return 'image/jpeg'
    case 'png':
      return 'image/png'
    case 'webp':
      return 'image/webp'
    case 'gif':
      return 'image/gif'
    case 'heic':
      return 'image/heic'
    case 'heif':
      return 'image/heif'
    case 'avif':
      return 'image/avif'
    default:
      return raw
  }
}

function toExactArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  if (bytes.buffer instanceof ArrayBuffer && bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength) {
    return bytes.buffer
  }
  return bytes.slice().buffer
}

async function readBlobWithFileReader(blob: Blob): Promise<ArrayBuffer> {
  return new Promise<ArrayBuffer>((resolve, reject) => {
    if (typeof FileReader === 'undefined') {
      reject(new Error('当前环境无法读取图片文件'))
      return
    }
    const reader = new FileReader()
    reader.onload = () => {
      if (reader.result instanceof ArrayBuffer) resolve(reader.result)
      else reject(new Error('图片读取结果无效'))
    }
    reader.onerror = () => reject(reader.error || new Error('图片读取失败'))
    reader.readAsArrayBuffer(blob)
  })
}

/**
 * 一次性把图片 File/Blob 完整读入内存字节，避免 Android WebView 在清空 input
 * 或跨异步 IPC 多次调用 file.slice() 读取 content:// URI 时触发 NotReadableError。
 */
export async function readPhotoFileBytes(file: Blob): Promise<Uint8Array> {
  if (typeof file.arrayBuffer === 'function') {
    try {
      return new Uint8Array(await file.arrayBuffer())
    } catch (primaryErr) {
      if (typeof FileReader !== 'undefined') {
        try {
          return new Uint8Array(await readBlobWithFileReader(file))
        } catch {
          throw primaryErr
        }
      }
      throw primaryErr
    }
  }
  return new Uint8Array(await readBlobWithFileReader(file))
}

export interface PreparedImageFile {
  file: File
  bytes: Uint8Array
  mimeType: string
}

export async function prepareImageFile(file: File): Promise<PreparedImageFile> {
  const mimeType = inferImageMimeType(file)
  if (!mimeType.startsWith('image/')) throw new Error('只能添加图片文件')
  if (file.size > PHOTO_IN_MEMORY_MAX_BYTES) throw new Error('单张照片请控制在 64 MB 以内')
  const bytes = await readPhotoFileBytes(file)
  if (bytes.byteLength <= 0) throw new Error('图片文件为空或无法读取，请改选本地相册中的照片')
  const stableFile = new File([toExactArrayBuffer(bytes)], file.name || 'photo', {
    type: mimeType,
    lastModified: file.lastModified,
  })
  return { file: stableFile, bytes, mimeType }
}

export function validateMemoImageFile(file: Pick<File, 'type' | 'size'>): void {
  const mime = (file.type || '').toLowerCase()
  if (!MEMO_ALLOWED_IMAGE_MIMES.includes(mime as (typeof MEMO_ALLOWED_IMAGE_MIMES)[number])) {
    throw new Error('仅支持 PNG、JPEG、WebP、GIF 图片')
  }
  if (!Number.isSafeInteger(file.size) || file.size <= 0) {
    throw new Error('图片文件为空或无效')
  }
  if (file.size > MEMO_IMAGE_MAX_BYTES) {
    throw new Error('单张图片不能超过 10MB')
  }
}

export async function saveMemoImage(file: File, preloadedBytes?: Uint8Array): Promise<string> {
  validateMemoImageFile(file)
  return savePlanPhoto(file, preloadedBytes)
}

export async function savePlanPhoto(file: File, preloadedBytes?: Uint8Array): Promise<string> {
  const mimeType = inferImageMimeType(file)
  if (!mimeType.startsWith('image/')) throw new Error('只能添加图片文件')
  const id = crypto.randomUUID()
  if (usesNativeRecordStore()) {
    const buffered = preloadedBytes ?? (file.size <= PHOTO_IN_MEMORY_MAX_BYTES ? await readPhotoFileBytes(file) : undefined)
    const totalSize = buffered ? buffered.byteLength : file.size
    if (totalSize <= 0) throw new Error('图片文件为空或无法读取，请改选本地相册中的照片')
    const uploadId = crypto.randomUUID()
    await invoke('begin_local_photo', { uploadId, photoId: id, size: totalSize, mimeType })
    const checksum = createPhotoChecksum()
    for (let offset = 0; offset < totalSize; offset += PHOTO_CHUNK_BYTES) {
      const end = Math.min(offset + PHOTO_CHUNK_BYTES, totalSize)
      const bytes = buffered
        ? buffered.subarray(offset, end)
        : new Uint8Array(await file.slice(offset, end).arrayBuffer())
      checksum.update(bytes)
      await invoke('append_local_photo', { uploadId, offset, bytes: Array.from(bytes) })
    }
    const committed = await invoke<NativePhotoInfo>('finish_local_photo', { uploadId, checksum: checksum.digest() })
    if (committed.id !== id || committed.size !== totalSize || committed.mimeType !== mimeType || committed.checksum !== checksum.digest()) {
      throw new Error('照片保存后校验失败')
    }
    return id
  }
  const storedBlob = preloadedBytes
    ? new File([toExactArrayBuffer(preloadedBytes)], file.name || 'photo', { type: mimeType })
    : file
  await transact<void>('readwrite', (store) => {
    store.put({ id, blob: storedBlob } satisfies StoredPhoto)
  })
  return id
}

export async function getPlanPhoto(id: string): Promise<Blob | null> {
  if (usesNativeRecordStore()) {
    const result = await invoke<{ migrated: boolean; photo: NativePhotoInfo | null }>('read_local_photo_info', { photoId: id })
    if (!result || typeof result.migrated !== 'boolean' || !('photo' in result)) throw new Error('照片存储状态无效')
    if (result.photo) validateNativePhoto(result.photo)
    // Until the migration is published, the untouched legacy original is the source of truth.
    if (!result.migrated) {
      const legacy = await getLegacyPhoto(id)
      if (legacy) return legacy
    }
    const info = result.photo
    if (!info) return null
    if (info.id !== id) throw new Error('照片 ID 不一致')
    return readNativePhotoBlob(info)
  }
  return getLegacyPhoto(id)
}

async function readNativePhotoBlob(info: NativePhotoInfo): Promise<Blob> {
    const chunks: ArrayBuffer[] = []
    const checksum = createPhotoChecksum()
    for (let offset = 0; offset < info.size; offset += PHOTO_CHUNK_BYTES) {
      const values = await invoke<number[]>('read_local_photo_chunk', { photoId: info.id, offset })
      if (!Array.isArray(values) || values.length !== Math.min(PHOTO_CHUNK_BYTES, info.size - offset)
        || values.some((value) => !Number.isInteger(value) || value < 0 || value > 255)) throw new Error(`照片 ${info.id} 分块不完整`)
      const bytes = new Uint8Array(values)
      checksum.update(bytes)
      chunks.push(bytes.buffer)
    }
    if (checksum.digest() !== info.checksum) throw new Error(`照片 ${info.id} 内容校验失败`)
    return new Blob(chunks, { type: info.mimeType })
}

async function getLegacyPhoto(id: string): Promise<Blob | null> {
  return transact<Blob | null>('readonly', (store, resolve) => {
    const request = store.get(id)
    request.onsuccess = () => resolve((request.result as StoredPhoto | undefined)?.blob || null)
  })
}

// Derived previews live separately from originals and never participate in backup or sync.
const PREVIEW_DATABASE = 'memos-plan-photo-previews'
const DISPLAY_CACHE_BYTES = 32 * 1024 * 1024
const PREVIEW_MAX_BYTES = 512 * 1024
const displayCache = new Map<string, Blob>()
const displayLoads = new Map<string, Promise<Blob | null>>()
let displayBytes = 0
let previewJobs = 0
const previewWaiters: (() => void)[] = []

function rememberDisplay(key: string, blob: Blob): Blob {
  if (blob.size > DISPLAY_CACHE_BYTES) return blob
  const previous = displayCache.get(key)
  if (previous) displayBytes -= previous.size
  displayCache.delete(key)
  displayCache.set(key, blob)
  displayBytes += blob.size
  while (displayCache.size > 64 || displayBytes > DISPLAY_CACHE_BYTES) {
    const oldest = displayCache.keys().next().value!
    displayBytes -= displayCache.get(oldest)!.size
    displayCache.delete(oldest)
  }
  return blob
}

async function displayLoad(key: string, load: () => Promise<Blob | null>): Promise<Blob | null> {
  const cached = displayCache.get(key)
  if (cached) { displayCache.delete(key); displayCache.set(key, cached); return cached }
  const pending = displayLoads.get(key)
  if (pending) return pending
  const task = load().then((blob) => blob ? rememberDisplay(key, blob) : null)
  displayLoads.set(key, task)
  try { return await task } finally { displayLoads.delete(key) }
}

interface StoredPreview { key: string; blob: Blob; checksum: string }

async function previewTransaction<T>(operation: (store: IDBObjectStore, resolve: (value: T) => void) => void, mode: IDBTransactionMode): Promise<T> {
  const database = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(PREVIEW_DATABASE, 1)
    request.onupgradeneeded = () => request.result.createObjectStore('previews', { keyPath: 'key' })
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error || new Error('缩略图库不可用'))
    request.onblocked = () => reject(new Error('缩略图库被占用'))
  })
  return new Promise<T>((resolve, reject) => {
    const transaction = database.transaction('previews', mode)
    let result: T
    transaction.oncomplete = () => { database.close(); resolve(result) }
    transaction.onerror = transaction.onabort = () => { database.close(); reject(transaction.error || new Error('缩略图库不可用')) }
    operation(transaction.objectStore('previews'), (value) => { result = value })
  })
}

async function blobChecksum(blob: Blob): Promise<string> {
  const checksum = createPhotoChecksum()
  checksum.update(new Uint8Array(await blob.arrayBuffer()))
  return checksum.digest()
}

async function readPreview(key: string): Promise<Blob | null> {
  try {
    const value = await previewTransaction<StoredPreview | undefined>((store, resolve) => {
      const request = store.get(key)
      request.onsuccess = () => resolve(request.result)
    }, 'readonly')
    if (value?.key === key && value.blob instanceof Blob && value.blob.type === 'image/jpeg'
      && value.blob.size > 0 && value.blob.size <= PREVIEW_MAX_BYTES
      && await blobChecksum(value.blob) === value.checksum) return value.blob
  } catch { /* A missing or broken derived cache must not hide a healthy original. */ }
  return null
}

async function createPreview(blob: Blob): Promise<Blob> {
  const objectUrl = URL.createObjectURL(blob)
  try {
    const image = new Image()
    await new Promise<void>((resolve, reject) => {
      image.onload = () => resolve()
      image.onerror = () => reject(new Error('照片无法解码'))
      image.src = objectUrl
    })
    if (!image.naturalWidth || !image.naturalHeight) throw new Error('照片尺寸无效')
    const ratio = Math.min(1, 960 / Math.max(image.naturalWidth, image.naturalHeight))
    const canvas = document.createElement('canvas')
    canvas.width = Math.max(1, Math.round(image.naturalWidth * ratio))
    canvas.height = Math.max(1, Math.round(image.naturalHeight * ratio))
    const context = canvas.getContext('2d')
    if (!context) throw new Error('无法生成照片缩略图')
    context.fillStyle = '#fff'
    context.fillRect(0, 0, canvas.width, canvas.height)
    context.drawImage(image, 0, 0, canvas.width, canvas.height)
    const preview = await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob((value) => value ? resolve(value) : reject(new Error('无法生成照片缩略图')), 'image/jpeg', 0.72)
    })
    if (preview.type !== 'image/jpeg' || !preview.size || preview.size > PREVIEW_MAX_BYTES) throw new Error('照片缩略图无效')
    return preview
  } finally { URL.revokeObjectURL(objectUrl) }
}

/** UI-only cache: integrity-sensitive callers continue to use getPlanPhoto directly. */
export async function getPlanPhotoForDisplay(id: string, preview = false): Promise<Blob | null> {
  let source: string
  let legacy: Blob | null = null
  let nativeInfo: NativePhotoInfo | null = null
  if (usesNativeRecordStore()) {
    const result = await invoke<{ migrated: boolean; photo: NativePhotoInfo | null }>('read_local_photo_info', { photoId: id })
    if (!result || typeof result.migrated !== 'boolean' || !('photo' in result)) throw new Error('照片存储状态无效')
    if (result.photo) validateNativePhoto(result.photo)
    if (!result.migrated) legacy = await getLegacyPhoto(id)
    if (!legacy) {
      if (!result.photo) return null
      if (result.photo.id !== id) throw new Error('照片 ID 不一致')
      nativeInfo = result.photo
      source = `native:${result.photo.checksum}:${result.photo.size}:${result.photo.mimeType}`
    } else source = `legacy:${await blobChecksum(legacy)}:${legacy.type}`
  } else {
    legacy = await getLegacyPhoto(id)
    if (!legacy) return null
    source = `legacy:${await blobChecksum(legacy)}:${legacy.type}`
  }
  const originalKey = `original:${id}:${source}`
  const original = () => displayLoad(originalKey, () => legacy ? Promise.resolve(legacy) : readNativePhotoBlob(nativeInfo!))
  if (!preview) return original()
  const key = `preview-v1:${id}:${source}`
  return displayLoad(key, async () => {
    const stored = await readPreview(key)
    if (stored) return stored
    if (previewJobs >= 2) await new Promise<void>((resolve) => previewWaiters.push(resolve))
    else previewJobs++
    try {
      const blob = await original()
      if (!blob) return null
      let thumbnail: Blob
      try {
        thumbnail = await createPreview(blob)
      } catch {
        // 缩略图生成失败（如高清图超 512KB 或 WebView Canvas 异常）时直接回退展示原图
        return blob
      }
      try {
        const checksum = await blobChecksum(thumbnail)
        await previewTransaction<void>((store) => { store.put({ key, blob: thumbnail, checksum } satisfies StoredPreview) }, 'readwrite')
      } catch { /* Still show the preview when a disposable cache cannot be persisted. */ }
      return thumbnail
    } finally {
      const next = previewWaiters.shift()
      if (next) next()
      else previewJobs--
    }
  })
}

const PHOTO_URL_CACHE_LIMIT = 40
const photoUrlCache = new Map<string, string>()

function photoUrlKey(id: string, preview: boolean): string {
  return `${preview ? 'preview' : 'full'}:${id}`
}

export function peekPlanPhotoDisplayUrl(id: string, preview = false): string {
  const key = photoUrlKey(id, preview)
  const hit = photoUrlCache.get(key)
  if (!hit) return ''
  photoUrlCache.delete(key)
  photoUrlCache.set(key, hit)
  return hit
}

export function evictPlanPhotoDisplayUrl(id: string, preview = false): void {
  const key = photoUrlKey(id, preview)
  const existing = photoUrlCache.get(key)
  if (existing) {
    photoUrlCache.delete(key)
    URL.revokeObjectURL(existing)
  }
}

export function cachePlanPhotoDisplayUrl(id: string, preview: boolean, blob: Blob): string {
  const existing = peekPlanPhotoDisplayUrl(id, preview)
  if (existing) return existing
  const key = photoUrlKey(id, preview)
  const objectUrl = URL.createObjectURL(blob)
  photoUrlCache.set(key, objectUrl)
  while (photoUrlCache.size > PHOTO_URL_CACHE_LIMIT) {
    const oldestKey = photoUrlCache.keys().next().value
    if (!oldestKey) break
    const oldestUrl = photoUrlCache.get(oldestKey)
    photoUrlCache.delete(oldestKey)
    if (oldestUrl) URL.revokeObjectURL(oldestUrl)
  }
  return objectUrl
}

export async function listPlanPhotos(): Promise<PlanPhotoInfo[]> {
  if (!usesNativeRecordStore()) return listLegacyPhotos()
  const store = await readNativeStore()
  const photos = new Map<string, PlanPhotoInfo>(store.photos.map(({ id, size, mimeType }) => [id, { id, size, mimeType }]))
  if (!store.migrated) {
    for (const legacy of await listLegacyPhotos()) {
      const native = photos.get(legacy.id)
      if (native && (native.size !== legacy.size || native.mimeType !== legacy.mimeType)) throw new Error(`照片 ${legacy.id} 的新旧副本不一致`)
      photos.set(legacy.id, legacy)
    }
  }
  return [...photos.values()].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
}

async function listLegacyPhotos(): Promise<PlanPhotoInfo[]> {
  return transact<PlanPhotoInfo[]>('readonly', (store, resolve) => {
    const photos: PlanPhotoInfo[] = []
    const request = store.openCursor()
    request.onsuccess = () => {
      const cursor = request.result
      if (!cursor) {
        resolve(photos)
        return
      }
      const { id, blob } = cursor.value as StoredPhoto
      photos.push({ id, size: blob.size, mimeType: blob.type })
      cursor.continue()
    }
  })
}

export async function deletePlanPhoto(id: string): Promise<void> {
  if (usesNativeRecordStore()) {
    // Native originals are immutable. Safe GC needs sync acknowledgements and backup retention rules.
    // This also prevents another window committing a reference while cleanup removes the file.
    return
  }
  await transact<void>('readwrite', (store) => { store.delete(id) })
}
