export interface EditorKeyResult {
  nextValue: string
  nextStart: number
  nextEnd: number
  handled: boolean
}

const LIST_ITEM_REGEX = /^(\s*)([-*+]|\d+\.)(\s+)(.*)$/
const EMPTY_LIST_ITEM_REGEX = /^(\s*)([-*+]|\d+\.)\s*$/

/**
 * 处理编辑器按键事件（Tab、Shift+Tab、Enter、Backspace）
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
    const targetBlock = text.slice(startLineStart, endLineEnd)
    const lines = targetBlock.split('\n')
    const indentedLines = lines.map((line) => (line.length > 0 ? `  ${line}` : line))
    const nextBlock = indentedLines.join('\n')
    const nextValue = text.slice(0, startLineStart) + nextBlock + text.slice(endLineEnd)

    const firstLineDelta = lines[0].length > 0 ? 2 : 0
    const totalDelta = indentedLines.join('\n').length - targetBlock.length

    return {
      nextValue,
      nextStart: selectionStart + firstLineDelta,
      nextEnd: selectionEnd + totalDelta,
      handled: true,
    }
  }

  // 单行（可能折叠光标或单行内选区）
  const line = text.slice(startLineStart, endLineEnd)
  const isListItem = LIST_ITEM_REGEX.test(line) || EMPTY_LIST_ITEM_REGEX.test(line)

  // 如果行是列表项，或者有单行选区，缩进整行
  if (isListItem || selectionStart !== selectionEnd) {
    const nextValue = text.slice(0, startLineStart) + '  ' + text.slice(startLineStart)
    return {
      nextValue,
      nextStart: selectionStart + 2,
      nextEnd: selectionEnd + 2,
      handled: true,
    }
  }

  // 普通文本：在光标处插入两个空格
  const nextValue = text.slice(0, selectionStart) + '  ' + text.slice(selectionEnd)
  return {
    nextValue,
    nextStart: selectionStart + 2,
    nextEnd: selectionEnd + 2,
    handled: true,
  }
}

function unindent(text: string, selectionStart: number, selectionEnd: number): EditorKeyResult {
  const startLineStart = text.lastIndexOf('\n', selectionStart - 1) + 1
  let endLineEnd = text.indexOf('\n', selectionEnd)
  if (endLineEnd === -1) endLineEnd = text.length

  const targetBlock = text.slice(startLineStart, endLineEnd)
  const lines = targetBlock.split('\n')
  let firstLineRemoved = 0
  let totalRemoved = 0

  const unindentedLines = lines.map((line, index) => {
    let removed = 0
    let next = line
    if (line.startsWith('  ')) {
      removed = 2
      next = line.slice(2)
    } else if (line.startsWith(' ')) {
      removed = 1
      next = line.slice(1)
    } else if (line.startsWith('\t')) {
      removed = 1
      next = line.slice(1)
    }

    if (index === 0) firstLineRemoved = removed
    totalRemoved += removed
    return next
  })

  if (totalRemoved === 0) {
    return { nextValue: text, nextStart: selectionStart, nextEnd: selectionEnd, handled: true }
  }

  const nextBlock = unindentedLines.join('\n')
  const nextValue = text.slice(0, startLineStart) + nextBlock + text.slice(endLineEnd)

  const nextStart = Math.max(startLineStart, selectionStart - firstLineRemoved)
  const nextEnd = Math.max(nextStart, selectionEnd - totalRemoved)

  return {
    nextValue,
    nextStart,
    nextEnd,
    handled: true,
  }
}

function handleEnter(text: string, selectionStart: number, selectionEnd: number): EditorKeyResult {
  const lineStart = text.lastIndexOf('\n', selectionStart - 1) + 1
  const lineBefore = text.slice(lineStart, selectionStart)

  // 检查是否为空列表项（如只有 "- " 或 "  - "）
  const emptyMatch = lineBefore.match(EMPTY_LIST_ITEM_REGEX)
  if (emptyMatch) {
    const indent = emptyMatch[1]
    const marker = emptyMatch[2]

    // 如果有缩进，降级缩进 2 空格
    if (indent.length >= 2) {
      const nextLineBefore = `${indent.slice(2)}${marker} `
      const nextValue = text.slice(0, lineStart) + nextLineBefore + text.slice(selectionEnd)
      const nextPos = lineStart + nextLineBefore.length
      return {
        nextValue,
        nextStart: nextPos,
        nextEnd: nextPos,
        handled: true,
      }
    }

    // 顶级空列表项：清除 marker，退出列表
    const nextValue = text.slice(0, lineStart) + text.slice(selectionEnd)
    return {
      nextValue,
      nextStart: lineStart,
      nextEnd: lineStart,
      handled: true,
    }
  }

  // 检查是否有内容的列表项（如 "- 概况"）
  const itemMatch = lineBefore.match(LIST_ITEM_REGEX)
  if (itemMatch) {
    const indent = itemMatch[1]
    const marker = itemMatch[2]
    const content = itemMatch[4]

    if (content.trim().length > 0) {
      let nextMarker = marker
      if (/^\d+\.$/.test(marker)) {
        const num = parseInt(marker, 10)
        nextMarker = `${num + 1}.`
      }

      const insertion = `\n${indent}${nextMarker} `
      const nextValue = text.slice(0, selectionStart) + insertion + text.slice(selectionEnd)
      const nextPos = selectionStart + insertion.length
      return {
        nextValue,
        nextStart: nextPos,
        nextEnd: nextPos,
        handled: true,
      }
    }
  }

  return { nextValue: text, nextStart: selectionStart, nextEnd: selectionEnd, handled: false }
}

function handleBackspace(text: string, selectionStart: number, selectionEnd: number): EditorKeyResult {
  if (selectionStart !== selectionEnd) {
    return { nextValue: text, nextStart: selectionStart, nextEnd: selectionEnd, handled: false }
  }

  const lineStart = text.lastIndexOf('\n', selectionStart - 1) + 1
  const lineBefore = text.slice(lineStart, selectionStart)

  const emptyMatch = lineBefore.match(EMPTY_LIST_ITEM_REGEX)
  if (emptyMatch) {
    const indent = emptyMatch[1]
    const marker = emptyMatch[2]

    if (indent.length >= 2) {
      const nextLineBefore = `${indent.slice(2)}${marker} `
      const nextValue = text.slice(0, lineStart) + nextLineBefore + text.slice(selectionStart)
      const nextPos = lineStart + nextLineBefore.length
      return {
        nextValue,
        nextStart: nextPos,
        nextEnd: nextPos,
        handled: true,
      }
    }

    const nextValue = text.slice(0, lineStart) + text.slice(selectionStart)
    return {
      nextValue,
      nextStart: lineStart,
      nextEnd: lineStart,
      handled: true,
    }
  }

  return { nextValue: text, nextStart: selectionStart, nextEnd: selectionEnd, handled: false }
}
