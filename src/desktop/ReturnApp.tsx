import { useCallback, useEffect, useRef, useState } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { usesNativeRecordStore } from '../shared/storage-adapter'
import { ChoicePicker } from './ChoicePicker'
import { ChevronIcon } from './ChevronIcon'
import { formatShortcut, isWindowsDesktop } from '../shared/platform'
import {
  appendReturnWording, getReturnEntries, getReturnWordings, makeReturnEntry,
  RETURN_CHANGED_EVENT, RETURN_CLOSENESS, RETURN_SOURCES,
  reviewReturnWording, saveReturnEntry, setReturnClaim, setReturnRevisit,
  type ReturnEntry, type ReturnSource,
} from '../shared/return-store'

const errorText = (error: unknown) => error instanceof Error ? error.message : String(error)
const dateText = (date: string) => new Date(date).toLocaleString('zh-CN', { year: 'numeric', month: 'long', day: 'numeric', hour: '2-digit', minute: '2-digit' })
const sourceOptions = Object.entries(RETURN_SOURCES).map(([value, label]) => ({ value: value as ReturnSource, label }))

function readDraft(key: string): string {
  try { return sessionStorage.getItem(key) ?? '' } catch { return '' }
}
function writeDraft(key: string, value: string) {
  try { if (value) sessionStorage.setItem(key, value); else sessionStorage.removeItem(key) } catch { /* An in-memory draft still remains. */ }
}

async function openReturn(reflect: boolean) {
  if (usesNativeRecordStore()) await invoke('open_return_window', { reflect })
  else window.location.assign(`?view=${reflect ? 'return' : 'return-capture'}`)
}

function ReturnHeader({ capture, embedded, onCapture }: {
  capture?: boolean; embedded?: boolean; onCapture?: () => void
}) {
  return <header className={`return-topbar ${embedded ? 'return-page-header' : ''}`} onMouseDown={(event) => {
    if (!embedded && event.button === 0 && event.target === event.currentTarget && usesNativeRecordStore()) void invoke('start_drag').catch(() => {})
  }}>
    <h1>Return / 回来</h1>
    {!capture && <button type="button" className="return-primary" onClick={onCapture}>留一句</button>}
  </header>
}

