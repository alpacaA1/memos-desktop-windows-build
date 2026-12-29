import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { invoke } from '@tauri-apps/api/core'
import { WindowsQuickLookSettings } from './WindowsQuickLookSettings'

// @ts-expect-error React test environment flag
globalThis.IS_REACT_ACT_ENVIRONMENT = true

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }))

let container: HTMLDivElement
let root: ReturnType<typeof createRoot>

beforeEach(() => {
  vi.clearAllMocks()
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(async () => {
  await act(async () => root.unmount())
  container.remove()
})

describe('WindowsQuickLookSettings', () => {
  it('stays hidden on non-Windows platforms', async () => {
    vi.mocked(invoke).mockResolvedValueOnce({
      platform: 'macos',
      supported: false,
      active: false,
      detail: 'macOS 请使用访达自带的空格快速查看',
      config: { enabled: true, trigger: 'space' },
    })

    await act(async () => root.render(<WindowsQuickLookSettings onMessage={vi.fn()} />))
    expect(container.textContent).toBe('')
  })

  it('toggles preview and switches trigger key on Windows', async () => {
    const onMessage = vi.fn()
    vi.mocked(invoke).mockImplementation(async (command, args) => {
      if (command === 'get_windows_quicklook_status') {
        return {
          platform: 'windows',
          supported: true,
          active: true,
          detail: '已启用：在资源管理器或桌面选中 .md 按空格预览',
          config: { enabled: true, trigger: 'space' },
        }
      }
      if (command === 'set_windows_quicklook_config') {
        const config = (args as { config: { enabled: boolean; trigger: 'space' | 'alt_space' } }).config
        return {
          platform: 'windows',
          supported: true,
          active: config.enabled,
          detail: config.enabled
            ? config.trigger === 'alt_space'
              ? '已启用：在资源管理器或桌面选中 .md 按 Alt + Space 预览'
              : '已启用：在资源管理器或桌面选中 .md 按空格预览'
            : '已停用',
          config,
        }
      }
      return undefined
    })

    await act(async () => root.render(<WindowsQuickLookSettings onMessage={onMessage} />))

    const toggle = container.querySelector<HTMLButtonElement>('button[role="switch"]')!
    expect(toggle.getAttribute('aria-checked')).toBe('true')

    // Switch trigger to Alt + Space via ChoicePicker
    const pickerTrigger = container.querySelector<HTMLButtonElement>('.choice-picker-trigger')!
    await act(async () => { pickerTrigger.click() })
    const altOption = [...container.querySelectorAll<HTMLButtonElement>('[role="option"]')]
      .find((option) => option.textContent?.includes('Alt + Space'))!
    await act(async () => { altOption.click() })

    expect(invoke).toHaveBeenCalledWith('set_windows_quicklook_config', {
      config: { enabled: true, trigger: 'alt_space' },
    })
    expect(container.querySelector('[role="status"]')?.textContent).toContain('Alt + Space')

    // Disable Quick Look
    await act(async () => { toggle.click() })
    expect(invoke).toHaveBeenCalledWith('set_windows_quicklook_config', {
      config: { enabled: false, trigger: 'alt_space' },
    })
    expect(toggle.getAttribute('aria-checked')).toBe('false')
    expect(pickerTrigger.disabled).toBe(true)
  })

  it('keeps previous state and displays error when native update fails', async () => {
    const onMessage = vi.fn()
    vi.mocked(invoke).mockImplementation(async (command) => {
      if (command === 'get_windows_quicklook_status') {
        return {
          platform: 'windows',
          supported: true,
          active: true,
          detail: '已启用：在资源管理器或桌面选中 .md 按空格预览',
          config: { enabled: true, trigger: 'space' },
        }
      }
      throw new Error('无法安装键盘监听')
    })

    await act(async () => root.render(<WindowsQuickLookSettings onMessage={onMessage} />))
    const toggle = container.querySelector<HTMLButtonElement>('button[role="switch"]')!
    await act(async () => { toggle.click() })

    expect(toggle.getAttribute('aria-checked')).toBe('true')
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('无法安装键盘监听')
    expect(onMessage).toHaveBeenCalledWith('无法安装键盘监听')
  })
})
