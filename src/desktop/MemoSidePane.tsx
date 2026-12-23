import { useEffect, useMemo, useRef, useState } from 'react'
import { computeTextStatistics } from '../shared/markdown-render'
import { handleEditorKey } from '../editor/editor-shortcuts'
import {
  extractMemoBodyWithoutTitle,
  extractMemoTitle,
  formatMemoReferenceMarkdown,
} from '../shared/memo-references'
import type { SavedMemoEntry } from '../shared/types'
import { ChevronIcon } from './ChevronIcon'
import { MarkdownPreview, type MemoLinkResolution } from './MarkdownPreview'

export type SidePaneMode = 'edit' | 'preview'

export interface MemoSidePaneProps {
  memo: SavedMemoEntry | null
  mainMemo: SavedMemoEntry | null
  allMemos: SavedMemoEntry[]
  conflictedPaths: Set<string>
  mode: SidePaneMode
  width: number
  isConflicted: boolean
  disabled?: boolean
  focusTitleToken: number
  pickerOpen: boolean
  onPickerOpenChange: (open: boolean) => void
  onModeChange: (mode: SidePaneMode) => void
  onResizeStart: (event: React.MouseEvent<HTMLDivElement>) => void
  onResizeKeyDown: (event: React.KeyboardEvent<HTMLDivElement>) => void
  onEditBody: (memo: SavedMemoEntry, nextBody: string) => void
  onSelectMemo: (memo: SavedMemoEntry) => void
  onCreateNew: () => void
  onSwapWithMain: () => void
  onOpenInMain: (memo: SavedMemoEntry) => void
  onFlush: (path?: string) => void
  resolveMemoLink: (href: string) => MemoLinkResolution | null
  onOpenMemoLink: (href: string, label: string) => void
  onClose: () => void
}

