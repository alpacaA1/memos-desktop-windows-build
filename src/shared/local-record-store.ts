import { invoke } from '@tauri-apps/api/core'
import { storage, usesNativeRecordStore } from './storage-adapter'
import { createBackupFromReader, type BackupRecords } from './local-backup'
import { arePlanPhotosMigrated, listPlanPhotos, migratePlanPhotosFromBackup } from './plan-photos'
import { parseSyncChange, projectSyncJournal, type JournalChange, type SyncRecord, type SyncRecordKind } from './sync-journal'
import type { LocalSyncDraft } from './local-sync-queue'
import { journalHistory, type RecordHistory, type RecordConflict } from './record-tools'

export const RECORD_STORAGE_KEYS = {
  memo: 'memos_saved_list',
  todo: 'memos_todo_items',
  plan: 'memos_plan_items',
  tag: 'memos_plan_tags',
  place: 'memos_place_items',
  visit: 'memos_visit_items',
} as const

const LEGACY_RECORD_KEYS = [
  RECORD_STORAGE_KEYS.memo,
  RECORD_STORAGE_KEYS.todo,
  RECORD_STORAGE_KEYS.plan,
  RECORD_STORAGE_KEYS.tag,
] as const

interface StoreView { initialized: boolean; sequence: number; remoteCount?: number; changes: JournalChange[] }
interface StoreCommit { committed: boolean; view: StoreView }
type LegacyRecords = Pick<BackupRecords, 'savedMemos' | 'todoItems' | 'planItems' | 'planTags' | 'placeItems' | 'visitItems'>
interface IdMapping { kind: SyncRecordKind; index: number; from: string | null; to: string }

let operations: Promise<unknown> = Promise.resolve()
function serial<T>(work: () => Promise<T>): Promise<T> {
  const result = operations.then(work)
  operations = result.catch(() => undefined)
  return result
}

async function readLegacyRecords(): Promise<LegacyRecords> {
  // Read all four legacy keys together. This also works with the extension's storage adapter.
  const result = await storage.get([...LEGACY_RECORD_KEYS])
  const arrays = LEGACY_RECORD_KEYS.map((key) => result[key] ?? [])
  if (arrays.some((value) => !Array.isArray(value))) throw new Error('旧数据列表格式无效，迁移已停止')
  return { savedMemos: arrays[0], todoItems: arrays[1], planItems: arrays[2], planTags: arrays[3] }
}

