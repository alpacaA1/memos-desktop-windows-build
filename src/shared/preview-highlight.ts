import { INLINE_TOKEN_REGEX } from './markdown-render'

export interface SegmentSelection {
  segStart: number
  segEnd: number
  visibleStart: number
  visibleEnd: number
}

export interface SourceRange {
  start: number
  end: number
}

export interface MarkSpan {
  outerStart: number
  outerEnd: number
  innerStart: number
  innerEnd: number
  visibleStart: number
  visibleEnd: number
  innerText: string
  /** 若该 mark 嵌套在其它行内格式内，记录外层格式范围 */
  parentFormat?: SourceRange
}

export interface FormatSpan {
  outerStart: number
  outerEnd: number
  innerStart: number
  innerEnd: number
}

export interface InlineCharInfo {
  char: string
  srcStart: number
  srcEnd: number
  inMark: boolean
  markIndex: number | null
  atomicRange?: SourceRange
}

export interface AnalyzedInlineSource {
  source: string
  visibleText: string
  chars: InlineCharInfo[]
  marks: MarkSpan[]
  formats: FormatSpan[]
}

const MAX_INLINE_DEPTH = 4

export function analyzeInlineSource(source: string): AnalyzedInlineSource {
  const chars: InlineCharInfo[] = []
  const marks: MarkSpan[] = []
  const formats: FormatSpan[] = []

  function walk(
    text: string,
    baseOffset: number,
    depth: number,
    activeMarkIndex: number | null,
    parentFormat?: SourceRange,
  ) {
    if (!text) return
    if (depth >= MAX_INLINE_DEPTH) {
      for (let i = 0; i < text.length; i++) {
        chars.push({
          char: text[i],
          srcStart: baseOffset + i,
          srcEnd: baseOffset + i + 1,
          inMark: activeMarkIndex !== null,
          markIndex: activeMarkIndex,
        })
      }
      return
    }

    const regex = new RegExp(INLINE_TOKEN_REGEX.source, INLINE_TOKEN_REGEX.flags)
    let lastIndex = 0
    let match: RegExpExecArray | null

    while ((match = regex.exec(text)) !== null) {
      if (match.index > lastIndex) {
        const plain = text.slice(lastIndex, match.index)
        for (let i = 0; i < plain.length; i++) {
          chars.push({
            char: plain[i],
            srcStart: baseOffset + lastIndex + i,
            srcEnd: baseOffset + lastIndex + i + 1,
            inMark: activeMarkIndex !== null,
            markIndex: activeMarkIndex,
          })
        }
      }

      const tokenOuterStart = baseOffset + match.index
      const tokenOuterEnd = baseOffset + regex.lastIndex

      if (match[1] !== undefined) {
        // Inline code: `code`
        const codeText = match[1].slice(1, -1)
        const atomicRange: SourceRange = { start: tokenOuterStart, end: tokenOuterEnd }
        for (let i = 0; i < codeText.length; i++) {
          chars.push({
            char: codeText[i],
            srcStart: tokenOuterStart + 1 + i,
            srcEnd: tokenOuterStart + 1 + i + 1,
            inMark: activeMarkIndex !== null,
            markIndex: activeMarkIndex,
            atomicRange,
          })
        }
      } else if (match[2] !== undefined) {
        // Image: ![alt](src) -> not rendered as text
      } else if (match[5] !== undefined) {
        // Link: [label](href)
        const label = match[6]
        const atomicRange: SourceRange = { start: tokenOuterStart, end: tokenOuterEnd }
        for (let i = 0; i < label.length; i++) {
          chars.push({
            char: label[i],
            srcStart: tokenOuterStart + 1 + i,
            srcEnd: tokenOuterStart + 1 + i + 1,
            inMark: activeMarkIndex !== null,
            markIndex: activeMarkIndex,
            atomicRange,
          })
        }
      } else if (match[8] !== undefined) {
        // <br /> -> not rendered as text
      } else if (match[9] !== undefined) {
        // <mark ...>inner</mark>
        const inner = match[10]
        const openEndInMatch = match[9].indexOf('>') + 1
        const innerStart = tokenOuterStart + openEndInMatch
        const innerEnd = innerStart + inner.length
        const visStart = chars.length
        const nextMarkIdx = activeMarkIndex === null ? marks.length : activeMarkIndex
        if (activeMarkIndex === null) {
          marks.push({
            outerStart: tokenOuterStart,
            outerEnd: tokenOuterEnd,
            innerStart,
            innerEnd,
            visibleStart: visStart,
            visibleEnd: visStart,
            innerText: inner,
            parentFormat,
          })
        }
        walk(inner, innerStart, depth + 1, nextMarkIdx, parentFormat)
        if (activeMarkIndex === null) {
          marks[nextMarkIdx].visibleEnd = chars.length
        }
      } else if (match[21] !== undefined) {
        // ==inner==
        const inner = match[22]
        const innerStart = tokenOuterStart + 2
        const innerEnd = innerStart + inner.length
        const visStart = chars.length
        const nextMarkIdx = activeMarkIndex === null ? marks.length : activeMarkIndex
        if (activeMarkIndex === null) {
          marks.push({
            outerStart: tokenOuterStart,
            outerEnd: tokenOuterEnd,
            innerStart,
            innerEnd,
            visibleStart: visStart,
            visibleEnd: visStart,
            innerText: inner,
            parentFormat,
          })
        }
        walk(inner, innerStart, depth + 1, nextMarkIdx, parentFormat)
        if (activeMarkIndex === null) {
          marks[nextMarkIdx].visibleEnd = chars.length
        }
      } else if (match[11] !== undefined) {
        // <del ...>inner</del>
        const inner = match[12]
        const openEndInMatch = match[11].indexOf('>') + 1
        const innerStart = tokenOuterStart + openEndInMatch
        const innerEnd = innerStart + inner.length
        const fmt: FormatSpan = { outerStart: tokenOuterStart, outerEnd: tokenOuterEnd, innerStart, innerEnd }
        formats.push(fmt)
        walk(inner, innerStart, depth + 1, activeMarkIndex, { start: innerStart, end: innerEnd })
      } else if (match[13] !== undefined) {
        // ***inner***
        const inner = match[14]
        const innerStart = tokenOuterStart + 3
        const innerEnd = innerStart + inner.length
        const fmt: FormatSpan = { outerStart: tokenOuterStart, outerEnd: tokenOuterEnd, innerStart, innerEnd }
        formats.push(fmt)
        walk(inner, innerStart, depth + 1, activeMarkIndex, { start: innerStart, end: innerEnd })
      } else if (match[15] !== undefined) {
        // **inner**
        const inner = match[16]
        const innerStart = tokenOuterStart + 2
        const innerEnd = innerStart + inner.length
        const fmt: FormatSpan = { outerStart: tokenOuterStart, outerEnd: tokenOuterEnd, innerStart, innerEnd }
        formats.push(fmt)
        walk(inner, innerStart, depth + 1, activeMarkIndex, { start: innerStart, end: innerEnd })
      } else if (match[17] !== undefined) {
        // *inner*
        const inner = match[18]
        const innerStart = tokenOuterStart + 1
        const innerEnd = innerStart + inner.length
        const fmt: FormatSpan = { outerStart: tokenOuterStart, outerEnd: tokenOuterEnd, innerStart, innerEnd }
        formats.push(fmt)
        walk(inner, innerStart, depth + 1, activeMarkIndex, { start: innerStart, end: innerEnd })
      } else if (match[19] !== undefined) {
        // ~~inner~~
        const inner = match[20]
        const innerStart = tokenOuterStart + 2
        const innerEnd = innerStart + inner.length
        const fmt: FormatSpan = { outerStart: tokenOuterStart, outerEnd: tokenOuterEnd, innerStart, innerEnd }
        formats.push(fmt)
        walk(inner, innerStart, depth + 1, activeMarkIndex, { start: innerStart, end: innerEnd })
      }

      lastIndex = regex.lastIndex
    }

    if (lastIndex < text.length) {
      const tail = text.slice(lastIndex)
      for (let i = 0; i < tail.length; i++) {
        chars.push({
          char: tail[i],
          srcStart: baseOffset + lastIndex + i,
          srcEnd: baseOffset + lastIndex + i + 1,
          inMark: activeMarkIndex !== null,
          markIndex: activeMarkIndex,
        })
      }
    }
  }

  walk(source, 0, 0, null)

  return {
    source,
    visibleText: chars.map((c) => c.char).join(''),
    chars,
    marks,
    formats,
  }
}

