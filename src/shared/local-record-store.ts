import { invoke } from '@tauri-apps/api/core'
import { storage, usesNativeRecordStore } from './storage-adapter'
import { createBackupFromReader, type BackupRecords } from './local-backup'
import { arePlanPhotosMigrated, listPlanPhotos, migratePlanPhotosFromBackup } from './plan-photos'
import { parseSyncChange, projectSyncJournal, type SyncChange, type SyncRecord, type SyncRecordKind } from './sync-journal'
import type { LocalSyncDraft } from './local-sync-queue'

export const RECORD_STORAGE_KEYS = {
  memo: 'memos_saved_list', todo: 'memos_todo_items', plan: 'memos_plan_items', tag: 'memos_plan_tags',
} as const

interface StoreView { initialized: boolean; sequence: number; remoteCount?: number; changes: SyncChange[] }
interface StoreCommit { committed: boolean; view: StoreView }
type LegacyRecords = Pick<BackupRecords, 'savedMemos' | 'todoItems' | 'planItems' | 'planTags'>
interface IdMapping { kind: SyncRecordKind; index: number; from: string | null; to: string }

let operations: Promise<unknown> = Promise.resolve()
function serial<T>(work: () => Promise<T>): Promise<T> {
  const result = operations.then(work)
  operations = result.catch(() => undefined)
  return result
}

async function readLegacyRecords(): Promise<LegacyRecords> {
  // Read all four keys together. This also works with the extension's storage adapter.
  const result = await storage.get(Object.values(RECORD_STORAGE_KEYS))
  const arrays = Object.values(RECORD_STORAGE_KEYS).map((key) => result[key] ?? [])
  if (arrays.some((value) => !Array.isArray(value))) throw new Error('旧数据列表格式无效，迁移已停止')
  return { savedMemos: arrays[0], todoItems: arrays[1], planItems: arrays[2], planTags: arrays[3] }
}

export function prepareLegacyMigration(records: LegacyRecords): { drafts: LocalSyncDraft[]; idMappings: IdMapping[] } {
  const source = { memo: records.savedMemos, todo: records.todoItems, plan: records.planItems, tag: records.planTags }
  const safe = (id: unknown): id is string => typeof id === 'string' && /^[A-Za-z0-9_.-]{1,256}$/.test(id) && id !== '.' && id !== '..'
  const mapping = new Map<SyncRecordKind, Map<string, string>>()
  const idMappings: IdMapping[] = []
  const ids = new Map<SyncRecordKind, string[]>()
  for (const kind of Object.keys(source) as SyncRecordKind[]) {
    const seen = new Set<string>()
    const reserved = new Set(source[kind].map((item) => item?.id).filter(safe))
    const remap = new Map<string, string>()
    const nextIds = source[kind].map((item, index) => {
      if (!item || typeof item !== 'object') throw new Error('旧记录格式无效，迁移已停止')
      const oldId = item.id
      if (oldId !== undefined && typeof oldId !== 'string') throw new Error('旧记录 ID 格式无效，迁移已停止')
      if (oldId && seen.has(oldId)) throw new Error('旧记录 ID 重复，请先核对数据')
      if (oldId) seen.add(oldId)
      let id = oldId
      if (!safe(id)) {
        const path = kind === 'memo' ? (item as SyncRecord['memo']).path : undefined
        id = safe(path) && !reserved.has(path) ? path : `legacy-${kind}-${index + 1}`
        while (reserved.has(id)) id += '-m'
        reserved.add(id)
        idMappings.push({ kind, index, from: oldId ?? null, to: id })
      }
      if (oldId) remap.set(oldId, id)
      return id
    })
    mapping.set(kind, remap)
    ids.set(kind, nextIds)
  }
  const paths = new Set<string>()
  const drafts: LocalSyncDraft[] = []
  for (const kind of Object.keys(source) as SyncRecordKind[]) {
    source[kind].forEach((item, index) => {
      const recordId = ids.get(kind)![index]
      const value = { ...item, id: recordId } as SyncRecord[SyncRecordKind]
      if (kind === 'memo') {
        const memo = value as SyncRecord['memo']
        if (paths.has(memo.path)) throw new Error('旧 Memo 文件名重复，请先核对数据')
        paths.add(memo.path)
      } else if (kind === 'plan') {
        const plan = value as SyncRecord['plan']
        plan.tagIds = (plan.tagIds || []).map((id) => mapping.get('tag')!.get(id) ?? id)
      } else if (kind === 'todo') {
        const todo = value as SyncRecord['todo']
        if (todo.planId) todo.planId = mapping.get('plan')!.get(todo.planId) ?? todo.planId
      }
      const draft = { kind, recordId, parents: [], operation: 'put', value } as LocalSyncDraft
      parseSyncChange({ ...draft, version: 1, changeId: 'validation', deviceId: 'validation', sequence: 1 })
      drafts.push(draft)
    })
  }
  return { drafts, idMappings }
}

function parseView(input: StoreView): StoreView {
  if (!input || typeof input.initialized !== 'boolean' || !Number.isSafeInteger(input.sequence) || input.sequence < 0 || !Array.isArray(input.changes)) {
    throw new Error('本地记录日志状态无效')
  }
  const changes = input.changes.map(parseSyncChange)
  const remoteCount = input.remoteCount ?? 0
  if (!Number.isSafeInteger(remoteCount) || remoteCount < 0 || changes.length !== input.sequence + remoteCount
    || !projectSyncJournal(changes).complete) throw new Error('本地记录日志不完整')
  return { ...input, changes }
}

