export const AUTO_SYNC_STATUS_KEY = 'memos_webdav_auto_sync_status'
export interface AutoSyncStatus {
  state: 'off' | 'running' | 'ok' | 'error' | 'auth'
  at: number
  detail: string
  lastSuccessAt?: number
}
export function getAutoSyncStatus(): AutoSyncStatus | null {
  try {
    const value = JSON.parse(localStorage.getItem(AUTO_SYNC_STATUS_KEY) || 'null') as AutoSyncStatus | null
    if (!value || !['off', 'running', 'ok', 'error', 'auth'].includes(value.state) || !Number.isFinite(value.at) || typeof value.detail !== 'string') return null
    if (value.lastSuccessAt !== undefined && !Number.isFinite(value.lastSuccessAt)) delete value.lastSuccessAt
    return value
  } catch { return null }
}
export function publishSyncStatus(status: AutoSyncStatus): void {
  status.lastSuccessAt ??= getAutoSyncStatus()?.lastSuccessAt
  try { localStorage.setItem(AUTO_SYNC_STATUS_KEY, JSON.stringify(status)) } catch { /* Durable records remain authoritative. */ }
  window.dispatchEvent(new Event('memos_auto_sync_status'))
}
