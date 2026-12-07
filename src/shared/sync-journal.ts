import type { PlaceItem, PlanItem, PlanTag, SavedMemoEntry, TodoItem, VisitItem } from './types'

export const KNOWN_SYNC_RECORD_KINDS = ['memo', 'todo', 'plan', 'tag', 'place', 'visit'] as const

export type SyncRecordKind = (typeof KNOWN_SYNC_RECORD_KINDS)[number]

export function isKnownSyncRecordKind(kind: string): kind is SyncRecordKind {
  return (KNOWN_SYNC_RECORD_KINDS as readonly string[]).includes(kind)
}

export type SyncRecord = {
  memo: SavedMemoEntry & { id: string }
  todo: TodoItem
  plan: PlanItem
  tag: PlanTag
  place: PlaceItem
  visit: VisitItem
}

interface ChangeBase<K extends SyncRecordKind> {
  version: 1
  changeId: string
  deviceId: string
  sequence: number
  kind: K
  recordId: string
  /** One parent for a normal edit; multiple parents when resolving a conflict. */
  parents: string[]
}

export type SyncChange = {
  [K in SyncRecordKind]: ChangeBase<K> & (
    | { operation: 'put'; value: SyncRecord[K] }
    | { operation: 'delete' }
  )
}[SyncRecordKind]

/** Forward-compatible event shape for record kinds introduced by newer clients. */
export type UnknownSyncChange = {
  version: 1
  changeId: string
  deviceId: string
  sequence: number
  kind: string
  recordId: string
  parents: string[]
} & (
  | { operation: 'put'; value: Record<string, unknown> & { id: string } }
  | { operation: 'delete' }
)

export type JournalChange = SyncChange | UnknownSyncChange

export type ProjectedRecord = {
  [K in SyncRecordKind]: {
    kind: K
    recordId: string
    headChangeId: string
    deleted: boolean
    value?: SyncRecord[K]
    conflictOf?: string
  }
}[SyncRecordKind]

export interface JournalProjection {
  /** No records are emitted while a device's sequence has a gap. */
  complete: boolean
  missing: Array<{ deviceId: string; sequence: number }>
  records: ProjectedRecord[]
}

