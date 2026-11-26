import { describe, it, expect } from 'vitest'
import {
  buildMemoExportFiles,
  formatISODate,
  formatMemo,
  generateCommitMessage,
  generateMemoFilename,
  sanitizeExportSegment,
} from './memo-format'

describe('generateMemoFilename', () => {
  it('should generate YYYY-MM-DD-HHmmss.md format', () => {
    const date = new Date(2026, 5, 30, 14, 20, 5) // 2026-06-30 14:20:05
    expect(generateMemoFilename(date)).toBe('2026-06-30-142005.md')
  })

  it('should pad single-digit values', () => {
    const date = new Date(2026, 0, 5, 3, 7, 9) // 2026-01-05 03:07:09
    expect(generateMemoFilename(date)).toBe('2026-01-05-030709.md')
  })
})

describe('formatISODate', () => {
  it('should include timezone offset', () => {
    const date = new Date(2026, 5, 30, 14, 20, 0)
    const result = formatISODate(date)
    // 格式: YYYY-MM-DDTHH:mm:ss±HH:MM
    expect(result).toMatch(/^2026-06-30T14:20:00[+-]\d{2}:\d{2}$/)
  })
})

describe('formatMemo', () => {
  it('should generate valid frontmatter with all fields', () => {
    const date = new Date(2026, 5, 30, 14, 20, 0)
    const result = formatMemo(
      {
        body: 'This is a test memo.',
        tags: ['idea', 'note'],
        sourceTitle: 'Example Page',
        sourceUrl: 'https://example.com',
      },
      date,
    )

    expect(result).toContain('---')
    expect(result).toContain('date: 2026-06-30T14:20:00')
    expect(result).toContain('tags: [idea, note]')
    expect(result).toContain('sourceTitle: "Example Page"')
    expect(result).toContain('sourceUrl: https://example.com')
    expect(result).toContain('This is a test memo.')
  })

  it('should omit sourceTitle and sourceUrl when not provided', () => {
    const result = formatMemo(
      { body: 'Quick note', tags: [] },
      new Date(2026, 5, 30, 14, 20, 0),
    )

    expect(result).not.toContain('sourceTitle')
    expect(result).not.toContain('sourceUrl')
    expect(result).toContain('tags: []')
    expect(result).toContain('Quick note')
  })

  it('should escape double quotes in sourceTitle', () => {
    const result = formatMemo(
      {
        body: 'Test',
        tags: [],
        sourceTitle: 'Page "with" quotes',
      },
      new Date(2026, 5, 30, 14, 20, 0),
    )

    expect(result).toContain('sourceTitle: "Page \\"with\\" quotes"')
  })

  it('should include pinned: true in frontmatter when memo is pinned', () => {
    const result = formatMemo(
      {
        body: 'Pinned memo',
        tags: ['top'],
        pinned: true,
      },
      new Date(2026, 5, 30, 14, 20, 0),
    )

    expect(result).toContain('pinned: true')
  })

  it('should include folder in frontmatter when memo belongs to a folder', () => {
    const result = formatMemo(
      {
        body: 'Folder memo',
        tags: [],
        folder: '技术笔记',
      },
      new Date(2026, 5, 30, 14, 20, 0),
    )

    expect(result).toContain('folder: "技术笔记"')
  })
})

describe('generateCommitMessage', () => {
  it('should truncate long body at 50 chars with ellipsis', () => {
    const longBody = 'A'.repeat(60)
    const result = generateCommitMessage({ body: longBody, tags: [] })
    expect(result).toBe(`memo: ${'A'.repeat(50)}…`)
  })

  it('should not add ellipsis for short body', () => {
    const result = generateCommitMessage({ body: 'Short memo', tags: [] })
    expect(result).toBe('memo: Short memo')
  })

  it('should replace newlines with spaces', () => {
    const result = generateCommitMessage({ body: 'Line 1\nLine 2', tags: [] })
    expect(result).toBe('memo: Line 1 Line 2')
  })
})

describe('sanitizeExportSegment & buildMemoExportFiles', () => {
  it('sanitizes unsafe path characters, dots, and Windows reserved names', () => {
    expect(sanitizeExportSegment('11.18 周三')).toBe('11.18 周三')
    expect(sanitizeExportSegment('foo/bar:baz?*"<>|')).toBe('foo-bar-baz-')
    expect(sanitizeExportSegment('...')).toBe('无标题')
    expect(sanitizeExportSegment('CON')).toBe('CON_')
    expect(sanitizeExportSegment('nul.txt')).toBe('nul.txt_')
  })

  it('builds nested folder/title.md export paths with case-insensitive deduplication', () => {
    const files = buildMemoExportFiles([
      {
        id: 'm1',
        path: '2026-11-18-111939.md',
        body: '# 11.18 周三\n正文 A',
        folder: 'Daily/11月/11月 W3',
        tags: [],
        savedAt: '2026-11-18T11:19:39.000Z',
      },
      {
        id: 'm2',
        path: '2026-11-18-120000.md',
        body: '11.18 周三\n正文 B',
        folder: 'Daily/11月/11月 W3',
        tags: [],
        savedAt: '2026-11-18T12:00:00.000Z',
      },
      {
        id: 'm3',
        path: '2026-11-19-154841.md',
        body: 'Letter\nHello',
        folder: 'Notes',
        tags: [],
        savedAt: '2026-11-19T15:48:41.000Z',
      },
      {
        id: 'm4',
        path: '2026-11-20-165916.md',
        body: '随手记一条\n根目录内容',
        tags: [],
        savedAt: '2026-11-20T16:59:16.000Z',
      },
    ])

    expect(files.map((f) => f.filename)).toEqual([
      'Daily/11月/11月 W3/11.18 周三.md',
      'Daily/11月/11月 W3/11.18 周三-2.md',
      'Notes/Letter.md',
      '随手记一条.md',
    ])
    expect(files[0].content).toContain('folder: "Daily/11月/11月 W3"')
    expect(files[0].content).toContain('# 11.18 周三')
  })
})
