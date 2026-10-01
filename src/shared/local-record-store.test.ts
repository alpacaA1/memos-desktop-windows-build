import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest'
import type { SyncChange } from './sync-journal'
import type { LocalSyncDraft } from './local-sync-queue'
import type { PlanItem, TodoItem } from './types'

const mocks = vi.hoisted(() => ({ invoke: vi.fn(), backup: vi.fn(), photos: vi.fn(), photosMigrated: vi.fn(), migratePhotos: vi.fn(), initialized: false, events: [] as SyncChange[] }))
vi.mock('@tauri-apps/api/core', () => ({ invoke: mocks.invoke }))
vi.mock('./local-backup', () => ({ createBackupFromReader: mocks.backup }))
vi.mock('./plan-photos', () => ({ listPlanPhotos: mocks.photos, arePlanPhotosMigrated: mocks.photosMigrated, migratePlanPhotosFromBackup: mocks.migratePhotos }))

const now = '2026-09-30T10:00:00.000Z'
const todo = (id: string): TodoItem => ({ id, text: id, date: '2026-09-30', completed: false, createdAt: now, updatedAt: now })
const plan = (id: string): PlanItem => ({ id, title: id, note: '', companion: 'together', completed: false, reflection: '', photoIds: [], tagIds: [], createdAt: now, updatedAt: now })
const view = () => structuredClone({ initialized: mocks.initialized, sequence: mocks.events.length, changes: mocks.events })
function append(drafts: LocalSyncDraft[]) {
  for (const draft of drafts) {
    const sequence = mocks.events.length + 1
    mocks.events.push({ ...structuredClone(draft), version: 1, deviceId: 'device-a', sequence, changeId: `device-a-${sequence}` } as SyncChange)
  }
}

beforeEach(() => {
  vi.resetModules()
  vi.clearAllMocks()
  localStorage.clear()
  Reflect.deleteProperty(globalThis, 'chrome')
  Object.defineProperty(window, '__TAURI_INTERNALS__', { configurable: true, value: {} })
  mocks.initialized = false
  mocks.events = []
  mocks.photos.mockResolvedValue([])
  mocks.photosMigrated.mockResolvedValue(true)
  mocks.migratePhotos.mockResolvedValue(undefined)
  mocks.backup.mockImplementation(async (_dir, reader) => {
    await reader()
    return { path: '/app/backups/backup-test', backupId: 'backup-test', inventory: {} }
  })
  mocks.invoke.mockImplementation(async (command: string, args?: Record<string, any>) => {
    if (command === 'read_local_record_store') return view()
    if (command === 'initialize_local_record_store') {
      if (mocks.initialized) return { committed: false, view: view() }
      append(args!.drafts)
      mocks.initialized = true
      return { committed: true, view: view() }
    }
    if (command === 'commit_local_record_changes') {
      if (args!.expectedSequence !== mocks.events.length) return { committed: false, view: view() }
      append(args!.drafts)
      return { committed: true, view: view() }
    }
    throw new Error(`Unexpected command ${command}`)
  })
})
afterEach(() => {
  vi.restoreAllMocks()
  Reflect.deleteProperty(window, '__TAURI_INTERNALS__')
})