function trimVisibleSelection(
  analyzed: AnalyzedInlineSource,
  visibleStart: number,
  visibleEnd: number,
): { start: number; end: number } | null {
  let start = Math.max(0, Math.min(visibleStart, analyzed.chars.length))
  let end = Math.max(start, Math.min(visibleEnd, analyzed.chars.length))
  while (start < end && /\s/.test(analyzed.chars[start].char)) start++
  while (end > start && /\s/.test(analyzed.chars[end - 1].char)) end--
  if (start >= end) return null
  return { start, end }
}

export interface SelectionHighlightInspection {
  canAct: boolean
  mode: 'highlight' | 'unhighlight'
}

export function inspectSegmentSelections(
  body: string,
  selections: SegmentSelection[],
): SelectionHighlightInspection {
  let hasNonWhitespace = false
  let allInMark = true

  for (const sel of selections) {
    if (sel.segStart < 0 || sel.segEnd > body.length || sel.segStart >= sel.segEnd) continue
    const analyzed = analyzeInlineSource(body.slice(sel.segStart, sel.segEnd))
    const trimmed = trimVisibleSelection(analyzed, sel.visibleStart, sel.visibleEnd)
    if (!trimmed) continue
    for (let i = trimmed.start; i < trimmed.end; i++) {
      if (/\s/.test(analyzed.chars[i].char)) continue
      hasNonWhitespace = true
      if (!analyzed.chars[i].inMark) {
        allInMark = false
      }
    }
  }

  if (!hasNonWhitespace) {
    return { canAct: false, mode: 'highlight' }
  }
  return {
    canAct: true,
    mode: allInMark ? 'unhighlight' : 'highlight',
  }
}

