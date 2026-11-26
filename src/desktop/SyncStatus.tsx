import { useEffect, useState } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { getAutoSyncStatus } from '../shared/auto-webdav-sync'
import { listPendingSyncChanges } from '../shared/local-sync-queue'
import { usesNativeRecordStore } from '../shared/storage-adapter'
import { getSyncProvider } from '../shared/sync-provider'

export function SyncStatus({ conflicts, disabled, onOpen }: { conflicts: number; disabled: boolean; onOpen: (conflicted: boolean) => void }) {
  const [status, setStatus] = useState(getAutoSyncStatus)
  const [pending, setPending] = useState(0)
  const [configured, setConfigured] = useState(false)
  const [readError, setReadError] = useState(false)
  const [online, setOnline] = useState(navigator.onLine)
  useEffect(() => {
    let active = true
    let revision = 0
    const refresh = async () => {
      const current = ++revision
      setOnline(navigator.onLine); setStatus(getAutoSyncStatus())
      if (!usesNativeRecordStore()) return
      try {
        const provider = getSyncProvider()
        const credentialCommand = provider === 'cloudflare'
          ? 'get_cloudflare_credential_status'
          : 'get_webdav_credential_status'
        const [changes, credentials] = await Promise.all([listPendingSyncChanges(provider), invoke<{ configured: boolean }>(credentialCommand)])
        if (active && current === revision) { setPending(changes.length); setConfigured(credentials?.configured === true); setReadError(false) }
      } catch { if (active && current === revision) setReadError(true) }
    }
    const events = ['storage', 'focus', 'online', 'offline', 'memos_auto_sync_status', 'memos_local_record_changed', 'memos_sync_provider_changed']
    events.forEach((event) => window.addEventListener(event, refresh))
    void refresh()
    return () => { active = false; events.forEach((event) => window.removeEventListener(event, refresh)) }
  }, [])
  const label = conflicts ? `冲突 ${conflicts}` : !online ? '离线' : readError ? '同步异常'
    : status?.state === 'running' ? '同步中' : status?.state === 'auth' ? '同步需登录'
      : status?.state === 'error' ? '同步异常' : pending ? `待上传 ${pending}` : status?.state === 'ok' ? '已同步'
        : !configured ? '同步未开启' : '等待同步'
  const detail = [label, pending ? `${pending} 条本地变更待上传` : '', status?.detail,
    status?.lastSuccessAt ? `上次同步成功：${new Date(status.lastSuccessAt).toLocaleString('zh-CN')}` : ''].filter(Boolean).join(' · ')
  return <button type="button" className={`main-sync-status ${conflicts || readError || status?.state === 'error' || status?.state === 'auth' ? 'has-error' : ''}`}
    disabled={disabled} title={detail} aria-label={`同步状态：${label}，点击查看`} onClick={() => onOpen(conflicts > 0)}>
    <span aria-hidden="true">●</span><span>{label}</span>
  </button>
}
