export interface EditorKeyResult {
  nextValue: string
  nextStart: number
  nextEnd: number
  handled: boolean
}

const INDENT_SIZE = 2
const INDENT_UNIT = ' '.repeat(INDENT_SIZE)
const LIST_INDENT_SIZE = 4
const LIST_INDENT_UNIT = ' '.repeat(LIST_INDENT_SIZE)
const ROMAN_MARKERS = ['i', 'ii', 'iii', 'iv', 'v', 'vi', 'vii', 'viii', 'ix', 'x']

type OrderedMarkerKind = 'numeric' | 'alpha' | 'roman'

interface OrderedLineMatch {
  indentWidth: number
  kind: OrderedMarkerKind
  ordinal: number
  separator: '.' | ')'
  uppercase: boolean
  suffix: string
}

interface OrderedListLineContext {
  blockquotePrefix: string
  indentWidth: number
  kind: OrderedMarkerKind
  ordinal: number
  separator: '.' | ')'
  uppercase: boolean
  suffix: string
}

function parseOrderedMarker(marker: string): { kind: OrderedMarkerKind; ordinal: number; separator: '.' | ')'; uppercase: boolean } | null {
  const numMatch = marker.match(/^(\d+)([.)])$/)
  if (numMatch) {
    const ordinal = parseInt(numMatch[1], 10)
    if (!Number.isFinite(ordinal)) return null
    return { kind: 'numeric', ordinal, separator: numMatch[2] as '.' | ')', uppercase: false }
  }
  const romanMatch = marker.match(/^([ivxlcdm]+)([.)])$/i)
  if (romanMatch) {
    const lower = romanMatch[1].toLowerCase()
    const idx = ROMAN_MARKERS.indexOf(lower)
    if (idx >= 0) {
      return { kind: 'roman', ordinal: idx + 1, separator: romanMatch[2] as '.' | ')', uppercase: romanMatch[1] !== lower }
    }
  }
  const alphaMatch = marker.match(/^([a-zA-Z])([.)])$/)
  if (alphaMatch) {
    const lower = alphaMatch[1].toLowerCase()
    return {
      kind: 'alpha',
      ordinal: lower.charCodeAt(0) - 96,
      separator: alphaMatch[2] as '.' | ')',
      uppercase: alphaMatch[1] !== lower,
    }
  }
  return null
}

function formatOrderedMarker(kind: OrderedMarkerKind, ordinal: number, separator: '.' | ')', uppercase: boolean): string {
  if (kind === 'numeric') return `${Math.max(1, ordinal)}${separator}`
  if (kind === 'roman') {
    const r = ROMAN_MARKERS[Math.max(1, ordinal) - 1] ?? ROMAN_MARKERS[0]
    return `${uppercase ? r.toUpperCase() : r}${separator}`
  }
  const clamped = Math.min(Math.max(1, ordinal), 26)
  const base = uppercase ? 64 : 96
  return `${String.fromCharCode(base + clamped)}${separator}`
}

function defaultMarkerKindForIndent(indentWidth: number): OrderedMarkerKind {
  const depth = Math.floor(Math.max(0, indentWidth) / LIST_INDENT_SIZE)
  const cycle: OrderedMarkerKind[] = ['numeric', 'alpha', 'roman']
  return cycle[depth % cycle.length]
}

function getIndentWidth(whitespace: string): number {
  return whitespace.replace(/\t/g, LIST_INDENT_UNIT).length
}

