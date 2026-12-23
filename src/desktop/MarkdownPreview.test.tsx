import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MarkdownPreview } from './MarkdownPreview'
import { markdownToRichHtml } from '../shared/markdown-render'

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

  it('opens and closes image lightbox on click and escape, with no-referrer for external images', async () => {
    const wxImgUrl = 'https://mmbiz.qpic.cn/mmbiz_jpg/demo/640?wx_fmt=jpeg'
    const body = `![架构图](${wxImgUrl})`

    await act(async () => {
      root.render(<MarkdownPreview title="图片文章" body={body} />)
    })

    const img = container.querySelector<HTMLImageElement>('img.memo-md-image')
    expect(img).toBeTruthy()
    expect(img?.getAttribute('referrerpolicy')).toBe('no-referrer')

    // Rich HTML export also sets no-referrer
    expect(markdownToRichHtml(body)).toContain('referrerpolicy="no-referrer"')

    // Lightbox not open initially
    expect(container.querySelector('.memo-lightbox-overlay')).toBeNull()

    // Click image opens lightbox
    await act(async () => {
      img?.click()
    })
    expect(container.querySelector('.memo-lightbox-overlay')).toBeTruthy()
    expect(container.querySelector('.memo-lightbox-alt')?.textContent).toBe('架构图')
    const lightboxImg = container.querySelector<HTMLImageElement>('img.memo-lightbox-img')
    expect(lightboxImg?.getAttribute('referrerpolicy')).toBe('no-referrer')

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

  it('renders memo:// references as interactive chips and flags deleted targets', async () => {
    const onOpenMemoLink = vi.fn()
    const body = '推荐阅读 [后 AI 时代](memo://memo-1) 和 [旧文](memo://deleted-1)'

    await act(async () => {
      root.render(
        <MarkdownPreview
          title="笔记"
          body={body}
          resolveMemoLink={(href) =>
            href === 'memo://memo-1'
              ? { title: '后 AI 时代最重要的问题', exists: true }
              : { title: '', exists: false }
          }
          onOpenMemoLink={onOpenMemoLink}
        />,
      )
    })

    const refButtons = container.querySelectorAll<HTMLButtonElement>('button.memo-md-ref-link')
    expect(refButtons).toHaveLength(2)
    expect(refButtons[0].textContent).toBe('后 AI 时代')
    expect(refButtons[0].classList.contains('is-missing')).toBe(false)
    expect(refButtons[0].title).toContain('后 AI 时代最重要的问题')

    expect(refButtons[1].textContent).toBe('旧文')
    expect(refButtons[1].classList.contains('is-missing')).toBe(true)

    await act(async () => {
      refButtons[0].click()
    })
    expect(onOpenMemoLink).toHaveBeenCalledWith('memo://memo-1', '后 AI 时代')
  })

  it('renders ==highlight== as <mark> in preview and rich HTML without matching single equals', async () => {
    const body = '这是 ==重点高亮== 与 ==a = b==，而 x = y = z 不高亮'
    await act(async () => {
      root.render(<MarkdownPreview title="高亮测试" body={body} />)
    })

    const marks = container.querySelectorAll('mark.memo-md-mark')
    expect(marks).toHaveLength(2)
    expect(marks[0].textContent).toBe('重点高亮')
    expect(marks[1].textContent).toBe('a = b')

    const richHtml = markdownToRichHtml(body)
    expect(richHtml).toContain('<mark style="')
    expect(richHtml).toContain('>重点高亮</mark>')
    expect(richHtml).toContain('x = y = z')
  })

  it('renders PRD revision <mark>, nested inline formatting, <del>, and <br> safely', async () => {
    const body = [
      '1. <mark>本次任务使用启动时选定的参数。</mark><mark>纯水浸泡联调基准为 **90 秒**，字段 `soak_sec`。</mark>',
      '2. <del>旧上报策略</del><mark onclick="alert(1)">设备先保存本机记录，再上报云端。</mark>',
      '3. 保留 `<mark>示例源码</mark>` 与 <script>alert(1)</script>',
      '',
      '| 参数 | 说明 |',
      '| :--- | :--- |',
      '| 时长 | <mark>固定 90 秒</mark><br>原稿 0–600 秒 |',
    ].join('\n')

    await act(async () => {
      root.render(<MarkdownPreview title="PRD 修订" body={body} findQuery="90 秒" activeMatchIndex={0} />)
    })

    const listItems = container.querySelectorAll('ol.memo-md-list > li')
    expect(listItems).toHaveLength(3)

    const marks = container.querySelectorAll('mark.memo-md-mark')
    expect(marks).toHaveLength(4)
    expect(marks[0].textContent).toBe('本次任务使用启动时选定的参数。')
    expect(marks[1].querySelector('strong')?.textContent).toBe('90 秒')
    expect(marks[1].querySelector('code.memo-md-inline-code')?.textContent).toBe('soak_sec')
    expect(marks[2].getAttribute('onclick')).toBeNull()
    expect(marks[2].textContent).toBe('设备先保存本机记录，再上报云端。')

    const del = container.querySelector('del')
    expect(del?.textContent).toBe('旧上报策略')

    const tableCell = container.querySelector('tbody td:nth-child(2)')
    expect(tableCell?.querySelector('mark.memo-md-mark')?.textContent).toBe('固定 90 秒')
    expect(tableCell?.querySelector('br')).toBeTruthy()

    const inlineCodes = Array.from(container.querySelectorAll('code.memo-md-inline-code')).map((el) => el.textContent)
    expect(inlineCodes).toContain('<mark>示例源码</mark>')
    expect(container.querySelector('script')).toBeNull()
    expect(listItems[2].textContent).toContain('<script>alert(1)</script>')

    const findMarks = container.querySelectorAll('mark.memo-find-mark')
    expect(findMarks).toHaveLength(2)
    expect(findMarks[0].textContent).toBe('90 秒')
  })

  it('highlights selected text via right-click context menu and supports cross-paragraph highlight', async () => {
    const body = '第一段需要重点关注。\n\n第二段也要记住。'
    const onChangeBody = vi.fn()
    await act(async () => {
      root.render(<MarkdownPreview title="阅读" body={body} onChangeBody={onChangeBody} />)
    })

    const segs = container.querySelectorAll('[data-md-seg-start]')
    expect(segs).toHaveLength(2)
    const firstTextNode = segs[0].firstChild as Text
    const secondTextNode = segs[1].firstChild as Text

    const range = document.createRange()
    range.setStart(firstTextNode, 3)
    range.setEnd(secondTextNode, 5)
    const sel = window.getSelection()!
    sel.removeAllRanges()
    sel.addRange(range)

    const preview = container.querySelector('.main-markdown-preview') as HTMLElement
    await act(async () => {
      preview.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 120, clientY: 160 }))
    })

    const menu = document.body.querySelector('.memo-preview-context-menu') as HTMLElement | null
    expect(menu).toBeTruthy()
    const buttons = Array.from(menu!.querySelectorAll('button'))
    expect(buttons.map((b) => b.textContent)).toEqual(['高亮', '复制'])

    await act(async () => {
      buttons[0].click()
    })

    expect(onChangeBody).toHaveBeenCalledWith('第一段==需要重点关注。==\n\n==第二段也要==记住。')
    expect(document.body.querySelector('.memo-preview-context-menu')).toBeNull()
  })

  it('does not open highlight menu when only heading or code block text is selected', async () => {
    const body = '## 章节标题\n\n```ts\nconst answer = 42\n```'
    const onChangeBody = vi.fn()
    await act(async () => {
      root.render(<MarkdownPreview title="文档" body={body} onChangeBody={onChangeBody} />)
    })

    const heading = container.querySelector('h2.memo-md-heading') as HTMLElement
    const range = document.createRange()
    range.selectNodeContents(heading.firstChild as Text)
    const sel = window.getSelection()!
    sel.removeAllRanges()
    sel.addRange(range)

    const preview = container.querySelector('.main-markdown-preview') as HTMLElement
    const event = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 80, clientY: 80 })
    await act(async () => {
      preview.dispatchEvent(event)
    })

    expect(event.defaultPrevented).toBe(false)
    expect(document.body.querySelector('.memo-preview-context-menu')).toBeNull()
  })

  it('unhighlights an existing mark when right-clicking it directly without selection', async () => {
    const body = '这一句 ==已经高亮== 了。'
    const onChangeBody = vi.fn()
    await act(async () => {
      root.render(<MarkdownPreview title="取消高亮" body={body} onChangeBody={onChangeBody} />)
    })

    window.getSelection()?.removeAllRanges()
    const mark = container.querySelector('mark.memo-md-mark') as HTMLElement
    expect(mark).toBeTruthy()

    await act(async () => {
      mark.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 100, clientY: 120 }))
    })

    const menu = document.body.querySelector('.memo-preview-context-menu') as HTMLElement | null
    expect(menu).toBeTruthy()
    const buttons = Array.from(menu!.querySelectorAll('button'))
    expect(buttons.map((b) => b.textContent)).toEqual(['取消高亮', '复制高亮内容'])

    await act(async () => {
      buttons[0].click()
    })

    expect(onChangeBody).toHaveBeenCalledWith('这一句 已经高亮 了。')
  })

  it('expands a table into a wide modal dialog, supports highlighting inside it, and closes on Escape', async () => {
    const body = '| 观察角度 | 历史数据 | 解释边界 |\n| --- | --- | --- |\n| 按运行看压缩 | 53 / 69，约 77% | 压缩常见 |'
    const onChangeBody = vi.fn()
    await act(async () => {
      root.render(<MarkdownPreview title="数据表" body={body} onChangeBody={onChangeBody} />)
    })

    const expandBtn = container.querySelector('button.memo-md-table-expand-btn') as HTMLButtonElement | null
    expect(expandBtn).toBeTruthy()

    await act(async () => {
      expandBtn!.click()
    })

    const dialog = document.body.querySelector('.memo-table-lightbox-overlay') as HTMLElement | null
    expect(dialog).toBeTruthy()
    expect(dialog!.textContent).toContain('3 列 · 1 行')

    const dialogCell = dialog!.querySelector('tbody td:nth-child(2)') as HTMLElement
    expect(dialogCell).toBeTruthy()
    const cellText = dialogCell.firstChild as Text
    const range = document.createRange()
    range.setStart(cellText, 0)
    range.setEnd(cellText, 7)
    const sel = window.getSelection()!
    sel.removeAllRanges()
    sel.addRange(range)

    const scrollWrap = dialog!.querySelector('.memo-table-lightbox-scroll') as HTMLElement
    await act(async () => {
      scrollWrap.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 200, clientY: 200 }))
    })

    const menu = document.body.querySelector('.memo-preview-context-menu') as HTMLElement | null
    expect(menu).toBeTruthy()
    const highlightBtn = menu!.querySelector('button') as HTMLButtonElement
    await act(async () => {
      highlightBtn.click()
    })
    expect(onChangeBody).toHaveBeenCalledWith(
      '| 观察角度 | 历史数据 | 解释边界 |\n| --- | --- | --- |\n| 按运行看压缩 | ==53 / 69==，约 77% | 压缩常见 |',
    )

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    })
    expect(document.body.querySelector('.memo-table-lightbox-overlay')).toBeNull()
  })
})