function stableValue(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((entry) => entry === undefined ? 'null' : stableValue(entry)).join(',')}]`
  if (value && typeof value === 'object') {
    return `{${Object.entries(value).filter(([, entry]) => entry !== undefined)
      .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
      .map(([key, entry]) => `${JSON.stringify(key)}:${stableValue(entry)}`).join(',')}}`
  }
  return JSON.stringify(value) ?? 'null'
}

function recordKey(change: JournalChange): string {
  return `${change.kind}\u0000${change.recordId}`
}

const safeId = (id: unknown): id is string => typeof id === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(id)
const safeRecordId = (id: unknown): id is string => typeof id === 'string' && /^[A-Za-z0-9_.-]{1,256}$/.test(id) && id !== '.' && id !== '..'
const safeKind = (kind: unknown): kind is string => typeof kind === 'string' && /^[a-z][a-z0-9_-]{0,31}$/.test(kind)
const strings = (value: unknown) => Array.isArray(value) && value.every((item) => typeof item === 'string')
const date = (value: unknown) => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)
  && Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value
const timestamp = (value: unknown) => typeof value === 'string' && Number.isFinite(Date.parse(value))

const validFolderPath = (value: unknown): boolean =>
  typeof value === 'string'
  && value.length > 0
  && !/[\\\x00]/.test(value)
  && value.split('/').every((segment) => {
    const trimmed = segment.trim()
    return trimmed.length > 0 && trimmed !== '.' && trimmed !== '..'
  })

function validRecord(kind: SyncRecordKind, value: Record<string, unknown>): boolean {
  const optionalStrings = ['sourceTitle', 'sourceUrl', 'sha'].every((key) => value[key] === undefined || typeof value[key] === 'string')
  if (!optionalStrings) return false
  if (kind === 'memo') {
    return typeof value.path === 'string' && /^[^/\\\x00]+\.md$/.test(value.path) && value.path !== '..md'
      && typeof value.body === 'string' && strings(value.tags) && timestamp(value.savedAt)
      && (value.updatedAt === undefined || timestamp(value.updatedAt))
      && (value.pinned === undefined || typeof value.pinned === 'boolean')
      && (value.folder === undefined || validFolderPath(value.folder))
      && (value.photoIds === undefined || (Array.isArray(value.photoIds) && value.photoIds.every(safeId)))
  }
  if (kind === 'todo') {
    return typeof value.text === 'string' && (value.date === '' || date(value.date)) && typeof value.completed === 'boolean'
      && timestamp(value.createdAt) && timestamp(value.updatedAt)
      && (value.sortOrder === undefined || typeof value.sortOrder === 'number' && Number.isFinite(value.sortOrder))
      && (value.planId === undefined || safeRecordId(value.planId))
  }
  if (kind === 'plan') {
    return ['title', 'note', 'reflection'].every((key) => typeof value[key] === 'string')
      && ['undecided', 'solo', 'together'].includes(value.companion as string) && typeof value.completed === 'boolean'
      && Array.isArray(value.photoIds) && value.photoIds.every(safeId)
      && Array.isArray(value.tagIds) && value.tagIds.every(safeRecordId)
      && ['eventDate', 'plannedDate', 'completedDate'].every((key) => value[key] === undefined || value[key] === '' || date(value[key]))
      && timestamp(value.createdAt) && timestamp(value.updatedAt)
  }
  if (kind === 'place') {
    return typeof value.name === 'string' && value.name.trim().length > 0
      && Array.isArray(value.tagIds) && value.tagIds.every(safeRecordId)
      && typeof value.city === 'string' && value.city.trim().length > 0 && value.city.length <= 64
      && (value.area === undefined || typeof value.area === 'string')
      && typeof value.lat === 'number' && Number.isFinite(value.lat) && value.lat >= -90 && value.lat <= 90
      && typeof value.lng === 'number' && Number.isFinite(value.lng) && value.lng >= -180 && value.lng <= 180
      && ['gps', 'search', 'link', 'manual'].includes(value.source as string)
      && (value.accuracyM === undefined || (typeof value.accuracyM === 'number' && Number.isFinite(value.accuracyM) && value.accuracyM >= 0))
      && (value.note === undefined || typeof value.note === 'string')
      && (value.mergedInto === undefined || (safeRecordId(value.mergedInto) && value.mergedInto !== value.id))
      && timestamp(value.createdAt) && timestamp(value.updatedAt)
  }
  if (kind === 'visit') {
    return safeRecordId(value.placeId)
      && date(value.date)
      && (value.text === undefined || typeof value.text === 'string')
      && Array.isArray(value.photoIds) && value.photoIds.every(safeId)
      && ['undecided', 'solo', 'together'].includes(value.companion as string)
      && (value.planId === undefined || safeRecordId(value.planId))
      && timestamp(value.createdAt) && timestamp(value.updatedAt)
  }
  return typeof value.name === 'string' && value.name.trim().length > 0
    && typeof value.hue === 'number' && Number.isFinite(value.hue) && value.hue >= 0 && value.hue <= 360
}

function validUnknownRecord(value: Record<string, unknown>): boolean {
  if (Array.isArray(value)) return false
  if (value.photoIds !== undefined && (!Array.isArray(value.photoIds) || !value.photoIds.every(safeId))) {
    return false
  }
  return true
}

function validateChange(change: JournalChange): void {
  if (!change || change.version !== 1 || !safeId(change.changeId) || !safeId(change.deviceId) ||
      !safeRecordId(change.recordId) || !safeKind(change.kind) ||
      !['put', 'delete'].includes(change.operation) ||
      !Number.isSafeInteger(change.sequence) || change.sequence < 1 || !Array.isArray(change.parents) ||
      change.parents.length > 16 || !change.parents.every(safeId) ||
      new Set(change.parents).size !== change.parents.length || change.parents.includes(change.changeId)) {
    throw new Error('同步变更格式无效')
  }
  if (change.operation === 'put' && (!change.value || typeof change.value !== 'object' || Array.isArray(change.value) || change.value.id !== change.recordId)) {
    throw new Error('同步变更的记录 ID 不一致')
  }
  if (change.operation === 'put') {
    const valid = isKnownSyncRecordKind(change.kind)
      ? validRecord(change.kind, change.value as unknown as Record<string, unknown>)
      : validUnknownRecord(change.value as Record<string, unknown>)
    if (!valid) {
      throw new Error('同步记录字段无效')
    }
  }
  if (change.operation === 'delete' && 'value' in change) throw new Error('删除变更不能包含记录正文')
}

/** Validate parsed local/remote JSON before it can enter the journal. */
export function parseSyncChange(input: unknown): JournalChange {
  validateChange(input as JournalChange)
  return input as JournalChange
}

/** Pure, order-independent projection. The cloud transport and local outbox use the same change format. */
export function projectSyncJournal(input: JournalChange[]): JournalProjection {
  const byId = new Map<string, JournalChange>()
  const bySequence = new Map<string, Map<number, string>>()
  for (const change of input) {
    validateChange(change)
    const previous = byId.get(change.changeId)
    if (previous && stableValue(previous) !== stableValue(change)) throw new Error('相同变更 ID 的内容不一致')
    byId.set(change.changeId, change)
    const sequences = bySequence.get(change.deviceId) || new Map<number, string>()
    const previousId = sequences.get(change.sequence)
    if (previousId && previousId !== change.changeId) throw new Error('设备序号被重复使用')
    sequences.set(change.sequence, change.changeId)
    bySequence.set(change.deviceId, sequences)
  }

  const missing: JournalProjection['missing'] = []
  for (const [deviceId, sequences] of bySequence) {
    let expected = 1
    for (const sequence of [...sequences.keys()].sort((a, b) => a - b)) {
      if (sequence !== expected) {
        missing.push({ deviceId, sequence: expected })
        break
      }
      expected++
    }
  }
  for (const change of byId.values()) {
    for (const parentId of change.parents) {
      const parent = byId.get(parentId)
      if (!parent) {
        missing.push({ deviceId: change.deviceId, sequence: change.sequence })
      } else if (recordKey(parent) !== recordKey(change)) {
        throw new Error('变更引用了其他记录的父版本')
      }
    }
  }
  if (missing.length) return { complete: false, missing, records: [] }

  const remainingParents = new Map([...byId.values()].map((change) => [change.changeId, change.parents.length]))
  const descendants = new Map<string, string[]>()
  for (const change of byId.values()) for (const parent of change.parents) {
    const list = descendants.get(parent) || []
    list.push(change.changeId)
    descendants.set(parent, list)
  }
  const ready = [...byId.values()].filter((change) => !change.parents.length).map((change) => change.changeId)
  let visited = 0
  for (let index = 0; index < ready.length; index++) {
    visited++
    for (const child of descendants.get(ready[index]) || []) {
      const count = remainingParents.get(child)! - 1
      remainingParents.set(child, count)
      if (count === 0) ready.push(child)
    }
  }
  if (visited !== byId.size) throw new Error('同步变更形成循环')

  const children = new Set<string>()
  const groups = new Map<string, JournalChange[]>()
  for (const change of byId.values()) {
    for (const parentId of change.parents) children.add(parentId)
    if (!isKnownSyncRecordKind(change.kind)) continue
    const key = recordKey(change)
    const list = groups.get(key) || []
    list.push(change)
    groups.set(key, list)
  }

  const records: ProjectedRecord[] = []
  for (const group of groups.values()) {
    const leaves = group.filter((change) => !children.has(change.changeId))
      .sort((a, b) => a.changeId < b.changeId ? -1 : a.changeId > b.changeId ? 1 : 0)
    const canonical = leaves.find((change) => change.operation === 'delete') || leaves[0]
    if (!canonical) continue
    records.push({
      kind: canonical.kind,
      recordId: canonical.recordId,
      headChangeId: canonical.changeId,
      deleted: canonical.operation === 'delete',
      ...('value' in canonical ? { value: canonical.value } : {}),
    } as ProjectedRecord)
    for (const leaf of leaves) {
      if (leaf === canonical || leaf.operation === 'delete') continue
      if (canonical.operation === 'put' && stableValue(leaf.value) === stableValue(canonical.value)) continue
      records.push({
        kind: leaf.kind,
        recordId: `conflict-${leaf.changeId}`,
        headChangeId: leaf.changeId,
        deleted: false,
        value: { ...leaf.value, id: `conflict-${leaf.changeId}`, ...(leaf.kind === 'memo' ? { path: `conflict-${leaf.changeId}.md` } : {}) },
        conflictOf: leaf.recordId,
      } as ProjectedRecord)
    }
  }
  records.sort((a, b) => {
    const left = `${a.kind}:${a.recordId}`
    const right = `${b.kind}:${b.recordId}`
    return left < right ? -1 : left > right ? 1 : 0
  })
  return { complete: true, missing: [], records }
}