function expandRangeForFormatsAndAtomics(
  analyzed: AnalyzedInlineSource,
  visStart: number,
  visEnd: number,
): SourceRange {
  const firstChar = analyzed.chars[visStart]
  const lastChar = analyzed.chars[visEnd - 1]
  let start = firstChar.atomicRange ? firstChar.atomicRange.start : firstChar.srcStart
  let end = lastChar.atomicRange ? lastChar.atomicRange.end : lastChar.srcEnd

  // Expand to include any format wrapper if the selection fully covers its inner text
  let changed = true
  while (changed) {
    changed = false
    for (const fmt of analyzed.formats) {
      if (start <= fmt.innerStart && end >= fmt.innerEnd) {
        if (fmt.outerStart < start) {
          start = fmt.outerStart
          changed = true
        }
        if (fmt.outerEnd > end) {
          end = fmt.outerEnd
          changed = true
        }
      }
    }
  }
  return { start, end }
}

/**
 * 若目标区间与某个行内格式容器半重叠（只跨了一侧边界），
 * 自动按格式边界拆分成多段合法区间，避免生成 `==a **b==c**` 破坏语法。
 */
function splitRangeAtPartialFormats(range: SourceRange, formats: FormatSpan[]): SourceRange[] {
  let ranges: SourceRange[] = [range]

  for (const fmt of formats) {
    const next: SourceRange[] = []
    for (const r of ranges) {
      const startsBefore = r.start < fmt.outerStart
      const startsInside = r.start >= fmt.innerStart && r.start < fmt.innerEnd
      const endsInside = r.end > fmt.innerStart && r.end <= fmt.innerEnd
      const endsAfter = r.end > fmt.outerEnd

      if (startsBefore && endsInside) {
        // Crosses left boundary of format
        if (r.start < fmt.outerStart) next.push({ start: r.start, end: fmt.outerStart })
        if (fmt.innerStart < r.end) next.push({ start: fmt.innerStart, end: r.end })
      } else if (startsInside && endsAfter) {
        // Crosses right boundary of format
        if (r.start < fmt.innerEnd) next.push({ start: r.start, end: fmt.innerEnd })
        if (fmt.outerEnd < r.end) next.push({ start: fmt.outerEnd, end: r.end })
      } else {
        next.push(r)
      }
    }
    ranges = next
  }

  return ranges.filter((r) => r.start < r.end)
}