function ReturnCapture({ embedded = false, onBack }: { embedded?: boolean; onBack?: () => void }) {
  const [text, setText] = useState(() => readDraft('return-capture-text'))
  const [source, setSource] = useState<ReturnSource>(() => {
    const saved = readDraft('return-capture-source')
    return Object.prototype.hasOwnProperty.call(RETURN_SOURCES, saved) ? saved as ReturnSource : 'self'
  })
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const [message, setMessage] = useState('')
  const input = useRef<HTMLTextAreaElement>(null)
  const savingRef = useRef(false)
  const pending = useRef<ReturnEntry>()
  useEffect(() => writeDraft('return-capture-text', text), [text])
  useEffect(() => writeDraft('return-capture-source', source), [source])
  useEffect(() => {
    const focus = () => input.current?.focus()
    focus()
    window.addEventListener('focus', focus)
    return () => window.removeEventListener('focus', focus)
  }, [])

  const save = async () => {
    if (savingRef.current || !text.trim()) return
    savingRef.current = true
    setSaving(true); setError(''); setMessage('')
    try {
      pending.current ??= makeReturnEntry(text, source)
      await saveReturnEntry(pending.current)
      pending.current = undefined
      setText(''); setSource('self')
      writeDraft('return-capture-text', '')
      writeDraft('return-capture-source', '')
      if (embedded) onBack?.()
      else if (usesNativeRecordStore()) {
        try { await invoke('hide_window') } catch { setMessage('已留下，可以关闭窗口了。') }
      } else { setMessage('已留下。'); input.current?.focus() }
    } catch (error) { setError(errorText(error)) }
    finally { savingRef.current = false; setSaving(false) }
  }

  return <div className={`main-interface return-interface return-capture ${embedded ? 'return-page' : ''} ${isWindowsDesktop() ? 'is-windows' : ''}`} onKeyDown={(event) => {
    if (event.nativeEvent.isComposing) return
    if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') { event.preventDefault(); void save() }
    if (event.key === 'Escape' && !savingRef.current) {
      if (embedded) onBack?.()
      else if (usesNativeRecordStore()) void invoke('hide_window').catch((error) => setError(errorText(error)))
    }
  }}>
    <ReturnHeader capture embedded={embedded} />
    <form className="return-capture-form" onSubmit={(event) => { event.preventDefault(); void save() }}>
      <label className="return-capture-label" htmlFor="return-capture-text">想留下一句什么？</label>
      <textarea id="return-capture-text" ref={input} className="return-textarea" value={text} maxLength={20000}
        disabled={saving} placeholder="一点感受，或一句想再看看的话……"
        onChange={(event) => { pending.current = undefined; setText(event.target.value); setMessage('') }} />
      <details className="return-source-picker">
        <summary className="chevron-summary"><ChevronIcon direction="right" />来源（可选）</summary>
        <fieldset className="return-source-field" disabled={saving}>
          <ChoicePicker label="这句话的来源" value={source} options={sourceOptions}
            onChange={(value) => { pending.current = undefined; setSource(value) }} />
        </fieldset>
      </details>
      {error && <p className="return-error" role="alert">{error}</p>}
      {message && <p className="return-message" role="status">{message}</p>}
      <footer className="return-capture-footer">
        <button type="button" className="return-link" disabled={saving} onClick={() => {
          if (embedded) onBack?.()
          else void openReturn(true).catch((error) => setError(errorText(error)))
        }}>{embedded ? '← 回看' : '回看 →'}</button>
        <button type="submit" className="return-primary" disabled={saving || !text.trim()}>{saving ? '正在留下…' : '留下'}<span aria-hidden="true">{formatShortcut('⌘ ↵')}</span></button>
      </footer>
    </form>
  </div>
}

type Selection = { entryId: string; wordingId: string }

