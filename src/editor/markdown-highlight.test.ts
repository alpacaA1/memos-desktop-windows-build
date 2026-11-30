import { describe, expect, it } from 'vitest'
import { tokenizeMarkdownHighlight } from './markdown-highlight'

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
})
