import { describe, it, expect } from 'vitest'
import { generateMemoFilename, formatISODate, formatMemo, generateCommitMessage } from './memo-format'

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
