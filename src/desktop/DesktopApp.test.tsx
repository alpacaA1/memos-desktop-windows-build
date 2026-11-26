import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import React from 'react'
import { createRoot } from 'react-dom/client'
import { act } from 'react'
import { DesktopApp } from './DesktopApp'
import * as settingsModule from '../shared/settings'

// Configure react act environment
// @ts-expect-error global React flag
globalThis.IS_REACT_ACT_ENVIRONMENT = true

// Mock @tauri-apps/api/core
const mockInvoke = vi.fn().mockResolvedValue(null)
const listenMock = vi.fn().mockResolvedValue(() => {})
vi.mock('@tauri-apps/api/event', () => ({ listen: (...args: unknown[]) => listenMock(...args) }))
vi.mock('@tauri-apps/api/core', () => ({
  invoke: (...args: unknown[]) => mockInvoke(...args),
}))

function setInputValue(input: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const prototype =
    input instanceof HTMLTextAreaElement
      ? window.HTMLTextAreaElement.prototype
      : window.HTMLInputElement.prototype
  const setter = Object.getOwnPropertyDescriptor(prototype, 'value')?.set
  setter?.call(input, value)
  input.dispatchEvent(new Event('input', { bubbles: true }))
  input.dispatchEvent(new Event('change', { bubbles: true }))
}