describe('journal-backed daily storage', () => {
  it('reads committed remote events without treating them as local sequence numbers', async () => {
    mocks.initialized = true
    const remote = { version: 1, changeId: 'device-b-1', deviceId: 'device-b', sequence: 1,
      kind: 'tag', recordId: 'remote-tag', parents: [], operation: 'put',
      value: { id: 'remote-tag', name: '异地标签', hue: 220 } }
    const original = mocks.invoke.getMockImplementation()!
    mocks.invoke.mockImplementation(async (command, args) => command === 'read_local_record_store'
      ? { initialized: true, sequence: 0, remoteCount: 1, changes: [remote] }
      : original(command, args))
    const settings = await import('./settings')
    expect(await settings.getPlanTags()).toMatchObject([{ id: 'remote-tag', name: '异地标签' }])
  })

  it('backs up before migrating, maps legacy IDs and preserves all associations and old arrays', async () => {
    const oldPlan = { ...plan('旧计划'), tagIds: ['旧标签'], photoIds: ['photo-1'] }
    localStorage.setItem('memos_saved_list', JSON.stringify([{ path: 'old.md', body: '内容', tags: [], savedAt: now }]))
    localStorage.setItem('memos_plan_items', JSON.stringify([oldPlan]))
    localStorage.setItem('memos_plan_tags', JSON.stringify([{ id: '旧标签', name: '打鼓', hue: 215 }]))
    localStorage.setItem('memos_todo_items', JSON.stringify([{ ...todo('todo-1'), planId: '旧计划' }]))
    const oldArrays = localStorage.getItem('memos_plan_items')
    const settings = await import('./settings')
    expect(await settings.getSavedMemos()).toMatchObject([{ id: 'old.md', path: 'old.md', body: '内容' }])
    expect(await settings.getPlanItems()).toMatchObject([{ id: 'legacy-plan-1', tagIds: ['legacy-tag-1'], photoIds: ['photo-1'] }])
    expect(await settings.getTodoItems()).toMatchObject([{ planId: 'legacy-plan-1' }])
    expect(await settings.getPlanTags()).toMatchObject([{ id: 'legacy-tag-1', name: '打鼓', hue: 215 }])
    const initializationCall = mocks.invoke.mock.calls.findIndex(([cmd]) => cmd === 'initialize_local_record_store')
    expect(mocks.backup.mock.invocationCallOrder[0]).toBeLessThan(mocks.invoke.mock.invocationCallOrder[initializationCall])
    expect(mocks.backup.mock.invocationCallOrder[0]).toBeLessThan(mocks.migratePhotos.mock.invocationCallOrder[0])
    expect(mocks.migratePhotos.mock.invocationCallOrder[0]).toBeLessThan(mocks.invoke.mock.invocationCallOrder[initializationCall])
    expect(mocks.invoke.mock.calls[initializationCall][1]).toMatchObject({ backupId: 'backup-test', idMappings: [
      { kind: 'memo', from: null, to: 'old.md' }, { kind: 'plan', from: '旧计划', to: 'legacy-plan-1' }, { kind: 'tag', from: '旧标签', to: 'legacy-tag-1' },
    ] })
    expect(localStorage.getItem('memos_plan_items')).toBe(oldArrays)
    expect(mocks.backup).toHaveBeenCalledTimes(1)
  })

  it('recovers daily saves and tombstones after a module restart without trusting the old cache', async () => {
    let settings = await import('./settings')
    await settings.addSavedMemo({ id: 'memo.md', path: 'memo.md', body: '初稿', tags: [], savedAt: now })
    await settings.updateSavedMemo('memo.md', { body: '修改后' })
    await settings.addTodoItem(todo('todo-1'))
    await settings.addPlanItem(plan('plan-1'))
    await settings.addPlanTag({ id: 'tag-1', name: '打鼓', hue: 215 })
    await settings.updatePlanItem('plan-1', { tagIds: ['tag-1'], photoIds: ['photo-1'] })
    await settings.deleteTodoItem('todo-1')
    const deleted = mocks.events.slice(-1)[0]!
    expect(deleted).toMatchObject({ kind: 'todo', recordId: 'todo-1', operation: 'delete', parents: ['device-a-3'] })
    expect(deleted).not.toHaveProperty('value')
    localStorage.setItem('memos_saved_list', JSON.stringify([{ body: '过时缓存' }]))
    vi.resetModules()
    settings = await import('./settings')
    expect(await settings.getSavedMemos()).toMatchObject([{ body: '修改后', id: 'memo.md' }])
    expect(await settings.getTodoItems()).toEqual([])
    expect(await settings.getPlanItems()).toMatchObject([{ tagIds: ['tag-1'], photoIds: ['photo-1'] }])
    expect(await settings.getPlanTags()).toHaveLength(1)
    expect(mocks.backup).toHaveBeenCalledTimes(1)
  })

  it('serializes concurrent local additions and commits a multi-record reorder together', async () => {
    const settings = await import('./settings')
    await Promise.all([settings.addTodoItem(todo('a')), settings.addTodoItem(todo('b'))])
    expect(await settings.getTodoItems()).toHaveLength(2)
    await settings.reorderTodoItems(['a', 'b'])
    const args = mocks.invoke.mock.calls.filter(([cmd]) => cmd === 'commit_local_record_changes').slice(-1)[0]![1]
    expect(args.drafts).toHaveLength(2)
    expect(args.drafts.map((draft: LocalSyncDraft) => draft.recordId)).toEqual(expect.arrayContaining(['a', 'b']))
    expect(await settings.getTodoItems()).toEqual(expect.arrayContaining([expect.objectContaining({ id: 'a', sortOrder: 0 }), expect.objectContaining({ id: 'b', sortOrder: 1 })]))
  })

  it('reapplies an edit to a fresh view after another window saved first', async () => {
    const settings = await import('./settings')
    await settings.addTodoItem(todo('a'))
    const implementation = mocks.invoke.getMockImplementation()!
    let raced = false
    mocks.invoke.mockImplementation(async (cmd, args) => {
      if (cmd === 'commit_local_record_changes' && !raced) {
        raced = true
        append([{ kind: 'todo', recordId: 'a', parents: ['device-a-1'], operation: 'put', value: { ...todo('a'), completed: true } }])
        return { committed: false, view: view() }
      }
      return implementation(cmd, args)
    })
    await settings.updateTodoItem('a', { text: '本窗口修改' })
    expect(await settings.getTodoItems()).toMatchObject([{ text: '本窗口修改', completed: true }])
    expect(mocks.events.slice(-1)[0]).toMatchObject({ parents: ['device-a-2'] })
  })

  it('does not report a committed save as failed when the notification cache is full', async () => {
    const settings = await import('./settings')
    await settings.getSavedMemos()
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('Quota exceeded') })
    await expect(settings.addSavedMemo({ path: 'new.md', body: '已保存', tags: [], savedAt: now })).resolves.toMatchObject({ body: '已保存' })
    expect(await settings.getSavedMemos()).toMatchObject([{ body: '已保存' }])
  })

  it('keeps the previous durable value after a failed append and can save again', async () => {
    const settings = await import('./settings')
    await settings.addTodoItem(todo('a'))
    const implementation = mocks.invoke.getMockImplementation()!
    mocks.invoke.mockImplementation(async (cmd, args) => {
      if (cmd === 'commit_local_record_changes') throw new Error('Disk full')
      return implementation(cmd, args)
    })
    await expect(settings.updateTodoItem('a', { text: '未提交' })).rejects.toThrow('Disk full')
    expect(await settings.getTodoItems()).toMatchObject([{ text: 'a' }])
    mocks.invoke.mockImplementation(implementation)
    await settings.updateTodoItem('a', { text: '再次保存' })
    expect(await settings.getTodoItems()).toMatchObject([{ text: '再次保存' }])
  })

  it('blocks migration when backup fails and never falls back to an empty legacy cache on journal corruption', async () => {
    const settings = await import('./settings')
    mocks.backup.mockRejectedValueOnce(new Error('照片缺失'))
    await expect(settings.getTodoItems()).rejects.toThrow('照片缺失')
    expect(mocks.invoke).not.toHaveBeenCalledWith('initialize_local_record_store', expect.anything())
    await settings.addTodoItem(todo('a'))
    mocks.events[0].sequence = 2
    await expect(settings.getTodoItems()).rejects.toThrow('不完整')
  })

  it('retains a memo identity when a path-based save omits its ID', async () => {
    const settings = await import('./settings')
    await settings.addSavedMemo({ id: 'stable-id', path: 'memo.md', body: '旧', tags: [], savedAt: now })
    const saved = await settings.addSavedMemo({ path: 'memo.md', body: '新', tags: [], savedAt: now })
    expect(saved.id).toBe('stable-id')
    expect(mocks.events.slice(-1)[0]).toMatchObject({ recordId: 'stable-id', parents: ['device-a-1'] })
  })

  it('backs up journal records before importing photos for an already initialized device', async () => {
    mocks.initialized = true
    append([{ kind: 'plan', recordId: 'p', operation: 'put', parents: [], value: plan('p') }])
    mocks.photosMigrated.mockResolvedValueOnce(false)
    localStorage.setItem('memos_plan_items', JSON.stringify([{ title: '过时缓存' }]))
    const settings = await import('./settings')
    expect(await settings.getPlanItems()).toMatchObject([{ id: 'p' }])
    expect(mocks.migratePhotos).toHaveBeenCalledWith('backup-test')
    expect(mocks.backup).toHaveBeenCalledTimes(1)
    const snapshot = await mocks.backup.mock.calls[0][1]()
    expect(snapshot.planItems).toMatchObject([{ id: 'p' }])
    expect(mocks.invoke).not.toHaveBeenCalledWith('initialize_local_record_store', expect.anything())
  })

  it('stops record initialization if photo import fails and can retry without changing the old arrays', async () => {
    localStorage.setItem('memos_plan_items', JSON.stringify([plan('p')]))
    mocks.migratePhotos.mockRejectedValueOnce(new Error('照片校验失败'))
    const settings = await import('./settings')
    await expect(settings.getPlanItems()).rejects.toThrow('照片校验失败')
    expect(mocks.initialized).toBe(false)
    expect(localStorage.getItem('memos_plan_items')).toContain('p')
    expect(await settings.getPlanItems()).toMatchObject([{ id: 'p' }])
  })
})
