import { useEffect, useMemo, useRef, useState } from 'react'
import type { CSSProperties, DragEvent, KeyboardEvent, MouseEvent } from 'react'
import { addTodoItem, deleteTodoItem, getTodoItems, getTodoVisibleWeekdays, reorderTodoItems, rescheduleTodoItems, saveTodoVisibleWeekdays, TODO_WEEKDAYS, updateTodoItem } from '../shared/settings'
import { isWindowsDesktop } from '../shared/platform'
import type { TodoItem } from '../shared/types'
import { DatePicker } from './DatePicker'
import { DeleteConfirmation } from './DeleteConfirmation'
import { ChevronIcon } from './ChevronIcon'
import { renderSearchHighlight } from './search-highlight'

interface TodoInterfaceProps {
  onBusyChange?: (busy: boolean) => void
  query: string
  initialTodoId?: string | null
  onOpenPlan?: (id: string) => void
  onMessage: (message: string) => void
}

function dateKey(date: Date): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
}

function fromDateKey(key: string): Date {
  const [year, month, day] = key.split('-').map(Number)
  return new Date(year, month - 1, day)
}

function shiftDate(key: string, days: number): string {
  const date = fromDateKey(key)
  date.setDate(date.getDate() + days)
  return dateKey(date)
}

function weekStartFor(key: string): string {
  const weekday = fromDateKey(key).getDay()
  return shiftDate(key, -(weekday === 0 ? 6 : weekday - 1))
}

function shortDate(key: string): string {
  const date = fromDateKey(key)
  return `${date.getMonth() + 1}月${date.getDate()}日`
}

const weekdays = ['周日', '周一', '周二', '周三', '周四', '周五', '周六']

interface TodoEditorState {
  itemId: string | null
  text: string
  date: string
  completed: boolean
}

function TodoRow({ item, highlightQuery, isDragging, hasContextMenu, onEdit, onContextMenu, onDragStart, onDragEnd, onDragOver, onDrop, onOpenPlan, selecting, selected, busy, onSelect }: {
  selecting?: boolean
  selected?: boolean
  busy?: boolean
  onSelect?: () => void
  item: TodoItem
  highlightQuery?: string
  onOpenPlan?: (id: string) => void
  isDragging?: boolean
  hasContextMenu: boolean
  onEdit: (item: TodoItem) => void
  onContextMenu: (event: MouseEvent<HTMLDivElement>, item: TodoItem) => void
  onDragStart: (event: DragEvent<HTMLElement>, item: TodoItem) => void
  onDragEnd: () => void
  onDragOver?: (event: DragEvent<HTMLElement>, item: TodoItem) => void
  onDrop?: (event: DragEvent<HTMLElement>, item: TodoItem) => void
}) {
  return <div
    className={`todo-task ${item.completed ? 'is-complete' : ''} ${isDragging ? 'is-dragging' : ''} ${hasContextMenu ? 'has-context-menu' : ''}`}
    draggable={!selecting && !busy}
    onContextMenu={(event) => { if (selecting || busy) event.preventDefault(); else onContextMenu(event, item) }}
    onDragStart={(event) => onDragStart(event, item)}
    onDragEnd={onDragEnd}
    onDragOver={(event) => onDragOver?.(event, item)}
    onDrop={(event) => onDrop?.(event, item)}
  >
    {selecting && <input type="checkbox" className="batch-checkbox" aria-label={`选择 Todo：${item.text}`} checked={!!selected} disabled={busy} onChange={onSelect} />}
    <button type="button" disabled={busy} draggable={!selecting && !busy} className="todo-task-text" title={selecting ? '选择任务' : '拖动到其他日期，点击编辑'} aria-label={`编辑 ${item.text}`}
      onClick={() => onEdit(item)}>{highlightQuery ? renderSearchHighlight(item.text, highlightQuery) : item.text}</button>
    {!selecting && item.planId && onOpenPlan && <button type="button" className="todo-plan-link" aria-label={`查看 ${item.text} 的关联 Plan`} title="查看关联 Plan" onClick={() => onOpenPlan(item.planId!)}>↗ Plan</button>}
  </div>
}