export function prepareLegacyMigration(records: LegacyRecords): { drafts: LocalSyncDraft[]; idMappings: IdMapping[] } {
  const source: Partial<Record<SyncRecordKind, Array<{ id?: string }>>> = {
    memo: records.savedMemos,
    todo: records.todoItems,
    plan: records.planItems,
    tag: records.planTags,
    ...(records.placeItems?.length ? { place: records.placeItems } : {}),
    ...(records.visitItems?.length ? { visit: records.visitItems } : {}),
  }
  const activeKinds = Object.keys(source) as SyncRecordKind[]
  const safe = (id: unknown): id is string => typeof id === 'string' && /^[A-Za-z0-9_.-]{1,256}$/.test(id) && id !== '.' && id !== '..'
  const mapping = new Map<SyncRecordKind, Map<string, string>>()
  const idMappings: IdMapping[] = []
  const ids = new Map<SyncRecordKind, string[]>()
  for (const kind of activeKinds) {
    const items = source[kind]!
    const seen = new Set<string>()
    const reserved = new Set(items.map((item) => item?.id).filter(safe))
    const remap = new Map<string, string>()
    const nextIds = items.map((item, index) => {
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
  for (const kind of activeKinds) {
    source[kind]!.forEach((item, index) => {
      const recordId = ids.get(kind)![index]
      const value = { ...item, id: recordId } as SyncRecord[SyncRecordKind]
      if (kind === 'memo') {
        const memo = value as SyncRecord['memo']
        if (paths.has(memo.path)) throw new Error('旧 Memo 文件名重复，请先核对数据')
        paths.add(memo.path)
      } else if (kind === 'plan') {
        const plan = value as SyncRecord['plan']
        plan.tagIds = (plan.tagIds || []).map((id) => mapping.get('tag')?.get(id) ?? id)
      } else if (kind === 'todo') {
        const todo = value as SyncRecord['todo']
        if (todo.planId) todo.planId = mapping.get('plan')?.get(todo.planId) ?? todo.planId
      } else if (kind === 'place') {
        const place = value as SyncRecord['place']
        place.tagIds = (place.tagIds || []).map((id) => mapping.get('tag')?.get(id) ?? id)
        if (place.mergedInto) place.mergedInto = mapping.get('place')?.get(place.mergedInto) ?? place.mergedInto
      } else if (kind === 'visit') {
        const visit = value as SyncRecord['visit']
        visit.placeId = mapping.get('place')?.get(visit.placeId) ?? visit.placeId
        if (visit.planId) visit.planId = mapping.get('plan')?.get(visit.planId) ?? visit.planId
      }
      const draft = { kind, recordId, parents: [], operation: 'put', value } as LocalSyncDraft
      parseSyncChange({ ...draft, version: 1, changeId: 'validation', deviceId: 'validation', sequence: 1 })
      drafts.push(draft)
    })
  }
  return { drafts, idMappings }
}

const viewProjections = new WeakMap<StoreView, ReturnType<typeof projectSyncJournal>>()

function getViewProjection(view: StoreView): ReturnType<typeof projectSyncJournal> {
  const cached = viewProjections.get(view)
  if (cached) return cached
  const projection = projectSyncJournal(view.changes)
  viewProjections.set(view, projection)
  return projection
}

function parseView(input: StoreView): StoreView {
  if (!input || typeof input.initialized !== 'boolean' || !Number.isSafeInteger(input.sequence) || input.sequence < 0 || !Array.isArray(input.changes)) {
    throw new Error('本地记录日志状态无效')
  }
  const changes = input.changes.map(parseSyncChange)
  const remoteCount = input.remoteCount ?? 0
  const projection = projectSyncJournal(changes)
  if (!Number.isSafeInteger(remoteCount) || remoteCount < 0 || changes.length !== input.sequence + remoteCount
    || !projection.complete) throw new Error('本地记录日志不完整')
  const view = { ...input, changes }
  viewProjections.set(view, projection)
  return view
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
  const projection = getViewProjection(view)
  const list = projection.records.filter((record) => record.kind === kind && !record.deleted)
    .map((record) => record.value!) as SyncRecord[K][]
  if (kind === 'tag') {
    const first = new Map<string, number>()
    for (const event of view.changes) if (event.kind === kind && !first.has(event.recordId)) first.set(event.recordId, event.sequence)
    return list.sort((a, b) => (first.get(a.id) ?? 0) - (first.get(b.id) ?? 0))
  }
  const time = (item: SyncRecord[K]) => kind === 'memo' ? (item as SyncRecord['memo']).savedAt : (item as SyncRecord['todo'] | SyncRecord['plan'] | SyncRecord['place'] | SyncRecord['visit']).createdAt
  return list.sort((a, b) => time(b).localeCompare(time(a)))
}

export async function getAllRecordLists(): Promise<{
  savedMemos: SyncRecord['memo'][]
  todoItems: SyncRecord['todo'][]
  planItems: SyncRecord['plan'][]
  planTags: SyncRecord['tag'][]
  placeItems: SyncRecord['place'][]
  visitItems: SyncRecord['visit'][]
}> {
  if (!usesNativeRecordStore()) {
    const [savedMemos, todoItems, planItems, planTags, placeItems, visitItems] = await Promise.all([
      getRecordList('memo'), getRecordList('todo'), getRecordList('plan'), getRecordList('tag'), getRecordList('place'), getRecordList('visit'),
    ])
    return { savedMemos, todoItems, planItems, planTags, placeItems, visitItems }
  }
  return serial(async () => {
    const view = await readyView()
    return {
      savedMemos: listFromView(view, 'memo'),
      todoItems: listFromView(view, 'todo'),
      planItems: listFromView(view, 'plan'),
      planTags: listFromView(view, 'tag'),
      placeItems: listFromView(view, 'place'),
      visitItems: listFromView(view, 'visit'),
    }
  })
}

export async function getRecordList<K extends SyncRecordKind>(kind: K): Promise<SyncRecord[K][]> {
  if (!usesNativeRecordStore()) {
    const key = RECORD_STORAGE_KEYS[kind]
    const list = (await storage.get(key))[key] || []
    return kind === 'plan' ? list.map((item: SyncRecord['plan']) => ({ ...item, tagIds: item.tagIds || [] })) : list
  }
  return serial(async () => listFromView(await readyView(), kind))
}

export interface MemoConflict {
  recordId: string
  versions: Array<{ changeId: string; deviceId: string; memo: SyncRecord['memo'] | null }>
}

function memoConflictsFromView(view: StoreView): MemoConflict[] {
  const ids = new Set(getViewProjection(view).records
    .filter((record) => record.kind === 'memo' && record.conflictOf).map((record) => record.conflictOf!))
  const parents = new Set(view.changes.flatMap((event) => event.parents))
  return [...ids].map((recordId) => ({ recordId, versions: view.changes
    .filter((event) => event.kind === 'memo' && event.recordId === recordId && !parents.has(event.changeId))
    .map((event) => ({ changeId: event.changeId, deviceId: event.deviceId,
      memo: event.operation === 'put' ? event.value as SyncRecord['memo'] : null }))
    .sort((a, b) => a.changeId.localeCompare(b.changeId)) }))
}

export async function getMemoConflicts(): Promise<MemoConflict[]> {
  if (!usesNativeRecordStore()) return []
  return serial(async () => memoConflictsFromView(await readyView()))
}

export async function getRecordHistory(): Promise<RecordHistory[]> {
  if (!usesNativeRecordStore()) return []
  return serial(async () => journalHistory((await readyView()).changes))
}

export async function getRecordConflicts(): Promise<RecordConflict[]> {
  return (await getRecordHistory()).filter((record) => record.conflicted)
    .map((record) => ({ ...record, versions: record.versions.filter((version) => record.heads.includes(version.changeId)) }))
}

export async function getMobileRecordBundle(): Promise<{
  planItems: SyncRecord['plan'][]
  planTags: SyncRecord['tag'][]
  savedMemos: SyncRecord['memo'][]
  placeItems: SyncRecord['place'][]
  visitItems: SyncRecord['visit'][]
  conflicts: RecordConflict[]
}> {
  if (!usesNativeRecordStore()) {
    const [planItems, planTags, savedMemos, placeItems, visitItems, conflicts] = await Promise.all([
      getRecordList('plan'),
      getRecordList('tag'),
      getRecordList('memo'),
      getRecordList('place'),
      getRecordList('visit'),
      getRecordConflicts(),
    ])
    return { planItems, planTags, savedMemos, placeItems, visitItems, conflicts }
  }
  return serial(async () => {
    const view = await readyView()
    const conflicts = journalHistory(view.changes)
      .filter((record) => record.conflicted)
      .map((record) => ({ ...record, versions: record.versions.filter((version) => record.heads.includes(version.changeId)) }))
    return {
      planItems: listFromView(view, 'plan'),
      planTags: listFromView(view, 'tag'),
      savedMemos: listFromView(view, 'memo'),
      placeItems: listFromView(view, 'place'),
      visitItems: listFromView(view, 'visit'),
      conflicts,
    }
  })
}

/** Restores and merges append a new event with every reviewed head, never rewrite old events. */
export function saveReviewedRecord(reviewed: RecordHistory, sourceChangeId: string, replacement?: SyncRecord[SyncRecordKind]): Promise<SyncRecord[SyncRecordKind] | null> {
  return serial(async () => {
    if (!usesNativeRecordStore()) throw new Error('版本恢复和冲突处理仅支持桌面端记录')
    let view = await readyView()
    for (let attempt = 0; attempt < 8; attempt++) {
      const current = journalHistory(view.changes).find((record) => record.kind === reviewed.kind && record.recordId === reviewed.recordId)
      if (!current || current.heads.join('\n') !== [...reviewed.heads].sort().join('\n')) throw new Error('记录版本已变化，请重新查看后再保存；编辑内容可先复制保留')
      const source = current.versions.find((version) => version.changeId === sourceChangeId)
      if (!source) throw new Error('所选历史版本已无法找到')
      if (reviewed.conflicted && !current.heads.includes(sourceChangeId)) throw new Error('请选择当前冲突版本')
      const original = source.operation === 'put' ? source.value : null
      if (!original && replacement) throw new Error('删除版本不能包含记录内容')
      const value = original ? { ...(replacement || original), id: current.recordId,
        ...(current.kind === 'tag' ? {} : { updatedAt: new Date().toISOString() }) } as SyncRecord[SyncRecordKind] : null
      if (value) {
        const projection = projectSyncJournal(view.changes).records
        if (current.kind === 'memo' && projection.some((record) => record.kind === 'memo' && !record.deleted
          && record.recordId !== current.recordId && record.value?.path === (value as SyncRecord['memo']).path)) throw new Error('同名 Markdown 已被其他记录使用，请先处理该记录')
        const exists = (kind: SyncRecordKind, id: string) => projection.some((record) => record.kind === kind && record.recordId === id && !record.deleted && !record.conflictOf)
        if (current.kind === 'todo' && (value as SyncRecord['todo']).planId && !exists('plan', (value as SyncRecord['todo']).planId!)) throw new Error('关联 Plan 已删除，请先从回收站恢复 Plan')
        if (current.kind === 'plan' && (value as SyncRecord['plan']).tagIds.some((id) => !exists('tag', id))) throw new Error('关联标签已删除，请先从回收站恢复标签')
      }
      const draft = { kind: current.kind, recordId: current.recordId, parents: current.heads,
        ...(value ? { operation: 'put', value } : { operation: 'delete' }) } as LocalSyncDraft
      parseSyncChange({ ...draft, version: 1, changeId: 'validation', deviceId: 'validation', sequence: 1 })
      const response = await invoke<StoreCommit>('commit_local_record_changes', {
        expectedSequence: view.sequence, proposedDeviceId: crypto.randomUUID(), drafts: [draft],
      })
      view = parseView(response.view)
      if (response.committed) {
        try { localStorage.setItem('memos_record_revision', String(view.sequence)) } catch { /* Journal is authoritative. */ }
        window.dispatchEvent(new Event('memos_local_record_changed'))
        return value
      }
    }
    throw new Error('其他窗口正在连续保存，请重试')
  })
}

/** Resolve only the reviewed heads. Native commit checks all heads again under the record lock. */
export function resolveMemoConflict(conflict: MemoConflict, sourceChangeId: string, body: string): Promise<SyncRecord['memo']> {
  return serial(async () => {
    if (!usesNativeRecordStore()) throw new Error('冲突处理仅支持桌面端同步记录')
    let view = await readyView()
    const expected = conflict.versions.map((version) => version.changeId).sort().join('\n')
    for (let attempt = 0; attempt < 8; attempt++) {
      const current = memoConflictsFromView(view).find((item) => item.recordId === conflict.recordId)
      if (!current || current.versions.map((version) => version.changeId).sort().join('\n') !== expected) {
        throw new Error('冲突版本已变化，请关闭后重新查看；合并正文可先复制保留')
      }
      const source = current.versions.find((version) => version.changeId === sourceChangeId)?.memo
      if (!source) throw new Error('请选择一个有内容的版本')
      const branchPhotoPool = new Set(
        current.versions.flatMap((version) => version.memo?.photoIds || []),
      )
      const bodyRefPhotos = Array.from(body.matchAll(/memo-photo:\/\/([A-Za-z0-9_-]{1,128})/g), (m) => m[1])
        .filter((id) => branchPhotoPool.has(id))
      const mergedPhotos = [...new Set([...(source.photoIds || []), ...bodyRefPhotos])]
      const value: SyncRecord['memo'] = {
        ...source,
        id: current.recordId,
        body,
        ...(mergedPhotos.length ? { photoIds: mergedPhotos } : {}),
        updatedAt: new Date().toISOString(),
      }
      const draft: LocalSyncDraft = { kind: 'memo', recordId: current.recordId,
        parents: current.versions.map((version) => version.changeId), operation: 'put', value }
      parseSyncChange({ ...draft, version: 1, changeId: 'validation', deviceId: 'validation', sequence: 1 })
      const response = await invoke<StoreCommit>('commit_local_record_changes', {
        expectedSequence: view.sequence, proposedDeviceId: crypto.randomUUID(), drafts: [draft],
      })
      view = parseView(response.view)
      if (response.committed) {
        try { localStorage.setItem('memos_record_revision', String(view.sequence)) } catch { /* Journal is authoritative. */ }
        window.dispatchEvent(new Event('memos_local_record_changed'))
        return value
      }
    }
    throw new Error('其他窗口正在连续保存，请重试')
  })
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
      const history = journalHistory(view.changes).filter((record) => record.kind === kind)
      const heads = new Map(history.map((record) => [record.recordId, record.heads]))
      const drafts: LocalSyncDraft[] = []
      const blocked = new Set(history.filter((record) => record.conflicted).map((record) => record.recordId))
      const conflictCopies = new Set(projectSyncJournal(view.changes).records.filter((record) => record.kind === kind && record.conflictOf).map((record) => record.recordId))
      for (const value of next.list) {
        if (nextIds.has(value.id)) throw new Error('记录 ID 重复')
        nextIds.add(value.id)
        if (JSON.stringify(byId.get(value.id)) === JSON.stringify(value)) continue
        if (blocked.has(value.id) || conflictCopies.has(value.id)) throw new Error('这条记录有同步冲突，请先在冲突处理中选择版本')
        if (kind === 'plan' && !byId.has(value.id) && heads.has(value.id)) throw new Error('这条心动已被删除，请从历史版本中查看和恢复；草稿可先复制保留')
        drafts.push({ kind, recordId: value.id, parents: heads.get(value.id) || [], operation: 'put', value } as LocalSyncDraft)
      }
      for (const item of current) if (!nextIds.has(item.id)) {
        if (blocked.has(item.id) || conflictCopies.has(item.id)) throw new Error('这条记录有同步冲突，请先在冲突处理中选择版本')
        drafts.push({ kind, recordId: item.id, parents: heads.get(item.id) || [], operation: 'delete' } as LocalSyncDraft)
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

/** Atomically mutate multiple record kinds (e.g. place + visit) in one journal transaction. */
export function mutateRecordLists<K extends SyncRecordKind, R>(
  kinds: readonly K[],
  mutate: (lists: { [P in K]: SyncRecord[P][] }) => { lists: { [P in K]: SyncRecord[P][] }; result: R },
): Promise<R> {
  return serial(async () => {
    if (!usesNativeRecordStore()) {
      const entries = await Promise.all(kinds.map(async (kind) => [kind, await getRecordList(kind)] as const))
      const current = Object.fromEntries(entries) as { [P in K]: SyncRecord[P][] }
      const next = mutate(structuredClone(current))
      const payload: Record<string, unknown> = {}
      for (const kind of kinds) payload[RECORD_STORAGE_KEYS[kind]] = next.lists[kind]
      await storage.set(payload)
      return next.result
    }
    let view = await readyView()
    for (let attempt = 0; attempt < 8; attempt++) {
      const current = Object.fromEntries(kinds.map((kind) => [kind, listFromView(view, kind)])) as { [P in K]: SyncRecord[P][] }
      const next = mutate(structuredClone(current))
      const allHistory = journalHistory(view.changes)
      const allProjected = projectSyncJournal(view.changes).records
      const drafts: LocalSyncDraft[] = []
      for (const kind of kinds) {
        const currentList = current[kind]
        const nextList = next.lists[kind]
        const byId = new Map(currentList.map((item) => [item.id, item]))
        const nextIds = new Set<string>()
        const history = allHistory.filter((record) => record.kind === kind)
        const heads = new Map(history.map((record) => [record.recordId, record.heads]))
        const blocked = new Set(history.filter((record) => record.conflicted).map((record) => record.recordId))
        const conflictCopies = new Set(allProjected.filter((record) => record.kind === kind && record.conflictOf).map((record) => record.recordId))
        for (const value of nextList) {
          if (nextIds.has(value.id)) throw new Error('记录 ID 重复')
          nextIds.add(value.id)
          if (JSON.stringify(byId.get(value.id)) === JSON.stringify(value)) continue
          if (blocked.has(value.id) || conflictCopies.has(value.id)) throw new Error('这条记录有同步冲突，请先在冲突处理中选择版本')
          drafts.push({ kind, recordId: value.id, parents: heads.get(value.id) || [], operation: 'put', value } as LocalSyncDraft)
        }
        for (const item of currentList) if (!nextIds.has(item.id)) {
          if (blocked.has(item.id) || conflictCopies.has(item.id)) throw new Error('这条记录有同步冲突，请先在冲突处理中选择版本')
          drafts.push({ kind, recordId: item.id, parents: heads.get(item.id) || [], operation: 'delete' } as LocalSyncDraft)
        }
      }
      for (const draft of drafts) parseSyncChange({ ...draft, version: 1, changeId: 'validation', deviceId: 'validation', sequence: 1 })
      if (!drafts.length) return next.result
      const response = await invoke<StoreCommit>('commit_local_record_changes', {
        expectedSequence: view.sequence, proposedDeviceId: crypto.randomUUID(), drafts,
      })
      view = parseView(response.view)
      if (response.committed) {
        try { localStorage.setItem('memos_record_revision', String(view.sequence)) } catch { /* Journal is authoritative. */ }
        window.dispatchEvent(new Event('memos_local_record_changed'))
        return next.result
      }
    }
    throw new Error('其他窗口正在连续保存，请重试')
  })
}