function isInsideCodeFence(text: string, position: number): boolean {
  const before = text.slice(0, position)
  const lines = before.split('\n')
  let inFence = false
  for (let i = 0; i < lines.length - 1; i += 1) {
    if (/^\s*```/.test(lines[i])) {
      inFence = !inFence
    }
  }
  return inFence
}

function getLeadingWhitespace(line: string): string {
  return line.match(/^\s*/)?.[0] ?? ''
}

function splitBlockquotePrefix(line: string): { blockquotePrefix: string; content: string } {
  const match = line.match(/^(\s*(?:>\s?)+)(.*)$/)
  return match ? { blockquotePrefix: match[1], content: match[2] } : { blockquotePrefix: '', content: line }
}

function getOrderedLineMatch(line: string): OrderedLineMatch | null {
  const match = line.match(/^(\s*)((?:\d+|[a-zA-Z]+)[.)])(\s.*)$/)
  if (!match) return null
  const marker = parseOrderedMarker(match[2])
  if (!marker) return null
  return {
    indentWidth: getIndentWidth(match[1]),
    kind: marker.kind,
    ordinal: marker.ordinal,
    separator: marker.separator,
    uppercase: marker.uppercase,
    suffix: match[3],
  }
}

function getOrderedListLineContext(line: string): OrderedListLineContext | null {
  const { blockquotePrefix, content } = splitBlockquotePrefix(line)
  const orderedMatch = getOrderedLineMatch(content)
  if (!orderedMatch) return null
  return { blockquotePrefix, ...orderedMatch }
}

function isBulletOrTaskLine(line: string): boolean {
  return /^\s*[-*+](?:\s+\[[ xX]\])?\s.*$/.test(line)
}

function findOrderedListBoundary(lines: string[], lineIndex: number, targetIndentWidth: number): number {
  for (let i = lineIndex - 1; i >= 0; i -= 1) {
    const line = lines[i]
    if (!line.trim()) continue
    if (getIndentWidth(getLeadingWhitespace(line)) < targetIndentWidth) return i
  }
  return -1
}

function getNextOrderedLineInfo(
  lines: string[],
  lineIndex: number,
  targetIndentWidth: number,
): { ordinal: number; kind: OrderedMarkerKind; uppercase: boolean } {
  const boundary = findOrderedListBoundary(lines, lineIndex, targetIndentWidth)
  let nextOrdinal = 1
  let detectedKind: OrderedMarkerKind | null = null
  let detectedUppercase = false
  for (let i = boundary + 1; i < lineIndex; i += 1) {
    const match = getOrderedLineMatch(lines[i])
    if (match && match.indentWidth === targetIndentWidth) {
      nextOrdinal = match.ordinal + 1
      detectedKind = match.kind
      detectedUppercase = match.uppercase
    }
  }
  return {
    ordinal: nextOrdinal,
    kind: detectedKind ?? defaultMarkerKindForIndent(targetIndentWidth),
    uppercase: detectedUppercase,
  }
}

function getExistingChildIndentWidth(lines: string[], lineIndex: number, parentIndentWidth: number): number | null {
  let childIndentWidth: number | null = null
  for (let i = lineIndex - 1; i >= 0; i -= 1) {
    const line = lines[i]
    if (!line.trim()) continue
    const indentWidth = getIndentWidth(getLeadingWhitespace(line))
    if (indentWidth <= parentIndentWidth) break
    const match = getOrderedLineMatch(line)
    if (match) {
      childIndentWidth = childIndentWidth === null ? match.indentWidth : Math.min(childIndentWidth, match.indentWidth)
    }
  }
  return childIndentWidth
}

function indentLineInContext(lines: string[], lineIndex: number): string {
  const line = lines[lineIndex]
  const orderedMatch = getOrderedLineMatch(line)
  if (orderedMatch) {
    const targetIndentWidth =
      getExistingChildIndentWidth(lines, lineIndex, orderedMatch.indentWidth) ??
      orderedMatch.indentWidth + LIST_INDENT_SIZE
    const info = getNextOrderedLineInfo(lines, lineIndex, targetIndentWidth)
    return `${' '.repeat(targetIndentWidth)}${formatOrderedMarker(info.kind, info.ordinal, orderedMatch.separator, info.uppercase)}${orderedMatch.suffix}`
  }
  if (isBulletOrTaskLine(line)) {
    const targetIndentWidth = getIndentWidth(getLeadingWhitespace(line)) + LIST_INDENT_SIZE
    return `${' '.repeat(targetIndentWidth)}${line.trimStart()}`
  }
  return line.length > 0 ? `${INDENT_UNIT}${line}` : line
}

function outdentLineInContext(lines: string[], lineIndex: number): string {
  const line = lines[lineIndex]
  const orderedMatch = getOrderedLineMatch(line)
  if (orderedMatch) {
    if (orderedMatch.indentWidth === 0) return line
    const targetIndentWidth = Math.max(0, orderedMatch.indentWidth - LIST_INDENT_SIZE)
    const info = getNextOrderedLineInfo(lines, lineIndex, targetIndentWidth)
    return `${' '.repeat(targetIndentWidth)}${formatOrderedMarker(info.kind, info.ordinal, orderedMatch.separator, info.uppercase)}${orderedMatch.suffix}`
  }
  if (isBulletOrTaskLine(line)) {
    const currentIndentWidth = getIndentWidth(getLeadingWhitespace(line))
    if (currentIndentWidth === 0) return line
    const targetIndentWidth = Math.max(0, currentIndentWidth - LIST_INDENT_SIZE)
    return `${' '.repeat(targetIndentWidth)}${line.trimStart()}`
  }
  return stripOneIndent(line, INDENT_SIZE).next
}

function getPreviousOrderedOrdinal(
  lines: string[],
  beforeLineIndex: number,
  context: Pick<OrderedListLineContext, 'blockquotePrefix' | 'indentWidth' | 'kind' | 'separator' | 'uppercase'>,
): number | null {
  for (let i = beforeLineIndex; i >= 0; i -= 1) {
    const line = lines[i]
    if (!line.trim()) {
      let hasPreceding = false
      for (let k = i - 1; k >= 0; k -= 1) {
        const prev = lines[k]
        if (!prev.trim()) continue
        const { blockquotePrefix, content } = splitBlockquotePrefix(prev)
        if (blockquotePrefix === context.blockquotePrefix && getIndentWidth(getLeadingWhitespace(content)) >= context.indentWidth) {
          hasPreceding = true
        }
        break
      }
      if (!hasPreceding) break
      continue
    }
    const { blockquotePrefix, content } = splitBlockquotePrefix(line)
    if (blockquotePrefix !== context.blockquotePrefix) break
    const indentWidth = getIndentWidth(getLeadingWhitespace(content))
    if (indentWidth > context.indentWidth) continue
    if (indentWidth < context.indentWidth) break
    const ctx = getOrderedListLineContext(line)
    if (ctx && ctx.kind === context.kind && ctx.separator === context.separator && ctx.uppercase === context.uppercase) return ctx.ordinal
    break
  }
  return null
}

function renumberFollowingOrderedListLinesInArray(
  lines: string[],
  afterLineIndex: number,
  context: Pick<OrderedListLineContext, 'blockquotePrefix' | 'indentWidth' | 'kind' | 'separator' | 'uppercase'>,
  explicitNextOrdinal?: number,
): void {
  let nextOrdinal = explicitNextOrdinal
  if (nextOrdinal === undefined) {
    const prevOrdinal = getPreviousOrderedOrdinal(lines, afterLineIndex, context)
    nextOrdinal = prevOrdinal !== null ? prevOrdinal + 1 : 1
  }
  for (let i = afterLineIndex + 1; i < lines.length; i += 1) {
    const line = lines[i]
    if (!line.trim()) {
      let hasContinuation = false
      for (let k = i + 1; k < lines.length; k += 1) {
        const ahead = lines[k]
        if (!ahead.trim()) continue
        const { blockquotePrefix, content } = splitBlockquotePrefix(ahead)
        if (blockquotePrefix === context.blockquotePrefix && getIndentWidth(getLeadingWhitespace(content)) >= context.indentWidth) {
          hasContinuation = true
        }
        break
      }
      if (!hasContinuation) break
      continue
    }
    const { blockquotePrefix, content } = splitBlockquotePrefix(line)
    if (blockquotePrefix !== context.blockquotePrefix) break
    const indentWidth = getIndentWidth(getLeadingWhitespace(content))
    if (indentWidth > context.indentWidth) continue
    if (indentWidth < context.indentWidth) break
    const ctx = getOrderedListLineContext(line)
    if (!ctx || ctx.kind !== context.kind || ctx.separator !== context.separator || ctx.uppercase !== context.uppercase) break
    lines[i] = `${ctx.blockquotePrefix}${' '.repeat(ctx.indentWidth)}${formatOrderedMarker(context.kind, nextOrdinal, context.separator, context.uppercase)}${ctx.suffix}`
    nextOrdinal += 1
  }
}

function stripOneIndent(line: string, size = LIST_INDENT_SIZE): { next: string; removed: number } {
  if (line.startsWith('\t')) return { next: line.slice(1), removed: 1 }
  let spaces = 0
  while (spaces < size && line[spaces] === ' ') spaces += 1
  return { next: line.slice(spaces), removed: spaces }
}

const TASK_ITEM_REGEX = /^(\s*)([-*+]\s+\[[ xX]\])(\s+)(.*)$/
const EMPTY_TASK_ITEM_REGEX = /^(\s*)([-*+]\s+\[[ xX]\])\s*$/

const LIST_ITEM_REGEX = /^(\s*)([-*+]|(?:\d+|[ivxlcdm]+|[a-zA-Z])[.)])(\s+)(.*)$/i
const EMPTY_LIST_ITEM_REGEX = /^(\s*)([-*+]|(?:\d+|[ivxlcdm]+|[a-zA-Z])[.)])\s*$/i

const AUTO_PAIRS: Record<string, [string, string]> = {
  '(': ['(', ')'],
  '[': ['[', ']'],
  '{': ['{', '}'],
  '"': ['"', '"'],
  "'": ["'", "'"],
  '`': ['`', '`'],
  '*': ['*', '*'],
  '~': ['~~', '~~'],
}

/**
 * 处理编辑器按键事件（Tab、Shift+Tab、Enter、Backspace、成对符号智能包裹）
 */
export function handleEditorKey(
  key: string,
  shiftKey: boolean,
  metaKey: boolean,
  ctrlKey: boolean,
  text: string,
  selectionStart: number,
  selectionEnd: number,
): EditorKeyResult {
  if (metaKey || ctrlKey) {
    return { nextValue: text, nextStart: selectionStart, nextEnd: selectionEnd, handled: false }
  }

  // 选中文本时的成对符号包裹
  if (selectionStart !== selectionEnd && AUTO_PAIRS[key]) {
    const [prefix, suffix] = AUTO_PAIRS[key]
    const selected = text.slice(selectionStart, selectionEnd)
    const nextValue = text.slice(0, selectionStart) + prefix + selected + suffix + text.slice(selectionEnd)
    return {
      nextValue,
      nextStart: selectionStart + prefix.length,
      nextEnd: selectionStart + prefix.length + selected.length,
      handled: true,
    }
  }

  if (key === 'Tab') {
    if (shiftKey) {
      return unindent(text, selectionStart, selectionEnd)
    }
    return indent(text, selectionStart, selectionEnd)
  }

  if (key === 'Enter') {
    return handleEnter(text, selectionStart, selectionEnd)
  }

  if (key === 'Backspace') {
    return handleBackspace(text, selectionStart, selectionEnd)
  }

  return { nextValue: text, nextStart: selectionStart, nextEnd: selectionEnd, handled: false }
}

function indent(text: string, selectionStart: number, selectionEnd: number): EditorKeyResult {
  const isMultiLine = selectionStart !== selectionEnd && text.slice(selectionStart, selectionEnd).includes('\n')
  const startLineStart = text.lastIndexOf('\n', selectionStart - 1) + 1
  let endLineEnd = text.indexOf('\n', selectionEnd)
  if (endLineEnd === -1) endLineEnd = text.length

  if (isMultiLine) {
    const lines = text.split('\n')
    const startLineIndex = text.slice(0, startLineStart).split('\n').length - 1
    const endLineIndex = text.slice(0, endLineEnd).split('\n').length - 1
    const firstLineOrigLen = lines[startLineIndex].length
    const beforeBlockLen = lines.slice(startLineIndex, endLineIndex + 1).join('\n').length

    const oldContexts = lines
      .slice(startLineIndex, endLineIndex + 1)
      .map(getOrderedListLineContext)
      .filter((c): c is OrderedListLineContext => Boolean(c))

    for (let i = startLineIndex; i <= endLineIndex; i += 1) {
      lines[i] = indentLineInContext(lines, i)
    }

    const newContexts = lines
      .slice(startLineIndex, endLineIndex + 1)
      .map(getOrderedListLineContext)
      .filter((c): c is OrderedListLineContext => Boolean(c))

    const seen = new Set<string>()
    for (const ctx of [...oldContexts, ...newContexts]) {
      const key = `${ctx.blockquotePrefix}|${ctx.indentWidth}|${ctx.kind}|${ctx.separator}|${ctx.uppercase}`
      if (!seen.has(key)) {
        seen.add(key)
        renumberFollowingOrderedListLinesInArray(lines, endLineIndex, ctx)
      }
    }

    const afterBlockLen = lines.slice(startLineIndex, endLineIndex + 1).join('\n').length
    const firstLineDelta = lines[startLineIndex].length - firstLineOrigLen
    const totalDelta = afterBlockLen - beforeBlockLen

    return {
      nextValue: lines.join('\n'),
      nextStart: selectionStart + firstLineDelta,
      nextEnd: selectionEnd + totalDelta,
      handled: true,
    }
  }

  // 单行（可能折叠光标或单行内选区）
  const line = text.slice(startLineStart, endLineEnd)
  if (isInsideCodeFence(text, selectionStart)) {
    const nextValue = text.slice(0, selectionStart) + INDENT_UNIT + text.slice(selectionEnd)
    return {
      nextValue,
      nextStart: selectionStart + INDENT_SIZE,
      nextEnd: selectionStart + INDENT_SIZE,
      handled: true,
    }
  }

  const isListItem =
    TASK_ITEM_REGEX.test(line) ||
    EMPTY_TASK_ITEM_REGEX.test(line) ||
    LIST_ITEM_REGEX.test(line) ||
    EMPTY_LIST_ITEM_REGEX.test(line)

  // 如果光标在行首、行是列表项、或有单行选区，使用上下文缩进与自动重排序号
  if (selectionStart === startLineStart || isListItem || selectionStart !== selectionEnd) {
    const lines = text.split('\n')
    const lineIndex = text.slice(0, startLineStart).split('\n').length - 1
    const oldContext = getOrderedListLineContext(lines[lineIndex])
    const indentedLine = indentLineInContext(lines, lineIndex)
    lines[lineIndex] = indentedLine
    const newContext = getOrderedListLineContext(indentedLine)
    if (oldContext) {
      renumberFollowingOrderedListLinesInArray(lines, lineIndex, oldContext)
    }
    if (newContext) {
      renumberFollowingOrderedListLinesInArray(lines, lineIndex, newContext, newContext.ordinal + 1)
    }
    const delta = indentedLine.length - line.length
    return {
      nextValue: lines.join('\n'),
      nextStart: selectionStart + delta,
      nextEnd: selectionEnd + delta,
      handled: true,
    }
  }

  // 普通文本：在光标处插入 2 个空格
  const nextValue = text.slice(0, selectionStart) + INDENT_UNIT + text.slice(selectionEnd)
  return {
    nextValue,
    nextStart: selectionStart + INDENT_SIZE,
    nextEnd: selectionEnd + INDENT_SIZE,
    handled: true,
  }
}

function unindent(text: string, selectionStart: number, selectionEnd: number): EditorKeyResult {
  const startLineStart = text.lastIndexOf('\n', selectionStart - 1) + 1
  let endLineEnd = text.indexOf('\n', selectionEnd)
  if (endLineEnd === -1) endLineEnd = text.length

  const lines = text.split('\n')
  const startLineIndex = text.slice(0, startLineStart).split('\n').length - 1
  const endLineIndex = text.slice(0, endLineEnd).split('\n').length - 1

  const oldContexts = lines
    .slice(startLineIndex, endLineIndex + 1)
    .map(getOrderedListLineContext)
    .filter((c): c is OrderedListLineContext => Boolean(c))

  let firstLineRemoved = 0
  let totalRemoved = 0

  for (let i = startLineIndex; i <= endLineIndex; i += 1) {
    const prevLen = lines[i].length
    lines[i] = outdentLineInContext(lines, i)
    const removed = prevLen - lines[i].length
    if (i === startLineIndex) firstLineRemoved = removed
    totalRemoved += removed
  }

  if (totalRemoved === 0 && oldContexts.length === 0) {
    return { nextValue: text, nextStart: selectionStart, nextEnd: selectionEnd, handled: true }
  }

  const newContexts = lines
    .slice(startLineIndex, endLineIndex + 1)
    .map(getOrderedListLineContext)
    .filter((c): c is OrderedListLineContext => Boolean(c))

  const seen = new Set<string>()
  for (const ctx of [...oldContexts, ...newContexts]) {
    const key = `${ctx.blockquotePrefix}|${ctx.indentWidth}|${ctx.separator}`
    if (!seen.has(key)) {
      seen.add(key)
      renumberFollowingOrderedListLinesInArray(lines, endLineIndex, ctx)
    }
  }

  const nextStart = Math.max(startLineStart, selectionStart - firstLineRemoved)
  const nextEnd = Math.max(nextStart, selectionEnd - totalRemoved)

  return {
    nextValue: lines.join('\n'),
    nextStart,
    nextEnd,
    handled: true,
  }
}

function handleEnter(text: string, selectionStart: number, selectionEnd: number): EditorKeyResult {
  if (selectionStart !== selectionEnd) {
    return { nextValue: text, nextStart: selectionStart, nextEnd: selectionEnd, handled: false }
  }

  const lineStart = text.lastIndexOf('\n', selectionStart - 1) + 1
  const lineBefore = text.slice(lineStart, selectionStart)

  // 0. 代码围栏自动闭合与代码围栏内保留缩进
  const codeFenceMatch = lineBefore.match(/^(\s*)```(?:[^`]*)$/)
  if (codeFenceMatch && !isInsideCodeFence(text, selectionStart)) {
    const indent = codeFenceMatch[1]
    const nextValue = `${text.slice(0, selectionStart)}\n${indent}\n${indent}\`\`\`${text.slice(selectionEnd)}`
    const nextPos = selectionStart + 1 + indent.length
    return { nextValue, nextStart: nextPos, nextEnd: nextPos, handled: true }
  }
  if (isInsideCodeFence(text, selectionStart)) {
    const indent = getLeadingWhitespace(lineBefore)
    const nextValue = `${text.slice(0, selectionStart)}\n${indent}${text.slice(selectionEnd)}`
    const nextPos = selectionStart + 1 + indent.length
    return { nextValue, nextStart: nextPos, nextEnd: nextPos, handled: true }
  }

  // 1. 空列表项（任务或普通列表）：按 Enter 直接清除整行前缀退出列表，并重排后续有序列表序号
  if (EMPTY_TASK_ITEM_REGEX.test(lineBefore) || EMPTY_LIST_ITEM_REGEX.test(lineBefore)) {
    const lineIndex = text.slice(0, lineStart).split('\n').length - 1
    const lines = text.split('\n')
    const oldContext = getOrderedListLineContext(lines[lineIndex])
    lines[lineIndex] = text.slice(selectionEnd, text.indexOf('\n', selectionEnd) === -1 ? text.length : text.indexOf('\n', selectionEnd))
    if (oldContext) {
      renumberFollowingOrderedListLinesInArray(lines, lineIndex, oldContext)
    }
    return {
      nextValue: lines.join('\n'),
      nextStart: lineStart,
      nextEnd: lineStart,
      handled: true,
    }
  }

  // 2. 有内容的待办任务项
  const taskMatch = lineBefore.match(TASK_ITEM_REGEX)
  if (taskMatch && taskMatch[4].trim().length > 0) {
    const indent = taskMatch[1]
    const insertion = `\n${indent}- [ ] `
    const nextValue = text.slice(0, selectionStart) + insertion + text.slice(selectionEnd)
    const nextPos = selectionStart + insertion.length
    return { nextValue, nextStart: nextPos, nextEnd: nextPos, handled: true }
  }

  // 3. 有内容的普通/有序列表项：继续下一项并重排后续同级有序列表序号
  const itemMatch = lineBefore.match(LIST_ITEM_REGEX)
  if (itemMatch && itemMatch[4].trim().length > 0) {
    const indent = itemMatch[1]
    const marker = itemMatch[2]
    let nextMarker = marker
    const parsed = parseOrderedMarker(marker)
    if (parsed) {
      nextMarker = formatOrderedMarker(parsed.kind, parsed.ordinal + 1, parsed.separator, parsed.uppercase)
    } else if (/^[a-zA-Z]+[.)]$/.test(marker)) {
      // 不是合法序号（例如普通英文单词结尾），不当作有序列表
      return { nextValue: text, nextStart: selectionStart, nextEnd: selectionEnd, handled: false }
    }
    const insertion = `\n${indent}${nextMarker} `
    const baseNextValue = text.slice(0, selectionStart) + insertion + text.slice(selectionEnd)
    const insertedLineIndex = text.slice(0, lineStart).split('\n').length
    const lines = baseNextValue.split('\n')
    const newContext = getOrderedListLineContext(lines[insertedLineIndex])
    if (newContext) {
      renumberFollowingOrderedListLinesInArray(lines, insertedLineIndex, newContext, newContext.ordinal + 1)
    }
    const nextPos = selectionStart + insertion.length
    return { nextValue: lines.join('\n'), nextStart: nextPos, nextEnd: nextPos, handled: true }
  }

  return { nextValue: text, nextStart: selectionStart, nextEnd: selectionEnd, handled: false }
}