function ReturnReflection({ embedded = false, onCapture }: { embedded?: boolean; onCapture?: () => void }) {
  const [entries, setEntries] = useState<ReturnEntry[]>([])
  const [loaded, setLoaded] = useState(false)
  const [error, setError] = useState('')
  const [message, setMessage] = useState('')
  const [archive, setArchive] = useState(false)
  const [selection, setSelection] = useState<Selection | null>(null)
  const [busy, setBusy] = useState(false)
  const busyRef = useRef(false)
  const refreshSequence = useRef(0)
  const refresh = useCallback(async () => {
    const sequence = ++refreshSequence.current
    try {
      const next = await getReturnEntries()
      if (sequence !== refreshSequence.current) return
      setEntries(next); setLoaded(true); setError('')
    } catch (error) { if (sequence === refreshSequence.current) setError(errorText(error)) }
  }, [])
  useEffect(() => {
    const changed = () => { void refresh() }
    const storageChanged = (event: StorageEvent) => {
      if (event.key === 'memos_return_revision' || event.key === 'memos_return_preview_v1' || event.key === null) changed()
    }
    changed()
    window.addEventListener('focus', changed)
    window.addEventListener(RETURN_CHANGED_EVENT, changed)
    window.addEventListener('storage', storageChanged)
    return () => {
      refreshSequence.current++
      window.removeEventListener('focus', changed)
      window.removeEventListener(RETURN_CHANGED_EVENT, changed)
      window.removeEventListener('storage', storageChanged)
    }
  }, [refresh])

  const persist = async (work: () => Promise<ReturnEntry>, onSaved?: (entry: ReturnEntry) => void) => {
    if (busyRef.current) return
    busyRef.current = true; setBusy(true); setError(''); setMessage('')
    try {
      const next = await work()
      setEntries((current) => current.map((entry) => entry.id === next.id ? next : entry))
      onSaved?.(next)
      setMessage('已保留。')
    } catch (error) { setError(errorText(error)) }
    finally { busyRef.current = false; setBusy(false) }
  }

  const select = (entryId: string, wordingId = 'original') => { setSelection({ entryId, wordingId }); setMessage('') }
  const selected = selection ? entries.find((entry) => entry.id === selection.entryId) : undefined
  const claims = entries.flatMap((entry) => getReturnWordings(entry).filter((wording) => entry.claimedIds.includes(wording.id)).map((wording) => ({ entry, wording })))
  const revisits = entries.filter((entry) => entry.revisit)
  const row = (entry: ReturnEntry, wordingId = 'original', source = false) => {
    const wording = getReturnWordings(entry).find((item) => item.id === wordingId)!
    return <button type="button" className="return-sentence-row" key={`${entry.id}-${wordingId}`} onClick={() => select(entry.id, wordingId)}>
      <span><span className="return-sentence">{wording.text}</span>
        {source && entry.source !== 'self' && <small>来自 {RETURN_SOURCES[entry.source]}</small>}
      </span><span className="return-row-action">再看看</span>
    </button>
  }

  return <div className={`main-interface return-interface return-reflection ${embedded ? 'return-page' : ''} ${isWindowsDesktop() ? 'is-windows' : ''}`}>
    <ReturnHeader embedded={embedded} onCapture={() => {
      if (embedded) onCapture?.()
      else void openReturn(false).catch((error) => setError(errorText(error)))
    }} />
    <main className="return-reading-space">
      {error && <div className="return-error" role="alert"><p>{error}</p><button type="button" className="return-link" onClick={() => { void refresh() }}>重新读取</button></div>}
      {!loaded && !error && <p className="return-muted" role="status">正在读取…</p>}
      {loaded && (selected && selection ? <ReturnDetail entry={selected} wordingId={selection.wordingId} busy={busy}
        persist={persist} onSelect={(wordingId) => select(selected.id, wordingId)}
        onBack={() => { setSelection(null); setMessage('') }} /> : archive ? <>
        <button type="button" className="return-back" onClick={() => setArchive(false)}>← 回看</button>
        <h2>留下的话</h2>
        {entries.length ? entries.map((entry, index) => {
          const day = new Date(entry.createdAt).toLocaleDateString('zh-CN', { year: 'numeric', month: 'long', day: 'numeric' })
          const previousDay = index ? new Date(entries[index - 1].createdAt).toLocaleDateString('zh-CN', { year: 'numeric', month: 'long', day: 'numeric' }) : ''
          return <section className="return-archive-group" key={entry.id}>{day !== previousDay && <h3 className="return-date-heading">{day}</h3>}{row(entry, 'original', true)}</section>
        }) : <p className="return-empty">还没有留下的话。有想留下的，再写一句就好。</p>}
      </> : <>
        <section className="return-home-section" aria-labelledby="return-claimed-heading">
          <h2 id="return-claimed-heading">现在读起来还像我的</h2>
          {claims.length ? claims.map(({ entry, wording }) => row(entry, wording.id)) : <p className="return-empty">这里可以先空着。</p>}
        </section>
        {!!revisits.length && <section className="return-home-section" aria-labelledby="return-revisit-heading">
          <h2 id="return-revisit-heading">还想再看看</h2>
          {revisits.map((entry) => row(entry, 'original', true))}
        </section>}
        <button type="button" className="return-link return-archive-link" onClick={() => { setArchive(true); setMessage('') }}>看看留下的话 →</button>
      </>)}
      {message && <p className="return-message" role="status">{message}</p>}
    </main>
  </div>
}

