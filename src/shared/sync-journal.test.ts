import { describe, expect, it } from 'vitest'
import { parseSyncChange, projectSyncJournal, type SyncChange } from './sync-journal'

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
})