function highlightSegmentSource(source: string, visibleStart: number, visibleEnd: number): string {
  const analyzed = analyzeInlineSource(source)
  const trimmed = trimVisibleSelection(analyzed, visibleStart, visibleEnd)
  if (!trimmed) return source

  const rawRange = expandRangeForFormatsAndAtomics(analyzed, trimmed.start, trimmed.end)
  const safeRanges = splitRangeAtPartialFormats(rawRange, analyzed.formats)
  if (!safeRanges.length) return source

  // Apply from right to left so offsets stay valid
  let result = source
  const sorted = [...safeRanges].sort((a, b) => b.start - a.start)

  for (const target of sorted) {
    const curAnalyzed = analyzeInlineSource(result)
    let wrapStart = target.start
    let wrapEnd = target.end

    // Trim whitespace at boundaries in source
    while (wrapStart < wrapEnd && /\s/.test(result[wrapStart])) wrapStart++
    while (wrapEnd > wrapStart && /\s/.test(result[wrapEnd - 1])) wrapEnd--
    if (wrapStart >= wrapEnd) continue

    // Find overlapping or immediately adjacent existing marks within the same format scope
    const overlappingMarks = curAnalyzed.marks.filter((m) => {
      if (m.outerEnd < wrapStart || m.outerStart > wrapEnd) return false
      if (m.parentFormat) {
        // Only merge if target is inside the same parent format or wraps it completely
        const insideSame = wrapStart >= m.parentFormat.start && wrapEnd <= m.parentFormat.end
        const wrapsParent = wrapStart <= m.parentFormat.start && wrapEnd >= m.parentFormat.end
        if (!insideSame && !wrapsParent) return false
      }
      return true
    })

    if (overlappingMarks.length > 0) {
      // Expand wrapStart/wrapEnd to cover all overlapping marks, then strip their mark delimiters
      for (const m of overlappingMarks) {
        if (m.outerStart < wrapStart) wrapStart = m.outerStart
        if (m.outerEnd > wrapEnd) wrapEnd = m.outerEnd
      }
      // Build inner content by stripping overlapping mark tags
      let inner = ''
      let cursor = wrapStart
      const sortedMarks = [...overlappingMarks].sort((a, b) => a.outerStart - b.outerStart)
      for (const m of sortedMarks) {
        if (m.outerStart > cursor) {
          inner += result.slice(cursor, m.outerStart)
        }
        inner += m.innerText
        cursor = m.outerEnd
      }
      if (cursor < wrapEnd) {
        inner += result.slice(cursor, wrapEnd)
      }
      result = `${result.slice(0, wrapStart)}==${inner}==${result.slice(wrapEnd)}`
    } else {
      const slice = result.slice(wrapStart, wrapEnd)
      result = `${result.slice(0, wrapStart)}==${slice}==${result.slice(wrapEnd)}`
    }
  }

  return result
}

