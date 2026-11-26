import { describe, expect, it } from 'vitest'
import { fileManagerName, formatShortcut, revealInFileManagerLabel } from './platform'

describe('platform helpers', () => {
  it('preserves macOS shortcut glyphs and Finder wording on macOS', () => {
    expect(formatShortcut('⌘⇧F', false)).toBe('⌘⇧F')
    expect(formatShortcut('⌥ ↓ 或 ⌘ J', false)).toBe('⌥ ↓ 或 ⌘ J')
    expect(fileManagerName(false)).toBe('访达')
    expect(revealInFileManagerLabel(false)).toBe('在访达中显示')
  })

  it('converts shortcut labels and file manager wording for Windows', () => {
    expect(formatShortcut('⌘N', true)).toBe('Ctrl+N')
    expect(formatShortcut('⌘⇧F', true)).toBe('Ctrl+Shift+F')
    expect(formatShortcut('⌥⌘R', true)).toBe('Ctrl+Alt+R')
    expect(formatShortcut('⌘ ⌥ C', true)).toBe('Ctrl+Alt+C')
    expect(formatShortcut('⇧↩', true)).toBe('Shift+Enter')
    expect(formatShortcut('⌘ ↵', true)).toBe('Ctrl+Enter')
    expect(formatShortcut('⌘⌫', true)).toBe('Ctrl+Backspace')
    expect(formatShortcut('⌥ ↓ 或 ⌘ J', true)).toBe('Alt+↓ 或 Ctrl+J')
    expect(formatShortcut('⌘ 2 或 ⌘ \\', true)).toBe('Ctrl+2 或 Ctrl+\\')
    expect(fileManagerName(true)).toBe('资源管理器')
    expect(revealInFileManagerLabel(true)).toBe('在资源管理器中显示')
  })
})
