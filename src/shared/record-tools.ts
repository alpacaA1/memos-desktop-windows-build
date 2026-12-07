import { isKnownSyncRecordKind, projectSyncJournal, type JournalChange, type SyncChange, type SyncRecord, type SyncRecordKind } from './sync-journal'

export const RECORD_LABELS = { memo: 'Memo', todo: 'Todo', plan: 'Plan', tag: '标签', place: '足迹地点', visit: '足迹打卡' } as const
export interface RecordHistory {
  kind: SyncRecordKind
  recordId: string
  heads: string[]
  deleted: boolean
  conflicted: boolean
  versions: SyncChange[]
}
export interface RecordConflict extends RecordHistory {
  versions: SyncChange[]
}

export function recordTitle(kind: SyncRecordKind, value?: SyncRecord[SyncRecordKind]): string {
  if (!value) return '已删除的记录'
  if (kind === 'memo') return (value as SyncRecord['memo']).body.split('\n')[0].replace(/^[-*#\s]+/, '').trim() || '无标题 Memo'
  if (kind === 'todo') return (value as SyncRecord['todo']).text
  if (kind === 'plan') return (value as SyncRecord['plan']).title
  if (kind === 'place') return (value as SyncRecord['place']).name
  if (kind === 'visit') {
    const visit = value as SyncRecord['visit']
    return visit.text?.trim() || `${visit.date} 打卡`
  }
  return (value as SyncRecord['tag']).name
}

export function recordLastModifiedMs(record: RecordHistory): number | null {
  const latestPut = record.versions.find((version) => version.operation === 'put')
  if (!latestPut || latestPut.operation !== 'put' || !latestPut.value) return null
  const value = latestPut.value as unknown as Record<string, unknown>
  const raw = typeof value.updatedAt === 'string' ? value.updatedAt
    : typeof value.savedAt === 'string' ? value.savedAt
      : typeof value.createdAt === 'string' ? value.createdAt : ''
  if (!raw) return null
  const parsed = Date.parse(raw)
  return Number.isFinite(parsed) ? parsed : null
}

export function isRecordOlderThanDays(record: RecordHistory, days: number, nowMs = Date.now()): boolean {
  const timestamp = recordLastModifiedMs(record)
  return timestamp !== null && nowMs - timestamp > days * 86_400_000
}

/** Derive history from validated immutable events; synthetic conflict copies are never records here. */
export function journalHistory(changes: JournalChange[]): RecordHistory[] {
  const projection = projectSyncJournal(changes)
  if (!projection.complete) throw new Error('本地记录日志不完整')
  const parentIds = new Set(changes.flatMap((change) => change.parents))
  const canonical = new Map(projection.records.filter((record) => !record.conflictOf).map((record) => [`${record.kind}\0${record.recordId}`, record]))
  const conflicts = new Set(projection.records.filter((record) => record.conflictOf).map((record) => `${record.kind}\0${record.conflictOf}`))
  const groups = new Map<string, SyncChange[]>()
  for (const change of changes) {
    if (!isKnownSyncRecordKind(change.kind)) continue
    const key = `${change.kind}\0${change.recordId}`
    const list = groups.get(key) || []
    list.push(change as SyncChange); groups.set(key, list)
  }
  return [...groups.values()].map((versions) => {
    const first = versions[0]
    const key = `${first.kind}\0${first.recordId}`
    const current = canonical.get(key)!
    const conflicted = conflicts.has(key)
    // Local read order is stable but events from different devices have no shared clock.
    return { kind: first.kind, recordId: first.recordId, deleted: current.deleted, conflicted,
      heads: versions.filter((version) => !parentIds.has(version.changeId)).map((version) => version.changeId).sort(),
      versions: [...versions].reverse() }
  }).reverse()
}

export interface SearchEntry {
  kind: 'memo' | 'todo' | 'plan'
  id: string
  title: string
  text: string
  date: string
  tags: string[]
  path?: string
}
function calendarDate(timestamp: string): string {
  const date = new Date(timestamp)
  if (Number.isNaN(date.getTime())) return ''
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
}
export function searchRecords(records: { memos: SyncRecord['memo'][]; todos: SyncRecord['todo'][]; plans: SyncRecord['plan'][]; tags: SyncRecord['tag'][] },
  query: string, filters: { kind?: string; tag?: string; from?: string; to?: string } = {}): SearchEntry[] {
  const tagNames = new Map(records.tags.map((tag) => [tag.id, tag.name]))
  const entries: SearchEntry[] = [
    ...records.memos.map((memo) => ({ kind: 'memo' as const, id: memo.id, path: memo.path,
      title: recordTitle('memo', memo), text: [memo.body, memo.sourceTitle, memo.sourceUrl].filter(Boolean).join('\n'), date: calendarDate(memo.savedAt), tags: memo.tags })),
    ...records.todos.map((todo) => ({ kind: 'todo' as const, id: todo.id, title: todo.text,
      text: [todo.text, todo.sourceTitle, todo.sourceUrl].filter(Boolean).join('\n'), date: todo.date, tags: [] })),
    ...records.plans.map((plan) => ({ kind: 'plan' as const, id: plan.id, title: plan.title,
      text: [plan.title, plan.note, plan.reflection, plan.sourceUrl].filter(Boolean).join('\n'), date: plan.completedDate || plan.plannedDate || plan.eventDate || calendarDate(plan.createdAt),
      tags: plan.tagIds.map((id) => tagNames.get(id)).filter((name): name is string => !!name) })),
  ]
  const needles = query.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean)
  return entries.filter((entry) => (!filters.kind || filters.kind === 'all' || entry.kind === filters.kind)
    && (!filters.tag || entry.tags.includes(filters.tag))
    && (!filters.from || !!entry.date && entry.date >= filters.from)
    && (!filters.to || !!entry.date && entry.date <= filters.to)
    && needles.every((needle) => `${entry.text}\n${entry.tags.join(' ')}`.toLocaleLowerCase().includes(needle)))
    .sort((a, b) => b.date.localeCompare(a.date) || a.title.localeCompare(b.title))
}