function unhighlightSegmentSource(source: string, visibleStart: number, visibleEnd: number): string {
  const analyzed = analyzeInlineSource(source)
  const trimmed = trimVisibleSelection(analyzed, visibleStart, visibleEnd)
  if (!trimmed) return source

  const overlappingMarks = analyzed.marks.filter(
    (m) => m.visibleEnd > trimmed.start && m.visibleStart < trimmed.end,
  )
  if (!overlappingMarks.length) return source

  let result = source
  const sortedMarks = [...overlappingMarks].sort((a, b) => b.outerStart - a.outerStart)

  for (const m of sortedMarks) {
    const overlapVisStart = Math.max(m.visibleStart, trimmed.start)
    const overlapVisEnd = Math.min(m.visibleEnd, trimmed.end)

    // Check if selection covers all non-whitespace chars of this mark
    let coversAll = true
    for (let i = m.visibleStart; i < m.visibleEnd; i++) {
      if (/\s/.test(analyzed.chars[i].char)) continue
      if (i < overlapVisStart || i >= overlapVisEnd) {
        coversAll = false
        break
      }
    }

    if (coversAll) {
      result = result.slice(0, m.outerStart) + m.innerText + result.slice(m.outerEnd)
    } else {
      const cutStartChar = analyzed.chars[overlapVisStart]
      const cutEndChar = analyzed.chars[overlapVisEnd - 1]
      const cutStart = Math.max(
        m.innerStart,
        cutStartChar.atomicRange ? cutStartChar.atomicRange.start : cutStartChar.srcStart,
      )
      const cutEnd = Math.min(
        m.innerEnd,
        cutEndChar.atomicRange ? cutEndChar.atomicRange.end : cutEndChar.srcEnd,
      )

      const leftRaw = result.slice(m.innerStart, cutStart)
      const midRaw = result.slice(cutStart, cutEnd)
      const rightRaw = result.slice(cutEnd, m.innerEnd)

      const leftPart = leftRaw.trim() ? `==${leftRaw}==` : leftRaw
      const rightPart = rightRaw.trim() ? `==${rightRaw}==` : rightRaw
      result = result.slice(0, m.outerStart) + leftPart + midRaw + rightPart + result.slice(m.outerEnd)
    }
  }

  return result
}

export function applyHighlightToBody(body: string, selections: SegmentSelection[]): string {
  const valid = selections
    .filter((s) => s.segStart >= 0 && s.segEnd <= body.length && s.segStart < s.segEnd && s.visibleStart < s.visibleEnd)
    .sort((a, b) => b.segStart - a.segStart)

  let next = body
  for (const sel of valid) {
    const segSource = next.slice(sel.segStart, sel.segEnd)
    const updated = highlightSegmentSource(segSource, sel.visibleStart, sel.visibleEnd)
    if (updated !== segSource) {
      next = next.slice(0, sel.segStart) + updated + next.slice(sel.segEnd)
    }
  }
  return next
}

export function removeHighlightFromBody(body: string, selections: SegmentSelection[]): string {
  const valid = selections
    .filter((s) => s.segStart >= 0 && s.segEnd <= body.length && s.segStart < s.segEnd && s.visibleStart < s.visibleEnd)
    .sort((a, b) => b.segStart - a.segStart)

  let next = body
  for (const sel of valid) {
    const segSource = next.slice(sel.segStart, sel.segEnd)
    const updated = unhighlightSegmentSource(segSource, sel.visibleStart, sel.visibleEnd)
    if (updated !== segSource) {
      next = next.slice(0, sel.segStart) + updated + next.slice(sel.segEnd)
    }
  }
  return next
}

export function removeMarkAtOccurrence(
  body: string,
  segStart: number,
  segEnd: number,
  markIndex: number,
): { nextBody: string; removedText: string } {
  if (segStart < 0 || segEnd > body.length || segStart >= segEnd) {
    return { nextBody: body, removedText: '' }
  }
  const segSource = body.slice(segStart, segEnd)
  const analyzed = analyzeInlineSource(segSource)
  const target = analyzed.marks[markIndex]
  if (!target) {
    return { nextBody: body, removedText: '' }
  }
  const updatedSeg = segSource.slice(0, target.outerStart) + target.innerText + segSource.slice(target.outerEnd)
  const nextBody = body.slice(0, segStart) + updatedSeg + body.slice(segEnd)
  const removedText = analyzed.visibleText.slice(target.visibleStart, target.visibleEnd)
  return { nextBody, removedText }
}
