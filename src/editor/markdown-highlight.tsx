import React from 'react'
import { findTextMatches } from '../shared/markdown-render'

export type HighlightTokenKind =
  | 'plain'
  | 'marker'
  | 'heading'
  | 'quote'
  | 'inline-code'
  | 'code-block'
  | 'bold'
  | 'del'
  | 'mark'
  | 'link'
  | 'memo-ref'

export interface HighlightSegment {
  text: string
  kind: HighlightTokenKind
}

const INLINE_PATTERN =
  /(`[^`\n]+`)|(<br\s*\/?>)|(<mark(?:\s[^>\n]*)?>)((?:(?!<\/?mark(?:\s[^>\n]*)?>)[^\n])+)(<\/mark\s*>)|(<del(?:\s[^>\n]*)?>)((?:(?!<\/?del(?:\s[^>\n]*)?>)[^\n])+)(<\/del\s*>)|(\*\*[^*\n]+\*\*)|(~~[^~\n]+~~)|(==[^=\n]+(?:=[^=\n]+)*==)|(\[[^\]\n]+\]\([^)\n]+\))/gi
const MEMO_REF_TOKEN_PATTERN = /^\[[^\]\n]+\]\(memo:\/\/[^)\s]+\)$/

function tokenizeInline(text: string, defaultKind: HighlightTokenKind = 'plain'): HighlightSegment[] {
  const segments: HighlightSegment[] = []
  let lastIndex = 0
  INLINE_PATTERN.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = INLINE_PATTERN.exec(text)) !== null) {
    if (match.index > lastIndex) {
      segments.push({ text: text.slice(lastIndex, match.index), kind: defaultKind })
    }
    if (match[1] !== undefined) {
      segments.push({ text: match[1], kind: 'inline-code' })
    } else if (match[2] !== undefined) {
      segments.push({ text: match[2], kind: 'marker' })
    } else if (match[3] !== undefined) {
      segments.push({ text: match[3], kind: 'marker' })
      segments.push({ text: match[4], kind: 'mark' })
      segments.push({ text: match[5], kind: 'marker' })
    } else if (match[6] !== undefined) {
      segments.push({ text: match[6], kind: 'marker' })
      segments.push({ text: match[7], kind: 'del' })
      segments.push({ text: match[8], kind: 'marker' })
    } else if (match[9] !== undefined) {
      segments.push({ text: match[9], kind: 'bold' })
    } else if (match[10] !== undefined) {
      segments.push({ text: match[10], kind: 'del' })
    } else if (match[11] !== undefined) {
      segments.push({ text: match[11], kind: 'mark' })
    } else if (match[12] !== undefined) {
      segments.push({ text: match[12], kind: MEMO_REF_TOKEN_PATTERN.test(match[12]) ? 'memo-ref' : 'link' })
    }
    lastIndex = match.index + match[0].length
  }
  if (lastIndex < text.length) {
    segments.push({ text: text.slice(lastIndex), kind: defaultKind })
  }
  return segments
}

/**
 * 将 Markdown 文本拆分为与原文逐字符 1:1 对应的语法高亮片段，
 * 仅改变颜色而不改变字宽，确保与透明 textarea 光标完全对齐。
 */
export function tokenizeMarkdownHighlight(text: string): HighlightSegment[] {
  const lines = text.split('\n')
  const segments: HighlightSegment[] = []
  let inFence = false

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]
    const trimmed = line.trimStart()

    if (trimmed.startsWith('```')) {
      segments.push({ text: line, kind: 'code-block' })
      inFence = !inFence
    } else if (inFence) {
      segments.push({ text: line, kind: 'code-block' })
    } else {
      const headingMatch = line.match(/^(\s*#{1,6}\s+)(.*)$/)
      if (headingMatch) {
        segments.push({ text: headingMatch[1], kind: 'marker' })
        if (headingMatch[2]) segments.push(...tokenizeInline(headingMatch[2], 'heading'))
      } else if (/^\s*([-*_])\1{2,}\s*$/.test(line)) {
        segments.push({ text: line, kind: 'marker' })
      } else {
        const quoteMatch = line.match(/^(\s*>\s?)(.*)$/)
        if (quoteMatch) {
          segments.push({ text: quoteMatch[1], kind: 'marker' })
          if (quoteMatch[2]) segments.push(...tokenizeInline(quoteMatch[2], 'quote'))
        } else if (line.length > 0) {
          segments.push(...tokenizeInline(line))
        }
      }
    }

    if (i < lines.length - 1) {
      segments.push({ text: '\n', kind: 'plain' })
    }
  }

  return segments
}

export function renderMarkdownHighlight(
  text: string,
  findQuery = '',
  activeMatchIndex = -1,
): React.ReactNode {
  const normalizedText = text.replace(/\r\n?/g, '\n')
  const segments = tokenizeMarkdownHighlight(normalizedText)
  const matches = findQuery ? findTextMatches(normalizedText, findQuery) : []

  if (!matches.length) {
    return (
      <>
        {segments.map((seg, idx) =>
          seg.kind === 'plain' ? (
            <React.Fragment key={idx}>{seg.text}</React.Fragment>
          ) : (
            <span key={idx} className={`memo-hl-${seg.kind}`}>
              {seg.text}
            </span>
          ),
        )}
        {normalizedText.endsWith('\n') || normalizedText.length === 0 ? '\u200b' : null}
      </>
    )
  }

  let offset = 0
  let matchCursor = 0
  const nodes: React.ReactNode[] = []

  segments.forEach((seg, segIdx) => {
    const segStart = offset
    const segEnd = segStart + seg.text.length
    offset = segEnd

    while (matchCursor < matches.length && matches[matchCursor].end <= segStart) {
      matchCursor += 1
    }

    const parts: React.ReactNode[] = []
    let pos = segStart
    let mIdx = matchCursor

    while (mIdx < matches.length && matches[mIdx].start < segEnd) {
      const m = matches[mIdx]
      const overlapStart = Math.max(segStart, m.start)
      const overlapEnd = Math.min(segEnd, m.end)
      if (overlapStart > pos) {
        parts.push(seg.text.slice(pos - segStart, overlapStart - segStart))
      }
      parts.push(
        <mark
          key={`m-${segIdx}-${mIdx}`}
          data-editor-match-index={mIdx}
          className={`memo-hl-find ${mIdx === activeMatchIndex ? 'is-active' : ''}`}
        >
          {seg.text.slice(overlapStart - segStart, overlapEnd - segStart)}
        </mark>,
      )
      pos = overlapEnd
      if (m.end <= segEnd) {
        mIdx += 1
      } else {
        break
      }
    }

    if (pos < segEnd) {
      parts.push(seg.text.slice(pos - segStart))
    }

    if (seg.kind === 'plain') {
      nodes.push(<React.Fragment key={segIdx}>{parts}</React.Fragment>)
    } else {
      nodes.push(
        <span key={segIdx} className={`memo-hl-${seg.kind}`}>
          {parts}
        </span>,
      )
    }
  })

  return (
    <>
      {nodes}
      {normalizedText.endsWith('\n') || normalizedText.length === 0 ? '\u200b' : null}
    </>
  )
}
