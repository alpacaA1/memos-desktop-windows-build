import { invoke } from '@tauri-apps/api/core'
import { getAllRecordLists } from './local-record-store'
import { getPlanItems, getPlanTags, getSavedMemos, getTodoItems } from './settings'
import { getPlanPhoto, listPlanPhotos, type PlanPhotoInfo } from './plan-photos'
import { usesNativeRecordStore } from './storage-adapter'
import type { PlaceItem, PlanItem, PlanTag, SavedMemoEntry, TodoItem, VisitItem } from './types'

const PHOTO_CHUNK_BYTES = 256 * 1024

export interface LocalMemoFileInfo {
  filename: string
  size: number
  modifiedAtMillis: number
}

export interface BackupRecords {
  savedMemos: SavedMemoEntry[]
  todoItems: TodoItem[]
  planItems: PlanItem[]
  planTags: PlanTag[]
  placeItems?: PlaceItem[]
  visitItems?: VisitItem[]
  photos: PlanPhotoInfo[]
}

export interface LocalDataInventory {
  memoListCount: number
  markdownCount: number
  markdownBytes: number
  todoCount: number
  planCount: number
  tagCount: number
  photoCount: number
  photoBytes: number
  missingMemoPaths: string[]
  missingPhotoIds: string[]
}

async function readRecords(): Promise<BackupRecords> {
  if (usesNativeRecordStore()) {
    const [records, photos] = await Promise.all([getAllRecordLists(), listPlanPhotos()])
    return {
      savedMemos: records.savedMemos,
      todoItems: records.todoItems,
      planItems: records.planItems,
      planTags: records.planTags,
      ...(records.placeItems.length ? { placeItems: records.placeItems } : {}),
      ...(records.visitItems.length ? { visitItems: records.visitItems } : {}),
      photos,
    }
  }
  const [savedMemos, todoItems, planItems, planTags, photos] = await Promise.all([
    getSavedMemos(), getTodoItems(), getPlanItems(), getPlanTags(), listPlanPhotos(),
  ])
  return { savedMemos, todoItems, planItems, planTags, photos }
}

function summarize(records: BackupRecords, markdown: LocalMemoFileInfo[]): LocalDataInventory {
  const markdownNames = new Set(markdown.map((file) => file.filename))
  const photoIds = new Set(records.photos.map((photo) => photo.id))
  const missingPhotoIds = [
    ...new Set([
      ...records.planItems.flatMap((item) => item.photoIds || []),
      ...records.savedMemos.flatMap((item) => item.photoIds || []),
      ...(records.visitItems || []).flatMap((item) => item.photoIds || []),
    ]),
  ].filter((id) => !photoIds.has(id))
  return {
    memoListCount: records.savedMemos.length,
    markdownCount: markdown.length,
    markdownBytes: markdown.reduce((sum, item) => sum + item.size, 0),
    todoCount: records.todoItems.length,
    planCount: records.planItems.length,
    tagCount: records.planTags.length,
    photoCount: records.photos.length,
    photoBytes: records.photos.reduce((sum, item) => sum + item.size, 0),
    missingMemoPaths: records.savedMemos.map((memo) => memo.path).filter((path) => !markdownNames.has(path)),
    missingPhotoIds,
  }
}

export async function getLocalDataInventory(dir?: string): Promise<LocalDataInventory> {
  const [records, markdown] = await Promise.all([
    readRecords(), invoke<LocalMemoFileInfo[]>('list_local_memo_files', { dir }),
  ])
  return summarize(records, markdown)
}

export async function createLocalBackup(dir?: string): Promise<{ path: string; backupId: string; inventory: LocalDataInventory }> {
  return createBackupFromReader(dir, readRecords)
}

/** Migration reads the untouched legacy store, without calling the journal-backed getters. */
export async function createBackupFromReader(
  dir: string | undefined,
  readSnapshot: () => Promise<BackupRecords>,
): Promise<{ path: string; backupId: string; inventory: LocalDataInventory }> {
  const [records, markdown] = await Promise.all([
    readSnapshot(), invoke<LocalMemoFileInfo[]>('list_local_memo_files', { dir }),
  ])
  const inventory = summarize(records, markdown)
  if (inventory.missingPhotoIds.length) {
    throw new Error(`有 ${inventory.missingPhotoIds.length} 张关联照片在本机缺失，请先检查数据`)
  }

  const snapshot = { format: 'memos-local-backup-v1', createdAt: new Date().toISOString(), ...records }
  const backupId = await invoke<string>('begin_local_backup', { dir, snapshot })
  for (const photo of records.photos) {
    const blob = await getPlanPhoto(photo.id)
    if (!blob || blob.size !== photo.size || blob.type !== photo.mimeType) {
      throw new Error(`照片 ${photo.id} 在备份时发生变化；本次备份未完成`)
    }
    for (let offset = 0; offset < blob.size; offset += PHOTO_CHUNK_BYTES) {
      const bytes = new Uint8Array(await blob.slice(offset, offset + PHOTO_CHUNK_BYTES).arrayBuffer())
      await invoke('append_local_backup_photo', { backupId, photoId: photo.id, offset, bytes: Array.from(bytes) })
    }
  }

  const latestRecords = await readSnapshot()
  const latestMarkdown = await invoke<LocalMemoFileInfo[]>('list_local_memo_files', { dir })
  if (JSON.stringify(latestRecords) !== JSON.stringify(records) || JSON.stringify(latestMarkdown) !== JSON.stringify(markdown)) {
    throw new Error('备份期间本地数据发生变化；本次备份未完成，请重试')
  }
  const path = await invoke<string>('finish_local_backup', { backupId })
  return { path, backupId, inventory }
}
