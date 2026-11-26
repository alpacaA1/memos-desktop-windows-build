import { useState, useEffect, useMemo, useRef } from 'react'
import { MemoEditor } from '../editor/MemoEditor'
import { ThemeToggle } from '../shared/ThemeToggle'
import floatingNoteIcon from '../assets/floating-note.svg'
import { formatMemo } from '../shared/memo-format'
import {
  getDefaultSettings,
  getSettings,
  getSavedMemos,
} from '../shared/settings'
import type {
  CaptureMode,
  ExtensionSettings,
  SavedMemoEntry,
} from '../shared/types'
import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { usesNativeRecordStore } from '../shared/storage-adapter'
import { DeleteConfirmation } from './DeleteConfirmation'
import { deleteMemoWithLocalFile } from './delete-memo'

async function tauriInvoke(cmd: string, args?: Record<string, unknown>) {
  try {
    return await invoke(cmd, args)
  } catch (err) {
    console.warn(`tauriInvoke [${cmd}] error:`, err)
    return null
  }
}

function formatMemoDate(isoDate: string): string {
  try {
    const d = new Date(isoDate)
    const month = String(d.getMonth() + 1).padStart(2, '0')
    const day = String(d.getDate()).padStart(2, '0')
    const hour = String(d.getHours()).padStart(2, '0')
    const minute = String(d.getMinutes()).padStart(2, '0')
    return `${month}-${day} ${hour}:${minute}`
  } catch {
    return isoDate
  }
}

