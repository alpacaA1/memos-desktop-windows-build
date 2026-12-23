import { useEffect } from 'react'
import { MarkdownPreview, type MemoLinkResolution } from './MarkdownPreview'
import { extractMemoBodyWithoutTitle, extractMemoTitle } from '../shared/memo-references'
import type { SavedMemoEntry } from '../shared/types'

interface MemoQuickPreviewDrawerProps {
  memo: SavedMemoEntry | null
  missingLabel?: string
  canGoBack: boolean
  disableOpenInEditor?: boolean
  resolveMemoLink: (href: string) => MemoLinkResolution | null
  onOpenMemoLink: (href: string, label: string) => void
  onGoBack: () => void
  onOpenInEditor: (memo: SavedMemoEntry) => void
  onOpenInSidePane?: (memo: SavedMemoEntry) => void
  onEditDetail?: (memo: SavedMemoEntry, nextDetail: string) => void
  onClose: () => void
}

function formatPreviewDate(value?: string): string {
  if (!value) return ''
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return ''
  return `${date.getFullYear()}年${date.getMonth() + 1}月${date.getDate()}日 ${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
}

export function MemoQuickPreviewDrawer({
  memo,
  missingLabel,
  canGoBack,
  disableOpenInEditor = false,
  resolveMemoLink,
  onOpenMemoLink,
  onGoBack,
  onOpenInEditor,
  onOpenInSidePane,
  onEditDetail,
  onClose,
}: MemoQuickPreviewDrawerProps) {
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      // 若预览内打开了大图灯箱或右键菜单，先交给它们自己关闭
      if (document.querySelector('.memo-lightbox-overlay, .memo-preview-context-menu')) return
      event.preventDefault()
      onClose()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [onClose])

  const title = memo ? extractMemoTitle(memo.body) : missingLabel || '未知文章'
  const detail = memo ? extractMemoBodyWithoutTitle(memo.body) : ''
  const timeText = memo ? formatPreviewDate(memo.updatedAt || memo.savedAt) : ''

  return (
    <aside
      className="memo-ref-preview-drawer"
      role="complementary"
      aria-label={`引用快速预览：${title}`}
    >
      <div className="memo-ref-preview-header">
        <div className="memo-ref-preview-header-left">
          {canGoBack && (
            <button
              type="button"
              className="memo-ref-preview-icon-btn"
              aria-label="返回上一篇引用预览"
              title="返回上一篇"
              onClick={onGoBack}
            >
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <polyline points="15 18 9 12 15 6" />
              </svg>
            </button>
          )}
          <span className="memo-ref-preview-badge">引用预览</span>
        </div>
        <div className="memo-ref-preview-header-actions">
          {memo && onOpenInSidePane && (
            <button
              type="button"
              className="memo-ref-preview-side-btn"
              disabled={disableOpenInEditor}
              onClick={() => onOpenInSidePane(memo)}
            >
              侧栏编辑
            </button>
          )}
          {memo && (
            <button
              type="button"
              className="memo-ref-preview-open-btn"
              disabled={disableOpenInEditor}
              onClick={() => onOpenInEditor(memo)}
            >
              打开编辑
            </button>
          )}
          <button
            type="button"
            className="memo-ref-preview-icon-btn"
            aria-label="关闭引用预览"
            title="关闭 (Esc)"
            onClick={onClose}
          >
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <line x1="18" y1="6" x2="6" y2="18" />
              <line x1="6" y1="6" x2="18" y2="18" />
            </svg>
          </button>
        </div>
      </div>

      {memo ? (
        <div className="memo-ref-preview-scroll">
          {(memo.folder || timeText || memo.tags.length > 0) && (
            <div className="memo-ref-preview-meta">
              {memo.folder && <span className="memo-ref-preview-folder">{memo.folder}</span>}
              {timeText && <span className="memo-ref-preview-time">{timeText}</span>}
              {memo.tags.length > 0 && (
                <div className="memo-ref-preview-tags">
                  {memo.tags.map((tag) => (
                    <span key={tag} className="memo-ref-preview-tag">#{tag}</span>
                  ))}
                </div>
              )}
            </div>
          )}
          <div className="memo-ref-preview-content">
            <MarkdownPreview
              title={title}
              body={detail}
              onChangeBody={onEditDetail ? (nextDetail) => onEditDetail(memo, nextDetail) : undefined}
              resolveMemoLink={resolveMemoLink}
              onOpenMemoLink={onOpenMemoLink}
            />
          </div>
        </div>
      ) : (
        <div className="memo-ref-preview-missing">
          <p className="memo-ref-preview-missing-title">找不到被引用的 Memo</p>
          <p className="memo-ref-preview-missing-desc">
            「{missingLabel || '该文章'}」可能已被删除，或尚未同步到当前设备。
          </p>
        </div>
      )}
    </aside>
  )
}
