import { parseMemoLinkUri } from './memo-references'

export interface TextMatchRange {
  start: number
  end: number
}

/**
 * 在文本中查找所有匹配项（不区分大小写，忽略空查询）
 */
export function findTextMatches(text: string, query: string): TextMatchRange[] {
  if (!query) return []
  const ranges: TextMatchRange[] = []
  const haystack = text.toLocaleLowerCase()
  const needle = query.toLocaleLowerCase()
  if (!needle) return []
  let index = 0
  while (index <= haystack.length - needle.length) {
    const found = haystack.indexOf(needle, index)
    if (found === -1) break
    ranges.push({ start: found, end: found + needle.length })
    index = found + Math.max(1, needle.length)
  }
  return ranges
}

export function replaceSingleMatch(
  text: string,
  match: TextMatchRange,
  replacement: string,
): { nextText: string; nextCursor: number } {
  const nextText = text.slice(0, match.start) + replacement + text.slice(match.end)
  return {
    nextText,
    nextCursor: match.start + replacement.length,
  }
}

export function replaceAllMatches(
  text: string,
  query: string,
  replacement: string,
): { nextText: string; count: number } {
  const matches = findTextMatches(text, query)
  if (!matches.length) return { nextText: text, count: 0 }
  let cursor = 0
  let result = ''
  for (const match of matches) {
    result += text.slice(cursor, match.start) + replacement
    cursor = match.end
  }
  result += text.slice(cursor)
  return { nextText: result, count: matches.length }
}

export type CodeTokenType = 'keyword' | 'string' | 'comment' | 'number' | 'function' | 'plain'

export interface CodeToken {
  type: CodeTokenType
  value: string
}

const CODE_TOKEN_REGEX =
  /(\/\/[^\n]*|#[^\n]*|\/\*[\s\S]*?\*\/)|("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)|\b(async|await|break|case|catch|class|const|continue|def|default|delete|do|else|enum|export|extends|false|finally|fn|for|from|function|if|impl|import|in|interface|let|loop|match|mod|mut|new|nil|None|null| package|private|pub|public|return|self|Self|static|struct|super|switch|then|this|throw|trait|true|try|type|typeof|undefined|use|var|void|where|while|yield)\b|\b(\d+(?:\.\d+)?)\b|\b([A-Za-z_]\w*)(?=\s*\()/g

export function tokenizeCode(code: string): CodeToken[] {
  const tokens: CodeToken[] = []
  let lastIndex = 0
  CODE_TOKEN_REGEX.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = CODE_TOKEN_REGEX.exec(code)) !== null) {
    if (match.index > lastIndex) {
      tokens.push({ type: 'plain', value: code.slice(lastIndex, match.index) })
    }
    if (match[1] !== undefined) {
      tokens.push({ type: 'comment', value: match[1] })
    } else if (match[2] !== undefined) {
      tokens.push({ type: 'string', value: match[2] })
    } else if (match[3] !== undefined) {
      tokens.push({ type: 'keyword', value: match[3] })
    } else if (match[4] !== undefined) {
      tokens.push({ type: 'number', value: match[4] })
    } else if (match[5] !== undefined) {
      tokens.push({ type: 'function', value: match[5] })
    }
    lastIndex = CODE_TOKEN_REGEX.lastIndex
  }
  if (lastIndex < code.length) {
    tokens.push({ type: 'plain', value: code.slice(lastIndex) })
  }
  return tokens
}

export type TableAlign = 'left' | 'center' | 'right' | null

export interface SourceLineSpan {
  start: number
  end: number
}

export interface MarkdownListItem {
  text: string
  textSpan?: SourceLineSpan
  checked?: boolean
  children?: MarkdownBlock[]
}

export type CalloutKind = 'NOTE' | 'TIP' | 'IMPORTANT' | 'WARNING' | 'CAUTION'

export const CALLOUT_LABELS: Record<CalloutKind, string> = {
  NOTE: '提示',
  TIP: '技巧',
  IMPORTANT: '重要',
  WARNING: '注意',
  CAUTION: '警告',
}

export type MarkdownBlock =
  | { type: 'heading'; level: 1 | 2 | 3 | 4 | 5 | 6; text: string }
  | { type: 'paragraph'; text: string; lineSpans?: SourceLineSpan[] }
  | { type: 'code'; language: string; code: string }
  | { type: 'blockquote'; callout?: CalloutKind; blocks: MarkdownBlock[] }
  | { type: 'list'; ordered: boolean; start: number; listType?: '1' | 'a' | 'A' | 'i' | 'I'; items: MarkdownListItem[] }
  | { type: 'table'; headers: string[]; headerSpans?: SourceLineSpan[]; aligns: TableAlign[]; rows: string[][]; rowCellSpans?: SourceLineSpan[][] }
  | { type: 'hr' }

