import type { ReactNode } from 'react'
import { findTextMatches } from '../shared/markdown-render'

export interface DocMatchEntry {
  index: number
  start: number
  end: number
  lineNumber: number
  isTitle: boolean
  snippet: string
}

/**
 * 在纯文本中用 <mark className="memo-hl-find"> 高亮匹配的搜索关键词（大小写不敏感）
 */
export function renderSearchHighlight(text: string, query: string): ReactNode {
  const needle = query.trim()
  if (!needle || !text) return text
  const ranges = findTextMatches(text, needle)
  if (!ranges.length) return text
  const parts: ReactNode[] = []
  let cursor = 0
  ranges.forEach((range, index) => {
    if (range.start > cursor) {
      parts.push(text.slice(cursor, range.start))
    }
    parts.push(
      <mark key={`sh-${index}-${range.start}`} className="memo-hl-find">
        {text.slice(range.start, range.end)}
      </mark>,
    )
    cursor = range.end
  })
  if (cursor < text.length) {
    parts.push(text.slice(cursor))
  }
  return parts
}

/**
 * 从 Memo 正文（不含首行标题）中提取包含首个命中词的上下文摘要片段
 */
export function extractSearchSnippet(detail: string, query: string, radius = 18): string | null {
  const needle = query.trim()
  if (!needle || !detail) return null
  const flattened = detail.replace(/\s+/g, ' ').trim()
  if (!flattened) return null
  const ranges = findTextMatches(flattened, needle)
  if (!ranges.length) return null
  const first = ranges[0]
  const start = Math.max(0, first.start - radius)
  const end = Math.min(flattened.length, first.end + radius * 2)
  const prefix = start > 0 ? '…' : ''
  const suffix = end < flattened.length ? '…' : ''
  return `${prefix}${flattened.slice(start, end)}${suffix}`
}

/**
 * 枚举整篇 Memo 中全部匹配项，返回行号与单行上下文片段（用于多处匹配清单直达）
 */
export function buildDocMatchEntries(body: string, query: string, radius = 20): DocMatchEntry[] {
  const needle = query.trim()
  if (!needle || !body) return []
  const ranges = findTextMatches(body, needle)
  if (!ranges.length) return []

  const firstNewline = body.indexOf('\n')
  const line0End = firstNewline === -1 ? body.length : firstNewline

  return ranges.map((range, index) => {
    let lineNumber = 1
    for (let i = 0; i < range.start; i++) {
      if (body.charCodeAt(i) === 10) lineNumber++
    }
    const isTitle = range.start <= line0End
    const lineStart = body.lastIndexOf('\n', Math.max(0, range.start - 1)) + 1
    const nextNewline = body.indexOf('\n', range.end)
    const lineEnd = nextNewline === -1 ? body.length : nextNewline

    const windowStart = Math.max(lineStart, range.start - radius)
    const windowEnd = Math.min(lineEnd, range.end + radius * 2)
    let rawSlice = body.slice(windowStart, windowEnd)
    if (isTitle && windowStart === 0) {
      rawSlice = rawSlice.replace(/^[-*#\s]+/, '')
    }
    const compact = rawSlice.replace(/\s+/g, ' ').trim()
    const prefix = windowStart > lineStart ? '…' : ''
    const suffix = windowEnd < lineEnd ? '…' : ''

    return {
      index,
      start: range.start,
      end: range.end,
      lineNumber,
      isTitle,
      snippet: `${prefix}${compact}${suffix}`,
    }
  })
}
