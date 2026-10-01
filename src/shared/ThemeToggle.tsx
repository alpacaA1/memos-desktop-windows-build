import { useEffect, useState } from 'react'
import { getAppliedTheme, initTheme, toggleTheme, type Theme } from './theme'

const SunIcon = (
  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
    <circle cx="12" cy="12" r="4" />
    <path strokeLinecap="round" d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M4.93 19.07l1.41-1.41M17.66 6.34l1.41-1.41" />
  </svg>
)

const MoonIcon = (
  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
    <path strokeLinecap="round" strokeLinejoin="round" d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z" />
  </svg>
)

interface ThemeToggleProps {
  className?: string
  /** 自定义无障碍标签 */
  label?: string
}

export function ThemeToggle({ className, label }: ThemeToggleProps) {
  const [theme, setTheme] = useState<Theme | null>(null)

  useEffect(() => {
    let mounted = true
    initTheme().then((t) => {
      if (mounted) setTheme(t)
    })
    const mq = window.matchMedia?.('(prefers-color-scheme: dark)')
    const onChange = () => {
      if (mounted) setTheme(getAppliedTheme())
    }
    mq?.addEventListener('change', onChange)
    return () => {
      mounted = false
      mq?.removeEventListener('change', onChange)
    }
  }, [])

  const handleClick = async () => {
    const next = await toggleTheme()
    setTheme(next)
  }

  const isDark = (theme ?? getAppliedTheme()) === 'dark'

  return (
    <button
      type="button"
      className={`theme-toggle ${className ?? ''}`.trim()}
      aria-label={label ?? (isDark ? '切换到浅色模式' : '切换到深色模式')}
      title={isDark ? '浅色模式' : '深色模式'}
      onClick={handleClick}
    >
      {isDark ? SunIcon : MoonIcon}
    </button>
  )
}
