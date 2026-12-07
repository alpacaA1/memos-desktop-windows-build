import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { handleEditorKey, scrollTextareaCaretIntoView } from '../editor/editor-shortcuts'
import { wrapSelection } from '../shared/markdown-render'
import {
  extractMemoBodyWithoutTitle,
  extractMemoTitle,
  formatMemoReferenceMarkdown,
} from '../shared/memo-references'
import { normalizeMemoFolderName } from '../shared/settings'
import type { SavedMemoEntry } from '../shared/types'
import { ChevronIcon } from '../desktop/ChevronIcon'
import { MarkdownPreview } from '../desktop/MarkdownPreview'

export interface SideMemoDraft {
  item: SavedMemoEntry
  base: SavedMemoEntry | null
  title: string
  detail: string
  folder: string
}

export interface MobileMemoSidePaneProps {
  memo: SavedMemoEntry | null
  draft: SideMemoDraft | null
  mainMemo: SavedMemoEntry | null
  allMemos: SavedMemoEntry[]
  conflictedKeys: Set<string>
  isConflicted: boolean
  mode: 'preview' | 'edit'
  busy: boolean
  pickerOpen: boolean
  onPickerOpenChange: (open: boolean) => void
  onSelectMemo: (memo: SavedMemoEntry) => void
  onCreateNew: () => void
  onStartEdit: () => void
  onCancelEdit: () => void
  onDraftChange: (next: SideMemoDraft) => void
  onSaveDraft: () => void
  onToggleTask: (taskIndex: number, checked: boolean) => void
  onSwapWithMain: () => void
  canSwapWithMain: boolean
  onOpenConflicts: () => void
  onOpenImage: (src: string, alt: string) => void
  resolveMemoLink: (href: string) => { exists: boolean; title: string }
  onOpenMemoLink: (href: string, label: string) => void
  onClose: () => void
}

function memoKey(memo: Pick<SavedMemoEntry, 'id' | 'path'>): string {
  return memo.id || memo.path
}

function formatFolderPath(folder?: string): string {
  if (!folder) return '未分类'
  const clean = normalizeMemoFolderName(folder)
  return clean ? clean.split('/').join(' / ') : '未分类'
}

