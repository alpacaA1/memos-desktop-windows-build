import { ChevronIcon } from './ChevronIcon'
import type { MemoBacklinkItem } from '../shared/memo-references'
import type { SavedMemoEntry } from '../shared/types'

interface MemoBacklinksSectionProps {
  backlinks: MemoBacklinkItem[]
  expanded: boolean
  variant: 'inline' | 'dock'
  disableNavigate?: boolean
  onToggle: () => void
  onPreviewMemo: (memo: SavedMemoEntry) => void
  onOpenMemo: (memo: SavedMemoEntry) => void
}

function shortDate(value?: string): string {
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

export function MemoBacklinksSection({
  backlinks,
  expanded,
  variant,
  disableNavigate = false,
  onToggle,
  onPreviewMemo,
  onOpenMemo,
}: MemoBacklinksSectionProps) {
  if (backlinks.length === 0) return null

  return (
    <section
      className={`memo-backlinks is-${variant} ${expanded ? 'is-expanded' : ''}`}
      aria-label="提及本文的 Memo"
    >
      <button
        type="button"
        className="memo-backlinks-toggle"
        aria-expanded={expanded}
        onClick={onToggle}
      >
        <ChevronIcon direction={expanded ? 'down' : 'right'} />
        <span className="memo-backlinks-heading">提及本文的 Memo</span>
        <span className="memo-backlinks-count">{backlinks.length}</span>
      </button>

      {expanded && (
        <ul className="memo-backlinks-list">
          {backlinks.map((item) => {
            const dateText = shortDate(item.memo.updatedAt || item.memo.savedAt)
            return (
              <li key={item.memo.id || item.memo.path} className="memo-backlinks-item">
                <button
                  type="button"
                  className="memo-backlinks-card"
                  onClick={() => onPreviewMemo(item.memo)}
                  title={`快速预览：${item.title}`}
                >
                  <div className="memo-backlinks-card-top">
                    <span className="memo-backlinks-card-title">{item.title}</span>
                    <span className="memo-backlinks-card-meta">
                      {item.matchCount > 1 ? `${item.matchCount} 处提及 · ` : ''}
                      {dateText}
                    </span>
                  </div>
                  {item.snippet && (
                    <div className="memo-backlinks-card-snippet">{item.snippet}</div>
                  )}
                </button>
                <button
                  type="button"
                  className="memo-backlinks-jump"
                  disabled={disableNavigate}
                  aria-label={`跳转到 ${item.title}`}
                  title="打开编辑"
                  onClick={() => onOpenMemo(item.memo)}
                >
                  打开
                </button>
              </li>
            )
          })}
        </ul>
      )}
    </section>
  )
}
