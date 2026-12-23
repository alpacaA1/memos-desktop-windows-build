import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MainInterface } from './MainInterface'
import * as recordStore from '../shared/local-record-store'
import * as settings from '../shared/settings'
import * as returnStore from '../shared/return-store'
import * as planPhotos from '../shared/plan-photos'

// @ts-expect-error React test environment flag
globalThis.IS_REACT_ACT_ENVIRONMENT = true

const invokeMock = vi.fn().mockResolvedValue('/tmp/memo.md')
const listenMock = vi.fn()
vi.mock('@tauri-apps/api/core', () => ({ invoke: (...args: unknown[]) => invokeMock(...args) }))
vi.mock('@tauri-apps/api/event', () => ({ listen: (...args: unknown[]) => listenMock(...args) }))
vi.mock('@tauri-apps/api/app', () => ({
  getVersion: () => Promise.resolve('0.1.0'),
  getTauriVersion: () => Promise.resolve('2.11.6'),
}))

function typeInto(input: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const prototype = input instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
  Object.getOwnPropertyDescriptor(prototype, 'value')?.set?.call(input, value)
  input.dispatchEvent(new Event('input', { bubbles: true }))
}

describe('MainInterface', () => {
  let container: HTMLDivElement
  let root: ReturnType<typeof createRoot>

  beforeEach(() => {
    localStorage.clear()
    sessionStorage.clear()
    invokeMock.mockClear()
    listenMock.mockReset().mockResolvedValue(vi.fn())
    invokeMock.mockImplementation(async (cmd: string, args?: { enabled?: boolean }) => {
      if (cmd === 'get_autostart_enabled') return false
      if (cmd === 'set_autostart_enabled') return args?.enabled
      return '/tmp/memo.md'
    })
    localStorage.setItem('memos_saved_list', JSON.stringify([
      { id: 'one', path: 'one.md', body: '会议记录\n讨论三码校验', tags: ['工作'], savedAt: '2026-09-23T14:28:00Z' },
      { id: 'two', path: 'two.md', body: '个人想法\n周末阅读', tags: ['想法'], savedAt: '2026-09-22T10:00:00Z' },
    ]))
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
    Reflect.deleteProperty(window, '__TAURI_INTERNALS__')
    vi.restoreAllMocks()
  })

  it('retains skipped Markdown writes across another successful batch and retries the latest record', async () => {
    Object.defineProperty(window, '__TAURI_INTERNALS__', { configurable: true, value: {} })
    const entries = JSON.parse(localStorage.getItem('memos_saved_list')!)
    vi.spyOn(settings, 'getSavedMemos').mockImplementation(async () => structuredClone(entries))
    vi.spyOn(recordStore, 'getMemoConflicts').mockResolvedValue([])
    vi.spyOn(recordStore, 'getRecordConflicts').mockResolvedValue([])
    vi.spyOn(settings, 'addTagsToMemos').mockImplementation(async (selected) => entries.filter((entry: { path: string }) => selected.some((item) => item.path === entry.path)))
    let skipFirst = true
    invokeMock.mockImplementation(async (command: string, args?: { filename: string }) => command === 'save_local_memo'
      ? args?.filename === 'one.md' && skipFirst ? null : '/saved.md' : command === 'list_pending_sync_changes' ? [] : { configured: false })
    await act(async () => root.render(<MainInterface />))
    const firstRow = container.querySelector<HTMLButtonElement>('.main-memo-row')!
    await act(async () => {
      firstRow.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 100, clientY: 100 }))
    })
    await act(async () => [...container.querySelectorAll<HTMLButtonElement>('button')].find((button) => button.textContent?.includes('多选'))!.click())
    const checkbox = (name: string) => container.querySelector<HTMLInputElement>(`[aria-label="选择 Memo：${name}"]`)!
    expect(checkbox('会议记录').checked).toBe(true)
    await act(async () => typeInto(container.querySelector<HTMLInputElement>('[aria-label="批量添加标签"]')!, '项目'))
    const add = () => [...container.querySelectorAll<HTMLButtonElement>('button')].find((button) => button.textContent === '添加标签')!
    await act(async () => add().click())
    expect(container.textContent).toContain('1 个 Markdown 副本待写入')
    await act(async () => { checkbox('会议记录').click(); checkbox('个人想法').click() })
    await act(async () => add().click())
    expect(container.textContent).toContain('1 个 Markdown 副本待写入')
    skipFirst = false; entries[0].body = '会议记录\n其他窗口的新正文'
    await act(async () => [...container.querySelectorAll<HTMLButtonElement>('button')].find((button) => button.textContent === '重试副本写入')!.click())
    expect(container.textContent).not.toContain('个 Markdown 副本待写入')
    expect(invokeMock).toHaveBeenLastCalledWith('save_local_memo', expect.objectContaining({ record: expect.objectContaining({ body: '会议记录\n其他窗口的新正文' }) }))
  })

  it('navigates between a Plan and its Todo, clears search and persists completion', async () => {
    localStorage.setItem('memos_plan_items', JSON.stringify([{ id: 'plan-linked', title: '周末音乐会', note: '', companion: 'undecided', completed: false, reflection: '', photoIds: [], tagIds: [], createdAt: '2026-01-01', updatedAt: '2026-01-01' }]))
    localStorage.setItem('memos_todo_items', JSON.stringify([{ id: 'todo-linked', text: '购买门票', date: '2020-01-01', completed: false, planId: 'plan-linked', createdAt: '2020-01-01', updatedAt: '2020-01-01' }]))
    await act(async () => root.render(<MainInterface />))
    const tab = (name: string) => [...container.querySelectorAll<HTMLButtonElement>('.main-section-switch button')].find((button) => button.textContent === name)!
    await act(async () => tab('Plan').click())
    await act(async () => container.querySelector<HTMLButtonElement>('.plan-wanted-item')!.click())
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="在 Todo 中打开 购买门票"]')!.click())
    expect(container.querySelector<HTMLTextAreaElement>('.todo-editor-text')?.value).toBe('购买门票')
    await act(async () => container.querySelector<HTMLButtonElement>('.todo-editor-cancel')!.click())
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="查看 购买门票 的关联 Plan"]')!.click())
    expect(container.querySelector('.plan-detail h1')?.textContent).toBe('周末音乐会')
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="完成 购买门票"]')!.click())
    expect(JSON.parse(localStorage.getItem('memos_todo_items')!)[0].completed).toBe(true)
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="在 Todo 中打开 购买门票"]')!.click())
    expect(container.querySelector('.todo-editor-status')?.getAttribute('aria-pressed')).toBe('true')
  })

  it('searches across modules and repeatedly reopens the same Todo across weeks', async () => {
    localStorage.setItem('memos_todo_items', JSON.stringify([{ id: 'search-todo', text: '统一搜索门票', date: '2020-01-01', completed: false, createdAt: '2020-01-01T00:00:00Z', updatedAt: '2020-01-01T00:00:00Z' }]))
    await act(async () => root.render(<MainInterface />))
    for (let attempt = 0; attempt < 2; attempt++) {
      await act(async () => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true })))
      const search = container.querySelector<HTMLInputElement>('[aria-label="搜索所有记录"]')!
      expect(search).not.toBeNull()
      await act(async () => typeInto(search, '门票'))
      expect(container.querySelectorAll('.record-tools-row')).toHaveLength(1)
      await act(async () => container.querySelector<HTMLButtonElement>('.record-tools-row')!.click())
      expect(container.querySelector<HTMLTextAreaElement>('.todo-editor-text')?.value).toBe('统一搜索门票')
      expect(container.querySelector('.record-tools-page')).toBeNull()
      await act(async () => container.querySelector<HTMLButtonElement>('.todo-editor-cancel')!.click())
    }
  })

  it('protects shortcut drafts on navigation and saves them through the settings footer', async () => {
    const defaults = { memo: { code: 'KeyM', ctrl: false, alt: false, shift: true, meta: true }, todo: { code: 'KeyT', ctrl: false, alt: false, shift: true, meta: true } }
    const shortcutStatus = { memo: true, todo: true, detail: '快捷键已就绪', platform: 'macos', editable: true, defaults, config: defaults }
    let complete!: (value: typeof shortcutStatus) => void
    invokeMock.mockImplementation(async (command: string) => {
      if (command === 'get_capture_shortcut_status') return shortcutStatus
      if (command === 'set_capture_shortcuts') return new Promise((resolve) => { complete = resolve })
      if (command === 'get_autostart_enabled') return false
      return null
    })
    await act(async () => root.render(<MainInterface />))
    await act(async () => container.querySelector<HTMLButtonElement>('.main-settings-trigger')!.click())
    const recorder = container.querySelector<HTMLButtonElement>('[aria-label="录入 Memo 快捷键"]')!
    await act(async () => recorder.click())
    await act(async () => recorder.dispatchEvent(new KeyboardEvent('keydown', { key: 'n', code: 'KeyN', ctrlKey: true, altKey: true, bubbles: true, cancelable: true })))
    await act(async () => container.querySelectorAll<HTMLButtonElement>('.main-section-switch button')[1].click())
    expect(container.querySelector('[role="alertdialog"]')?.textContent).toContain('设置尚未保存')
    await act(async () => container.querySelector<HTMLButtonElement>('.delete-confirm-actions button')!.click())
    expect(recorder.textContent).toBe('⌃⌥N')
    await act(async () => container.querySelector('.main-settings-form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })))
    expect([...container.querySelectorAll<HTMLButtonElement>('.main-topbar button')].every((button) => button.disabled)).toBe(true)
    const config = { ...defaults, memo: { code: 'KeyN', ctrl: true, alt: true, shift: false, meta: false } }
    expect(invokeMock).toHaveBeenCalledWith('set_capture_shortcuts', { config })
    await act(async () => complete({ ...shortcutStatus, config }))
    expect(container.querySelector('.main-settings-footer')?.textContent).toContain('常规设置已保存')
    await act(async () => container.querySelectorAll<HTMLButtonElement>('.main-section-switch button')[1].click())
    expect(container.querySelector('.todo-workspace')).not.toBeNull()
    expect(container.querySelector('[role="alertdialog"]')).toBeNull()
  })

  it('opens record tools as a page and returns to the filtered Memo workspace', async () => {
    await act(async () => root.render(<MainInterface />))
    await act(async () => typeInto(container.querySelector<HTMLInputElement>('.main-search input')!, '个人'))
    await act(async () => container.querySelector<HTMLButtonElement>('.main-record-tools-trigger')!.click())
    expect(container.querySelector('.record-tools-page')).not.toBeNull()
    expect(container.querySelector('.main-sidebar')).toBeNull()
    expect(container.querySelector('.main-search')).toBeNull()
    expect(container.querySelector('[role="dialog"], [aria-modal="true"]')).toBeNull()
    expect(container.querySelector('.main-section-switch [aria-current="page"]')).toBeNull()
    await act(async () => container.querySelectorAll<HTMLButtonElement>('.record-tools-tabs button')[2].click())
    expect(container.textContent).toContain('回收站为空')
    await act(async () => container.querySelectorAll<HTMLButtonElement>('.main-section-switch button')[0].click())
    expect(container.querySelector('.record-tools-page')).toBeNull()
    expect(container.querySelector<HTMLInputElement>('.main-search input')?.value).toBe('个人')
    expect(container.querySelectorAll('.main-memo-row')).toHaveLength(1)
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="更多写作工具"]')!.click())
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="查看此 Memo 历史版本"]')!.click())
    expect(container.querySelector('.record-tools-tabs [aria-pressed="true"]')?.textContent).toBe('历史版本')
  })

  it('keeps the record page mounted while a restore is saving', async () => {
    const now = '2026-10-09T01:00:00Z'
    const todo = { id: 'restore-todo', text: '恢复任务', date: '', completed: false, createdAt: now, updatedAt: now }
    vi.spyOn(recordStore, 'getRecordHistory').mockResolvedValue([{ kind: 'todo', recordId: todo.id, heads: ['delete-1'], deleted: true, conflicted: false, versions: [
      { version: 1, deviceId: 'mac', sequence: 2, changeId: 'delete-1', kind: 'todo', recordId: todo.id, operation: 'delete', parents: ['put-1'] },
      { version: 1, deviceId: 'mac', sequence: 1, changeId: 'put-1', kind: 'todo', recordId: todo.id, operation: 'put', value: todo, parents: [] },
    ] }])
    let completeSave!: (value: typeof todo) => void
    vi.spyOn(recordStore, 'saveReviewedRecord').mockImplementation(() => new Promise((resolve) => { completeSave = resolve }))
    await act(async () => root.render(<MainInterface />))
    await act(async () => container.querySelector<HTMLButtonElement>('.main-record-tools-trigger')!.click())
    await act(async () => container.querySelectorAll<HTMLButtonElement>('.record-tools-tabs button')[2].click())
    await act(async () => container.querySelector<HTMLButtonElement>('.record-tools-row')!.click())
    await act(async () => container.querySelectorAll<HTMLButtonElement>('.record-tools-versions button')[1].click())
    await act(async () => container.querySelector<HTMLButtonElement>('.record-tools-footer button')!.click())
    await act(async () => container.querySelector<HTMLButtonElement>('.delete-confirm-actions .is-primary')!.click())
    const navigation = [...container.querySelectorAll<HTMLButtonElement>('.main-topbar button')]
    expect(navigation.every((button) => button.disabled)).toBe(true)
    await act(async () => container.querySelector<HTMLButtonElement>('.main-return-trigger')!.click())
    expect(container.querySelector('.record-tools-page')).not.toBeNull()
    await act(async () => completeSave(todo))
    expect(navigation.every((button) => !button.disabled)).toBe(true)
    await act(async () => container.querySelectorAll<HTMLButtonElement>('.main-section-switch button')[0].click())
    expect(container.querySelector('.main-sidebar')).not.toBeNull()
  })

  it('opens conflicts from the memo list, blocks ordinary editing and writes the resolved Markdown snapshot', async () => {
    const memo = JSON.parse(localStorage.getItem('memos_saved_list')!)[0]
    const conflict: recordStore.MemoConflict = { recordId: 'one', versions: [
      { changeId: 'mac-1', deviceId: 'mac', memo },
      { changeId: 'win-1', deviceId: 'win', memo: { ...memo, body: '异地修改' } },
    ] }
    let resolved = false
    vi.spyOn(recordStore, 'getMemoConflicts').mockImplementation(async () => resolved ? [] : [conflict])
    const resolve = vi.spyOn(recordStore, 'resolveMemoConflict').mockImplementation(async (_conflict, _source, body) => {
      const saved = { ...memo, body }
      localStorage.setItem('memos_saved_list', JSON.stringify([saved]))
      resolved = true
      return saved
    })
    await act(async () => root.render(<MainInterface />))
    expect((container.querySelector('.main-edit-body') as HTMLTextAreaElement).readOnly).toBe(true)
    expect((container.querySelector('.main-edit-title') as HTMLInputElement).readOnly).toBe(true)
    await act(async () => (container.querySelector('.memo-conflict-notice') as HTMLButtonElement).click())
    expect(container.querySelector('[role="dialog"]')).not.toBeNull()
    await act(async () => Array.from(container.querySelectorAll('button')).find((button) => button.textContent === '使用此版本')!.click())
    await act(async () => Array.from(container.querySelectorAll('button')).find((button) => button.textContent === '确认保留并同步')!.click())
    expect(resolve).toHaveBeenCalledWith(conflict, 'win-1', '异地修改')
    expect(container.querySelector('[role="dialog"]')).toBeNull()
    expect(container.querySelector('.memo-conflict-notice')).toBeNull()
    expect(invokeMock).toHaveBeenCalledWith('save_local_memo', expect.objectContaining({ filename: 'one.md', record: expect.objectContaining({ id: 'one', body: '异地修改' }) }))
  })

  it('keeps settings drafts when cancelling navigation and discards only after confirmation', async () => {
    await act(async () => root.render(<MainInterface />))
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="设置"]')!.click())
    const blur = container.querySelector<HTMLSelectElement>('#settings-blur')!
    await act(async () => { blur.value = 'hide'; blur.dispatchEvent(new Event('change', { bubbles: true })) })
    const todoTab = container.querySelectorAll<HTMLButtonElement>('.main-section-switch button')[1]
    await act(async () => todoTab.click())
    expect(container.querySelector('[role="alertdialog"]')?.textContent).toContain('设置尚未保存')
    await act(async () => container.querySelector<HTMLButtonElement>('.delete-confirm-actions button')!.click())
    expect(container.querySelector<HTMLSelectElement>('#settings-blur')!.value).toBe('hide')
    await act(async () => todoTab.click())
    await act(async () => container.querySelector<HTMLButtonElement>('.delete-confirm-actions .is-destructive')!.click())
    expect(container.querySelector('.todo-workspace')).not.toBeNull()
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="设置"]')!.click())
    expect(container.querySelector<HTMLSelectElement>('#settings-blur')!.value).toBe('none')
  })

  it('shows four top-level entries and filters Memo list', async () => {
    await act(async () => root.render(<MainInterface />))
    const tabs = container.querySelectorAll('.main-section-switch button')
    expect([...tabs].map((tab) => tab.textContent)).toEqual(['Memo', 'Todo', 'Plan', '足迹'])
    expect(container.querySelectorAll('.main-memo-row')).toHaveLength(2)
    expect([...container.querySelectorAll('.main-reading-mode-switch button')].map((button) => button.getAttribute('aria-label')))
      .toEqual(['编辑'])
    expect(container.querySelectorAll('.main-reading-mode-switch button svg')).toHaveLength(1)
    expect(container.querySelector('.main-reading-tools')?.firstElementChild?.getAttribute('aria-label')).toBe('收起文件夹栏')
    expect(container.querySelector('.main-reading-actions')).toBeNull()
    expect(container.querySelector('.main-app-title')).toBeNull()
    expect(container.querySelector('.main-tag-list')).toBeNull()
    expect(container.querySelector('.main-topbar .main-search')).not.toBeNull()
    expect(container.querySelector('.main-topbar .main-search')?.classList.contains('is-expanded')).toBe(false)
    expect(container.querySelector('.main-reading-meta .main-edit-title')).not.toBeNull()
    expect(container.querySelector('.main-reading-meta')?.firstElementChild).toBe(container.querySelector('.main-edit-title'))
    expect(container.querySelector('.main-memo-row time')).not.toBeNull()
    await act(async () => typeInto(container.querySelector('.main-search input') as HTMLInputElement, '三码'))
    expect(container.querySelector('.main-topbar .main-search')?.classList.contains('is-expanded')).toBe(true)
    expect(container.querySelectorAll('.main-memo-row')).toHaveLength(1)
    expect((container.querySelector('.main-edit-body') as HTMLTextAreaElement).value).toContain('三码校验')
    await act(async () => (tabs[2] as HTMLButtonElement).click())
    expect(container.querySelector('.plan-overview')).not.toBeNull()
    expect(container.querySelector('.main-sidebar')).toBeNull()
    expect(container.querySelector('.main-search input')?.getAttribute('aria-label')).toBe('搜索 Plan')
    expect(container.querySelector('.main-topbar .main-search')?.classList.contains('is-expanded')).toBe(false)
  })

  it('opens Return as a page and keeps capture and return navigation in the main window', async () => {
    await act(async () => root.render(<MainInterface />))
    await act(async () => typeInto(container.querySelector<HTMLInputElement>('.main-search input')!, '个人'))
    const door = container.querySelector<HTMLButtonElement>('.main-return-trigger')!
    await act(async () => door.click())
    expect(door.getAttribute('aria-pressed')).toBe('true')
    expect(container.querySelectorAll('.main-topbar')).toHaveLength(1)
    expect(container.querySelector('.return-page')).not.toBeNull()
    expect(container.querySelector('.main-search')).toBeNull()
    expect(container.querySelector('.main-section-switch [aria-current="page"]')).toBeNull()
    expect(container.querySelector('[role="dialog"]')).toBeNull()

    await act(async () => container.querySelector<HTMLButtonElement>('.return-page-header .return-primary')!.click())
    await act(async () => typeInto(container.querySelector<HTMLTextAreaElement>('#return-capture-text')!, '刚刚有一点失落。'))
    await act(async () => container.querySelector<HTMLButtonElement>('.return-capture-footer [type="submit"]')!.click())
    expect(container.querySelector('.return-reflection.return-page')).not.toBeNull()
    await act(async () => [...container.querySelectorAll<HTMLButtonElement>('button')].find((button) => button.textContent === '看看留下的话 →')!.click())
    expect(container.querySelector('.return-sentence')?.textContent).toBe('刚刚有一点失落。')
    expect(invokeMock.mock.calls.some(([command]) => command === 'open_return_window' || command === 'hide_window')).toBe(false)

    await act(async () => door.click())
    expect(container.querySelector('.return-page')).toBeNull()
    expect(container.querySelector<HTMLInputElement>('.main-search input')?.value).toBe('个人')
    expect(container.querySelectorAll('.main-memo-row')).toHaveLength(1)
  })

  it('retains a Return capture draft when switching to another page', async () => {
    await act(async () => root.render(<MainInterface initialPage="return" />))
    await act(async () => container.querySelector<HTMLButtonElement>('.return-page-header .return-primary')!.click())
    await act(async () => typeInto(container.querySelector<HTMLTextAreaElement>('#return-capture-text')!, '这句先放着。'))
    await act(async () => container.querySelectorAll<HTMLButtonElement>('.main-section-switch button')[1].click())
    expect(container.querySelector('.todo-workspace')).not.toBeNull()
    await act(async () => container.querySelector<HTMLButtonElement>('.main-return-trigger')!.click())
    await act(async () => container.querySelector<HTMLButtonElement>('.return-page-header .return-primary')!.click())
    expect(container.querySelector<HTMLTextAreaElement>('#return-capture-text')?.value).toBe('这句先放着。')
  })

  it('opens the embedded Return page on a native request from the tray capture', async () => {
    Object.defineProperty(window, '__TAURI_INTERNALS__', { configurable: true, value: {} })
    vi.spyOn(settings, 'getSavedMemos').mockResolvedValue([])
    vi.spyOn(recordStore, 'getMemoConflicts').mockResolvedValue([])
    vi.spyOn(returnStore, 'getReturnEntries').mockResolvedValue([])
    await act(async () => root.render(<MainInterface />))
    const onOpen = listenMock.mock.calls.find(([event]) => event === 'memos_open_return')![1] as () => void
    await act(async () => onOpen())
    expect(container.querySelector('.return-reflection.return-page')).not.toBeNull()
    expect(container.querySelector('.main-return-trigger')?.getAttribute('aria-pressed')).toBe('true')
    expect(invokeMock.mock.calls.some(([command]) => command === 'open_return_window')).toBe(false)
  })

  it.each([
    ['Return', '.main-return-trigger', '.return-reflection.return-page'],
    ['records', '.main-record-tools-trigger', '.record-tools-page'],
  ])('protects unsaved settings when navigating to %s', async (_name, entry, page) => {
    await act(async () => root.render(<MainInterface />))
    await act(async () => container.querySelector<HTMLButtonElement>('.main-settings-trigger')!.click())
    await act(async () => typeInto(container.querySelector<HTMLInputElement>('#settings-token')!, 'draft-token'))
    await act(async () => container.querySelector<HTMLButtonElement>(entry)!.click())
    expect(container.querySelector('[role="alertdialog"]')?.textContent).toContain('设置尚未保存')
    await act(async () => container.querySelector<HTMLButtonElement>('.delete-confirm-actions button')!.click())
    expect(container.querySelector<HTMLInputElement>('#settings-token')?.value).toBe('draft-token')
    expect(container.querySelector(page)).toBeNull()
    await act(async () => container.querySelector<HTMLButtonElement>(entry)!.click())
    await act(async () => container.querySelector<HTMLButtonElement>('.delete-confirm-actions .is-destructive')!.click())
    expect(container.querySelector(page)).not.toBeNull()
    expect(container.querySelector('.main-settings')).toBeNull()
  })

  it('opens settings from the global top-left entry and saves settings for the floating window', async () => {
    await act(async () => root.render(<MainInterface />))
    const trigger = container.querySelector('.main-settings-trigger') as HTMLButtonElement
    expect(trigger?.getAttribute('aria-label')).toBe('设置')
    await act(async () => trigger.click())

    expect(container.querySelector('.main-settings')).not.toBeNull()
    expect(container.querySelector('.main-topbar .main-search')).toBeNull()
    expect([...container.querySelectorAll('.main-settings-nav button')].map((button) => button.textContent)).toContain('发布说明')
    const autostart = container.querySelector('button[aria-label="登录时自动启动"]') as HTMLButtonElement
    expect(autostart.getAttribute('aria-checked')).toBe('false')
    await act(async () => autostart.click())
    expect(invokeMock).toHaveBeenCalledWith('set_autostart_enabled', { enabled: true })
    expect(autostart.getAttribute('aria-checked')).toBe('true')
    const token = container.querySelector('#settings-token') as HTMLInputElement
    await act(async () => typeInto(token, 'ghp_test'))
    await act(async () => (container.querySelector('button[aria-label="始终置顶"]') as HTMLButtonElement).click())
    expect(invokeMock).toHaveBeenCalledWith('set_always_on_top', { alwaysOnTop: false })
    expect(localStorage.getItem('memos_always_on_top')).toBe('false')

    await act(async () => container.querySelector('.main-settings-form')?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })))
    expect(JSON.parse(localStorage.getItem('memos_settings') || '{}').token).toBe('ghp_test')
    expect(container.querySelector('.main-toast')?.textContent).toBe('常规设置已保存')

    await act(async () => (container.querySelector('.main-settings-nav button.is-about') as HTMLButtonElement).click())
    expect(container.querySelector('.main-settings-about')?.textContent).toContain('Memos Quick Capture')
    expect(container.querySelector('.main-settings-about')?.textContent).toContain('0.1.0')
    expect(container.querySelector('.main-settings-about')?.textContent).toContain('2.11.6')
    await act(async () => (container.querySelector('.main-settings-nav button') as HTMLButtonElement).click())
    expect((container.querySelector('#settings-token') as HTMLInputElement).value).toBe('ghp_test')

    await act(async () => (container.querySelectorAll('.main-section-switch button')[1] as HTMLButtonElement).click())
    expect(container.querySelector('.main-settings')).toBeNull()
    expect(container.querySelectorAll('.todo-day')).toHaveLength(7)
  })

  it('drags the window from the blank top bar and resizes the sidebar', async () => {
    await act(async () => root.render(<MainInterface />))
    await act(async () => container.querySelector('.main-topbar')?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 })))
    expect(invokeMock).toHaveBeenCalledWith('start_drag')
    const resize = container.querySelector('.main-sidebar-resize') as HTMLElement
    await act(async () => resize.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0, clientX: 320 })))
    await act(async () => window.dispatchEvent(new MouseEvent('mousemove', { clientX: 400 })))
    expect((container.querySelector('.main-sidebar') as HTMLElement).style.width).toBe('400px')
    await act(async () => window.dispatchEvent(new MouseEvent('mouseup')))
    expect(localStorage.getItem('memos_main_sidebar_width')).toBe('400')
  })

  it('creates a Memo in the selected folder and focuses its title', async () => {
    localStorage.setItem('memos_folders_list', JSON.stringify(['随手记']))
    await act(async () => root.render(<MainInterface />))
    const createBtn = container.querySelector('.main-create-button') as HTMLButtonElement
    expect(createBtn.textContent).toBe('新增')
    expect(createBtn.disabled).toBe(false)

    const allBtn = [...container.querySelectorAll<HTMLButtonElement>('.main-folder-item')].find((b) => b.textContent?.startsWith('全部'))!
    await act(async () => allBtn.click())
    expect(createBtn.disabled).toBe(false)

    const folderBtn = [...container.querySelectorAll<HTMLButtonElement>('.main-folder-item')].find((b) => b.textContent?.includes('随手记'))!
    await act(async () => folderBtn.click())
    expect(createBtn.disabled).toBe(false)

    await act(async () => createBtn.click())
    expect(createBtn.textContent).toBe('新增')
    expect(container.querySelectorAll('.main-memo-row')).toHaveLength(1)
    expect(document.activeElement).toBe(container.querySelector('.main-edit-title'))
    expect((container.querySelector('.main-edit-title') as HTMLInputElement).value).toBe('')
    const saved = JSON.parse(localStorage.getItem('memos_saved_list') || '[]')
    expect(saved).toHaveLength(3)
    expect(saved[0].folder).toBe('随手记')
    expect(invokeMock).toHaveBeenCalledWith('save_local_memo', expect.objectContaining({ filename: saved[0].path }))
  })

  it('creates a Memo in the selected Memo’s folder from 全部 with the button or shortcut', async () => {
    localStorage.setItem('memos_folders_list', JSON.stringify(['读书', '工作']))
    const memos = JSON.parse(localStorage.getItem('memos_saved_list')!)
    memos[1].folder = '工作'
    localStorage.setItem('memos_saved_list', JSON.stringify(memos))
    await act(async () => root.render(<MainInterface />))

    const allButton = container.querySelector('.main-folder-all-wrap .main-folder-item')!
    expect(allButton.getAttribute('aria-current')).toBe('true')
    const selectedRow = container.querySelector<HTMLButtonElement>('.main-memo-row[data-memo-path="two.md"]')!
    await act(async () => selectedRow.click())
    expect(selectedRow.classList.contains('is-selected')).toBe(true)
    const createButton = container.querySelector<HTMLButtonElement>('.main-create-button')!
    expect(createButton.disabled).toBe(false)
    await act(async () => createButton.click())
    const saved = JSON.parse(localStorage.getItem('memos_saved_list')!)
    expect(saved).toHaveLength(3)
    expect(saved[0].folder).toBe('工作')
    expect(allButton.getAttribute('aria-current')).toBe('true')

    await act(async () => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'n', metaKey: true, bubbles: true })))
    const savedAfterShortcut = JSON.parse(localStorage.getItem('memos_saved_list')!)
    expect(savedAfterShortcut).toHaveLength(4)
    expect(savedAfterShortcut[0].folder).toBe('工作')
  })

  it('creates a Memo in the first folder from 全部 with no selected Memo', async () => {
    localStorage.setItem('memos_folders_list', JSON.stringify(['读书', '工作']))
    localStorage.setItem('memos_saved_list', JSON.stringify([]))
    await act(async () => root.render(<MainInterface />))

    expect(container.querySelector('.main-memo-row.is-selected')).toBeNull()
    const createButton = container.querySelector<HTMLButtonElement>('.main-create-button')!
    expect(createButton.disabled).toBe(false)
    await act(async () => createButton.click())

    const saved = JSON.parse(localStorage.getItem('memos_saved_list')!)
    expect(saved).toHaveLength(1)
    expect(saved[0].folder).toBe('读书')
    expect(container.querySelectorAll('.main-memo-row')).toHaveLength(1)
  })

  it('counts normalized empty folders as 未分类 and creates unfoldered Memos in both panes', async () => {
    const memos = JSON.parse(localStorage.getItem('memos_saved_list')!)
    localStorage.setItem('memos_folders_list', JSON.stringify(['读书']))
    localStorage.setItem('memos_saved_list', JSON.stringify([
      ...memos,
      { ...memos[0], id: 'empty', path: 'empty.md', folder: ' / . / ', body: '空路径\n正文' },
      { ...memos[1], id: 'filed', path: 'filed.md', folder: '读书', body: '读书笔记\n正文' },
    ]))
    await act(async () => root.render(<MainInterface />))

    const uncategorized = [...container.querySelectorAll<HTMLButtonElement>('.main-folder-item')]
      .find((button) => button.querySelector('.main-folder-name')?.textContent === '未分类')!
    expect(uncategorized.querySelector('.main-folder-count')?.textContent).toBe('3')
    await act(async () => uncategorized.click())
    expect([...container.querySelectorAll('.main-memo-row strong')].map((row) => row.textContent).sort())
      .toEqual(['个人想法', '会议记录', '空路径'])

    const createButton = container.querySelector<HTMLButtonElement>('.main-create-button')!
    expect(createButton.disabled).toBe(false)
    await act(async () => createButton.click())
    expect(uncategorized.getAttribute('aria-current')).toBe('true')
    expect(uncategorized.querySelector('.main-folder-count')?.textContent).toBe('4')
    expect(container.querySelectorAll('.main-memo-row')).toHaveLength(4)
    const afterCreate = JSON.parse(localStorage.getItem('memos_saved_list')!)
    expect(afterCreate).toHaveLength(5)
    expect(afterCreate[0]).not.toHaveProperty('folder')

    await act(async () => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'n', metaKey: true, shiftKey: true })))
    const afterSidePaneCreate = JSON.parse(localStorage.getItem('memos_saved_list')!)
    expect(afterSidePaneCreate).toHaveLength(6)
    expect(afterSidePaneCreate[0].id).not.toBe(afterCreate[0].id)
    expect(afterSidePaneCreate[0]).not.toHaveProperty('folder')
    expect(container.querySelector('.memo-side-pane')).toBeTruthy()
  })

  it('deletes a Memo through an in-app confirmation without a browser confirm dialog', async () => {
    const browserConfirm = vi.spyOn(window, 'confirm').mockImplementation(() => { throw new Error('Browser confirm unavailable') })
    try {
      await act(async () => root.render(<MainInterface />))
      await act(async () => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'd', metaKey: true, bubbles: true })))
      expect(container.querySelector('[role="alertdialog"][aria-modal="true"]')?.textContent).toContain('删除这条 Memo')
      expect(container.querySelector('[role="alertdialog"]')?.textContent).toContain('本地 Markdown 文件将被删除')
      expect(browserConfirm).not.toHaveBeenCalled()
      await act(async () => (container.querySelector('.delete-confirm-actions button') as HTMLButtonElement).click())
      expect(container.querySelectorAll('.main-memo-row')).toHaveLength(2)

      await act(async () => typeInto(container.querySelector('.main-edit-body') as HTMLTextAreaElement, '删除前的编辑'))
      await act(async () => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'd', metaKey: true, bubbles: true })))
      await act(async () => (container.querySelector('.delete-confirm-actions .is-destructive') as HTMLButtonElement).click())
      expect(container.querySelectorAll('.main-memo-row')).toHaveLength(1)
      expect(invokeMock).toHaveBeenCalledWith('delete_local_memo', { dir: '~/Documents/Memos', filename: 'one.md' })
      expect(JSON.parse(localStorage.getItem('memos_saved_list') || '[]').map((memo: { path: string }) => memo.path)).toEqual(['two.md'])
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 550)) })
      expect(JSON.parse(localStorage.getItem('memos_saved_list') || '[]').map((memo: { path: string }) => memo.path)).toEqual(['two.md'])
      expect(browserConfirm).not.toHaveBeenCalled()
    } finally {
      browserConfirm.mockRestore()
    }
  })

  it('keeps the Memo when deleting its local Markdown file fails', async () => {
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'delete_local_memo') throw new Error('File is locked')
      return '/tmp/memo.md'
    })
    await act(async () => root.render(<MainInterface />))
    await act(async () => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'd', metaKey: true, bubbles: true })))
    await act(async () => (container.querySelector('.delete-confirm-actions .is-destructive') as HTMLButtonElement).click())

    expect(container.querySelectorAll('.main-memo-row')).toHaveLength(2)
    expect(JSON.parse(localStorage.getItem('memos_saved_list') || '[]')).toHaveLength(2)
    expect(container.querySelector('[role="alertdialog"]')).not.toBeNull()
    expect(container.querySelector('.main-toast')?.textContent).toBe('删除 Memo 失败')
  })

  it('opens a sidebar right-click menu and confirms deletion of that Memo', async () => {
    await act(async () => root.render(<MainInterface />))
    const secondRow = container.querySelectorAll('.main-memo-row')[1] as HTMLButtonElement
    const rightClick = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 120, clientY: 250 })
    await act(async () => secondRow.dispatchEvent(rightClick))
    expect(rightClick.defaultPrevented).toBe(true)
    const findDeleteMenuItem = () =>
      [...container.querySelectorAll<HTMLButtonElement>('[role="menu"] [role="menuitem"]')].find((b) => b.textContent?.includes('删除 Memo'))!
    expect(findDeleteMenuItem()?.textContent).toContain('删除 Memo')
    expect((container.querySelector('.main-edit-title') as HTMLInputElement).value).toBe('会议记录')

    await act(async () => findDeleteMenuItem().click())
    expect(container.querySelector('[role="menu"]')).toBeNull()
    expect(container.querySelector('[role="alertdialog"]')?.textContent).toContain('个人想法')
    await act(async () => (container.querySelector('.delete-confirm-actions button') as HTMLButtonElement).click())
    expect(container.querySelector('[role="alertdialog"]')).toBeNull()
    expect(container.querySelectorAll('.main-memo-row')).toHaveLength(2)

    await act(async () => secondRow.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 120, clientY: 250 })))
    await act(async () => findDeleteMenuItem().click())
    await act(async () => (container.querySelector('.delete-confirm-actions .is-destructive') as HTMLButtonElement).click())
    expect(JSON.parse(localStorage.getItem('memos_saved_list') || '[]').map((memo: { path: string }) => memo.path)).toEqual(['one.md'])
    expect((container.querySelector('.main-edit-title') as HTMLInputElement).value).toBe('会议记录')
  })

  it('deletes a Plan through the same in-app confirmation', async () => {
    const browserConfirm = vi.spyOn(window, 'confirm').mockImplementation(() => { throw new Error('Browser confirm unavailable') })
    localStorage.setItem('memos_plan_items', JSON.stringify([{
      id: 'plan-1', title: '看电影', note: '', companion: 'undecided', completed: false,
      reflection: '', photoIds: [], createdAt: '2026-09-29T00:00:00Z', updatedAt: '2026-09-29T00:00:00Z',
    }]))
    try {
      await act(async () => root.render(<MainInterface />))
      await act(async () => (container.querySelectorAll('.main-section-switch button')[2] as HTMLButtonElement).click())
      await act(async () => (container.querySelector('.plan-wanted-item') as HTMLButtonElement).click())
      await act(async () => (container.querySelector('.plan-inline-actions button:first-child') as HTMLButtonElement).click())
      await act(async () => (container.querySelector('.plan-delete') as HTMLButtonElement).click())
      expect(container.querySelector('.delete-confirm-dialog')?.textContent).toContain('看电影')
      await act(async () => (container.querySelector('.delete-confirm-actions .is-destructive') as HTMLButtonElement).click())
      expect(JSON.parse(localStorage.getItem('memos_plan_items') || '[]')).toHaveLength(0)
      expect(browserConfirm).not.toHaveBeenCalled()
    } finally {
      browserConfirm.mockRestore()
    }
  })

  it('edits the selected memo directly and autosaves local Markdown', async () => {
    await act(async () => root.render(<MainInterface />))
    await act(async () => typeInto(container.querySelector('.main-edit-title') as HTMLInputElement, '需求讨论'))
    await act(async () => typeInto(container.querySelector('.main-edit-body') as HTMLTextAreaElement, '讨论三码校验\n补充上传日志'))
    expect((container.querySelector('.main-edit-body') as HTMLTextAreaElement).value).toContain('补充上传日志')
    expect(JSON.parse(localStorage.getItem('memos_saved_list') || '[]')[0].body).toContain('需求讨论')
    expect(JSON.parse(localStorage.getItem('memos_saved_list') || '[]')[0].body).toContain('补充上传日志')
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 550)) })
    expect(invokeMock).toHaveBeenCalledWith('save_local_memo', expect.objectContaining({ filename: 'one.md' }))
  })

  it('coalesces rapid memo edits and prevents stale refresh from overwriting active typing', async () => {
    await act(async () => root.render(<MainInterface />))
    const bodyInput = container.querySelector('.main-edit-body') as HTMLTextAreaElement
    await act(async () => {
      typeInto(bodyInput, '第一次编辑')
      typeInto(bodyInput, '第二次快速编辑')
      typeInto(bodyInput, '第三次连续输入完成')
    })
    await act(async () => {
      window.dispatchEvent(new Event('memos_local_record_changed'))
    })
    expect((container.querySelector('.main-edit-body') as HTMLTextAreaElement).value).toBe('第三次连续输入完成')
    expect(JSON.parse(localStorage.getItem('memos_saved_list') || '[]')[0].body).toContain('第三次连续输入完成')
  })

  it('shows only the Todo week calendar and persists task actions', async () => {
    const now = new Date()
    const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`
    localStorage.setItem('memos_todo_items', JSON.stringify([
      { id: 'pending', text: '准备周会材料', date: today, completed: false, createdAt: now.toISOString(), updatedAt: now.toISOString() },
      { id: 'today', text: '提交周报', date: today, completed: false, createdAt: now.toISOString(), updatedAt: now.toISOString() },
    ]))
    await act(async () => root.render(<MainInterface />))
    await act(async () => (container.querySelectorAll('.main-section-switch button')[1] as HTMLButtonElement).click())

    expect(container.querySelectorAll('.todo-day')).toHaveLength(7)
    expect(container.querySelectorAll('.todo-weekdays span')).toHaveLength(7)
    expect(container.querySelector('.todo-calendar-heading strong')?.textContent).toMatch(/^\d{4}年\d{1,2}月$/)
    expect(container.querySelector('.todo-view-switch')).toBeNull()
    expect(container.querySelector('.todo-sidebar')).toBeNull()
    expect(container.querySelector('.main-sidebar-resize')).toBeNull()
    expect(container.querySelector('.todo-inbox')).toBeNull()
    expect(container.querySelector('.todo-day.is-today .todo-task-text')?.textContent).toBe('准备周会材料')
    expect(container.querySelector('.todo-day.is-today .todo-task textarea')).toBeNull()
    expect((container.querySelector('.todo-day.is-today')?.lastElementChild as HTMLElement).classList.contains('todo-day-create')).toBe(true)
    expect(container.querySelector('.todo-task-check')).toBeNull()
    expect(container.querySelector('.todo-task-status')).toBeNull()
    expect(container.querySelector('.todo-task-delete')).toBeNull()
    expect(container.querySelector('.todo-task-edit')).toBeNull()
    expect(container.querySelector('.main-search input')?.getAttribute('aria-label')).toBe('搜索 Todo')

    await act(async () => (container.querySelector('.todo-day.is-today .todo-task-text') as HTMLButtonElement).click())
    expect(container.querySelector('[role="dialog"] #todo-editor-title')?.textContent).toBe('编辑 Todo')
    const editInput = container.querySelector('.todo-editor textarea') as HTMLTextAreaElement
    expect(document.activeElement).toBe(editInput)
    await act(async () => typeInto(editInput, '准备周会资料\n发给团队'))
    await act(async () => (container.querySelector('.todo-editor-save') as HTMLButtonElement).click())
    expect(container.querySelector('[role="dialog"]')).toBeNull()
    expect(container.querySelector('.todo-day.is-today .todo-task-text')?.textContent).toBe('准备周会资料\n发给团队')
    expect(JSON.parse(localStorage.getItem('memos_todo_items') || '[]').find((item: { id: string }) => item.id === 'pending').text).toBe('准备周会资料\n发给团队')

    const target = [...container.querySelectorAll<HTMLElement>('.todo-day[data-date]')].find((day) => day.dataset.date !== today) as HTMLElement
    const targetDate = target.dataset.date
    const transfer = { setData: vi.fn(), getData: () => 'pending', effectAllowed: 'move', dropEffect: 'move' }
    const dragStart = new Event('dragstart', { bubbles: true, cancelable: true })
    Object.defineProperty(dragStart, 'dataTransfer', { value: transfer })
    const drop = new Event('drop', { bubbles: true, cancelable: true })
    Object.defineProperty(drop, 'dataTransfer', { value: transfer })
    await act(async () => (container.querySelector('.todo-day.is-today .todo-task-text') as HTMLElement).dispatchEvent(dragStart))
    await act(async () => target.dispatchEvent(drop))
    expect(JSON.parse(localStorage.getItem('memos_todo_items') || '[]').find((item: { id: string }) => item.id === 'pending').date).toBe(targetDate)

    await act(async () => (target.querySelector('.todo-day-create') as HTMLButtonElement).click())
    expect(container.querySelector('[role="dialog"] #todo-editor-title')?.textContent).toBe('新建 Todo')
    const dayDraft = container.querySelector('.todo-editor textarea') as HTMLTextAreaElement
    expect(document.activeElement).toBe(dayDraft)
    expect(container.querySelector('.todo-editor-date')?.textContent).toContain(`${new Date(`${targetDate}T12:00:00`).getMonth() + 1}月${new Date(`${targetDate}T12:00:00`).getDate()}日`)
    await act(async () => typeInto(dayDraft, '当天的任务'))
    await act(async () => (container.querySelector('.todo-editor-save') as HTMLButtonElement).click())
    expect(JSON.parse(localStorage.getItem('memos_todo_items') || '[]').some((item: { text: string; date: string }) => item.text === '当天的任务' && item.date === targetDate)).toBe(true)
    expect((target.lastElementChild as HTMLElement).classList.contains('todo-day-create')).toBe(true)

    // Drag item onto another item in a different date
    const todayTask = container.querySelector('.todo-day.is-today .todo-task') as HTMLElement
    const targetTask = target.querySelector('.todo-task') as HTMLElement
    expect(todayTask).not.toBeNull()
    expect(targetTask).not.toBeNull()
    const taskTransfer = { setData: vi.fn(), getData: () => 'today', effectAllowed: 'move', dropEffect: 'move' }
    const taskDragStart = new Event('dragstart', { bubbles: true, cancelable: true })
    Object.defineProperty(taskDragStart, 'dataTransfer', { value: taskTransfer })
    const taskDrop = new Event('drop', { bubbles: true, cancelable: true })
    Object.defineProperty(taskDrop, 'dataTransfer', { value: taskTransfer })
    await act(async () => todayTask.dispatchEvent(taskDragStart))
    await act(async () => targetTask.dispatchEvent(taskDrop))
    expect(JSON.parse(localStorage.getItem('memos_todo_items') || '[]').find((item: { id: string }) => item.id === 'today').date).toBe(targetDate)
  })

  it('changes each Todo status and confirms deletion from its context menu', async () => {
    const now = new Date()
    const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`
    const timestamp = now.toISOString()
    localStorage.setItem('memos_todo_items', JSON.stringify([
      { id: 'first', text: '第一项', date: today, completed: false, createdAt: timestamp, updatedAt: timestamp },
      { id: 'second', text: '第二项', date: today, completed: true, createdAt: timestamp, updatedAt: timestamp },
    ]))
    await act(async () => root.render(<MainInterface />))
    await act(async () => (container.querySelectorAll('.main-section-switch button')[1] as HTMLButtonElement).click())

    const openMenu = async (text: string) => {
      const row = [...container.querySelectorAll<HTMLElement>('.todo-task')]
        .find((task) => task.textContent === text)!
      await act(async () => row.dispatchEvent(new MouseEvent('contextmenu', {
        bubbles: true, cancelable: true, clientX: 50, clientY: 50,
      })))
    }

    await openMenu('第一项')
    expect(container.querySelector('.todo-context-menu [role="menuitem"]')?.textContent).toBe('标记为已完成')
    await act(async () => (container.querySelector('.todo-context-menu [role="menuitem"]') as HTMLButtonElement).click())
    expect(JSON.parse(localStorage.getItem('memos_todo_items') || '[]').find((item: { id: string }) => item.id === 'first').completed).toBe(true)
    expect([...container.querySelectorAll('.todo-task')].find((row) => row.textContent === '第一项')?.classList.contains('is-complete')).toBe(true)

    await openMenu('第二项')
    expect(container.querySelector('.todo-context-menu [role="menuitem"]')?.textContent).toBe('标记为未完成')
    await act(async () => (container.querySelector('.todo-context-menu [role="menuitem"]') as HTMLButtonElement).click())
    expect(JSON.parse(localStorage.getItem('memos_todo_items') || '[]').find((item: { id: string }) => item.id === 'second').completed).toBe(false)

    await openMenu('第一项')
    await act(async () => (container.querySelector('.todo-context-menu .is-destructive') as HTMLButtonElement).click())
    expect(container.querySelector('[role="alertdialog"]')?.textContent).toContain('第一项')
    await act(async () => (container.querySelector('.delete-confirm-actions button') as HTMLButtonElement).click())
    expect(JSON.parse(localStorage.getItem('memos_todo_items') || '[]')).toHaveLength(2)

    await openMenu('第一项')
    await act(async () => (container.querySelector('.todo-context-menu .is-destructive') as HTMLButtonElement).click())
    await act(async () => (container.querySelector('.delete-confirm-actions .is-destructive') as HTMLButtonElement).click())
    expect(JSON.parse(localStorage.getItem('memos_todo_items') || '[]').map((item: { id: string }) => item.id)).toEqual(['second'])
    expect([...container.querySelectorAll('.todo-task')].map((row) => row.textContent)).toEqual(['第二项'])
  })

  it('moves completed tasks between dates without changing unfinished task order', async () => {
    await act(async () => root.render(<MainInterface />))
    await act(async () => (container.querySelectorAll('.main-section-switch button')[1] as HTMLButtonElement).click())
    const days = container.querySelectorAll<HTMLElement>('.todo-day')
    const sourceDate = days[0].dataset.date
    const targetDate = days[1].dataset.date
    const now = new Date().toISOString()
    localStorage.setItem('memos_todo_items', JSON.stringify([
      { id: 'done-source', text: '已经完成', date: sourceDate, completed: true, sortOrder: 2, createdAt: now, updatedAt: now },
      { id: 'open-target', text: '还未完成', date: targetDate, completed: false, sortOrder: -3, createdAt: now, updatedAt: now },
      { id: 'done-target', text: '目标已完成', date: targetDate, completed: true, sortOrder: 4, createdAt: now, updatedAt: now },
    ]))
    await act(async () => window.dispatchEvent(new Event('storage')))
    const transfer = { setData: vi.fn(), getData: () => 'done-source' }
    const start = new Event('dragstart', { bubbles: true, cancelable: true })
    Object.defineProperty(start, 'dataTransfer', { value: transfer })
    const drop = new Event('drop', { bubbles: true, cancelable: true })
    Object.defineProperty(drop, 'dataTransfer', { value: transfer })
    await act(async () => days[0].querySelector('.todo-task-text')!.dispatchEvent(start))
    await act(async () => days[1].querySelector('.todo-task.is-complete')!.dispatchEvent(drop))
    const stored = JSON.parse(localStorage.getItem('memos_todo_items') || '[]')
    expect(stored.find((item: { id: string }) => item.id === 'done-source')).toMatchObject({ date: targetDate, completed: true, sortOrder: 0 })
    expect(stored.find((item: { id: string }) => item.id === 'open-target').sortOrder).toBe(-3)
    expect(stored.find((item: { id: string }) => item.id === 'done-target').sortOrder).toBe(1)
    expect(days[0].querySelector('.todo-task')).toBeNull()
    expect(days[1].querySelectorAll('.todo-task')).toHaveLength(3)
    expect(container.querySelector('[role="dialog"]')).toBeNull()
  })

  it('sets Todo completion in the create and edit dialogs and discards cancelled changes', async () => {
    await act(async () => root.render(<MainInterface />))
    await act(async () => (container.querySelectorAll('.main-section-switch button')[1] as HTMLButtonElement).click())
    await act(async () => (container.querySelector('.todo-day.is-today .todo-day-create') as HTMLButtonElement).click())
    const dialog = container.querySelector('.todo-editor') as HTMLElement
    const status = dialog.querySelector('.todo-editor-status') as HTMLButtonElement
    expect(status.textContent).toBe('未完成')
    expect(status.getAttribute('aria-pressed')).toBe('false')
    await act(async () => typeInto(dialog.querySelector('textarea') as HTMLTextAreaElement, '检查完成状态'))
    await act(async () => status.click())
    expect(status.textContent).toContain('已完成')
    expect(status.getAttribute('aria-pressed')).toBe('true')
    await act(async () => (dialog.querySelector('.todo-editor-save') as HTMLButtonElement).click())

    const saved = JSON.parse(localStorage.getItem('memos_todo_items') || '[]')
    expect(saved).toHaveLength(1)
    expect(saved[0].completed).toBe(true)
    expect(container.querySelector('.todo-day.is-today .todo-task')?.classList.contains('is-complete')).toBe(true)

    await act(async () => (container.querySelector('.todo-day.is-today .todo-task-text') as HTMLButtonElement).click())
    const editDialog = container.querySelector('.todo-editor') as HTMLElement
    expect((editDialog.querySelector('.todo-editor-status') as HTMLButtonElement).getAttribute('aria-pressed')).toBe('true')
    await act(async () => (editDialog.querySelector('.todo-editor-status') as HTMLButtonElement).click())
    await act(async () => (editDialog.querySelector('.todo-editor-cancel') as HTMLButtonElement).click())
    expect(JSON.parse(localStorage.getItem('memos_todo_items') || '[]')[0].completed).toBe(true)

    await act(async () => (container.querySelector('.todo-day.is-today .todo-task-text') as HTMLButtonElement).click())
    await act(async () => (container.querySelector('.todo-editor-status') as HTMLButtonElement).click())
    await act(async () => (container.querySelector('.todo-editor-save') as HTMLButtonElement).click())
    expect(JSON.parse(localStorage.getItem('memos_todo_items') || '[]')[0].completed).toBe(false)
    expect(container.querySelector('.todo-day.is-today .todo-task')?.classList.contains('is-complete')).toBe(false)
  })

  it('saves Todo with Enter while preserving Shift+Enter and IME composition', async () => {
    await act(async () => root.render(<MainInterface />))
    await act(async () => (container.querySelectorAll('.main-section-switch button')[1] as HTMLButtonElement).click())
    await act(async () => (container.querySelector('.todo-day.is-today .todo-day-create') as HTMLButtonElement).click())
    const input = container.querySelector('.todo-editor-text') as HTMLTextAreaElement
    await act(async () => typeInto(input, '买咖啡豆'))

    await act(async () => input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', shiftKey: true, bubbles: true, cancelable: true })))
    expect(container.querySelector('.todo-editor')).not.toBeNull()

    const composing = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
    Object.defineProperty(composing, 'isComposing', { value: true })
    await act(async () => input.dispatchEvent(composing))
    expect(container.querySelector('.todo-editor')).not.toBeNull()

    await act(async () => input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })))
    expect(container.querySelector('.todo-editor')).toBeNull()
    expect(JSON.parse(localStorage.getItem('memos_todo_items') || '[]')).toEqual([
      expect.objectContaining({ text: '买咖啡豆', completed: false }),
    ])
  })

  it('chooses Todo dates from the Chinese calendar and closes it with Escape', async () => {
    await act(async () => root.render(<MainInterface />))
    await act(async () => (container.querySelectorAll('.main-section-switch button')[1] as HTMLButtonElement).click())
    await act(async () => (container.querySelector('.todo-day.is-today .todo-day-create') as HTMLButtonElement).click())
    const dialog = container.querySelector('.todo-editor') as HTMLElement
    const dateButton = dialog.querySelector('.todo-editor-date .date-picker-trigger') as HTMLButtonElement
    const nextMonth = new Date(new Date().getFullYear(), new Date().getMonth() + 1, 15)
    const selectedDate = `${nextMonth.getFullYear()}-${String(nextMonth.getMonth() + 1).padStart(2, '0')}-15`

    await act(async () => dateButton.click())
    expect(dialog.querySelector('.date-picker-heading')?.textContent).toContain(`${new Date().getFullYear()}年${new Date().getMonth() + 1}月`)
    expect(dialog.querySelector('.date-picker-weekdays')?.textContent).toBe('一二三四五六日')
    await act(async () => (dialog.querySelector('button[aria-label="下个月"]') as HTMLButtonElement).click())
    expect(dialog.querySelector('.date-picker-heading')?.textContent).toContain(`${nextMonth.getFullYear()}年${nextMonth.getMonth() + 1}月`)
    await act(async () => dialog.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })))
    expect(dialog.querySelector('.date-picker-popover')).toBeNull()
    expect(container.querySelector('.todo-editor')).not.toBeNull()

    await act(async () => dateButton.click())
    await act(async () => (dialog.querySelector('button[aria-label="下个月"]') as HTMLButtonElement).click())
    await act(async () => (dialog.querySelector(`button[aria-label="${nextMonth.getFullYear()}年${nextMonth.getMonth() + 1}月15日"]`) as HTMLButtonElement).click())
    expect(dialog.querySelector('.date-picker-popover')).toBeNull()
    expect(dateButton.textContent).toContain(`${nextMonth.getMonth() + 1}月15日`)
    await act(async () => typeInto(dialog.querySelector('textarea') as HTMLTextAreaElement, '指定日期任务'))
    await act(async () => (dialog.querySelector('.todo-editor-save') as HTMLButtonElement).click())
    expect(JSON.parse(localStorage.getItem('memos_todo_items') || '[]')[0].date).toBe(selectedDate)
  })

  it('switches between edit, Markdown preview and split modes while preserving content and syncing scroll', async () => {
    localStorage.setItem('memos_saved_list', JSON.stringify([
      {
        id: 'md-memo',
        path: 'md.md',
        body: [
          '技术方案记录',
          '## 核心要点',
          '> 引用说明',
          '- 列表第一项',
          '[文档链接](https://example.com)',
          '| 模块 | 状态 |',
          '| :--- | :--- |',
          '| 预览 | 已就绪 |',
          '```ts',
          'const ready = true',
          '```',
        ].join('\n'),
        tags: [],
        savedAt: '2026-09-23T14:28:00Z',
      },
    ]))
    await act(async () => root.render(<MainInterface />))
    await act(async () => typeInto(container.querySelector('.main-edit-body') as HTMLTextAreaElement, [
      '## 核心要点',
      '> 引用说明',
      '- 列表第一项',
      '[文档链接](https://example.com)',
      '| 模块 | 状态 |',
      '| :--- | :--- |',
      '| 预览 | 已完成 |',
      '```ts',
      'const ready = true',
      '```',
    ].join('\n')))

    const modeButtons = container.querySelectorAll<HTMLButtonElement>('.main-reading-mode-switch button')
    await act(async () => modeButtons[0].click()) // 切换为预览
    expect(modeButtons[0].getAttribute('aria-label')).toBe('预览')
    const preview = container.querySelector('.main-markdown-preview')!
    expect(preview).not.toBeNull()
    expect(preview.querySelector('h2')?.textContent).toBe('核心要点')
    expect(preview.querySelector('blockquote')?.textContent).toContain('引用说明')
    expect(preview.querySelector('a')?.getAttribute('href')).toBe('https://example.com')
    expect(preview.querySelector('table')?.textContent).toContain('已完成')
    expect(preview.querySelector('.memo-tok-keyword')?.textContent).toBe('const')

    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="更多写作工具"]')!.click())
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="双栏预览"]')!.click()) // 分栏
    const editorScroll = container.querySelector<HTMLDivElement>('.main-reading-scroll.is-editor')!
    const previewScroll = container.querySelector<HTMLDivElement>('.main-reading-scroll.is-preview')!
    expect(editorScroll).not.toBeNull()
    expect(previewScroll).not.toBeNull()
    Object.defineProperty(editorScroll, 'scrollHeight', { configurable: true, value: 500 })
    Object.defineProperty(editorScroll, 'clientHeight', { configurable: true, value: 100 })
    Object.defineProperty(previewScroll, 'scrollHeight', { configurable: true, value: 900 })
    Object.defineProperty(previewScroll, 'clientHeight', { configurable: true, value: 100 })
    editorScroll.scrollTop = 200
    await act(async () => editorScroll.dispatchEvent(new Event('scroll', { bubbles: true })))
    expect(previewScroll.scrollTop).toBe(400)

    await act(async () => modeButtons[0].click()) // 切回编辑
    expect((container.querySelector('.main-edit-body') as HTMLTextAreaElement).value).toContain('已完成')
  })

  it('finds and replaces text in the current Memo with match counts and undo support', async () => {
    localStorage.setItem('memos_saved_list', JSON.stringify([
      {
        id: 'find-memo',
        path: 'find.md',
        body: '接口检查\n先检查本地日志，再检查远端同步状态',
        tags: [],
        savedAt: '2026-09-23T14:28:00Z',
      },
    ]))
    await act(async () => root.render(<MainInterface />))
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="更多写作工具"]')!.click())
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="文内查找与替换"]')!.click())
    const findInput = container.querySelector<HTMLInputElement>('[aria-label="在当前 Memo 中查找"]')!
    await act(async () => typeInto(findInput, '检查'))
    expect(container.querySelector('.main-doc-find-count')?.textContent).toBe('1 / 3')
    expect(container.querySelectorAll('.main-edit-highlight-layer .memo-hl-find')).toHaveLength(2)

    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="下一处匹配"]')!.click())
    expect(container.querySelector('.main-doc-find-count')?.textContent).toBe('2 / 3')

    const replaceInput = container.querySelector<HTMLInputElement>('[aria-label="替换为"]')!
    await act(async () => typeInto(replaceInput, '核对'))
    const replaceBtn = [...container.querySelectorAll<HTMLButtonElement>('.main-doc-find-row button')].find((b) => b.textContent === '替换')!
    await act(async () => replaceBtn.click())
    expect((container.querySelector('.main-edit-body') as HTMLTextAreaElement).value).toBe('先核对本地日志，再检查远端同步状态')
    expect(container.querySelector('.main-doc-find-count')?.textContent).toBe('2 / 2')

    const replaceAllBtn = [...container.querySelectorAll<HTMLButtonElement>('.main-doc-find-row button')].find((b) => b.textContent === '全部替换')!
    await act(async () => replaceAllBtn.click())
    expect((container.querySelector('.main-edit-title') as HTMLInputElement).value).toBe('接口核对')
    expect((container.querySelector('.main-edit-body') as HTMLTextAreaElement).value).toBe('先核对本地日志，再核对远端同步状态')
    expect(container.querySelector('.main-doc-find-count')?.textContent).toBe('0 / 0')

    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="撤销替换或编辑"]')!.click())
    expect((container.querySelector('.main-edit-body') as HTMLTextAreaElement).value).toBe('先核对本地日志，再检查远端同步状态')
  })

  it('pins Memos to the top of the list and switches sort field and direction', async () => {
    localStorage.setItem('memos_saved_list', JSON.stringify([
      { id: 'm1', path: 'm1.md', body: 'B 笔记\n内容 1', tags: [], savedAt: '2026-09-23T14:00:00Z', updatedAt: '2026-09-23T14:00:00Z' },
      { id: 'm2', path: 'm2.md', body: 'A 笔记\n内容 2', tags: [], savedAt: '2026-09-22T10:00:00Z', updatedAt: '2026-09-25T10:00:00Z' },
    ]))
    await act(async () => root.render(<MainInterface />))
    const rowTitles = () => [...container.querySelectorAll('.main-memo-row strong')].map((el) => el.textContent)
    expect(rowTitles()).toEqual(['B 笔记', 'A 笔记'])

    // Select second memo and pin it via list context menu
    const secondRow = container.querySelectorAll('.main-memo-row')[1] as HTMLButtonElement
    await act(async () => secondRow.click())
    await act(async () => {
      secondRow.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 100, clientY: 100 }))
    })
    await act(async () => [...container.querySelectorAll<HTMLButtonElement>('.main-memo-context-menu button')].find((b) => b.textContent?.includes('置顶 Memo'))!.click())
    expect(rowTitles()).toEqual(['置顶 · A 笔记', 'B 笔记'])
    expect(container.querySelector('.main-day-label')?.textContent).toBe('置顶')
    expect(JSON.parse(localStorage.getItem('memos_saved_list') || '[]').find((m: { id: string }) => m.id === 'm2').pinned).toBe(true)

    // Unpin via list context menu and sort by title ascending
    const pinnedRow = container.querySelectorAll('.main-memo-row')[0] as HTMLButtonElement
    await act(async () => {
      pinnedRow.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 100, clientY: 100 }))
    })
    await act(async () => [...container.querySelectorAll<HTMLButtonElement>('.main-memo-context-menu button')].find((b) => b.textContent?.includes('取消置顶 Memo'))!.click())
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Memo 排序方式"]')!.click())
    await act(async () => [...container.querySelectorAll<HTMLButtonElement>('[role="option"]')].find((opt) => opt.textContent?.includes('按标题 · 升序'))!.click())
    expect(rowTitles()).toEqual(['A 笔记', 'B 笔记'])
    expect(JSON.parse(localStorage.getItem('memos_sort_preference')!)).toEqual({ field: 'title', direction: 'asc' })
  })

  it('applies custom Memo font family and font size preferences to the reading pane', async () => {
    localStorage.setItem('memos_typography_preferences', JSON.stringify({ fontFamily: 'mono', fontSize: 18 }))
    await act(async () => root.render(<MainInterface />))
    const pane = container.querySelector<HTMLElement>('.main-reading-pane')!
    expect(pane.style.getPropertyValue('--memo-font-size')).toBe('18px')
    expect(pane.style.getPropertyValue('--memo-font-family')).toContain('monospace')

    localStorage.setItem('memos_typography_preferences', JSON.stringify({ uiFontFamily: 'LXGW WenKai', fontFamily: 'LXGW WenKai', fontSize: 16 }))
    await act(async () => { window.dispatchEvent(new Event('memos_typography_changed')) })
    expect(pane.style.getPropertyValue('--memo-font-size')).toBe('16px')
    expect(pane.style.getPropertyValue('--memo-font-family')).toContain('"LXGW WenKai"')
  })

  it('inserts local images into Memo body, renders them in Markdown preview, and preserves body when validation fails', async () => {
    vi.spyOn(planPhotos, 'saveMemoImage').mockImplementation(async (file: File) => {
      planPhotos.validateMemoImageFile(file)
      return 'photo-demo-1'
    })
    vi.spyOn(planPhotos, 'getPlanPhotoForDisplay').mockResolvedValue(
      new Blob([new Uint8Array([137, 80, 78, 71])], { type: 'image/png' }),
    )
    if (!URL.createObjectURL) {
      Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: vi.fn(() => 'blob:memo-photo-1') })
    } else {
      vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:memo-photo-1')
    }
    if (!URL.revokeObjectURL) {
      Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: vi.fn() })
    }

    await act(async () => root.render(<MainInterface />))
    const fileInput = container.querySelector<HTMLInputElement>('input[aria-label="选择要插入的本地图片"]')!
    const validFile = new File([new Uint8Array([1, 2, 3, 4])], '架构图.png', { type: 'image/png' })
    Object.defineProperty(fileInput, 'files', { configurable: true, value: [validFile] })
    await act(async () => fileInput.dispatchEvent(new Event('change', { bubbles: true })))

    const bodyEditor = container.querySelector<HTMLTextAreaElement>('.main-edit-body')!
    expect(bodyEditor.value).toContain('讨论三码校验\n![架构图](memo-photo://photo-demo-1)')
    const savedMemo = JSON.parse(localStorage.getItem('memos_saved_list') || '[]')[0]
    expect(savedMemo.photoIds).toEqual(['photo-demo-1'])

    // Reject oversized / unsupported image while preserving current body
    const invalidFile = new File([new Uint8Array([1, 2, 3])], '矢量图.svg', { type: 'image/svg+xml' })
    Object.defineProperty(fileInput, 'files', { configurable: true, value: [invalidFile] })
    await act(async () => fileInput.dispatchEvent(new Event('change', { bubbles: true })))
    expect(bodyEditor.value).toBe('讨论三码校验\n![架构图](memo-photo://photo-demo-1)')
    expect(container.querySelector('.main-toast')?.textContent).toContain('仅支持 PNG、JPEG、WebP、GIF 图片；正文内容已保留')

    // Switch to preview and verify image rendering
    const previewBtn = container.querySelectorAll<HTMLButtonElement>('.main-reading-mode-switch button')[0]
    await act(async () => previewBtn.click())
    const renderedImg = container.querySelector<HTMLImageElement>('img.memo-md-image[data-photo-id="photo-demo-1"]')
    expect(renderedImg).not.toBeNull()
    expect(renderedImg?.getAttribute('alt')).toBe('架构图')
    expect(renderedImg?.getAttribute('src')).toBe('blob:memo-photo-1')
  })

  it('toggles outline TOC, lists headings, and navigates', async () => {
    localStorage.setItem('memos_saved_list', JSON.stringify([
      { id: 'm-outline', path: 'm-outline.md', body: '长篇笔记\n# 第一节 背景\n正文描述\n## 细化方案\n步骤详解', tags: [], savedAt: '2026-10-01T10:00:00Z' },
    ]))
    await act(async () => root.render(<MainInterface />))

    expect(container.querySelector('button[aria-label="显示文章大纲"]')).toBeNull()
    const outline = container.querySelector('.main-memo-outline.is-ag-style')
    expect(outline).toBeTruthy()
    const headingItems = container.querySelectorAll<HTMLButtonElement>('.main-memo-outline-item')
    expect(headingItems).toHaveLength(2)
    expect(headingItems[0].textContent).toContain('第一节 背景')
    expect(headingItems[1].textContent).toContain('细化方案')
    expect(headingItems[0].classList.contains('is-active')).toBe(true)

    await act(async () => {
      headingItems[1].click()
    })
    expect(headingItems[1].classList.contains('is-active')).toBe(true)
  })

  it('formats Chinese copy and inserts markdown templates', async () => {
    localStorage.setItem('memos_saved_list', JSON.stringify([
      { id: 'm-format', path: 'm-format.md', body: '排版测试\n这是Memos客户端， 支持排版！   \n\n\n\n结尾', tags: [], savedAt: '2026-10-01T10:00:00Z' },
    ]))
    await act(async () => root.render(<MainInterface />))

    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="更多写作工具"]')!.click())
    const formatBtn = container.querySelector<HTMLButtonElement>('button[aria-label="一键排版"]')!
    expect(formatBtn).toBeTruthy()
    await act(async () => formatBtn.click())

    const textarea = container.querySelector<HTMLTextAreaElement>('.main-edit-body')!
    expect(textarea.value).toBe('这是 Memos 客户端，支持排版！\n\n结尾')

    // Insert template via submenu and verify redundant items are no longer in the tools menu
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="更多写作工具"]')!.click())
    const toolsMenu = container.querySelector('.main-tools-menu')!
    expect(toolsMenu.querySelector('[aria-label="正文字号"]')).toBeNull()
    expect(toolsMenu.querySelector('[aria-label="打字机模式"]')).toBeNull()
    expect(toolsMenu.querySelector('[aria-label="置顶 Memo"]')).toBeNull()
    expect(toolsMenu.querySelector('[aria-label="在访达中显示"]')).toBeNull()
    expect(toolsMenu.querySelector('[aria-label="在外部应用中打开"]')).toBeNull()
    expect(container.querySelector('button[aria-label="插入模板：任务清单"]')).toBeNull()

    const templateTrigger = container.querySelector<HTMLButtonElement>('button[aria-label="插入模板"]')!
    expect(templateTrigger).toBeTruthy()
    await act(async () => templateTrigger.click())
    const taskListOption = container.querySelector<HTMLButtonElement>('button[aria-label="插入模板：任务清单"]')!
    expect(taskListOption).toBeTruthy()
    await act(async () => taskListOption.click())

    expect(textarea.value).toContain('- [ ] 待办事项 1')
    expect(container.querySelector('.main-tools-menu')).toBeNull()
  })

  it('supports zen mode toggle and escape exit', async () => {
    await act(async () => root.render(<MainInterface />))

    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="更多写作工具"]')!.click())
    const zenBtn = container.querySelector<HTMLButtonElement>('button[aria-label="专注写作模式"]')!
    expect(zenBtn).toBeTruthy()
    expect(container.querySelector('.main-interface')?.classList.contains('is-zen-mode')).toBe(false)

    await act(async () => zenBtn.click())
    expect(container.querySelector('.main-interface')?.classList.contains('is-zen-mode')).toBe(true)
    expect(container.querySelector('.main-zen-bar')).toBeTruthy()

    // Press Escape to exit zen mode
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
    })
    expect(container.querySelector('.main-interface')?.classList.contains('is-zen-mode')).toBe(false)
  })

  it('supports redo and task checklist toggle in preview mode', async () => {
    localStorage.setItem('memos_saved_list', JSON.stringify([
      { id: 'm-tasks', path: 'm-tasks.md', body: '任务清单\n- [ ] 未完成任务\n- [x] 已完成任务', tags: [], savedAt: '2026-10-01T10:00:00Z' },
    ]))
    await act(async () => root.render(<MainInterface />))

    // Switch to preview mode
    const previewBtn = container.querySelectorAll<HTMLButtonElement>('.main-reading-mode-switch button')[0]
    await act(async () => previewBtn.click())

    const checkboxes = container.querySelectorAll<HTMLInputElement>('.memo-md-task-checkbox')
    expect(checkboxes).toHaveLength(2)
    expect(checkboxes[0].checked).toBe(false)

    // Toggle first task in preview
    await act(async () => checkboxes[0].click())

    // Switch back to edit mode and verify body updated
    const editBtn = container.querySelectorAll<HTMLButtonElement>('.main-reading-mode-switch button')[0]
    await act(async () => editBtn.click())
    const textarea = container.querySelector<HTMLTextAreaElement>('.main-edit-body')!
    expect(textarea.value).toBe('- [x] 未完成任务\n- [x] 已完成任务')

    // Undo change with ⌘Z
    await act(async () => {
      textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', metaKey: true, bubbles: true }))
    })
    expect(textarea.value).toBe('- [ ] 未完成任务\n- [x] 已完成任务')

    // Redo change with ⇧⌘Z
    await act(async () => {
      textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', metaKey: true, shiftKey: true, bubbles: true }))
    })
    expect(textarea.value).toBe('- [x] 未完成任务\n- [x] 已完成任务')
  })

  it('supports rich text copy, word count & reading time pill, and smart list continuation', async () => {
    localStorage.setItem('memos_saved_list', JSON.stringify([
      { id: 'm-stats', path: 'm-stats.md', body: '测试标题\n这是测试正文内容。\n- 第一项', tags: [], savedAt: '2026-10-01T10:00:00Z' },
    ]))
    await act(async () => root.render(<MainInterface />))

    // 1. Stat pill
    const statPill = container.querySelector('.main-reading-stat-pill')
    expect(statPill).toBeTruthy()
    expect(statPill?.textContent).toContain('字')
    expect(statPill?.textContent).toContain('分钟')

    // 2. Rich text copy from menu
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="更多写作工具"]')!.click())
    const richCopyBtn = container.querySelector<HTMLButtonElement>('button[aria-label="复制为富文本"]')!
    expect(richCopyBtn).toBeTruthy()
    await act(async () => richCopyBtn.click())
    expect(container.querySelector('.main-toast')?.textContent).toContain('已复制为富文本')

    // 3. Smart list continuation on Enter in textarea
    const textarea = container.querySelector<HTMLTextAreaElement>('.main-edit-body')!
    textarea.selectionStart = textarea.value.length
    textarea.selectionEnd = textarea.value.length
    await act(async () => {
      textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    })
    expect(textarea.value).toBe('这是测试正文内容。\n- 第一项\n- ')
  })

  it('supports typewriter mode, Finder & external app opening, and keyboard shortcuts', async () => {
    localStorage.setItem('memos_saved_list', JSON.stringify([
      { id: 'm-1', path: 'm-1.md', body: '笔记一\n内容一', tags: [], savedAt: '2026-10-02T10:00:00Z' },
      { id: 'm-2', path: 'm-2.md', body: '笔记二\n内容二', tags: [], savedAt: '2026-10-01T10:00:00Z' },
    ]))
    await act(async () => root.render(<MainInterface />))

    // 1. Toggle typewriter mode with Cmd+Alt+T
    expect(container.querySelector('.main-reading-content')?.classList.contains('is-typewriter')).toBe(false)
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 't', metaKey: true, altKey: true, bubbles: true }))
    })
    expect(container.querySelector('.main-reading-content')?.classList.contains('is-typewriter')).toBe(true)
    expect(localStorage.getItem('memos_typewriter_mode')).toBe('true')

    // 2. Open context menu and click Finder & External opening
    const firstRow = container.querySelector<HTMLButtonElement>('.main-memo-row')!
    await act(async () => {
      firstRow.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 100, clientY: 100 }))
    })
    const revealBtn = [...container.querySelectorAll<HTMLButtonElement>('.main-memo-context-menu button')].find((b) => b.textContent?.includes('在访达中显示'))!
    expect(revealBtn).toBeTruthy()
    await act(async () => revealBtn.click())
    expect(invokeMock).toHaveBeenCalledWith('reveal_local_memo', expect.objectContaining({ filename: 'm-1.md' }))

    // Open context menu again and click external
    await act(async () => {
      firstRow.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 100, clientY: 100 }))
    })
    const externalBtn = [...container.querySelectorAll<HTMLButtonElement>('.main-memo-context-menu button')].find((b) => b.textContent?.includes('在外部应用中打开'))!
    expect(externalBtn).toBeTruthy()
    await act(async () => externalBtn.click())
    expect(invokeMock).toHaveBeenCalledWith('open_local_memo_external', expect.objectContaining({ filename: 'm-1.md' }))

    // 3. Keyboard navigation with Option+Down and Option+Up (or Cmd+J)
    expect(container.querySelector('.main-edit-title')?.getAttribute('value')).toBe('笔记一')
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', altKey: true, bubbles: true }))
    })
    expect(container.querySelector('.main-edit-title')?.getAttribute('value')).toBe('笔记二')
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', altKey: true, bubbles: true }))
    })
    expect(container.querySelector('.main-edit-title')?.getAttribute('value')).toBe('笔记一')

    // 4. Reading mode shortcuts: Cmd+2 (split), Cmd+3 (preview), Cmd+1 (edit)
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: '2', metaKey: true, bubbles: true }))
    })
    expect(container.querySelector('.main-reading-body.is-split')).toBeTruthy()
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: '3', metaKey: true, bubbles: true }))
    })
    expect(container.querySelector('.main-reading-body.is-preview')).toBeTruthy()
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: '1', metaKey: true, bubbles: true }))
    })
    expect(container.querySelector('.main-reading-body.is-edit')).toBeTruthy()

    // 5. Shortcuts cheatsheet modal with Cmd+/
    expect(container.querySelector('.shortcuts-modal-backdrop')).toBeNull()
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: '/', metaKey: true, bubbles: true }))
    })
    expect(container.querySelector('.shortcuts-modal-backdrop')).toBeTruthy()
    expect(container.textContent).toContain('键盘快捷键速查')
    // Escape closes modal
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    })
    expect(container.querySelector('.shortcuts-modal-backdrop')).toBeNull()

    // 6. With no folders, Cmd+N in 全部 starts folder creation. Once the folder exists, it creates a Memo there.
    expect(container.querySelector<HTMLButtonElement>('.main-create-button')!.disabled).toBe(true)
    const initialRows = container.querySelectorAll('.main-memo-row').length
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'n', metaKey: true, bubbles: true }))
    })
    expect(container.querySelectorAll('.main-memo-row').length).toBe(initialRows)
    const newFolderInput = container.querySelector<HTMLInputElement>('input[aria-label="新文件夹名称"]')!
    expect(newFolderInput).toBeTruthy()
    expect(container.textContent).toContain('请先新建并选择一个文件夹')
    await act(async () => {
      typeInto(newFolderInput, '工作')
    })
    await act(async () => {
      container.querySelector<HTMLButtonElement>('button[aria-label="确认新建文件夹"]')!.click()
    })
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'n', metaKey: true, bubbles: true }))
    })
    expect(container.querySelectorAll('.main-memo-row').length).toBe(1)
  })

  it('supports MiaoYan-style folder sidebar: create, filter, move, rename, delete, and collapse', async () => {
    localStorage.setItem('memos_saved_list', JSON.stringify([
      { id: 'm-f1', path: 'm-f1.md', body: '架构设计\n三栏文件夹架构', tags: [], folder: '产品设计', savedAt: '2026-10-02T10:00:00Z' },
      { id: 'm-f2', path: 'm-f2.md', body: '随手记\n待分类内容', tags: [], savedAt: '2026-10-01T10:00:00Z' },
    ]))
    await act(async () => root.render(<MainInterface />))

    // 1. Folder sidebar defaults to 全部 and shows 未分类 above the synced folders
    const folderSidebar = container.querySelector('.main-folder-sidebar')!
    expect(folderSidebar).toBeTruthy()
    expect(folderSidebar.textContent).toContain('全部')
    expect(folderSidebar.textContent).not.toContain('全部 Memo')
    expect(folderSidebar.textContent).toContain('产品设计')
    const [initialAllBtn, uncategorizedBtn] = folderSidebar.querySelectorAll<HTMLButtonElement>('.main-folder-item')
    expect(initialAllBtn.querySelector('.main-folder-name')?.textContent).toBe('全部')
    expect(initialAllBtn.querySelector('.main-folder-count')?.textContent).toBe('2')
    expect(initialAllBtn.classList.contains('is-selected')).toBe(true)
    expect(uncategorizedBtn.querySelector('.main-folder-name')?.textContent).toBe('未分类')
    expect(uncategorizedBtn.querySelector('.main-folder-count')?.textContent).toBe('1')
    expect(container.querySelectorAll('.main-memo-row')).toHaveLength(2)

    await act(async () => uncategorizedBtn.click())
    expect(uncategorizedBtn.classList.contains('is-selected')).toBe(true)
    expect(container.querySelectorAll('.main-memo-row')).toHaveLength(1)
    expect(container.querySelector('.main-memo-row')?.textContent).toContain('随手记')
    await act(async () => {
      uncategorizedBtn.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true }))
    })
    expect(container.querySelector('[aria-label="文件夹操作"]')).toBeNull()

    // 2. Click 全部 -> shows all 2 memos
    await act(async () => initialAllBtn.click())
    expect(container.querySelectorAll('.main-memo-row')).toHaveLength(2)

    // Click 产品设计 -> shows only m-f1
    const designBtn = [...folderSidebar.querySelectorAll<HTMLButtonElement>('.main-folder-item')].find((b) => b.textContent?.includes('产品设计'))!
    await act(async () => designBtn.click())
    expect(container.querySelectorAll('.main-memo-row')).toHaveLength(1)
    expect(container.querySelector('.main-memo-row')?.textContent).toContain('架构设计')

    // 3. Create a new folder「读书笔记」
    const newFolderBtn = folderSidebar.querySelector<HTMLButtonElement>('button[aria-label="新建文件夹"]')!
    await act(async () => newFolderBtn.click())
    const newFolderInput = folderSidebar.querySelector<HTMLInputElement>('input[aria-label="新文件夹名称"]')!
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
      setter?.call(newFolderInput, '读书笔记')
      newFolderInput.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => {
      folderSidebar.querySelector<HTMLButtonElement>('button[aria-label="确认新建文件夹"]')!.click()
    })
    expect(folderSidebar.textContent).toContain('读书笔记')
    expect(container.querySelector('.main-create-button')?.textContent).toBe('新增')
    expect((container.querySelector('.main-create-button') as HTMLButtonElement).disabled).toBe(false)

    // 4. Move the last uncategorized Memo into「读书笔记」via context menu
    await act(async () => uncategorizedBtn.click())
    await act(async () => {
      container.querySelector('.main-memo-row')!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 120, clientY: 120 }))
    })
    const moveTrigger = container.querySelector<HTMLButtonElement>('.main-memo-context-menu .context-menu-submenu-trigger')!
    expect(moveTrigger).toBeTruthy()
    expect(moveTrigger.textContent).toBe('移至')
    expect(moveTrigger.querySelector('.chevron-icon')).toBeTruthy()
    await act(async () => moveTrigger.click())
    const moveSubmenu = container.querySelector('.main-memo-context-submenu')!
    expect(moveSubmenu).toBeTruthy()
    expect(moveSubmenu.textContent).not.toContain('未分类')
    const moveBtn = [...moveSubmenu.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]')].find((b) => b.textContent === '读书笔记')!
    expect(moveBtn).toBeTruthy()
    await act(async () => moveBtn.click())
    expect(folderSidebar.textContent).not.toContain('未分类')
    expect(initialAllBtn.classList.contains('is-selected')).toBe(true)
    expect(container.querySelectorAll('.main-memo-row')).toHaveLength(2)

    // Filter by「读书笔记」-> shows「随手记」
    const readingFolderBtn = [...folderSidebar.querySelectorAll<HTMLButtonElement>('.main-folder-item')].find((b) => b.textContent?.includes('读书笔记'))!
    await act(async () => readingFolderBtn.click())
    expect(container.querySelectorAll('.main-memo-row')).toHaveLength(1)
    expect(container.querySelector('.main-memo-row')?.textContent).toContain('随手记')

    // 4b. No inline edit/delete icons on folder rows; drag-and-drop reorders folders
    expect(folderSidebar.querySelector('.main-folder-row-actions')).toBeNull()
    const folderRowsBefore = [...folderSidebar.querySelectorAll<HTMLElement>('.main-folder-row-wrap')].map((el) => el.dataset.folderName)
    expect(folderRowsBefore).toEqual(['产品设计', '读书笔记'])
    const sourceWrap = folderSidebar.querySelector<HTMLElement>('.main-folder-row-wrap[data-folder-name="读书笔记"]')!
    const targetWrap = folderSidebar.querySelector<HTMLElement>('.main-folder-row-wrap[data-folder-name="产品设计"]')!
    const folderTransfer = {
      setData: vi.fn(),
      getData: (type: string) => (type === 'application/x-memos-folder' ? '读书笔记' : ''),
      effectAllowed: 'move',
      dropEffect: 'move',
    }
    const folderDragStart = new Event('dragstart', { bubbles: true, cancelable: true })
    Object.defineProperty(folderDragStart, 'dataTransfer', { value: folderTransfer })
    const folderDragOver = new Event('dragover', { bubbles: true, cancelable: true })
    Object.defineProperty(folderDragOver, 'dataTransfer', { value: folderTransfer })
    const folderDrop = new Event('drop', { bubbles: true, cancelable: true })
    Object.defineProperty(folderDrop, 'dataTransfer', { value: folderTransfer })
    await act(async () => sourceWrap.dispatchEvent(folderDragStart))
    await act(async () => targetWrap.dispatchEvent(folderDragOver))
    await act(async () => targetWrap.dispatchEvent(folderDrop))
    const folderRowsAfter = [...folderSidebar.querySelectorAll<HTMLElement>('.main-folder-row-wrap')].map((el) => el.dataset.folderName)
    expect(folderRowsAfter).toEqual(['读书笔记', '产品设计'])
    expect(JSON.parse(localStorage.getItem('memos_folders_list') || '[]')).toEqual(['读书笔记', '产品设计'])

    // 5. Rename「读书笔记」to「阅读摘录」via right-click context menu
    const currentReadingBtn = [...folderSidebar.querySelectorAll<HTMLButtonElement>('.main-folder-item')].find((b) => b.textContent?.includes('读书笔记'))!
    await act(async () => {
      currentReadingBtn.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 80, clientY: 120 }))
    })
    const renameBtn = [...container.querySelectorAll<HTMLButtonElement>('[aria-label="文件夹操作"] button')].find((b) => b.textContent?.includes('重命名文件夹'))!
    expect(renameBtn).toBeTruthy()
    await act(async () => renameBtn.click())
    const renameInput = folderSidebar.querySelector<HTMLInputElement>('input[aria-label="重命名文件夹 读书笔记 输入框"]')!
    expect(folderSidebar.querySelector('button[aria-label="确认重命名文件夹 读书笔记"]')).toBeNull()
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
      setter?.call(renameInput, '阅读摘录')
      renameInput.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => {
      renameInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    })
    expect(folderSidebar.textContent).toContain('阅读摘录')

    // 5b. Rename Memo file「随手记」via context menu -> focuses & selects right-pane Memo 标题
    const memoRow = container.querySelector<HTMLButtonElement>('.main-memo-row')!
    await act(async () => {
      memoRow.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 120, clientY: 120 }))
    })
    const renameMemoMenuBtn = [...container.querySelectorAll<HTMLButtonElement>('.main-memo-context-menu button')].find((b) => b.textContent?.includes('重命名 Memo'))!
    expect(renameMemoMenuBtn).toBeTruthy()
    await act(async () => renameMemoMenuBtn.click())
    expect(container.querySelector('input[aria-label="重命名 Memo 随手记 输入框"]')).toBeNull()
    const memoTitleInput = container.querySelector<HTMLInputElement>('input[aria-label="Memo 标题"]')!
    expect(memoTitleInput).toBeTruthy()
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
      setter?.call(memoTitleInput, '灵感速记')
      memoTitleInput.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(container.querySelector('.main-memo-row')?.textContent).toContain('灵感速记')

    // 6. Delete folder「阅读摘录」via right-click context menu -> keeps Memo and moves it back to 未分类
    const renamedFolderBtn = [...folderSidebar.querySelectorAll<HTMLButtonElement>('.main-folder-item')].find((b) => b.textContent?.includes('阅读摘录'))!
    await act(async () => {
      renamedFolderBtn.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 80, clientY: 120 }))
    })
    const deleteFolderBtn = [...container.querySelectorAll<HTMLButtonElement>('[aria-label="文件夹操作"] button')].find((b) => b.textContent?.includes('删除文件夹'))!
    expect(deleteFolderBtn).toBeTruthy()
    await act(async () => deleteFolderBtn.click())
    const confirmDeleteBtn = [...container.querySelectorAll<HTMLButtonElement>('.delete-confirm-actions button')].find((b) => b.textContent === '删除文件夹')!
    await act(async () => confirmDeleteBtn.click())
    expect(folderSidebar.textContent).not.toContain('阅读摘录')
    const savedMemos = JSON.parse(localStorage.getItem('memos_saved_list') || '[]')
    expect(savedMemos).toHaveLength(2)
    expect(savedMemos.find((m: { id: string; folder?: string }) => m.id === 'm-f2')?.folder).toBeUndefined()

    // 7. Collapse and expand folder sidebar
    const collapseBtn = folderSidebar.querySelector<HTMLButtonElement>('button[aria-label="收起文件夹栏"]')!
    await act(async () => collapseBtn.click())
    expect(container.querySelector('.main-folder-sidebar')).toBeNull()
    const expandBtn = container.querySelector<HTMLButtonElement>('button[aria-label="展开文件夹栏"]')!
    expect(expandBtn).toBeTruthy()
    await act(async () => expandBtn.click())
    expect(container.querySelector('.main-folder-sidebar')).toBeTruthy()

    // 8. Select folder 产品设计 and import URL to Markdown (including images) via the icon-only button
    const targetImportFolder = [...container.querySelectorAll<HTMLButtonElement>('.main-folder-item')].find((b) => b.textContent?.includes('产品设计'))!
    await act(async () => targetImportFolder.click())
    vi.spyOn(planPhotos, 'saveMemoImage').mockResolvedValue('photo-feishu-1')
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'import_url_markdown') {
        return {
          title: '新能源汽车选购指南',
          markdown: '## 核心要点\n\n![配图 1](__MEMOS_IMG_img_20__)\n\n先定场景再定车型。',
          images: [
            {
              key: 'img_20',
              alt: '配图 1',
              mimeType: 'image/jpeg',
              base64Data: btoa('fake-jpeg-bytes'),
            },
          ],
          sourceUrl: 'https://jr32gs5f4h.feishu.cn/docx/NrLbdXtMboKT8xxHiItcoCt7n5c',
        }
      }
      return '/tmp/memo.md'
    })
    const importBtn = container.querySelector<HTMLButtonElement>('button[aria-label="从链接导入 Markdown"]')!
    expect(importBtn).toBeTruthy()
    expect(importBtn.textContent).toBe('')
    await act(async () => importBtn.click())
    const importInput = container.querySelector<HTMLInputElement>('input[aria-label="导入文档链接输入框"]')!
    expect(importInput).toBeTruthy()
    await act(async () => {
      typeInto(importInput, 'https://jr32gs5f4h.feishu.cn/docx/NrLbdXtMboKT8xxHiItcoCt7n5c')
    })
    await act(async () => {
      container.querySelector<HTMLButtonElement>('button[aria-label="确认从链接导入"]')!.click()
    })
    const afterImport = JSON.parse(localStorage.getItem('memos_saved_list') || '[]')
    const importedMemo = afterImport.find((m: { sourceTitle?: string }) => m.sourceTitle === '新能源汽车选购指南')
    expect(importedMemo).toBeTruthy()
    expect(importedMemo.body).toContain('![配图 1](memo-photo://photo-feishu-1)')
    expect(importedMemo.photoIds).toEqual(['photo-feishu-1'])

    // 9. Verify MiaoYan-style Memo context menu (显示简介, 制作副本, 拷贝链接, 拷贝路径) & Folder context menu (新建文件夹, 在访达中显示, 在终端中打开)
    const firstRow = container.querySelector<HTMLButtonElement>('.main-memo-row')!
    await act(async () => {
      firstRow.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 120, clientY: 120 }))
    })
    const menuText = container.querySelector('.main-memo-context-menu')?.textContent || ''
    expect(menuText).toContain('显示简介')
    expect(menuText).toContain('拷贝链接')
    expect(menuText).toContain('拷贝路径')
    expect(menuText).toContain('制作副本')
    expect(menuText).toContain('导出…')

    const infoBtn = [...container.querySelectorAll<HTMLButtonElement>('.main-memo-context-menu button')].find((b) => b.textContent?.includes('显示简介'))!
    await act(async () => infoBtn.click())
    expect(container.querySelector('[aria-label="文档简介"]')?.textContent).toContain('字数统计')
    const closeInfoBtn = [...container.querySelectorAll<HTMLButtonElement>('[aria-label="文档简介"] button')].find((b) => b.textContent === '关闭')!
    await act(async () => closeInfoBtn.click())

    await act(async () => {
      firstRow.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 120, clientY: 120 }))
    })
    const duplicateBtn = [...container.querySelectorAll<HTMLButtonElement>('.main-memo-context-menu button')].find((b) => b.textContent?.includes('制作副本'))!
    await act(async () => duplicateBtn.click())
    const afterDuplicate = JSON.parse(localStorage.getItem('memos_saved_list') || '[]')
    expect(afterDuplicate.some((m: { body: string }) => m.body.includes('新能源汽车选购指南 副本'))).toBe(true)

    const currentSidebar = container.querySelector('.main-folder-sidebar')!
    const allFolderItem = [...currentSidebar.querySelectorAll<HTMLButtonElement>('.main-folder-item')].find((b) => b.textContent?.startsWith('全部'))!
    await act(async () => {
      allFolderItem.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 80, clientY: 80 }))
    })
    const folderMenuText = container.querySelector('[aria-label="文件夹操作"]')?.textContent || ''
    expect(folderMenuText).toContain('新建文件夹')
    expect(folderMenuText).toContain('在访达中显示')
    expect(folderMenuText).toContain('在终端中打开')

    // 10. Verify typing trailing space (e.g. "周一 ") in Memo title input preserves the space
    const titleInput = container.querySelector<HTMLInputElement>('input[aria-label="Memo 标题"]')!
    await act(async () => {
      typeInto(titleInput, '周一 ')
    })
    expect(titleInput.value).toBe('周一 ')
    await act(async () => {
      typeInto(titleInput, '周一 会议纪要')
    })
    expect(titleInput.value).toBe('周一 会议纪要')
  })

  it('supports MiaoYan-style nested subfolders: create, collapse/expand, rename, move to root, and delete subtree', async () => {
    localStorage.setItem('memos_folders_list', JSON.stringify(['Examples', 'Guide']))
    localStorage.setItem('memos_saved_list', JSON.stringify([
      { id: 'm-ex1', path: 'm-ex1.md', body: '妙言 PPT\n正文', tags: [], folder: 'Examples', savedAt: '2026-10-02T10:00:00Z' },
      { id: 'm-g1', path: 'm-g1.md', body: '使用指南\n正文', tags: [], folder: 'Guide', savedAt: '2026-10-01T10:00:00Z' },
    ]))
    await act(async () => root.render(<MainInterface />))

    const folderSidebar = container.querySelector('.main-folder-sidebar')!
    const examplesBtn = [...folderSidebar.querySelectorAll<HTMLButtonElement>('.main-folder-item')]
      .find((b) => b.querySelector('.main-folder-name')?.textContent === 'Examples')!

    // 1. Right-click Examples -> create subfolder "11"
    await act(async () => {
      examplesBtn.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 80, clientY: 120 }))
    })
    const createSubBtn = [...container.querySelectorAll<HTMLButtonElement>('[aria-label="文件夹操作"] button')]
      .find((b) => b.textContent?.includes('新建子文件夹'))!
    expect(createSubBtn).toBeTruthy()
    await act(async () => createSubBtn.click())

    const subInput = folderSidebar.querySelector<HTMLInputElement>('input[aria-label="新文件夹名称"]')!
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
      setter?.call(subInput, '11')
      subInput.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => {
      folderSidebar.querySelector<HTMLButtonElement>('button[aria-label="确认新建文件夹"]')!.click()
    })

    // Subfolder renders indented at depth 1 right below Examples
    const subWrap = folderSidebar.querySelector<HTMLElement>('.main-folder-row-wrap[data-folder-name="Examples/11"]')!
    expect(subWrap).toBeTruthy()
    expect(subWrap.dataset.folderDepth).toBe('1')
    expect(subWrap.querySelector('.main-folder-name')?.textContent).toBe('11')
    expect(JSON.parse(localStorage.getItem('memos_folders_list') || '[]')).toEqual(['Examples', 'Guide', 'Examples/11'])

    // 2. Create a Memo inside subfolder Examples/11
    const createBtn = container.querySelector<HTMLButtonElement>('.main-create-button')!
    expect(createBtn.disabled).toBe(false)
    await act(async () => createBtn.click())
    const memosAfterCreate = JSON.parse(localStorage.getItem('memos_saved_list') || '[]')
    expect(memosAfterCreate[0].folder).toBe('Examples/11')

    // 3. Collapse and expand parent Examples via ChevronIcon toggle
    const toggleBtn = folderSidebar.querySelector<HTMLButtonElement>('button[aria-label="收起文件夹 Examples"]')!
    expect(toggleBtn).toBeTruthy()
    expect(toggleBtn.getAttribute('aria-expanded')).toBe('true')
    await act(async () => toggleBtn.click())
    expect(folderSidebar.querySelector('.main-folder-row-wrap[data-folder-name="Examples/11"]')).toBeNull()
    expect(JSON.parse(localStorage.getItem('memos_collapsed_folders') || '[]')).toEqual(['Examples'])

    const expandToggle = folderSidebar.querySelector<HTMLButtonElement>('button[aria-label="展开文件夹 Examples"]')!
    expect(expandToggle.getAttribute('aria-expanded')).toBe('false')
    await act(async () => expandToggle.click())
    expect(folderSidebar.querySelector('.main-folder-row-wrap[data-folder-name="Examples/11"]')).toBeTruthy()

    // 4. Rename parent Examples -> Demos updates subfolder & memos
    const currentExamplesBtn = [...folderSidebar.querySelectorAll<HTMLButtonElement>('.main-folder-item')]
      .find((b) => b.querySelector('.main-folder-name')?.textContent === 'Examples')!
    await act(async () => {
      currentExamplesBtn.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 80, clientY: 120 }))
    })
    const renameParentBtn = [...container.querySelectorAll<HTMLButtonElement>('[aria-label="文件夹操作"] button')]
      .find((b) => b.textContent?.includes('重命名文件夹'))!
    await act(async () => renameParentBtn.click())
    const renameParentInput = folderSidebar.querySelector<HTMLInputElement>('input[aria-label="重命名文件夹 Examples 输入框"]')!
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
      setter?.call(renameParentInput, 'Demos')
      renameParentInput.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => {
      renameParentInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    })
    expect(folderSidebar.querySelector('.main-folder-row-wrap[data-folder-name="Demos/11"]')).toBeTruthy()
    const memosAfterParentRename = JSON.parse(localStorage.getItem('memos_saved_list') || '[]')
    expect(memosAfterParentRename.some((m: { folder?: string }) => m.folder === 'Demos/11')).toBe(true)

    // 5. Rename subfolder Demos/11 -> Demos/22 edits leaf name only
    const subBtn = folderSidebar.querySelector<HTMLButtonElement>('.main-folder-row-wrap[data-folder-name="Demos/11"] .main-folder-item')!
    await act(async () => {
      subBtn.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 80, clientY: 140 }))
    })
    const renameSubBtn = [...container.querySelectorAll<HTMLButtonElement>('[aria-label="文件夹操作"] button')]
      .find((b) => b.textContent?.includes('重命名文件夹'))!
    await act(async () => renameSubBtn.click())
    const renameSubInput = folderSidebar.querySelector<HTMLInputElement>('input[aria-label="重命名文件夹 Demos/11 输入框"]')!
    expect(renameSubInput.value).toBe('11')
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
      setter?.call(renameSubInput, '22')
      renameSubInput.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => {
      renameSubInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    })
    expect(folderSidebar.querySelector('.main-folder-row-wrap[data-folder-name="Demos/22"]')).toBeTruthy()

    // 6. Move subfolder back to root via context menu
    const renamedSubBtn = folderSidebar.querySelector<HTMLButtonElement>('.main-folder-row-wrap[data-folder-name="Demos/22"] .main-folder-item')!
    await act(async () => {
      renamedSubBtn.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 80, clientY: 140 }))
    })
    const moveToRootBtn = [...container.querySelectorAll<HTMLButtonElement>('[aria-label="文件夹操作"] button')]
      .find((b) => b.textContent?.includes('移至根目录'))!
    expect(moveToRootBtn).toBeTruthy()
    await act(async () => moveToRootBtn.click())
    const movedRootWrap = folderSidebar.querySelector<HTMLElement>('.main-folder-row-wrap[data-folder-name="22"]')!
    expect(movedRootWrap).toBeTruthy()
    expect(movedRootWrap.dataset.folderDepth).toBe('0')

    // 7. Create a child under Demos again and delete Demos -> deletes both Demos and child while keeping memos
    const demosBtn = folderSidebar.querySelector<HTMLButtonElement>('.main-folder-row-wrap[data-folder-name="Demos"] .main-folder-item')!
    await act(async () => {
      demosBtn.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 80, clientY: 120 }))
    })
    const createSubAgainBtn = [...container.querySelectorAll<HTMLButtonElement>('[aria-label="文件夹操作"] button')]
      .find((b) => b.textContent?.includes('新建子文件夹'))!
    await act(async () => createSubAgainBtn.click())
    const subAgainInput = folderSidebar.querySelector<HTMLInputElement>('input[aria-label="新文件夹名称"]')!
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
      setter?.call(subAgainInput, 'Archive')
      subAgainInput.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => {
      folderSidebar.querySelector<HTMLButtonElement>('button[aria-label="确认新建文件夹"]')!.click()
    })
    expect(folderSidebar.querySelector('.main-folder-row-wrap[data-folder-name="Demos/Archive"]')).toBeTruthy()

    const demosBtnForDelete = folderSidebar.querySelector<HTMLButtonElement>('.main-folder-row-wrap[data-folder-name="Demos"] .main-folder-item')!
    await act(async () => {
      demosBtnForDelete.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 80, clientY: 120 }))
    })
    const deleteDemosBtn = [...container.querySelectorAll<HTMLButtonElement>('[aria-label="文件夹操作"] button')]
      .find((b) => b.textContent?.includes('删除文件夹'))!
    await act(async () => deleteDemosBtn.click())
    expect(container.querySelector('.delete-confirm-dialog')?.textContent).toContain('子文件夹也会一并删除')
    const confirmDeleteBtn = [...container.querySelectorAll<HTMLButtonElement>('.delete-confirm-actions button')]
      .find((b) => b.textContent === '删除文件夹')!
    await act(async () => confirmDeleteBtn.click())
    expect(folderSidebar.querySelector('.main-folder-row-wrap[data-folder-name="Demos"]')).toBeNull()
    expect(folderSidebar.querySelector('.main-folder-row-wrap[data-folder-name="Demos/Archive"]')).toBeNull()
    const finalMemos = JSON.parse(localStorage.getItem('memos_saved_list') || '[]')
    expect(finalMemos).toHaveLength(3)
  })

  it('supports Plan A multi-select: pre-select, row click, Shift/Cmd shortcuts, batch move, drag-batch, batch delete, and Escape exit', async () => {
    localStorage.setItem('memos_folders_list', JSON.stringify(['Daily', 'Daily/11月 W3', 'Notes']))
    localStorage.setItem('memos_saved_list', JSON.stringify([
      { id: 'm-d1', path: 'm-d1.md', body: '11.18 周三\n正文1', tags: [], folder: 'Daily', savedAt: '2026-11-18T11:19:00Z' },
      { id: 'm-d2', path: 'm-d2.md', body: '11.17 周二\n正文2', tags: [], folder: 'Daily', savedAt: '2026-11-17T14:54:00Z' },
      { id: 'm-d3', path: 'm-d3.md', body: '11.16 周一\n正文3', tags: [], folder: 'Daily', savedAt: '2026-11-16T13:47:00Z' },
      { id: 'm-n1', path: 'm-n1.md', body: '读书笔记\n正文4', tags: [], folder: 'Notes', savedAt: '2026-11-15T10:00:00Z' },
    ]))
    await act(async () => root.render(<MainInterface />))

    // 1. Right-click 11.18 周三 -> 多选 -> auto-selects it, hides 新增, shows right-pane batch panel
    const daily = container.querySelector<HTMLButtonElement>('.main-folder-row-wrap[data-folder-name="Daily"] .main-folder-item')!
    await act(async () => daily.click())
    const rows = () => [...container.querySelectorAll<HTMLButtonElement>('.main-memo-row')]
    await act(async () => {
      rows()[0].dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 120, clientY: 120 }))
    })
    const multiBtn = [...container.querySelectorAll<HTMLButtonElement>('.main-memo-context-menu button')]
      .find((b) => b.textContent?.includes('多选'))!
    await act(async () => multiBtn.click())

    expect(container.querySelector('.main-create-button')).toBeNull()
    expect(container.querySelector('.main-batch-header')?.textContent).toContain('已选 1 条')
    expect(container.querySelector('.main-batch-panel')?.textContent).toContain('已选择 1 条 Memo')

    // 2. Click entire row 11.17 周二 toggles selection without needing to hit checkbox
    await act(async () => rows()[1].click())
    expect(container.querySelector('.main-batch-header')?.textContent).toContain('已选 2 条')
    expect(container.querySelector('.main-batch-panel')?.textContent).toContain('已选择 2 条 Memo')

    // 3. Batch move target defaults to child subfolder Daily / 11月 W3 -> click 移动到此文件夹
    const moveTrigger = container.querySelector<HTMLButtonElement>('button[aria-label="目标文件夹"]')!
    expect(moveTrigger.textContent).toContain('Daily / 11月 W3')
    const batchMoveBtn = [...container.querySelectorAll<HTMLButtonElement>('.main-batch-panel button')]
      .find((b) => b.textContent === '移动')!
    await act(async () => batchMoveBtn.click())

    const afterMove = JSON.parse(localStorage.getItem('memos_saved_list') || '[]')
    expect(afterMove.find((m: { id: string }) => m.id === 'm-d1')?.folder).toBe('Daily/11月 W3')
    expect(afterMove.find((m: { id: string }) => m.id === 'm-d2')?.folder).toBe('Daily/11月 W3')
    expect(afterMove.find((m: { id: string }) => m.id === 'm-d3')?.folder).toBe('Daily')
    // Since all selected items left Daily, multi-select exits cleanly
    expect(container.querySelector('.main-batch-panel')).toBeNull()

    // 4. Switch to Daily/11月 W3, use Shift+Click to enter multi-select across both memos, then Escape exits
    const subFolderBtn = container.querySelector<HTMLButtonElement>('.main-folder-row-wrap[data-folder-name="Daily/11月 W3"] .main-folder-item')!
    await act(async () => subFolderBtn.click())
    expect(rows()).toHaveLength(2)
    await act(async () => {
      rows()[1].dispatchEvent(new MouseEvent('click', { bubbles: true, shiftKey: true }))
    })
    expect(container.querySelector('.main-batch-header')?.textContent).toContain('已选 2 条')

    // Drag multi-selected memos directly onto Notes folder in left sidebar
    const notesWrap = container.querySelector<HTMLElement>('.main-folder-row-wrap[data-folder-name="Notes"]')!
    const dragTransfer = {
      setData: vi.fn(),
      getData: (type: string) => (type === 'text/plain' ? 'm-d1.md' : ''),
    }
    const dragStart = new Event('dragstart', { bubbles: true, cancelable: true })
    Object.defineProperty(dragStart, 'dataTransfer', { value: dragTransfer })
    const dragOver = new Event('dragover', { bubbles: true, cancelable: true })
    Object.defineProperty(dragOver, 'dataTransfer', { value: dragTransfer })
    const dropEv = new Event('drop', { bubbles: true, cancelable: true })
    Object.defineProperty(dropEv, 'dataTransfer', { value: dragTransfer })
    await act(async () => rows()[0].dispatchEvent(dragStart))
    await act(async () => notesWrap.dispatchEvent(dragOver))
    await act(async () => notesWrap.dispatchEvent(dropEv))

    const afterDragMove = JSON.parse(localStorage.getItem('memos_saved_list') || '[]')
    expect(afterDragMove.find((m: { id: string }) => m.id === 'm-d1')?.folder).toBe('Notes')
    expect(afterDragMove.find((m: { id: string }) => m.id === 'm-d2')?.folder).toBe('Notes')

    // 5. Switch to Notes, Cmd+Click to multi-select 2 items, Escape exits, then re-enter & batch delete
    const notesBtn = container.querySelector<HTMLButtonElement>('.main-folder-row-wrap[data-folder-name="Notes"] .main-folder-item')!
    await act(async () => notesBtn.click())
    expect(rows()).toHaveLength(3)
    await act(async () => {
      rows()[1].dispatchEvent(new MouseEvent('click', { bubbles: true, metaKey: true }))
    })
    expect(container.querySelector('.main-batch-header')?.textContent).toContain('已选 2 条')

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    })
    expect(container.querySelector('.main-batch-panel')).toBeNull()

    await act(async () => {
      rows()[1].dispatchEvent(new MouseEvent('click', { bubbles: true, metaKey: true }))
    })
    const batchDeleteBtn = [...container.querySelectorAll<HTMLButtonElement>('.main-batch-panel button')]
      .find((b) => b.textContent?.includes('删除所选'))!
    await act(async () => batchDeleteBtn.click())
    const confirmDeleteBtn = [...container.querySelectorAll<HTMLButtonElement>('.delete-confirm-actions button')]
      .find((b) => b.textContent === '确认删除')!
    await act(async () => confirmDeleteBtn.click())

    const afterBatchDelete = JSON.parse(localStorage.getItem('memos_saved_list') || '[]')
    expect(afterBatchDelete).toHaveLength(2)
    expect(container.querySelector('.main-batch-panel')).toBeNull()
  })

  it('expands top-right search reliably and searches across all folders and tags even from an empty parent folder', async () => {
    localStorage.setItem('memos_folders', JSON.stringify(['Daily', 'Daily/11月/11月 W3', 'Notes']))
    localStorage.setItem('memos_saved_list', JSON.stringify([
      {
        id: 'm-sub',
        path: 'm-sub.md',
        body: '11.18 周三\n商业化思考',
        folder: 'Daily/11月/11月 W3',
        tags: ['工作复盘'],
        savedAt: '2026-11-18T11:19:00.000Z',
      },
      {
        id: 'm-notes',
        path: 'm-notes.md',
        body: '新能源汽车选购\n日常使用视角',
        folder: 'Notes',
        tags: ['买车'],
        savedAt: '2026-11-17T11:26:00.000Z',
      },
    ]))

    await act(async () => root.render(<MainInterface />))
    // Select Daily, which has 0 direct memos
    const daily = container.querySelector<HTMLButtonElement>('.main-folder-row-wrap[data-folder-name="Daily"] .main-folder-item')!
    await act(async () => daily.click())
    expect(container.querySelectorAll('.main-memo-row')).toHaveLength(0)

    // Clicking the collapsed search icon button expands .main-search
    const searchIconBtn = container.querySelector<HTMLButtonElement>('.main-search-icon-btn')!
    await act(async () => searchIconBtn.click())
    expect(container.querySelector('.main-search')?.classList.contains('is-expanded')).toBe(true)

    // Searching finds memo in another folder, shows its folder badge, and highlights matched text
    const input = container.querySelector<HTMLInputElement>('.main-search input')!
    await act(async () => typeInto(input, '新能源汽车'))
    expect(container.querySelectorAll('.main-memo-row')).toHaveLength(1)
    expect(container.querySelector('.main-memo-row strong')?.textContent).toContain('新能源汽车选购')
    expect(container.querySelector('.main-memo-row strong mark.memo-hl-find')?.textContent).toBe('新能源汽车')
    expect(container.querySelector('.main-memo-row-folder')?.textContent).toBe('Notes')

    // Searching body text shows highlighted snippet in list and highlights inside editor layer
    await act(async () => typeInto(input, '商业化'))
    expect(container.querySelectorAll('.main-memo-row')).toHaveLength(1)
    expect(container.querySelector('.main-memo-row-snippet mark.memo-hl-find')?.textContent).toBe('商业化')
    expect(container.querySelector('.main-edit-highlight-layer mark.memo-hl-find')?.textContent).toBe('商业化')

    // Searching by tag finds nested subfolder memo
    await act(async () => typeInto(input, '工作复盘'))
    expect(container.querySelectorAll('.main-memo-row')).toHaveLength(1)
    expect(container.querySelector('.main-memo-row-folder')?.textContent).toBe('Daily / 11月 / 11月 W3')

    // Clicking clear resets query back to the active folder view
    const clearBtn = container.querySelector<HTMLButtonElement>('.main-search-clear')!
    await act(async () => clearBtn.click())
    expect(input.value).toBe('')
    expect(container.querySelectorAll('.main-memo-row')).toHaveLength(0)

    // Clicking a folder clears an active search query
    await act(async () => typeInto(input, '商业化'))
    expect(container.querySelectorAll('.main-memo-row')).toHaveLength(1)
    const notesFolderBtn = container.querySelector<HTMLButtonElement>('.main-folder-row-wrap[data-folder-name="Notes"] .main-folder-item')!
    await act(async () => notesFolderBtn.click())
    expect(input.value).toBe('')
    expect(container.querySelectorAll('.main-memo-row')).toHaveLength(1)
    expect(container.querySelector('.main-memo-row strong')?.textContent).toContain('新能源汽车选购')
  })

  it('supports multi-match navigation, Enter stepping, and expandable match list for long memos', async () => {
    localStorage.setItem('memos_folders', JSON.stringify(['Notes']))
    localStorage.setItem('memos_saved_list', JSON.stringify([
      {
        id: 'm-long',
        path: 'm-long.md',
        body: '电池选购指南\n第一段：看电池续航与快充。\n第二段：对比不同电池寿命。\n第三段：冬天电池衰减实测。',
        folder: 'Notes',
        tags: [],
        savedAt: '2026-11-18T10:00:00.000Z',
      },
    ]))

    await act(async () => root.render(<MainInterface />))
    const input = container.querySelector<HTMLInputElement>('.main-search input')!
    await act(async () => typeInto(input, '电池'))

    // Left list shows match count badge ("4 处")
    expect(container.querySelector('.main-memo-match-count')?.textContent).toBe('4 处')

    // Right jump bar shows "第 1 / 4 处"
    const countBtn = container.querySelector<HTMLButtonElement>('.main-search-jump-count-btn')!
    expect(countBtn.textContent).toContain('第 1 / 4 处')

    // Pressing Enter in top search input steps to match #2 (first body match -> active orange mark in editor)
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    })
    expect(countBtn.textContent).toContain('第 2 / 4 处')
    expect(container.querySelector('.main-edit-highlight-layer .memo-hl-find.is-active')?.textContent).toBe('电池')

    // Clicking next button steps to match #3; Shift+Enter steps back to #2
    await act(async () => container.querySelector<HTMLButtonElement>('.main-search-jump-bar [aria-label="下一处匹配"]')!.click())
    expect(countBtn.textContent).toContain('第 3 / 4 处')
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', shiftKey: true, bubbles: true }))
    })
    expect(countBtn.textContent).toContain('第 2 / 4 处')

    // Clicking match count opens all 4 match snippets; clicking the 4th jumps directly to match #4 and closes list
    await act(async () => countBtn.click())
    const matchItems = container.querySelectorAll<HTMLButtonElement>('.main-search-match-item')
    expect(matchItems).toHaveLength(4)
    expect(matchItems[0].textContent).toContain('标题')
    expect(matchItems[3].textContent).toContain('第 4 行')
    expect(matchItems[3].textContent).toContain('冬天电池衰减实测')
    await act(async () => matchItems[3].click())
    expect(countBtn.textContent).toContain('第 4 / 4 处')
    expect(container.querySelector('.main-search-match-list')).toBeNull()
  })

  it('auto-scrolls down 8 lines when pressing Enter on the bottom visible line of a Memo (plain text and list item)', async () => {
    const lines = Array.from({ length: 20 }, (_, i) => (i === 19 ? '- 最后一行待办' : `第 ${i + 1} 行内容`)).join('\n')
    localStorage.setItem('memos_saved_list', JSON.stringify([
      {
        id: 'memo-enter-scroll',
        path: '2026-11-25-140000.md',
        body: `长文标题\n${lines}`,
        folder: 'Notes',
        tags: [],
        savedAt: '2026-11-25T14:00:00.000Z',
      },
    ]))

    const rafQueue: FrameRequestCallback[] = []
    const rafSpy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      rafQueue.push(cb)
      return rafQueue.length
    })
    const flushRaf = () => {
      while (rafQueue.length > 0) {
        const cb = rafQueue.shift()!
        cb(0)
      }
    }

    try {
      await act(async () => root.render(<MainInterface />))
      const textarea = container.querySelector<HTMLTextAreaElement>('.main-edit-body')!
      const highlight = container.querySelector<HTMLDivElement>('.main-edit-highlight-layer')!
      expect(textarea).not.toBeNull()
      expect(highlight).not.toBeNull()

      textarea.style.paddingTop = '16px'
      textarea.style.paddingBottom = '248px'
      textarea.style.lineHeight = '28px'
      textarea.style.fontSize = '17px'
      Object.defineProperty(textarea, 'clientHeight', { value: 600, configurable: true })
      Object.defineProperty(textarea, 'scrollHeight', { value: 16 + 21 * 28 + 248, configurable: true })
      textarea.scrollTop = 0
      highlight.scrollTop = 0

      // 1) List item Enter on bottom visible line (line 20 -> line 21)
      textarea.setSelectionRange(textarea.value.length, textarea.value.length)
      await act(async () => {
        textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
      })
      flushRaf()
      expect(textarea.value.endsWith('\n- ')).toBe(true)
      expect(textarea.scrollTop).toBe(252)
      expect(highlight.scrollTop).toBe(252)

      // 2) Plain text Enter on next bottom visible line (line 29 -> line 30)
      const moreLines = Array.from({ length: 29 }, (_, i) => `普通第 ${i + 1} 行`).join('\n')
      await act(async () => typeInto(textarea, moreLines))
      Object.defineProperty(textarea, 'scrollHeight', { value: 16 + 30 * 28 + 248, configurable: true })
      textarea.scrollTop = 252
      highlight.scrollTop = 252
      textarea.setSelectionRange(textarea.value.length, textarea.value.length)

      await act(async () => {
        textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
        typeInto(textarea, `${moreLines}\n`)
      })
      textarea.setSelectionRange(textarea.value.length, textarea.value.length)
      flushRaf()
      expect(textarea.scrollTop).toBe(504)
      expect(highlight.scrollTop).toBe(504)
    } finally {
      rafSpy.mockRestore()
    }
  })

  it('inserts memo references via [[, @, and toolbar button, previews in right drawer, and shows backlinks', async () => {
    await act(async () => root.render(<MainInterface />))

    // 1) Inline [[ trigger in edit mode
    const textarea = container.querySelector<HTMLTextAreaElement>('.main-edit-body')!
    expect(textarea).toBeTruthy()
    await act(async () => {
      const next = '讨论三码校验，参考 [[个人'
      typeInto(textarea, next)
      textarea.setSelectionRange(next.length, next.length)
      textarea.dispatchEvent(new KeyboardEvent('keyup', { key: '人', bubbles: true }))
    })

    const inlinePopover = container.querySelector('.memo-mention-popover.is-inline')
    expect(inlinePopover).toBeTruthy()
    expect(inlinePopover?.textContent).toContain('个人想法')

    await act(async () => {
      textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    })
    expect(textarea.value).toBe('讨论三码校验，参考 [个人想法](memo://two)')
    expect(container.querySelector('.memo-mention-popover.is-inline')).toBeNull()

    // 2) Inline @ trigger
    await act(async () => {
      const next = `${textarea.value} 以及 @想法`
      typeInto(textarea, next)
      textarea.setSelectionRange(next.length, next.length)
      textarea.dispatchEvent(new KeyboardEvent('keyup', { key: '法', bubbles: true }))
    })
    expect(container.querySelector('.memo-mention-popover.is-inline')?.textContent).toContain('个人想法')
    await act(async () => {
      textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    })
    expect(container.querySelector('.memo-mention-popover.is-inline')).toBeNull()

    // 3) Toolbar「引用文章」button is removed (inline [[ and @ remain active)
    expect(container.querySelector('[aria-label="引用文章"]')).toBeNull()

    // 4) Switch to preview mode and click memo reference chip -> opens right-side quick preview drawer
    const modeBtn = container.querySelector<HTMLButtonElement>('.main-reading-mode-switch button')!
    await act(async () => modeBtn.click())
    const refChip = container.querySelector<HTMLButtonElement>('button.memo-md-ref-link')!
    expect(refChip).toBeTruthy()
    expect(refChip.textContent).toContain('个人想法')

    await act(async () => refChip.click())
    const drawer = container.querySelector('.memo-ref-preview-drawer')
    expect(drawer).toBeTruthy()
    expect(drawer?.textContent).toContain('个人想法')
    expect(drawer?.textContent).toContain('周末阅读')

    // 5) Click「打开编辑」in drawer -> navigates to target memo and displays backlinks
    const openBtn = drawer!.querySelector<HTMLButtonElement>('.memo-ref-preview-open-btn')!
    await act(async () => openBtn.click())
    expect(container.querySelector('.memo-ref-preview-drawer')).toBeNull()
    expect(container.querySelector<HTMLInputElement>('.main-edit-title')?.value).toBe('个人想法')

    // Backlinks section should list「会议记录」
    const backlinks = container.querySelector('.memo-backlinks')
    expect(backlinks).toBeTruthy()
    expect(backlinks?.textContent).toContain('提及本文的 Memo')
    expect(backlinks?.textContent).toContain('会议记录')

    // Clicking backlink opens quick preview drawer for「会议记录」
    const backlinkCard = backlinks!.querySelector<HTMLButtonElement>('.memo-backlinks-card')!
    await act(async () => backlinkCard.click())
    expect(container.querySelector('.memo-ref-preview-drawer')?.textContent).toContain('会议记录')

    // Pressing Escape closes the quick preview drawer
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    })
    expect(container.querySelector('.memo-ref-preview-drawer')).toBeNull()
  })

  it('syncs and handles macOS menu bar font size actions', async () => {
    Object.defineProperty(window, '__TAURI_INTERNALS__', { configurable: true, value: {} })
    const entries = JSON.parse(localStorage.getItem('memos_saved_list')!)
    vi.spyOn(settings, 'getSavedMemos').mockResolvedValue(entries)
    vi.spyOn(recordStore, 'getMemoConflicts').mockResolvedValue([])
    vi.spyOn(recordStore, 'getRecordConflicts').mockResolvedValue([])
    const listeners = new Map<string, (event: { payload: string }) => Promise<void> | void>()
    listenMock.mockImplementation(async (eventName: string, cb: (event: { payload: string }) => Promise<void> | void) => {
      listeners.set(eventName, cb)
      return vi.fn()
    })

    await act(async () => root.render(<MainInterface />))
    expect(invokeMock).toHaveBeenCalledWith('sync_memo_font_size_menu', { fontSize: 17 })
    const handler = listeners.get('memos_font_size_action')
    expect(handler).toBeTypeOf('function')

    await act(async () => { await handler!({ payload: 'increase' }) })
    expect(await settings.getMemoTypographyPreferences()).toEqual({ fontFamily: 'system', fontSize: 18 })
    expect(invokeMock).toHaveBeenLastCalledWith('sync_memo_font_size_menu', { fontSize: 18 })

    await act(async () => { await handler!({ payload: 'set:14' }) })
    expect(await settings.getMemoTypographyPreferences()).toEqual({ fontFamily: 'system', fontSize: 14 })
    expect(invokeMock).toHaveBeenLastCalledWith('sync_memo_font_size_menu', { fontSize: 14 })

    await act(async () => { await handler!({ payload: 'decrease' }) })
    expect(await settings.getMemoTypographyPreferences()).toEqual({ fontFamily: 'system', fontSize: 13 })

    await act(async () => { await handler!({ payload: 'reset' }) })
    expect(await settings.getMemoTypographyPreferences()).toEqual({ fontFamily: 'system', fontSize: 17 })
    expect(invokeMock).toHaveBeenLastCalledWith('sync_memo_font_size_menu', { fontSize: 17 })
  })

  it('wraps selected memo text in ==highlight== on Cmd+Shift+H', async () => {
    await act(async () => root.render(<MainInterface />))
    const textarea = container.querySelector<HTMLTextAreaElement>('.main-edit-body')!
    textarea.focus()
    textarea.setSelectionRange(2, 6) // "三码校验" inside "讨论三码校验"
    await act(async () => {
      textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'h', metaKey: true, shiftKey: true, bubbles: true, cancelable: true }))
    })
    expect(textarea.value).toBe('讨论==三码校验==')
  })

  it('shows indented folder tree in cascading Move submenu and supports unfiling', async () => {
    await settings.saveMemoFolders(['Daily', 'Daily/11月', 'Daily/11月/11月 W3', 'Notes'])
    localStorage.setItem('memos_saved_list', JSON.stringify([
      {
        id: 'memo-a',
        path: '2026-11-30-a.md',
        body: '# 今日复盘\n正文内容',
        folder: 'Daily/11月',
        savedAt: '2026-11-30T10:00:00.000Z',
      },
    ]))
    await act(async () => root.render(<MainInterface />))
    const allBtn = [...container.querySelectorAll<HTMLButtonElement>('.main-folder-item')].find((b) => b.textContent?.startsWith('全部'))!
    await act(async () => allBtn.click())
    const row = container.querySelector<HTMLButtonElement>('.main-memo-row')!
    await act(async () => {
      row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 120, clientY: 120 }))
    })
    const mainMenu = container.querySelector('.main-memo-context-menu')!
    expect(mainMenu.textContent).not.toContain('移至「')
    const moveTrigger = mainMenu.querySelector<HTMLButtonElement>('.context-menu-submenu-trigger')!
    expect(moveTrigger.textContent).toBe('移至')
    expect(moveTrigger.getAttribute('aria-expanded')).toBe('false')

    await act(async () => moveTrigger.click())
    expect(moveTrigger.getAttribute('aria-expanded')).toBe('true')
    const submenu = container.querySelector<HTMLDivElement>('.main-memo-context-submenu')!
    expect(submenu).toBeTruthy()
    const folderButtons = [...submenu.querySelectorAll<HTMLButtonElement>('.context-submenu-folder-item')]
    expect(folderButtons.map((b) => b.textContent)).toEqual(['Daily', '11月', '11月 W3', 'Notes'])
    expect(folderButtons.map((b) => b.style.getPropertyValue('--folder-depth'))).toEqual(['0', '1', '2', '0'])
    // Current folder「Daily/11月」is disabled with checkmark
    expect(folderButtons[1].disabled).toBe(true)
    expect(folderButtons[1].querySelector('.context-submenu-check')).toBeTruthy()

    // Move to nested child folder「11月 W3」
    await act(async () => folderButtons[2].click())
    expect(container.querySelector('.main-memo-context-submenu')).toBeNull()
    const afterMove = JSON.parse(localStorage.getItem('memos_saved_list') || '[]')
    expect(afterMove[0].folder).toBe('Daily/11月/11月 W3')

    // Re-open submenu and click「移出文件夹」
    const updatedRow = container.querySelector<HTMLButtonElement>('.main-memo-row')!
    await act(async () => {
      updatedRow.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 120, clientY: 120 }))
    })
    await act(async () => {
      container.querySelector<HTMLButtonElement>('.context-menu-submenu-trigger')!.click()
    })
    const unfileBtn = container.querySelector<HTMLButtonElement>('.context-submenu-unfile-item')!
    expect(unfileBtn.textContent).toBe('移出文件夹')
    await act(async () => unfileBtn.click())
    const afterUnfile = JSON.parse(localStorage.getItem('memos_saved_list') || '[]')
    expect(afterUnfile[0].folder).toBeUndefined()
  })

  it('opens live-preview Export modal with template switching and all 4 export formats', async () => {
    localStorage.setItem(
      'memos_saved_list',
      JSON.stringify([
        {
          id: 'memo-exp-1',
          path: '2026-11-30-100000-exp.md',
          body: '积极浪漫化我们的生活\n\n## 第一节\n这是一段==高亮内容==。\n\n## 第二节\n继续记录。',
          tags: ['生活'],
          folder: 'Daily',
          savedAt: '2026-11-30T10:00:00.000Z',
        },
      ]),
    )
    localStorage.removeItem('memos_export_prefs_v1')

    await act(async () => {
      root.render(<MainInterface />)
    })
    await act(async () => {
      await Promise.resolve()
    })

    const row = container.querySelector<HTMLButtonElement>('.main-memo-row')!
    await act(async () => {
      row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 120, clientY: 120 }))
    })
    const exportMenuBtn = [...container.querySelectorAll<HTMLButtonElement>('.main-memo-context-menu button')].find(
      (b) => b.textContent?.includes('导出…'),
    )!
    expect(exportMenuBtn).toBeTruthy()

    await act(async () => exportMenuBtn.click())
    const dialog = container.querySelector<HTMLDivElement>('[aria-label="导出 Memo"]')!
    expect(dialog).toBeTruthy()

    // Default template is 纸感书卷 (#f5f4ed) with live iframe preview
    const getPreviewSrcDoc = () =>
      dialog.querySelector<HTMLIFrameElement>('.memo-export-preview-frame')?.getAttribute('srcdoc') || ''
    expect(getPreviewSrcDoc()).toContain('--page-bg: #f5f4ed;')
    expect(getPreviewSrcDoc()).toContain('<mark>高亮内容</mark>')
    expect(getPreviewSrcDoc()).toContain('目录速览')

    // Switch template to 极简白纸 and verify live preview updates immediately
    const minimalTplBtn = [...dialog.querySelectorAll<HTMLButtonElement>('.memo-export-template-card')].find((b) =>
      b.textContent?.includes('极简白纸'),
    )!
    await act(async () => minimalTplBtn.click())
    expect(getPreviewSrcDoc()).toContain('--page-bg: #ffffff;')

    // Switch template to 暖灰卡片 and format to 分享长图
    const cardTplBtn = [...dialog.querySelectorAll<HTMLButtonElement>('.memo-export-template-card')].find((b) =>
      b.textContent?.includes('暖灰卡片'),
    )!
    const pngFormatBtn = [...dialog.querySelectorAll<HTMLButtonElement>('.memo-export-format-btn')].find((b) =>
      b.textContent?.includes('分享长图'),
    )!
    await act(async () => {
      cardTplBtn.click()
      pngFormatBtn.click()
    })
    expect(getPreviewSrcDoc()).toContain('--page-bg: #eceae2;')
    expect(dialog.querySelector('.memo-export-preview-file')?.textContent).toBe('积极浪漫化我们的生活.png')

    // Switch format to Markdown and verify raw markdown preview replaces iframe
    const mdFormatBtn = [...dialog.querySelectorAll<HTMLButtonElement>('.memo-export-format-btn')].find((b) =>
      b.textContent?.includes('Markdown'),
    )!
    await act(async () => mdFormatBtn.click())
    expect(dialog.querySelector('.memo-export-preview-frame')).toBeNull()
    expect(dialog.querySelector('.memo-export-md-preview')?.textContent).toContain('积极浪漫化我们的生活')

    // Close modal via Escape
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
    })
    expect(container.querySelector('[aria-label="导出 Memo"]')).toBeNull()
  })

  it('supports Ctrl+= / Ctrl+- / Ctrl+0 font size shortcuts for Windows compatibility', async () => {
    localStorage.setItem(
      'memos_saved_list',
      JSON.stringify([
        {
          id: 'memo-win-font',
          path: '2026-11-30-100500-win.md',
          body: 'Windows 快捷键测试\n正文',
          tags: [],
          savedAt: '2026-11-30T10:05:00.000Z',
        },
      ]),
    )
    localStorage.removeItem('memos_typography_prefs')

    await act(async () => {
      root.render(<MainInterface />)
    })
    await act(async () => {
      await Promise.resolve()
    })

    // Default 17px -> Ctrl+= -> 18px
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: '=', ctrlKey: true, bubbles: true }))
    })
    await act(async () => {
      await Promise.resolve()
    })
    expect(container.querySelector('.main-toast')?.textContent).toContain('18px')

    // Ctrl+- -> 17px -> Ctrl+- -> 16px
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: '-', ctrlKey: true, bubbles: true }))
    })
    await act(async () => {
      await Promise.resolve()
    })
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: '-', ctrlKey: true, bubbles: true }))
    })
    await act(async () => {
      await Promise.resolve()
    })
    expect(container.querySelector('.main-toast')?.textContent).toContain('16px')

    // Ctrl+0 -> reset to default 17px
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: '0', ctrlKey: true, bubbles: true }))
    })
    await act(async () => {
      await Promise.resolve()
    })
    expect(container.querySelector('.main-toast')?.textContent).toContain('17px')
  })

  it('opens an existing memo side-by-side via Alt+click, edits both panes without overwriting saves, and swaps panes', async () => {
    const updateSpy = vi.spyOn(settings, 'updateSavedMemo')
    localStorage.setItem(
      'memos_saved_list',
      JSON.stringify([
        {
          id: 'memo-left',
          path: '2026-11-30-110000-left.md',
          body: '主文章\n左侧原始内容',
          tags: [],
          folder: 'Notes',
          savedAt: '2026-11-30T11:00:00.000Z',
        },
        {
          id: 'memo-right',
          path: '2026-11-30-100000-right.md',
          body: '对照文章\n右侧原始内容',
          tags: [],
          folder: 'Notes',
          savedAt: '2026-11-30T10:00:00.000Z',
        },
      ]),
    )
    localStorage.setItem('memos_folder_sidebar_collapsed', 'false')

    await act(async () => {
      root.render(<MainInterface />)
    })
    await act(async () => {
      await Promise.resolve()
    })

    // Folder sidebar starts expanded
    expect(container.querySelector('.main-folder-sidebar')).toBeTruthy()
    expect(container.querySelector<HTMLInputElement>('.main-edit-title')?.value).toBe('主文章')

    // Alt+click second memo row -> opens in right side pane and temporarily collapses folder sidebar
    const rightRow = container.querySelector<HTMLButtonElement>('.main-memo-row[data-memo-path="2026-11-30-100000-right.md"]')!
    await act(async () => {
      rightRow.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, altKey: true }))
    })
    expect(container.querySelector('.memo-side-pane')).toBeTruthy()
    expect(container.querySelector('.main-folder-sidebar')).toBeNull()
    expect(container.querySelector('.memo-side-pane')?.textContent).toContain('对照文章')
    expect(rightRow.querySelector('.main-memo-side-badge')?.textContent).toBe('右侧')
    // Left main memo stays unchanged
    expect(container.querySelector<HTMLInputElement>('.main-edit-title')?.value).toBe('主文章')

    // Switch right side pane from preview to edit mode
    const sideEditBtn = container.querySelector<HTMLButtonElement>('button[aria-label="切换右侧为编辑"]')!
    await act(async () => sideEditBtn.click())

    const leftBody = container.querySelector<HTMLTextAreaElement>('.main-edit-body')!
    const rightBody = container.querySelector<HTMLTextAreaElement>('.memo-side-pane-textarea')!
    const setTextareaValue = (el: HTMLTextAreaElement, value: string) => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(el, value)
      el.dispatchEvent(new Event('input', { bubbles: true }))
    }

    // Edit left and right memos back-to-back without waiting -> both must persist independently
    await act(async () => {
      setTextareaValue(leftBody, '左侧更新内容')
      setTextareaValue(rightBody, '右侧更新内容')
    })
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20))
    })

    expect(container.querySelector<HTMLInputElement>('.main-edit-title')?.value).toBe('主文章')
    expect(container.querySelector<HTMLInputElement>('.memo-side-pane-title')?.value).toBe('对照文章')
    const savedPaths = updateSpy.mock.calls.map(([path]) => path)
    expect(savedPaths).toContain('2026-11-30-110000-left.md')
    expect(savedPaths).toContain('2026-11-30-100000-right.md')

    // Swap left and right panes
    const swapBtn = container.querySelector<HTMLButtonElement>('button[aria-label="与左侧主栏互换文章"]')!
    await act(async () => swapBtn.click())
    expect(container.querySelector<HTMLInputElement>('.main-edit-title')?.value).toBe('对照文章')
    expect(container.querySelector<HTMLInputElement>('.memo-side-pane-title')?.value).toBe('主文章')

    // Closing side pane restores auto-collapsed folder sidebar
    const closeBtn = container.querySelector<HTMLButtonElement>('button[aria-label="关闭右侧分屏"]')!
    await act(async () => closeBtn.click())
    expect(container.querySelector('.memo-side-pane')).toBeNull()
    expect(container.querySelector('.main-folder-sidebar')).toBeTruthy()
  })

  it.each([
    { action: 'closing the right pane', deleteFails: false },
    { action: 'a failed deletion', deleteFails: true },
  ])('preserves a pending right-pane edit after $action', async ({ deleteFails }) => {
    let releaseLeftSave!: () => void
    const leftSave = new Promise<void>((resolve) => { releaseLeftSave = resolve })
    const updateSavedMemo = settings.updateSavedMemo
    const updateSpy = vi.spyOn(settings, 'updateSavedMemo').mockImplementation(async (path, patch) => {
      if (path === 'one.md') await leftSave
      return updateSavedMemo(path, patch)
    })
    const rightMarkdownWrites: string[] = []
    invokeMock.mockImplementation(async (command: string, args?: { filename: string; record: { body: string } }) => {
      if (command === 'delete_local_memo' && args?.filename === 'two.md') throw new Error('File is locked')
      if (command === 'save_local_memo' && args?.filename === 'two.md') {
        const committed = (await settings.getSavedMemos()).find((memo) => memo.path === args.filename)
        if (committed?.body !== args.record.body) return null
        rightMarkdownWrites.push(args.record.body)
      }
      return '/tmp/memo.md'
    })

    await act(async () => root.render(<MainInterface />))
    const rightRow = container.querySelector('[data-memo-path="two.md"]')!
    await act(async () => rightRow.dispatchEvent(new MouseEvent('click', { bubbles: true, altKey: true })))
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="切换右侧为编辑"]')!.click())
    await act(async () => typeInto(container.querySelector<HTMLTextAreaElement>('.main-edit-body')!, '左侧更新'))
    expect(updateSpy).toHaveBeenCalledWith('one.md', expect.anything())
    await act(async () => typeInto(container.querySelector<HTMLTextAreaElement>('.memo-side-pane-textarea')!, '右侧更新'))
    if (deleteFails) {
      await act(async () => rightRow.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true })))
      const deleteItem = [...container.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')]
        .find((item) => item.textContent?.includes('删除 Memo'))!
      await act(async () => deleteItem.click())
      await act(async () => container.querySelector<HTMLButtonElement>('.delete-confirm-actions .is-destructive')!.click())
    } else {
      await act(async () => container.querySelector<HTMLButtonElement>('.memo-side-pane [aria-label="关闭右侧分屏"]')!.click())
    }
    expect(rightMarkdownWrites).toEqual([])

    await act(async () => releaseLeftSave())
    expect(rightMarkdownWrites).toEqual(['个人想法\n右侧更新'])
    if (deleteFails) {
      expect(container.querySelector('.main-toast')?.textContent).toBe('删除 Memo 失败')
      expect((await settings.getSavedMemos()).find((memo) => memo.path === 'two.md')?.body).toBe('个人想法\n右侧更新')
    }
  })

  it('creates a new memo in the right side pane with Shift+Cmd+N, inserts main memo link, and stays mutually exclusive with single-doc split preview', async () => {
    localStorage.setItem(
      'memos_saved_list',
      JSON.stringify([
        {
          id: 'memo-source',
          path: '2026-11-30-120000-source.md',
          body: '原始阅读文章\n第一段内容',
          tags: [],
          folder: 'Daily',
          savedAt: '2026-11-30T12:00:00.000Z',
        },
      ]),
    )

    await act(async () => {
      root.render(<MainInterface />)
    })
    await act(async () => {
      await Promise.resolve()
    })

    // Shift+Cmd+N creates a brand new memo directly in the side pane
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'n', metaKey: true, shiftKey: true, bubbles: true }))
    })
    await act(async () => {
      await Promise.resolve()
    })

    expect(container.querySelector('.memo-side-pane')).toBeTruthy()
    expect(container.querySelector<HTMLInputElement>('.main-edit-title')?.value).toBe('原始阅读文章')
    const sideTitle = container.querySelector<HTMLInputElement>('.memo-side-pane-title')!
    expect(sideTitle.value).toBe('')

    // Insert link to the left main article inside the right side pane
    const insertRefBtn = container.querySelector<HTMLButtonElement>('button[aria-label="插入左侧文章引用"]')!
    await act(async () => insertRefBtn.click())
    const sideBody = container.querySelector<HTMLTextAreaElement>('.memo-side-pane-textarea')!
    expect(sideBody.value).toContain('[原始阅读文章](memo://memo-source)')

    // Entering zen mode keeps the side pane open and widens the zen container
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'f', metaKey: true, shiftKey: true, bubbles: true }))
    })
    expect(container.querySelector('.main-interface.is-zen-mode')).toBeTruthy()
    expect(container.querySelector('.main-reading-pane.has-side-pane')).toBeTruthy()
    expect(container.querySelector('.memo-side-pane')).toBeTruthy()

    // Opening the side-pane switcher and pressing Escape closes the picker first without exiting zen mode
    const switcherBtn = container.querySelector<HTMLButtonElement>('button[aria-label="切换右侧文章"]')!
    await act(async () => switcherBtn.click())
    expect(container.querySelector('.memo-side-pane-picker')).toBeTruthy()
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    })
    expect(container.querySelector('.memo-side-pane-picker')).toBeNull()
    expect(container.querySelector('.main-interface.is-zen-mode')).toBeTruthy()

    // Exit zen mode
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'f', metaKey: true, shiftKey: true, bubbles: true }))
    })
    expect(container.querySelector('.main-interface.is-zen-mode')).toBeNull()

    // Switching main reading mode to single-doc split preview (Cmd+2) closes the side pane
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: '2', metaKey: true, bubbles: true }))
    })
    expect(container.querySelector('.memo-side-pane')).toBeNull()
    expect(container.querySelector('.main-reading-body.is-split')).toBeTruthy()
  })

  it('keeps highlight overlay and body textarea aligned on scrollbar width and scroll offsets', async () => {
    const fsModuleName = 'node:fs'
    const { readFileSync } = (await import(/* @vite-ignore */ fsModuleName)) as {
      readFileSync: (path: string, encoding: 'utf8') => string
    }
    const css = readFileSync('src/styles/main-interface.css', 'utf8')
    const hlRule = css.match(/^\.main-edit-highlight-layer\s*\{([^}]*)\}/m)?.[1] || ''
    const bodyRule = css.match(/^\.main-edit-body\s*\{([^}]*)\}/m)?.[1] || ''
    const hlScrollbarRule = css.match(/^\.main-edit-highlight-layer::-webkit-scrollbar\s*\{([^}]*)\}/m)?.[1] || ''

    expect(hlRule).toContain('overflow-y: scroll;')
    expect(bodyRule).toContain('overflow-y: scroll;')
    expect(hlRule).not.toContain('scrollbar-width: none')
    expect(hlScrollbarRule).not.toContain('display: none')
    expect(hlScrollbarRule).toContain('width: 4px;')
    expect(hlRule).toContain('tab-size: 8;')
    expect(bodyRule).toContain('tab-size: 8;')
    expect(bodyRule).toContain('font-family: var(--memo-font-family, inherit);')

    localStorage.setItem(
      'memos_saved_entries',
      JSON.stringify([
        {
          id: 'memo-align',
          path: '2026-12-09-align.md',
          body: '对齐测试\n第一行\n第二行',
          tags: [],
          folder: 'Daily',
          savedAt: '2026-12-09T09:00:00.000Z',
          updatedAt: '2026-12-09T09:00:00.000Z',
        },
      ]),
    )

    await act(async () => {
      root.render(<MainInterface />)
    })

    const textarea = container.querySelector<HTMLTextAreaElement>('.main-edit-body')!
    const highlight = container.querySelector<HTMLDivElement>('.main-edit-highlight-layer')!
    expect(textarea).not.toBeNull()
    expect(highlight).not.toBeNull()

    textarea.scrollTop = 120
    textarea.scrollLeft = 8
    await act(async () => {
      textarea.dispatchEvent(new Event('scroll'))
    })
    expect(highlight.scrollTop).toBe(120)
    expect(highlight.scrollLeft).toBe(8)

    textarea.scrollTop = 160
    await act(async () => {
      typeInto(textarea, '第一行\n第二行\n第三行')
    })
    expect(highlight.scrollTop).toBe(160)
  })

  it('filters memos by quick date presets and specific calendar date combined with folder selection, following active sort field', async () => {
    const now = new Date()
    const makeLocalIso = (daysOffset: number, hours = 10) => {
      const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() + daysOffset, hours, 0, 0)
      return d.toISOString()
    }
    const lastMonthDate = new Date(now.getFullYear(), now.getMonth() - 1, 15, 10, 0, 0)
    const todayIso = makeLocalIso(0, 11)
    const threeDaysAgoIso = makeLocalIso(-3, 9)
    const sameMonthEarlier = now.getDate() > 8
      ? new Date(now.getFullYear(), now.getMonth(), 1, 9, 0, 0).toISOString()
      : makeLocalIso(-3, 8)
    const lastMonthIso = lastMonthDate.toISOString()

    localStorage.setItem('memos_saved_list', JSON.stringify([
      { id: 'm-today-work', path: 'today-work.md', body: '今日工作\n正文', tags: [], folder: '工作', savedAt: todayIso, updatedAt: todayIso },
      { id: 'm-3d-work', path: '3d-work.md', body: '三天前工作\n正文', tags: [], folder: '工作', savedAt: threeDaysAgoIso, updatedAt: threeDaysAgoIso },
      { id: 'm-today-life', path: 'today-life.md', body: '今日生活\n正文', tags: [], folder: '生活', savedAt: todayIso, updatedAt: todayIso },
      { id: 'm-old-edited-today', path: 'old-edited.md', body: '旧文今改\n正文', tags: [], folder: '工作', savedAt: lastMonthIso, updatedAt: todayIso },
      { id: 'm-month-life', path: 'month-life.md', body: '本月生活\n正文', tags: [], folder: '生活', savedAt: sameMonthEarlier, updatedAt: sameMonthEarlier },
    ]))

    await act(async () => root.render(<MainInterface />))

    const rowTitles = () => [...container.querySelectorAll('.main-memo-row strong')].map((el) => el.textContent)
    const folderBtn = (name: string) => [...container.querySelectorAll<HTMLButtonElement>('.main-folder-item')]
      .find((btn) => btn.querySelector('.main-folder-name')?.textContent === name)!
    const presetBtn = (label: string) => [...container.querySelectorAll<HTMLButtonElement>('.main-folder-date-preset')]
      .find((btn) => btn.textContent === label)!

    expect(rowTitles()).toHaveLength(5)

    // Click "今天" preset -> filters by savedAt (default sort field)
    await act(async () => presetBtn('今天').click())
    expect(presetBtn('今天').getAttribute('aria-pressed')).toBe('true')
    expect(rowTitles()).toEqual(expect.arrayContaining(['今日工作', '今日生活']))
    expect(rowTitles()).toHaveLength(2)
    expect(folderBtn('全部').querySelector('.main-folder-count')?.textContent).toBe('2')
    expect(folderBtn('工作').querySelector('.main-folder-count')?.textContent).toBe('1')
    expect(folderBtn('生活').querySelector('.main-folder-count')?.textContent).toBe('1')
    expect(container.querySelector('.main-date-filter-chip-text')?.textContent).toBe('创建时间：今天')

    // Combine with folder selection: click "工作" keeps the date filter active
    await act(async () => folderBtn('工作').click())
    expect(rowTitles()).toEqual(['今日工作'])
    expect(presetBtn('今天').getAttribute('aria-pressed')).toBe('true')

    // Switch sort field to updatedAt -> "旧文今改" (saved last month, updated today) now matches "今天"
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Memo 排序方式"]')!.click())
    const updatedDescOption = [...container.querySelectorAll<HTMLButtonElement>('.choice-picker-menu button')]
      .find((btn) => btn.textContent?.includes('按修改时间 · 降序'))!
    await act(async () => updatedDescOption.click())
    expect(container.querySelector('.main-date-filter-chip-text')?.textContent).toBe('修改时间：今天')
    expect(rowTitles()).toEqual(expect.arrayContaining(['今日工作', '旧文今改']))
    expect(rowTitles()).toHaveLength(2)

    // Switch back to savedAt and click "近7天"
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Memo 排序方式"]')!.click())
    const savedDescOption = [...container.querySelectorAll<HTMLButtonElement>('.choice-picker-menu button')]
      .find((btn) => btn.textContent?.includes('按创建时间 · 降序'))!
    await act(async () => savedDescOption.click())
    await act(async () => presetBtn('近7天').click())
    expect(rowTitles()).toEqual(expect.arrayContaining(['今日工作', '三天前工作']))
    expect(rowTitles()).toHaveLength(2)

    // Clicking active preset toggles it off
    await act(async () => presetBtn('近7天').click())
    expect(container.querySelector('.main-date-filter-chip')).toBeNull()
    expect(rowTitles()).toHaveLength(3)

    // Select a specific date via calendar DatePicker (lastMonthDate: 15th of previous month)
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="筛选具体日期"]')!.click())
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="上个月"]')!.click())
    const targetDayLabel = `${lastMonthDate.getFullYear()}年${lastMonthDate.getMonth() + 1}月${lastMonthDate.getDate()}日`
    await act(async () => container.querySelector<HTMLButtonElement>(`[aria-label="${targetDayLabel}"]`)!.click())
    expect(rowTitles()).toEqual(['旧文今改'])

    // Switch to "生活" folder where that date has 0 memos -> shows empty state with clear button
    await act(async () => folderBtn('生活').click())
    expect(rowTitles()).toHaveLength(0)
    expect(container.querySelector('.main-list-empty')?.textContent).toContain('当前日期筛选')
    await act(async () => container.querySelector<HTMLButtonElement>('.main-list-empty-action')!.click())
    expect(container.querySelector('.main-date-filter-chip')).toBeNull()
    expect(rowTitles()).toHaveLength(2)

    // Single row has only "今天", "近7天" and an icon-only calendar button
    expect([...container.querySelectorAll('.main-folder-date-preset')].map((el) => el.textContent)).toEqual(['今天', '近7天'])
    const calendarTrigger = container.querySelector<HTMLButtonElement>('[aria-label="筛选具体日期"]')!
    expect(calendarTrigger.textContent?.trim()).toBe('')

    // Activating a date filter then turning off the toggle in Settings clears and hides it
    await act(async () => presetBtn('今天').click())
    expect(container.querySelector('.main-date-filter-chip')).not.toBeNull()
    await act(async () => container.querySelector<HTMLButtonElement>('.main-settings-trigger')!.click())
    const toggleSwitch = container.querySelector<HTMLButtonElement>('[role="switch"][aria-label="文件夹日期筛选"]')!
    expect(toggleSwitch.getAttribute('aria-checked')).toBe('true')
    await act(async () => toggleSwitch.click())
    expect(toggleSwitch.getAttribute('aria-checked')).toBe('false')
    expect(localStorage.getItem('memos_folder_date_filter_enabled')).toBe('false')
    await act(async () => container.querySelector<HTMLButtonElement>('.main-settings-trigger')!.click())
    expect(container.querySelector('.main-folder-date-section')).toBeNull()
    expect(container.querySelector('.main-date-filter-chip')).toBeNull()

    // Turning it back on in Settings restores the date filter bar
    await act(async () => container.querySelector<HTMLButtonElement>('.main-settings-trigger')!.click())
    await act(async () => container.querySelector<HTMLButtonElement>('[role="switch"][aria-label="文件夹日期筛选"]')!.click())
    await act(async () => container.querySelector<HTMLButtonElement>('.main-settings-trigger')!.click())
    expect(container.querySelector('.main-folder-date-section')).not.toBeNull()
  })
})
