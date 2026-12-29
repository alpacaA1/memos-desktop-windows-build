import { describe, expect, it } from 'vitest'
import { formatMemo } from '../shared/memo-format'
import { renderMarkdownPreview } from './markdown-preview'

describe('Finder Markdown preview', () => {
  it('renders a saved Memo with the reading styles and hides file metadata', () => {
    const body = '# 标题\n\n正文第一行\n换行\n\n- [x] 完成\n\n| 名称 | 数量 |\n| --- | ---: |\n| 事项 | 1 |\n\n```ts\nconst value = 1\n```'
    const memo = formatMemo({ body, tags: ['内部标签'] })
    const html = renderMarkdownPreview(`\uFEFF${memo.replace(/\n/g, '\r\n')}`, true)

    expect(html).toContain('data-theme="dark"')
    expect(html).toContain('<h1 class="memo-md-heading is-h1">标题</h1>')
    expect(html).toContain('正文第一行<br>换行')
    expect(html).toContain('aria-label="已完成"')
    expect(html).toContain('<td style="text-align:right">1</td>')
    expect(html).toContain('<span class="memo-tok-keyword">const</span>')
    expect(html).not.toContain('内部标签')
  })

  it('keeps an opening horizontal rule and ordinary Markdown content', () => {
    const html = renderMarkdownPreview('---\n\n正文\n\n---', false)
    expect(html).toContain('data-theme="light"')
    expect(html).toContain('<hr class="memo-md-hr"><p class="memo-md-paragraph">正文</p><hr class="memo-md-hr">')
  })

  it('renders file contents as inert HTML without loading attachments', () => {
    const markdown = '<script>alert(1)</script>\n\n![图片](https://example.org/image.png)\n\n[普通链接](https://example.org/?a=1&b=2) [其他链接](file:///example.md)\n\n```mermaid\ngraph TD\n```'
    const html = renderMarkdownPreview(markdown, false)

    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;')
    expect(html).toContain('图片：图片')
    expect(html).not.toContain('https://example.org/image.png')
    expect(html).toContain('href="https://example.org/?a=1&amp;b=2"')
    expect(html).not.toContain('file:///example.md')
    expect(html).toContain('memo-md-code-lang">mermaid')
    expect(html).toContain("default-src 'none'")
  })
})