function handleBackspace(text: string, selectionStart: number, selectionEnd: number): EditorKeyResult {
  if (selectionStart !== selectionEnd) {
    return { nextValue: text, nextStart: selectionStart, nextEnd: selectionEnd, handled: false }
  }

  const lineStart = text.lastIndexOf('\n', selectionStart - 1) + 1
  const lineEndRaw = text.indexOf('\n', selectionStart)
  const lineEnd = lineEndRaw === -1 ? text.length : lineEndRaw
  const currentLine = text.slice(lineStart, lineEnd)
  const lineBefore = text.slice(lineStart, selectionStart)
  const lineIndex = text.slice(0, lineStart).split('\n').length - 1

  // 1. 光标在行首空白缩进区内按 Backspace：列表行直接整行退一级缩进并重排序号，普通行删 2 空格
  const indentOnlyPrefix = getLeadingWhitespace(currentLine)
  const cursorOffset = selectionStart - lineStart
  if (cursorOffset > 0 && cursorOffset <= indentOnlyPrefix.length) {
    const isListLine =
      TASK_ITEM_REGEX.test(currentLine) ||
      EMPTY_TASK_ITEM_REGEX.test(currentLine) ||
      LIST_ITEM_REGEX.test(currentLine) ||
      EMPTY_LIST_ITEM_REGEX.test(currentLine)
    if (!isInsideCodeFence(text, selectionStart) && isListLine) {
      const lines = text.split('\n')
      const oldContext = getOrderedListLineContext(lines[lineIndex])
      const nextLine = outdentLineInContext(lines, lineIndex)
      if (nextLine !== currentLine) {
        lines[lineIndex] = nextLine
        const newContext = getOrderedListLineContext(nextLine)
        if (oldContext) {
          renumberFollowingOrderedListLinesInArray(lines, lineIndex, oldContext)
        }
        if (newContext) {
          renumberFollowingOrderedListLinesInArray(lines, lineIndex, newContext, newContext.ordinal + 1)
        }
        const nextPos = lineStart + getLeadingWhitespace(nextLine).length
        return { nextValue: lines.join('\n'), nextStart: nextPos, nextEnd: nextPos, handled: true }
      }
    }
    const removedWidth = indentOnlyPrefix.startsWith('\t', Math.max(0, cursorOffset - 1))
      ? 1
      : Math.min(INDENT_SIZE, cursorOffset)
    const removeStart = selectionStart - removedWidth
    return {
      nextValue: text.slice(0, removeStart) + text.slice(selectionEnd),
      nextStart: removeStart,
      nextEnd: removeStart,
      handled: true,
    }
  }

  // 2. 空列表项（光标在前缀末尾）：有缩进先按上下文退级并重排序号，无缩进清除前缀退出列表
  const emptyMatch = lineBefore.match(EMPTY_TASK_ITEM_REGEX) || lineBefore.match(EMPTY_LIST_ITEM_REGEX)
  if (emptyMatch) {
    const indent = emptyMatch[1]
    const marker = emptyMatch[2]
    const lines = text.split('\n')
    const oldContext = getOrderedListLineContext(lines[lineIndex])

    if (indent.length > 0) {
      const nextLine = oldContext
        ? outdentLineInContext(lines, lineIndex)
        : `${stripOneIndent(indent, LIST_INDENT_SIZE).next}${marker} ${text.slice(selectionStart, lineEnd)}`
      lines[lineIndex] = nextLine
      const newContext = getOrderedListLineContext(nextLine)
      if (oldContext) renumberFollowingOrderedListLinesInArray(lines, lineIndex, oldContext)
      if (newContext) renumberFollowingOrderedListLinesInArray(lines, lineIndex, newContext, newContext.ordinal + 1)
      const prefixMatch = nextLine.match(/^(\s*(?:[-*+]\s+\[[ xX]\]|[-*+]|(?:\d+|[ivxlcdm]+|[a-zA-Z])[.)])\s+)/i)
      const nextPos = lineStart + (prefixMatch ? prefixMatch[1].length : getLeadingWhitespace(nextLine).length)
      return { nextValue: lines.join('\n'), nextStart: nextPos, nextEnd: nextPos, handled: true }
    }

    lines[lineIndex] = text.slice(selectionStart, lineEnd)
    if (oldContext) {
      renumberFollowingOrderedListLinesInArray(lines, lineIndex, oldContext)
    }
    return { nextValue: lines.join('\n'), nextStart: lineStart, nextEnd: lineStart, handled: true }
  }

  return { nextValue: text, nextStart: selectionStart, nextEnd: selectionEnd, handled: false }
}

