import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest'
import { RecordTools, type RecordToolMode } from './RecordTools'
import * as store from '../shared/local-record-store'
import type { RecordHistory } from '../shared/record-tools'
import type { SyncChange } from '../shared/sync-journal'
// @ts-expect-error React test flag
globalThis.IS_REACT_ACT_ENVIRONMENT = true
const invoke = vi.fn().mockResolvedValue('/tmp/memo.md')
vi.mock('@tauri-apps/api/core', () => ({ invoke: (...args: unknown[]) => invoke(...args) }))
const now = '2026-10-09T01:00:00Z'
const todo = { id: 't', text: '版本 A', date: '', completed: false, createdAt: now, updatedAt: now }
const put: SyncChange = { version: 1, deviceId: 'mac', sequence: 1, changeId: 'mac-1', kind: 'todo', recordId: 't', operation: 'put', value: todo, parents: [] }
const deleted: SyncChange = { version: 1, deviceId: 'win', sequence: 1, changeId: 'win-1', kind: 'todo', recordId: 't', operation: 'delete', parents: [] }
const record: RecordHistory = { kind: 'todo', recordId: 't', deleted: true, conflicted: true, heads: ['mac-1', 'win-1'], versions: [deleted, put] }
const clickText = async (container: HTMLElement, text: string) => {
  const button = [...container.querySelectorAll<HTMLButtonElement>('button')].find((item) => item.textContent === text)!
  expect(button).toBeDefined()
  await act(async () => button.click())
}
describe('record tools', () => {
  let container: HTMLDivElement
  let root: ReturnType<typeof createRoot>
  const onMessage = vi.fn()
  beforeEach(() => {
    localStorage.clear(); vi.clearAllMocks()
    container = document.createElement('div'); document.body.appendChild(container); root = createRoot(container)
    vi.spyOn(store, 'getRecordHistory').mockResolvedValue([record])
  })
  afterEach(async () => { await act(async () => root.unmount()); container.remove(); vi.restoreAllMocks() })
  const render = async (mode: RecordToolMode) => act(async () => root.render(<RecordTools initialMode={mode} onClose={vi.fn()} onOpenRecord={vi.fn()} onMessage={onMessage} />))
  it('keeps edited content after a stale conflict and exposes deletion as a deliberate choice', async () => {
    const save = vi.spyOn(store, 'saveReviewedRecord').mockRejectedValue(new Error('记录版本已变化'))
    await render('conflicts')
    await act(async () => container.querySelector<HTMLButtonElement>('.record-tools-row')!.click())
    expect(container.textContent).toContain('这个版本删除了记录')
    const choices = container.querySelectorAll<HTMLButtonElement>('.record-tools-versions button')
    await act(async () => choices[1].click())
    const input = container.querySelector<HTMLTextAreaElement>('[aria-label="最终 Todo 内容"]')!
    await act(async () => { Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, '合并内容'); input.dispatchEvent(new Event('input', { bubbles: true })) })
    await clickText(container, '确认合并并同步')
    expect(save).not.toHaveBeenCalled()
    await clickText(container, '确认保存')
    expect(save).toHaveBeenCalledWith(record, 'mac-1', expect.objectContaining({ text: '合并内容' }))
    expect(input.value).toBe('合并内容')
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('版本已变化')
  })
  it('restores a tombstone only after confirmation and keeps the original identity', async () => {
    vi.spyOn(store, 'getRecordHistory').mockResolvedValue([{ ...record, conflicted: false, heads: ['win-1'] }])
    const save = vi.spyOn(store, 'saveReviewedRecord').mockResolvedValue(todo)
    await render('trash')
    await act(async () => container.querySelector<HTMLButtonElement>('.record-tools-row')!.click())
    await clickText(container, '选择恢复此版本')
    await clickText(container, '恢复此版本')
    await clickText(container, '取消')
    expect(save).not.toHaveBeenCalled()
    await clickText(container, '恢复此版本')
    await clickText(container, '确认保存')
    expect(save).toHaveBeenCalledWith(expect.objectContaining({ recordId: 't', heads: ['win-1'] }), 'mac-1', todo)
    expect(onMessage).toHaveBeenCalledWith('记录已恢复，等待同步')
  })
  it('supports one-click restore directly from the trash list using the latest put version', async () => {
    vi.spyOn(store, 'getRecordHistory').mockResolvedValue([{ ...record, conflicted: false, heads: ['win-1'] }])
    const save = vi.spyOn(store, 'saveReviewedRecord').mockResolvedValue(todo)
    await render('trash')
    await clickText(container, '恢复')
    expect(save).toHaveBeenCalledWith(expect.objectContaining({ recordId: 't', heads: ['win-1'] }), 'mac-1', todo)
    expect(onMessage).toHaveBeenCalledWith('记录已恢复，等待同步')
  })
  it('hides deleted records older than 30 days by last modified time when enabled', async () => {
    const recentTime = new Date(Date.now() - 3 * 86_400_000).toISOString()
    const oldTime = new Date(Date.now() - 40 * 86_400_000).toISOString()
    const recentRecord: RecordHistory = {
      kind: 'todo', recordId: 'recent', deleted: true, conflicted: false, heads: ['win-r'],
      versions: [
        { ...deleted, recordId: 'recent', changeId: 'win-r' },
        { ...put, recordId: 'recent', changeId: 'mac-r', value: { ...todo, id: 'recent', text: '最近删除', updatedAt: recentTime } },
      ],
    }
    const oldRecord: RecordHistory = {
      kind: 'todo', recordId: 'old', deleted: true, conflicted: false, heads: ['win-o'],
      versions: [
        { ...deleted, recordId: 'old', changeId: 'win-o' },
        { ...put, recordId: 'old', changeId: 'mac-o', value: { ...todo, id: 'old', text: '40天前删除', updatedAt: oldTime } },
      ],
    }
    vi.spyOn(store, 'getRecordHistory').mockResolvedValue([recentRecord, oldRecord])
    await render('trash')
    expect(container.textContent).toContain('最近删除')
    expect(container.textContent).toContain('40天前删除')
    const checkbox = container.querySelector<HTMLInputElement>('input[type="checkbox"]')!
    await act(async () => { checkbox.click() })
    expect(localStorage.getItem('memos_trash_auto_hide_30d')).toBe('true')
    expect(container.textContent).toContain('最近删除')
    expect(container.textContent).not.toContain('40天前删除')
    expect(container.textContent).toContain('已隐藏 1 条超过 30 天的记录')
  })
  it('routes conflicted search results into version review rather than ordinary editing', async () => {
    localStorage.setItem('memos_todo_items', JSON.stringify([{ ...todo, id: 'conflict-mac-1' }]))
    await render('search')
    expect(container.querySelector('.record-tools-row')?.textContent).toContain('同步冲突')
    await act(async () => container.querySelector<HTMLButtonElement>('.record-tools-row')!.click())
    expect(container.querySelector('.record-tools-tabs [aria-pressed="true"]')?.textContent).toContain('同步冲突')
    expect(container.querySelectorAll('.record-tools-versions section')).toHaveLength(2)
  })

  it('passes the canonical record ID when keeping a Memo deletion and cleaning its copy', async () => {
    const value = { id: 'm', path: 'm.md', body: '内容', tags: [], savedAt: now }
    const memoRecord = { ...record, kind: 'memo' as const, recordId: 'm', versions: [
      { ...deleted, kind: 'memo', recordId: 'm' }, { ...put, kind: 'memo', recordId: 'm', value },
    ] as SyncChange[] }
    vi.spyOn(store, 'getRecordHistory').mockResolvedValue([memoRecord])
    vi.spyOn(store, 'saveReviewedRecord').mockResolvedValue(null)
    await render('conflicts')
    await act(async () => container.querySelector<HTMLButtonElement>('.record-tools-row')!.click())
    await act(async () => container.querySelector<HTMLButtonElement>('.record-tools-versions button')!.click())
    await clickText(container, '确认保留删除')
    await clickText(container, '确认保存')
    expect(invoke).toHaveBeenCalledWith('delete_local_memo_if_deleted', expect.objectContaining({ recordId: 'm', filename: 'm.md' }))
  })
})
