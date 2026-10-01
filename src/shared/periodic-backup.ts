import { invoke } from '@tauri-apps/api/core'
import { getSavedMemos, getSettings } from './settings'
import { usesNativeRecordStore } from './storage-adapter'

export interface PeriodicBackupStatus {
  status: 'pending' | 'running' | 'created' | 'current' | 'notReady' | 'busy' | 'error'
  path?: string
  createdAt?: string
  error?: string
}

let status: PeriodicBackupStatus = { status: 'pending' }
let running: Promise<PeriodicBackupStatus> | null = null
let timer: ReturnType<typeof setTimeout> | undefined
const listeners = new Set<(value: PeriodicBackupStatus) => void>()

export function getPeriodicBackupStatus(): PeriodicBackupStatus { return status }
export function subscribePeriodicBackup(listener: (value: PeriodicBackupStatus) => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}
function update(next: PeriodicBackupStatus): PeriodicBackupStatus {
  status = next
  for (const listener of listeners) listener(next)
  return next
}

function nextWeekDelay(): number {
  const now = new Date()
  const next = new Date(now)
  next.setHours(0, 0, 0, 0)
  next.setDate(next.getDate() + (((8 - next.getDay()) % 7) || 7))
  return Math.max(60_000, Math.min(7 * 24 * 60 * 60_000, next.getTime() - now.getTime() + 60_000))
}

export async function checkPeriodicBackup(): Promise<PeriodicBackupStatus> {
  if (!usesNativeRecordStore()) return status
  if (running) return running
  if (timer) clearTimeout(timer)
  update({ status: 'running' })
  running = (async () => {
    try {
      // Completes backup-first migration before the native snapshot reads the journal and originals.
      await getSavedMemos()
      const settings = await getSettings()
      const reply = await invoke<PeriodicBackupStatus>('create_periodic_local_backup', {
        dir: settings.localMemosDir,
        utcOffsetMinutes: -new Date().getTimezoneOffset(),
      })
      if (!reply || !['created', 'current', 'notReady', 'busy'].includes(reply.status)
        || (['created', 'current'].includes(reply.status) && (!reply.path || !reply.createdAt))) {
        throw new Error('自动快照结果格式无效')
      }
      update(reply)
      timer = setTimeout(() => { void checkPeriodicBackup() }, ['created', 'current'].includes(reply.status) ? nextWeekDelay() : 5 * 60_000)
      return reply
    } catch (error) {
      const next = update({ status: 'error', error: error instanceof Error ? error.message : String(error) })
      timer = setTimeout(() => { void checkPeriodicBackup() }, 5 * 60_000)
      return next
    } finally { running = null }
  })()
  return running
}

export function startPeriodicBackup(): void {
  if (!usesNativeRecordStore()) return
  if (timer || running) return
  timer = setTimeout(() => { void checkPeriodicBackup() }, 10_000)
  window.addEventListener('focus', () => {
    if (status.status === 'error' || status.status === 'notReady') void checkPeriodicBackup()
  })
}