interface IndexedLine {
  text: string
  start: number
}

function splitLinesWithOffsets(markdown: string): IndexedLine[] {
  const result: IndexedLine[] = []
  let lineStart = 0
  let i = 0
  while (i < markdown.length) {
    const ch = markdown[i]
    if (ch === '\r' || ch === '\n') {
      result.push({ text: markdown.slice(lineStart, i), start: lineStart })
      if (ch === '\r' && markdown[i + 1] === '\n') i += 2
      else i += 1
      lineStart = i
    } else {
      i += 1
    }
  }
  result.push({ text: markdown.slice(lineStart), start: lineStart })
  return result
}

function isTableSeparatorLine(line: string): boolean {
  const trimmed = line.trim()
  if (!trimmed.includes('|')) return false
  const cells = splitTableRow(trimmed)
  return cells.length > 0 && cells.every((cell) => /^:?-{3,}:?$/.test(cell.trim()))
}

function splitTableRowWithSpans(line: string, lineStart: number): { cells: string[]; spans: SourceLineSpan[] } {
  let lead = 0
  while (lead < line.length && /\s/.test(line[lead])) lead++
  let trail = line.length
  while (trail > lead && /\s/.test(line[trail - 1])) trail--
  if (lead < trail && line[lead] === '|') lead++
  if (trail > lead && line[trail - 1] === '|') trail--

  const cells: string[] = []
  const spans: SourceLineSpan[] = []
  let cursor = lead
  while (cursor <= trail) {
    const pipeIdx = line.indexOf('|', cursor)
    const rawEnd = pipeIdx === -1 || pipeIdx > trail ? trail : pipeIdx
    let cellStart = cursor
    let cellEnd = rawEnd
    while (cellStart < cellEnd && /\s/.test(line[cellStart])) cellStart++
    while (cellEnd > cellStart && /\s/.test(line[cellEnd - 1])) cellEnd--
    cells.push(line.slice(cellStart, cellEnd))
    spans.push({ start: lineStart + cellStart, end: lineStart + cellEnd })
    if (pipeIdx === -1 || pipeIdx >= trail) break
    cursor = pipeIdx + 1
  }
  return { cells, spans }
}

function splitTableRow(line: string): string[] {
  return splitTableRowWithSpans(line, 0).cells
}

function parseTableAligns(separatorLine: string): TableAlign[] {
  return splitTableRow(separatorLine).map((cell) => {
    const c = cell.trim()
    if (c.startsWith(':') && c.endsWith(':')) return 'center'
    if (c.endsWith(':')) return 'right'
    if (c.startsWith(':')) return 'left'
    return null
  })
}

const HEADING_REGEX = /^(#{1,6})\s+(.+?)\s*$/
const HR_REGEX = /^(?:[-*_]\s*){3,}$/
const FENCE_OPEN_REGEX = /^(\s*)(`{3,}|~{3,})([^\n`]*)$/
const LIST_LINE_REGEX = /^(\s*)([-*+]|(?:\d+|[ivxlcdm]+|[a-zA-Z])[.)])\s+(.*)$/i
const ROMAN_LIST_MARKERS = ['i', 'ii', 'iii', 'iv', 'v', 'vi', 'vii', 'viii', 'ix', 'x']

function parseMarkdownListMarker(marker: string): { ordered: boolean; start: number; listType?: '1' | 'a' | 'A' | 'i' | 'I' } | null {
  if (/^[-*+]$/.test(marker)) return { ordered: false, start: 1 }
  const numMatch = marker.match(/^(\d+)[.)]$/)
  if (numMatch) return { ordered: true, start: parseInt(numMatch[1], 10) || 1, listType: '1' }
  const romanMatch = marker.match(/^([ivxlcdm]+)[.)]$/i)
  if (romanMatch) {
    const idx = ROMAN_LIST_MARKERS.indexOf(romanMatch[1].toLowerCase())
    if (idx >= 0) {
      return { ordered: true, start: idx + 1, listType: romanMatch[1] === romanMatch[1].toUpperCase() ? 'I' : 'i' }
    }
  }
  const alphaMatch = marker.match(/^([a-zA-Z])[.)]$/)
  if (alphaMatch) {
    const upper = alphaMatch[1] === alphaMatch[1].toUpperCase()
    const start = alphaMatch[1].toLowerCase().charCodeAt(0) - 96
    return { ordered: true, start, listType: upper ? 'A' : 'a' }
  }
  return null
}
const TASK_MARKER_REGEX = /^\[([ xX])\]\s+(.*)$/
const CALLOUT_MARKER_REGEX = /^(\s*)\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*(.*)$/i

