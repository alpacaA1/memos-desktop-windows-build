import { useEffect, useId, useRef, useState } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { getPlanItems, getPlanTags, getSavedMemos, getSettings, getTodoItems } from '../shared/settings'
import { getRecordHistory, saveReviewedRecord } from '../shared/local-record-store'
import { isRecordOlderThanDays, RECORD_LABELS, recordTitle, searchRecords, type RecordHistory, type SearchEntry } from '../shared/record-tools'
import type { SyncChange, SyncRecord, SyncRecordKind } from '../shared/sync-journal'
import { usesNativeRecordStore } from '../shared/storage-adapter'
import { formatMemo } from '../shared/memo-format'
import { getPlanPhotoForDisplay } from '../shared/plan-photos'
import { ChoicePicker } from './ChoicePicker'
import { DatePicker } from './DatePicker'
import { DeleteConfirmation } from './DeleteConfirmation'

export type RecordToolMode = 'search' | 'conflicts' | 'trash' | 'history'
const modes = { search: '统一搜索', conflicts: '同步冲突', trash: '回收站', history: '历史版本' } as const
const kindOptions = [{ value: 'all', label: '全部类型' }, { value: 'memo', label: 'Memo' }, { value: 'todo', label: 'Todo' }, { value: 'plan', label: 'Plan' }, { value: 'tag', label: '标签' }]
const errorText = (cause: unknown) => cause instanceof Error ? cause.message : String(cause)
const wording = (event: SyncChange) => event.operation === 'put' ? recordTitle(event.kind, event.value) : '删除版本'

function RecordPhoto({ id }: { id: string }) {
  const [url, setUrl] = useState('')
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    let active = true, objectUrl = ''
    void getPlanPhotoForDisplay(id).then((blob) => {
      if (!active) return
      if (!blob) { setFailed(true); return }
      objectUrl = URL.createObjectURL(blob); setUrl(objectUrl)
    }).catch(() => { if (active) setFailed(true) })
    return () => { active = false; if (objectUrl) URL.revokeObjectURL(objectUrl) }
  }, [id])
  return url && !failed ? <img src={url} alt="此版本的照片" onError={() => setFailed(true)} /> : <span>{failed ? '照片读取失败' : '照片加载中…'}</span>
}

function VersionPreview({ version }: { version: SyncChange }) {
  if (version.operation === 'delete') return <p>这个版本删除了记录。</p>
  const value = version.value
  if (version.kind === 'memo') {
    const memo = value as SyncRecord['memo']
    return <><p className="record-version-text">{memo.body}</p>{memo.pinned && <small>已置顶</small>}
      {!!memo.photoIds?.length && <div className="record-version-photos">{memo.photoIds.map((id) => <RecordPhoto key={id} id={id} />)}</div>}</>
  }
  if (version.kind === 'todo') {
    const todo = value as SyncRecord['todo']
    return <><p className="record-version-text">{todo.text}</p><small>{todo.date || '待安排'} · {todo.completed ? '已完成' : '未完成'}</small></>
  }
  if (version.kind === 'plan') {
    const plan = value as SyncRecord['plan']
    return <><strong>{plan.title}</strong><p className="record-version-text">{plan.note}</p><p className="record-version-text">{plan.reflection}</p>
      <small>{plan.completed ? '回忆' : '心动'} · {plan.completedDate || plan.plannedDate || plan.eventDate || '未定日期'} · {{ undecided: '同行未定', solo: '一个人', together: '一起' }[plan.companion]}</small>
      {!!plan.photoIds.length && <div className="record-version-photos">{plan.photoIds.map((id) => <RecordPhoto key={id} id={id} />)}</div>}</>
  }
  if (version.kind === 'place') {
    const place = value as SyncRecord['place']
    return <><strong>{place.name}</strong>{place.note && <p className="record-version-text">{place.note}</p>}
      <small>{place.area || place.city} · {place.lat.toFixed(5)}, {place.lng.toFixed(5)}</small></>
  }
  if (version.kind === 'visit') {
    const visit = value as SyncRecord['visit']
    return <>{visit.text && <p className="record-version-text">{visit.text}</p>}
      <small>{visit.date} · {{ undecided: '同行未定', solo: '一个人', together: '一起' }[visit.companion]}</small>
      {!!visit.photoIds.length && <div className="record-version-photos">{visit.photoIds.map((id) => <RecordPhoto key={id} id={id} />)}</div>}</>
  }
  const tag = value as SyncRecord['tag']
  return <p><span className="record-tag-color" style={{ background: `hsl(${tag.hue} 65% 60%)` }} />{tag.name}</p>
}

