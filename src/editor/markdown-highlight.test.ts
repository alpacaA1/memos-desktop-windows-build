import { describe, expect, it } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import { renderMarkdownHighlight, tokenizeMarkdownHighlight } from './markdown-highlight'

describe('markdown-highlight', () => {
  it('preserves every character 1:1 and highlights headings, code blocks, and inline syntax', () => {
    const source = [
      '# 试试 command + option + p',
      '---',
      '## 妙言 PPT 模式',
      '普通文本 `code` 和 **加粗**',
      '```txt',
      '<!-- comment -->',
      '```',
    ].join('\n')

    const segments = tokenizeMarkdownHighlight(source)
    expect(segments.map((seg) => seg.text).join('')).toBe(source)
    expect(segments).toContainEqual({ text: '# ', kind: 'marker' })
    expect(segments).toContainEqual({ text: '试试 command + option + p', kind: 'heading' })
    expect(segments).toContainEqual({ text: '---', kind: 'marker' })
    expect(segments).toContainEqual({ text: '## ', kind: 'marker' })
    expect(segments).toContainEqual({ text: '妙言 PPT 模式', kind: 'heading' })
    expect(segments).toContainEqual({ text: '`code`', kind: 'inline-code' })
    expect(segments).toContainEqual({ text: '**加粗**', kind: 'bold' })
    expect(segments).toContainEqual({ text: '<!-- comment -->', kind: 'code-block' })
  })

  it('highlights memo:// references separately while preserving exact character alignment', () => {
    const source = '参见 [后 AI 时代](memo://abc-123) 和 [官网](https://example.com)'
    const segments = tokenizeMarkdownHighlight(source)
    expect(segments.map((seg) => seg.text).join('')).toBe(source)
    expect(segments).toContainEqual({ text: '[后 AI 时代](memo://abc-123)', kind: 'memo-ref' })
    expect(segments).toContainEqual({ text: '[官网](https://example.com)', kind: 'link' })
  })

  it('highlights ==mark== spans without mis-matching single equals', () => {
    const source = '请 ==积极浪漫化生活== 以及 ==a = b==，保留 c = d = e 原样'
    const segments = tokenizeMarkdownHighlight(source)
    expect(segments.map((seg) => seg.text).join('')).toBe(source)
    expect(segments).toContainEqual({ text: '==积极浪漫化生活==', kind: 'mark' })
    expect(segments).toContainEqual({ text: '==a = b==', kind: 'mark' })
    expect(segments.filter((seg) => seg.kind === 'mark')).toHaveLength(2)
  })

  it('highlights <mark>, <del>, and <br> with muted tag markers and exact 1:1 character alignment', () => {
    const source = [
      '1. <mark>第一段</mark><mark>第二段</mark>',
      '2. <del>旧方案</del> ~~删除~~ <br/> `<mark>源码</mark>`',
      '> 注意：<mark>联调基准为 90 秒</mark>',
    ].join('\n')
    const segments = tokenizeMarkdownHighlight(source)
    expect(segments.map((seg) => seg.text).join('')).toBe(source)
    expect(segments).toContainEqual({ text: '<mark>', kind: 'marker' })
    expect(segments).toContainEqual({ text: '第一段', kind: 'mark' })
    expect(segments).toContainEqual({ text: '第二段', kind: 'mark' })
    expect(segments).toContainEqual({ text: '</mark>', kind: 'marker' })
    expect(segments).toContainEqual({ text: '<del>', kind: 'marker' })
    expect(segments).toContainEqual({ text: '旧方案', kind: 'del' })
    expect(segments).toContainEqual({ text: '~~删除~~', kind: 'del' })
    expect(segments).toContainEqual({ text: '<br/>', kind: 'marker' })
    expect(segments).toContainEqual({ text: '`<mark>源码</mark>`', kind: 'inline-code' })
    expect(segments).toContainEqual({ text: '注意：', kind: 'quote' })
    expect(segments).toContainEqual({ text: '联调基准为 90 秒', kind: 'mark' })
  })

  it('normalizes CRLF line endings in renderMarkdownHighlight to match textarea line breaks', () => {
    const html = renderToStaticMarkup(renderMarkdownHighlight('第一行\r\n第二行\r\n', '第二行', 0))
    expect(html).not.toContain('\r')
    expect(html).toContain('第一行\n<mark data-editor-match-index="0" class="memo-hl-find is-active">第二行</mark>\n\u200b')
  })
})