function parseMarkdownIndexedLines(lines: IndexedLine[], includeSourceSpans: boolean): MarkdownBlock[] {
  const blocks: MarkdownBlock[] = []
  let i = 0

  while (i < lines.length) {
    const entry = lines[i]
    const line = entry.text

    if (!line.trim()) {
      i++
      continue
    }

    // Fenced code block
    const fenceMatch = line.match(FENCE_OPEN_REGEX)
    if (fenceMatch) {
      const fenceChars = fenceMatch[2]
      const fenceChar = fenceChars[0]
      const fenceLen = fenceChars.length
      const language = fenceMatch[3].trim().split(/\s+/)[0] || ''
      i++
      const codeLines: string[] = []
      while (i < lines.length) {
        const closeLine = lines[i].text
        const closeMatch = closeLine.match(/^\s*(`{3,}|~{3,})\s*$/)
        if (closeMatch && closeMatch[1][0] === fenceChar && closeMatch[1].length >= fenceLen) {
          i++
          break
        }
        codeLines.push(closeLine)
        i++
      }
      blocks.push({ type: 'code', language, code: codeLines.join('\n') })
      continue
    }

    // Heading
    const headingMatch = line.match(HEADING_REGEX)
    if (headingMatch) {
      const level = Math.min(6, Math.max(1, headingMatch[1].length)) as 1 | 2 | 3 | 4 | 5 | 6
      blocks.push({ type: 'heading', level, text: headingMatch[2] })
      i++
      continue
    }

    // Horizontal rule
    if (HR_REGEX.test(line.trim())) {
      blocks.push({ type: 'hr' })
      i++
      continue
    }

    // Table
    if (line.includes('|') && i + 1 < lines.length && isTableSeparatorLine(lines[i + 1].text)) {
      const headerRow = splitTableRowWithSpans(line, entry.start)
      const aligns = parseTableAligns(lines[i + 1].text)
      i += 2
      const rows: string[][] = []
      const rowCellSpans: SourceLineSpan[][] = []
      while (i < lines.length && lines[i].text.trim() && lines[i].text.includes('|')) {
        const parsedRow = splitTableRowWithSpans(lines[i].text, lines[i].start)
        rows.push(parsedRow.cells)
        rowCellSpans.push(parsedRow.spans)
        i++
      }
      blocks.push({
        type: 'table',
        headers: headerRow.cells,
        ...(includeSourceSpans ? { headerSpans: headerRow.spans } : {}),
        aligns,
        rows,
        ...(includeSourceSpans ? { rowCellSpans } : {}),
      })
      continue
    }

    // Blockquote
    if (/^\s*>\s?/.test(line)) {
      const quoteLines: IndexedLine[] = []
      while (i < lines.length && /^\s*>\s?/.test(lines[i].text)) {
        const prefixMatch = lines[i].text.match(/^\s*>\s?/)
        const prefixLen = prefixMatch ? prefixMatch[0].length : 0
        quoteLines.push({
          text: lines[i].text.slice(prefixLen),
          start: lines[i].start + prefixLen,
        })
        i++
      }
      let callout: CalloutKind | undefined
      if (quoteLines.length > 0) {
        const firstLineText = quoteLines[0].text
        const calloutMatch = firstLineText.match(CALLOUT_MARKER_REGEX)
        if (calloutMatch) {
          callout = calloutMatch[2].toUpperCase() as CalloutKind
          const restRaw = calloutMatch[3]
          const restTrimmed = restRaw.trim()
          if (restTrimmed) {
            const restOffset = firstLineText.length - restRaw.length
            const leadingSpaces = restRaw.length - restRaw.trimStart().length
            quoteLines[0] = {
              text: restTrimmed,
              start: quoteLines[0].start + restOffset + leadingSpaces,
            }
          } else {
            quoteLines.shift()
          }
        }
      }
      blocks.push({
        type: 'blockquote',
        ...(callout ? { callout } : {}),
        blocks: parseMarkdownIndexedLines(quoteLines, includeSourceSpans),
      })
      continue
    }

    // List
    const listMatch = line.match(LIST_LINE_REGEX)
    const parsedListMarker = listMatch ? parseMarkdownListMarker(listMatch[2]) : null
    if (listMatch && parsedListMarker) {
      const baseIndent = listMatch[1].length
      const { ordered, start, listType } = parsedListMarker
      const items: MarkdownListItem[] = []

      while (i < lines.length) {
        const currentEntry = lines[i]
        const currentLine = currentEntry.text
        const itemMatch = currentLine.match(LIST_LINE_REGEX)
        const parsedItemMarker = itemMatch ? parseMarkdownListMarker(itemMatch[2]) : null
        if (!itemMatch || !parsedItemMarker) break
        const indent = itemMatch[1].length
        if (indent < baseIndent || (indent === baseIndent && parsedItemMarker.ordered !== ordered)) break

        if (indent > baseIndent) {
          const childLines: IndexedLine[] = []
          while (i < lines.length) {
            const subEntry = lines[i]
            const subLine = subEntry.text
            const subMatch = subLine.match(LIST_LINE_REGEX)
            if (!subMatch || !parseMarkdownListMarker(subMatch[2]) || subMatch[1].length <= baseIndent) break
            const stripLen = Math.min(subMatch[1].length, baseIndent + 2)
            childLines.push({
              text: subLine.slice(stripLen),
              start: subEntry.start + stripLen,
            })
            i++
          }
          if (items.length > 0) {
            items[items.length - 1].children = parseMarkdownIndexedLines(childLines, includeSourceSpans)
          }
          continue
        }

        let itemText = itemMatch[3]
        let textCol = currentLine.length - itemText.length
        let checked: boolean | undefined
        const taskMatch = itemText.match(TASK_MARKER_REGEX)
        if (taskMatch) {
          checked = taskMatch[1].toLowerCase() === 'x'
          textCol += itemText.length - taskMatch[2].length
          itemText = taskMatch[2]
        }
        items.push({
          text: itemText,
          ...(includeSourceSpans
            ? { textSpan: { start: currentEntry.start + textCol, end: currentEntry.start + textCol + itemText.length } }
            : {}),
          ...(checked !== undefined ? { checked } : {}),
        })
        i++
      }

      blocks.push({ type: 'list', ordered, start, ...(listType ? { listType } : {}), items })
      continue
    }

    // Paragraph
    const paragraphLines: string[] = [line]
    const lineSpans: SourceLineSpan[] = [{ start: entry.start, end: entry.start + line.length }]
    i++
    while (i < lines.length) {
      const nextEntry = lines[i]
      const next = nextEntry.text
      if (
        !next.trim() ||
        FENCE_OPEN_REGEX.test(next) ||
        HEADING_REGEX.test(next) ||
        HR_REGEX.test(next.trim()) ||
        /^\s*>\s?/.test(next) ||
        LIST_LINE_REGEX.test(next) ||
        (next.includes('|') && i + 1 < lines.length && isTableSeparatorLine(lines[i + 1].text))
      ) {
        break
      }
      paragraphLines.push(next)
      lineSpans.push({ start: nextEntry.start, end: nextEntry.start + next.length })
      i++
    }
    blocks.push({
      type: 'paragraph',
      text: paragraphLines.join('\n'),
      ...(includeSourceSpans ? { lineSpans } : {}),
    })
  }

  return blocks
}

export function parseMarkdownBlocks(
  markdown: string,
  options?: { includeSourceSpans?: boolean },
): MarkdownBlock[] {
  return parseMarkdownIndexedLines(splitLinesWithOffsets(markdown), Boolean(options?.includeSourceSpans))
}

export function isSafeMarkdownHref(href: string): boolean {
  const trimmed = href.trim()
  if (!trimmed) return false
  if (trimmed.startsWith('#') || trimmed.startsWith('/')) return true
  try {
    const parsed = new URL(trimmed)
    return ['http:', 'https:', 'mailto:'].includes(parsed.protocol)
  } catch {
    return false
  }
}

export function parseMemoPhotoUri(src: string): string | null {
  const match = src.trim().match(/^memo-photo:\/\/([A-Za-z0-9_-]{1,128})$/)
  return match ? match[1] : null
}

export function isSafeMarkdownImageSrc(src: string): boolean {
  if (parseMemoPhotoUri(src)) return true
  const trimmed = src.trim()
  if (!trimmed) return false
  try {
    const parsed = new URL(trimmed)
    return parsed.protocol === 'https:' || parsed.protocol === 'http:'
  } catch {
    return false
  }
}

export interface MarkdownHeading {
  level: 1 | 2 | 3 | 4 | 5 | 6
  text: string
  id: string
  lineIndex: number
}

/**
 * 提取 Markdown 正文中的各级标题，用于生成大纲目录
 */
export function extractHeadings(markdown: string): MarkdownHeading[] {
  const lines = markdown.replace(/\r\n?/g, '\n').split('\n')
  const headings: MarkdownHeading[] = []
  let inFence = false
  lines.forEach((line, lineIndex) => {
    if (/^\s*(`{3,}|~{3,})/.test(line)) {
      inFence = !inFence
      return
    }
    if (inFence) return
    const match = line.match(/^(#{1,6})\s+(.+?)\s*$/)
    if (match) {
      const level = Math.min(6, Math.max(1, match[1].length)) as 1 | 2 | 3 | 4 | 5 | 6
      const text = match[2].trim()
      const slug = text.slice(0, 24).replace(/[^\w\u4e00-\u9fa5]+/g, '-').replace(/^-+|-+$/g, '') || 'heading'
      const id = `heading-${headings.length}-${slug}`
      headings.push({ level, text, id, lineIndex })
    }
  })
  return headings
}

/**
 * 中英文排版规范化（中西文加空格、清理行尾空格、合并超过2行的多余空行）
 */
export function formatChineseCopy(text: string): string {
  let result = text
  // 盘古之白: 中文与英文/数字之间增加空格
  result = result.replace(/([\u4e00-\u9fa5])([A-Za-z0-9])/g, '$1 $2')
  result = result.replace(/([A-Za-z0-9])([\u4e00-\u9fa5])/g, '$1 $2')
  // 中文与全角符号间的冗余空格去除（仅去除水平空格，不吞换行符）
  result = result.replace(/([\u4e00-\u9fa5])[ \t]+([，。！？；：、“”‘’（）《》【】])/g, '$1$2')
  result = result.replace(/([，。！？；：、“”‘’（）《》【】])[ \t]+([\u4e00-\u9fa5])/g, '$1$2')
  // 行尾空格去除
  result = result.split('\n').map((l) => l.trimEnd()).join('\n')
  // 连续3个或以上空行合并为2个
  result = result.replace(/\n{3,}/g, '\n\n')
  return result
}

/**
 * 选中文本包裹格式符号（加粗、斜体、删除线、行内代码、链接等）
 */
export function wrapSelection(
  text: string,
  start: number,
  end: number,
  prefix: string,
  suffix: string = prefix,
  defaultPlaceholder: string = '文本',
): { nextText: string; nextStart: number; nextEnd: number } {
  const selected = text.slice(start, end) || defaultPlaceholder
  const wrapped = `${prefix}${selected}${suffix}`
  const nextText = text.slice(0, start) + wrapped + text.slice(end)
  return {
    nextText,
    nextStart: start + prefix.length,
    nextEnd: start + prefix.length + selected.length,
  }
}

/**
 * 切换正文中第 taskIndex 个任务列表项的勾选状态（从 0 开始计数）
 */
export function toggleTaskListItem(markdown: string, taskIndex: number, newChecked: boolean): string {
  let currentTask = 0
  const lines = markdown.replace(/\r\n?/g, '\n').split('\n')
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    const match = line.match(/^(\s*[-*+]\s+\[)([ xX])(\].*)$/)
    if (match) {
      if (currentTask === taskIndex) {
        const mark = newChecked ? 'x' : ' '
        lines[i] = `${match[1]}${mark}${match[3]}`
        return lines.join('\n')
      }
      currentTask++
    }
  }
  return markdown
}

export interface MarkdownTemplate {
  id: string
  label: string
  content: string
}

export type MarkdownInlineToken =
  | { type: 'text'; text: string }
  | { type: 'code'; code: string }
  | { type: 'image'; alt: string; src: string; raw: string }
  | { type: 'link'; label: string; href: string; raw: string }
  | { type: 'br' }
  | { type: 'bold-italic'; children: MarkdownInlineToken[] }
  | { type: 'bold'; children: MarkdownInlineToken[] }
  | { type: 'italic'; children: MarkdownInlineToken[] }
  | { type: 'del'; children: MarkdownInlineToken[] }
  | { type: 'mark'; children: MarkdownInlineToken[] }

export const INLINE_TOKEN_REGEX =
  /(`[^`\n]+`)|(!\[([^\]]*)\]\(([^)\s]+)\))|(\[([^\]]+)\]\(([^)\s]+)\))|(<br\s*\/?>)|(<mark(?:\s[^>\n]*)?>((?:(?!<\/?mark(?:\s[^>\n]*)?>)[^\n])+)<\/mark\s*>)|(<del(?:\s[^>\n]*)?>((?:(?!<\/?del(?:\s[^>\n]*)?>)[^\n])+)<\/del\s*>)|(\*\*\*([^*\n]+)\*\*\*)|(\*\*([^*\n]+)\*\*)|(\*([^*\n]+)\*)|(~~([^~\n]+)~~)|(==([^=\n]+(?:=[^=\n]+)*)==)/gi

const MAX_INLINE_PARSE_DEPTH = 4

export function parseInlineMarkdown(text: string, depth = 0): MarkdownInlineToken[] {
  if (!text) return []
  if (depth >= MAX_INLINE_PARSE_DEPTH) {
    return [{ type: 'text', text }]
  }

  const tokens: MarkdownInlineToken[] = []
  const inlineRegex = new RegExp(INLINE_TOKEN_REGEX.source, INLINE_TOKEN_REGEX.flags)
  let lastIndex = 0
  let match: RegExpExecArray | null

  while ((match = inlineRegex.exec(text)) !== null) {
    if (match.index > lastIndex) {
      tokens.push({ type: 'text', text: text.slice(lastIndex, match.index) })
    }
    if (match[1] !== undefined) {
      tokens.push({ type: 'code', code: match[1].slice(1, -1) })
    } else if (match[2] !== undefined) {
      tokens.push({ type: 'image', alt: match[3], src: match[4], raw: match[2] })
    } else if (match[5] !== undefined) {
      tokens.push({ type: 'link', label: match[6], href: match[7], raw: match[5] })
    } else if (match[8] !== undefined) {
      tokens.push({ type: 'br' })
    } else if (match[9] !== undefined) {
      tokens.push({ type: 'mark', children: parseInlineMarkdown(match[10], depth + 1) })
    } else if (match[11] !== undefined) {
      tokens.push({ type: 'del', children: parseInlineMarkdown(match[12], depth + 1) })
    } else if (match[13] !== undefined) {
      tokens.push({ type: 'bold-italic', children: parseInlineMarkdown(match[14], depth + 1) })
    } else if (match[15] !== undefined) {
      tokens.push({ type: 'bold', children: parseInlineMarkdown(match[16], depth + 1) })
    } else if (match[17] !== undefined) {
      tokens.push({ type: 'italic', children: parseInlineMarkdown(match[18], depth + 1) })
    } else if (match[19] !== undefined) {
      tokens.push({ type: 'del', children: parseInlineMarkdown(match[20], depth + 1) })
    } else if (match[21] !== undefined) {
      tokens.push({ type: 'mark', children: parseInlineMarkdown(match[22], depth + 1) })
    }
    lastIndex = inlineRegex.lastIndex
  }

  if (lastIndex < text.length) {
    tokens.push({ type: 'text', text: text.slice(lastIndex) })
  }

  return tokens
}

export const MEMO_QUICK_TEMPLATES: MarkdownTemplate[] = [
  {
    id: 'task-list',
    label: '任务清单',
    content: '- [ ] 待办事项 1\n- [ ] 待办事项 2\n- [ ] 待办事项 3',
  },
  {
    id: 'table',
    label: 'Markdown 表格',
    content: '| 标题 1 | 标题 2 | 标题 3 |\n| :--- | :---: | ---: |\n| 内容 | 内容 | 内容 |',
  },
  {
    id: 'callout',
    label: '提示块',
    content: '> [!NOTE]\n> 提示内容与注意事项说明',
  },
  {
    id: 'code-ts',
    label: '代码块',
    content: '```ts\n// 示例代码\nconst greeting = "Hello Memos"\n```',
  },
  {
    id: 'mermaid-flow',
    label: '流程图 (Mermaid)',
    content: '```mermaid\ngraph TD\n  A[开始] --> B{判断条件}\n  B -- 是 --> C[执行操作]\n  B -- 否 --> D[结束]\n  C --> D\n```',
  },
  {
    id: 'mermaid-seq',
    label: '时序图 (Mermaid)',
    content: '```mermaid\nsequenceDiagram\n  autonumber\n  客户端->>服务器: 发起请求\n  服务器-->>客户端: 响应数据\n```',
  },
  {
    id: 'timestamp',
    label: '当前时间戳',
    content: `**记录时间**：${new Date().toLocaleString('zh-CN')}`,
  },
]

