import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { QuickLookPreviewWindow } from './QuickLookPreviewWindow'

// @ts-expect-error React test environment flag
globalThis.IS_REACT_ACT_ENVIRONMENT = true

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }))
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn() }))

let container: HTMLDivElement
let root: ReturnType<typeof createRoot>
let eventHandler: ((event: { payload: unknown }) => void) | undefined

beforeEach(() => {
  vi.clearAllMocks()
  eventHandler = undefined
  vi.mocked(listen).mockImplementation(async (_eventName, handler) => {
    eventHandler = handler as (event: { payload: unknown }) => void
    return () => {}
  })
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(async () => {
  await act(async () => root.unmount())
  container.remove()
})

describe('QuickLookPreviewWindow', () => {
  it('loads initial markdown preview, updates on event, and closes on Space or Escape', async () => {
    vi.mocked(invoke).mockImplementation(async (command) => {
      if (command === 'get_quicklook_preview_state') {
        return {
          path: 'C:\\Users\\demo\\Documents\\hello.md',
          filename: 'hello.md',
          directory: 'C:\\Users\\demo\\Documents',
          markdown: '---\ntitle: ignore\n---\n\n# 你好\n\n- [x] 已完成\n\n[链接](https://example.com)',
          sizeBytes: 2048,
          error: null,
        }
      }
      return undefined
    })

    await act(async () => root.render(<QuickLookPreviewWindow />))

    expect(container.querySelector('.quicklook-filename')?.textContent).toBe('hello.md')
    expect(container.querySelector('.quicklook-subtitle')?.textContent).toContain('2.0 KB')
    expect(container.querySelector('h1')?.textContent).toBe('你好')
    expect(container.textContent).not.toContain('title: ignore')

    // Clicking external http link uses open_external_http_url instead of navigating
    const link = container.querySelector<HTMLAnchorElement>('a[href="https://example.com"]')!
    await act(async () => { link.click() })
    expect(invoke).toHaveBeenCalledWith('open_external_http_url', { url: 'https://example.com' })

    // Live update switches content
    await act(async () => {
      eventHandler?.({
        payload: {
          path: 'C:\\Users\\demo\\Documents\\second.md',
          filename: 'second.md',
          directory: 'C:\\Users\\demo\\Documents',
          markdown: '## 第二篇',
          sizeBytes: 512,
          error: null,
        },
      })
    })
    expect(container.querySelector('.quicklook-filename')?.textContent).toBe('second.md')
    expect(container.querySelector('h2')?.textContent).toBe('第二篇')

    // Pressing Space closes the preview
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', code: 'Space', bubbles: true }))
    })
    expect(invoke).toHaveBeenCalledWith('close_quicklook_preview')

    // Pressing Escape also closes the preview
    vi.mocked(invoke).mockClear()
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true }))
    })
    expect(invoke).toHaveBeenCalledWith('close_quicklook_preview')
  })

  it('shows error state and lets user open file with default app', async () => {
    vi.mocked(invoke).mockImplementation(async (command) => {
      if (command === 'get_quicklook_preview_state') {
        return {
          path: 'C:\\Users\\demo\\huge.md',
          filename: 'huge.md',
          directory: 'C:\\Users\\demo',
          markdown: '',
          sizeBytes: 2 * 1024 * 1024,
          error: '文件超过 1 MB，请点击右上角「打开」使用默认应用查看',
        }
      }
      return undefined
    })

    await act(async () => root.render(<QuickLookPreviewWindow />))

    expect(container.querySelector('.quicklook-error-state')?.textContent).toContain('文件超过 1 MB')
    const openBtn = [...container.querySelectorAll('button')].find((b) => b.textContent === '使用默认应用打开')!
    await act(async () => { openBtn.click() })
    expect(invoke).toHaveBeenCalledWith('open_quicklook_preview_external')
  })
})
