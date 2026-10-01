import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MainInterface } from './MainInterface'

// @ts-expect-error React test environment flag
globalThis.IS_REACT_ACT_ENVIRONMENT = true

const invokeMock = vi.fn().mockResolvedValue('/tmp/memo.md')
vi.mock('@tauri-apps/api/core', () => ({ invoke: (...args: unknown[]) => invokeMock(...args) }))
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
    invokeMock.mockClear()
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
  })

  it('shows three top-level entries and filters Memo list', async () => {
    await act(async () => root.render(<MainInterface />))
    const tabs = container.querySelectorAll('.main-section-switch button')
    expect([...tabs].map((tab) => tab.textContent)).toEqual(['Memo', 'Todo', 'Plan'])
    expect(container.querySelectorAll('.main-memo-row')).toHaveLength(2)
    expect([...container.querySelectorAll('.main-reading-actions button')].map((button) => button.getAttribute('aria-label')))
      .toEqual(['复制内容', '删除 Memo'])
    expect(container.querySelectorAll('.main-reading-actions button svg')).toHaveLength(2)
    expect(container.querySelector('.main-app-title')).toBeNull()
    expect(container.querySelector('.main-tag-list')).toBeNull()
    expect(container.querySelector('.main-topbar .main-search')).not.toBeNull()
    expect(container.querySelector('.main-reading-meta .main-edit-title')).not.toBeNull()
    expect(container.querySelector('.main-reading-meta')?.firstElementChild).toBe(container.querySelector('.main-edit-title'))
    expect(container.querySelector('.main-memo-row-heading time')).not.toBeNull()
    await act(async () => typeInto(container.querySelector('.main-search input') as HTMLInputElement, '三码'))
    expect(container.querySelectorAll('.main-memo-row')).toHaveLength(1)
    expect((container.querySelector('.main-edit-body') as HTMLTextAreaElement).value).toContain('三码校验')
    await act(async () => (tabs[2] as HTMLButtonElement).click())
    expect(container.querySelector('.plan-overview')).not.toBeNull()
    expect(container.querySelector('.main-sidebar')).toBeNull()
    expect(container.querySelector('.main-search input')?.getAttribute('aria-label')).toBe('搜索 Plan')
  })

  it('opens settings from the global top-left entry and saves settings for the floating window', async () => {
    await act(async () => root.render(<MainInterface />))
    const trigger = container.querySelector('.main-settings-trigger') as HTMLButtonElement
    expect(trigger?.getAttribute('aria-label')).toBe('设置')
    await act(async () => trigger.click())

    expect(container.querySelector('.main-settings')).not.toBeNull()
    expect(container.querySelector('.main-topbar .main-search')).toBeNull()
    expect(container.querySelectorAll('.main-settings-nav button')).toHaveLength(5)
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
    expect(container.querySelector('.main-toast')?.textContent).toBe('设置已保存')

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

  it('creates a Memo in the main window and focuses its title', async () => {
    await act(async () => root.render(<MainInterface />))
    await act(async () => (container.querySelector('.main-create-button') as HTMLButtonElement).click())
    expect(container.querySelector('.main-create-button')?.textContent).toContain('新建 Memo')
    expect(container.querySelectorAll('.main-memo-row')).toHaveLength(3)
    expect(document.activeElement).toBe(container.querySelector('.main-edit-title'))
    expect((container.querySelector('.main-edit-title') as HTMLInputElement).value).toBe('')
    const saved = JSON.parse(localStorage.getItem('memos_saved_list') || '[]')
    expect(saved).toHaveLength(3)
    expect(invokeMock).toHaveBeenCalledWith('save_local_memo', expect.objectContaining({ filename: saved[0].path }))
  })

  it('deletes a Memo through an in-app confirmation without a browser confirm dialog', async () => {
    const browserConfirm = vi.spyOn(window, 'confirm').mockImplementation(() => { throw new Error('Browser confirm unavailable') })
    try {
      await act(async () => root.render(<MainInterface />))
      await act(async () => (container.querySelector('button[aria-label="删除 Memo"]') as HTMLButtonElement).click())
      expect(container.querySelector('[role="alertdialog"][aria-modal="true"]')?.textContent).toContain('删除这条 Memo')
      expect(container.querySelector('[role="alertdialog"]')?.textContent).toContain('本地 Markdown 文件将被删除')
      expect(browserConfirm).not.toHaveBeenCalled()
      await act(async () => (container.querySelector('.delete-confirm-actions button') as HTMLButtonElement).click())
      expect(container.querySelectorAll('.main-memo-row')).toHaveLength(2)

      await act(async () => typeInto(container.querySelector('.main-edit-body') as HTMLTextAreaElement, '删除前的编辑'))
      await act(async () => (container.querySelector('button[aria-label="删除 Memo"]') as HTMLButtonElement).click())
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
    await act(async () => (container.querySelector('button[aria-label="删除 Memo"]') as HTMLButtonElement).click())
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
    expect(container.querySelector('[role="menu"] [role="menuitem"]')?.textContent).toContain('删除 Memo')
    expect((container.querySelector('.main-edit-title') as HTMLInputElement).value).toBe('会议记录')

    await act(async () => (container.querySelector('[role="menuitem"]') as HTMLButtonElement).click())
    expect(container.querySelector('[role="menu"]')).toBeNull()
    expect(container.querySelector('[role="alertdialog"]')?.textContent).toContain('个人想法')
    await act(async () => (container.querySelector('.delete-confirm-actions button') as HTMLButtonElement).click())
    expect(container.querySelector('[role="alertdialog"]')).toBeNull()
    expect(container.querySelectorAll('.main-memo-row')).toHaveLength(2)

    await act(async () => secondRow.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 120, clientY: 250 })))
    await act(async () => (container.querySelector('[role="menuitem"]') as HTMLButtonElement).click())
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
})