export interface TextStatistics {
  characters: number
  chineseChars: number
  englishWords: number
  paragraphs: number
  readingTimeMinutes: number
}

/**
 * 计算字数统计与预计阅读时长
 */
export function computeTextStatistics(text: string): TextStatistics {
  if (!text || !text.trim()) {
    return {
      characters: 0,
      chineseChars: 0,
      englishWords: 0,
      paragraphs: 0,
      readingTimeMinutes: 0,
    }
  }

  const cleanedForCount = text.replace(/<\/?(?:mark|del|br)(?:\s[^>\n]*)?\/?>/gi, ' ')
  const chineseMatches = cleanedForCount.match(/[\u4e00-\u9fa5]/g) || []
  const chineseChars = chineseMatches.length

  const englishMatches = cleanedForCount.match(/[A-Za-z0-9_-]+/g) || []
  const englishWords = englishMatches.length

  const characters = chineseChars + englishWords

  const paragraphs = text
    .split(/\n\s*\n/)
    .map((p) => p.trim())
    .filter((p) => p.length > 0).length || (text.trim() ? 1 : 0)

  const minutes = Math.max(1, Math.ceil(chineseChars / 350 + englishWords / 180))

  return {
    characters,
    chineseChars,
    englishWords,
    paragraphs,
    readingTimeMinutes: characters > 0 ? minutes : 0,
  }
}

