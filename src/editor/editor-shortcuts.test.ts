import { describe, it, expect } from 'vitest'
import { handleEditorKey } from './editor-shortcuts'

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
    expect(res.nextValue).toBe('- 概况\n  - 成品\n- 其他功能')
    expect(res.nextStart).toBe(10)
    expect(res.nextEnd).toBe(10)
  })

  it('unindents single indented list item with Shift+Tab', () => {
    const text = '- 概况\n  - 筛选\n- 其他功能'
    // Cursor on line 2 "  - 筛选" (offset 11, at "筛")
    const res = handleEditorKey('Tab', true, false, false, text, 11, 11)
    expect(res.handled).toBe(true)
    expect(res.nextValue).toBe('- 概况\n- 筛选\n- 其他功能')
    expect(res.nextStart).toBe(9)
    expect(res.nextEnd).toBe(9)
  })

  it('indents multiline selection with Tab', () => {
    const text = '- 概况\n- 成品\n- 筛选'
    // Select from line 2 to line 3
    const start = text.indexOf('- 成品')
    const end = text.length
    const res = handleEditorKey('Tab', false, false, false, text, start, end)
    expect(res.handled).toBe(true)
    expect(res.nextValue).toBe('- 概况\n  - 成品\n  - 筛选')
  })

  it('unindents multiline selection with Shift+Tab', () => {
    const text = '- 概况\n  - 成品\n  - 筛选'
    const start = text.indexOf('  - 成品')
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

  it('unindents empty nested bullet on Enter', () => {
    const text = '- 成品\n    - '
    const cursor = text.length
    const res = handleEditorKey('Enter', false, false, false, text, cursor, cursor)
    expect(res.handled).toBe(true)
    expect(res.nextValue).toBe('- 成品\n  - ')
  })

  it('exits list on Enter when on top-level empty bullet', () => {
    const text = '- 概况\n- '
    const cursor = text.length
    const res = handleEditorKey('Enter', false, false, false, text, cursor, cursor)
    expect(res.handled).toBe(true)
    expect(res.nextValue).toBe('- 概况\n')
  })

  it('unindents on Backspace when on empty nested bullet', () => {
    const text = '  - '
    const cursor = text.length
    const res = handleEditorKey('Backspace', false, false, false, text, cursor, cursor)
    expect(res.handled).toBe(true)
    expect(res.nextValue).toBe('- ')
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
})
