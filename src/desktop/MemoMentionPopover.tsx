import { useEffect, useRef } from 'react'
import type { MemoMentionCandidate } from '../shared/memo-references'
import type { SavedMemoEntry } from '../shared/types'

export interface CaretPopoverCoords {
  top: number
  left: number
  openUpward: boolean
}

const MIRROR_STYLE_PROPS: ReadonlyArray<keyof CSSStyleDeclaration> = [
  'boxSizing',
  'width',
  'fontFamily',
  'fontSize',
  'fontWeight',
  'fontStyle',
  'letterSpacing',
  'lineHeight',
  'textTransform',
  'textIndent',
  'paddingTop',
  'paddingRight',
  'paddingBottom',
  'paddingLeft',
  'borderTopWidth',
  'borderRightWidth',
  'borderBottomWidth',
  'borderLeftWidth',
  'tabSize',
]

/**
 * 计算 textarea 指定字符位置相对于给定容器（或视口）的浮层坐标，
 * 靠近底部时自动向上翻转，靠近左右边缘时自动夹紧避免裁切。
 */
export function computeTextareaPopoverCoords(
  textarea: HTMLTextAreaElement,
  caretIndex: number,
  container?: HTMLElement | null,
  popoverWidth = 310,
  estimatedHeight = 276,
): CaretPopoverCoords {
  const taRect = textarea.getBoundingClientRect()
  const containerRect = container?.getBoundingClientRect() ?? {
    top: 0,
    left: 0,
    width: typeof window !== 'undefined' ? window.innerWidth : 900,
    height: typeof window !== 'undefined' ? window.innerHeight : 700,
    right: typeof window !== 'undefined' ? window.innerWidth : 900,
    bottom: typeof window !== 'undefined' ? window.innerHeight : 700,
  }

  let caretOffsetTop = 28
  let caretOffsetLeft = 16
  let lineHeight = 26

  try {
    const style = window.getComputedStyle(textarea)
    const parsedLineHeight = parseFloat(style.lineHeight)
    const parsedFontSize = parseFloat(style.fontSize) || 15
    lineHeight = Number.isFinite(parsedLineHeight) ? parsedLineHeight : Math.round(parsedFontSize * 1.64)

    const mirror = document.createElement('div')
    mirror.style.position = 'fixed'
    mirror.style.top = '-9999px'
    mirror.style.left = '-9999px'
    mirror.style.visibility = 'hidden'
    mirror.style.pointerEvents = 'none'
    mirror.style.whiteSpace = 'pre-wrap'
    mirror.style.overflowWrap = 'anywhere'
    mirror.style.wordBreak = 'break-word'
    for (const prop of MIRROR_STYLE_PROPS) {
      const value = style[prop]
      if (typeof value === 'string') {
        ;(mirror.style as unknown as Record<string, string>)[prop as string] = value
      }
    }
    if (!mirror.style.width || mirror.style.width === 'auto') {
      mirror.style.width = `${textarea.clientWidth || 480}px`
    }

    const before = textarea.value.slice(0, caretIndex)
    mirror.textContent = before
    const marker = document.createElement('span')
    marker.textContent = '\u200b'
    mirror.appendChild(marker)
    document.body.appendChild(mirror)

    caretOffsetTop = marker.offsetTop - textarea.scrollTop
    caretOffsetLeft = marker.offsetLeft - textarea.scrollLeft
    document.body.removeChild(mirror)
  } catch {
    // 测试环境或降级场景下使用默认偏移
  }

  const relativeTop = taRect.top - containerRect.top + caretOffsetTop
  const relativeLeft = taRect.left - containerRect.left + caretOffsetLeft
  const spaceBelow = containerRect.height - (relativeTop + lineHeight)
  const openUpward = spaceBelow < estimatedHeight && relativeTop > estimatedHeight * 0.55

  const maxLeft = Math.max(8, containerRect.width - popoverWidth - 12)
  const clampedLeft = Math.min(Math.max(8, relativeLeft), maxLeft)
  const clampedTop = openUpward
    ? Math.max(8, relativeTop - 6)
    : Math.min(Math.max(8, relativeTop + lineHeight + 6), Math.max(8, containerRect.height - 80))

  return {
    top: Math.round(clampedTop),
    left: Math.round(clampedLeft),
    openUpward,
  }
}

function shortDateLabel(value?: string): string {
  if (!value) return ''
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return ''
  const today = new Date()
  const day = new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime()
  const current = new Date(today.getFullYear(), today.getMonth(), today.getDate()).getTime()
  if (day === current) return '今天'
  if (day === current - 86400000) return '昨天'
  return `${date.getMonth() + 1}月${date.getDate()}日`
}

interface MemoMentionPopoverProps {
  mode: 'inline' | 'toolbar'
  candidates: MemoMentionCandidate[]
  activeIndex: number
  query: string
  triggerLabel?: string
  position?: CaretPopoverCoords | null
  onQueryChange?: (value: string) => void
  onActiveIndexChange: (index: number) => void
  onSelect: (memo: SavedMemoEntry) => void
  onClose: () => void
}