function formatSideDateTime(iso?: string): string {
  if (!iso) return ''
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return iso.slice(0, 10)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

function countChars(text: string): number {
  return text.replace(/\s+/g, '').length
}

function syncTextareaHeight(el: HTMLTextAreaElement | null) {
  if (!el) return
  el.style.height = 'auto'
  el.style.height = `${Math.max(el.scrollHeight, 200)}px`
}

export function MobileMemoSidePane({
  memo,
  draft,
  mainMemo,
  allMemos,
  conflictedKeys,
  isConflicted,
  mode,
  busy,
  pickerOpen,
  onPickerOpenChange,
  onSelectMemo,
  onCreateNew,
  onStartEdit,
  onCancelEdit,
  onDraftChange,
  onSaveDraft,
  onToggleTask,
  onSwapWithMain,
  canSwapWithMain,
  onOpenConflicts,
  onOpenImage,
  resolveMemoLink,
  onOpenMemoLink,
  onClose,
}: MobileMemoSidePaneProps) {
  const [pickerQuery, setPickerQuery] = useState('')
  const [inlineQuery, setInlineQuery] = useState('')
  const switcherWrapRef = useRef<HTMLDivElement>(null)
  const pickerInputRef = useRef<HTMLInputElement>(null)
  const titleInputRef = useRef<HTMLInputElement>(null)
  const textareaRef = useRef<HTMLTextAreaElement>(null)

  const effectiveMode: 'preview' | 'edit' = isConflicted ? 'preview' : mode
  const isEditing = effectiveMode === 'edit' && Boolean(draft)
  const activeKey = draft ? memoKey(draft.item) : memo ? memoKey(memo) : ''
  const mainKey = mainMemo ? memoKey(mainMemo) : ''
  const headerTitle = isEditing && draft
    ? (draft.title.trim() || (draft.base ? extractMemoTitle(draft.base.body) : '新建并排 Memo'))
    : memo
      ? extractMemoTitle(memo.body)
      : '选择或新建文章'

  const filterMemos = (needle: string) => {
    const q = needle.trim().toLocaleLowerCase()
    return allMemos
      .filter((entry) => !conflictedKeys.has(memoKey(entry)) && !conflictedKeys.has(entry.path))
      .filter((entry) => {
        if (!q) return true
        const title = extractMemoTitle(entry.body).toLocaleLowerCase()
        const folder = (entry.folder || '').toLocaleLowerCase()
        return title.includes(q) || entry.body.toLocaleLowerCase().includes(q) || folder.includes(q)
      })
      .slice(0, 40)
  }

  const pickerCandidates = useMemo(
    () => filterMemos(pickerQuery),
    [allMemos, conflictedKeys, pickerQuery],
  )
  const inlineCandidates = useMemo(
    () => filterMemos(inlineQuery),
    [allMemos, conflictedKeys, inlineQuery],
  )

  useLayoutEffect(() => {
    if (isEditing) syncTextareaHeight(textareaRef.current)
  }, [isEditing, draft?.detail])

  useEffect(() => {
    if (!pickerOpen) {
      setPickerQuery('')
      return
    }
    requestAnimationFrame(() => pickerInputRef.current?.focus())
    const onPointerDown = (event: PointerEvent) => {
      if (!switcherWrapRef.current?.contains(event.target as Node)) {
        onPickerOpenChange(false)
      }
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        onPickerOpenChange(false)
      }
    }
    document.addEventListener('pointerdown', onPointerDown)
    document.addEventListener('keydown', onKeyDown, true)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown)
      document.removeEventListener('keydown', onKeyDown, true)
    }
  }, [pickerOpen, onPickerOpenChange])

  const applyFormat = (kind: 'task' | 'heading' | 'list' | 'bold' | 'code') => {
    if (!draft || busy) return
    const el = textareaRef.current
    const start = el?.selectionStart ?? draft.detail.length
    const end = el?.selectionEnd ?? draft.detail.length
    if (kind === 'bold' || kind === 'code') {
      const marker = kind === 'bold' ? '**' : '`'
      const placeholder = kind === 'bold' ? '加粗文字' : 'code'
      const wrapped = wrapSelection(draft.detail, start, end, marker, marker, placeholder)
      onDraftChange({ ...draft, detail: wrapped.nextText })
      requestAnimationFrame(() => {
        el?.focus()
        el?.setSelectionRange(wrapped.nextStart, wrapped.nextEnd)
      })
      return
    }
    const prefix = kind === 'task' ? '- [ ] ' : kind === 'heading' ? '## ' : '- '
    const before = draft.detail.slice(0, start)
    const after = draft.detail.slice(end)
    const needsNewline = before.length > 0 && !before.endsWith('\n')
    const insert = `${needsNewline ? '\n' : ''}${prefix}`
    const nextDetail = `${before}${insert}${after}`
    const nextCursor = start + insert.length
    onDraftChange({ ...draft, detail: nextDetail })
    requestAnimationFrame(() => {
      el?.focus()
      el?.setSelectionRange(nextCursor, nextCursor)
    })
  }

  const insertMainRef = () => {
    if (!mainMemo || busy || isConflicted) return
    if (activeKey && mainKey && activeKey === mainKey) return
    const refText = formatMemoReferenceMarkdown(mainMemo)
    if (!isEditing) {
      if (!memo) return
      const currentDetail = extractMemoBodyWithoutTitle(memo.body)
      const sep = currentDetail && !currentDetail.endsWith('\n') ? '\n' : ''
      onStartEdit()
      onDraftChange({
        item: structuredClone(memo),
        base: structuredClone(memo),
        title: extractMemoTitle(memo.body),
        detail: `${currentDetail}${sep}${refText}`,
        folder: memo.folder || '',
      })
      return
    }
    if (!draft) return
    const el = textareaRef.current
    const start = el?.selectionStart ?? draft.detail.length
    const end = el?.selectionEnd ?? draft.detail.length
    const nextDetail = `${draft.detail.slice(0, start)}${refText}${draft.detail.slice(end)}`
    const nextCursor = start + refText.length
    onDraftChange({ ...draft, detail: nextDetail })
    requestAnimationFrame(() => {
      textareaRef.current?.focus()
      textareaRef.current?.setSelectionRange(nextCursor, nextCursor)
    })
  }

  const canInsertMainRef = Boolean(mainMemo && (!activeKey || activeKey !== mainKey) && !isConflicted && (memo || draft))
  const canSaveSide = Boolean(draft && (draft.title.trim() || draft.detail.trim()))

  return (
    <aside
      className="mobile-side-pane"
      role="complementary"
      aria-label={memo ? `右侧并排文章：${headerTitle}` : '右侧并排：选择或新建文章'}
    >
      <header className="mobile-topbar mobile-side-topbar">
        <div className="mobile-side-switcher-wrap" ref={switcherWrapRef}>
          <button
            type="button"
            className={`mobile-side-switcher-btn ${pickerOpen ? 'is-open' : ''}`}
            disabled={busy}
            aria-haspopup="listbox"
            aria-expanded={pickerOpen}
            aria-label="切换右侧文章"
            onClick={() => onPickerOpenChange(!pickerOpen)}
          >
            <span className="mobile-side-switcher-title">{headerTitle}</span>
            <ChevronIcon direction={pickerOpen ? 'up' : 'down'} />
          </button>

          {pickerOpen && (
            <div className="mobile-side-picker" role="dialog" aria-label="选择要在右侧打开的文章">
              <input
                ref={pickerInputRef}
                type="search"
                className="mobile-side-picker-search"
                aria-label="搜索右侧要打开的文章"
                placeholder="搜索 Memo…"
                value={pickerQuery}
                onChange={(event) => setPickerQuery(event.target.value)}
              />
              <button
                type="button"
                className="mobile-side-picker-new"
                disabled={busy}
                onClick={() => {
                  onPickerOpenChange(false)
                  onCreateNew()
                }}
              >
                + 在右侧新建 Memo
              </button>
              <div className="mobile-side-picker-list" role="listbox" aria-label="可选文章列表">
                {pickerCandidates.length > 0 ? pickerCandidates.map((entry) => {
                  const key = memoKey(entry)
                  const isMain = Boolean(mainKey && key === mainKey)
                  const isCurrent = Boolean(activeKey && key === activeKey)
                  return (
                    <button
                      key={key}
                      type="button"
                      role="option"
                      aria-selected={isCurrent}
                      disabled={isMain}
                      className={`mobile-side-picker-item ${isCurrent ? 'is-current' : ''} ${isMain ? 'is-main' : ''}`}
                      onClick={() => {
                        onPickerOpenChange(false)
                        onSelectMemo(entry)
                      }}
                    >
                      <span className="mobile-side-picker-item-title">{extractMemoTitle(entry.body)}</span>
                      <span className="mobile-side-picker-item-meta">
                        {isMain ? '主栏' : isCurrent ? '当前' : formatFolderPath(entry.folder)}
                      </span>
                    </button>
                  )
                }) : (
                  <p className="mobile-side-picker-empty">没有匹配的 Memo</p>
                )}
              </div>
            </div>
          )}
        </div>

        <div className="mobile-topbar-actions">
          {isEditing ? (
            <>
              <button
                type="button"
                className="mobile-preview-toggle"
                disabled={busy}
                onClick={onCancelEdit}
              >
                取消
              </button>
              <button
                type="button"
                className="mobile-save"
                disabled={busy || !canSaveSide}
                onClick={onSaveDraft}
              >
                保存
              </button>
            </>
          ) : memo ? (
            <>
              <button
                type="button"
                className="mobile-preview-toggle"
                disabled={busy || isConflicted}
                aria-label="编辑右侧文章"
                onClick={onStartEdit}
              >
                编辑
              </button>
              <button
                type="button"
                className="mobile-icon-button"
                disabled={busy || !canSwapWithMain}
                aria-label="与左侧主篇互换"
                title="与左侧主篇互换"
                onClick={onSwapWithMain}
              >
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M7 16 3 12l4-4M3 12h18M17 8l4 4-4 4" />
                </svg>
              </button>
            </>
          ) : null}
          <button
            type="button"
            className="mobile-icon-button"
            disabled={busy}
            aria-label="关闭右侧并排"
            title="关闭右侧并排"
            onClick={onClose}
          >
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="m6 6 12 12M6 18 18 6" />
            </svg>
          </button>
        </div>
      </header>

      {isEditing && draft ? (
        <div
          className="mobile-side-editor-wrap"
          onKeyDown={(event) => {
            if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 's') {
              event.preventDefault()
              if (canSaveSide && !busy) onSaveDraft()
            }
          }}
        >
          <div className="mobile-scroll mobile-side-body mobile-editor">
            <div className="mobile-memo-meta-row">
              <span className="mobile-side-folder-chip">{formatFolderPath(draft.folder)}</span>
              <span className="mobile-editor-status">
                {draft.title.trim() || draft.detail.trim()
                  ? `副篇已暂存 · ${countChars(draft.title + draft.detail)} 字`
                  : '副篇编辑'}
              </span>
            </div>
            <input
              ref={titleInputRef}
              className="mobile-title-input"
              aria-label="右侧 Memo 标题"
              placeholder="标题"
              value={draft.title}
              disabled={busy}
              onChange={(event) => onDraftChange({ ...draft, title: event.target.value })}
            />
            <textarea
              ref={textareaRef}
              className="mobile-note-input mobile-memo-textarea mobile-autogrow"
              aria-label="右侧 Memo 正文"
              placeholder="边读左侧文章，边在这里记录…"
              value={draft.detail}
              disabled={busy}
              onChange={(event) => onDraftChange({ ...draft, detail: event.target.value })}
              onKeyDown={(event) => {
                const target = event.currentTarget
                const result = handleEditorKey(
                  event.key,
                  event.shiftKey,
                  event.metaKey,
                  event.ctrlKey,
                  draft.detail,
                  target.selectionStart,
                  target.selectionEnd,
                )
                if (result.handled) {
                  event.preventDefault()
                  onDraftChange({ ...draft, detail: result.nextValue })
                  requestAnimationFrame(() => {
                    const nextArea = textareaRef.current
                    if (!nextArea) return
                    nextArea.setSelectionRange(result.nextStart, result.nextEnd)
                    scrollTextareaCaretIntoView(nextArea)
                  })
                }
              }}
            />
          </div>
          <div className="mobile-md-accessory" role="toolbar" aria-label="右侧 Markdown 快捷格式">
            <div className="mobile-md-accessory-scroll">
              <button type="button" onPointerDown={(e) => e.preventDefault()} onClick={() => applyFormat('task')}>- [ ] 待办</button>
              <button type="button" onPointerDown={(e) => e.preventDefault()} onClick={() => applyFormat('heading')}>## 标题</button>
              <button type="button" onPointerDown={(e) => e.preventDefault()} onClick={() => applyFormat('list')}>- 列表</button>
              <button type="button" onPointerDown={(e) => e.preventDefault()} onClick={() => applyFormat('bold')}>**加粗**</button>
              <button type="button" onPointerDown={(e) => e.preventDefault()} onClick={() => applyFormat('code')}>`代码`</button>
              {canInsertMainRef && (
                <button type="button" className="is-accent" onPointerDown={(e) => e.preventDefault()} onClick={insertMainRef}>
                  ↗ 引用主篇
                </button>
              )}
            </div>
          </div>
        </div>
      ) : memo ? (
        <>
          <div className="mobile-scroll mobile-side-body mobile-detail mobile-memo-detail">
            {isConflicted && (
              <button type="button" className="mobile-notice" onClick={onOpenConflicts}>
                这篇 Memo 有不同版本，请先核对
              </button>
            )}
            <h1 className="memo-md-doc-title">{extractMemoTitle(memo.body)}</h1>
            <p className="mobile-memo-meta">
              {formatSideDateTime(memo.updatedAt || memo.savedAt)}
              {' · '}
              {formatFolderPath(memo.folder)}
              {' · '}
              {countChars(memo.body)} 字
            </p>
            <MarkdownPreview
              title=""
              body={extractMemoBodyWithoutTitle(memo.body)}
              onToggleTask={isConflicted ? undefined : onToggleTask}
              onOpenImage={onOpenImage}
              resolveMemoLink={resolveMemoLink}
              onOpenMemoLink={onOpenMemoLink}
            />
          </div>
          <footer className="mobile-side-footer">
            {canInsertMainRef ? (
              <button type="button" className="mobile-side-footer-action" disabled={busy} onClick={insertMainRef}>
                ↗ 引用左侧主篇
              </button>
            ) : <span />}
            <span className="mobile-side-footer-hint">{isConflicted ? '版本待核对 · 只读' : '右侧并排对照'}</span>
          </footer>
        </>
      ) : (
        <div className="mobile-scroll mobile-side-empty">
          <p className="mobile-side-empty-desc">选择一篇 Memo 并排对照，或直接新建一篇随手记。</p>
          <button type="button" className="mobile-primary mobile-side-empty-new" disabled={busy} onClick={onCreateNew}>
            + 在右侧新建 Memo
          </button>
          <input
            type="search"
            className="mobile-side-picker-search"
            aria-label="搜索要在右侧并排打开的文章"
            placeholder="搜索已有 Memo…"
            value={inlineQuery}
            onChange={(event) => setInlineQuery(event.target.value)}
          />
          <div className="mobile-side-empty-list" role="listbox" aria-label="可并排打开的 Memo">
            {inlineCandidates.length > 0 ? inlineCandidates.map((entry) => {
              const key = memoKey(entry)
              const isMain = Boolean(mainKey && key === mainKey)
              return (
                <button
                  key={key}
                  type="button"
                  role="option"
                  aria-selected={false}
                  disabled={isMain}
                  className={`mobile-side-picker-item ${isMain ? 'is-main' : ''}`}
                  onClick={() => onSelectMemo(entry)}
                >
                  <span className="mobile-side-picker-item-title">{extractMemoTitle(entry.body)}</span>
                  <span className="mobile-side-picker-item-meta">
                    {isMain ? '已在主栏' : formatFolderPath(entry.folder)}
                  </span>
                </button>
              )
            }) : (
              <p className="mobile-side-picker-empty">没有可并排打开的 Memo</p>
            )}
          </div>
        </div>
      )}
    </aside>
  )
}