export function TodoInterface({ query, onMessage, initialTodoId, onOpenPlan, onBusyChange }: TodoInterfaceProps) {
  const [selecting, setSelecting] = useState(false)
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set())
  const [batchBusy, setBatchBusy] = useState(false)
  const batchBusyRef = useRef(false)
  const [batchDate, setBatchDate] = useState<string>()
  const openedTarget = useRef(false)
  const [overdueOpen, setOverdueOpen] = useState(false)
  const [items, setItems] = useState<TodoItem[]>([])
  const [today, setToday] = useState(() => dateKey(new Date()))
  const [weekStart, setWeekStart] = useState(() => weekStartFor(today))

  useEffect(() => {
    let timer: number | null = null

    const checkDate = () => {
      const currentToday = dateKey(new Date())
      setToday((prevToday) => {
        if (currentToday !== prevToday) {
          setWeekStart((prevWeekStart) => (prevWeekStart === weekStartFor(prevToday) ? weekStartFor(currentToday) : prevWeekStart))
          return currentToday
        }
        return prevToday
      })
      scheduleNext()
    }

    const scheduleNext = () => {
      if (timer) clearTimeout(timer)
      const now = new Date()
      const nextMidnight = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 0, 0, 1)
      const delay = Math.max(1000, nextMidnight.getTime() - now.getTime())
      timer = window.setTimeout(checkDate, delay)
    }

    scheduleNext()

    const onWakeOrFocus = () => {
      checkDate()
    }

    window.addEventListener('focus', onWakeOrFocus)
    document.addEventListener('visibilitychange', onWakeOrFocus)
    const interval = window.setInterval(checkDate, 60000)

    return () => {
      if (timer) clearTimeout(timer)
      window.clearInterval(interval)
      window.removeEventListener('focus', onWakeOrFocus)
      document.removeEventListener('visibilitychange', onWakeOrFocus)
    }
  }, [])
  const isWindows = isWindowsDesktop()
  const [visibleWeekdays, setVisibleWeekdays] = useState<number[]>([...TODO_WEEKDAYS])
  const savedWeekdaysRef = useRef<number[]>([...TODO_WEEKDAYS])
  const weekdaySaveQueue = useRef<Promise<unknown>>(Promise.resolve())
  const [weekdayPickerOpen, setWeekdayPickerOpen] = useState(false)
  const weekdayPickerRef = useRef<HTMLDivElement>(null)
  const weekdayTriggerRef = useRef<HTMLButtonElement>(null)
  const weekdaysReadRevision = useRef(0)
  const [showHiddenDays, setShowHiddenDays] = useState(false)
  const [revealedTargetDate, setRevealedTargetDate] = useState<string | null>(null)
  const [editor, setEditor] = useState<TodoEditorState | null>(null)
  const [calendarOpen, setCalendarOpen] = useState(false)
  const [dropTarget, setDropTarget] = useState<string | null>(null)
  const editorRef = useRef<HTMLDivElement>(null)
  const editorTextRef = useRef<HTMLTextAreaElement>(null)
  const [draggedId, setDraggedId] = useState<string | null>(null)
  const [contextMenu, setContextMenu] = useState<{ itemId: string; x: number; y: number } | null>(null)
  const [confirmingDeleteId, setConfirmingDeleteId] = useState<string | null>(null)
  const [deletingId, setDeletingId] = useState<string | null>(null)
  const draggedIdRef = useRef<string | null>(null)
  const contextMenuRef = useRef<HTMLDivElement>(null)
  const contextMenuOriginRef = useRef<HTMLButtonElement | null>(null)
  const hoverTimerRef = useRef<number | null>(null)
  const saveQueue = useRef<Promise<unknown>>(Promise.resolve())

  useEffect(() => {
    let active = true
    const refresh = async (resetTemporary = false) => {
      const revision = ++weekdaysReadRevision.current
      try {
        const days = await getTodoVisibleWeekdays()
        if (active && revision === weekdaysReadRevision.current) {
          savedWeekdaysRef.current = days
          setVisibleWeekdays(days)
          if (resetTemporary) {
            setShowHiddenDays(false)
            setRevealedTargetDate(null)
          }
        }
      } catch {
        if (active && revision === weekdaysReadRevision.current) {
          onMessage('Todo 展示设置读取失败，请重新打开页面')
        }
      }
    }
    const onFocusOrStorage = () => { void refresh(false) }
    const onViewChanged = () => { void refresh(true) }
    void refresh(false)
    window.addEventListener('focus', onFocusOrStorage)
    window.addEventListener('storage', onFocusOrStorage)
    window.addEventListener('memos_todo_view_changed', onViewChanged)
    return () => {
      active = false
      window.removeEventListener('focus', onFocusOrStorage)
      window.removeEventListener('storage', onFocusOrStorage)
      window.removeEventListener('memos_todo_view_changed', onViewChanged)
    }
  }, [])

  useEffect(() => {
    if (!weekdayPickerOpen) return
    const closeOnOutside = (event: PointerEvent) => {
      if (!weekdayPickerRef.current?.contains(event.target as Node)) setWeekdayPickerOpen(false)
    }
    const closeOnEscape = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape') return
      setWeekdayPickerOpen(false)
      weekdayTriggerRef.current?.focus()
    }
    document.addEventListener('pointerdown', closeOnOutside)
    document.addEventListener('keydown', closeOnEscape)
    return () => {
      document.removeEventListener('pointerdown', closeOnOutside)
      document.removeEventListener('keydown', closeOnEscape)
    }
  }, [weekdayPickerOpen])

  const applyWeekdays = (next: number[]) => {
    const normalized = TODO_WEEKDAYS.filter((day) => next.includes(day))
    if (!normalized.length) return
    setVisibleWeekdays(normalized)
    setShowHiddenDays(false)
    setRevealedTargetDate(null)
    weekdaySaveQueue.current = weekdaySaveQueue.current.then(async () => {
      try {
        await saveTodoVisibleWeekdays(normalized)
        savedWeekdaysRef.current = normalized
      } catch {
        setVisibleWeekdays(savedWeekdaysRef.current)
        onMessage('展示日期保存失败，原设置已保留，请重试')
      }
    })
  }

  useEffect(() => () => {
    if (hoverTimerRef.current) clearTimeout(hoverTimerRef.current)
  }, [])

  useEffect(() => {
    if (!contextMenu) return
    contextMenuRef.current?.querySelector('button')?.focus()
    const closeOnOutsideClick = (event: PointerEvent) => {
      if (!contextMenuRef.current?.contains(event.target as Node)) setContextMenu(null)
    }
    const closeOnEscape = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape') return
      setContextMenu(null)
      contextMenuOriginRef.current?.focus()
    }
    const closeMenu = () => setContextMenu(null)
    document.addEventListener('pointerdown', closeOnOutsideClick)
    document.addEventListener('keydown', closeOnEscape)
    window.addEventListener('scroll', closeMenu, true)
    window.addEventListener('resize', closeMenu)
    return () => {
      document.removeEventListener('pointerdown', closeOnOutsideClick)
      document.removeEventListener('keydown', closeOnEscape)
      window.removeEventListener('scroll', closeMenu, true)
      window.removeEventListener('resize', closeMenu)
    }
  }, [contextMenu])

  useEffect(() => {
    let active = true
    const refresh = async () => {
      try {
        const stored = await getTodoItems()
        if (active) {
          setItems(stored)
          if (initialTodoId && !openedTarget.current) {
            openedTarget.current = true
            const target = stored.find((item) => item.id === initialTodoId)
            if (target) {
              if (target.date) { setWeekStart(weekStartFor(target.date)); setRevealedTargetDate(target.date) }
              setEditor({ itemId: target.id, text: target.text, date: target.date, completed: target.completed })
            } else onMessage('关联 Todo 已不存在')
          }
        }
      } catch (error) {
        if (active) onMessage(error instanceof Error ? error.message : 'Todo 读取失败')
      }
    }
    void refresh()
    window.addEventListener('focus', refresh)
    window.addEventListener('storage', refresh)
    window.addEventListener('memos_local_record_changed', refresh)
    return () => {
      active = false
      window.removeEventListener('focus', refresh)
      window.removeEventListener('storage', refresh); window.removeEventListener('memos_local_record_changed', refresh)
    }
  }, [])

  useEffect(() => {
    if (!editor) return
    const previousFocus = document.activeElement
    editorTextRef.current?.focus()
    return () => {
      if (previousFocus instanceof HTMLElement && previousFocus.isConnected) previousFocus.focus()
    }
  }, [editor !== null])

  const persist = (operation: () => Promise<unknown>) => {
    saveQueue.current = saveQueue.current.then(operation).catch(async () => {
      onMessage('Todo 保存失败')
      try { setItems(await getTodoItems()) } catch { /* Keep the edit visible when the durable store cannot be read. */ }
    })
  }

  const weekDays = useMemo(() => Array.from({ length: 7 }, (_, index) => shiftDate(weekStart, index)), [weekStart])
  const hiddenDays = weekDays.filter((day) => !visibleWeekdays.includes(fromDateKey(day).getDay()))
  const temporarilyShowingAll = showHiddenDays || hiddenDays.includes(revealedTargetDate ?? '')
  const calendarDays = temporarilyShowingAll ? weekDays : weekDays.filter((day) => !hiddenDays.includes(day))
  const hiddenOpenCount = items.filter((item) => !item.completed && hiddenDays.includes(item.date)).length
  const todayHidden = hiddenDays.includes(today)
  const displayMonth = fromDateKey(weekDays[3])
  const needle = query.trim().toLocaleLowerCase()
  const visibleItems = useMemo(() => items.filter((item) => item.text.toLocaleLowerCase().includes(needle)), [items, needle])
  const ordered = (list: TodoItem[]) => [...list].sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0) || a.createdAt.localeCompare(b.createdAt))
  const overdueItems = visibleItems.filter((item) => !item.completed && item.date && item.date < today)
    .sort((a, b) => a.date.localeCompare(b.date) || a.createdAt.localeCompare(b.createdAt))
  const onDate = (date: string) => ordered(visibleItems.filter((item) => item.date === date))
  const displayedIds = new Set(visibleItems.filter((item) => needle || !item.date || calendarDays.includes(item.date)
    || (overdueOpen && !item.completed && item.date < today)).map((item) => item.id))
  useEffect(() => { setSelectedIds(new Set()) }, [query, weekStart, visibleWeekdays, showHiddenDays, overdueOpen])
  useEffect(() => { setSelectedIds((current) => new Set([...current].filter((id) => items.some((item) => item.id === id)))) }, [items])
  const selectItem = (id: string) => {
    if (batchBusyRef.current) return
    setSelectedIds((current) => { const next = new Set(current); if (next.has(id)) next.delete(id); else next.add(id); return next })
  }
  const batchMove = async (date: string) => {
    if (!selectedIds.size || batchBusyRef.current) return
    batchBusyRef.current = true; setBatchBusy(true); onBusyChange?.(true)
    try {
      await saveQueue.current
      setItems(await rescheduleTodoItems([...selectedIds], date))
      setSelectedIds(new Set())
      onMessage(date ? '所选 Todo 已改期' : '所选 Todo 已移回待安排')
    } catch (error) { onMessage(`${error instanceof Error ? error.message : String(error)}；选择已保留，可重试`) }
    finally { batchBusyRef.current = false; setBatchBusy(false); onBusyChange?.(false) }
  }

  const beginCreate = (date: string) => {
    setContextMenu(null)
    setCalendarOpen(false)
    setEditor({ itemId: null, text: '', date, completed: false })
  }

  const beginEdit = (item: TodoItem) => {
    setContextMenu(null)
    setCalendarOpen(false)
    setEditor({ itemId: item.id, text: item.text, date: item.date, completed: item.completed })
  }

  const saveEditor = () => {
    if (!editor) return
    const text = editor.text.trim()
    if (!text) return

    if (editor.itemId === null) {
      const now = new Date().toISOString()
      const sameDay = items.filter((item) => item.date === editor.date && item.completed === editor.completed)
      const sortOrder = editor.completed
        ? Math.max(0, ...sameDay.map((item) => item.sortOrder ?? 0)) + 1
        : Math.min(0, ...sameDay.map((item) => item.sortOrder ?? 0)) - 1
      const entry: TodoItem = { id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`, text, date: editor.date, completed: editor.completed, sortOrder, createdAt: now, updatedAt: now }
      setItems((current) => [entry, ...current])
      persist(() => addTodoItem(entry))
    } else {
      const itemId = editor.itemId
      const original = items.find((item) => item.id === itemId)
      if (original && (original.text !== text || original.date !== editor.date || original.completed !== editor.completed)) {
        const patch = { text, date: editor.date, completed: editor.completed }
        setItems((current) => current.map((item) => item.id === itemId ? { ...item, ...patch } : item))
        persist(() => updateTodoItem(itemId, patch))
      }
    }
    setEditor(null)
  }

  const onEditorKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.target === editorTextRef.current && event.key === 'Enter'
      && !event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey
      && !event.nativeEvent.isComposing && event.keyCode !== 229) {
      event.preventDefault()
      saveEditor()
      return
    }
    if (event.key === 'Escape') {
      event.preventDefault()
      if (calendarOpen) setCalendarOpen(false)
      else setEditor(null)
    }
    if (event.key !== 'Tab') return
    const focusable = editorRef.current?.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), textarea:not(:disabled)')
    if (!focusable?.length) return
    const first = focusable[0]
    const last = focusable[focusable.length - 1]
    if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus() }
    else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus() }
  }

  const moveTodo = (id: string, targetDate: string, targetItemId?: string) => {
    const item = items.find((entry) => entry.id === id)
    if (!item) return
    if (item.date === targetDate && (!targetItemId || targetItemId === id)) return

    if (!targetItemId) {
      const sameDay = items.filter((entry) => entry.date === targetDate && entry.id !== id && entry.completed === item.completed)
      const sortOrder = Math.min(0, ...sameDay.map((entry) => entry.sortOrder ?? 0)) - 1
      const updated = { ...item, date: targetDate, sortOrder }
      setItems((current) => current.map((entry) => entry.id === id ? updated : entry))
      persist(() => updateTodoItem(id, { date: targetDate, sortOrder }))
      return
    }

    const targetDayItems = ordered(items.filter((entry) => entry.date === targetDate && entry.id !== id && entry.completed === item.completed))
    const targetIdx = targetDayItems.findIndex((entry) => entry.id === targetItemId)
    const insertIdx = targetIdx >= 0 ? targetIdx : targetDayItems.length
    targetDayItems.splice(insertIdx, 0, { ...item, date: targetDate })
    const orderMap = new Map(targetDayItems.map((entry, index) => [entry.id, index]))

    const updatedItem = { ...item, date: targetDate, sortOrder: orderMap.get(id) ?? 0 }
    setItems((current) => current.map((entry) => {
      if (entry.id === id) return updatedItem
      const newOrder = orderMap.get(entry.id)
      return newOrder !== undefined ? { ...entry, sortOrder: newOrder } : entry
    }))

    persist(async () => {
      await updateTodoItem(id, { date: targetDate, sortOrder: updatedItem.sortOrder })
      await reorderTodoItems(targetDayItems.map((entry) => entry.id))
    })
  }

  const onDragStart = (event: DragEvent<HTMLElement>, item: TodoItem) => {
    setContextMenu(null)
    draggedIdRef.current = item.id
    setDraggedId(item.id)
    if (event.dataTransfer) {
      event.dataTransfer.setData('text/plain', item.id)
      event.dataTransfer.effectAllowed = 'move'
    }
  }

  const onDragEnd = () => {
    draggedIdRef.current = null
    setDraggedId(null)
    setDropTarget(null)
    if (hoverTimerRef.current) {
      clearTimeout(hoverTimerRef.current)
      hoverTimerRef.current = null
    }
  }

  const dragEnter = (event: DragEvent<HTMLElement>, target: string) => {
    event.preventDefault()
    if (event.dataTransfer) {
      event.dataTransfer.dropEffect = 'move'
    }
    setDropTarget((current) => (current === target ? current : target))
  }

  const dragOver = (event: DragEvent<HTMLElement>, target: string) => {
    event.preventDefault()
    if (event.dataTransfer) {
      event.dataTransfer.dropEffect = 'move'
    }
    setDropTarget((current) => (current === target ? current : target))
  }

  const dragLeave = (event: DragEvent<HTMLElement>, target: string) => {
    const current = event.currentTarget
    const related = event.relatedTarget as Node | null
    if (!related || !current.contains(related)) {
      setDropTarget((current) => (current === target ? null : current))
    }
  }

  const dropOn = (event: DragEvent<HTMLElement>, target: string) => {
    event.preventDefault()
    const id = event.dataTransfer?.getData('text/plain') || draggedIdRef.current || ''
    if (id) {
      moveTodo(id, target)
    }
    onDragEnd()
  }

  const onTaskDragOver = (event: DragEvent<HTMLElement>, targetItem: TodoItem) => {
    event.preventDefault()
    event.stopPropagation()
    if (event.dataTransfer) {
      event.dataTransfer.dropEffect = 'move'
    }
    setDropTarget((current) => (current === targetItem.date ? current : targetItem.date))
  }

  const onTaskDrop = (event: DragEvent<HTMLElement>, targetItem: TodoItem) => {
    event.preventDefault()
    event.stopPropagation()
    const id = event.dataTransfer?.getData('text/plain') || draggedIdRef.current || ''
    if (id) {
      moveTodo(id, targetItem.date, targetItem.id)
    }
    onDragEnd()
  }

  const openContextMenu = (event: MouseEvent<HTMLDivElement>, item: TodoItem) => {
    event.preventDefault()
    contextMenuOriginRef.current = event.currentTarget.querySelector<HTMLButtonElement>('.todo-task-text')
    setContextMenu({
      itemId: item.id,
      x: Math.max(8, Math.min(event.clientX, window.innerWidth - 184)),
      y: Math.max(8, Math.min(event.clientY, window.innerHeight - 160)),
    })
  }

  const toggleStatus = (item: TodoItem) => {
    const completed = !item.completed
    setContextMenu(null)
    contextMenuOriginRef.current?.focus()
    setItems((current) => current.map((entry) => entry.id === item.id ? { ...entry, completed } : entry))
    persist(() => updateTodoItem(item.id, { completed }))
  }

  const removeTodo = async (id: string) => {
    if (deletingId) return
    setDeletingId(id)
    try {
      await saveQueue.current
      await deleteTodoItem(id)
      setItems((current) => current.filter((item) => item.id !== id))
      setConfirmingDeleteId(null)
    } catch {
      onMessage('Todo 删除失败')
      setItems(await getTodoItems())
    } finally {
      setDeletingId(null)
    }
  }

  const task = (item: TodoItem) => <TodoRow
    key={item.id}
    item={item}
    highlightQuery={needle}
    selecting={selecting} selected={selectedIds.has(item.id)} busy={batchBusy}
    onSelect={() => selectItem(item.id)}
    isDragging={draggedId === item.id}
    hasContextMenu={contextMenu?.itemId === item.id}
    onOpenPlan={onOpenPlan ? (id) => { void saveQueue.current.then(() => onOpenPlan(id)) } : undefined}
    onEdit={selecting ? (entry) => selectItem(entry.id) : beginEdit}
    onContextMenu={openContextMenu}
    onDragStart={onDragStart}
    onDragEnd={onDragEnd}
    onDragOver={onTaskDragOver}
    onDrop={onTaskDrop}
  />

  const shiftWeek = (delta: number) => {
    const next = shiftDate(weekStart, delta * 7)
    setWeekStart(next); setShowHiddenDays(false); setRevealedTargetDate(null)
  }

  const showToday = () => {
    const currentToday = dateKey(new Date())
    setToday(currentToday)
    setWeekStart(weekStartFor(currentToday))
    setShowHiddenDays(!visibleWeekdays.includes(fromDateKey(currentToday).getDay()))
    setRevealedTargetDate(null)
  }

  const contextItem = items.find((item) => item.id === contextMenu?.itemId)
  const itemToDelete = items.find((item) => item.id === confirmingDeleteId)

  return <div className="main-workspace todo-workspace">
    <main className="todo-main">
      {selecting && <div className="batch-toolbar" aria-label="Todo 批量操作">
        <button type="button" disabled={batchBusy} aria-pressed={selecting} onClick={() => { setSelecting(false); setSelectedIds(new Set()); setContextMenu(null) }}>退出多选</button>
        <span role="status">已选 {selectedIds.size} 条</span>
        <button type="button" disabled={batchBusy || !displayedIds.size} onClick={() => setSelectedIds(new Set(displayedIds))}>全选当前显示</button>
        <fieldset disabled={batchBusy}>
          <DatePicker label="批量改期日期" value={batchDate} onChange={setBatchDate} />
          <button type="button" disabled={!selectedIds.size || !batchDate} onClick={() => { if (batchDate) void batchMove(batchDate) }}>改期</button>
          <button type="button" disabled={!selectedIds.size} onClick={() => { void batchMove('') }}>移回待安排</button>
        </fieldset>
      </div>}
      <fieldset className="todo-batch-content" disabled={batchBusy}>
      {needle ? <>
        <div className="todo-search-title">搜索结果</div>
        <div className="todo-search-results">
          {visibleItems.map((item) => <div key={item.id} className="todo-search-result">
            <time>{item.date ? shortDate(item.date) : '待安排'}</time>{task(item)}
          </div>)}
          {!visibleItems.length && <p>没有找到符合条件的 Todo</p>}
        </div>
      </> : <>
        <div className="todo-calendar-heading">
          <strong>{displayMonth.getFullYear()}年{displayMonth.getMonth() + 1}月</strong>
          <div>
            {isWindows && <div className="todo-weekday-picker" ref={weekdayPickerRef}>
              <button
                ref={weekdayTriggerRef}
                type="button"
                className="todo-weekday-trigger"
                disabled={batchBusy}
                aria-expanded={weekdayPickerOpen}
                aria-haspopup="dialog"
                onClick={() => setWeekdayPickerOpen((open) => !open)}
              >
                显示日期
                <ChevronIcon direction="down" />
              </button>
              {weekdayPickerOpen && <div className="todo-weekday-menu" role="dialog" aria-label="显示日期">
                <strong>周视图显示日期</strong>
                <div className="todo-weekday-presets">
                  <button
                    type="button"
                    aria-pressed={visibleWeekdays.length === 5 && [1, 2, 3, 4, 5].every((d) => visibleWeekdays.includes(d))}
                    onClick={() => applyWeekdays([1, 2, 3, 4, 5])}
                  >工作日</button>
                  <button
                    type="button"
                    aria-pressed={visibleWeekdays.length === TODO_WEEKDAYS.length}
                    onClick={() => applyWeekdays([...TODO_WEEKDAYS])}
                  >整周</button>
                </div>
                <div className="todo-weekday-options">
                  {TODO_WEEKDAYS.map((day) => {
                    const checked = visibleWeekdays.includes(day)
                    return <label key={day}>
                      <input
                        type="checkbox"
                        checked={checked}
                        disabled={checked && visibleWeekdays.length === 1}
                        onChange={() => {
                          const next = checked ? visibleWeekdays.filter((d) => d !== day) : [...visibleWeekdays, day]
                          applyWeekdays(next)
                        }}
                      />
                      <span>{weekdays[day]}</span>
                    </label>
                  })}
                </div>
                <small>仅筛选本机周视图，不修改任务日期</small>
              </div>}
            </div>}
            <button type="button" className="todo-select-toggle" disabled={batchBusy} aria-pressed={selecting}
              onClick={() => { setSelecting(!selecting); setSelectedIds(new Set()); setContextMenu(null) }}>
              {selecting ? '退出多选' : '多选'}
            </button>
            <button
              type="button"
              aria-label="上一周"
              onClick={() => shiftWeek(-1)}
              onDragOver={(e) => {
                e.preventDefault()
                if (e.dataTransfer) e.dataTransfer.dropEffect = 'move'
                if (!hoverTimerRef.current) {
                  hoverTimerRef.current = window.setTimeout(() => {
                    shiftWeek(-1)
                    hoverTimerRef.current = null
                  }, 450)
                }
              }}
              onDragLeave={() => {
                if (hoverTimerRef.current) {
                  clearTimeout(hoverTimerRef.current)
                  hoverTimerRef.current = null
                }
              }}
            ><ChevronIcon direction="left" /></button>
            <button type="button" onClick={showToday}>今天</button>
            <button
              type="button"
              aria-label="下一周"
              onClick={() => shiftWeek(1)}
              onDragOver={(e) => {
                e.preventDefault()
                if (e.dataTransfer) e.dataTransfer.dropEffect = 'move'
                if (!hoverTimerRef.current) {
                  hoverTimerRef.current = window.setTimeout(() => {
                    shiftWeek(1)
                    hoverTimerRef.current = null
                  }, 450)
                }
              }}
              onDragLeave={() => {
                if (hoverTimerRef.current) {
                  clearTimeout(hoverTimerRef.current)
                  hoverTimerRef.current = null
                }
              }}
            ><ChevronIcon direction="right" /></button>
          </div>
        </div>
        {overdueItems.length > 0 && <section className="todo-overdue" aria-label="遗留 Todo">
          <button type="button" className="todo-overdue-toggle" aria-expanded={overdueOpen} aria-controls="todo-overdue-items" onClick={() => setOverdueOpen(!overdueOpen)}>
            <ChevronIcon direction={overdueOpen ? 'down' : 'right'} /> 遗留任务 <span>{overdueItems.length}</span>
          </button>
          {overdueOpen && <div id="todo-overdue-items" className="todo-overdue-items">
            {overdueItems.map((item) => <div key={item.id} className="todo-overdue-row">
              <time dateTime={item.date}>{item.date}</time>{task(item)}
              <div className="todo-overdue-actions">
                <button type="button" aria-label={`将 ${item.text} 移到今天`} onClick={() => { moveTodo(item.id, today); showToday() }}>移到今天</button>
                <button type="button" aria-label={`将 ${item.text} 移回待安排`} onClick={() => moveTodo(item.id, '')}>待安排</button>
              </div>
            </div>)}
          </div>}
        </section>}
        {hiddenDays.length > 0 && (temporarilyShowingAll || hiddenOpenCount > 0 || todayHidden) && <div className="todo-hidden-days-notice" role="status">
          <span>{temporarilyShowingAll ? '正在临时显示整周' : hiddenOpenCount > 0 ? `本周隐藏日期有 ${hiddenOpenCount} 条未完成任务` : '今天未在周视图中展示'}</span>
          <button type="button" onClick={() => {
            setShowHiddenDays(!temporarilyShowingAll); setRevealedTargetDate(null)
          }}>{temporarilyShowingAll ? '恢复筛选' : '临时查看'}</button>
        </div>}
        <div className="todo-calendar-scroll" style={{ '--todo-day-count': calendarDays.length } as CSSProperties}>
          <div className="todo-weekdays" aria-hidden="true">
            {calendarDays.map((day) => <span key={day}>{weekdays[fromDateKey(day).getDay()]}</span>)}
          </div>
          <div className={`todo-week-grid ${draggedId ? 'is-dragging-task' : ''}`}>
            {calendarDays.map((day) => <section key={day} data-date={day} className={`todo-day ${day === today ? 'is-today' : ''} ${fromDateKey(day).getMonth() !== displayMonth.getMonth() ? 'is-outside-month' : ''} ${dropTarget === day ? 'is-drop-target' : ''}`}
              onDragEnter={(event) => dragEnter(event, day)} onDragOver={(event) => dragOver(event, day)} onDragLeave={(event) => dragLeave(event, day)} onDrop={(event) => dropOn(event, day)}>
              <h2 aria-label={shortDate(day)}>{fromDateKey(day).getDate() === 1 ? shortDate(day) : fromDateKey(day).getDate()}</h2>
              {onDate(day).filter((item) => !item.completed).map(task)}
              {onDate(day).filter((item) => item.completed).map(task)}
              <button type="button" className="todo-day-create" aria-label={`在${shortDate(day)}新建 Todo`}
                onClick={() => beginCreate(day)}><span aria-hidden="true">＋</span> 新建</button>
            </section>)}
          </div>
        </div>
      </>}
      </fieldset>
    </main>
    {contextMenu && contextItem && <div ref={contextMenuRef} className="todo-context-menu" role="menu"
      aria-label="Todo 操作" style={{ left: contextMenu.x, top: contextMenu.y }}>
      <button type="button" role="menuitem" onClick={() => toggleStatus(contextItem)}>
        {contextItem.completed ? '标记为未完成' : '标记为已完成'}
      </button>
      {contextItem.date && <button type="button" role="menuitem" onClick={() => {
        moveTodo(contextItem.id, ''); setContextMenu(null)
      }}>移回待安排</button>}
      <button type="button" role="menuitem" className="is-destructive" onClick={() => {
        setConfirmingDeleteId(contextItem.id)
        setContextMenu(null)
      }}>删除 Todo</button>
    </div>}
    {itemToDelete && <DeleteConfirmation message="删除这条 Todo？" detail={itemToDelete.text}
      busy={deletingId === itemToDelete.id} onCancel={() => {
        setConfirmingDeleteId(null)
        contextMenuOriginRef.current?.focus()
      }} onConfirm={() => { void removeTodo(itemToDelete.id) }} />}
    {editor && <div className="todo-editor-backdrop" onMouseDown={(event) => {
      if (event.target === event.currentTarget) setEditor(null)
    }}>
      <div ref={editorRef} className="todo-editor" role="dialog" aria-modal="true" aria-labelledby="todo-editor-title" onKeyDown={onEditorKeyDown}>
        <form onSubmit={(event) => { event.preventDefault(); saveEditor() }}>
          <div className="todo-editor-heading">
            <h2 id="todo-editor-title">{editor.itemId === null ? '新建 Todo' : '编辑 Todo'}</h2>
            <button type="button" className="todo-editor-close" aria-label="关闭弹框" onClick={() => setEditor(null)}>×</button>
          </div>
          <textarea className="todo-editor-text" ref={editorTextRef} value={editor.text} placeholder="写下任务" aria-label="Todo 内容"
              onChange={(event) => setEditor((current) => current && { ...current, text: event.target.value })} />
          <div className="todo-editor-footer">
            <div className="todo-editor-meta">
              <DatePicker className="todo-editor-date" label="Todo 日期" clearable value={editor.date} format="short" placement="above"
                open={calendarOpen} onOpenChange={setCalendarOpen}
                onChange={(date) => setEditor((current) => current && { ...current, date: date || '' })} />
              <button type="button" className={`todo-editor-status ${editor.completed ? 'is-complete' : ''}`}
                aria-pressed={editor.completed} aria-label={`状态：${editor.completed ? '已完成' : '未完成'}，点击切换`}
                onClick={() => setEditor((current) => current && { ...current, completed: !current.completed })}>
                <span className="todo-editor-status-mark" aria-hidden="true">{editor.completed ? '✓' : ''}</span>
                <span>{editor.completed ? '已完成' : '未完成'}</span>
              </button>
            </div>
            <div className="todo-editor-actions">
              <button type="button" className="todo-editor-cancel" onClick={() => setEditor(null)}>取消</button>
              <button type="submit" className="todo-editor-save" disabled={!editor.text.trim()}>保存</button>
            </div>
          </div>
        </form>
      </div>
    </div>}
  </div>
}
