import { invoke } from '@tauri-apps/api/core'
import { getSettings } from './settings'
import { usesNativeRecordStore } from './storage-adapter'
import { getSyncProvider } from './sync-provider'
import { syncCloudflareOnce, syncWebDavOnce } from './webdav-sync'

import { publishSyncStatus as publish } from './sync-status'
export { AUTO_SYNC_STATUS_KEY, getAutoSyncStatus } from './sync-status'
export type { AutoSyncStatus } from './sync-status'
export const AUTO_SYNC_SETTINGS_KEY = 'memos_webdav_auto_sync_settings_changed'
const AUTO_SYNC_PREFERENCES_KEY = 'memos_webdav_auto_sync_preferences'

export interface AutoSyncPreferences {
  minIntervalSeconds: 30 | 60 | 120 | 300
  remotePollMinutes: 5 | 10 | 30
}

const DEFAULT_PREFERENCES: AutoSyncPreferences = { minIntervalSeconds: 30, remotePollMinutes: 5 }
const MIN_INTERVALS = [30, 60, 120, 300]
const REMOTE_INTERVALS = [5, 10, 30]

export function getAutoSyncPreferences(): AutoSyncPreferences {
  try {
    const value = JSON.parse(localStorage.getItem(AUTO_SYNC_PREFERENCES_KEY) || 'null') as Partial<AutoSyncPreferences> | null
    return {
      minIntervalSeconds: MIN_INTERVALS.includes(value?.minIntervalSeconds ?? -1)
        ? value!.minIntervalSeconds! : DEFAULT_PREFERENCES.minIntervalSeconds,
      remotePollMinutes: REMOTE_INTERVALS.includes(value?.remotePollMinutes ?? -1)
        ? value!.remotePollMinutes! : DEFAULT_PREFERENCES.remotePollMinutes,
    }
  } catch { return { ...DEFAULT_PREFERENCES } }
}

export function saveAutoSyncPreferences(value: AutoSyncPreferences): void {
  if (!MIN_INTERVALS.includes(value.minIntervalSeconds) || !REMOTE_INTERVALS.includes(value.remotePollMinutes)) {
    throw new Error('自动同步时间无效')
  }
  localStorage.setItem(AUTO_SYNC_PREFERENCES_KEY, JSON.stringify(value))
  notifyAutoSyncSettingsChanged()
}

interface CredentialStatus { configured: boolean; username: string | null }
let started = false
let running = false
let timer: ReturnType<typeof setTimeout> | undefined
let lastAttempt = 0
let authBlocked = false
let retryNotBefore = 0
let queued = false

function schedule(delay: number): void {
  if (timer) clearTimeout(timer)
  timer = setTimeout(() => { timer = undefined; void run() }, delay)
}

async function run(): Promise<void> {
  if (running || authBlocked) return
  running = true
  lastAttempt = Date.now()
  try {
    const provider = getSyncProvider()
    const statusCommand = provider === 'cloudflare' ? 'get_cloudflare_credential_status' : 'get_webdav_credential_status'
    const status = await invoke<CredentialStatus>(statusCommand)
    if (!status.configured) {
      publish({ state: 'off', at: Date.now(), detail: '自动同步未开启' })
      schedule(5 * 60_000)
      return
    }
    publish({ state: 'running', at: Date.now(), detail: '正在同步' })
    const settings = await getSettings()
    const result = provider === 'cloudflare'
      ? await syncCloudflareOnce(undefined, undefined, settings.localMemosDir)
      : await syncWebDavOnce(undefined, undefined, settings.localMemosDir)
    retryNotBefore = 0
    const detail = result.markdownFailures
      ? `${result.markdownFailures} 个 Markdown 副本未写入，请手动核对`
      : result.conflicts ? `已保留 ${result.conflicts} 条并发修改副本，请核对`
        : result.remaining ? `仍有 ${result.remaining} 条待上传，将继续同步`
          : !result.uploaded && !result.imported ? '云端已是最新，无新增变更' : `已上传 ${result.uploaded} 条，已拉取 ${result.imported} 条`
    publish({ state: result.markdownFailures ? 'error' : 'ok', at: Date.now(), detail,
      lastSuccessAt: !result.remaining && !result.markdownFailures ? Date.now() : undefined })
    const preferences = getAutoSyncPreferences()
    schedule(result.remaining
      ? Math.max(60_000, preferences.minIntervalSeconds * 1_000)
      : preferences.remotePollMinutes * 60_000)
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    const auth = /HTTP 401|账号或应用密码无效|Token 无效|同步认证失败|系统凭据/.test(detail)
    authBlocked = auth
    retryNotBefore = Date.now() + (/HTTP 429/.test(detail) ? 30 : 5) * 60_000
    publish({ state: auth ? 'auth' : 'error', at: Date.now(), detail })
    if (!auth) schedule(/HTTP 429/.test(detail) ? 30 * 60_000 : 5 * 60_000)
  } finally {
    running = false
    if (queued && !authBlocked) {
      queued = false
      requestSoon(5_000)
    }
  }
}

function requestSoon(delay: number): void {
  if (authBlocked) return
  if (running) { queued = true; return }
  schedule(Math.max(delay, getAutoSyncPreferences().minIntervalSeconds * 1_000 - (Date.now() - lastAttempt), retryNotBefore - Date.now()))
}

export function startAutoWebDavSync(): void {
  if (!usesNativeRecordStore() || started || new URLSearchParams(window.location.search).get('view') === 'library') return
  started = true
  schedule(15_000)
  window.addEventListener('online', () => requestSoon(3_000))
  window.addEventListener('focus', () => {
    const focusCooldown = Math.max(getAutoSyncPreferences().minIntervalSeconds * 1_000, 3 * 60_000)
    if (lastAttempt && Date.now() - lastAttempt < focusCooldown) return
    requestSoon(3_000)
  })
  window.addEventListener('memos_local_record_changed', () => requestSoon(5_000))
  window.addEventListener('storage', (event) => {
    if (event.key === AUTO_SYNC_SETTINGS_KEY) {
      authBlocked = false
      retryNotBefore = 0
      lastAttempt = 0
      requestSoon(1_000)
    } else if (event.key === 'memos_record_revision') requestSoon(5_000)
  })
}

export function notifyAutoSyncSettingsChanged(): void {
  try { localStorage.setItem(AUTO_SYNC_SETTINGS_KEY, String(Date.now())) } catch { /* Explicit sync remains available. */ }
}