export const ENTER_BOTTOM_SCROLL_LINES = 8

export interface TextareaScrollOptions {
  baseBottomPadding?: number
  syncElements?: Array<HTMLElement | null | undefined>
}

export interface EnterBottomScrollOptions extends TextareaScrollOptions {
  lines?: number
  previousScrollTop?: number
}

interface CaretMetrics {
  caretTop: number
  caretBottom: number
  lineHeight: number
  padTop: number
  padBottom: number
}

function resolveLineHeight(style: CSSStyleDeclaration): number {
  const parsedLineHeight = parseFloat(style.lineHeight)
  if (Number.isFinite(parsedLineHeight) && parsedLineHeight > 0) {
    return parsedLineHeight
  }
  const parsedFontSize = parseFloat(style.fontSize)
  if (Number.isFinite(parsedFontSize) && parsedFontSize > 0) {
    return parsedFontSize * 1.64
  }
  return 27.88
}

function syncScrollTop(
  textarea: HTMLTextAreaElement,
  nextScrollTop: number,
  syncElements?: Array<HTMLElement | null | undefined>,
): void {
  textarea.scrollTop = nextScrollTop
  if (!syncElements) return
  for (const el of syncElements) {
    if (el) el.scrollTop = textarea.scrollTop
  }
}

function measureTextareaCaret(textarea: HTMLTextAreaElement, caretPos: number): CaretMetrics | null {
  if (typeof window === 'undefined' || typeof document === 'undefined') return null

  const style = window.getComputedStyle(textarea)
  const padTop = parseFloat(style.paddingTop) || 0
  const padBottom = parseFloat(style.paddingBottom) || 0
  const fallbackLineHeight = resolveLineHeight(style)

  const mirror = document.createElement('div')
  const marker = document.createElement('span')
  try {
    mirror.style.position = 'fixed'
    mirror.style.top = '-9999px'
    mirror.style.left = '-9999px'
    mirror.style.visibility = 'hidden'
    mirror.style.pointerEvents = 'none'
    mirror.style.whiteSpace = 'pre-wrap'
    mirror.style.wordWrap = 'break-word'
    mirror.style.overflowWrap = style.overflowWrap || 'break-word'
    mirror.style.boxSizing = 'border-box'
    mirror.style.border = '0'
    mirror.style.width = `${textarea.clientWidth}px`
    mirror.style.font = style.font
    mirror.style.fontFamily = style.fontFamily
    mirror.style.fontSize = style.fontSize
    mirror.style.fontWeight = style.fontWeight
    mirror.style.fontStyle = style.fontStyle
    mirror.style.letterSpacing = style.letterSpacing
    mirror.style.wordSpacing = style.wordSpacing
    mirror.style.lineHeight = style.lineHeight
    mirror.style.paddingTop = style.paddingTop
    mirror.style.paddingRight = style.paddingRight
    mirror.style.paddingBottom = style.paddingBottom
    mirror.style.paddingLeft = style.paddingLeft
    mirror.style.tabSize = style.tabSize

    const beforeText = textarea.value.slice(0, caretPos)
    mirror.textContent = beforeText
    marker.textContent = '\u200b'
    mirror.appendChild(marker)
    document.body.appendChild(mirror)

    const measuredHeight = marker.offsetHeight
    if (measuredHeight > 0) {
      const caretTop = marker.offsetTop
      return {
        caretTop,
        caretBottom: caretTop + measuredHeight,
        lineHeight: measuredHeight,
        padTop,
        padBottom,
      }
    }

    const lineIndex = beforeText.split('\n').length - 1
    const caretTop = padTop + lineIndex * fallbackLineHeight
    return {
      caretTop,
      caretBottom: caretTop + fallbackLineHeight,
      lineHeight: fallbackLineHeight,
      padTop,
      padBottom,
    }
  } finally {
    mirror.remove()
  }
}

