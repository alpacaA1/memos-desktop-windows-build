import { useEffect, useMemo, useRef, useState } from 'react'
import { invoke } from '@tauri-apps/api/core'
import type { ChangeEvent, CSSProperties, FormEvent } from 'react'
import { addPlanItem, addPlanTag, addTodoItem, deletePlanItem, getPlanItems, getPlanTags, getTodoItems, updateTodoItem, updatePlanItem } from '../shared/settings'
import { deletePlanPhoto, getPlanPhotoForDisplay, savePlanPhoto } from '../shared/plan-photos'
import type { PlanItem, PlanTag, TodoItem } from '../shared/types'
import { ChoicePicker } from './ChoicePicker'
import { DatePicker } from './DatePicker'
import { DeleteConfirmation } from './DeleteConfirmation'
import { ChevronIcon } from './ChevronIcon'
import { renderSearchHighlight } from './search-highlight'
import { normalizeSourceUrl } from '../shared/plan-links'
import { usesNativeRecordStore } from '../shared/storage-adapter'

interface PlanInterfaceProps {
  query: string
  initialPlanId?: string | null
  onOpenTodo?: (id: string) => void
  onCheckinPlan?: (plan: PlanItem) => void
  onMessage: (message: string) => void
}

type Companion = PlanItem['companion']

const companionLabels: Record<Companion, string> = {
  undecided: '未定',
  solo: '独自',
  together: '结伴',
}
const companionOptions = Object.entries(companionLabels).map(([value, label]) => ({ value: value as Companion, label }))
const companionFilterOptions = [{ value: 'all' as const, label: '全部' }, ...companionOptions]
const tagHues = [348, 36, 215, 270, 150, 185, 18, 300, 90, 245, 45, 330]

function tagStyle(tag: PlanTag): CSSProperties {
  return { '--plan-tag-hue': `${tag.hue}deg` } as CSSProperties
}

function nextTagHue(tags: PlanTag[]): number {
  const used = new Set(tags.map((tag) => tag.hue))
  const available = tagHues.find((hue) => !used.has(hue))
  if (available !== undefined) return available
  return Number(((tags.length * 137.508) % 360).toFixed(3))
}

function todayKey(): string {
  const date = new Date()
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
}

function dateLabel(key?: string): string {
  if (!key) return '未安排'
  const [year, month, day] = key.split('-').map(Number)
  return `${year}年${month}月${day}日`
}

function shortDate(key?: string): string {
  if (!key) return '未安排'
  const [, month, day] = key.split('-').map(Number)
  return `${month}月${day}日`
}

function createId(): string {
  return crypto.randomUUID()
}

function emptyDraft(): PlanItem {
  const now = new Date().toISOString()
  return {
    id: createId(), title: '', note: '', companion: 'undecided', completed: false,
    reflection: '', photoIds: [], tagIds: [], createdAt: now, updatedAt: now,
  }
}

function Photo({ id, alt, className = '', preview = false }: { id: string; alt: string; className?: string; preview?: boolean }) {
  const [url, setUrl] = useState<string | null>(null)
  const [failed, setFailed] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const [visible, setVisible] = useState(!preview || typeof IntersectionObserver === 'undefined')
  const placeholderRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (visible || !placeholderRef.current) return
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) { setVisible(true); observer.disconnect() }
    }, { rootMargin: '200px' })
    observer.observe(placeholderRef.current)
    return () => observer.disconnect()
  }, [visible])

  useEffect(() => {
    if (!visible) return
    let active = true
    let objectUrl: string | null = null
    setUrl(null)
    setFailed(false)
    void getPlanPhotoForDisplay(id, preview).then((blob) => {
      if (!active) return
      if (!blob || typeof URL.createObjectURL !== 'function') { setFailed(true); return }
      objectUrl = URL.createObjectURL(blob)
      setUrl(objectUrl)
    }).catch(() => { if (active) setFailed(true) })
    return () => {
      active = false
      if (objectUrl) URL.revokeObjectURL(objectUrl)
    }
  }, [id, preview, visible, attempt])

  return url && !failed ? <img className={className} src={url} alt={alt} decoding="async" onError={() => setFailed(true)} />
    : <div ref={placeholderRef} className={`${className} plan-photo-missing ${failed ? 'has-error' : ''}`} aria-label={failed ? '照片加载失败' : '照片加载中'}>
      {failed && <><span>照片加载失败</span>{preview ? <small>打开详情重试</small> : <button type="button" onClick={() => setAttempt((value) => value + 1)}>重新加载</button>}</>}
    </div>
}

