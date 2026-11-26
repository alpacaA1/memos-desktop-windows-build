import { describe, it, expect } from 'vitest'
import {
  ENTER_BOTTOM_SCROLL_LINES,
  handleEditorKey,
  scrollTextareaCaretIntoView,
  scrollTextareaOnEnterAtBottom,
} from './editor-shortcuts'

describe('handleEditorKey', () => {
  it('passes through when meta or ctrl key is pressed', () => {
    const res = handleEditorKey('Tab', false, true, false, '- hello', 2, 2)
    expect(res.handled).toBe(false)
  })

  it('indents single list item line with Tab', () => {
    const text = '- 概况\n- 成品\n- 其他功能'
    // Cursor on line 2 "- 成品" (offset 8, at "成")
    const res = handleEditorKey('Tab', false, false, false, text, 8, 8)
    expect(res.handled).toBe(true)
    expect(res.nextValue).toBe('- 概况\n    - 成品\n- 其他功能')
    expect(res.nextStart).toBe(12)
    expect(res.nextEnd).toBe(12)
  })

  it('indents ordered list item by 4 spaces, uses alpha/roman markers per level, and renumbers following siblings on Tab', () => {
    const text = '1. 活跃用户悖论\n2. 关键机制1：\n3. 后续项'
    const cursor = text.indexOf('2. 关键机制1：') + '2. 关键机制1：'.length
    const res = handleEditorKey('Tab', false, false, false, text, cursor, cursor)
    expect(res.handled).toBe(true)
    expect(res.nextValue).toBe('1. 活跃用户悖论\n    a. 关键机制1：\n2. 后续项')

    const level2 = '1. 活跃用户悖论\n    a. 关键机制1：\n    b. 机制2'
    const c2 = level2.indexOf('    b. 机制2') + '    b. 机制2'.length
    const res2 = handleEditorKey('Tab', false, false, false, level2, c2, c2)
    expect(res2.handled).toBe(true)
    expect(res2.nextValue).toBe('1. 活跃用户悖论\n    a. 关键机制1：\n        i. 机制2')
  })

  it('continues sibling numbering when indenting ordered list item after existing child', () => {
    const text = '1. 父项\n    1. 子项1\n2. 子项2'
    const res = handleEditorKey('Tab', false, false, false, text, text.length, text.length)
    expect(res.handled).toBe(true)
    expect(res.nextValue).toBe('1. 父项\n    1. 子项1\n    2. 子项2')
  })

  it('unindents single indented list item with Shift+Tab and renumbers ordered siblings', () => {
    const text = '- 概况\n    - 筛选\n- 其他功能'
    // Cursor on line 2 "    - 筛选" (offset 13, at "筛")
    const res = handleEditorKey('Tab', true, false, false, text, 13, 13)
    expect(res.handled).toBe(true)
    expect(res.nextValue).toBe('- 概况\n- 筛选\n- 其他功能')
    expect(res.nextStart).toBe(9)
    expect(res.nextEnd).toBe(9)

    const ordered = '1. 第一\n    a. 第二\n2. 第三'
    const pos = ordered.indexOf('    a. 第二') + '    a. 第二'.length
    const resOrdered = handleEditorKey('Tab', true, false, false, ordered, pos, pos)
    expect(resOrdered.handled).toBe(true)
    expect(resOrdered.nextValue).toBe('1. 第一\n2. 第二\n3. 第三')
  })

  it('indents multiline selection with Tab', () => {
    const text = '- 概况\n- 成品\n- 筛选'
    // Select from line 2 to line 3
    const start = text.indexOf('- 成品')
    const end = text.length
    const res = handleEditorKey('Tab', false, false, false, text, start, end)
    expect(res.handled).toBe(true)
    expect(res.nextValue).toBe('- 概况\n    - 成品\n    - 筛选')
  })

  it('unindents multiline selection with Shift+Tab', () => {
    const text = '- 概况\n    - 成品\n    - 筛选'
    const start = text.indexOf('    - 成品')
    const end = text.length
    const res = handleEditorKey('Tab', true, false, false, text, start, end)
    expect(res.handled).toBe(true)
    expect(res.nextValue).toBe('- 概况\n- 成品\n- 筛选')
  })

  it('continues bullet list on Enter', () => {
    const text = '- 概况'
    const res = handleEditorKey('Enter', false, false, false, text, text.length, text.length)
    expect(res.handled).toBe(true)
    expect(res.nextValue).toBe('- 概况\n- ')
    expect(res.nextStart).toBe(res.nextValue.length)
  })

  it('continues nested bullet list on Enter', () => {
    const text = '  - 筛选'
    const res = handleEditorKey('Enter', false, false, false, text, text.length, text.length)
    expect(res.handled).toBe(true)
    expect(res.nextValue).toBe('  - 筛选\n  - ')
    expect(res.nextStart).toBe(res.nextValue.length)
  })

  it('increments numbered list on Enter', () => {
    const text = '1. 第一项'
    const res = handleEditorKey('Enter', false, false, false, text, text.length, text.length)
    expect(res.handled).toBe(true)
    expect(res.nextValue).toBe('1. 第一项\n2. ')
  })

  it('exits list on Enter when on empty nested bullet and renumbers following ordered siblings', () => {
    const text = '- 成品\n    - '
    const cursor = text.length
    const res = handleEditorKey('Enter', false, false, false, text, cursor, cursor)
    expect(res.handled).toBe(true)
    expect(res.nextValue).toBe('- 成品\n')

    const ordered = '1. 第一\n2. 第三'
    const pos = ordered.indexOf('1. 第一') + '1. 第一'.length
    const resOrdered = handleEditorKey('Enter', false, false, false, ordered, pos, pos)
    expect(resOrdered.handled).toBe(true)
    expect(resOrdered.nextValue).toBe('1. 第一\n2. \n3. 第三')
  })

  it('exits list on Enter when on top-level empty bullet', () => {
    const text = '- 概况\n- '
    const cursor = text.length
    const res = handleEditorKey('Enter', false, false, false, text, cursor, cursor)
    expect(res.handled).toBe(true)
    expect(res.nextValue).toBe('- 概况\n')
  })

  it('unindents on Backspace when on empty nested bullet or ordered item and renumbers to parent level', () => {
    const text = '    - '
    const cursor = text.length
    const res = handleEditorKey('Backspace', false, false, false, text, cursor, cursor)
    expect(res.handled).toBe(true)
    expect(res.nextValue).toBe('- ')

    const emptyOrdered = '1. 活跃用户悖论\n    1. 子项\n        1. 孙1\n        2. 孙2\n        3. '
    const resEmptyOrdered = handleEditorKey('Backspace', false, false, false, emptyOrdered, emptyOrdered.length, emptyOrdered.length)
    expect(resEmptyOrdered.handled).toBe(true)
    expect(resEmptyOrdered.nextValue).toBe('1. 活跃用户悖论\n    1. 子项\n        1. 孙1\n        2. 孙2\n    2. ')

    const withContent = '1. 父项\n    a. 子项\n2. 兄弟'
    const leadingPos = withContent.indexOf('    a. 子项') + 4
    const resLeading = handleEditorKey('Backspace', false, false, false, withContent, leadingPos, leadingPos)
    expect(resLeading.handled).toBe(true)
    expect(resLeading.nextValue).toBe('1. 父项\n2. 子项\n3. 兄弟')
  })

  it('clears bullet on Backspace when on top-level empty bullet', () => {
    const text = '- '
    const cursor = text.length
    const res = handleEditorKey('Backspace', false, false, false, text, cursor, cursor)
    expect(res.handled).toBe(true)
    expect(res.nextValue).toBe('')
  })

  it('inserts 2 spaces at cursor on regular text with Tab', () => {
    const text = 'helloworld'
    const res = handleEditorKey('Tab', false, false, false, text, 5, 5)
    expect(res.handled).toBe(true)
    expect(res.nextValue).toBe('hello  world')
    expect(res.nextStart).toBe(7)
  })

  it('continues task list item on Enter as unchecked', () => {
    const text = '- [ ] 买牛奶'
    const res = handleEditorKey('Enter', false, false, false, text, text.length, text.length)
    expect(res.handled).toBe(true)
    expect(res.nextValue).toBe('- [ ] 买牛奶\n- [ ] ')
    expect(res.nextStart).toBe(res.nextValue.length)

    const checkedText = '  - [x] 完成任务'
    const resChecked = handleEditorKey('Enter', false, false, false, checkedText, checkedText.length, checkedText.length)
    expect(resChecked.handled).toBe(true)
    expect(resChecked.nextValue).toBe('  - [x] 完成任务\n  - [ ] ')
  })

  it('exits task list on Enter when on top-level empty task', () => {
    const text = '- [ ] 买牛奶\n- [ ] '
    const cursor = text.length
    const res = handleEditorKey('Enter', false, false, false, text, cursor, cursor)
    expect(res.handled).toBe(true)
    expect(res.nextValue).toBe('- [ ] 买牛奶\n')
  })

  it('clears empty task item on Backspace', () => {
    const text = '- [ ] '
    const cursor = text.length
    const res = handleEditorKey('Backspace', false, false, false, text, cursor, cursor)
    expect(res.handled).toBe(true)
    expect(res.nextValue).toBe('')
  })

  it('auto-wraps selection with paired quotes, brackets, and stars', () => {
    const text = 'hello world'
    const start = 6
    const end = 11

    const resStar = handleEditorKey('*', false, false, false, text, start, end)
    expect(resStar.handled).toBe(true)
    expect(resStar.nextValue).toBe('hello *world*')
    expect(resStar.nextStart).toBe(7)
    expect(resStar.nextEnd).toBe(12)

    const resQuote = handleEditorKey('"', false, false, false, text, start, end)
    expect(resQuote.handled).toBe(true)
    expect(resQuote.nextValue).toBe('hello "world"')

    const resBracket = handleEditorKey('[', false, false, false, text, start, end)
    expect(resBracket.handled).toBe(true)
    expect(resBracket.nextValue).toBe('hello [world]')

    const resCode = handleEditorKey('`', false, false, false, text, start, end)
    expect(resCode.handled).toBe(true)
    expect(resCode.nextValue).toBe('hello `world`')

    const resDel = handleEditorKey('~', false, false, false, text, start, end)
    expect(resDel.handled).toBe(true)
    expect(resDel.nextValue).toBe('hello ~~world~~')
  })
})

