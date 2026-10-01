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

export async function savePlanPhoto(file: File): Promise<string> {
  if (!file.type.startsWith('image/')) throw new Error('只能添加图片文件')
  const id = crypto.randomUUID()
  if (usesNativeRecordStore()) {
    const uploadId = crypto.randomUUID()
    await invoke('begin_local_photo', { uploadId, photoId: id, size: file.size, mimeType: file.type })
    const checksum = createPhotoChecksum()
    for (let offset = 0; offset < file.size; offset += PHOTO_CHUNK_BYTES) {
      const bytes = new Uint8Array(await file.slice(offset, offset + PHOTO_CHUNK_BYTES).arrayBuffer())
      checksum.update(bytes)
      await invoke('append_local_photo', { uploadId, offset, bytes: Array.from(bytes) })
    }
    const committed = await invoke<NativePhotoInfo>('finish_local_photo', { uploadId, checksum: checksum.digest() })
    if (committed.id !== id || committed.size !== file.size || committed.mimeType !== file.type || committed.checksum !== checksum.digest()) {
      throw new Error('照片保存后校验失败')
    }
    return id
  }
  await transact<void>('readwrite', (store) => {
    store.put({ id, blob: file } satisfies StoredPhoto)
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
    const chunks: ArrayBuffer[] = []
    const checksum = createPhotoChecksum()
    for (let offset = 0; offset < info.size; offset += PHOTO_CHUNK_BYTES) {
      const values = await invoke<number[]>('read_local_photo_chunk', { photoId: id, offset })
      if (!Array.isArray(values) || values.length !== Math.min(PHOTO_CHUNK_BYTES, info.size - offset)
        || values.some((value) => !Number.isInteger(value) || value < 0 || value > 255)) throw new Error(`照片 ${id} 分块不完整`)
      const bytes = new Uint8Array(values)
      checksum.update(bytes)
      chunks.push(bytes.buffer)
    }
    if (checksum.digest() !== info.checksum) throw new Error(`照片 ${id} 内容校验失败`)
    return new Blob(chunks, { type: info.mimeType })
  }
  return getLegacyPhoto(id)
}

async function getLegacyPhoto(id: string): Promise<Blob | null> {
  return transact<Blob | null>('readonly', (store, resolve) => {
    const request = store.get(id)
    request.onsuccess = () => resolve((request.result as StoredPhoto | undefined)?.blob || null)
  })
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
