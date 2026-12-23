import { describe, expect, it } from 'vitest'
import { parseMarkdownBlocks } from './markdown-render'
import {
  analyzeInlineSource,
  applyHighlightToBody,
  inspectSegmentSelections,
  removeHighlightFromBody,
  removeMarkAtOccurrence,
} from './preview-highlight'

describe('preview-highlight', () => {
  it('highlights a plain sentence accurately even when the same text appears multiple times', () => {
    const body = '这是重复的一句话。\n\n这是重复的一句话。'
    const blocks = parseMarkdownBlocks(body, { includeSourceSpans: true })
    expect(blocks).toHaveLength(2)
    const secondBlock = blocks[1]
    expect(secondBlock.type).toBe('paragraph')
    if (secondBlock.type !== 'paragraph' || !secondBlock.lineSpans) throw new Error('expected lineSpans')

    const span = secondBlock.lineSpans[0]
    const next = applyHighlightToBody(body, [
      { segStart: span.start, segEnd: span.end, visibleStart: 2, visibleEnd: 6 },
    ])
    expect(next).toBe('这是重复的一句话。\n\n这是==重复的一==句话。')
  })

  it('auto-highlights across multiple paragraphs separately', () => {
    const body = '第一段结尾重点。\n\n第二段开头重点。'
    const blocks = parseMarkdownBlocks(body, { includeSourceSpans: true })
    const p1 = blocks[0]
    const p2 = blocks[1]
    if (p1.type !== 'paragraph' || !p1.lineSpans || p2.type !== 'paragraph' || !p2.lineSpans) {
      throw new Error('expected paragraphs')
    }

    const next = applyHighlightToBody(body, [
      { segStart: p1.lineSpans[0].start, segEnd: p1.lineSpans[0].end, visibleStart: 3, visibleEnd: 8 },
      { segStart: p2.lineSpans[0].start, segEnd: p2.lineSpans[0].end, visibleStart: 0, visibleEnd: 5 },
    ])
    expect(next).toBe('第一段==结尾重点。==\n\n==第二段开头==重点。')
  })

  it('supports list items, task items, blockquotes, and table cells via parsed source spans', () => {
    const body = [
      '> 引用里的重要句子',
      '',
      '- [x] 完成任务验收',
      '',
      '| 指标 | 说明 |',
      '| --- | --- |',
      '| 延迟 | 低于 50ms |',
    ].join('\n')

    const blocks = parseMarkdownBlocks(body, { includeSourceSpans: true })
    const quote = blocks[0]
    const list = blocks[1]
    const table = blocks[2]
    if (quote.type !== 'blockquote' || quote.blocks[0].type !== 'paragraph' || !quote.blocks[0].lineSpans) {
      throw new Error('expected quote span')
    }
    if (list.type !== 'list' || !list.items[0].textSpan) {
      throw new Error('expected list span')
    }
    if (table.type !== 'table' || !table.rowCellSpans) {
      throw new Error('expected table spans')
    }

    const qSpan = quote.blocks[0].lineSpans[0]
    const lSpan = list.items[0].textSpan
    const cellSpan = table.rowCellSpans[0][1]

    const next = applyHighlightToBody(body, [
      { segStart: qSpan.start, segEnd: qSpan.end, visibleStart: 4, visibleEnd: 8 },
      { segStart: lSpan.start, segEnd: lSpan.end, visibleStart: 0, visibleEnd: 4 },
      { segStart: cellSpan.start, segEnd: cellSpan.end, visibleStart: 0, visibleEnd: 7 },
    ])

    expect(next).toBe(
      [
        '> 引用里的==重要句子==',
        '',
        '- [x] ==完成任务==验收',
        '',
        '| 指标 | 说明 |',
        '| --- | --- |',
        '| 延迟 | ==低于 50ms== |',
      ].join('\n'),
    )
  })

  it('merges overlapping or adjacent marks cleanly without nesting', () => {
    const body = '前面 ==已经高亮== 后面'
    const analyzed = analyzeInlineSource(body)
    expect(analyzed.visibleText).toBe('前面 已经高亮 后面')

    // Extend highlight from "已经" through "后面"
    const next = applyHighlightToBody(body, [
      { segStart: 0, segEnd: body.length, visibleStart: 3, visibleEnd: 10 },
    ])
    expect(next).toBe('前面 ==已经高亮 后面==')
  })

  it('protects inline code and markdown links from being split by highlight markers', () => {
    const body = '调用 `renderPreview` 和 [文档链接](https://example.com) 说明'
    const analyzed = analyzeInlineSource(body)
    expect(analyzed.visibleText).toBe('调用 renderPreview 和 文档链接 说明')

    // Select partial code + link label
    const next = applyHighlightToBody(body, [
      { segStart: 0, segEnd: body.length, visibleStart: 5, visibleEnd: 20 },
    ])
    expect(next).toBe('调用 ==`renderPreview` 和 [文档链接](https://example.com)== 说明')
  })

  it('splits cleanly when selection crosses half of a bold span', () => {
    const body = '普通 **加粗重点** 结尾'
    const analyzed = analyzeInlineSource(body)
    expect(analyzed.visibleText).toBe('普通 加粗重点 结尾')

    // Select "普通 加粗" (starts outside bold, ends inside bold)
    const next = applyHighlightToBody(body, [
      { segStart: 0, segEnd: body.length, visibleStart: 0, visibleEnd: 5 },
    ])
    expect(next).toBe('==普通== **==加粗==重点** 结尾')
  })

  it('inspects selection mode and supports full or partial unhighlight', () => {
    const body = '前半 ==第一部分 中间 第三部分== 后半'
    const analyzed = analyzeInlineSource(body)
    expect(analyzed.visibleText).toBe('前半 第一部分 中间 第三部分 后半')

    const inspectInside = inspectSegmentSelections(body, [
      { segStart: 0, segEnd: body.length, visibleStart: 8, visibleEnd: 10 },
    ])
    expect(inspectInside).toEqual({ canAct: true, mode: 'unhighlight' })

    // Partial unhighlight of "中间"
    const partialRemoved = removeHighlightFromBody(body, [
      { segStart: 0, segEnd: body.length, visibleStart: 8, visibleEnd: 10 },
    ])
    expect(partialRemoved).toBe('前半 ==第一部分 ==中间== 第三部分== 后半')

    // Full unhighlight
    const fullRemoved = removeHighlightFromBody(body, [
      { segStart: 0, segEnd: body.length, visibleStart: 3, visibleEnd: 15 },
    ])
    expect(fullRemoved).toBe('前半 第一部分 中间 第三部分 后半')
  })

  it('removes a specific mark occurrence when right-clicking a highlighted span directly', () => {
    const body = '第一处 ==重点一== 和第二处 <mark>重点二</mark> 结束'
    const res = removeMarkAtOccurrence(body, 0, body.length, 1)
    expect(res.nextBody).toBe('第一处 ==重点一== 和第二处 重点二 结束')
    expect(res.removedText).toBe('重点二')
  })
})