export function PlanInterface({ query, onMessage, initialPlanId, onOpenTodo, onCheckinPlan }: PlanInterfaceProps) {
  const [items, setItems] = useState<PlanItem[]>([])
  const [tags, setTags] = useState<PlanTag[]>([])
  const [selectedId, setSelectedId] = useState<string | null>(initialPlanId || null)
  const targetChecked = useRef(false)
  const todoBusyRef = useRef(false)
  const [todoBusy, setTodoBusy] = useState(false)
  const [creating, setCreating] = useState(false)
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState<PlanItem | null>(null)
  const [activeTab, setActiveTab] = useState<'wanted' | 'done'>('wanted')
  const [companionFilter, setCompanionFilter] = useState<Companion | 'all'>('all')
  const [activeTagId, setActiveTagId] = useState<string | null>(null)
  const [tagPickerOpen, setTagPickerOpen] = useState(false)
  const [tagQuery, setTagQuery] = useState('')
  const [tagBusy, setTagBusy] = useState(false)
  const [linkedTodos, setLinkedTodos] = useState<TodoItem[]>([])
  const [todoDraft, setTodoDraft] = useState<{ text: string; date: string } | null>(null)
  const [optionalOpen, setOptionalOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [confirmingDeleteId, setConfirmingDeleteId] = useState<string | null>(null)
  const photoInputRef = useRef<HTMLInputElement>(null)
  const titleInputRef = useRef<HTMLInputElement>(null)
  const tagPickerRef = useRef<HTMLDivElement>(null)
  const tagInputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    let active = true
    const refresh = async () => {
      try {
        const [storedItems, storedTags] = await Promise.all([getPlanItems(), getPlanTags()])
        if (active) {
          setItems(storedItems); setTags(storedTags)
          if (initialPlanId && !targetChecked.current) {
            targetChecked.current = true
            const target = storedItems.find((item) => item.id === initialPlanId)
            if (target) setActiveTab(target.completed ? 'done' : 'wanted')
            else { setSelectedId(null); onMessage('关联 Plan 已不存在') }
          }
        }
      } catch (error) {
        if (active) onMessage(error instanceof Error ? error.message : 'Plan 读取失败')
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
    setLinkedTodos([])
    if (!selectedId) return
    let active = true
    const refresh = () => getTodoItems().then((todos) => {
      if (active) setLinkedTodos(todos.filter((todo) => todo.planId === selectedId))
    }).catch(() => { if (active) onMessage('关联 Todo 读取失败') })
    void refresh()
    window.addEventListener('focus', refresh)
    window.addEventListener('storage', refresh)
    window.addEventListener('memos_local_record_changed', refresh)
    return () => { active = false; window.removeEventListener('focus', refresh); window.removeEventListener('storage', refresh); window.removeEventListener('memos_local_record_changed', refresh) }
  }, [selectedId])

  useEffect(() => {
    if (editing) titleInputRef.current?.focus()
  }, [editing, creating])

  useEffect(() => {
    if (!tagPickerOpen) return
    tagInputRef.current?.focus()
    const closeOnOutsideClick = (event: PointerEvent) => {
      if (!tagPickerRef.current?.contains(event.target as Node)) setTagPickerOpen(false)
    }
    document.addEventListener('pointerdown', closeOnOutsideClick)
    return () => document.removeEventListener('pointerdown', closeOnOutsideClick)
  }, [tagPickerOpen])

  const selected = items.find((item) => item.id === selectedId) || null
  const tagById = useMemo(() => new Map(tags.map((tag) => [tag.id, tag])), [tags])
  const itemTags = (item: PlanItem) => item.tagIds.map((id) => tagById.get(id)).filter((tag): tag is PlanTag => Boolean(tag))
  const needle = query.trim().toLocaleLowerCase()
  const filtered = useMemo(() => items.filter((item) => {
    const matchesText = !needle || [item.title, item.note, item.reflection]
      .some((value) => value.toLocaleLowerCase().includes(needle)) || item.tagIds.some((id) => tagById.get(id)?.name.toLocaleLowerCase().includes(needle))
    return matchesText && (companionFilter === 'all' || item.companion === companionFilter)
      && (!activeTagId || item.tagIds.includes(activeTagId))
  }), [items, needle, companionFilter, activeTagId, tagById])
  const wanted = filtered.filter((item) => !item.completed).sort((a, b) => {
    const dateA = a.plannedDate || a.eventDate
    const dateB = b.plannedDate || b.eventDate
    if (dateA && dateB) return dateA.localeCompare(dateB)
    if (dateA) return -1
    if (dateB) return 1
    return b.updatedAt.localeCompare(a.updatedAt)
  })
  const done = filtered.filter((item) => item.completed)
    .sort((a, b) => (b.completedDate || b.updatedAt).localeCompare(a.completedDate || a.updatedAt))
  const showCompanionFilter = companionFilter !== 'all' || items.some((item) => item.completed === (activeTab === 'done'))

  const goBack = () => {
    setConfirmingDeleteId(null)
    setSelectedId(null)
    setCreating(false)
    setEditing(false)
    setDraft(null)
    setTodoDraft(null)
    setTagPickerOpen(false)
    setTagQuery('')
  }

  const startCreate = () => {
    setActiveTab('wanted')
    setSelectedId(null)
    setDraft({ ...emptyDraft(), tagIds: activeTagId ? [activeTagId] : [] })
    setCreating(true)
    setEditing(true)
    setTodoDraft(null)
    setOptionalOpen(false)
    setTagPickerOpen(false)
    setTagQuery('')
  }

  const openItem = (item: PlanItem) => {
    setConfirmingDeleteId(null)
    setCreating(false)
    setEditing(false)
    setDraft(null)
    setTodoDraft(null)
    setSelectedId(item.id)
  }

  const startEdit = () => {
    if (!selected) return
    setDraft({ ...selected })
    setOptionalOpen(Boolean(selected.companion !== 'undecided' || selected.eventDate || selected.plannedDate || selected.completedDate))
    setTagPickerOpen(false)
    setTagQuery('')
    setEditing(true)
  }

  const saveDraft = async (event: FormEvent) => {
    event.preventDefault()
    if (!draft?.title.trim() || busy) return
    setBusy(true)
    const cleaned = {
      ...draft,
      title: draft.title.trim(),
      note: draft.note.trim(),
      reflection: draft.reflection.trim(),
      eventDate: draft.eventDate || undefined,
      plannedDate: draft.plannedDate || undefined,
      completedDate: draft.completedDate || undefined,
    }
    try {
      cleaned.sourceUrl = normalizeSourceUrl(draft.sourceUrl || '')
      if (creating) {
        await addPlanItem(cleaned)
        setItems((current) => [cleaned, ...current])
        setSelectedId(cleaned.id)
        setCreating(false)
      } else if (selected) {
        const updated = await updatePlanItem(selected.id, cleaned)
        if (updated) setItems((current) => current.map((item) => item.id === updated.id ? updated : item))
      }
      setEditing(false)
      setDraft(null)
    } catch {
      onMessage('Plan 保存失败')
    } finally {
      setBusy(false)
    }
  }

  const setCompleted = async (completed: boolean) => {
    if (!selected || busy) return
    setBusy(true)
    try {
      const updated = await updatePlanItem(selected.id, {
        completed,
        completedDate: completed ? selected.completedDate || todayKey() : undefined,
      })
      if (updated) {
        setItems((current) => current.map((item) => item.id === updated.id ? updated : item))
        setActiveTab(completed ? 'done' : 'wanted')
      }
    } catch {
      onMessage('状态保存失败')
    } finally {
      setBusy(false)
    }
  }

  const removeItem = async () => {
    if (!selected || busy) return
    setBusy(true)
    try {
      await deletePlanItem(selected.id)
      setItems((current) => current.filter((item) => item.id !== selected.id))
      goBack()
      await Promise.all(selected.photoIds.map((id) => deletePlanPhoto(id)))
    } catch {
      onMessage('删除 Plan 失败')
    } finally {
      setBusy(false)
      setConfirmingDeleteId(null)
    }
  }

  const addPhotos = async (event: ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(event.currentTarget.files || [])
    event.currentTarget.value = ''
    if (!selected || !files.length || busy) return
    setBusy(true)
    const addedIds: string[] = []
    try {
      for (const file of files) addedIds.push(await savePlanPhoto(file))
      const updated = await updatePlanItem(selected.id, { photoIds: [...selected.photoIds, ...addedIds] })
      if (!updated) throw new Error('Plan 不存在')
      setItems((current) => current.map((item) => item.id === updated.id ? updated : item))
    } catch {
      await Promise.allSettled(addedIds.map((id) => deletePlanPhoto(id)))
      onMessage('照片保存失败')
    } finally {
      setBusy(false)
    }
  }

  const removePhoto = async (photoId: string) => {
    if (!selected) return
    try {
      const updated = await updatePlanItem(selected.id, { photoIds: selected.photoIds.filter((id) => id !== photoId) })
      if (!updated) return
      setItems((current) => current.map((item) => item.id === updated.id ? updated : item))
      await deletePlanPhoto(photoId)
    } catch {
      onMessage('照片移除失败')
    }
  }

  const createLinkedTodo = async (event: FormEvent) => {
    event.preventDefault()
    if (!selected || !todoDraft?.text.trim() || !todoDraft.date) return
    const now = new Date().toISOString()
    const todo: TodoItem = {
      id: createId(), text: todoDraft.text.trim(), date: todoDraft.date, completed: false,
      createdAt: now, updatedAt: now, planId: selected.id,
    }
    try {
      await addTodoItem(todo)
      setLinkedTodos((current) => [...current, todo])
      setTodoDraft(null)
      onMessage('已加入 Todo')
    } catch {
      onMessage('Todo 保存失败')
    }
  }

  const toggleLinkedTodo = async (todo: TodoItem) => {
    if (todoBusyRef.current) return
    todoBusyRef.current = true
    setTodoBusy(true)
    try {
      const updated = await updateTodoItem(todo.id, { completed: !todo.completed })
      if (!updated) throw new Error('Todo 不存在')
      setLinkedTodos((current) => current.map((item) => item.id === updated.id ? updated : item))
    } catch { onMessage('Todo 状态保存失败，请重试') }
    finally { todoBusyRef.current = false; setTodoBusy(false) }
  }

  const selectTag = (tagId: string) => {
    setDraft((current) => current && { ...current, tagIds: [...new Set([...current.tagIds, tagId])] })
    setTagPickerOpen(false)
    setTagQuery('')
  }

  const normalizedTagQuery = tagQuery.trim().replace(/\s+/g, ' ')
  const matchingTag = tags.find((tag) => tag.name.toLocaleLowerCase() === normalizedTagQuery.toLocaleLowerCase())
  const availableTags = tags.filter((tag) => !draft?.tagIds.includes(tag.id)
    && tag.name.toLocaleLowerCase().includes(normalizedTagQuery.toLocaleLowerCase()))

  const createTag = async () => {
    if (!normalizedTagQuery || tagBusy) return
    if (matchingTag) { selectTag(matchingTag.id); return }
    setTagBusy(true)
    const tag: PlanTag = { id: createId(), name: normalizedTagQuery, hue: nextTagHue(tags) }
    try {
      await addPlanTag(tag)
      setTags((current) => [...current, tag])
      selectTag(tag.id)
    } catch {
      onMessage('标签保存失败')
    } finally {
      setTagBusy(false)
    }
  }

  if (editing && draft) {
    return <div className="plan-workspace plan-detail-scroll">
      <div className="plan-detail plan-editing">
        <button type="button" className="plan-back" onClick={goBack}>← 返回 Plan</button>
        <form onSubmit={(event) => { void saveDraft(event) }}>
          <div className="plan-edit-heading">
            <input ref={titleInputRef} className="plan-title-input" value={draft.title} placeholder="记下一件心动的事…" aria-label="Plan 标题"
              onChange={(event) => setDraft({ ...draft, title: event.target.value })} />
          </div>
          <div className="plan-tag-editor">
            <span className="plan-editor-label">标签</span>
            <div className="plan-tag-editor-row">
              {itemTags(draft).map((tag) => <button key={tag.id} type="button" className="plan-editor-tag plan-colored-tag"
                style={tagStyle(tag)} aria-label={`移除${tag.name}标签`}
                onClick={() => setDraft((current) => current && { ...current, tagIds: current.tagIds.filter((id) => id !== tag.id) })}>
                {tag.name}<span aria-hidden="true">×</span>
              </button>)}
              <div ref={tagPickerRef} className="plan-tag-picker" onBlur={(event) => {
                if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget as Node)) setTagPickerOpen(false)
              }} onKeyDown={(event) => {
                if (event.key === 'Escape' && tagPickerOpen) { event.preventDefault(); setTagPickerOpen(false) }
              }}>
                <button type="button" className="plan-add-tag" aria-expanded={tagPickerOpen} aria-haspopup="dialog"
                  onClick={() => setTagPickerOpen((current) => !current)}>＋ 添加标签</button>
                {tagPickerOpen && <div className="plan-tag-menu" role="dialog" aria-label="添加标签">
                  <input ref={tagInputRef} value={tagQuery} aria-label="搜索或创建标签" placeholder="搜索或创建标签"
                    onChange={(event) => setTagQuery(event.target.value)} onKeyDown={(event) => {
                      if (event.key === 'Enter') { event.preventDefault(); void createTag() }
                    }} />
                  {normalizedTagQuery && !matchingTag && <button type="button" className="plan-tag-create" disabled={tagBusy}
                    onClick={() => { void createTag() }}>＋ 创建“{normalizedTagQuery}”标签</button>}
                  {availableTags.length > 0 && <span className="plan-tag-menu-label">常用标签</span>}
                  {availableTags.map((tag) => <button key={tag.id} type="button" className="plan-tag-option"
                    onClick={() => selectTag(tag.id)}><span className="plan-tag-dot plan-colored-tag" style={tagStyle(tag)} />{tag.name}</button>)}
                  {!availableTags.length && !normalizedTagQuery && <span className="plan-tag-menu-label">输入名称创建第一个标签</span>}
                </div>}
              </div>
            </div>
          </div>
          <label className="plan-editor-label" htmlFor="plan-note">想法与备注</label>
          <textarea id="plan-note" className="plan-editor-text" value={draft.note} placeholder="可以先留空，之后再补充" onChange={(event) => setDraft({ ...draft, note: event.target.value })} />
          <label className="plan-editor-label" htmlFor="plan-source-url">来源链接（可选）</label>
          <input id="plan-source-url" className="plan-source-input" type="url" placeholder="https://" value={draft.sourceUrl || ''}
            onChange={(event) => setDraft({ ...draft, sourceUrl: event.target.value })} />
          {draft.completed && <>
            <label className="plan-editor-label" htmlFor="plan-reflection">那天的感想</label>
            <textarea id="plan-reflection" className="plan-editor-text" value={draft.reflection} placeholder="写下你的感受" onChange={(event) => setDraft({ ...draft, reflection: event.target.value })} />
          </>}
          <details className="plan-optional-fields" open={optionalOpen} onToggle={(event) => setOptionalOpen(event.currentTarget.open)}>
            <summary className="chevron-summary"><ChevronIcon direction="right" />日期与同行<span>可选</span></summary>
            <div className="plan-edit-fields">
              <div className="plan-field"><span>同行方式</span><ChoicePicker label="同行方式" value={draft.companion}
                options={companionOptions} onChange={(companion) => setDraft((current) => current && { ...current, companion })} /></div>
              <div className="plan-field"><span>活动日期</span><DatePicker label="活动日期" value={draft.eventDate} clearable placement={draft.completed ? 'above' : 'below'}
                onChange={(eventDate) => setDraft((current) => current && { ...current, eventDate })} /></div>
              <div className="plan-field"><span>计划日期</span><DatePicker label="计划日期" value={draft.plannedDate} clearable placement={draft.completed ? 'above' : 'below'}
                onChange={(plannedDate) => setDraft((current) => current && { ...current, plannedDate })} /></div>
              {draft.completed && <div className="plan-field"><span>完成日期</span><DatePicker label="完成日期" value={draft.completedDate} clearable placement="above"
                onChange={(completedDate) => setDraft((current) => current && { ...current, completedDate })} /></div>}
            </div>
          </details>
          <div className="plan-form-actions">
            <button type="button" onClick={() => creating ? goBack() : (setEditing(false), setDraft(null))}>取消</button>
            <button type="submit" className="plan-save" disabled={!draft.title.trim() || busy || tagBusy}>保存</button>
          </div>
        </form>
        {!creating && <>
          <button type="button" className="plan-delete" onClick={() => setConfirmingDeleteId(selectedId)}>删除这条 Plan</button>
          {confirmingDeleteId === selectedId && <DeleteConfirmation message={`删除「${selected?.title}」？`} busy={busy}
            onCancel={() => setConfirmingDeleteId(null)} onConfirm={() => { void removeItem() }} />}
        </>}
      </div>
    </div>
  }

  if (selected) {
    return <div className="plan-workspace plan-detail-scroll">
      <article className="plan-detail">
        <button type="button" className="plan-back" onClick={goBack}>← 返回 Plan</button>
        <div className="plan-detail-heading">
          <h1>{selected.title}</h1>
          <div className="plan-inline-actions">
            <button type="button" onClick={startEdit}>编辑</button>
            {onCheckinPlan && (
              <button type="button" onClick={() => onCheckinPlan(selected)}>去过了，打个卡</button>
            )}
            <button type="button" className={selected.completed ? undefined : 'plan-mark-complete'} onClick={() => { void setCompleted(!selected.completed) }} disabled={busy}>
              {selected.completed ? '移回心动' : '✓ 收进回忆'}
            </button>
          </div>
        </div>
        <div className="plan-detail-meta">
          <span>{selected.completed ? '回忆' : '心动'}</span>
          {selected.companion !== 'undecided' && <span>同行：{companionLabels[selected.companion]}</span>}
          {selected.completed && selected.completedDate && <span>{dateLabel(selected.completedDate)}</span>}
          {selected.eventDate && <span>活动日期：{dateLabel(selected.eventDate)}</span>}
          {selected.plannedDate && <span>计划日期：{dateLabel(selected.plannedDate)}</span>}
        </div>
        {selected.sourceUrl && <button type="button" className="plan-source-link" onClick={() => {
          try {
            const url = normalizeSourceUrl(selected.sourceUrl!)
            if (!url) return
            if (usesNativeRecordStore()) void invoke('open_external_http_url', { url }).catch(() => onMessage('来源链接打开失败'))
            else window.open(url, '_blank', 'noopener,noreferrer')
          } catch (error) { onMessage(error instanceof Error ? error.message : '来源链接无效') }
        }}>查看原内容 ↗</button>}
        {itemTags(selected).length > 0 && <div className="plan-detail-tags">
          {itemTags(selected).map((tag) => <span key={tag.id} className="plan-item-tag plan-colored-tag" style={tagStyle(tag)}>{tag.name}</span>)}
        </div>}
        {selected.completed && (!selected.reflection || !selected.photoIds.length) && <div className="plan-record-prompt">
          <strong>留下一点记录</strong>
          <p>可以补上那天的感想和照片，之后再回来看看。</p>
          <div>
            {!selected.reflection && <button type="button" onClick={startEdit}>写感想</button>}
            {!selected.photoIds.length && <button type="button" disabled={busy} onClick={() => photoInputRef.current?.click()}>添加照片</button>}
          </div>
        </div>}
        {selected.completed && <>
          {selected.photoIds.length > 0 && <div className="plan-photo-grid">
            {selected.photoIds.map((id) => <div key={id} className="plan-detail-photo">
              <Photo id={id} alt={`${selected.title}的照片`} />
              <button type="button" aria-label="移除照片" title="移除照片" onClick={() => { void removePhoto(id) }}>×</button>
            </div>)}
          </div>}
          <input ref={photoInputRef} className="plan-hidden-input" type="file" accept="image/*" multiple tabIndex={-1} aria-hidden="true" onChange={(event) => { void addPhotos(event) }} />
          {selected.photoIds.length > 0 && <button type="button" className="plan-add-photo" disabled={busy} onClick={() => photoInputRef.current?.click()}>＋ 添加照片</button>}
        </>}
        {selected.note && <section className="plan-prose-section"><h2>最初的想法</h2><p>{selected.note}</p></section>}
        {selected.completed && selected.reflection && <section className="plan-prose-section"><h2>那天的感想</h2><p>{selected.reflection}</p></section>}
        {!selected.completed && <section className="plan-todo-section">
          <button type="button" className="plan-add-todo" onClick={() => setTodoDraft({ text: '', date: selected.plannedDate || selected.eventDate || todayKey() })}>＋ 创建关联 Todo</button>
          <p>订票、约人等具体行动可以放进 Todo 日历。</p>
          {todoDraft && <form className="plan-todo-form" onSubmit={(event) => { void createLinkedTodo(event) }}>
            <input aria-label="Todo 内容" value={todoDraft.text} placeholder="例如：预约咖啡店" onChange={(event) => setTodoDraft({ ...todoDraft, text: event.target.value })} />
            <DatePicker label="Todo 日期" value={todoDraft.date} format="short"
              onChange={(date) => setTodoDraft((current) => current && { ...current, date: date || '' })} />
            <button type="submit" disabled={!todoDraft.text.trim() || !todoDraft.date}>添加</button>
            <button type="button" onClick={() => setTodoDraft(null)}>取消</button>
          </form>}
        </section>}
        {linkedTodos.length > 0 && <section className="plan-prose-section plan-linked-todos"><h2>关联的 Todo</h2>
          {linkedTodos.map((todo) => <div key={todo.id} className={`plan-linked-todo ${todo.completed ? 'is-complete' : ''}`}>
            <button type="button" className="plan-linked-status" aria-label={`${todo.completed ? '重新打开' : '完成'} ${todo.text}`} aria-pressed={todo.completed} disabled={todoBusy} onClick={() => { void toggleLinkedTodo(todo) }}>{todo.completed ? '✓' : '○'}</button>
            {onOpenTodo ? <button type="button" className="plan-linked-title" disabled={todoBusy} onClick={() => onOpenTodo(todo.id)}>{todo.text}</button> : <span className="plan-linked-title">{todo.text}</span>}
            <time dateTime={todo.date || undefined}>{todo.date ? shortDate(todo.date) : '待安排'}</time>
            {onOpenTodo && <button type="button" className="plan-linked-open" disabled={todoBusy} aria-label={`在 Todo 中打开 ${todo.text}`} onClick={() => onOpenTodo(todo.id)}>↗ Todo</button>}
          </div>)}
        </section>}
      </article>
    </div>
  }

  return <div className="plan-workspace plan-overview-scroll">
    <div className="plan-overview">
      <div className="plan-view-bar">
        <div className="plan-view-tabs" role="tablist" aria-label="Plan 状态" onKeyDown={(event) => {
          if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return
          event.preventDefault()
          const next = event.key === 'Home' ? 'wanted' : event.key === 'End' ? 'done'
            : activeTab === 'wanted' ? 'done' : 'wanted'
          setActiveTab(next)
          event.currentTarget.querySelector<HTMLButtonElement>(`#plan-${next}-tab`)?.focus()
        }}>
          <button type="button" role="tab" id="plan-wanted-tab" aria-selected={activeTab === 'wanted'}
            data-count={wanted.length || undefined}
            className={activeTab === 'wanted' ? 'is-active' : ''} onClick={() => setActiveTab('wanted')}>心动</button>
          <button type="button" role="tab" id="plan-done-tab" aria-selected={activeTab === 'done'}
            data-count={done.length || undefined}
            className={activeTab === 'done' ? 'is-active' : ''} onClick={() => setActiveTab('done')}>回忆</button>
        </div>
        <div className="plan-section-actions">
          {showCompanionFilter && <div className="plan-filter-label"><span>同行</span>
            <ChoicePicker label="按同行方式筛选" value={companionFilter} options={companionFilterOptions} onChange={setCompanionFilter} />
          </div>}
          <button type="button" className="plan-new-button" onClick={startCreate}>＋ 新增</button>
        </div>
      </div>
      {tags.length > 0 && <div className="plan-tag-filters" role="group" aria-label="按标签筛选">
        <button type="button" className={`plan-filter-chip plan-filter-all${activeTagId === null ? ' is-active' : ''}`}
          aria-pressed={activeTagId === null} onClick={() => setActiveTagId(null)}>全部</button>
        {tags.map((tag) => <button key={tag.id} type="button" className={`plan-filter-chip plan-colored-tag${activeTagId === tag.id ? ' is-active' : ''}`}
          style={tagStyle(tag)} aria-pressed={activeTagId === tag.id} onClick={() => setActiveTagId(tag.id)}>{tag.name}</button>)}
      </div>}
      {activeTab === 'wanted' ? <section id="plan-wanted-panel" className="plan-wanted-section" role="tabpanel" aria-labelledby="plan-wanted-tab">
        {wanted.length ? <div className="plan-wanted-grid">
          {wanted.map((item) => <button key={item.id} type="button" className="plan-wanted-item" onClick={() => openItem(item)}>
            <span className="plan-wanted-main">
              <strong>{renderSearchHighlight(item.title, needle)}</strong>
              {item.note && <span className="plan-wanted-note">{renderSearchHighlight(item.note, needle)}</span>}
              {(itemTags(item).length > 0 || item.sourceUrl) && <span className="plan-wanted-meta">
                {itemTags(item).map((tag) => <span key={tag.id} className="plan-item-tag plan-colored-tag" style={tagStyle(tag)}>{renderSearchHighlight(tag.name, needle)}</span>)}
                {item.sourceUrl && <span className="plan-item-source-badge">↗ 来源链接</span>}
              </span>}
            </span>
            <span className="plan-wanted-trailing">
              {(item.plannedDate || item.eventDate) && <span className="plan-wanted-date">{shortDate(item.plannedDate || item.eventDate!)}</span>}
              {item.companion !== 'undecided' && <span>{companionLabels[item.companion]}</span>}
              <ChevronIcon direction="right" />
            </span>
          </button>)}
        </div> : <div className="plan-empty">{needle || companionFilter !== 'all' || activeTagId ? <p>没有符合条件的心动事项</p> : <><strong>还没有心动事项</strong><p>想到想去的地方或想体验的事，就记在这里。</p><button type="button" onClick={startCreate}>＋ 记一件心动的事</button></>}</div>}
      </section> : <section id="plan-done-panel" className="plan-done-section" role="tabpanel" aria-labelledby="plan-done-tab">
        {done.length ? <div className="plan-gallery">
          {done.map((item) => <button key={item.id} type="button" className={`plan-gallery-item ${item.photoIds.length ? '' : 'is-text-only'}`} onClick={() => openItem(item)}>
            {item.photoIds[0] && <Photo id={item.photoIds[0]} preview alt={`${item.title}的封面照片`} className="plan-gallery-cover" />}
            <strong>{renderSearchHighlight(item.title, needle)}</strong>
            {itemTags(item).length > 0 && <span className="plan-gallery-tags">
              {itemTags(item).map((tag) => <span key={tag.id} className="plan-item-tag plan-colored-tag" style={tagStyle(tag)}>{renderSearchHighlight(tag.name, needle)}</span>)}
            </span>}
            {!item.photoIds.length && (item.reflection || item.note) && <p>{renderSearchHighlight(item.reflection || item.note, needle)}</p>}
            <small>{item.completedDate ? shortDate(item.completedDate) : '已完成'}</small>
          </button>)}
        </div> : <div className="plan-empty">{needle || companionFilter !== 'all' || activeTagId ? <p>没有符合条件的回忆</p> : <><strong>完成的心动事项会留在这里</strong><p>收进回忆后，可以继续添加照片和感想。</p></>}</div>}
      </section>
      }
    </div>
  </div>
}