/**
 * 编程修改 textarea 内容或选区后，确保光标所在行保持在可视区域内
 */
export function scrollTextareaCaretIntoView(
  textarea: HTMLTextAreaElement,
  options: TextareaScrollOptions = {},
): void {
  if (textarea.scrollHeight <= textarea.clientHeight) return
  if (typeof window === 'undefined' || typeof document === 'undefined') return

  const caretPos = textarea.selectionEnd ?? textarea.selectionStart ?? textarea.value.length
  if (options.baseBottomPadding === undefined && caretPos >= textarea.value.length) {
    syncScrollTop(textarea, Math.max(0, textarea.scrollHeight - textarea.clientHeight), options.syncElements)
    return
  }

  const metrics = measureTextareaCaret(textarea, caretPos)
  if (!metrics) return
  const bottomPad = options.baseBottomPadding ?? metrics.padBottom
  const maxScrollTop = Math.max(0, textarea.scrollHeight - textarea.clientHeight)

  if (metrics.caretTop - metrics.padTop < textarea.scrollTop) {
    syncScrollTop(textarea, Math.max(0, metrics.caretTop - metrics.padTop), options.syncElements)
  } else if (metrics.caretBottom + bottomPad > textarea.scrollTop + textarea.clientHeight) {
    syncScrollTop(
      textarea,
      Math.min(maxScrollTop, Math.max(0, metrics.caretBottom + bottomPad - textarea.clientHeight)),
      options.syncElements,
    )
  }
}

