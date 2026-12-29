import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { QuickLookPreviewWindow } from './QuickLookPreviewWindow'

// @ts-expect-error React test environment flag
globalThis.IS_REACT_ACT_ENVIRONMENT = true

const docxRenderMock = vi.hoisted(() => vi.fn())
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }))
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn() }))
vi.mock('docx-preview', () => ({ renderAsync: docxRenderMock }))

let container: HTMLDivElement
let root: ReturnType<typeof createRoot>
let eventHandler: ((event: { payload: unknown }) => void) | undefined
let createObjectUrlSpy: { mockRestore: () => void }
let revokeObjectUrlSpy: ReturnType<typeof vi.fn>

beforeEach(() => {
  vi.clearAllMocks()
  eventHandler = undefined
  vi.mocked(listen).mockImplementation(async (_eventName, handler) => {
    eventHandler = handler as (event: { payload: unknown }) => void
    return () => {}
  })
  docxRenderMock.mockImplementation(async (_buffer: ArrayBuffer, host: HTMLElement) => {
    host.innerHTML = '<section class="quicklook-docx"><p>Word 预览正文</p></section>'
  })
  if (!URL.createObjectURL) {
    Object.defineProperty(URL, 'createObjectURL', { writable: true, value: () => 'blob:mock' })
  }
  if (!URL.revokeObjectURL) {
    Object.defineProperty(URL, 'revokeObjectURL', { writable: true, value: () => {} })
  }
  createObjectUrlSpy = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:mock-preview')
  revokeObjectUrlSpy = vi.fn()
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation((url) => { revokeObjectUrlSpy(url) })
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(async () => {
  await act(async () => root.unmount())
  container.remove()
  createObjectUrlSpy.mockRestore()
  vi.restoreAllMocks()
})

describe('QuickLookPreviewWindow', () => {
  it('loads markdown preview, handles links, and closes on Space or Escape', async () => {
    vi.mocked(invoke).mockImplementation(async (command) => {
      if (command === 'get_quicklook_preview_state') {
        return {
          token: 1,
          kind: 'markdown',
          mimeType: 'text/markdown',
          path: 'C:\\Users\\demo\\Documents\\hello.md',
          filename: 'hello.md',
          directory: 'C:\\Users\\demo\\Documents',
          markdown: '---\ntitle: ignore\n---\n\n# 你好\n\n- [x] 已完成\n\n[链接](https://example.com)',
          sheets: [],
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

    const link = container.querySelector<HTMLAnchorElement>('a[href="https://example.com"]')!
    await act(async () => { link.click() })
    expect(invoke).toHaveBeenCalledWith('open_external_http_url', { url: 'https://example.com' })

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', code: 'Space', bubbles: true }))
    })
    expect(invoke).toHaveBeenCalledWith('close_quicklook_preview')

    vi.mocked(invoke).mockClear()
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true }))
    })
    expect(invoke).toHaveBeenCalledWith('close_quicklook_preview')
  })

  it('renders image, PDF, Word (.docx), and multi-sheet Excel previews', async () => {
    vi.mocked(invoke).mockImplementation(async (command) => {
      if (command === 'get_quicklook_preview_state') {
        return {
          token: 2,
          kind: 'image',
          mimeType: 'image/png',
          path: 'C:\\Users\\demo\\shot.png',
          filename: 'shot.png',
          directory: 'C:\\Users\\demo',
          markdown: '',
          sheets: [],
          sizeBytes: 4096,
          error: null,
        }
      }
      if (command === 'read_quicklook_preview_binary') {
        return new Uint8Array([1, 2, 3, 4]).buffer
      }
      return undefined
    })

    await act(async () => root.render(<QuickLookPreviewWindow />))
    expect(invoke).toHaveBeenCalledWith('read_quicklook_preview_binary', { token: 2 })
    expect(container.querySelector<HTMLImageElement>('img.quicklook-image')?.src).toContain('blob:mock-preview')

    // Switch to PDF
    await act(async () => {
      eventHandler?.({
        payload: {
          token: 3,
          kind: 'pdf',
          mimeType: 'application/pdf',
          path: 'C:\\Users\\demo\\manual.pdf',
          filename: 'manual.pdf',
          directory: 'C:\\Users\\demo',
          markdown: '',
          sheets: [],
          sizeBytes: 10240,
          error: null,
        },
      })
    })
    expect(revokeObjectUrlSpy).toHaveBeenCalledWith('blob:mock-preview')
    expect(container.querySelector<HTMLIFrameElement>('iframe.quicklook-pdf-frame')?.src).toContain('blob:mock-preview#view=FitH')

    // Switch to Excel with 2 sheets
    await act(async () => {
      eventHandler?.({
        payload: {
          token: 4,
          kind: 'excel',
          mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
          path: 'C:\\Users\\demo\\budget.xlsx',
          filename: 'budget.xlsx',
          directory: 'C:\\Users\\demo',
          markdown: '',
          sheets: [
            {
              name: '一月',
              rows: [['项目', '金额'], ['咖啡', '32']],
              totalRows: 500,
              totalCols: 2,
              truncatedRows: true,
              truncatedCols: false,
            },
            {
              name: '二月',
              rows: [['项目', '金额'], ['书店', '68']],
              totalRows: 2,
              totalCols: 2,
              truncatedRows: false,
              truncatedCols: false,
            },
          ],
          sizeBytes: 8192,
          error: null,
        },
      })
    })
    expect(container.querySelector('.quicklook-sheet-notice')?.textContent).toContain('共 500 行')
    expect(container.textContent).toContain('咖啡')
    const secondTab = [...container.querySelectorAll<HTMLButtonElement>('[role="tab"]')]
      .find((tab) => tab.textContent === '二月')!
    await act(async () => { secondTab.click() })
    expect(container.textContent).toContain('书店')

    // Switch to Word (.docx)
    await act(async () => {
      eventHandler?.({
        payload: {
          token: 5,
          kind: 'word',
          mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
          path: 'C:\\Users\\demo\\plan.docx',
          filename: 'plan.docx',
          directory: 'C:\\Users\\demo',
          markdown: '',
          sheets: [],
          sizeBytes: 12288,
          error: null,
        },
      })
    })
    expect(docxRenderMock).toHaveBeenCalledTimes(1)
    expect(container.textContent).toContain('Word 预览正文')
  })

  it('shows error state and lets user open file with default app', async () => {
    vi.mocked(invoke).mockImplementation(async (command) => {
      if (command === 'get_quicklook_preview_state') {
        return {
          token: 9,
          kind: 'word',
          mimeType: 'application/msword',
          path: 'C:\\Users\\demo\\legacy.doc',
          filename: 'legacy.doc',
          directory: 'C:\\Users\\demo',
          markdown: '',
          sheets: [],
          sizeBytes: 20480,
          error: '旧版 .doc 二进制文档暂不支持轻量预览，请点击「使用默认应用打开」查看',
        }
      }
      return undefined
    })

    await act(async () => root.render(<QuickLookPreviewWindow />))

    expect(container.querySelector('.quicklook-error-state')?.textContent).toContain('旧版 .doc')
    const openBtn = [...container.querySelectorAll('button')].find((b) => b.textContent === '使用默认应用打开')!
    await act(async () => { openBtn.click() })
    expect(invoke).toHaveBeenCalledWith('open_quicklook_preview_external')
  })
})
