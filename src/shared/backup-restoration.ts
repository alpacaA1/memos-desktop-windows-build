import { invoke } from '@tauri-apps/api/core'
import { prepareLegacyMigration } from './local-record-store'
import { getSavedMemos } from './settings'
import { formatMemo } from './memo-format'
import type { BackupRecords } from './local-backup'

export interface LocalBackupSummary {
  backupId: string
  createdAt: string
  memoCount: number
  todoCount: number
  planCount: number
  tagCount: number
  photoCount: number
  photoBytes: number
  markdownCount: number
  automatic?: boolean
  historical?: boolean
}
export interface LocalBackupPreview {
  backupId: string
  path: string
  sourceChecksum: string
  snapshot: BackupRecords & { format: string; createdAt: string }
  markdownCount: number
}
export interface BackupRestorationResult {
  restoreId: string
  recoveryPath: string
  imported: boolean
  alreadyImported: boolean
  sequence: number
  memoCount: number
  todoCount: number
  planCount: number
  tagCount: number
  photoCount: number
  markdownCount: number
  detachedReferences: number
  markdownFailures: string[]
}
export interface RecoveryActivationResult {
  restoreId: string
  alreadyActivated: boolean
  livePath: string
  previousPath: string
  markdownFailures: string[]
}
const counts = ['memoCount', 'todoCount', 'planCount', 'tagCount', 'photoCount', 'markdownCount'] as const

export async function listLocalBackups(): Promise<LocalBackupSummary[]> {
  const backups = await invoke<LocalBackupSummary[]>('list_local_backups')
  if (!Array.isArray(backups) || backups.some((backup) => !backup || !/^backup-[A-Za-z0-9_-]+$/.test(backup.backupId)
    || typeof backup.createdAt !== 'string' || [...counts, 'photoBytes' as const].some((key) => !Number.isSafeInteger(backup[key]) || backup[key] < 0))) {
    throw new Error('本地备份列表格式无效')
  }
  return backups
}

export async function previewLocalBackup(backupId: string): Promise<LocalBackupPreview> {
  const preview = await invoke<LocalBackupPreview>('preview_local_backup', { backupId })
  if (!preview || preview.backupId !== backupId || typeof preview.path !== 'string' || !/^[a-f0-9]{16}$/.test(preview.sourceChecksum)
    || !Number.isSafeInteger(preview.markdownCount) || preview.markdownCount < 0 || preview.snapshot?.format !== 'memos-local-backup-v1'
    || !['savedMemos', 'todoItems', 'planItems', 'planTags', 'photos'].every((key) => Array.isArray(preview.snapshot[key as keyof BackupRecords]))) {
    throw new Error('备份内容格式无效')
  }
  prepareLegacyMigration(preview.snapshot)
  const photos = new Set<string>()
  for (const photo of preview.snapshot.photos) {
    if (!photo || !/^[A-Za-z0-9_-]{1,128}$/.test(photo.id) || photos.has(photo.id) || !Number.isSafeInteger(photo.size) || photo.size < 0
      || typeof photo.mimeType !== 'string' || photo.mimeType !== photo.mimeType.toLowerCase() || !/^[\x20-\x7e]*$/.test(photo.mimeType)
      || (photo.mimeType !== '' && !photo.mimeType.startsWith('image/'))) throw new Error('备份照片清单无效')
    photos.add(photo.id)
  }
  if (preview.snapshot.planItems.some((plan) => plan.photoIds.some((id) => !photos.has(id)))
    || preview.snapshot.savedMemos.some((memo) => (memo.photoIds || []).some((id) => !photos.has(id)))
    || (preview.snapshot.visitItems || []).some((visit) => visit.photoIds.some((id) => !photos.has(id)))) {
    throw new Error('备份中缺少关联照片')
  }
  return preview
}

export function createRestorationId(): string { return crypto.randomUUID().replace(/-/g, '') }

async function restoreMarkdown(restoreId: string, dir?: string): Promise<string[]> {
  const failures: string[] = []
  try {
    const memos = (await getSavedMemos()).filter((memo) => memo.id?.startsWith(`restore-${restoreId}-memo-`))
    for (const memo of memos) {
      try { await invoke('restore_local_memo_if_missing', { dir, filename: memo.path, content: formatMemo(memo, new Date(memo.savedAt)), record: memo }) }
      catch { failures.push(memo.path) }
    }
  } catch { failures.push('恢复后的记录暂时无法读取') }
  return failures
}