/**
 * 在可视区域最后一行按回车换行后，自动向下滚动指定行数（默认 8 行）以留出输入呼吸空间
 */
export function scrollTextareaOnEnterAtBottom(
  textarea: HTMLTextAreaElement,
  options: EnterBottomScrollOptions = {},
): boolean {
  if (textarea.clientHeight <= 0 || textarea.scrollHeight <= textarea.clientHeight) return false
  const caretPos = textarea.selectionEnd ?? textarea.selectionStart ?? textarea.value.length
  const metrics = measureTextareaCaret(textarea, caretPos)
  if (!metrics) return false

  const lines = options.lines ?? ENTER_BOTTOM_SCROLL_LINES
  const baseBottomPadding = options.baseBottomPadding ?? metrics.padBottom
  const referenceScrollTop =
    options.previousScrollTop !== undefined
      ? Math.min(textarea.scrollTop, options.previousScrollTop)
      : textarea.scrollTop

  const visibleBottom = referenceScrollTop + textarea.clientHeight - baseBottomPadding
  if (metrics.caretBottom <= visibleBottom) {
    return false
  }

  const maxScrollTop = Math.max(0, textarea.scrollHeight - textarea.clientHeight)
  const maxSafeScrollTop = Math.max(0, metrics.caretTop - metrics.padTop - metrics.lineHeight)
  const desiredScrollTop =
    metrics.caretBottom + baseBottomPadding + lines * metrics.lineHeight - textarea.clientHeight
  const targetScrollTop = Math.max(
    textarea.scrollTop,
    Math.min(Math.max(0, desiredScrollTop), maxScrollTop, maxSafeScrollTop),
  )

  if (targetScrollTop <= textarea.scrollTop) return false
  syncScrollTop(textarea, targetScrollTop, options.syncElements)
  return true
}