function editableTitle(body: string) {
  return body.split('\n')[0].replace(/^\s*[-*#]+\s*/, '')
}

function editMemoTitle(body: string, title: string) {
  const lines = body.split('\n')
  const prefix = lines[0].match(/^(\s*[-*#]+\s*)/)?.[0] || ''
  lines[0] = prefix + title
  return lines.join('\n')
}

function editMemoDetail(body: string, detail: string) {
  return [body.split('\n')[0], detail].join('\n')
}

function formatTime(value?: string): string {
  if (!value) return ''
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return ''
  return `${date.getMonth() + 1}月${date.getDate()}日 ${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
}

export function MemoSidePane({
  memo,
  mainMemo,
  allMemos,
  conflictedPaths,
  mode,
  width,
  isConflicted,
  disabled = false,
  focusTitleToken,
  pickerOpen,
  onPickerOpenChange,
  onModeChange,
  onResizeStart,
  onResizeKeyDown,
  onEditBody,
  onSelectMemo,
  onCreateNew,
  onSwapWithMain,
  onOpenInMain,
  onFlush,
  resolveMemoLink,
  onOpenMemoLink,
  onClose,
}: MemoSidePaneProps) {
  const [pickerQuery, setPickerQuery] = useState('')
  const [inlineQuery, setInlineQuery] = useState('')
  const switcherWrapRef = useRef<HTMLDivElement>(null)
  const switcherBtnRef = useRef<HTMLButtonElement>(null)
  const pickerInputRef = useRef<HTMLInputElement>(null)
  const inlineInputRef = useRef<HTMLInputElement>(null)
  const titleInputRef = useRef<HTMLInputElement>(null)
  const bodyTextareaRef = useRef<HTMLTextAreaElement>(null)

  const effectiveMode: SidePaneMode = isConflicted ? 'preview' : mode
  const title = memo ? extractMemoTitle(memo.body) : ''
  const detail = memo ? extractMemoBodyWithoutTitle(memo.body) : ''
  const timeText = memo ? formatTime(memo.updatedAt || memo.savedAt) : ''

  const stats = useMemo(() => {
    if (!memo?.body) return { characters: 0, chineseChars: 0, englishWords: 0, paragraphs: 0, readingTimeMinutes: 0 }
    return computeTextStatistics(detail)
  }, [memo?.body, detail])

  const filterMemos = (needle: string) => {
    const q = needle.trim().toLowerCase()
    return allMemos
      .filter((entry) => !conflictedPaths.has(entry.path))
      .filter((entry) => {
        if (!q) return true
        const t = extractMemoTitle(entry.body).toLowerCase()
        const folder = (entry.folder || '').toLowerCase()
        return t.includes(q) || entry.body.toLowerCase().includes(q) || folder.includes(q)
      })
      .slice(0, 40)
  }

  const pickerCandidates = useMemo(() => filterMemos(pickerQuery), [allMemos, conflictedPaths, pickerQuery])
  const inlineCandidates = useMemo(() => filterMemos(inlineQuery), [allMemos, conflictedPaths, inlineQuery])

  useEffect(() => {
    if (!focusTitleToken || !memo || effectiveMode !== 'edit') return
    window.requestAnimationFrame(() => {
      titleInputRef.current?.focus()
    })
  }, [focusTitleToken, memo?.path, effectiveMode])

  useEffect(() => {
    if (!memo) {
      window.requestAnimationFrame(() => inlineInputRef.current?.focus())
    }
  }, [memo])

  useEffect(() => {
    if (!pickerOpen) {
      setPickerQuery('')
      return
    }
    window.requestAnimationFrame(() => pickerInputRef.current?.focus())
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target as Node | null
      if (target && switcherWrapRef.current?.contains(target)) return
      onPickerOpenChange(false)
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      event.stopPropagation()
      onPickerOpenChange(false)
      switcherBtnRef.current?.focus()
    }
    document.addEventListener('pointerdown', onPointerDown)
    document.addEventListener('keydown', onKeyDown, true)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown)
      document.removeEventListener('keydown', onKeyDown, true)
    }
  }, [pickerOpen, onPickerOpenChange])

  const handleInsertMainRef = () => {
    if (!memo || !mainMemo || mainMemo.path === memo.path || isConflicted || disabled) return
    const refText = formatMemoReferenceMarkdown(mainMemo)
    const el = bodyTextareaRef.current
    const currentDetail = detail
    if (el) {
      const start = el.selectionStart ?? currentDetail.length
      const end = el.selectionEnd ?? currentDetail.length
      const nextDetail = `${currentDetail.slice(0, start)}${refText}${currentDetail.slice(end)}`
      onEditBody(memo, editMemoDetail(memo.body, nextDetail))
      const nextPos = start + refText.length
      window.requestAnimationFrame(() => {
        if (!bodyTextareaRef.current) return
        bodyTextareaRef.current.focus()
        bodyTextareaRef.current.setSelectionRange(nextPos, nextPos)
      })
    } else {
      const sep = currentDetail && !currentDetail.endsWith('\n') ? '\n' : ''
      onEditBody(memo, editMemoDetail(memo.body, `${currentDetail}${sep}${refText}`))
    }
  }

  return (
    <aside
      className="memo-side-pane"
      style={{ width: `${width}px` }}
      role="complementary"
      aria-label={memo ? `右侧分屏文章：${title}` : '右侧分屏：选择或新建文章'}
    >
      <div
        className="memo-side-pane-resize"
        role="separator"
        aria-label="调整右侧分屏宽度"
        aria-orientation="vertical"
        tabIndex={0}
        onMouseDown={onResizeStart}
        onKeyDown={onResizeKeyDown}
      />

      <div className="memo-side-pane-header">
        <div className="memo-side-pane-switcher-wrap" ref={switcherWrapRef}>
          <button
            ref={switcherBtnRef}
            type="button"
            className={`memo-side-pane-switcher-btn ${pickerOpen ? 'is-open' : ''}`}
            disabled={disabled}
            aria-haspopup="listbox"
            aria-expanded={pickerOpen}
            aria-label="切换右侧文章"
            title="切换右侧显示的文章或新建"
            onClick={() => onPickerOpenChange(!pickerOpen)}
          >
            <span className="memo-side-pane-switcher-title">
              {memo ? title : '选择或新建文章'}
            </span>
            <ChevronIcon direction={pickerOpen ? 'up' : 'down'} />
          </button>

          {pickerOpen && (
            <div className="memo-side-pane-picker" role="dialog" aria-label="选择要在右侧打开的文章">
              <div className="memo-side-pane-picker-search">
                <input
                  ref={pickerInputRef}
                  type="text"
                  value={pickerQuery}
                  placeholder="搜索项目里的文章…"
                  aria-label="搜索右侧要打开的文章"
                  onChange={(event) => setPickerQuery(event.target.value)}
                />
              </div>
              <button
                type="button"
                className="memo-side-pane-picker-new"
                disabled={disabled}
                onClick={() => {
                  onPickerOpenChange(false)
                  onCreateNew()
                }}
              >
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <line x1="12" y1="5" x2="12" y2="19" />
                  <line x1="5" y1="12" x2="19" y2="12" />
                </svg>
                <span>新建文章</span>
              </button>
              <div className="memo-side-pane-picker-list" role="listbox" aria-label="项目文章列表">
                {pickerCandidates.length > 0 ? pickerCandidates.map((item) => {
                  const isMain = mainMemo?.path === item.path
                  const isCurrent = memo?.path === item.path
                  const itemTitle = extractMemoTitle(item.body)
                  return (
                    <button
                      key={item.path}
                      type="button"
                      role="option"
                      aria-selected={isCurrent}
                      disabled={isMain}
                      className={`memo-side-pane-picker-item ${isCurrent ? 'is-current' : ''} ${isMain ? 'is-main' : ''}`}
                      onClick={() => {
                        onPickerOpenChange(false)
                        onSelectMemo(item)
                      }}
                    >
                      <span className="memo-side-pane-picker-item-title">{itemTitle}</span>
                      <span className="memo-side-pane-picker-item-meta">
                        {isMain ? '主栏' : isCurrent ? '当前' : (item.folder || '')}
                      </span>
                    </button>
                  )
                }) : (
                  <p className="memo-side-pane-picker-empty">没有匹配的文章</p>
                )}
              </div>
            </div>
          )}
        </div>

        <div className="memo-side-pane-actions">
          <button
            type="button"
            className="memo-side-pane-icon-btn"
            disabled={disabled}
            aria-label="在右侧新建文章"
            title="在右侧新建文章 (⇧⌘N)"
            onClick={onCreateNew}
          >
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.85" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <line x1="12" y1="5" x2="12" y2="19" />
              <line x1="5" y1="12" x2="19" y2="12" />
            </svg>
          </button>

          {memo && (
            <>
              <button
                type="button"
                className={`memo-side-pane-icon-btn ${effectiveMode === 'edit' ? 'is-active' : ''}`}
                disabled={disabled || (effectiveMode === 'preview' && isConflicted)}
                aria-label={effectiveMode === 'preview' ? '切换右侧为编辑' : '切换右侧为预览'}
                title={effectiveMode === 'preview' ? '当前：预览模式（点击切换编辑）' : '当前：编辑模式（点击切换预览）'}
                aria-pressed={effectiveMode === 'edit'}
                onClick={() => onModeChange(effectiveMode === 'edit' ? 'preview' : 'edit')}
              >
                {effectiveMode === 'preview' ? (
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <path d="M12 20h9" />
                    <path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z" />
                  </svg>
                ) : (
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <path d="M2 12s3.5-6.5 10-6.5S22 12 22 12s-3.5 6.5-10 6.5S2 12 2 12Z" />
                    <circle cx="12" cy="12" r="3" />
                  </svg>
                )}
              </button>

              {effectiveMode === 'edit' && mainMemo && mainMemo.path !== memo.path && !isConflicted && (
                <button
                  type="button"
                  className="memo-side-pane-icon-btn"
                  disabled={disabled}
                  aria-label="插入左侧文章引用"
                  title={`插入「${extractMemoTitle(mainMemo.body)}」的引用链接`}
                  onClick={handleInsertMainRef}
                >
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <path d="M10 13a5 5 0 0 0 7.07 0l2.83-2.83a5 5 0 0 0-7.07-7.07L11 4.93" />
                    <path d="M14 11a5 5 0 0 0-7.07 0L4.1 13.83a5 5 0 1 0 7.07 7.07L13 19.07" />
                  </svg>
                </button>
              )}

              <button
                type="button"
                className="memo-side-pane-icon-btn"
                disabled={disabled || !mainMemo}
                aria-label="与左侧主栏互换文章"
                title="与左侧主栏互换文章"
                onClick={onSwapWithMain}
              >
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <polyline points="17 2 21 6 17 10" />
                  <path d="M3 6h18" />
                  <polyline points="7 22 3 18 7 14" />
                  <path d="M21 18H3" />
                </svg>
              </button>
            </>
          )}

          <button
            type="button"
            className="memo-side-pane-icon-btn"
            aria-label="关闭右侧分屏"
            title="关闭右侧分屏"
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
        <>
          {isConflicted && (
            <div className="memo-side-pane-conflict" role="status">
              <span>此文章存在待处理冲突，右侧仅支持只读预览</span>
              <button type="button" onClick={() => onOpenInMain(memo)}>
                在主栏处理
              </button>
            </div>
          )}

          <div className="memo-side-pane-meta">
            {memo.folder && <span className="memo-side-pane-folder">{memo.folder}</span>}
            {timeText && <span className="memo-side-pane-time">{timeText}</span>}
            <span className="memo-side-pane-status">
              {effectiveMode === 'edit' ? '编辑中 · 自动保存' : '预览'}
            </span>
          </div>

          {effectiveMode === 'edit' ? (
            <div className="memo-side-pane-editor">
              <input
                ref={titleInputRef}
                type="text"
                className="memo-side-pane-title"
                aria-label="右侧文章标题"
                placeholder="无标题 Memo"
                readOnly={disabled || isConflicted}
                value={editableTitle(memo.body)}
                onChange={(event) => onEditBody(memo, editMemoTitle(memo.body, event.target.value))}
                onBlur={() => onFlush(memo.path)}
                onKeyDown={(event) => {
                  if (event.nativeEvent.isComposing || event.keyCode === 229) return
                  if (event.key === 'Enter') {
                    event.preventDefault()
                    onFlush(memo.path)
                    bodyTextareaRef.current?.focus()
                  }
                }}
              />
              <textarea
                ref={bodyTextareaRef}
                className="memo-side-pane-textarea"
                aria-label="右侧文章正文"
                placeholder="开始记录想法，支持 Markdown…"
                readOnly={disabled || isConflicted}
                value={detail}
                onChange={(event) => onEditBody(memo, editMemoDetail(memo.body, event.target.value))}
                onBlur={() => onFlush(memo.path)}
                onKeyDown={(event) => {
                  if (event.nativeEvent.isComposing || event.keyCode === 229 || disabled || isConflicted) return
                  const textarea = event.currentTarget
                  const result = handleEditorKey(
                    event.key,
                    event.shiftKey,
                    event.metaKey,
                    event.ctrlKey,
                    detail,
                    textarea.selectionStart ?? 0,
                    textarea.selectionEnd ?? 0,
                  )
                  if (result.handled) {
                    event.preventDefault()
                    onEditBody(memo, editMemoDetail(memo.body, result.nextValue))
                    window.requestAnimationFrame(() => {
                      if (!bodyTextareaRef.current) return
                      bodyTextareaRef.current.setSelectionRange(result.nextStart, result.nextEnd)
                    })
                  }
                }}
              />
            </div>
          ) : (
            <div className="memo-side-pane-preview-scroll">
              <MarkdownPreview
                title={title}
                body={detail}
                onChangeBody={
                  !disabled && !isConflicted
                    ? (nextDetail) => onEditBody(memo, editMemoDetail(memo.body, nextDetail))
                    : undefined
                }
                resolveMemoLink={resolveMemoLink}
                onOpenMemoLink={onOpenMemoLink}
              />
            </div>
          )}

          <div className="memo-side-pane-footer">
            <span className="memo-side-pane-stats">
              {stats.characters} 字 · 约 {stats.readingTimeMinutes} 分钟
            </span>
            <button
              type="button"
              className="memo-side-pane-open-main"
              disabled={disabled}
              onClick={() => onOpenInMain(memo)}
            >
              在主栏打开
            </button>
          </div>
        </>
      ) : (
        <div className="memo-side-pane-empty">
          <div className="memo-side-pane-empty-head">
            <h3>在右侧并排打开</h3>
            <p>可新建一篇文章边读边写，或直接挑选项目里的已有文章对照查看与编辑。</p>
          </div>

          <button
            type="button"
            className="memo-side-pane-empty-new"
            disabled={disabled}
            onClick={onCreateNew}
          >
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <line x1="12" y1="5" x2="12" y2="19" />
              <line x1="5" y1="12" x2="19" y2="12" />
            </svg>
            <span>新建一篇文章</span>
          </button>

          <div className="memo-side-pane-empty-search">
            <input
              ref={inlineInputRef}
              type="text"
              value={inlineQuery}
              placeholder="搜索项目里的已有文章…"
              aria-label="搜索要在右侧打开的文章"
              onChange={(event) => setInlineQuery(event.target.value)}
            />
          </div>

          <div className="memo-side-pane-empty-list" role="listbox" aria-label="可打开的已有文章">
            {inlineCandidates.filter((item) => item.path !== mainMemo?.path).length > 0 ? (
              inlineCandidates
                .filter((item) => item.path !== mainMemo?.path)
                .map((item) => (
                  <button
                    key={item.path}
                    type="button"
                    role="option"
                    aria-selected={false}
                    className="memo-side-pane-empty-item"
                    onClick={() => onSelectMemo(item)}
                  >
                    <span className="memo-side-pane-empty-item-title">{extractMemoTitle(item.body)}</span>
                    <span className="memo-side-pane-empty-item-meta">
                      {item.folder ? `${item.folder} · ` : ''}{formatTime(item.updatedAt || item.savedAt)}
                    </span>
                  </button>
                ))
            ) : (
              <p className="memo-side-pane-picker-empty">没有其他可打开的文章</p>
            )}
          </div>
        </div>
      )}
    </aside>
  )
}
