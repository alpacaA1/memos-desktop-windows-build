import { describe, expect, it } from 'vitest'
import { parseSyncChange, projectSyncJournal, type JournalChange, type SyncChange } from './sync-journal'

const memo = (body: string) => ({ id: 'memo-1', path: 'memo-1.md', body, tags: [], savedAt: '2026-09-30T00:00:00Z' })
const put = (changeId: string, deviceId: string, sequence: number, parents: string[], body: string): SyncChange => ({
  version: 1, changeId, deviceId, sequence, kind: 'memo', recordId: 'memo-1', parents,
  operation: 'put', value: memo(body),
})
const remove = (changeId: string, deviceId: string, sequence: number, parents: string[]): SyncChange => ({
  version: 1, changeId, deviceId, sequence, kind: 'memo', recordId: 'memo-1', parents,
  operation: 'delete',
})

describe('sync journal projection', () => {
  it('replays out of order edits and ignores duplicate delivery', () => {
    const initial = put('a1', 'mac', 1, [], '初稿')
    const edited = put('a2', 'mac', 2, ['a1'], '修改')
    const result = projectSyncJournal([edited, initial, edited])
    expect(result).toMatchObject({ complete: true, records: [{ recordId: 'memo-1', headChangeId: 'a2', value: { body: '修改' } }] })
  })

  it('preserves two offline edits as deterministic conflict copies', () => {
    const changes = [put('a1', 'mac', 1, [], '初稿'), put('a2', 'mac', 2, ['a1'], 'Mac 修改'), put('b1', 'win', 1, ['a1'], 'Windows 修改')]
    const first = projectSyncJournal(changes)
    expect(projectSyncJournal(changes.reverse())).toEqual(first)
    expect(first.records).toMatchObject([
      { recordId: 'conflict-b1', conflictOf: 'memo-1', value: { body: 'Windows 修改', path: 'conflict-b1.md' } },
      { recordId: 'memo-1', value: { body: 'Mac 修改' } },
    ])
  })

  it('keeps an offline edit when another device deleted the record', () => {
    const result = projectSyncJournal([put('a1', 'mac', 1, [], '初稿'), remove('a2', 'mac', 2, ['a1']), put('b1', 'win', 1, ['a1'], '离线编辑')])
    expect(result.records).toMatchObject([
      { recordId: 'conflict-b1', value: { body: '离线编辑' }, deleted: false },
      { recordId: 'memo-1', deleted: true },
    ])
  })

  it('resolves a conflict with a change referencing both heads', () => {
    const changes = [put('a1', 'mac', 1, [], '初稿'), put('a2', 'mac', 2, ['a1'], 'Mac'), put('b1', 'win', 1, ['a1'], 'Windows'), put('a3', 'mac', 3, ['a2', 'b1'], '合并')]
    expect(projectSyncJournal(changes).records).toMatchObject([{ recordId: 'memo-1', value: { body: '合并' } }])
  })

  it('withholds projection when an event or parent is missing', () => {
    expect(projectSyncJournal([put('a2', 'mac', 2, ['a1'], '修改')])).toMatchObject({ complete: false, records: [] })
    expect(projectSyncJournal([put('a1', 'mac', 1, ['other'], '修改')])).toMatchObject({ complete: false, records: [] })
  })

  it('rejects reused device sequence and inconsistent duplicate event IDs', () => {
    expect(() => projectSyncJournal([put('a1', 'mac', 1, [], 'A'), put('a2', 'mac', 1, [], 'B')])).toThrow('设备序号')
    expect(() => projectSyncJournal([put('a1', 'mac', 1, [], 'A'), put('a1', 'mac', 1, [], 'B')])).toThrow('内容不一致')
  })

  it('rejects unsafe IDs and handles a very large missing sequence without scanning its range', () => {
    expect(() => projectSyncJournal([put('../outside', 'mac', 1, [], 'A')])).toThrow('格式无效')
    const huge = projectSyncJournal([put('a1', 'mac', 999999999, [], 'A')])
    expect(huge).toMatchObject({ complete: false, missing: [{ deviceId: 'mac', sequence: 1 }], records: [] })
  })

  it('accepts existing filename-based Memo IDs and rejects malformed parsed records', () => {
    const entry = { ...put('a1', 'mac', 1, [], '内容'), recordId: 'old-memo.md', value: { ...memo('内容'), id: 'old-memo.md' } }
    expect(parseSyncChange(entry)).toEqual(entry)
    expect(() => parseSyncChange({ ...entry, value: { ...entry.value, path: '../outside.md' } })).toThrow('字段无效')
    expect(() => parseSyncChange({ ...entry, value: { ...entry.value, tags: '标签' } })).toThrow('字段无效')
    expect(() => parseSyncChange({ ...entry, value: { ...entry.value, savedAt: 'invalid' } })).toThrow('字段无效')
  })

  it('replays a long editing history without recursive stack growth', () => {
    const changes = Array.from({ length: 12000 }, (_, index) => put(`a${index + 1}`, 'mac', index + 1,
      index ? [`a${index}`] : [], `版本 ${index + 1}`))
    const result = projectSyncJournal(changes.reverse())
    expect(result.records).toMatchObject([{ value: { body: '版本 12000' } }])
  })

  it('accepts nested subfolder paths on Memo records and rejects malformed paths', () => {
    const validNested = { ...put('a1', 'mac', 1, [], '内容'), value: { ...memo('内容'), folder: 'Examples/11/草稿' } }
    expect(parseSyncChange(validNested)).toEqual(validNested)
    expect(() => parseSyncChange({ ...validNested, value: { ...memo('内容'), folder: 'Examples//11' } })).toThrow('字段无效')
    expect(() => parseSyncChange({ ...validNested, value: { ...memo('内容'), folder: '/Examples' } })).toThrow('字段无效')
    expect(() => parseSyncChange({ ...validNested, value: { ...memo('内容'), folder: 'Examples/' } })).toThrow('字段无效')
    expect(() => parseSyncChange({ ...validNested, value: { ...memo('内容'), folder: 'Examples/../11' } })).toThrow('字段无效')
    expect(() => parseSyncChange({ ...validNested, value: { ...memo('内容'), folder: 'Examples\\11' } })).toThrow('字段无效')
  })

  it('preserves unknown record kinds across sequence continuity without polluting known records', () => {
    const futurePut: JournalChange = {
      version: 1, changeId: 'phone-2', deviceId: 'phone', sequence: 2, kind: 'future_entry', recordId: 'future-1', parents: [],
      operation: 'put',
      value: { id: 'future-1', title: '未来记录类型' },
    }
    const futurePhotoPut: JournalChange = {
      version: 1, changeId: 'phone-3', deviceId: 'phone', sequence: 3, kind: 'future_note', recordId: 'future-note-1', parents: [],
      operation: 'put',
      value: { id: 'future-note-1', photoIds: ['photo-future-1'] },
    }
    const futureDel: JournalChange = {
      version: 1, changeId: 'phone-4', deviceId: 'phone', sequence: 4, kind: 'future_note', recordId: 'future-note-1', parents: ['phone-3'],
      operation: 'delete',
    }
    const changes: JournalChange[] = [
      put('phone-1', 'phone', 1, [], '初稿'),
      futurePut,
      futurePhotoPut,
      futureDel,
      put('phone-5', 'phone', 5, ['phone-1'], '继续编辑'),
    ]
    expect(changes.map((item) => parseSyncChange(item))).toEqual(changes)
    const projected = projectSyncJournal(changes)
    expect(projected.complete).toBe(true)
    expect(projected.records).toMatchObject([{ kind: 'memo', recordId: 'memo-1', headChangeId: 'phone-5', value: { body: '继续编辑' } }])
  })

  it('validates and projects official place and visit records strictly', () => {
    const placeChange: SyncChange = {
      version: 1, changeId: 'p-1', deviceId: 'p', sequence: 1, kind: 'place', recordId: 'place-sz-1', parents: [],
      operation: 'put',
      value: {
        id: 'place-sz-1', name: '平江路咖啡', tagIds: ['tag-1'], city: 'suzhou', area: '姑苏区',
        lat: 31.314567, lng: 120.634567, source: 'gps', accuracyM: 12,
        createdAt: '2026-12-05T10:00:00Z', updatedAt: '2026-12-05T10:00:00Z',
      },
    }
    const visitChange: SyncChange = {
      version: 1, changeId: 'p-2', deviceId: 'p', sequence: 2, kind: 'visit', recordId: 'visit-sz-1', parents: [],
      operation: 'put',
      value: {
        id: 'visit-sz-1', placeId: 'place-sz-1', date: '2026-12-05', text: '手冲不错',
        photoIds: ['photo-1'], companion: 'solo',
        createdAt: '2026-12-05T10:05:00Z', updatedAt: '2026-12-05T10:05:00Z',
      },
    }
    const projected = projectSyncJournal([placeChange, visitChange])
    expect(projected.complete).toBe(true)
    expect(projected.records.map((r) => r.kind)).toEqual(['place', 'visit'])
    expect(() => parseSyncChange({ ...placeChange, value: { ...placeChange.value, lat: 99 } })).toThrow('字段无效')
    expect(() => parseSyncChange({ ...placeChange, value: { ...placeChange.value, mergedInto: 'place-sz-1' } })).toThrow('字段无效')
    expect(() => parseSyncChange({ ...visitChange, value: { ...visitChange.value, date: '2026/12/05' } })).toThrow('字段无效')
  })

  it('still validates structure, photoIds, and parent links on unknown record kinds', () => {
    const base = {
      version: 1, changeId: 'p-1', deviceId: 'p', sequence: 1, kind: 'future_visit', recordId: 'v-1', parents: [],
      operation: 'put', value: { id: 'v-1', photoIds: ['photo-1'] },
    }
    expect(parseSyncChange(base)).toEqual(base)
    expect(() => parseSyncChange({ ...base, kind: '' })).toThrow('格式无效')
    expect(() => parseSyncChange({ ...base, kind: '../place' })).toThrow('格式无效')
    expect(() => parseSyncChange({ ...base, kind: 'Place' })).toThrow('格式无效')
    expect(() => parseSyncChange({ ...base, value: { id: 'other' } })).toThrow('ID 不一致')
    expect(() => parseSyncChange({ ...base, value: { id: 'v-1', photoIds: 'not-array' } })).toThrow('字段无效')
    expect(() => parseSyncChange({ ...base, value: { id: 'v-1', photoIds: ['../bad'] } })).toThrow('字段无效')
    expect(projectSyncJournal([{ ...base, parents: ['missing-parent'] } as JournalChange])).toMatchObject({ complete: false })
  })
})
