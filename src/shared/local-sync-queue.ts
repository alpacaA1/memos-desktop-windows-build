import { invoke } from '@tauri-apps/api/core'
import { parseSyncChange, type SyncChange, type SyncRecord, type SyncRecordKind } from './sync-journal'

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
  return parseSyncChange(result)
}

async function readChanges(command: string): Promise<SyncChange[]> {
  const result = await invoke<unknown>(command)
  if (!Array.isArray(result)) throw new Error('本地同步日志列表无效')
  return result.map(parseSyncChange)
}

export function listPendingSyncChanges(): Promise<SyncChange[]> {
  return readChanges('list_pending_sync_changes')
}

export function listLocalSyncChanges(): Promise<SyncChange[]> {
  return readChanges('list_local_sync_changes')
}
