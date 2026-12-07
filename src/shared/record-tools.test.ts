import { describe, expect, it } from 'vitest'
import { journalHistory, searchRecords } from './record-tools'
import type { JournalChange, SyncChange } from './sync-journal'
const now = '2026-10-09T01:00:00Z'
const memo = { id: 'm', path: 'm.md', body: '周末计划\n音乐会', tags: ['休闲'], savedAt: now }
const todo = { id: 't', text: '购买音乐会门票', date: '2026-11-03', completed: false, createdAt: now, updatedAt: now }
const plan = { id: 'p', title: '去听音乐', note: '音乐会', reflection: '很开心', tagIds: ['tag'], photoIds: [], companion: 'solo' as const, completed: false, plannedDate: '2026-11-04', createdAt: now, updatedAt: now }
const records = { memos: [memo], todos: [todo], plans: [plan], tags: [{ id: 'tag', name: '休闲', hue: 200 }] }
const event = (sequence: number, operation: 'put' | 'delete', parents: string[]): SyncChange => ({ version: 1, deviceId: 'd', sequence, changeId: `d-${sequence}`, kind: 'todo', recordId: 't', operation, parents, ...(operation === 'put' ? { value: todo } : {}) } as SyncChange)
describe('record discovery', () => {
  it('searches text and tag names across modules, with all words required', () => {
    expect(searchRecords(records, '音乐会')).toHaveLength(3)
    expect(searchRecords(records, '休闲')).toHaveLength(2)
    expect(searchRecords(records, '音乐会 休闲').map((entry) => entry.kind)).toEqual(['plan', 'memo'])
    expect(searchRecords(records, '音乐会 门票').map((entry) => entry.id)).toEqual(['t'])
  })
  it('combines type, tag and inclusive date filters without treating undated tasks as dated', () => {
    expect(searchRecords(records, '', { kind: 'plan', tag: '休闲', from: '2026-11-04', to: '2026-11-04' }).map((entry) => entry.id)).toEqual(['p'])
    expect(searchRecords({ ...records, todos: [{ ...todo, date: '' }] }, '', { kind: 'todo', from: '2026-01-01' })).toEqual([])
    expect(searchRecords(records, '', { from: '2026-12-01', to: '2026-01-01' })).toEqual([])
  })
  it('keeps tombstones and old puts in one real identity and distinguishes edit/delete conflicts', () => {
    const initial = event(1, 'put', [])
    const deleted = event(2, 'delete', ['d-1'])
    expect(journalHistory([initial, deleted])[0]).toMatchObject({ recordId: 't', deleted: true, conflicted: false, heads: ['d-2'] })
    const edited = { ...event(3, 'put', ['d-1']), value: { ...todo, text: '离线修改' } } as SyncChange
    const [history] = journalHistory([initial, deleted, edited])
    expect(history).toMatchObject({ recordId: 't', deleted: true, conflicted: true, heads: ['d-2', 'd-3'] })
    expect(history.versions).toHaveLength(3)
  })
  it('rejects incomplete history rather than exposing an empty recycle bin', () => {
    expect(() => journalHistory([event(2, 'delete', ['d-1'])])).toThrow('不完整')
  })
  it('uses local calendar dates for timestamps around midnight', () => {
    const timestamp = new Date(2026, 9, 9, 0, 15).toISOString()
    const local = { ...records, memos: [{ ...memo, savedAt: timestamp }], plans: [{ ...plan, plannedDate: undefined, createdAt: timestamp }] }
    expect(searchRecords(local, '', { from: '2026-10-09', to: '2026-10-09' }).map((entry) => entry.kind).sort()).toEqual(['memo', 'plan'])
  })
  it('ignores unknown future record kinds in history while keeping journal completeness checks intact', () => {
    const initial = event(1, 'put', [])
    const unknownFuture: JournalChange = {
      version: 1, deviceId: 'd', sequence: 2, changeId: 'd-2', kind: 'future_entry', recordId: 'future-1', parents: [],
      operation: 'put', value: { id: 'future-1', title: '未来模块' },
    }
    const deleted = event(3, 'delete', ['d-1'])
    const history = journalHistory([initial, unknownFuture, deleted])
    expect(history).toHaveLength(1)
    expect(history[0]).toMatchObject({ kind: 'todo', recordId: 't', deleted: true, heads: ['d-3'] })
  })
})