describe('DesktopApp', () => {
  let container: HTMLDivElement

  beforeEach(() => {
    mockInvoke.mockClear()
    listenMock.mockClear()
    mockInvoke.mockImplementation(async (cmd: string) => cmd === 'save_local_memo' ? '/tmp/test-memo.md' : null)
    localStorage.clear()

    Object.defineProperty(window, 'matchMedia', {
      writable: true,
      value: vi.fn().mockImplementation((query) => ({
        matches: false,
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    })

    container = document.createElement('div')
    document.body.appendChild(container)
  })

  afterEach(() => {
    document.body.removeChild(container)
    Reflect.deleteProperty(window, '__TAURI_INTERNALS__')
    vi.restoreAllMocks()
  })

  async function renderApp() {
    let root: ReturnType<typeof createRoot>
    await act(async () => {
      root = createRoot(container)
      root.render(<DesktopApp />)
    })
    // Flush promises
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50))
    })
    return root!
  }

  it('opens a collapsed Todo through its global shortcut and preserves both drafts', async () => {
    let handler: (event: { payload: string }) => void = () => {}
    const unlisten = vi.fn()
    listenMock.mockImplementation(async (_name, callback) => { handler = callback; return unlisten })
    Object.defineProperty(window, '__TAURI_INTERNALS__', { configurable: true, value: {} })
    vi.spyOn(settingsModule, 'getSavedMemos').mockResolvedValue([])
    const root = await renderApp()
    await act(async () => setInputValue(container.querySelector('textarea')!, 'Memo 草稿'))
    await act(async () => handler({ payload: 'todo' }))
    await act(async () => setInputValue(container.querySelector('textarea')!, 'Todo 草稿'))
    await act(async () => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })))
    expect(container.querySelector('.desktop-bubble-btn')).not.toBeNull()
    await act(async () => handler({ payload: 'todo' }))
    expect(container.querySelector<HTMLTextAreaElement>('textarea')?.value).toBe('Todo 草稿')
    await act(async () => handler({ payload: 'memo' }))
    expect(container.querySelector<HTMLTextAreaElement>('textarea')?.value).toBe('Memo 草稿')
    expect(mockInvoke).toHaveBeenCalledWith('set_panel_state', { expanded: true })
    await act(async () => root.unmount())
    expect(unlisten).toHaveBeenCalled()
  })

  it('renders expanded card by default with mode tabs', async () => {
    await renderApp()

    expect(container.querySelector('.desktop-panel-card')).not.toBeNull()

    const tabs = container.querySelectorAll('.capture-mode-tabs button')
    expect(tabs.length).toBe(2)
    expect(tabs[0].textContent).toBe('Memo')
    expect(tabs[0].classList.contains('is-active')).toBe(true)
    expect(tabs[1].textContent).toBe('Todo')
    expect(tabs[1].classList.contains('is-active')).toBe(false)
  })

  it('starts as a quiet bubble after login autostart', async () => {
    mockInvoke.mockImplementation(async (cmd: string) => cmd === 'is_autostart_launch')
    await renderApp()

    expect(container.querySelector('.desktop-bubble-container')).not.toBeNull()
    const commands = mockInvoke.mock.calls.map(([cmd]) => cmd)
    expect(commands.indexOf('set_panel_state')).toBeGreaterThan(commands.indexOf('is_autostart_launch'))
    expect(commands.indexOf('show_autostart_bubble')).toBeGreaterThan(commands.indexOf('set_panel_state'))
  })

  it('collapses into bubble on Escape key press, and expands on bubble click', async () => {
    await renderApp()

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
    })

    expect(mockInvoke).toHaveBeenCalledWith('set_panel_state', { expanded: false })
    expect(container.querySelector('.desktop-bubble-container')).not.toBeNull()
    expect(container.querySelector('.desktop-panel-card')).toBeNull()

    // Click bubble button to expand again
    const bubbleBtn = container.querySelector('.desktop-bubble-btn') as HTMLButtonElement
    expect(bubbleBtn).not.toBeNull()

    await act(async () => {
      bubbleBtn.click()
    })

    expect(mockInvoke).toHaveBeenCalledWith('set_panel_state', { expanded: true })
    expect(container.querySelector('.desktop-panel-card')).not.toBeNull()
    expect(container.querySelector('.desktop-bubble-container')).toBeNull()
  })

  it('expands only once for a full bubble mouse click', async () => {
    await renderApp()
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
    })
    mockInvoke.mockClear()
    listenMock.mockClear()

    const bubbleBtn = container.querySelector('.desktop-bubble-btn') as HTMLButtonElement
    await act(async () => {
      bubbleBtn.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0, screenX: 100, screenY: 100 }))
      window.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, button: 0, screenX: 100, screenY: 100 }))
      bubbleBtn.dispatchEvent(new MouseEvent('click', { bubbles: true, button: 0 }))
    })

    expect(mockInvoke.mock.calls.filter(([cmd]) => cmd === 'set_panel_state')).toEqual([
      ['set_panel_state', { expanded: true }],
    ])
  })

  it('keeps settings in the main interface and collapses on Escape', async () => {
    await renderApp()
    expect(container.querySelector('button[title="设置"]')).toBeNull()
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
    })
    expect(mockInvoke).toHaveBeenCalledWith('set_panel_state', { expanded: false })
    expect(container.querySelector('.desktop-bubble-container')).not.toBeNull()
  })

  it('switches between Memo and Todo tabs properly', async () => {
    await renderApp()

    const todoTabBtn = container.querySelectorAll('.capture-mode-tabs button')[1] as HTMLButtonElement
    await act(async () => {
      todoTabBtn.click()
    })

    expect(todoTabBtn.classList.contains('is-active')).toBe(true)
    expect(container.querySelector('.memo-editor.is-todo')).not.toBeNull()
    expect(container.querySelector('.todo-composer')).not.toBeNull()

    const memoTabBtn = container.querySelectorAll('.capture-mode-tabs button')[0] as HTMLButtonElement
    await act(async () => {
      memoTabBtn.click()
    })

    expect(memoTabBtn.classList.contains('is-active')).toBe(true)
    expect(container.querySelector('.memo-editor.is-todo')).toBeNull()
    expect(container.querySelector('.todo-composer')).toBeNull()
  })

  it('allows saving a memo and shows success status', async () => {
    const addMemoSpy = vi.spyOn(settingsModule, 'addSavedMemo')
    await renderApp()

    const textarea = container.querySelector('textarea') as HTMLTextAreaElement
    expect(textarea).not.toBeNull()

    await act(async () => {
      setInputValue(textarea, '测试桌面端 Memo 保存')
    })

    const saveBtn = container.querySelector('.memo-actions button') as HTMLButtonElement
    expect(saveBtn).not.toBeNull()

    await act(async () => {
      saveBtn.click()
    })
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50))
    })

    expect(addMemoSpy).toHaveBeenCalledWith(expect.objectContaining({ folder: '其他' }))
    expect(JSON.parse(localStorage.getItem('memos_folders_list') || '[]')).toContain('其他')
    expect(container.querySelector('.status-message')?.textContent).toContain('Memo 已保存到本地')
  })

  it('keeps an unfinished memo across modes and reopening, then starts blank after completion', async () => {
    const root = await renderApp()
    await act(async () => {
      setInputValue(container.querySelector('textarea') as HTMLTextAreaElement, '会议中的持续记录')
    })
    expect(JSON.parse(localStorage.getItem('memos_active_memo_draft') || '{}').body).toBe('会议中的持续记录')

    const tabs = container.querySelectorAll('.capture-mode-tabs button')
    await act(async () => { (tabs[1] as HTMLButtonElement).click() })
    await act(async () => {
      setInputValue(container.querySelector('textarea') as HTMLTextAreaElement, '临时待办')
    })
    await act(async () => { (tabs[0] as HTMLButtonElement).click() })
    expect((container.querySelector('textarea') as HTMLTextAreaElement).value).toBe('会议中的持续记录')

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
    })
    const bubble = container.querySelector('.desktop-bubble-btn') as HTMLButtonElement
    await act(async () => { bubble.click() })
    expect((container.querySelector('textarea') as HTMLTextAreaElement).value).toBe('会议中的持续记录')

    await act(async () => {
      (container.querySelector('.memo-actions button') as HTMLButtonElement).click()
    })
    expect(localStorage.getItem('memos_active_memo_draft')).toBeNull()
    expect((container.querySelector('textarea') as HTMLTextAreaElement).value).toBe('')

    await act(async () => root.unmount())
    await renderApp()
    expect((container.querySelector('textarea') as HTMLTextAreaElement).value).toBe('')
  })

  it('undoes and redoes memo text edits with keyboard shortcuts', async () => {
    await renderApp()
    const textarea = container.querySelector('textarea') as HTMLTextAreaElement
    await act(async () => { setInputValue(textarea, '第一句') })
    await act(async () => { setInputValue(textarea, '第一句，第二句') })

    await act(async () => {
      textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', metaKey: true, bubbles: true }))
    })
    expect(textarea.value).toBe('第一句')

    await act(async () => {
      textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', metaKey: true, shiftKey: true, bubbles: true }))
    })
    expect(textarea.value).toBe('第一句，第二句')
  })

  it('undoes editor shortcuts without mixing Memo and Todo histories', async () => {
    await renderApp()
    const textarea = container.querySelector('textarea') as HTMLTextAreaElement
    await act(async () => { setInputValue(textarea, '会议') })
    textarea.setSelectionRange(textarea.value.length, textarea.value.length)
    await act(async () => {
      textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }))
    })
    expect(textarea.value).toBe('会议  ')
    await act(async () => {
      textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', metaKey: true, bubbles: true }))
    })
    expect(textarea.value).toBe('会议')

    const tabs = container.querySelectorAll('.capture-mode-tabs button')
    await act(async () => { (tabs[1] as HTMLButtonElement).click() })
    await act(async () => { setInputValue(textarea, '待办') })
    await act(async () => {
      textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', metaKey: true, bubbles: true }))
    })
    expect(textarea.value).toBe('')
    await act(async () => { (tabs[0] as HTMLButtonElement).click() })
    expect(textarea.value).toBe('会议')
  })

  it('keeps the Todo popup as a record-only entry and saves to the current local day', async () => {
    const addTodoSpy = vi.spyOn(settingsModule, 'addTodoItem')
    await renderApp()
    await act(async () => (container.querySelectorAll('.capture-mode-tabs button')[1] as HTMLButtonElement).click())

    expect(container.querySelector('.popup-todo-day')).toBeNull()
    expect(container.querySelector('.popup-todo-panel')).toBeNull()
    expect(container.querySelector('.popup-todo-calendar')).toBeNull()
    expect(container.querySelector('.popup-todo-item')).toBeNull()

    const textarea = container.querySelector('textarea') as HTMLTextAreaElement
    const addButton = container.querySelector('.todo-composer .memo-actions button') as HTMLButtonElement
    expect(addButton.textContent).toContain('新增 Todo')
    expect(addButton.disabled).toBe(true)

    await act(async () => setInputValue(textarea, '今天的新 Todo'))
    expect(addButton.disabled).toBe(false)
    await act(async () => addButton.click())

    const today = new Date()
    const localDay = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`
    expect(addTodoSpy).toHaveBeenCalledWith(expect.objectContaining({ text: '今天的新 Todo', date: localDay }))
    expect(textarea.value).toBe('')
    expect(container.querySelector('.popup-todo-item')).toBeNull()
    expect(container.querySelector('.status-message')?.textContent).toContain('Todo 已添加到今天')
  })

  it('opens the main interface from the search button', async () => {
    await renderApp()
    const button = container.querySelector('button[title="打开主界面"]') as HTMLButtonElement
    expect(button).not.toBeNull()
    await act(async () => {
      button.click()
    })
    expect(mockInvoke).toHaveBeenCalledWith('open_main_interface', undefined)
  })

  it('supports blur auto-dismiss when configured to collapse or hide', async () => {
    vi.spyOn(settingsModule, 'getSettings').mockResolvedValue({
      ...settingsModule.getDefaultSettings(),
      blurBehavior: 'collapse',
    })

    await renderApp()

    // Trigger blur on window
    await act(async () => {
      window.dispatchEvent(new Event('blur'))
    })

    expect(mockInvoke).toHaveBeenCalledWith('set_panel_state', { expanded: false })
    expect(container.querySelector('.desktop-bubble-container')).not.toBeNull()
  })

  it('saves memo to both local storage and invokes tauri save_local_memo', async () => {
    const addMemoSpy = vi.spyOn(settingsModule, 'addSavedMemo')
    await renderApp()

    const textarea = container.querySelector('textarea') as HTMLTextAreaElement
    await act(async () => {
      setInputValue(textarea, '双写本地 Markdown 测试')
    })

    const saveBtn = container.querySelector('.memo-actions button') as HTMLButtonElement
    await act(async () => {
      saveBtn.click()
    })
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50))
    })

    expect(addMemoSpy).toHaveBeenCalled()
    expect(mockInvoke).toHaveBeenCalledWith(
      'save_local_memo',
      expect.objectContaining({
        content: expect.stringContaining('双写本地 Markdown 测试'),
      }),
    )
    expect(container.querySelector('.status-message')?.textContent).toContain('Memo 已保存到本地')
  })

  it('toggles always on top floating mode and invokes set_always_on_top', async () => {
    await renderApp()

    expect(mockInvoke).toHaveBeenCalledWith('set_always_on_top', { alwaysOnTop: true })

    const pinBtn = container.querySelector('button[aria-label="切换置顶状态"]') as HTMLButtonElement
    expect(pinBtn).not.toBeNull()
    expect(pinBtn.classList.contains('is-active')).toBe(true)

    // Click pin button to toggle off
    await act(async () => {
      pinBtn.click()
    })

    expect(mockInvoke).toHaveBeenCalledWith('set_always_on_top', { alwaysOnTop: false })
    expect(pinBtn.classList.contains('is-active')).toBe(false)
    expect(container.querySelector('.status-message')?.textContent).toContain('已取消置顶')

    // Click pin button to toggle on again
    await act(async () => {
      pinBtn.click()
    })

    expect(mockInvoke).toHaveBeenCalledWith('set_always_on_top', { alwaysOnTop: true })
    expect(pinBtn.classList.contains('is-active')).toBe(true)
    expect(container.querySelector('.status-message')?.textContent).toContain('已开启永远浮在最顶端')
  })

  it('supports bubble drag tracking via native start_drag', async () => {
    await renderApp()

    // Collapse to bubble via Escape
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
    })

    const bubbleContainer = container.querySelector('.desktop-bubble-container') as HTMLDivElement
    expect(bubbleContainer).not.toBeNull()

    // Simulate drag mouse down
    await act(async () => {
      bubbleContainer.dispatchEvent(
        new MouseEvent('mousedown', { bubbles: true, screenX: 100, screenY: 200, button: 0 })
      )
    })

    // Simulate drag move (> 3px)
    await act(async () => {
      window.dispatchEvent(
        new MouseEvent('mousemove', { bubbles: true, screenX: 150, screenY: 250 })
      )
    })

    expect(mockInvoke).toHaveBeenCalledWith('start_drag', undefined)

    await act(async () => {
      window.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }))
    })
  })

  it('does not expand when a click arrives after native bubble dragging', async () => {
    await renderApp()
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
    })
    mockInvoke.mockClear()
    listenMock.mockClear()

    const bubbleBtn = container.querySelector('.desktop-bubble-btn') as HTMLButtonElement
    await act(async () => {
      bubbleBtn.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0, screenX: 100, screenY: 100 }))
      window.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, screenX: 120, screenY: 120 }))
    })

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 250))
    })
    await act(async () => {
      bubbleBtn.dispatchEvent(new MouseEvent('click', { bubbles: true, button: 0, detail: 1 }))
    })

    expect(mockInvoke).toHaveBeenCalledWith('start_drag', undefined)
    expect(mockInvoke.mock.calls.some(([cmd, args]) => cmd === 'set_panel_state' && args?.expanded === true)).toBe(false)
    expect(container.querySelector('.desktop-bubble-container')).not.toBeNull()

    await act(async () => {
      bubbleBtn.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0, screenX: 120, screenY: 120 }))
      window.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, button: 0, screenX: 120, screenY: 120 }))
      bubbleBtn.dispatchEvent(new MouseEvent('click', { bubbles: true, button: 0, detail: 1 }))
    })
    expect(mockInvoke.mock.calls.filter(([cmd, args]) => cmd === 'set_panel_state' && args?.expanded === true)).toHaveLength(1)
  })

  it('does not intercept Enter or Backspace during IME composition in MemoEditor', async () => {
    await renderApp()
    const textarea = container.querySelector<HTMLTextAreaElement>('.memo-textarea')!
    expect(textarea).not.toBeNull()

    await act(async () => {
      textarea.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }))
    })

    const enterEvent = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
    Object.defineProperty(enterEvent, 'isComposing', { value: true })
    await act(async () => {
      textarea.dispatchEvent(enterEvent)
    })
    expect(enterEvent.defaultPrevented).toBe(false)

    const backspaceEvent = new KeyboardEvent('keydown', { key: 'Backspace', bubbles: true, cancelable: true })
    Object.defineProperty(backspaceEvent, 'isComposing', { value: true })
    await act(async () => {
      textarea.dispatchEvent(backspaceEvent)
    })
    expect(backspaceEvent.defaultPrevented).toBe(false)

    await act(async () => {
      textarea.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }))
    })
  })

  it('scrolls MemoEditor textarea to keep caret visible when pressing Enter on a bottom list item', async () => {
    await renderApp()
    const textarea = container.querySelector<HTMLTextAreaElement>('.memo-textarea')!
    expect(textarea).not.toBeNull()

    const initialText = '- 其他功能\n  - 配方切换\n- 料仓\n  - 开启关闭\n- 成品\n  - 二维码解析失败时弹框提示'
    Object.defineProperty(textarea, 'clientHeight', { value: 140, configurable: true })
    Object.defineProperty(textarea, 'scrollHeight', { value: 240, configurable: true })
    textarea.scrollTop = 0

    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!
      setter.call(textarea, initialText)
      textarea.dispatchEvent(new Event('input', { bubbles: true }))
    })

    textarea.setSelectionRange(initialText.length, initialText.length)
    await act(async () => {
      textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    })

    expect(textarea.value).toBe(`${initialText}\n  - `)
    expect(textarea.scrollTop).toBe(100)
  })
})
