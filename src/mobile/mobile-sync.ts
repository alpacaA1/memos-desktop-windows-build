import { invoke } from '@tauri-apps/api/core'
import { usesNativeRecordStore } from '../shared/storage-adapter'
import { getSettings } from '../shared/settings'
import { getSyncProvider, setSyncProvider, type SyncProvider } from '../shared/sync-provider'
import { syncCloudflareOnce, syncWebDavOnce } from '../shared/webdav-sync'

export interface MobileSyncStatus {
  provider: SyncProvider; configured: boolean; username: string | null; pending: number; running: boolean
  error: string; offline: boolean; lastSuccess?: number
}
export const initialSyncStatus: MobileSyncStatus = {
  provider: getSyncProvider(), configured: false, username: null, pending: 0, running: false, error: '', offline: !navigator.onLine,
}

/** Only schedule work while the mobile app is visible. No desktop background timer is started. */
export function createMobileSync(publish: (status: MobileSyncStatus) => void) {
  let status = { ...initialSyncStatus }
  let timer: ReturnType<typeof setTimeout> | undefined
  let disposed = false
  let revision = 0
  let nextAttempt = 0
  const emit = (patch: Partial<MobileSyncStatus>) => { status = { ...status, ...patch }; if (!disposed) publish(status) }
  async function refresh() {
    if (!usesNativeRecordStore() || disposed) return
    const current = ++revision
    const provider = getSyncProvider()
    try {
      const [credentials, pending] = await Promise.all([
        provider === 'cloudflare'
          ? invoke<{ configured: boolean; endpoint: string | null }>('get_cloudflare_credential_status')
              .then((res) => ({ configured: res.configured, username: res.endpoint }))
          : invoke<{ configured: boolean; username: string | null }>('get_webdav_credential_status'),
        invoke<unknown[]>('list_pending_sync_changes', { limit: 10000, provider }),
      ])
      if (current === revision) emit({ provider, ...credentials, pending: pending.length, offline: !navigator.onLine })
    } catch (error) { if (current === revision) emit({ error: String(error) }) }
  }
  function schedule(delay = 1500) {
    clearTimeout(timer)
    if (disposed || document.visibilityState === 'hidden') return
    timer = setTimeout(() => { void sync().catch(() => undefined) }, Math.max(delay, nextAttempt - Date.now()))
  }
  let operationRunning = false
  async function performSync(manual: boolean) {
    await refresh()
    if (!status.configured) return
    if (!navigator.onLine) { emit({ offline: true }); return }
    if (document.visibilityState === 'hidden' && !manual) return
    emit({ error: '', offline: false })
    const { localMemosDir } = await getSettings()
    const report = getSyncProvider() === 'cloudflare'
      ? await syncCloudflareOnce(undefined, undefined, localMemosDir)
      : await syncWebDavOnce(undefined, undefined, localMemosDir)
    nextAttempt = Date.now() + 30_000
    emit({ ...(report.remaining || report.markdownFailures ? {} : { lastSuccess: Date.now() }),
      error: report.markdownFailures ? '部分 Markdown 副本写入失败，请重试' : '' })
  }
  async function exclusive(work: () => Promise<void>, manual: boolean) {
    if (operationRunning) { if (manual) throw new Error('正在连接或同步，请稍后重试'); return }
    if (disposed) return
    operationRunning = true
    emit({ running: true })
    clearTimeout(timer)
    try { await work() }
    catch (error) {
      nextAttempt = Date.now() + (/429/.test(String(error)) ? 30 : 5) * 60_000
      emit({ error: String(error) })
      if (manual) throw error
    } finally {
      operationRunning = false
      emit({ running: false })
      await refresh()
      if (status.configured) schedule(status.pending ? 30_000 : 5 * 60_000)
    }
  }
  async function sync(manual = false) {
    if (!usesNativeRecordStore() || disposed) return
    return exclusive(() => performSync(manual), manual)
  }
  async function connect(identifier: string, secret: string, providerOverride?: SyncProvider) {
    if (!usesNativeRecordStore()) throw new Error('浏览器预览不连接云端，请在安卓应用中设置同步')
    return exclusive(async () => {
      if (providerOverride) setSyncProvider(providerOverride)
      const provider = getSyncProvider()
      emit({ provider })
      if (provider === 'cloudflare') {
        await invoke('save_cloudflare_credentials', { endpoint: identifier.trim(), token: secret })
      } else {
        await invoke('save_webdav_credentials', { username: identifier.trim(), appPassword: secret })
      }
      await performSync(true)
    }, true)
  }
  async function disconnect() {
    return exclusive(async () => {
      if (getSyncProvider() === 'cloudflare') {
        await invoke('clear_cloudflare_credentials')
      } else {
        await invoke('clear_webdav_credentials')
      }
      emit({ configured: false, username: null, error: '' })
    }, true)
  }
  function switchProvider(provider: SyncProvider) {
    setSyncProvider(provider)
    emit({ provider, error: '' })
    void refresh().then(() => schedule())
  }
  const FOREGROUND_SYNC_COOLDOWN_MS = 3 * 60_000
  let lastForegroundRefresh = 0
  const changed = () => { void refresh(); schedule() }
  const online = () => { if (document.visibilityState !== 'hidden') { void refresh(); schedule() } }
  const foreground = () => {
    if (document.visibilityState === 'hidden') { clearTimeout(timer); return }
    const now = Date.now()
    if (now - lastForegroundRefresh < 500) return
    lastForegroundRefresh = now
    void refresh().then(() => {
      if (disposed || document.visibilityState === 'hidden') return
      const cooledDown = !status.lastSuccess || Date.now() - status.lastSuccess >= FOREGROUND_SYNC_COOLDOWN_MS
      if (status.pending > 0 || cooledDown) schedule()
    })
  }
  window.addEventListener('memos_local_record_changed', changed)
  window.addEventListener('online', online)
  window.addEventListener('offline', changed)
  window.addEventListener('focus', foreground)
  document.addEventListener('visibilitychange', foreground)
  void refresh().then(() => schedule())
  return { sync: () => sync(true), refresh, connect, disconnect, switchProvider,
    dispose() { disposed = true; clearTimeout(timer); window.removeEventListener('memos_local_record_changed', changed)
      window.removeEventListener('online', online); window.removeEventListener('offline', changed)
      window.removeEventListener('focus', foreground); document.removeEventListener('visibilitychange', foreground) } }
}

export function mobileSyncLabel(status: MobileSyncStatus): string {
  if (!usesNativeRecordStore()) return '本机预览 · 数据保存在当前浏览器'
  if (status.running) return '正在同步'
  if (status.pending) return `已保存到本机 · ${status.pending} 条待同步${status.offline ? ' · 离线' : ''}`
  if (status.error) return '同步未完成 · 点此重试'
  if (status.offline) return '离线 · 内容保存在本机'
  if (!status.configured) return '内容保存在本机 · 连接电脑同步'
  return status.lastSuccess ? `已同步 · ${new Date(status.lastSuccess).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })}` : '已连接 · 等待同步'
}
