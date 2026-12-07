import { describe, expect, it } from 'vitest'
import {
  extractHeadings,
  findTextMatches,
  formatChineseCopy,
  isSafeMarkdownHref,
  isSafeMarkdownImageSrc,
  parseInlineMarkdown,
  parseMarkdownBlocks,
  parseMemoPhotoUri,
  replaceAllMatches,
  replaceSingleMatch,
  tokenizeCode,
  toggleTaskListItem,
  wrapSelection,
  computeTextStatistics,
  markdownToRichHtml,
  copyAsRichText,
} from './markdown-render'
import { extractMemoPhotoIds, formatMemo, mergeMemoPhotoIds } from './memo-format'
import { MEMO_IMAGE_MAX_BYTES, validateMemoImageFile } from './plan-photos'

describe('markdown-render', () => {
  it('parses headings, lists, blockquotes, callouts, tables, and fenced code blocks', () => {
    const md = [
      '## 章节标题',
      '',
      '> [!NOTE]',
      '> 注意事项说明',
      '',
      '- [x] 已完成事项',
      '- [ ] 待办事项',
      '  - 子列表项',
      '',
      '| 名称 | 状态 |',
      '| :--- | ---: |',
      '| 预览 | 完成 |',
      '',
      '```ts',
      'const count = 42',
      '```',
    ].join('\n')

    const blocks = parseMarkdownBlocks(md)
    expect(blocks).toEqual([
      { type: 'heading', level: 2, text: '章节标题' },
      {
        type: 'blockquote',
        callout: 'NOTE',
        blocks: [{ type: 'paragraph', text: '注意事项说明' }],
      },
      {
        type: 'list',
        ordered: false,
        start: 1,
        items: [
          { text: '已完成事项', checked: true },
          {
            text: '待办事项',
            checked: false,
            children: [{ type: 'list', ordered: false, start: 1, items: [{ text: '子列表项' }] }],
          },
        ],
      },
      {
        type: 'table',
        headers: ['名称', '状态'],
        aligns: ['left', 'right'],
        rows: [['预览', '完成']],
      },
      {
        type: 'code',
        language: 'ts',
        code: 'const count = 42',
      },
    ])
  })

  it('tokenizes code for syntax highlighting', () => {
    const tokens = tokenizeCode('// comment\nconst name = "Memos"\nprint(10)')
    expect(tokens.some((t) => t.type === 'comment')).toBe(true)
    expect(tokens.some((t) => t.type === 'keyword' && t.value === 'const')).toBe(true)
    expect(tokens.some((t) => t.type === 'string' && t.value === '"Memos"')).toBe(true)
    expect(tokens.some((t) => t.type === 'function' && t.value === 'print')).toBe(true)
    expect(tokens.some((t) => t.type === 'number' && t.value === '10')).toBe(true)
  })

  it('finds and replaces single or all matches accurately', () => {
    const text = 'Memo 预览支持查找，Memo 编辑支持替换'
    const matches = findTextMatches(text, 'memo')
    expect(matches).toEqual([
      { start: 0, end: 4 },
      { start: 12, end: 16 },
    ])

    const single = replaceSingleMatch(text, matches[0], '笔记')
    expect(single.nextText).toBe('笔记 预览支持查找，Memo 编辑支持替换')

    const all = replaceAllMatches(text, 'memo', '笔记')
    expect(all).toEqual({
      nextText: '笔记 预览支持查找，笔记 编辑支持替换',
      count: 2,
    })
  })

  it('allows only safe markdown hrefs', () => {
    expect(isSafeMarkdownHref('https://example.com')).toBe(true)
    expect(isSafeMarkdownHref('mailto:test@example.com')).toBe(true)
    expect(isSafeMarkdownHref('#section')).toBe(true)
    expect(isSafeMarkdownHref('javascript:alert(1)')).toBe(false)
    expect(isSafeMarkdownHref('data:text/html,hi')).toBe(false)
  })

  it('validates memo-photo URIs, image sources, and Memo image file constraints', () => {
    expect(parseMemoPhotoUri('memo-photo://photo_123-abc')).toBe('photo_123-abc')
    expect(parseMemoPhotoUri('memo-photo://../escape')).toBeNull()
    expect(isSafeMarkdownImageSrc('memo-photo://photo_123-abc')).toBe(true)
    expect(isSafeMarkdownImageSrc('https://example.com/pic.png')).toBe(true)
    expect(isSafeMarkdownImageSrc('javascript:alert(1)')).toBe(false)

    expect(
      extractMemoPhotoIds('正文 ![图1](memo-photo://photo-a) 与 ![图2](memo-photo://photo-b) 重复 ![](memo-photo://photo-a)'),
    ).toEqual(['photo-a', 'photo-b'])
    expect(mergeMemoPhotoIds(['photo-a'], ['photo-b', 'photo-a', '../invalid'])).toEqual(['photo-a', 'photo-b'])

    const formatted = formatMemo(
      {
        body: '架构草图\n![草图](memo-photo://photo-a)',
        tags: ['设计'],
        pinned: true,
        photoIds: ['photo-a'],
      },
      new Date('2026-09-23T14:28:00Z'),
    )
    expect(formatted).toContain('pinned: true')
    expect(formatted).toContain('photos: [photo-a]')

    expect(() => validateMemoImageFile({ type: 'image/png', size: 1024 })).not.toThrow()
    expect(() => validateMemoImageFile({ type: 'image/svg+xml', size: 1024 })).toThrow('仅支持 PNG、JPEG、WebP、GIF 图片')
    expect(() => validateMemoImageFile({ type: 'image/webp', size: MEMO_IMAGE_MAX_BYTES + 1 })).toThrow('单张图片不能超过 10MB')
  })

  it('extracts document headings for outline generation', () => {
    const md = [
      '# 简介',
      '内容段落',
      '```',
      '# 不是标题',
      '```',
      '## 技术架构',
      '### 存储模块',
      '#### 细节说明',
    ].join('\n')
    const headings = extractHeadings(md)
    expect(headings).toHaveLength(4)
    expect(headings[0]).toEqual(expect.objectContaining({ level: 1, text: '简介', lineIndex: 0 }))
    expect(headings[1]).toEqual(expect.objectContaining({ level: 2, text: '技术架构', lineIndex: 5 }))
    expect(headings[2]).toEqual(expect.objectContaining({ level: 3, text: '存储模块', lineIndex: 6 }))
  })

  it('formats Chinese copy with spacing and trailing cleanups', () => {
    const raw = '这是Memos桌面端v2.0版本， 支持Markdown预览！   \n\n\n\n下一段'
    const formatted = formatChineseCopy(raw)
    expect(formatted).toBe('这是 Memos 桌面端 v2.0 版本，支持 Markdown 预览！\n\n下一段')
  })

  it('wraps text selection with formatting markdown symbols', () => {
    const text = 'Hello world'
    const wrappedBold = wrapSelection(text, 6, 11, '**')
    expect(wrappedBold).toEqual({
      nextText: 'Hello **world**',
      nextStart: 8,
      nextEnd: 13,
    })

    const wrappedEmpty = wrapSelection(text, 0, 0, '`', '`', '代码')
    expect(wrappedEmpty).toEqual({
      nextText: '`代码`Hello world',
      nextStart: 1,
      nextEnd: 3,
    })
  })

  it('toggles task list checkbox in markdown source text', () => {
    const raw = '- [ ] 第一个任务\n- [x] 第二个任务\n其他内容\n  - [ ] 嵌套任务'
    const toggled0 = toggleTaskListItem(raw, 0, true)
    expect(toggled0).toBe('- [x] 第一个任务\n- [x] 第二个任务\n其他内容\n  - [ ] 嵌套任务')

    const toggled1 = toggleTaskListItem(toggled0, 1, false)
    expect(toggled1).toBe('- [x] 第一个任务\n- [ ] 第二个任务\n其他内容\n  - [ ] 嵌套任务')

    const toggled2 = toggleTaskListItem(toggled1, 2, true)
    expect(toggled2).toBe('- [x] 第一个任务\n- [ ] 第二个任务\n其他内容\n  - [x] 嵌套任务')
  })

  it('computes word count and estimated reading time correctly', () => {
    const emptyStats = computeTextStatistics('')
    expect(emptyStats).toEqual({
      characters: 0,
      chineseChars: 0,
      englishWords: 0,
      paragraphs: 0,
      readingTimeMinutes: 0,
    })

    const text = '这是 Memos 桌面端开发。\n\n包含中文与 English words 统计，段落数测试。'
    const stats = computeTextStatistics(text)
    expect(stats.chineseChars).toBe(19)
    expect(stats.englishWords).toBe(3) // Memos, English, words
    expect(stats.characters).toBe(22)
    expect(stats.paragraphs).toBe(2)
    expect(stats.readingTimeMinutes).toBe(1)
  })

  it('converts markdown blocks into rich HTML with inline styles', () => {
    const md = '# 主标题\n\n这是**加粗**和`行内代码`以及[链接](https://example.com)。\n\n- [x] 已完成事项\n\n> [!NOTE]\n> 提示说明\n\n```ts\nconst x = 1\n```'
    const html = markdownToRichHtml(md)
    expect(html).toContain('<h1 style="')
    expect(html).toContain('主标题</h1>')
    expect(html).toContain('<strong style="')
    expect(html).toContain('加粗</strong>')
    expect(html).toContain('<code style="')
    expect(html).toContain('行内代码</code>')
    expect(html).toContain('<a href="https://example.com"')
    expect(html).toContain('☑ ')
    expect(html).toContain('[NOTE]')
    expect(html).toContain('const x = 1')
  })

  it('copies markdown as rich text using available clipboard APIs', async () => {
    const res = await copyAsRichText('# 测试\n\n正文')
    expect(typeof res).toBe('boolean')
  })

  it('supports inline <mark>, <del>, <br>, nested formatting, and excludes HTML tags from word stats', () => {
    const tokens = parseInlineMarkdown(
      '<mark>本次**90 秒**与`soak_ms`</mark><mark style="color:red">待确认</mark><del>旧规则</del><br/>`<mark>源码</mark>`<script>x</script>',
    )
    expect(tokens[0]).toEqual({
      type: 'mark',
      children: [
        { type: 'text', text: '本次' },
        { type: 'bold', children: [{ type: 'text', text: '90 秒' }] },
        { type: 'text', text: '与' },
        { type: 'code', code: 'soak_ms' },
      ],
    })
    expect(tokens[1]).toEqual({
      type: 'mark',
      children: [{ type: 'text', text: '待确认' }],
    })
    expect(tokens[2]).toEqual({
      type: 'del',
      children: [{ type: 'text', text: '旧规则' }],
    })
    expect(tokens[3]).toEqual({ type: 'br' })
    expect(tokens[4]).toEqual({ type: 'code', code: '<mark>源码</mark>' })
    expect(tokens[5]).toEqual({ type: 'text', text: '<script>x</script>' })

    const richHtml = markdownToRichHtml(
      '1. <mark>联调基准 **90 秒**</mark><br><del>旧值</del> <script>alert(1)</script>',
    )
    expect(richHtml).toContain('<mark style="')
    expect(richHtml).toContain('<strong style="')
    expect(richHtml).toContain('90 秒</strong></mark>')
    expect(richHtml).toContain('<br />')
    expect(richHtml).toContain('<del style="')
    expect(richHtml).toContain('旧值</del>')
    expect(richHtml).toContain('&lt;script&gt;alert(1)&lt;/script&gt;')
    expect(richHtml).not.toContain('<script>')

    const stats = computeTextStatistics('<mark>纯水浸泡</mark><br><del>旧</del>')
    expect(stats.chineseChars).toBe(5)
    expect(stats.englishWords).toBe(0)
    expect(stats.characters).toBe(5)
  })
})