function ReturnDetail({ entry, wordingId, busy, persist, onSelect, onBack }: {
  entry: ReturnEntry; wordingId: string; busy: boolean
  persist: (work: () => Promise<ReturnEntry>, onSaved?: (entry: ReturnEntry) => void) => Promise<void>
  onSelect: (id: string) => void; onBack: () => void
}) {
  const wordings = getReturnWordings(entry)
  const wording = wordings.find((item) => item.id === wordingId) ?? wordings[0]
  const [draft, setDraft] = useState(() => readDraft(`return-wording-${entry.id}`))
  useEffect(() => writeDraft(`return-wording-${entry.id}`, draft), [entry.id, draft])
  const latestReview = [...entry.reviews].reverse().find((review) => review.wordingId === wording.id)
  const claimed = entry.claimedIds.includes(wording.id)
  const history = [...wordings.map((item) => ({ type: 'wording' as const, ...item })),
    ...entry.reviews.map((review) => ({ type: 'review' as const, ...review }))].sort((a, b) => a.createdAt.localeCompare(b.createdAt))

  return <article className="return-detail">
    <button type="button" className="return-back" disabled={busy} onClick={onBack}>← 返回</button>
    <p className="return-detail-sentence">{wording.text}</p>
    <p className="return-detail-source">{wording.original ? `最初留下的 · ${RETURN_SOURCES[entry.source]}` : '我的另一种说法'} · {dateText(wording.createdAt)}</p>
    <section className="return-detail-section">
      <h2>这句话现在有多像你？</h2>
      <div className="return-closeness" role="group" aria-label="核对这句话">
        {Object.entries(RETURN_CLOSENESS).map(([value, label]) => <button type="button" key={value}
          aria-pressed={latestReview?.closeness === value} disabled={busy}
          onClick={() => { void persist(() => reviewReturnWording(entry.id, wording.id, value as keyof typeof RETURN_CLOSENESS)) }}>{label}</button>)}
      </div>
      <div className="return-recognition">
        <button type="button" className={claimed ? 'return-link' : 'return-primary'} disabled={busy} aria-pressed={claimed}
          onClick={() => { void persist(() => setReturnClaim(entry.id, wording.id, !claimed)) }}>{claimed ? '暂时不认领这句' : '暂时认领这句'}</button>
        <label className="return-revisit-toggle"><input type="checkbox" checked={entry.revisit} disabled={busy}
          onChange={(event) => { void persist(() => setReturnRevisit(entry.id, event.target.checked)) }} />我想以后再看看</label>
      </div>
    </section>
    <form className="return-detail-section" onSubmit={(event) => {
      event.preventDefault()
      if (!draft.trim()) return
      void persist(() => appendReturnWording(entry.id, draft, wording.id), (saved) => {
        setDraft(''); writeDraft(`return-wording-${entry.id}`, '')
        onSelect(saved.wordings[saved.wordings.length - 1].id)
      })
    }}>
      <label className="return-section-label" htmlFor="return-own-wording">再补一句</label>
      <textarea id="return-own-wording" className="return-textarea return-wording-input" value={draft} disabled={busy} maxLength={20000}
        placeholder="更像我的说法，或暂时并存的另一种理解……" onChange={(event) => setDraft(event.target.value)} />
      <button type="submit" className="return-primary" disabled={busy || !draft.trim()}>保留这句话</button>
    </form>
    <details className="return-history">
      <summary className="chevron-summary"><ChevronIcon direction="right" />留下的过程</summary>
      {history.map((item) => <div className="return-history-item" key={`${item.type}-${item.id}`}>
        <time>{dateText(item.createdAt)}</time>
        {item.type === 'wording' ? <button type="button" className="return-history-wording" disabled={busy} aria-pressed={item.id === wording.id} onClick={() => onSelect(item.id)}>
          <small>{item.original ? `原句 · ${RETURN_SOURCES[entry.source]}` : '后来补上的说法'}</small><span>{item.text}</span>
        </button> : <p>核对「{wordings.find((wording) => wording.id === item.wordingId)?.text}」：{RETURN_CLOSENESS[item.closeness]}</p>}
      </div>)}
    </details>
  </article>
}

export function ReturnApp({ capture = false, embedded = false }: { capture?: boolean; embedded?: boolean }) {
  const [writing, setWriting] = useState(capture)
  return writing ? <ReturnCapture embedded={embedded} onBack={() => setWriting(false)} />
    : <ReturnReflection embedded={embedded} onCapture={() => setWriting(true)} />
}