export function MemoMentionPopover({
  mode,
  candidates,
  activeIndex,
  query,
  triggerLabel,
  position,
  onQueryChange,
  onActiveIndexChange,
  onSelect,
  onClose,
}: MemoMentionPopoverProps) {
  const containerRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const listRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (mode === 'toolbar') {
      window.requestAnimationFrame(() => inputRef.current?.focus())
    }
  }, [mode])

  useEffect(() => {
    const activeEl = listRef.current?.querySelector<HTMLElement>(`[data-mention-index="${activeIndex}"]`)
    if (typeof activeEl?.scrollIntoView === 'function') {
      activeEl.scrollIntoView({ block: 'nearest' })
    }
  }, [activeIndex, candidates.length])

  useEffect(() => {
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target as Node | null
      if (!target) return
      if (containerRef.current?.contains(target)) return
      if (mode === 'toolbar') {
        const triggerBtn = (target as HTMLElement).closest?.('[data-memo-mention-trigger="toolbar"]')
        if (triggerBtn) return
      }
      onClose()
    }
    window.addEventListener('mousedown', onPointerDown)
    return () => window.removeEventListener('mousedown', onPointerDown)
  }, [mode, onClose])

  const inlineStyle =
    mode === 'inline' && position
      ? {
          top: `${position.top}px`,
          left: `${position.left}px`,
        }
      : undefined

  return (
    <div
      ref={containerRef}
      className={`memo-mention-popover is-${mode} ${mode === 'inline' && position?.openUpward ? 'is-upward' : ''}`}
      style={inlineStyle}
      role="dialog"
      aria-label="引用 Memo 文章"
      onMouseDown={(event) => {
        if (mode === 'inline') {
          event.preventDefault()
        }
      }}
    >
      {mode === 'toolbar' ? (
        <div className="memo-mention-search-bar">
          <svg
            className="memo-mention-search-icon"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.8"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <circle cx="11" cy="11" r="7" />
            <path d="m16.5 16.5 4 4" />
          </svg>
          <input
            ref={inputRef}
            type="text"
            className="memo-mention-search-input"
            aria-label="搜索要引用的 Memo"
            placeholder="搜索 Memo 标题、文件夹或正文…"
            value={query}
            onChange={(event) => onQueryChange?.(event.target.value)}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing || event.keyCode === 229) return
              if (event.key === 'Escape') {
                event.preventDefault()
                onClose()
              } else if (event.key === 'ArrowDown') {
                event.preventDefault()
                if (candidates.length > 0) {
                  onActiveIndexChange((activeIndex + 1) % candidates.length)
                }
              } else if (event.key === 'ArrowUp') {
                event.preventDefault()
                if (candidates.length > 0) {
                  onActiveIndexChange((activeIndex - 1 + candidates.length) % candidates.length)
                }
              } else if (event.key === 'Enter') {
                event.preventDefault()
                const chosen = candidates[activeIndex]
                if (chosen) onSelect(chosen.memo)
              }
            }}
          />
        </div>
      ) : (
        <div className="memo-mention-header">
          <span className="memo-mention-title">
            引用 Memo{triggerLabel ? `（${triggerLabel}）` : ''}
          </span>
          <span className="memo-mention-hint">↑↓ 选择 · ↵ 插入</span>
        </div>
      )}

      <div ref={listRef} className="memo-mention-list" role="listbox" aria-label="可引用的 Memo 列表">
        {candidates.length === 0 ? (
          <div className="memo-mention-empty">
            {query.trim() ? `未找到匹配「${query.trim()}」的 Memo` : '暂无可引用的其他 Memo'}
          </div>
        ) : (
          candidates.map((candidate, index) => {
            const isActive = index === activeIndex
            const dateText = shortDateLabel(candidate.memo.updatedAt || candidate.memo.savedAt)
            return (
              <button
                key={candidate.memo.id || candidate.memo.path}
                type="button"
                role="option"
                aria-selected={isActive}
                data-mention-index={index}
                className={`memo-mention-item ${isActive ? 'is-active' : ''}`}
                onMouseEnter={() => onActiveIndexChange(index)}
                onClick={() => onSelect(candidate.memo)}
              >
                <div className="memo-mention-item-top">
                  <span className="memo-mention-item-title">{candidate.title}</span>
                  {dateText && <span className="memo-mention-item-date">{dateText}</span>}
                </div>
                {(candidate.folder || candidate.excerpt) && (
                  <div className="memo-mention-item-sub">
                    {candidate.folder && (
                      <span className="memo-mention-item-folder">{candidate.folder}</span>
                    )}
                    {candidate.excerpt && (
                      <span className="memo-mention-item-excerpt">{candidate.excerpt}</span>
                    )}
                  </div>
                )}
              </button>
            )
          })
        )}
      </div>
    </div>
  )
}
