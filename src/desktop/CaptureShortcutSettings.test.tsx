import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CaptureShortcutSettings } from './CaptureShortcutSettings'
import { shortcutError, shortcutFromKey, type CaptureShortcut, type CaptureShortcutConfig, type CaptureShortcutStatus } from '../shared/capture-shortcuts'
// @ts-expect-error React test environment flag
globalThis.IS_REACT_ACT_ENVIRONMENT = true
const mocks = vi.hoisted(() => ({ invoke: vi.fn(), listen: vi.fn() }))
vi.mock('@tauri-apps/api/core', () => ({ invoke: mocks.invoke }))
vi.mock('@tauri-apps/api/event', () => ({ listen: mocks.listen }))
const defaults: CaptureShortcutConfig = { memo: { code: 'KeyM', ctrl: false, alt: false, shift: true, meta: true }, todo: { code: 'KeyT', ctrl: false, alt: false, shift: true, meta: true } }
const statusFor = (config: CaptureShortcutConfig = defaults): CaptureShortcutStatus => ({ memo: !!config.memo, todo: !!config.todo, detail: '快捷键已就绪', config: structuredClone(config), defaults: structuredClone(defaults), platform: 'macos', editable: true })
describe('capture shortcut settings', () => {
  let container: HTMLDivElement, root: ReturnType<typeof createRoot>
  const message = vi.fn(), dirty = vi.fn(), busy = vi.fn(), unlisten = vi.fn()
  beforeEach(() => {
    vi.clearAllMocks(); mocks.listen.mockResolvedValue(unlisten)
    mocks.invoke.mockImplementation(async (command: string, args: { config: CaptureShortcutConfig }) => command === 'get_capture_shortcut_status' ? statusFor() : command === 'set_capture_shortcuts' ? statusFor(args.config) : null)
    container = document.createElement('div'); document.body.appendChild(container); root = createRoot(container)
  })
  afterEach(async () => { await act(async () => root.unmount()); container.remove() })
  const render = () => act(async () => root.render(<CaptureShortcutSettings onMessage={message} onDirtyChange={dirty} onBusyChange={busy} />))
  const button = (label: string) => [...container.querySelectorAll<HTMLButtonElement>('button')].find((button) => button.textContent === label)!
  const recorder = (mode = 'Memo') => container.querySelector<HTMLButtonElement>(`[aria-label="录入 ${mode} 快捷键"]`)!
  const key = (options: KeyboardEventInit, mode = 'Memo') => act(async () => { recorder(mode).dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...options })) })
  const recordNew = async () => { await act(async () => recorder().click()); await key({ key: 'n', code: 'KeyN', ctrlKey: true, altKey: true }) }

  it('records a new shortcut, saves it immediately and restores the saved configuration on remount', async () => {
    let saved = structuredClone(defaults)
    mocks.invoke.mockImplementation(async (command: string, args: { config: CaptureShortcutConfig }) => {
      if (command === 'set_capture_shortcuts') saved = structuredClone(args.config)
      return command === 'get_capture_shortcut_status' || command === 'set_capture_shortcuts' ? statusFor(saved) : null
    })
    await render(); await recordNew()
    expect(recorder().textContent).toBe('⌃⌥N'); expect(dirty).toHaveBeenLastCalledWith(true)
    await act(async () => button('保存快捷键').click())
    expect(saved.memo).toEqual({ code: 'KeyN', ctrl: true, alt: true, shift: false, meta: false })
    expect(saved.todo).toEqual(defaults.todo); expect(dirty).toHaveBeenLastCalledWith(false)
    await act(async () => root.render(null)); await render()
    expect(recorder().textContent).toBe('⌃⌥N'); expect(message).toHaveBeenCalledWith('快捷键已保存并生效，仅作用于这台电脑')
  })
  it('keeps the unsaved combination and a useful error after a registration failure, then allows retry', async () => {
    await render(); await recordNew()
    mocks.invoke.mockRejectedValueOnce(new Error('Memo 快捷键被占用；原快捷键保留'))
    await act(async () => button('保存快捷键').click())
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('原快捷键保留')
    expect(recorder().textContent).toBe('⌃⌥N'); expect(dirty).toHaveBeenLastCalledWith(true)
    expect(button('保存快捷键').disabled).toBe(false)
    await act(async () => button('保存快捷键').click())
    expect(dirty).toHaveBeenLastCalledWith(false)
  })
  it('captures an already registered native shortcut without leaving settings and blocks duplicate combinations', async () => {
    await render(); await act(async () => recorder().click())
    const handler = mocks.listen.mock.calls[0][1] as (event: { payload: { token: string; binding: CaptureShortcut } }) => void
    const token = mocks.invoke.mock.calls.find(([command, args]) => command === 'set_capture_shortcut_recording' && args.active)![1].token
    await act(async () => handler({ payload: { token, binding: defaults.todo! } }))
    expect(recorder().textContent).toBe('⇧⌘T'); expect(button('保存快捷键').disabled).toBe(true)
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('不能使用相同')
    expect(unlisten).toHaveBeenCalled()
    expect(mocks.invoke.mock.calls.some(([command]) => command === 'set_capture_shortcuts')).toBe(false)
  })
  it('ignores IME and modifier-only events, cancels with Escape and preserves the existing binding', async () => {
    await render(); await act(async () => recorder().click())
    await key({ key: 'Control', code: 'ControlLeft', ctrlKey: true })
    await key({ key: 'n', code: 'KeyN', ctrlKey: true, isComposing: true })
    expect(recorder().textContent).toBe('请按下组合键…')
    await key({ key: 'Escape', code: 'Escape' })
    expect(recorder().textContent).toBe('⇧⌘M'); expect(dirty).toHaveBeenLastCalledWith(false)
    expect(mocks.invoke).toHaveBeenCalledWith('set_capture_shortcut_recording', expect.objectContaining({ active: false }))
  })
  it('persists a disabled shortcut and explicitly restores the defaults', async () => {
    await render()
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="停用 Todo 快捷键"]')!.click())
    await act(async () => button('保存快捷键').click())
    expect(recorder('Todo').textContent).toBe('未设置')
    expect(mocks.invoke).toHaveBeenCalledWith('set_capture_shortcuts', { config: { memo: defaults.memo, todo: null } })
    await act(async () => button('恢复默认').click())
    expect(dirty).toHaveBeenLastCalledWith(true)
    await act(async () => button('保存快捷键').click())
    expect(mocks.invoke).toHaveBeenCalledWith('set_capture_shortcuts', { config: defaults })
  })
  it('ends a recording that finished starting after its settings component unmounted', async () => {
    let finish!: () => void
    const original = mocks.invoke.getMockImplementation()!
    mocks.invoke.mockImplementation((command: string, args: { active?: boolean }) => command === 'set_capture_shortcut_recording' && args.active ? new Promise<void>((resolve) => { finish = resolve }) : original(command, args))
    await render(); await act(async () => recorder().click()); await act(async () => root.render(null))
    await act(async () => finish())
    const stops = mocks.invoke.mock.calls.filter(([command, args]) => command === 'set_capture_shortcut_recording' && !args.active)
    expect(stops).toHaveLength(2); expect(unlisten).toHaveBeenCalledTimes(1)
  })
  it('rejects unmodified typing, unsupported keys and the app search shortcut', () => {
    expect(shortcutError({ ...defaults.memo!, meta: false, shift: false }, 'macos')).toContain('同时按住')
    expect(shortcutError({ ...defaults.memo!, code: 'ArrowUp' }, 'macos')).toContain('支持')
    expect(shortcutError({ ...defaults.memo!, code: 'KeyK', shift: false }, 'macos')).toContain('统一搜索')
    expect(shortcutError({ code: 'F12', ctrl: true, alt: false, shift: false, meta: false }, 'windows')).toContain('系统保留')
  })
  it('releases native recording even when asynchronous listener cleanup fails', async () => {
    mocks.listen.mockResolvedValueOnce(() => Promise.reject(new Error('listener cleanup failed')))
    await render(); await recordNew()
    expect(recorder().textContent).toBe('⌃⌥N')
    expect(mocks.invoke).toHaveBeenCalledWith('set_capture_shortcut_recording', expect.objectContaining({ active: false }))
    expect(button('保存快捷键').disabled).toBe(false)
  })
  it('uses the actual Windows virtual key for alternate layouts, shifted digits and IME rejection', () => {
    const event = { ctrlKey: true, altKey: false, shiftKey: false, metaKey: false, code: 'KeyQ', key: 'a', keyCode: 0x41 }
    expect(shortcutFromKey(event, 'windows').code).toBe('KeyA')
    expect(shortcutFromKey({ ...event, code: 'Digit4', key: 'p', keyCode: 0x50 }, 'windows').code).toBe('KeyP')
    expect(shortcutFromKey({ ...event, code: 'Digit4', key: '$', keyCode: 0x34, shiftKey: true }, 'windows')).toMatchObject({ code: 'Digit4', shift: true })
    expect(shortcutFromKey({ ...event, keyCode: 229 }, 'windows').code).toBe('Unsupported')
    expect(shortcutFromKey({ ...event, keyCode: 0 }, 'windows').code).toBe('Unsupported')
    expect(shortcutFromKey({ ...event, code: 'Backquote', keyCode: 0xC0, key: '²' }, 'windows').code).toBe('Unsupported')
    expect(shortcutFromKey(event, 'macos').code).toBe('KeyQ')
  })
})
