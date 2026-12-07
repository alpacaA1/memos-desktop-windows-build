import { invoke } from '@tauri-apps/api/core'
import { usesNativeRecordStore } from './storage-adapter'
import type { MemoFontFamily, MemoFontPreset } from './types'

export const DEFAULT_UI_FONT_STACK =
  "'PingFang SC', -apple-system, BlinkMacSystemFont, 'Segoe UI', 'Noto Sans', Helvetica, Arial, sans-serif, 'Apple Color Emoji', 'Segoe UI Emoji'"

export const MEMO_PRESET_FONT_STACKS: Record<MemoFontPreset, string> = {
  system: 'inherit',
  serif: "'Songti SC', 'Noto Serif CJK SC', 'STSong', Georgia, serif",
  mono: "'SFMono-Regular', 'JetBrains Mono', Menlo, Consolas, monospace",
}

export const MEMO_FONT_PRESETS: readonly MemoFontPreset[] = ['system', 'serif', 'mono']

export function isMemoFontPreset(value: unknown): value is MemoFontPreset {
  return value === 'system' || value === 'serif' || value === 'mono'
}

export function isValidLocalFontName(value: unknown): value is string {
  if (typeof value !== 'string') return false
  const trimmed = value.trim()
  if (!trimmed || trimmed.length > 120) return false
  if (trimmed.startsWith('.') || trimmed.startsWith('@')) return false
  return !/[\x00-\x1f\x7f;{}<>]/.test(trimmed)
}

export function isValidMemoFontFamily(value: unknown): value is MemoFontFamily {
  return isMemoFontPreset(value) || isValidLocalFontName(value)
}

export function quoteCssFontFamily(name: string): string {
  const escaped = name.trim().replace(/\\/g, '\\\\').replace(/"/g, '\\"')
  return `"${escaped}"`
}

export function resolveUiFontStack(uiFontFamily?: string): string {
  if (!isValidLocalFontName(uiFontFamily)) return DEFAULT_UI_FONT_STACK
  return `${quoteCssFontFamily(uiFontFamily)}, ${DEFAULT_UI_FONT_STACK}`
}

export function resolveMemoFontStack(fontFamily: MemoFontFamily): string {
  if (isMemoFontPreset(fontFamily)) return MEMO_PRESET_FONT_STACKS[fontFamily]
  if (!isValidLocalFontName(fontFamily)) return MEMO_PRESET_FONT_STACKS.system
  return `${quoteCssFontFamily(fontFamily)}, var(--font-sans)`
}

export function applyGlobalUiFont(uiFontFamily?: string): void {
  if (typeof document === 'undefined') return
  if (isValidLocalFontName(uiFontFamily)) {
    document.documentElement.style.setProperty('--font-sans', resolveUiFontStack(uiFontFamily))
  } else {
    document.documentElement.style.removeProperty('--font-sans')
  }
}

export async function listSystemFonts(refresh = false): Promise<string[]> {
  if (!usesNativeRecordStore()) return []
  const result = await invoke<unknown>('list_system_fonts', { refresh })
  if (!Array.isArray(result)) return []
  return result.filter(isValidLocalFontName)
}