export function DesktopApp() {
  const [expanded, setExpanded] = useState(true)
  const autostartInitialized = useRef(false)
  const [captureMode, setCaptureMode] = useState<CaptureMode>('memo')
  useEffect(() => {
    if (!usesNativeRecordStore()) return
    let disposed = false
    let unlisten: (() => void) | undefined
    void listen<CaptureMode>('memos_capture_shortcut', (event) => {
      if (event.payload !== 'memo' && event.payload !== 'todo') return
      setCaptureMode(event.payload); setExpanded(true); setShowHistory(false)
      void invoke('set_panel_state', { expanded: true }).then(() => {
        requestAnimationFrame(() => document.querySelector<HTMLTextAreaElement>('.memo-editor textarea, .todo-input, textarea')?.focus())
      }).catch(() => setStatusMessage({ type: 'error', text: '浮窗展开失败，请重新打开' }))
    }).then((stop) => { if (disposed) stop(); else unlisten = stop }).catch(() => setStatusMessage({ type: 'error', text: '全局快捷键监听失败，请重启应用' }))
    return () => { disposed = true; unlisten?.() }
  }, [])
  const [savedMemos, setSavedMemos] = useState<SavedMemoEntry[]>([])
  const [memoToDelete, setMemoToDelete] = useState<SavedMemoEntry | null>(null)
  const [deletingMemoPath, setDeletingMemoPath] = useState<string | null>(null)
  const [showHistory, setShowHistory] = useState(false)
  const [historySearchQuery, setHistorySearchQuery] = useState('')
  const [selectedTag, setSelectedTag] = useState<string | null>(null)
  const [isAlwaysOnTop, setIsAlwaysOnTop] = useState<boolean>(() => {
    try {
      return localStorage.getItem('memos_always_on_top') !== 'false'
    } catch {
      return true
    }
  })
  const [settings, setSettingsState] = useState<ExtensionSettings>(getDefaultSettings)
  const [statusMessage, setStatusMessage] = useState<{
    type: 'success' | 'error'
    text: string
  } | null>(null)
  useEffect(() => {
    getSettings().then(setSettingsState)
    getSavedMemos().then(setSavedMemos).catch((error) => setStatusMessage({ type: 'error', text: error instanceof Error ? error.message : 'Memo 读取失败' }))
    void tauriInvoke('set_always_on_top', { alwaysOnTop: isAlwaysOnTop })
  }, [])

  useEffect(() => {
    void invoke<boolean>('is_autostart_launch').then(async (autostart) => {
      if (!autostart || autostartInitialized.current) return
      autostartInitialized.current = true
      setExpanded(false)
      try {
        await invoke('set_panel_state', { expanded: false })
      } finally {
        await invoke('show_autostart_bubble')
      }
    }).catch((error) => console.warn('无法初始化登录启动浮窗:', error))
  }, [])

  useEffect(() => {
    const refresh = () => {
      void getSettings().then(setSettingsState)
      setIsAlwaysOnTop(localStorage.getItem('memos_always_on_top') !== 'false')
    }
    window.addEventListener('focus', refresh)
    window.addEventListener('storage', refresh)
    return () => {
      window.removeEventListener('focus', refresh)
      window.removeEventListener('storage', refresh)
    }
  }, [])

  // 监听 Escape 键自动收起 / 关闭抽屉
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (showHistory) {
          setShowHistory(false)
        } else if (expanded) {
          handleToggleExpand(false)
        }
      }
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [expanded, showHistory])

  // 监听失焦自动收起/隐藏
  useEffect(() => {
    const handleBlur = () => {
      const behavior = settings.blurBehavior ?? 'none'
      if (behavior === 'collapse' && expanded) {
        void handleToggleExpand(false)
      } else if (behavior === 'hide') {
        void handleHideToTray()
      }
    }
    window.addEventListener('blur', handleBlur)
    return () => window.removeEventListener('blur', handleBlur)
  }, [expanded, settings.blurBehavior])

  const handleToggleExpand = async (nextExpanded: boolean) => {
    setExpanded(nextExpanded)
    setShowHistory(false)
    await tauriInvoke('set_panel_state', { expanded: nextExpanded })
  }

  const handleToggleAlwaysOnTop = async () => {
    const next = !isAlwaysOnTop
    setIsAlwaysOnTop(next)
    try {
      localStorage.setItem('memos_always_on_top', String(next))
    } catch {
      // ignore
    }
    await tauriInvoke('set_always_on_top', { alwaysOnTop: next })
    setStatusMessage({
      type: 'success',
      text: next ? '✓ 已开启永远浮在最顶端' : '✓ 已取消置顶（正常窗口）',
    })
    setTimeout(() => setStatusMessage(null), 2000)
  }


  const handleHideToTray = async () => {
    await tauriInvoke('hide_window')
  }

  const handleSaved = async (entry: SavedMemoEntry) => {
    // 1. 同步刷新前端缓存列表
    setSavedMemos((prev) => [entry, ...prev.filter((m) => m.id !== entry.id && m.path !== entry.path)])

    // 2. 写入本地 Markdown 文件
    const content = formatMemo(
      {
        body: entry.body,
        tags: entry.tags,
        folder: entry.folder,
        sourceTitle: entry.sourceTitle,
        sourceUrl: entry.sourceUrl,
      },
      new Date(entry.savedAt),
    )

    const savedLocalPath = await tauriInvoke('save_local_memo', {
      dir: settings.localMemosDir,
      filename: entry.path,
      content,
      record: entry,
    })

    setStatusMessage(savedLocalPath
      ? { type: 'success', text: '✓ Memo 已保存到本地 Markdown' }
      : { type: 'error', text: 'Memo 已保留在记录中，Markdown 写入失败' })
    setTimeout(() => setStatusMessage(null), 2500)
  }

  const handleTodoSaved = () => {
    setStatusMessage({ type: 'success', text: '✓ Todo 已添加到今天' })
    setTimeout(() => setStatusMessage(null), 2000)
  }

  const handleError = (error: string) => {
    setStatusMessage({ type: 'error', text: error })
    setTimeout(() => setStatusMessage(null), 4000)
  }

  const handleDeleteMemoItem = async (memo: SavedMemoEntry) => {
    if (deletingMemoPath) return
    setDeletingMemoPath(memo.path)
    try {
      await deleteMemoWithLocalFile(memo.path, settings.localMemosDir)
      setSavedMemos((prev) => prev.filter((m) => m.path !== memo.path))
      setMemoToDelete(null)
      setStatusMessage({ type: 'success', text: '✓ Memo 和本地文件已删除' })
      setTimeout(() => setStatusMessage(null), 1500)
    } catch {
      setStatusMessage({ type: 'error', text: '删除失败，请检查本地保存目录' })
      setTimeout(() => setStatusMessage(null), 2500)
    } finally {
      setDeletingMemoPath(null)
    }
  }

  const handleCopyMemo = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text)
      setStatusMessage({ type: 'success', text: '✓ 已复制到剪贴板' })
      setTimeout(() => setStatusMessage(null), 1500)
    } catch {
      setStatusMessage({ type: 'error', text: '复制失败' })
      setTimeout(() => setStatusMessage(null), 1500)
    }
  }

  // 提取所有标签
  const allTags = useMemo(() => {
    const tagSet = new Set<string>()
    for (const memo of savedMemos) {
      if (Array.isArray(memo.tags)) {
        for (const t of memo.tags) {
          if (t.trim()) tagSet.add(t.trim())
        }
      }
    }
    return Array.from(tagSet)
  }, [savedMemos])

  // 过滤后的 Memo 列表
  const filteredMemos = useMemo(() => {
    const query = historySearchQuery.trim().toLowerCase()
    return savedMemos.filter((memo) => {
      const matchTag = !selectedTag || (memo.tags && memo.tags.includes(selectedTag))
      if (!matchTag) return false
      if (!query) return true
      return (
        memo.body.toLowerCase().includes(query) ||
        (memo.sourceTitle && memo.sourceTitle.toLowerCase().includes(query)) ||
        (memo.tags && memo.tags.some((t) => t.toLowerCase().includes(query)))
      )
    })
  }, [savedMemos, historySearchQuery, selectedTag])

  const [isDraggingBubble, setIsDraggingBubble] = useState(false)
  const ignoreBubbleClickRef = useRef(false)

  const handleBubbleMouseDown = (e: React.MouseEvent) => {
    if (e.button !== 0) return
    ignoreBubbleClickRef.current = false
    const startX = e.screenX
    const startY = e.screenY
    let dragged = false

    const handleMouseMove = (me: MouseEvent) => {
      const dx = me.screenX - startX
      const dy = me.screenY - startY

      if (!dragged && Math.hypot(dx, dy) > 4) {
        dragged = true
        ignoreBubbleClickRef.current = true
        setIsDraggingBubble(true)
        cleanup()
        void tauriInvoke('start_drag')
        setTimeout(() => setIsDraggingBubble(false), 200)
      }
    }

    const handleMouseUp = () => {
      cleanup()
      setTimeout(() => setIsDraggingBubble(false), 100)
    }

    const cleanup = () => {
      window.removeEventListener('mousemove', handleMouseMove)
      window.removeEventListener('mouseup', handleMouseUp)
    }

    window.addEventListener('mousemove', handleMouseMove)
    window.addEventListener('mouseup', handleMouseUp)
  }

  const handleHeaderMouseDown = (e: React.MouseEvent) => {
    const target = e.target as HTMLElement
    if (
      target.closest('button') ||
      target.closest('input') ||
      target.closest('textarea') ||
      target.closest('.theme-toggle-btn')
    ) {
      return
    }
    void tauriInvoke('start_drag')
  }

  // ─── 折叠态：圆形小气泡 ───
  if (!expanded) {
    return (
      <div
        className={`desktop-bubble-container ${isDraggingBubble ? 'is-dragging' : ''}`}
        onMouseDown={handleBubbleMouseDown}
        title="按住拖拽移动位置，单击展开 Memos"
      >
        <button
          className="desktop-bubble-btn"
          type="button"
          onClick={(e) => {
            if (ignoreBubbleClickRef.current && e.detail !== 0) {
              e.preventDefault()
              e.stopPropagation()
              return
            }
            void handleToggleExpand(true)
          }}
          aria-label="展开 Memos"
        >
          <img src={floatingNoteIcon} alt="" aria-hidden="true" draggable={false} />
        </button>
      </div>
    )
  }

  // ─── 展开态：完整卡片面板 ───
  return (
    <div className="desktop-panel-card">
      {/* 头部拖拽区：拖拽移动位置 */}
      <div
        className="desktop-header-drag"
        data-tauri-drag-region
        onMouseDown={handleHeaderMouseDown}
        title="按住拖拽移动位置"
      >
        <div className="desktop-header-left">
          <div className="capture-mode-tabs is-header" role="tablist">
            <button
              className={captureMode === 'memo' ? 'is-active' : ''}
              type="button"
              onClick={() => setCaptureMode('memo')}
            >
              Memo
            </button>
            <button
              className={captureMode === 'todo' ? 'is-active' : ''}
              type="button"
              onClick={() => setCaptureMode('todo')}
            >
              Todo
            </button>
          </div>
        </div>

        <div className="desktop-header-right">
          <button
            className="desktop-icon-btn"
            title="打开主界面"
            aria-label="打开主界面"
            type="button"
            onClick={() => { void tauriInvoke('open_main_interface') }}
          >
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <rect x="3" y="4" width="18" height="16" rx="2" />
              <path d="M3 9h18" />
            </svg>
          </button>
          <button
            className={`desktop-icon-btn is-pin ${isAlwaysOnTop ? 'is-active' : ''}`}
            title={isAlwaysOnTop ? '取消浮在最顶端 (当前: 置顶中)' : '开启浮在最顶端 (当前: 正常窗口)'}
            type="button"
            onClick={handleToggleAlwaysOnTop}
            aria-label="切换置顶状态"
            aria-pressed={isAlwaysOnTop}
          >
            <svg width="15" height="15" viewBox="0 0 24 24" fill={isAlwaysOnTop ? 'currentColor' : 'none'} stroke="currentColor" strokeWidth="2">
              <path strokeLinecap="round" strokeLinejoin="round" d="M16 12V4h1V2H7v2h1v8l-2 2v2h5.2v6l.8.8.8-.8v-6H18v-2l-2-2z" />
            </svg>
          </button>
          <ThemeToggle className="desktop-icon-btn" />
        </div>
      </div>

      {statusMessage && (
        <div className={`status-message is-${statusMessage.type}`}>
          {statusMessage.text}
        </div>
      )}

      {/* 主工作区 */}
      <div className="desktop-body-container">
        <MemoEditor
          mode={captureMode}
          persistDraft
          onSaved={handleSaved}
          onTodoSaved={handleTodoSaved}
          onError={handleError}
        />
      </div>

      {/* 历史记录与即时搜索抽屉 (Search & History Drawer) */}
      {showHistory && (
        <div className="desktop-history-drawer">
          <div className="desktop-history-header">
            <div className="desktop-search-input-wrapper">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                <circle cx="11" cy="11" r="8" />
                <path strokeLinecap="round" d="m21 21-4.35-4.35" />
              </svg>
              <input
                className="desktop-search-input"
                type="text"
                placeholder="搜索历史 Memo 与标签…"
                value={historySearchQuery}
                autoFocus
                onChange={(e) => setHistorySearchQuery(e.target.value)}
              />
              {historySearchQuery && (
                <button
                  className="desktop-icon-btn"
                  style={{ width: '20px', height: '20px' }}
                  type="button"
                  onClick={() => setHistorySearchQuery('')}
                >
                  ✕
                </button>
              )}
            </div>
            <button
              className="desktop-icon-btn"
              type="button"
              title="关闭历史抽屉 (Esc)"
              onClick={() => setShowHistory(false)}
            >
              ✕
            </button>
          </div>

          {/* 标签栏筛选 */}
          {allTags.length > 0 && (
            <div className="desktop-tag-bar">
              <button
                type="button"
                className={`desktop-tag-chip ${selectedTag === null ? 'is-active' : ''}`}
                onClick={() => setSelectedTag(null)}
              >
                全部
              </button>
              {allTags.map((tag) => (
                <button
                  key={tag}
                  type="button"
                  className={`desktop-tag-chip ${selectedTag === tag ? 'is-active' : ''}`}
                  onClick={() => setSelectedTag(selectedTag === tag ? null : tag)}
                >
                  #{tag}
                </button>
              ))}
            </div>
          )}

          {/* 历史列表内容 */}
          <div className="desktop-history-body">
            {filteredMemos.length > 0 ? (
              filteredMemos.map((memo) => (
                <div key={memo.id ?? memo.path} className="desktop-history-item">
                  <div className="desktop-history-meta">
                    <span>{formatMemoDate(memo.savedAt)}</span>
                    <div style={{ display: 'flex', gap: '4px' }}>
                      <button
                        className="desktop-icon-btn"
                        style={{ width: '22px', height: '22px' }}
                        type="button"
                        title="复制内容"
                        onClick={() => handleCopyMemo(memo.body)}
                      >
                        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                          <rect width="13" height="13" x="9" y="9" rx="2" ry="2" />
                          <path strokeLinecap="round" strokeLinejoin="round" d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
                        </svg>
                      </button>
                      <button
                        className="desktop-icon-btn"
                        style={{ width: '22px', height: '22px' }}
                        type="button"
                        title="删除"
                        onClick={() => setMemoToDelete(memo)}
                      >
                        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                          <path strokeLinecap="round" strokeLinejoin="round" d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16" />
                        </svg>
                      </button>
                    </div>
                  </div>
                  <div className="desktop-history-text">{memo.body}</div>
                  {memo.tags && memo.tags.length > 0 && (
                    <div className="desktop-history-tags">
                      {memo.tags.map((t) => (
                        <span key={t} className="desktop-history-tag">
                          #{t}
                        </span>
                      ))}
                    </div>
                  )}
                  {memo.sourceTitle && (
                    <div className="desktop-history-footer">
                      <span className="desktop-history-source" title={memo.sourceTitle}>
                        来源: {memo.sourceTitle}
                      </span>
                    </div>
                  )}
                </div>
              ))
            ) : (
              <div className="desktop-history-empty">
                {historySearchQuery || selectedTag ? '未找到符合条件的 Memo' : '暂无历史保存记录'}
              </div>
            )}
          </div>
        </div>
      )}

      {memoToDelete && <DeleteConfirmation message="删除这条 Memo？"
        detail="这条记录及对应的本地 Markdown 文件将被删除，无法恢复。"
        busy={deletingMemoPath === memoToDelete.path} onCancel={() => setMemoToDelete(null)}
        onConfirm={() => { void handleDeleteMemoItem(memoToDelete) }} />}

    </div>
  )
}
