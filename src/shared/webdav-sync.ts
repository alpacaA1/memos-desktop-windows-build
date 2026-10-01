import { invoke } from '@tauri-apps/api/core'
import { createLocalBackup, getLocalDataInventory } from './local-backup'
import { listLocalBackups, previewLocalBackup } from './backup-restoration'
import { getSavedMemos } from './settings'
import { parseSyncChange, projectSyncJournal } from './sync-journal'

const MAX_UPLOAD_ROUNDS = 4
const FIRST_UPLOAD_LIMIT = 900 * 1024 * 1024

interface UploadReport { uploaded: number; remaining: number }
interface PullReport { imported: number; totalRemote: number; memoIds: string[] }

export interface ManualSyncReport {
  uploaded: number
  remaining: number
  imported: number
  totalRemote: number
  markdownFailures: number
  conflicts: number
}

/** Manual session only: credentials are passed to native calls and never saved in settings. */
export async function syncWebDavOnce(username?: string, appPassword?: string, dir?: string): Promise<ManualSyncReport> {
  if ((username === undefined) !== (appPassword === undefined)
    || (username !== undefined && (!username.trim() || !appPassword))) throw new Error('请输入坚果云账号和应用密码')
  const credentials = username === undefined ? {} : { username: username.trim(), appPassword }
  const inventory = await getLocalDataInventory(dir)
  if (inventory.missingPhotoIds.length) throw new Error('有 Plan 照片原图缺失，请先检查本地数据')
  if (inventory.photoBytes + inventory.markdownBytes > FIRST_UPLOAD_LIMIT) {
    throw new Error('现有原图和 Markdown 接近免费版月度上传额度，请先核对容量')
  }
  const backups = await listLocalBackups()
  if (backups.length) await previewLocalBackup(backups[0].backupId)
  else await createLocalBackup(dir)

  let uploaded = 0
  let remaining = 0
  for (let round = 0; round < MAX_UPLOAD_ROUNDS; round += 1) {
    const result = await invoke<UploadReport>('upload_pending_webdav_changes', credentials)
    uploaded += result.uploaded
    remaining = result.remaining
    if (!remaining) break
  }
  if (remaining) return { uploaded, remaining, imported: 0, totalRemote: 0, markdownFailures: 0, conflicts: 0 }

  const pull = await invoke<PullReport>('pull_webdav_changes', credentials)
  const memoIds = new Set(pull.memoIds)
  let markdownFailures = 0
  if (memoIds.size) {
    for (const memo of await getSavedMemos()) {
      if (!memo.id || !memoIds.has(memo.id)) continue
      try {
        const saved = await invoke<string | null>('save_local_memo', {
          dir, filename: memo.path, content: memo.body, record: memo,
        })
        if (!saved) markdownFailures += 1
      } catch { markdownFailures += 1 }
    }
  }
  if (pull.imported) {
    try { localStorage.setItem('memos_record_revision', String(Date.now())) } catch { /* Native journal remains authoritative. */ }
    window.dispatchEvent(new Event('storage'))
  }
  const view = await invoke<{ changes: unknown[] }>('read_local_record_store')
  const conflicts = projectSyncJournal(view.changes.map(parseSyncChange)).records.filter((record) => record.conflictOf).length
  return { uploaded, remaining: 0, imported: pull.imported, totalRemote: pull.totalRemote, markdownFailures, conflicts }
}
