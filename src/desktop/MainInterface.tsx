import { useEffect, useMemo, useRef, useState } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { formatMemo, generateMemoFilename } from '../shared/memo-format'
import { addSavedMemo, getSavedMemos, getSettings, updateSavedMemo } from '../shared/settings'
import type { SavedMemoEntry } from '../shared/types'
import { TodoInterface } from './TodoInterface'
import { PlanInterface } from './PlanInterface'
import { SettingsInterface } from './SettingsInterface'
import { DeleteConfirmation } from './DeleteConfirmation'
import { deleteMemoWithLocalFile } from './delete-memo'

type Section = 'Memo' | 'Todo' | 'Plan'
type MemoContextMenu = { path: string; x: number; y: number }

function dateLabel(value: string) {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  return `${date.getMonth() + 1}月${date.getDate()}日 ${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
}

function dayLabel(value: string) {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return '更早'
  const today = new Date()
  const day = new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime()
  const current = new Date(today.getFullYear(), today.getMonth(), today.getDate()).getTime()
  if (day === current) return '今天'
  if (day === current - 86400000) return '昨天'
  return `${date.getMonth() + 1}月${date.getDate()}日`
}

function memoTitle(body: string) {
  return body.split('\n')[0].trim().replace(/^[-*#\s]+/, '') || '无标题 Memo'
}

function editableTitle(body: string) {
  return body.split('\n')[0].trim().replace(/^[-*#\s]+/, '')
}

function memoDetail(body: string) {
  return body.split('\n').slice(1).join('\n')
}

function editMemoTitle(body: string, title: string) {
  const lines = body.split('\n')
  const prefix = lines[0].match(/^(\s*[-*#]\s*)/)?.[0] || ''
  lines[0] = prefix + title
  return lines.join('\n')
}

function editMemoDetail(body: string, detail: string) {
  return [body.split('\n')[0], detail].join('\n')
}

export function MainInterface() {
  const [section, setSection] = useState<Section>('Memo')
  const [showSettings, setShowSettings] = useState(false)
  const [memos, setMemos] = useState<SavedMemoEntry[]>([])
  const [selectedPath, setSelectedPath] = useState<string | null>(null)
  const [query, setQuery] = useState('')
  const [todoQuery, setTodoQuery] = useState('')
  const [planQuery, setPlanQuery] = useState('')
  const [message, setMessage] = useState('')
  const [confirmingDeletePath, setConfirmingDeletePath] = useState<string | null>(null)
  const [deletingMemoPath, setDeletingMemoPath] = useState<string | null>(null)
  const [memoContextMenu, setMemoContextMenu] = useState<MemoContextMenu | null>(null)
  const [sidebarWidth, setSidebarWidth] = useState(() => {
    try {
      const saved = Number(localStorage.getItem('memos_main_sidebar_width'))
      return Number.isFinite(saved) && saved >= 220 ? saved : 320
    } catch {
      return 320
    }
  })
  const saveQueue = useRef<Promise<unknown>>(Promise.resolve())
  const pendingDisk = useRef<SavedMemoEntry | null>(null)
  const diskTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const titleRef = useRef<HTMLInputElement>(null)
  const sidebarRef = useRef<HTMLElement>(null)
  const contextMenuRef = useRef<HTMLDivElement>(null)
  const contextMenuOriginRef = useRef<HTMLButtonElement | null>(null)
  const stopSidebarResize = useRef<(() => void) | null>(null)
  const focusNewMemo = useRef(false)

  useEffect(() => () => stopSidebarResize.current?.(), [])

  useEffect(() => {
    if (!focusNewMemo.current) return
    focusNewMemo.current = false
    titleRef.current?.focus()
  }, [selectedPath])

  const flushMarkdown = () => {
    if (diskTimer.current) clearTimeout(diskTimer.current)
    diskTimer.current = null
    const memo = pendingDisk.current
    pendingDisk.current = null
    if (!memo) return
    saveQueue.current = saveQueue.current.then(async () => {
      const settings = await getSettings()
      await invoke('save_local_memo', {
        dir: settings.localMemosDir,
        filename: memo.path,
        content: formatMemo(memo, new Date(memo.savedAt)),
        record: memo,
      })
    }).catch(() => flash('本地 Markdown 写入失败，请检查保存目录'))
  }

  useEffect(() => () => { flushMarkdown() }, [])

  useEffect(() => {
    let active = true
    const refresh = async () => {
      try {
        const entries = await getSavedMemos()
        if (active) setMemos(entries)
      } catch (error) {
        if (active) flash(error instanceof Error ? error.message : 'Memo 读取失败')
      }
    }
    void refresh()
    window.addEventListener('focus', refresh)
    window.addEventListener('storage', refresh)
    return () => {
      active = false
      window.removeEventListener('focus', refresh)
      window.removeEventListener('storage', refresh)
    }
  }, [])

  const filtered = useMemo(() => {
    const needle = query.trim().toLocaleLowerCase()
    return memos.filter((memo) => {
      if (!needle) return true
      return [memo.body, memo.sourceTitle]
        .some((value) => value?.toLocaleLowerCase().includes(needle))
    }).sort((a, b) => b.savedAt.localeCompare(a.savedAt))
  }, [memos, query])
  const selected = memos.find((memo) => memo.path === selectedPath) || filtered[0] || null
  const memoToDelete = memos.find((memo) => memo.path === confirmingDeletePath) || null

  useEffect(() => { setConfirmingDeletePath(null) }, [selected?.path])

  useEffect(() => {
    if (!memoContextMenu) return
    contextMenuRef.current?.querySelector('button')?.focus()
    const closeOnOutsideClick = (event: PointerEvent) => {
      if (!contextMenuRef.current?.contains(event.target as Node)) setMemoContextMenu(null)
    }
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      setMemoContextMenu(null)
      contextMenuOriginRef.current?.focus()
    }
    const closeOnScroll = () => setMemoContextMenu(null)
    document.addEventListener('pointerdown', closeOnOutsideClick)
    document.addEventListener('keydown', closeOnEscape)
    window.addEventListener('scroll', closeOnScroll, true)
    window.addEventListener('resize', closeOnScroll)
    return () => {
      document.removeEventListener('pointerdown', closeOnOutsideClick)
      document.removeEventListener('keydown', closeOnEscape)
      window.removeEventListener('scroll', closeOnScroll, true)
      window.removeEventListener('resize', closeOnScroll)
    }
  }, [memoContextMenu])

  const flash = (text: string) => {
    setMessage(text)
    window.setTimeout(() => setMessage(''), 2200)
  }

  const editMemo = (memo: SavedMemoEntry, body: string) => {
    const updated = { ...memo, body, updatedAt: new Date().toISOString() }
    setSelectedPath(memo.path)
    setMemos((entries) => entries.map((entry) => entry.path === memo.path ? updated : entry))
    saveQueue.current = saveQueue.current.then(() => updateSavedMemo(memo.path, { body })).catch(() => flash('自动保存失败'))
    if (pendingDisk.current?.path && pendingDisk.current.path !== memo.path) flushMarkdown()
    pendingDisk.current = updated
    if (diskTimer.current) clearTimeout(diskTimer.current)
    diskTimer.current = setTimeout(flushMarkdown, 500)
  }

  const createMemo = () => {
    flushMarkdown()
    const now = new Date()
    const path = generateMemoFilename(now).replace(/\.md$/, `-${Math.random().toString(36).slice(2, 8)}.md`)
    const entry: SavedMemoEntry = {
      id: path,
      path,
      body: '',
      tags: [],
      savedAt: now.toISOString(),
    }
    setQuery('')
    setMemos((entries) => [entry, ...entries])
    focusNewMemo.current = true
    setSelectedPath(path)
    saveQueue.current = saveQueue.current.then(async () => {
      await addSavedMemo(entry)
      const settings = await getSettings()
      await invoke('save_local_memo', {
        dir: settings.localMemosDir,
        filename: path,
        content: formatMemo(entry, now),
        record: entry,
      })
    }).catch(() => flash('新建 Memo 保存失败'))
  }

  const removeMemo = async (path: string) => {
    if (deletingMemoPath) return
    setDeletingMemoPath(path)
    try {
      flushMarkdown()
      await saveQueue.current
      const settings = await getSettings()
      await deleteMemoWithLocalFile(path, settings.localMemosDir)
      setMemos((entries) => entries.filter((memo) => memo.path !== path))
      setSelectedPath((current) => current === path ? null : current)
      setConfirmingDeletePath(null)
      flash('Memo 已删除')
    } catch {
      flash('删除 Memo 失败')
    } finally {
      setDeletingMemoPath(null)
    }
  }

  const openMemoContextMenu = (event: React.MouseEvent<HTMLButtonElement>, path: string) => {
    event.preventDefault()
    contextMenuOriginRef.current = event.currentTarget
    setMemoContextMenu({
      path,
      x: Math.max(8, Math.min(event.clientX, window.innerWidth - 176)),
      y: Math.max(8, Math.min(event.clientY, window.innerHeight - 48)),
    })
  }

  const startSidebarResize = (event: React.MouseEvent<HTMLDivElement>) => {
    if (event.button !== 0) return
    event.preventDefault()
    const startX = event.clientX
    const startWidth = sidebarRef.current?.getBoundingClientRect().width || sidebarWidth
    let nextWidth = startWidth
    const previousCursor = document.body.style.cursor
    const previousSelection = document.body.style.userSelect
    document.body.style.cursor = 'col-resize'
    document.body.style.userSelect = 'none'
    const onMove = (moveEvent: MouseEvent) => {
      nextWidth = Math.max(220, Math.min(startWidth + moveEvent.clientX - startX, window.innerWidth - 360))
      setSidebarWidth(nextWidth)
    }
    const stop = () => {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', stop)
      window.removeEventListener('blur', stop)
      document.body.style.cursor = previousCursor
      document.body.style.userSelect = previousSelection
      try { localStorage.setItem('memos_main_sidebar_width', String(nextWidth)) } catch { /* ignore */ }
      stopSidebarResize.current = null
    }
    stopSidebarResize.current?.()
    stopSidebarResize.current = stop
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', stop)
    window.addEventListener('blur', stop)
  }

  const resizeSidebarWithKey = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
    event.preventDefault()
    setSidebarWidth((width) => {
      const next = Math.max(220, Math.min(width + (event.key === 'ArrowRight' ? 16 : -16), window.innerWidth - 360))
      try { localStorage.setItem('memos_main_sidebar_width', String(next)) } catch { /* ignore */ }
      return next
    })
  }

  return (
    <div className="main-interface">
      <header className="main-topbar" onMouseDown={(event) => {
        if (event.button === 0 && event.target === event.currentTarget) void invoke('start_drag').catch(() => {})
      }}>
        <button type="button" className={`main-settings-trigger ${showSettings ? 'is-selected' : ''}`}
          title="设置" aria-label="设置" aria-pressed={showSettings} onClick={() => setShowSettings((current) => !current)}>
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M10.3 4.3a1.8 1.8 0 0 1 3.4 0 1.8 1.8 0 0 0 2.6 1.1 1.8 1.8 0 0 1 2.4 2.4 1.8 1.8 0 0 0 1.1 2.6 1.8 1.8 0 0 1 0 3.4 1.8 1.8 0 0 0-1.1 2.6 1.8 1.8 0 0 1-2.4 2.4 1.8 1.8 0 0 0-2.6 1.1 1.8 1.8 0 0 1-3.4 0 1.8 1.8 0 0 0-2.6-1.1 1.8 1.8 0 0 1-2.4-2.4 1.8 1.8 0 0 0-1.1-2.6 1.8 1.8 0 0 1 0-3.4 1.8 1.8 0 0 0 1.1-2.6 1.8 1.8 0 0 1 2.4-2.4 1.8 1.8 0 0 0 2.6-1.1Z" />
            <circle cx="12" cy="12" r="3" />
          </svg>
        </button>
        <nav className="main-section-switch" aria-label="主界面模块">
          {(['Memo', 'Todo', 'Plan'] as const).map((item) => (
            <button key={item} type="button" className={!showSettings && section === item ? 'is-selected' : ''}
              aria-current={!showSettings && section === item ? 'page' : undefined} onClick={() => { setSection(item); setShowSettings(false) }}>{item}</button>
          ))}
        </nav>
        {!showSettings && section === 'Memo' && <label className="main-search">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="m16.5 16.5 4 4"/></svg>
          <input type="search" value={query} onChange={(event) => { setQuery(event.target.value); setSelectedPath(null) }} placeholder="搜索 Memo" aria-label="搜索 Memo" />
        </label>}
        {!showSettings && section === 'Todo' && <label className="main-search">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="m16.5 16.5 4 4"/></svg>
          <input type="search" value={todoQuery} onChange={(event) => setTodoQuery(event.target.value)} placeholder="搜索 Todo" aria-label="搜索 Todo" />
        </label>}
        {!showSettings && section === 'Plan' && <label className="main-search">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="m16.5 16.5 4 4"/></svg>
          <input type="search" value={planQuery} onChange={(event) => setPlanQuery(event.target.value)} placeholder="搜索 Plan" aria-label="搜索 Plan" />
        </label>}
      </header>

      {showSettings ? <SettingsInterface onMessage={flash} /> : section === 'Memo' ? (
        <div className="main-workspace">
          <aside ref={sidebarRef} className="main-sidebar" style={{ width: sidebarWidth }}>
            <div className="main-sidebar-controls">
              <button className="main-create-button" type="button" onClick={createMemo}>
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M12 5H5a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-7"/><path d="m15 6 3-3 3 3-3 3-3-3Z"/><path d="m10 14 5-5"/></svg>
                <span>新建 Memo</span>
              </button>
            </div>
            <div className="main-memo-list">
              {filtered.length ? filtered.map((memo, index) => {
                const day = dayLabel(memo.savedAt)
                const previousDay = index ? dayLabel(filtered[index - 1].savedAt) : null
                const lines = memo.body.split('\n').filter((line) => line.trim())
                return <div key={memo.id || memo.path}>
                  {day !== previousDay && <div className="main-day-label">{day}</div>}
                  <button type="button" className={`main-memo-row ${selected?.path === memo.path ? 'is-selected' : ''} ${memoContextMenu?.path === memo.path ? 'has-context-menu' : ''}`}
                    onClick={() => { setMemoContextMenu(null); flushMarkdown(); setSelectedPath(memo.path) }}
                    onContextMenu={(event) => openMemoContextMenu(event, memo.path)}>
                    <span className="main-memo-row-heading"><strong>{memoTitle(memo.body)}</strong><time>{dateLabel(memo.savedAt)}</time></span>
                    <span>{lines.slice(1).join(' ') || lines[0] || ''}</span>
                  </button>
                </div>
              }) : <p className="main-list-empty">{query ? '没有找到符合条件的 Memo' : '还没有 Memo，点击上方按钮开始记录'}</p>}
            </div>
          </aside>
          <div className="main-sidebar-resize" role="separator" aria-label="调整侧边栏宽度" aria-orientation="vertical" tabIndex={0}
            onMouseDown={startSidebarResize} onKeyDown={resizeSidebarWithKey} />

          <main className="main-reading-pane">
            {selected ? <>
              <div className="main-reading-toolbar">
                <div className="main-reading-meta">
                  <input ref={titleRef} className="main-edit-title" aria-label="Memo 标题" placeholder="无标题 Memo" value={editableTitle(selected.body)} onChange={(event) => editMemo(selected, editMemoTitle(selected.body, event.target.value))} />
                  <time>{dateLabel(selected.savedAt)}</time>
                </div>
                <div className="main-reading-actions">
                  <button type="button" title="复制内容" aria-label="复制内容" onClick={async () => { await navigator.clipboard.writeText(selected.body); flash('已复制') }}>
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2"/></svg>
                  </button>
                  <button type="button" title="删除 Memo" aria-label="删除 Memo" aria-haspopup="dialog"
                    disabled={deletingMemoPath === selected.path} onClick={() => setConfirmingDeletePath(selected.path)}>
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M4 7h16M9 7V4h6v3m3 0-1 13H7L6 7"/><path d="M10 11v5m4-5v5"/></svg>
                  </button>
                </div>
              </div>
              <div className="main-reading-scroll">
                <article className="main-reading-content">
                  <textarea className="main-edit-body" aria-label="Memo 正文" value={memoDetail(selected.body)} onChange={(event) => editMemo(selected, editMemoDetail(selected.body, event.target.value))} />
                </article>
              </div>
            </> : <div className="main-reading-empty">选择一条 Memo 查看内容</div>}
          </main>
        </div>
      ) : section === 'Todo' ? <TodoInterface query={todoQuery} onMessage={flash} />
        : <PlanInterface query={planQuery} onMessage={flash} />}
      {section === 'Memo' && memoContextMenu && <div ref={contextMenuRef} className="main-memo-context-menu" role="menu"
        aria-label="Memo 操作" style={{ left: memoContextMenu.x, top: memoContextMenu.y }}>
        <button type="button" role="menuitem" onClick={() => {
          const path = memoContextMenu.path
          contextMenuOriginRef.current?.focus()
          setMemoContextMenu(null)
          setConfirmingDeletePath(path)
        }}>
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M4 7h16M9 7V4h6v3m3 0-1 13H7L6 7"/><path d="M10 11v5m4-5v5"/></svg>
          删除 Memo
        </button>
      </div>}
      {section === 'Memo' && memoToDelete && <DeleteConfirmation message="删除这条 Memo？"
        detail={`「${memoTitle(memoToDelete.body)}」及对应的本地 Markdown 文件将被删除，无法恢复。`}
        busy={deletingMemoPath === memoToDelete.path} onCancel={() => setConfirmingDeletePath(null)}
        onConfirm={() => { void removeMemo(memoToDelete.path) }} />}
      {message && <div className="main-toast" role="status">{message}</div>}
    </div>
  )
}