/**
 * 将 Markdown 转换为带内联排版样式的富文本 HTML，供复制到微信公众号、知乎、飞书、邮件等外部平台
 */
export function markdownToRichHtml(markdown: string): string {
  const blocks = parseMarkdownBlocks(markdown)

  function escapeHtml(str: string): string {
    return str
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
  }

  function renderInlineTokensHtml(tokens: MarkdownInlineToken[]): string {
    let result = ''
    for (const token of tokens) {
      switch (token.type) {
        case 'text':
          result += escapeHtml(token.text)
          break
        case 'code':
          result += `<code style="padding: 2px 6px; margin: 0 2px; font-size: 0.9em; font-family: 'SFMono-Regular', Menlo, Monaco, Consolas, monospace; background-color: #f3f4f6; color: #d97706; border-radius: 4px;">${escapeHtml(token.code)}</code>`
          break
        case 'image': {
          const alt = escapeHtml(token.alt || '图片')
          if (token.src.startsWith('memo-photo://')) {
            result += `<span style="display: block; margin: 12px 0; padding: 12px 16px; border: 1px dashed #d1d5db; border-radius: 6px; color: #6b7280; font-size: 13px; text-align: center;">[本地照片: ${alt}]</span>`
          } else if (isSafeMarkdownImageSrc(token.src)) {
            result += `<img src="${encodeURI(token.src)}" alt="${alt}" referrerpolicy="no-referrer" style="max-width: 100%; border-radius: 6px; margin: 12px 0; display: block;" />`
          }
          break
        }
        case 'link': {
          const linkText = escapeHtml(token.label)
          if (parseMemoLinkUri(token.href)) {
            result += `<span style="display: inline-block; padding: 1px 6px; border-radius: 4px; background-color: #eff6ff; color: #2563eb; font-size: 0.94em;">${linkText}</span>`
          } else if (isSafeMarkdownHref(token.href)) {
            result += `<a href="${encodeURI(token.href)}" target="_blank" rel="noopener noreferrer" style="color: #2563eb; text-decoration: underline; text-underline-offset: 3px;">${linkText}</a>`
          } else {
            result += linkText
          }
          break
        }
        case 'br':
          result += '<br />'
          break
        case 'bold-italic':
          result += `<strong style="font-weight: 600;"><em style="font-style: italic;">${renderInlineTokensHtml(token.children)}</em></strong>`
          break
        case 'bold':
          result += `<strong style="font-weight: 600; color: #111827;">${renderInlineTokensHtml(token.children)}</strong>`
          break
        case 'italic':
          result += `<em style="font-style: italic;">${renderInlineTokensHtml(token.children)}</em>`
          break
        case 'del':
          result += `<del style="text-decoration: line-through; color: #9ca3af;">${renderInlineTokensHtml(token.children)}</del>`
          break
        case 'mark':
          result += `<mark style="padding: 1px 4px; border-radius: 3px; background-color: #fef08a; color: #111827;">${renderInlineTokensHtml(token.children)}</mark>`
          break
      }
    }
    return result
  }

  function renderInlineHtml(text: string): string {
    return renderInlineTokensHtml(parseInlineMarkdown(text))
  }

  function renderBlocksHtml(blockList: MarkdownBlock[]): string {
    let out = ''
    for (const b of blockList) {
      switch (b.type) {
        case 'heading': {
          const sizes = { 1: '24px', 2: '20px', 3: '17px', 4: '15px', 5: '14px', 6: '13px' }
          const margins = { 1: '22px 0 10px', 2: '18px 0 8px', 3: '15px 0 6px', 4: '12px 0 6px', 5: '10px 0 4px', 6: '8px 0 4px' }
          out += `<h${b.level} style="font-size: ${sizes[b.level]}; font-weight: 600; line-height: 1.35; margin: ${margins[b.level]}; color: #111827;">${renderInlineHtml(b.text)}</h${b.level}>`
          break
        }
        case 'paragraph': {
          out += `<p style="font-size: 15px; line-height: 1.75; margin: 10px 0; color: #374151;">${renderInlineHtml(b.text)}</p>`
          break
        }
        case 'code': {
          const header = b.language.toLowerCase() === 'mermaid' ? '<div style="font-size: 11px; font-weight: 600; color: #4b5563; margin-bottom: 6px; text-transform: uppercase;">[Mermaid 架构/流程图]</div>' : ''
          out += `<div style="margin: 14px 0;">${header}<pre style="margin: 0; padding: 12px 16px; background-color: #f8fafc; border: 1px solid #e2e8f0; border-radius: 6px; font-family: 'SFMono-Regular', Menlo, Monaco, Consolas, monospace; font-size: 13px; line-height: 1.6; color: #1e293b; overflow-x: auto; white-space: pre-wrap; word-break: break-word;"><code style="font-family: inherit;">${escapeHtml(b.code)}</code></pre></div>`
          break
        }
        case 'blockquote': {
          const calloutLabel = b.callout ? `<strong>[${b.callout}]</strong> ` : ''
          out += `<blockquote style="margin: 14px 0; padding: 10px 16px; border-left: 4px solid #3b82f6; background-color: #f0f9ff; color: #1e3a8a; border-radius: 0 6px 6px 0;">${calloutLabel}${renderBlocksHtml(b.blocks)}</blockquote>`
          break
        }
        case 'list': {
          const tag = b.ordered ? 'ol' : 'ul'
          const style = `margin: 10px 0; padding-left: 24px; font-size: 15px; line-height: 1.75; color: #374151;`
          let itemsHtml = ''
          for (const item of b.items) {
            let itemPrefix = ''
            if (item.checked !== undefined) {
              itemPrefix = item.checked ? '☑ ' : '☐ '
            }
            const childHtml = item.children ? renderBlocksHtml(item.children) : ''
            itemsHtml += `<li style="margin: 4px 0;">${itemPrefix}${renderInlineHtml(item.text)}${childHtml}</li>`
          }
          out += `<${tag} style="${style}">${itemsHtml}</${tag}>`
          break
        }
        case 'table': {
          let headersHtml = ''
          b.headers.forEach((h, col) => {
            const align = b.aligns[col] ? `text-align: ${b.aligns[col]};` : ''
            headersHtml += `<th style="padding: 8px 12px; border: 1px solid #d1d5db; background-color: #f9fafb; font-weight: 600; ${align}">${renderInlineHtml(h)}</th>`
          })
          let rowsHtml = ''
          for (const row of b.rows) {
            let colsHtml = ''
            row.forEach((cell, col) => {
              const align = b.aligns[col] ? `text-align: ${b.aligns[col]};` : ''
              colsHtml += `<td style="padding: 8px 12px; border: 1px solid #e5e7eb; ${align}">${renderInlineHtml(cell)}</td>`
            })
            rowsHtml += `<tr>${colsHtml}</tr>`
          }
          out += `<table style="border-collapse: collapse; width: 100%; margin: 14px 0; font-size: 14px; color: #374151;"><thead><tr>${headersHtml}</tr></thead><tbody>${rowsHtml}</tbody></table>`
          break
        }
        case 'hr': {
          out += `<hr style="border: 0; border-top: 1px solid #e5e7eb; margin: 24px 0;" />`
          break
        }
      }
    }
    return out
  }

  const innerHtml = renderBlocksHtml(blocks)
  return `<section style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; font-size: 15px; line-height: 1.75; color: #374151;">${innerHtml}</section>`
}

/**
 * 将 Markdown 格式文本复制为富文本 HTML + 纯文本备用
 */
export async function copyAsRichText(markdown: string): Promise<boolean> {
  const html = markdownToRichHtml(markdown)
  try {
    if (typeof ClipboardItem !== 'undefined' && navigator?.clipboard?.write) {
      const textBlob = new Blob([markdown], { type: 'text/plain' })
      const htmlBlob = new Blob([html], { type: 'text/html' })
      await navigator.clipboard.write([
        new ClipboardItem({
          'text/plain': textBlob,
          'text/html': htmlBlob,
        }),
      ])
      return true
    }
  } catch {
    // 降级处理
  }

  try {
    if (typeof document !== 'undefined') {
      const listener = (event: ClipboardEvent) => {
        event.preventDefault()
        event.clipboardData?.setData('text/html', html)
        event.clipboardData?.setData('text/plain', markdown)
      }
      document.addEventListener('copy', listener)
      const successful = document.execCommand?.('copy')
      document.removeEventListener('copy', listener)
      if (successful) return true
    }
  } catch {
    // 降级处理
  }

  if (navigator?.clipboard?.writeText) {
    await navigator.clipboard.writeText(markdown)
    return true
  }
  return false
}