export async function activateLocalBackupRecovery(preview: LocalBackupPreview, restoreId: string, dir?: string): Promise<RecoveryActivationResult> {
  const { drafts, idMappings } = prepareLegacyMigration(preview.snapshot)
  if (!drafts.length) throw new Error('备份中没有可恢复的事项或标签')
  const reserve = async (proposedRestoreId: string, newOperation: boolean) => {
    const args = { backupId: preview.backupId, sourceChecksum: preview.sourceChecksum, proposedRestoreId, newOperation }
    let id: string
    try { id = await invoke<string>('reserve_local_backup_restore', args) }
    catch { id = await invoke<string>('reserve_local_backup_restore', args) }
    if (typeof id !== 'string' || !/^[a-f0-9]{32}$/.test(id)) throw new Error('恢复操作无法确认，请重新预览备份')
    return id
  }
  let reserved = await reserve(restoreId, false)
  const invokeActivation = async (id: string) => {
    const args = { backupId: preview.backupId, sourceChecksum: preview.sourceChecksum, restoreId: id, normalized: drafts, idMappings }
    try { return await invoke<Omit<RecoveryActivationResult, 'markdownFailures'>>('activate_local_backup_recovery', args) }
    catch { return invoke<Omit<RecoveryActivationResult, 'markdownFailures'>>('activate_local_backup_recovery', args) }
  }
  let result: Omit<RecoveryActivationResult, 'markdownFailures'>
  try { result = await invokeActivation(reserved) }
  catch (error) {
    if (!String(error).includes('已启用的恢复副本已损坏，需要新建恢复操作')) throw error
    reserved = await reserve(createRestorationId(), true)
    result = await invokeActivation(reserved)
  }
  if (!result || result.restoreId !== reserved || typeof result.alreadyActivated !== 'boolean'
    || typeof result.livePath !== 'string' || typeof result.previousPath !== 'string') {
    throw new Error('恢复切换结果无法确认，请保留当前备份选择并重试')
  }
  const markdownFailures = await restoreMarkdown(reserved, dir)
  try { localStorage.setItem('memos_record_revision', String(Date.now())) } catch { /* Journal remains authoritative. */ }
  window.dispatchEvent(new Event('storage'))
  return { ...result, markdownFailures }
}

export async function restoreLocalBackup(
  preview: LocalBackupPreview, restoreId: string, mode: 'import' | 'drill', dir?: string, newOperation = false,
): Promise<BackupRestorationResult> {
  const { drafts, idMappings } = prepareLegacyMigration(preview.snapshot)
  // An import first completes the normal backup/migration gate. Drills can work even when the live journal is unreadable.
  if (mode === 'import') {
    await getSavedMemos()
    const reserveArgs = { backupId: preview.backupId, sourceChecksum: preview.sourceChecksum, proposedRestoreId: restoreId, newOperation }
    let reserved: string
    try { reserved = await invoke<string>('reserve_local_backup_restore', reserveArgs) }
    catch { reserved = await invoke<string>('reserve_local_backup_restore', reserveArgs) }
    if (typeof reserved !== 'string' || !/^[a-f0-9]{32}$/.test(reserved)) throw new Error('恢复操作无法确认，请重新核对备份')
    restoreId = reserved
  }
  const args = { backupId: preview.backupId, sourceChecksum: preview.sourceChecksum, restoreId, normalized: drafts, idMappings, import: mode === 'import' }
  let result: BackupRestorationResult
  try { result = await invoke<BackupRestorationResult>('restore_local_backup', args) }
  catch { result = await invoke<BackupRestorationResult>('restore_local_backup', args) } // Same ID safely covers a lost completion reply.
  if (!result || result.restoreId !== restoreId || typeof result.recoveryPath !== 'string' || result.imported !== (mode === 'import')
    || typeof result.alreadyImported !== 'boolean' || [...counts, 'sequence' as const, 'detachedReferences' as const].some((key) => !Number.isSafeInteger(result[key]) || result[key] < 0)) {
    throw new Error('恢复结果无法确认，请保留当前恢复窗口并重试')
  }
  const markdownFailures: string[] = []
  if (mode === 'import') {
    markdownFailures.push(...await restoreMarkdown(restoreId, dir))
    try { localStorage.setItem('memos_record_revision', String(result.sequence)) } catch { /* The immutable journal is authoritative. */ }
    window.dispatchEvent(new Event('storage'))
  }
  return { ...result, markdownFailures }
}