const TRASH_AUTO_HIDE_KEY = 'memos_trash_auto_hide_30d'
const TRASH_RETENTION_DAYS = 30

export function RecordTools({ initialMode, initialRecordId, onClose, onOpenRecord, onMessage, onBusyChange }: {
  initialMode: RecordToolMode; initialRecordId?: string
  onClose: () => void; onOpenRecord: (entry: SearchEntry) => void; onMessage: (text: string) => void
  onBusyChange?: (busy: boolean) => void
}) {
  const [mode, setMode] = useState(initialMode)
  const [query, setQuery] = useState('')
  const [kind, setKind] = useState('all')
  const [tag, setTag] = useState('')
  const [from, setFrom] = useState<string>()
  const [to, setTo] = useState<string>()
  const [data, setData] = useState<Parameters<typeof searchRecords>[0]>({ memos: [], todos: [], plans: [], tags: [] })
  const [history, setHistory] = useState<RecordHistory[]>([])
  const [selected, setSelected] = useState<RecordHistory>()
  const [source, setSource] = useState<SyncChange>()
  const [draft, setDraft] = useState<SyncRecord[SyncRecordKind]>()
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [confirming, setConfirming] = useState(false)
  const [hideOlderTrash, setHideOlderTrash] = useState(() => {
    try { return localStorage.getItem(TRASH_AUTO_HIDE_KEY) === 'true' } catch { return false }
  })
  const busyRef = useRef(false)
  const page = useRef<HTMLElement>(null)
  const loadSequence = useRef(0)
  const titleId = useId()
  const native = usesNativeRecordStore()
  const refresh = async () => {
    const sequence = ++loadSequence.current
    setLoading(true); setError('')
    try {
      const [memos, todos, plans, tags, records] = await Promise.all([getSavedMemos(), getTodoItems(), getPlanItems(), getPlanTags(), getRecordHistory()])
      if (sequence !== loadSequence.current) return
      setData({ memos: memos.map((memo) => ({ ...memo, id: memo.id || memo.path })), todos, plans, tags }); setHistory(records)
      if (initialRecordId && !selected) setSelected(records.find((record) => record.kind === 'memo' && record.recordId === initialRecordId))
    } catch (cause) { if (sequence === loadSequence.current) setError(errorText(cause)) }
    finally { if (sequence === loadSequence.current) setLoading(false) }
  }
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null
    void refresh()
    page.current?.querySelector<HTMLInputElement>('input[type="search"]')?.focus()
    return () => { loadSequence.current++; if (previous?.isConnected) previous.focus() }
  }, [])

  const choose = (version: SyncChange) => {
    setSource(version); setDraft(version.operation === 'put' ? structuredClone(version.value) : undefined); setError('')
  }
  const patch = (value: Record<string, unknown>) => setDraft((current) => current ? { ...current, ...value } as SyncRecord[SyncRecordKind] : current)
  const commitReviewed = async (
    target: RecordHistory,
    sourceChange: SyncChange,
    nextDraft?: SyncRecord[SyncRecordKind],
    notice?: string,
  ) => {
    if (busyRef.current) return
    busyRef.current = true; setBusy(true); onBusyChange?.(true); setError(''); setConfirming(false)
    try {
      const value = await saveReviewedRecord(target, sourceChange.changeId, nextDraft)
      let secondaryError = ''
      if (target.kind === 'memo') {
        try {
          const settings = await getSettings()
          if (value) {
            const memo = value as SyncRecord['memo']
            const written = await invoke('save_local_memo', { dir: settings.localMemosDir, filename: memo.path, content: formatMemo(memo, new Date(memo.savedAt)), record: memo })
            if (!written) secondaryError = '；Markdown 副本待更新'
          } else {
            const old = target.versions.find((version) => version.operation === 'put')
            if (old?.operation === 'put') await invoke('delete_local_memo_if_deleted', { dir: settings.localMemosDir, filename: (old.value as SyncRecord['memo']).path, recordId: target.recordId })
          }
        } catch { secondaryError = '；Markdown 副本更新失败，可重新保存后重试' }
      }
      setSelected(undefined); setSource(undefined); setDraft(undefined)
      await refresh()
      onMessage(`${notice || (mode === 'conflicts' ? '冲突已处理' : '记录已恢复')}，等待同步${secondaryError}`)
    } catch (cause) { setError(errorText(cause)) }
    finally { busyRef.current = false; setBusy(false); onBusyChange?.(false) }
  }
  const save = async () => {
    if (!selected || !source) return
    await commitReviewed(selected, source, draft)
  }
  const tagOptions = [{ value: '', label: '全部标签' }, ...[...new Set([...data.memos.flatMap((memo) => memo.tags), ...data.tags.map((item) => item.name)])].sort().map((name) => ({ value: name, label: name }))]
  const results = searchRecords(data, query, { kind, tag, from, to })
  const conflictForResult = (entry: SearchEntry) => history.find((record) => record.kind === entry.kind && record.conflicted
    && (record.recordId === entry.id || record.heads.some((head) => entry.id === `conflict-${head}`)))
  const matchedRecords = history.filter((record) => (kind === 'all' || record.kind === kind)
    && (mode === 'conflicts' ? record.conflicted : mode === 'trash' ? record.deleted && !record.conflicted : true)
    && record.versions.some((version) => version.operation === 'put' && recordTitle(record.kind, version.value).toLocaleLowerCase().includes(query.trim().toLocaleLowerCase())))
  const hiddenTrashCount = mode === 'trash' && hideOlderTrash
    ? matchedRecords.filter((record) => isRecordOlderThanDays(record, TRASH_RETENTION_DAYS)).length
    : 0
  const records = mode === 'trash' && hideOlderTrash
    ? matchedRecords.filter((record) => !isRecordOlderThanDays(record, TRASH_RETENTION_DAYS))
    : matchedRecords
  const toggleHideOlderTrash = (checked: boolean) => {
    setHideOlderTrash(checked)
    try { localStorage.setItem(TRASH_AUTO_HIDE_KEY, String(checked)) } catch { /* ignore storage errors */ }
  }
  const versions = selected?.versions.filter((version) => mode !== 'conflicts' || selected.heads.includes(version.changeId)) || []
  const conflictCount = history.filter((record) => record.conflicted).length
  return <main className="record-tools-page" ref={page} aria-labelledby={titleId} aria-busy={busy || loading}>
      <header className="record-tools-heading"><h1 id={titleId}>记录中心</h1><span>统一搜索 <kbd>⌘ / Ctrl K</kbd></span></header>
      <nav className="record-tools-tabs" aria-label="记录中心模块">{Object.entries(modes).map(([value, label]) => <button type="button" key={value} disabled={busy} aria-pressed={mode === value} onClick={() => {
        setMode(value as RecordToolMode); if (value === 'search' && kind === 'tag') setKind('all'); setSelected(undefined); setSource(undefined); setDraft(undefined); setError('')
      }}>{label}{value === 'conflicts' && conflictCount > 0 && <span className="record-tools-count">{conflictCount}</span>}</button>)}</nav>
      {!selected && <div className="record-tools-filters">
        <input type="search" autoFocus aria-label="搜索所有记录" placeholder={mode === 'search' ? '搜索内容或标签…' : '搜索记录名称…'} value={query} onChange={(event) => setQuery(event.target.value)} />
        <ChoicePicker label="记录类型" value={kind} options={mode === 'search' ? kindOptions.filter((option) => option.value !== 'tag') : kindOptions} onChange={setKind} />
        {mode === 'search' && <><ChoicePicker label="筛选标签" value={tag} options={tagOptions} onChange={setTag} />
          <DatePicker label="开始日期" value={from} onChange={setFrom} clearable /><DatePicker label="结束日期" value={to} onChange={setTo} clearable />
          {(tag || from || to || kind !== 'all') && <button type="button" onClick={() => { setKind('all'); setTag(''); setFrom(undefined); setTo(undefined) }}>清除筛选</button>}</>}
      </div>}
      {error && <div className="record-tools-error" role="alert">{error}<button type="button" disabled={busy} onClick={() => { setSelected(undefined); setSource(undefined); setDraft(undefined); void refresh() }}>重新读取</button></div>}
      <div className="record-tools-scroll">
        {loading ? <p role="status">正在读取…</p> : selected ? <>
          <button type="button" className="record-tools-back" disabled={busy} onClick={() => { setSelected(undefined); setSource(undefined); setDraft(undefined) }}>← 返回列表</button>
          <p className="record-tools-note">{mode === 'conflicts' ? '选择一个版本作为基础，再编辑合并。照片、日期和关联沿用所选版本，旧版本会保留。' : '选择旧版本恢复为当前内容，已有历史会保留。'}</p>
          {selected.conflicted && mode !== 'conflicts' && <p>此记录有冲突，请先在同步冲突中处理。</p>}
          <div className="record-tools-versions">{versions.map((version, index) => <section key={version.changeId} className={source?.changeId === version.changeId ? 'is-selected' : ''}>
            <h3>{version.operation === 'delete' ? '删除版本' : `版本 ${versions.length - index}`}{selected.heads.includes(version.changeId) ? ' · 当前' : ''}</h3>
            <small title={version.deviceId}>设备 {version.deviceId}</small><VersionPreview version={version} />
            {version.operation === 'put' && version.kind !== 'tag' && <small>{new Date((version.value as SyncRecord['todo']).updatedAt || (version.value as SyncRecord['memo']).savedAt || '').toLocaleString('zh-CN')}</small>}
            <button type="button" disabled={busy || selected.conflicted && mode !== 'conflicts' || mode !== 'conflicts' && version.operation === 'delete'} aria-pressed={source?.changeId === version.changeId} onClick={() => choose(version)}>{source?.changeId === version.changeId ? '已选择' : mode === 'conflicts' ? '使用此版本' : version.operation === 'delete' ? '删除记录' : '选择恢复此版本'}</button>
          </section>)}</div>
          {source && <fieldset className="record-tools-editor" disabled={busy}>
            <legend>{source.operation === 'delete' ? '将保留删除结果' : mode === 'conflicts' ? '最终内容' : '恢复内容'}</legend>
            {draft && selected.kind === 'memo' && (() => {
              const memoDraft = draft as SyncRecord['memo']
              const branchPhotoIds = [...new Set(versions.flatMap((version) => version.operation === 'put' ? ((version.value as SyncRecord['memo']).photoIds || []) : []))]
              const draftPhotoIds = memoDraft.photoIds || []
              return <><label>正文<textarea aria-label="最终 Memo 正文" value={memoDraft.body} onChange={(event) => patch({ body: event.target.value })} /></label>
                <label className="record-tools-check"><input type="checkbox" checked={Boolean(memoDraft.pinned)} onChange={(event) => patch({ pinned: event.target.checked ? true : undefined })} />置顶 Memo</label>
                {!!branchPhotoIds.length && <div className="record-tools-photos">{branchPhotoIds.map((id, index) => <label key={id} className="record-tools-check"><input type="checkbox" checked={draftPhotoIds.includes(id)} onChange={(event) => {
                  const nextIds = event.target.checked ? [...draftPhotoIds, id] : draftPhotoIds.filter((photoId) => photoId !== id)
                  const uri = `memo-photo://${id}`
                  const nextBody = event.target.checked && !memoDraft.body.includes(uri)
                    ? `${memoDraft.body}${memoDraft.body.endsWith('\n') || !memoDraft.body ? '' : '\n'}![图片 ${index + 1}](${uri})`
                    : memoDraft.body
                  patch({ photoIds: nextIds.length ? nextIds : undefined, body: nextBody })
                }} />保留照片 {index + 1}<RecordPhoto id={id} /></label>)}</div>}</>
            })()}
            {draft && selected.kind === 'todo' && <><label>任务<textarea aria-label="最终 Todo 内容" value={(draft as SyncRecord['todo']).text} onChange={(event) => patch({ text: event.target.value })} /></label>
              <DatePicker label="任务日期" value={(draft as SyncRecord['todo']).date} onChange={(date) => patch({ date: date || '' })} clearable placement="above" />
              <label className="record-tools-check"><input type="checkbox" checked={(draft as SyncRecord['todo']).completed} onChange={(event) => patch({ completed: event.target.checked })} />已完成</label></>}
            {draft && selected.kind === 'plan' && <><label>标题<input aria-label="最终 Plan 标题" value={(draft as SyncRecord['plan']).title} onChange={(event) => patch({ title: event.target.value })} /></label>
              <label>想法<textarea aria-label="最终 Plan 想法" value={(draft as SyncRecord['plan']).note} onChange={(event) => patch({ note: event.target.value })} /></label>
              <label>感想<textarea aria-label="最终 Plan 感想" value={(draft as SyncRecord['plan']).reflection} onChange={(event) => patch({ reflection: event.target.value })} /></label>
              <div className="record-tools-photos">{[...new Set(versions.flatMap((version) => version.operation === 'put' ? (version.value as SyncRecord['plan']).photoIds : []))].map((id, index) => <label key={id} className="record-tools-check"><input type="checkbox" checked={(draft as SyncRecord['plan']).photoIds.includes(id)} onChange={(event) => patch({ photoIds: event.target.checked ? [...(draft as SyncRecord['plan']).photoIds, id] : (draft as SyncRecord['plan']).photoIds.filter((photoId) => photoId !== id) })} />保留照片 {index + 1}<RecordPhoto id={id} /></label>)}</div></>}
            {draft && selected.kind === 'tag' && <><label>名称<input aria-label="最终标签名称" value={(draft as SyncRecord['tag']).name} onChange={(event) => patch({ name: event.target.value })} /></label>
              <label>颜色<input type="range" min="0" max="360" aria-label="最终标签颜色" value={(draft as SyncRecord['tag']).hue} onChange={(event) => patch({ hue: Number(event.target.value) })} /></label></>}
          </fieldset>}
        </> : mode === 'search' ? <>
          <p className="record-tools-note">{results.length} 条结果{from && to && from > to ? ' · 开始日期不能晚于结束日期' : ''}</p>
          {results.map((entry) => <button type="button" key={`${entry.kind}-${entry.id}`} className="record-tools-row" onClick={() => { const conflict = conflictForResult(entry); if (conflict) { setMode('conflicts'); setSelected(conflict); setSource(undefined); setDraft(undefined) } else { onOpenRecord(entry); onClose() } }}>
            <span><strong>{entry.title}</strong><small>{entry.text.slice(0, 150)}</small></span><span>{RECORD_LABELS[entry.kind]}{conflictForResult(entry) && ' · 同步冲突'}<small>{entry.date || '待安排'}{entry.tags.length ? ` · ${entry.tags.join('、')}` : ''}</small></span>
          </button>)}{!results.length && <p className="record-tools-note">没有找到符合条件的记录。</p>}
        </> : <>
          {!native && <p className="record-tools-note">冲突和历史保存在桌面端原生日志中，请在桌面应用中打开。</p>}
          {records.map((record) => {
            const latest = record.versions.find((version) => version.operation === 'put')
            return <div className="record-tools-row-wrap" key={`${record.kind}-${record.recordId}`}>
              <button type="button" className="record-tools-row" onClick={() => { setSelected(record); setSource(undefined); setDraft(undefined) }}>
                <span><strong>{latest ? wording(latest) : record.recordId}</strong><small>{record.conflicted ? '多个版本需要处理' : record.deleted ? '已删除，可恢复' : `${record.versions.length} 个历史版本`}</small></span><span>{RECORD_LABELS[record.kind]}</span>
              </button>
              {mode === 'trash' && latest?.operation === 'put' && <button type="button" className="record-tools-quick-restore" disabled={busy} onClick={() => { void commitReviewed(record, latest, latest.value, '记录已恢复') }}>恢复</button>}
            </div>
          })}
          {!records.length && <p className="record-tools-note">{mode === 'conflicts' ? '没有需要处理的同步冲突。' : mode === 'trash' ? '回收站为空。' : '还没有可查看的历史版本。'}</p>}
          {mode === 'trash' && <div className="record-tools-trash-options">
            <label className="record-tools-check"><input type="checkbox" checked={hideOlderTrash} onChange={(event) => toggleHideOlderTrash(event.target.checked)} />超过 {TRASH_RETENTION_DAYS} 天自动移出列表（按最后修改时间）</label>
            <p className="record-tools-note">保留日志和照片原图，不自动清空{hiddenTrashCount > 0 ? `；当前已隐藏 ${hiddenTrashCount} 条超过 ${TRASH_RETENTION_DAYS} 天的记录` : ''}。删除与编辑并发的记录请在同步冲突中处理。</p>
          </div>}
        </>}
      </div>
      {selected && source && <footer className="record-tools-footer"><button type="button" disabled={busy} onClick={() => setConfirming(true)}>{busy ? '保存中…' : source.operation === 'delete' ? '确认保留删除' : mode === 'conflicts' ? '确认合并并同步' : '恢复此版本'}</button></footer>}
      {confirming && <DeleteConfirmation message={source?.operation === 'delete' ? '确认保留删除结果？' : mode === 'conflicts' ? '确认保存合并结果？' : '恢复为当前版本？'} detail="操作会写入新版本并等待同步，已存在的历史版本会保留。" destructive={source?.operation === 'delete'} confirmLabel="确认保存" onCancel={() => setConfirming(false)} onConfirm={() => { void save() }} busy={busy} />}
  </main>
}
