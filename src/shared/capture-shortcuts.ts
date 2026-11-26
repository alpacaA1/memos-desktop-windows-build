export type ShortcutPlatform = 'macos' | 'windows' | 'other'
// Device-local key identifier: macOS ANSI position; Windows virtual key normalized from WebView2 keyCode.
export type CaptureShortcut = { code: string; ctrl: boolean; alt: boolean; shift: boolean; meta: boolean }
export type CaptureShortcutConfig = { memo: CaptureShortcut | null; todo: CaptureShortcut | null }
export type CaptureShortcutStatus = { memo: boolean; todo: boolean; detail: string; config: CaptureShortcutConfig; defaults: CaptureShortcutConfig; platform: ShortcutPlatform; editable: boolean }
export const shortcutEqual = (a: CaptureShortcut | null, b: CaptureShortcut | null) => a === b || !!a && !!b && a.code === b.code && a.ctrl === b.ctrl && a.alt === b.alt && a.shift === b.shift && a.meta === b.meta
export const shortcutConfigEqual = (a: CaptureShortcutConfig, b: CaptureShortcutConfig) => shortcutEqual(a.memo, b.memo) && shortcutEqual(a.todo, b.todo)
export function shortcutError(binding: CaptureShortcut, platform: ShortcutPlatform): string {
  if (!/^(Key[A-Z]|Digit[0-9]|F([1-9]|1[0-2])|Space|Enter|Backquote)$/.test(binding.code)) return '支持字母、数字、空格、Enter、反引号和 F1–F12。'
  if (!(binding.ctrl || binding.alt || binding.meta)) return '请同时按住 Ctrl、Alt 或 ⌘，可叠加 Shift。'
  if (platform === 'windows' && (binding.meta || binding.code === 'F12')) return 'Windows 的 Win 组合键和 F12 由系统保留，请换一个组合。'
  if (binding.code === 'KeyK' && (binding.ctrl || binding.meta) && !binding.alt && !binding.shift) return '⌘ / Ctrl K 已用于统一搜索，请换一个组合。'
  return ''
}
export function shortcutConfigError(config: CaptureShortcutConfig, platform: ShortcutPlatform): string {
  if (config.memo && shortcutEqual(config.memo, config.todo)) return 'Memo 和 Todo 不能使用相同的快捷键。'
  return (config.memo && shortcutError(config.memo, platform)) || (config.todo && shortcutError(config.todo, platform)) || ''
}
export function shortcutFromKey(event: Pick<KeyboardEvent, 'code' | 'key' | 'keyCode' | 'ctrlKey' | 'altKey' | 'shiftKey' | 'metaKey'>, platform: ShortcutPlatform): CaptureShortcut {
  let code = event.code
  if (platform === 'windows') {
    // Blink keydown.keyCode is windows_key_code, unlike physical KeyboardEvent.code.
    // https://github.com/chromium/chromium/blob/main/third_party/blink/renderer/core/events/keyboard_event.cc
    const vk = event.keyCode
    code = vk >= 0x41 && vk <= 0x5A ? `Key${String.fromCharCode(vk)}`
      : vk >= 0x30 && vk <= 0x39 ? `Digit${String.fromCharCode(vk)}`
      : vk >= 0x70 && vk <= 0x7B ? `F${vk - 0x70 + 1}`
      : vk === 0x20 ? 'Space' : vk === 0x0D ? 'Enter'
      : vk === 0xC0 && ['`', '~'].includes(event.key) ? 'Backquote' : 'Unsupported'
  }
  return { code, ctrl: event.ctrlKey, alt: event.altKey, shift: event.shiftKey, meta: event.metaKey }
}
export function formatCaptureShortcut(binding: CaptureShortcut | null, platform: ShortcutPlatform): string {
  if (!binding) return '未设置'
  const key = binding.code === 'Space' ? '空格' : binding.code === 'Backquote' ? '`' : binding.code.replace(/^(Key|Digit)/, '')
  return platform === 'macos'
    ? `${binding.ctrl ? '⌃' : ''}${binding.alt ? '⌥' : ''}${binding.shift ? '⇧' : ''}${binding.meta ? '⌘' : ''}${key}`
    : [binding.ctrl && 'Ctrl', binding.alt && 'Alt', binding.shift && 'Shift', binding.meta && 'Win', key].filter(Boolean).join(' + ')
}
export function isCaptureShortcut(value: unknown): value is CaptureShortcut {
  const binding = value as CaptureShortcut | null
  return !!binding && typeof binding === 'object' && typeof binding.code === 'string' && ['ctrl', 'alt', 'shift', 'meta'].every((key) => typeof binding[key as keyof CaptureShortcut] === 'boolean')
}
export function isCaptureShortcutStatus(value: unknown): value is CaptureShortcutStatus {
  const status = value as CaptureShortcutStatus | null
  const config = (value: CaptureShortcutConfig) => !!value && ['memo', 'todo'].every((key) => value[key as keyof CaptureShortcutConfig] === null || isCaptureShortcut(value[key as keyof CaptureShortcutConfig]))
  return !!status && typeof status === 'object' && typeof status.memo === 'boolean' && typeof status.todo === 'boolean'
    && typeof status.editable === 'boolean' && typeof status.detail === 'string' && ['macos', 'windows', 'other'].includes(status.platform) && config(status.config) && config(status.defaults)
}