async function readyView(): Promise<StoreView> {
  const view = parseView(await invoke<StoreView>('read_local_record_store'))
  if (view.initialized) {
    if (!await arePlanPhotosMigrated()) {
      const settings = (await storage.get('memos_settings')).memos_settings
      const readSnapshot = async (): Promise<BackupRecords> => ({
        savedMemos: listFromView(view, 'memo'), todoItems: listFromView(view, 'todo'),
        planItems: listFromView(view, 'plan'), planTags: listFromView(view, 'tag'), photos: await listPlanPhotos(),
      })
      const backup = await createBackupFromReader(settings?.localMemosDir, readSnapshot)
      await migratePlanPhotosFromBackup(backup.backupId)
      // Another window may have committed while the backup was being created.
      return parseView(await invoke<StoreView>('read_local_record_store'))
    }
    return view
  }
  const records = await readLegacyRecords()
  const { drafts, idMappings } = prepareLegacyMigration(records)
  const settings = (await storage.get('memos_settings')).memos_settings
  const readSnapshot = async () => ({ ...await readLegacyRecords(), photos: await listPlanPhotos() })
  const backup = await createBackupFromReader(settings?.localMemosDir, readSnapshot)
  if (JSON.stringify(await readLegacyRecords()) !== JSON.stringify(records)) throw new Error('迁移期间旧数据发生变化，请重试')
  await migratePlanPhotosFromBackup(backup.backupId)
  const result = await invoke<StoreCommit>('initialize_local_record_store', {
    proposedDeviceId: crypto.randomUUID(), backupId: backup.backupId, records, drafts, idMappings,
  })
  const next = parseView(result.view)
  if (!next.initialized) throw new Error('本地记录日志未完成初始化')
  // The old arrays are deliberately retained for rollback. Native reads do not trust this cache.
  return next
}

function listFromView<K extends SyncRecordKind>(view: StoreView, kind: K): SyncRecord[K][] {
  const projection = projectSyncJournal(view.changes)
  const list = projection.records.filter((record) => record.kind === kind && !record.deleted)
    .map((record) => record.value!) as SyncRecord[K][]
  if (kind === 'tag') {
    const first = new Map<string, number>()
    for (const event of view.changes) if (event.kind === kind && !first.has(event.recordId)) first.set(event.recordId, event.sequence)
    return list.sort((a, b) => (first.get(a.id) ?? 0) - (first.get(b.id) ?? 0))
  }
  const time = (item: SyncRecord[K]) => kind === 'memo' ? (item as SyncRecord['memo']).savedAt : (item as SyncRecord['todo'] | SyncRecord['plan']).createdAt
  return list.sort((a, b) => time(b).localeCompare(time(a)))
}

export async function getRecordList<K extends SyncRecordKind>(kind: K): Promise<SyncRecord[K][]> {
  if (!usesNativeRecordStore()) {
    const key = RECORD_STORAGE_KEYS[kind]
    const list = (await storage.get(key))[key] || []
    return kind === 'plan' ? list.map((item: SyncRecord['plan']) => ({ ...item, tagIds: item.tagIds || [] })) : list
  }
  return serial(async () => listFromView(await readyView(), kind))
}

/** The mutator is reapplied to a fresh view if another window commits first. */
export function mutateRecordList<K extends SyncRecordKind, R>(
  kind: K,
  mutate: (list: SyncRecord[K][]) => { list: SyncRecord[K][]; result: R },
): Promise<R> {
  return serial(async () => {
    if (!usesNativeRecordStore()) {
      const current = await getRecordList(kind)
      const next = mutate(current)
      await storage.set({ [RECORD_STORAGE_KEYS[kind]]: next.list })
      return next.result
    }
    let view = await readyView()
    for (let attempt = 0; attempt < 8; attempt++) {
      const current = listFromView(view, kind)
      const next = mutate(structuredClone(current))
      const byId = new Map(current.map((item) => [item.id, item]))
      const nextIds = new Set<string>()
      const heads = new Map(projectSyncJournal(view.changes).records
        .filter((record) => record.kind === kind && !record.conflictOf)
        .map((record) => [record.recordId, record.headChangeId]))
      const drafts: LocalSyncDraft[] = []
      for (const value of next.list) {
        if (nextIds.has(value.id)) throw new Error('记录 ID 重复')
        nextIds.add(value.id)
        if (JSON.stringify(byId.get(value.id)) === JSON.stringify(value)) continue
        drafts.push({ kind, recordId: value.id, parents: heads.has(value.id) ? [heads.get(value.id)!] : [], operation: 'put', value } as LocalSyncDraft)
      }
      for (const item of current) if (!nextIds.has(item.id)) {
        drafts.push({ kind, recordId: item.id, parents: [heads.get(item.id)!], operation: 'delete' } as LocalSyncDraft)
      }
      for (const draft of drafts) parseSyncChange({ ...draft, version: 1, changeId: 'validation', deviceId: 'validation', sequence: 1 })
      if (!drafts.length) return next.result
      const response = await invoke<StoreCommit>('commit_local_record_changes', {
        expectedSequence: view.sequence, proposedDeviceId: crypto.randomUUID(), drafts,
      })
      view = parseView(response.view)
      if (response.committed) {
        // Best-effort notification to the other webview; the journal remains authoritative.
        try { localStorage.setItem('memos_record_revision', String(view.sequence)) } catch { /* Cache quota cannot undo a committed save. */ }
        window.dispatchEvent(new Event('memos_local_record_changed'))
        return next.result
      }
    }
    throw new Error('其他窗口正在连续保存，请重试')
  })
}
