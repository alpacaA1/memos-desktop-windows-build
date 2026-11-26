import { storage } from './storage-adapter'

export type Theme = 'light' | 'dark'

const THEME_KEY = 'memos_theme'

/** 读取系统主题偏好 */
export function getSystemTheme(): Theme {
  if (typeof window === 'undefined') return 'light'
  return window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'
}

/** 读取本地存储的主题偏好（未设置时返回 null） */
export async function getStoredTheme(): Promise<Theme | null> {
  const result = await storage.get(THEME_KEY)
  const value = result[THEME_KEY]
  return value === 'light' || value === 'dark' ? value : null
}

/** 持久化主题偏好 */
export async function setStoredTheme(theme: Theme): Promise<void> {
  await storage.set({ [THEME_KEY]: theme })
}

/** 应用主题到 <html data-theme="..."> */
export function applyTheme(theme: Theme): void {
  if (typeof document === 'undefined') return
  document.documentElement.dataset.theme = theme
  const meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]')
  if (meta) meta.content = theme === 'dark' ? '#1E1D1B' : '#FDFCF9'
}

/** 读取当前已应用的主题 */
export function getAppliedTheme(): Theme {
  return (document.documentElement.dataset.theme as Theme | undefined) ?? getSystemTheme()
}

/**
 * 初始化主题：
 * 1. 优先使用本地存储的偏好
 * 2. 否则跟随系统
 * 3. 当未显式选择时，监听系统变化实时跟随
 */
export async function initTheme(): Promise<Theme> {
  const stored = await getStoredTheme()
  const theme = stored ?? getSystemTheme()
  applyTheme(theme)
  return theme
}

/** 切换并持久化主题，返回新主题 */
export async function toggleTheme(): Promise<Theme> {
  const next: Theme = getAppliedTheme() === 'dark' ? 'light' : 'dark'
  applyTheme(next)
  await setStoredTheme(next)
  return next
}
