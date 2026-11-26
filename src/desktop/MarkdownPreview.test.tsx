import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MarkdownPreview } from './MarkdownPreview'

// @ts-expect-error React test environment flag
globalThis.IS_REACT_ACT_ENVIRONMENT = true

describe('MarkdownPreview', () => {
  let container: HTMLDivElement
  let root: ReturnType<typeof createRoot>

  beforeEach(() => {
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
    vi.restoreAllMocks()
  })

  it('renders interactive task list and calls onToggleTask with index', async () => {
    const onToggle = vi.fn()
    const body = [
      '- [ ] 第一个任务',
      '- [x] 第二个任务',
    ].join('\n')

    await act(async () => {
      root.render(<MarkdownPreview title="清单" body={body} onToggleTask={onToggle} />)
    })

    const checkboxes = container.querySelectorAll<HTMLInputElement>('.memo-md-task-checkbox')
    expect(checkboxes).toHaveLength(2)
    expect(checkboxes[0].checked).toBe(false)
    expect(checkboxes[1].checked).toBe(true)
    expect(checkboxes[0].classList.contains('is-interactive')).toBe(true)

    await act(async () => {
      checkboxes[0].click()
    })
    expect(onToggle).toHaveBeenCalledWith(0, true)
  })

  it('copies code when copy button is clicked', async () => {
    const writeTextMock = vi.fn().mockResolvedValue(undefined)
    Object.assign(navigator, {
      clipboard: { writeText: writeTextMock },
    })

    const body = [
      '```ts',
      'const count = 42',
      '```',
    ].join('\n')

    await act(async () => {
      root.render(<MarkdownPreview title="代码示例" body={body} />)
    })

    const copyBtn = container.querySelector<HTMLButtonElement>('.memo-md-code-copy-btn')
    expect(copyBtn).toBeTruthy()
    expect(copyBtn?.textContent).toBe('复制')

    await act(async () => {
      copyBtn?.click()
    })

    expect(writeTextMock).toHaveBeenCalledWith('const count = 42')
    expect(copyBtn?.textContent).toBe('已复制')
  })

  it('generates predictable ids on headings for outline anchor navigation', async () => {
    const body = [
      '# 第一章 介绍',
      '段落内容',
      '## 核心概念',
    ].join('\n')

    await act(async () => {
      root.render(<MarkdownPreview title="文章" body={body} />)
    })

    const h1 = container.querySelector('h1.memo-md-heading')
    const h2 = container.querySelector('h2.memo-md-heading')
    expect(h1?.id).toMatch(/^heading-0-/)
    expect(h2?.id).toMatch(/^heading-1-/)
  })

  it('opens and closes image lightbox on click and escape', async () => {
    const body = '![架构图](https://example.com/arch.png)'

    await act(async () => {
      root.render(<MarkdownPreview title="图片文章" body={body} />)
    })

    const img = container.querySelector<HTMLImageElement>('img.memo-md-image')
    expect(img).toBeTruthy()

    // Lightbox not open initially
    expect(container.querySelector('.memo-lightbox-overlay')).toBeNull()

    // Click image opens lightbox
    await act(async () => {
      img?.click()
    })
    expect(container.querySelector('.memo-lightbox-overlay')).toBeTruthy()
    expect(container.querySelector('.memo-lightbox-alt')?.textContent).toBe('架构图')

    // Escape closes lightbox
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
    })
    expect(container.querySelector('.memo-lightbox-overlay')).toBeNull()
  })

  it('renders Mermaid diagrams and allows toggling to raw source code', async () => {
    const body = [
      '```mermaid',
      'graph TD',
      '  A[开始] --> B[结束]',
      '```',
    ].join('\n')

    await act(async () => {
      root.render(<MarkdownPreview title="Mermaid 架构" body={body} />)
    })

    const block = container.querySelector('[data-testid="mermaid-block"]')
    expect(block).toBeTruthy()
    expect(block?.querySelector('.memo-md-code-lang')?.textContent).toBe('mermaid')

    // Click to view raw code
    const toggleBtn = block?.querySelector<HTMLButtonElement>('[aria-label="查看 Mermaid 源码"]')
    expect(toggleBtn).toBeTruthy()
    await act(async () => {
      toggleBtn?.click()
    })
    expect(block?.querySelector('pre code')?.textContent).toContain('graph TD')
  })
})
