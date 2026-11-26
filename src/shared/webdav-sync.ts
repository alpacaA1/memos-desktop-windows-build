import { invoke } from '@tauri-apps/api/core'
import { createLocalBackup, getLocalDataInventory } from './local-backup'
import { listLocalBackups, previewLocalBackup } from './backup-restoration'
import { getSavedMemos } from './settings'
import { parseSyncChange, projectSyncJournal } from './sync-journal'
import { getSyncProvider } from './sync-provider'
import { publishSyncStatus } from './sync-status'

const MAX_UPLOAD_ROUNDS = 4
const FIRST_UPLOAD_LIMIT = 900 * 1024 * 1024
let verifiedBackupId: string | null = null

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

async function runSyncSession(run: () => Promise<ManualSyncReport>): Promise<ManualSyncReport> {
  publishSyncStatus({ state: 'running', at: Date.now(), detail: '正在同步' })
  try {
    const result = await run()
    publishSyncStatus({ state: result.markdownFailures ? 'error' : 'ok', at: Date.now(),
      lastSuccessAt: !result.remaining && !result.markdownFailures ? Date.now() : undefined,
      detail: result.markdownFailures ? `${result.markdownFailures} 个 Markdown 副本未写入，请核对`
        : result.conflicts ? `已保留 ${result.conflicts} 条并发修改副本，请核对`
          : result.remaining ? `仍有 ${result.remaining} 条待上传，将继续同步`
            : !result.uploaded && !result.imported ? '云端已是最新，无新增变更' : `已上传 ${result.uploaded} 条，已拉取 ${result.imported} 条` })
    return result
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    publishSyncStatus({ state: /HTTP 401|账号或应用密码无效|Token 无效|同步认证失败|系统凭据/.test(detail) ? 'auth' : 'error', at: Date.now(), detail })
    throw error
  }
}

/** Manual session only: credentials are passed to native calls and never saved in settings. */
export async function syncWebDavOnce(username?: string, appPassword?: string, dir?: string): Promise<ManualSyncReport> {
  return runSyncSession(() => performWebDavSync(username, appPassword, dir))
}

/** Manual session only: Cloudflare Worker endpoint and Bearer token are passed to native calls when provided. */
export async function syncCloudflareOnce(endpoint?: string, token?: string, dir?: string): Promise<ManualSyncReport> {
  return runSyncSession(() => performCloudflareSync(endpoint, token, dir))
}

export async function syncActiveProviderOnce(dir?: string): Promise<ManualSyncReport> {
  return getSyncProvider() === 'cloudflare'
    ? syncCloudflareOnce(undefined, undefined, dir)
    : syncWebDavOnce(undefined, undefined, dir)
}

async function performWebDavSync(username?: string, appPassword?: string, dir?: string): Promise<ManualSyncReport> {
  if ((username === undefined) !== (appPassword === undefined)
    || (username !== undefined && (!username.trim() || !appPassword))) throw new Error('请输入坚果云账号和应用密码')
  const credentials: Record<string, string> = username === undefined ? {} : { username: username.trim(), appPassword: appPassword! }
  return performSyncWithCommands('upload_pending_webdav_changes', 'pull_webdav_changes', credentials, dir)
}

async function performCloudflareSync(endpoint?: string, token?: string, dir?: string): Promise<ManualSyncReport> {
  if ((endpoint === undefined) !== (token === undefined)
    || (endpoint !== undefined && (!endpoint.trim() || !token))) throw new Error('请输入 Worker 地址和同步 Token')
  const credentials: Record<string, string> = endpoint === undefined ? {} : { endpoint: endpoint.trim(), token: token! }
  return performSyncWithCommands('upload_pending_cloudflare_changes', 'pull_cloudflare_changes', credentials, dir)
}

async function performSyncWithCommands(
  uploadCommand: string,
  pullCommand: string,
  credentials: Record<string, string>,
  dir?: string,
): Promise<ManualSyncReport> {
  const inventory = await getLocalDataInventory(dir)
  if (inventory.missingPhotoIds.length) throw new Error('有 Plan 照片原图缺失，请先检查本地数据')
  if (inventory.photoBytes + inventory.markdownBytes > FIRST_UPLOAD_LIMIT) {
    throw new Error('现有原图和 Markdown 接近免费版月度上传额度，请先核对容量')
  }
  const backups = await listLocalBackups()
  if (backups.length) {
    if (backups[0].backupId !== verifiedBackupId) {
      verifiedBackupId = null
      await previewLocalBackup(backups[0].backupId)
      verifiedBackupId = backups[0].backupId
    }
  } else {
    const created = await createLocalBackup(dir)
    verifiedBackupId = created?.backupId ?? null
  }

  let uploaded = 0
  let remaining = 0
  for (let round = 0; round < MAX_UPLOAD_ROUNDS; round += 1) {
    const result = await invoke<UploadReport>(uploadCommand, credentials)
    uploaded += result.uploaded
    remaining = result.remaining
    if (!remaining) break
  }
  if (remaining) return { uploaded, remaining, imported: 0, totalRemote: 0, markdownFailures: 0, conflicts: 0 }

  const pull = await invoke<PullReport>(pullCommand, credentials)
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