describe('scrollTextareaOnEnterAtBottom', () => {
  function createTextarea(lines: number, options?: { clientHeight?: number; lineHeight?: number; padTop?: number; padBottom?: number }) {
    const lineHeight = options?.lineHeight ?? 28
    const padTop = options?.padTop ?? 16
    const padBottom = options?.padBottom ?? 24 + ENTER_BOTTOM_SCROLL_LINES * lineHeight
    const clientHeight = options?.clientHeight ?? 600
    const textarea = document.createElement('textarea')
    textarea.style.paddingTop = `${padTop}px`
    textarea.style.paddingBottom = `${padBottom}px`
    textarea.style.lineHeight = `${lineHeight}px`
    textarea.style.fontSize = '17px'
    const text = Array.from({ length: lines }, (_, i) => `第 ${i + 1} 行`).join('\n')
    textarea.value = text
    textarea.setSelectionRange(text.length, text.length)
    Object.defineProperty(textarea, 'clientHeight', { value: clientHeight, configurable: true })
    Object.defineProperty(textarea, 'scrollHeight', {
      value: padTop + lines * lineHeight + padBottom,
      configurable: true,
    })
    document.body.appendChild(textarea)
    return textarea
  }

  it('scrolls down by 8 lines and syncs highlight layer when pressing Enter on the bottom visible line', () => {
    const textarea = createTextarea(21)
    const highlight = document.createElement('div')
    textarea.scrollTop = 0
    highlight.scrollTop = 0

    // Caret is on line 21 (caretBottom = 16 + 21 * 28 = 604 > 600 - 24 = 576)
    const scrolled = scrollTextareaOnEnterAtBottom(textarea, {
      lines: ENTER_BOTTOM_SCROLL_LINES,
      baseBottomPadding: 24,
      previousScrollTop: 0,
      syncElements: [highlight],
    })

    expect(scrolled).toBe(true)
    // desired = 604 + 24 + 8 * 28 - 600 = 252
    expect(textarea.scrollTop).toBe(252)
    expect(highlight.scrollTop).toBe(252)
    textarea.remove()
  })

  it('still scrolls down by 8 lines even if native Enter already scrolled 1 line', () => {
    const textarea = createTextarea(21)
    textarea.scrollTop = 28 // native browser micro-scroll before rAF

    const scrolled = scrollTextareaOnEnterAtBottom(textarea, {
      lines: ENTER_BOTTOM_SCROLL_LINES,
      baseBottomPadding: 24,
      previousScrollTop: 0,
    })

    expect(scrolled).toBe(true)
    expect(textarea.scrollTop).toBe(252)
    textarea.remove()
  })

  it('does not scroll when pressing Enter above the bottom visible line', () => {
    const textarea = createTextarea(25)
    textarea.scrollTop = 0
    const line10End = textarea.value.split('\n').slice(0, 10).join('\n').length
    textarea.setSelectionRange(line10End, line10End)

    const scrolled = scrollTextareaOnEnterAtBottom(textarea, {
      lines: ENTER_BOTTOM_SCROLL_LINES,
      baseBottomPadding: 24,
      previousScrollTop: 0,
    })

    expect(scrolled).toBe(false)
    expect(textarea.scrollTop).toBe(0)
    textarea.remove()
  })

  it('clamps scroll so caret stays visible in a short viewport', () => {
    const textarea = createTextarea(6, { clientHeight: 140 })
    textarea.scrollTop = 40

    const scrolled = scrollTextareaOnEnterAtBottom(textarea, {
      lines: ENTER_BOTTOM_SCROLL_LINES,
      baseBottomPadding: 24,
      previousScrollTop: 40,
    })

    expect(scrolled).toBe(true)
    // caretTop = 16 + 5 * 28 = 156; maxSafeScrollTop = 156 - 16 - 28 = 112
    expect(textarea.scrollTop).toBe(112)
    textarea.remove()
  })

  it('scrollTextareaCaretIntoView respects baseBottomPadding and avoids jumping into bottom breathing room', () => {
    const textarea = createTextarea(18)
    textarea.scrollTop = 0
    // caretBottom = 16 + 18 * 28 = 520, plus baseBottomPadding 24 = 544 <= 600
    scrollTextareaCaretIntoView(textarea, { baseBottomPadding: 24 })
    expect(textarea.scrollTop).toBe(0)
    textarea.remove()
  })
})
