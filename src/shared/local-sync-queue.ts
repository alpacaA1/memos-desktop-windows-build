import { invoke } from '@tauri-apps/api/core'
import { isKnownSyncRecordKind, parseSyncChange, type JournalChange, type SyncChange, type SyncRecord, type SyncRecordKind } from './sync-journal'
import { getSyncProvider, type SyncProvider } from './sync-provider'

export type LocalSyncDraft = {
  [K in SyncRecordKind]: {
    kind: K
    recordId: string
    parents: string[]
  } & (
    | { operation: 'put'; value: SyncRecord[K] }
    | { operation: 'delete' }
  )
}[SyncRecordKind]

/** The native queue assigns the durable device ID and sequence before returning. */
export async function enqueueLocalSyncChange(draft: LocalSyncDraft): Promise<SyncChange> {
  parseSyncChange({ ...draft, version: 1, changeId: 'validation', deviceId: 'validation', sequence: 1 })
  const result = await invoke<unknown>('enqueue_sync_change', {
    proposedDeviceId: crypto.randomUUID(),
    draft,
  })
  const parsed = parseSyncChange(result)
  if (!isKnownSyncRecordKind(parsed.kind)) throw new Error('同步变更格式无效')
  return parsed as SyncChange
}

async function readChanges(command: string, args?: Record<string, unknown>): Promise<JournalChange[]> {
  const result = args ? await invoke<unknown>(command, args) : await invoke<unknown>(command)
  if (!Array.isArray(result)) throw new Error('本地同步日志列表无效')
  return result.map(parseSyncChange)
}

export function listPendingSyncChanges(provider: SyncProvider = getSyncProvider()): Promise<JournalChange[]> {
  return readChanges('list_pending_sync_changes', { provider })
}

export function listLocalSyncChanges(): Promise<JournalChange[]> {
  return readChanges('list_local_sync_changes')
}
