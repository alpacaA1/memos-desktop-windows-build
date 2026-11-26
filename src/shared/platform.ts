export function isWindowsDesktop(): boolean {
  if (typeof navigator === 'undefined') return false
  const ua = navigator.userAgent || ''
  const platform = navigator.platform || ''
  return /windows/i.test(ua) || /^win/i.test(platform)
}

function convertSingleShortcut(macGlyphs: string): string {
  const raw = macGlyphs.trim()
  if (!raw) return raw
  let hasCtrl = false
  let hasAlt = false
  let hasShift = false
  const keyParts: string[] = []
  for (const ch of raw) {
    if (ch === '⌘' || ch === '⌃') hasCtrl = true
    else if (ch === '⌥') hasAlt = true
    else if (ch === '⇧') hasShift = true
    else if (ch === ' ') continue
    else if (ch === '↩' || ch === '↵') keyParts.push('Enter')
    else if (ch === '⌫') keyParts.push('Backspace')
    else keyParts.push(ch)
  }
  const mods: string[] = []
  if (hasCtrl) mods.push('Ctrl')
  if (hasAlt) mods.push('Alt')
  if (hasShift) mods.push('Shift')
  const key = keyParts.join('')
  if (key) mods.push(key)
  return mods.join('+')
}

export function formatShortcut(macLabel: string, windows = isWindowsDesktop()): string {
  if (!windows) return macLabel
  return macLabel
    .split(' 或 ')
    .map((part) => convertSingleShortcut(part))
    .join(' 或 ')
}

export function fileManagerName(windows = isWindowsDesktop()): string {
  return windows ? '资源管理器' : '访达'
}

export function revealInFileManagerLabel(windows = isWindowsDesktop()): string {
  return windows ? '在资源管理器中显示' : '在访达中显示'
}
