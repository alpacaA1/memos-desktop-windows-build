import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react'
import {
  addPlanTag,
  deleteMemoItemIfCurrent,
  deletePlanItemIfCurrent,
  getMemoFolderAncestors,
  getMemoFolderBaseName,
  getMemoFolderParent,
  getMemoFolders,
  getPlanItems,
  isReservedMemoFolderName,
  normalizeMemoFolderName,
  samePlanSnapshot,
  saveMemoFolders,
  saveMemoItemIfCurrent,
  savePlanItemIfCurrent,
} from '../shared/settings'
import { getMobileRecordBundle, getRecordHistory, saveReviewedRecord } from '../shared/local-record-store'
import { recordTitle, type RecordConflict } from '../shared/record-tools'
import { cachePlanPhotoDisplayUrl, evictPlanPhotoDisplayUrl, getPlanPhotoForDisplay, peekPlanPhotoDisplayUrl, saveMemoImage, savePlanPhoto } from '../shared/plan-photos'
import { generateMemoFilename, mergeMemoPhotoIds } from '../shared/memo-format'
import { extractHeadings, toggleTaskListItem, wrapSelection } from '../shared/markdown-render'
import { handleEditorKey, scrollTextareaCaretIntoView } from '../editor/editor-shortcuts'
import { usesNativeRecordStore } from '../shared/storage-adapter'
import { getAppliedTheme, toggleTheme } from '../shared/theme'
import { getSyncProvider, type SyncProvider } from '../shared/sync-provider'
import type { PlanItem, PlanTag, SavedMemoEntry } from '../shared/types'
import { ChoicePicker } from '../desktop/ChoicePicker'
import { DatePicker } from '../desktop/DatePicker'
import { ChevronIcon } from '../desktop/ChevronIcon'
import { MarkdownPreview } from '../desktop/MarkdownPreview'
import { acknowledgeSharedPlan, openSourceLink, readSharedPlan, syncAndroidSystemBarTheme } from './platform'
import {
  extractFirstSourceUrl,
  localDateKey,
  newPlanDraft,
  normalizeSourceUrl,
  readPlanDrafts,
  removePlanDraft,
  shortDate,
  sourceUrlHost,
  storePlanDraft,
  type PlanDraft,
  type SharedPlanText,
} from './plan-capture'
import { createMobileSync, initialSyncStatus, mobileSyncLabel, type MobileSyncStatus } from './mobile-sync'

type Route =
  | { page: 'list' | 'settings' | 'conflicts' }
  | { page: 'detail' | 'editor'; id: string }
  | { page: 'memo-detail' | 'memo-editor'; id: string }

interface MemoDraft {
  item: SavedMemoEntry
  base: SavedMemoEntry | null
  title: string
  detail: string
  folder: string
}

const MOBILE_MEMO_DRAFT_KEY = 'memos_mobile_memo_draft_v1'
const PULL_REFRESH_THRESHOLD = 56

function readStoredMemoDraft(): MemoDraft | null {
  try {
    const raw = localStorage.getItem(MOBILE_MEMO_DRAFT_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw) as Partial<MemoDraft> | null
    if (!parsed || !parsed.item || typeof parsed.title !== 'string' || typeof parsed.detail !== 'string') return null
    return {
      item: parsed.item,
      base: parsed.base ?? null,
      title: parsed.title,
      detail: parsed.detail,
      folder: typeof parsed.folder === 'string' ? parsed.folder : '',
    }
  } catch {
    return null
  }
}

function saveStoredMemoDraft(draft: MemoDraft): void {
  try { localStorage.setItem(MOBILE_MEMO_DRAFT_KEY, JSON.stringify(draft)) } catch { /* ignore quota errors */ }
}

function clearStoredMemoDraft(): void {
  try { localStorage.removeItem(MOBILE_MEMO_DRAFT_KEY) } catch { /* ignore storage errors */ }
}

function tagToneIndex(name: string): number {
  let hash = 0
  for (let i = 0; i < name.length; i += 1) {
    hash = (hash * 31 + name.charCodeAt(i)) >>> 0
  }
  return hash % 6
}

const companions = [
  { value: 'undecided', label: '未定' },
  { value: 'solo', label: '独自' },
  { value: 'together', label: '结伴' },
] as const
const companionName = (value: PlanItem['companion']) => companions.find((entry) => entry.value === value)!.label

function memoKey(memo: Pick<SavedMemoEntry, 'id' | 'path'>): string {
  return memo.id || memo.path
}

function memoTitle(body: string): string {
  return body.split('\n')[0].trim().replace(/^[-*#\s]+/, '') || '无标题 Memo'
}

function memoEditableTitle(body: string): string {
  return body.split('\n')[0].trim().replace(/^[-*#\s]+/, '')
}

function memoDetail(body: string): string {
  return body.split('\n').slice(1).join('\n')
}

function composeMemoBody(title: string, detail: string): string {
  const cleanTitle = title.trim() || '无标题 Memo'
  return detail ? `${cleanTitle}\n${detail}` : cleanTitle
}

function memoWordCount(body: string): number {
  return body.replace(/\s+/g, '').length
}

function formatMemoDateTime(iso: string): string {
  if (!iso) return ''
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return shortDate(iso.slice(0, 10))
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

function formatMemoListTime(iso: string): string {
  if (!iso) return ''
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return shortDate(iso.slice(0, 10))
  const now = new Date()
  const pad = (n: number) => String(n).padStart(2, '0')
  if (date.toDateString() === now.toDateString()) {
    return `今天 ${pad(date.getHours())}:${pad(date.getMinutes())}`
  }
  const yesterday = new Date(now)
  yesterday.setDate(now.getDate() - 1)
  if (date.toDateString() === yesterday.toDateString()) {
    return '昨天'
  }
  if (date.getFullYear() === now.getFullYear()) {
    return `${date.getMonth() + 1}月${date.getDate()}日`
  }
  return `${date.getFullYear()}年${date.getMonth() + 1}月${date.getDate()}日`
}

function formatPlanCardDate(value?: string): string {
  if (!value) return ''
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(value)
  if (!match) return shortDate(value)
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const nowYear = new Date().getFullYear()
  return year === nowYear ? `${month}月${day}日` : `${year}年${month}月${day}日`
}

function memoExcerpt(body: string): string {
  const detail = memoDetail(body)
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, (_, alt: string) => `[${alt.trim() || '图片'}]`)
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/^\s*[-*+]\s+\[[ xX]\]\s+/gm, '')
    .replace(/```[\s\S]*?```/g, '[代码]')
    .replace(/\s*\n+\s*/g, ' ')
    .trim()
  return detail
}

function formatFolderDisplayPath(folder: string): string {
  return folder.split('/').join(' / ')
}

function Icon({ name }: { name: 'settings' | 'search' | 'plus' | 'edit' | 'compose' | 'link' | 'check' | 'sync' | 'cloud' | 'close' | 'sun' | 'list' | 'image' | 'memo' | 'plan' | 'folder' | 'brand' }) {
  const paths: Record<typeof name, ReactNode> = {
    search: <><circle cx="10.5" cy="10.5" r="6.5" /><path d="m16 16 4 4" /></>,
    plus: <path d="M12 5v14M5 12h14" />,
    edit: <><path d="m15 4 5 5M4 20l1-6L16 3a2 2 0 0 1 3 0l2 2a2 2 0 0 1 0 3L10 19z" /></>,
    compose: <><path d="M11 4H6a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-5" /><path d="M18.5 2.5a2.12 2.12 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5Z" /></>,
    link: <><path d="m10 14 4-4M9 16l-2 2a4 4 0 0 1-6-6l5-5a4 4 0 0 1 6 0M15 8l2-2a4 4 0 0 1 6 6l-5 5a4 4 0 0 1-6 0" transform="translate(1 0) scale(.9)" /></>,
    check: <><circle cx="12" cy="12" r="9" /><path d="m8 12 3 3 5-6" /></>,
    sync: <><path d="M20 7v5h-5M4 17v-5h5M5.5 8a7 7 0 0 1 12-3L20 8M4 16l2.5 3a7 7 0 0 0 12-3" /></>,
    cloud: <><path d="M7 18h9.5a4.5 4.5 0 0 0 .6-8.96A5.5 5.5 0 0 0 6.3 7.7 4 4 0 0 0 7 18Z" /></>,
    close: <path d="m6 6 12 12M6 18 18 6" />,
    sun: <><circle cx="12" cy="12" r="4" /><path d="M12 2v2M12 20v2M2 12h2M20 12h2M5 5l1.5 1.5M17.5 17.5 19 19M5 19l1.5-1.5M17.5 6.5 19 5" /></>,
    settings: <><path d="m10 3-.6 2.1-2 .9-2-.5-2 3.4 1.5 1.6v2.4L3.4 15l2 3.5 2-.5 2 .9.6 2.1h4l.6-2.1 2-.9 2 .5 2-3.5-1.5-1.1v-2.4l1.5-1.6-2-3.4-2 .5-2-.9L14 3z" /><circle cx="12" cy="12" r="3" /></>,
    list: <><path d="M8 6h12M8 12h12M8 18h12" /><circle cx="4.5" cy="6" r="1" fill="currentColor" /><circle cx="4.5" cy="12" r="1" fill="currentColor" /><circle cx="4.5" cy="18" r="1" fill="currentColor" /></>,
    image: <><rect x="3" y="4" width="18" height="16" rx="2.5" /><circle cx="8.5" cy="9" r="1.5" /><path d="m21 15-4.5-4.5L7 20" /></>,
    memo: <><rect x="5" y="3.5" width="14" height="17" rx="2.5" /><path d="M9 8.5h6M9 12.5h6M9 16.5h4" /></>,
    plan: <><path d="M12 3.5 14.3 8.8l5.7.5-4.3 3.7 1.3 5.5L12 15.6 7 18.5l1.3-5.5-4.3-3.7 5.7-.5L12 3.5Z" /></>,
    folder: <><path d="M3.5 7.5a2 2 0 0 1 2-2h4.2l1.8 2h7a2 2 0 0 1 2 2v7.5a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2v-9.5Z" /></>,
    brand: <><path d="M19.5 4.5C13 4.8 8.3 8 6 14.5c-.5 1.5-.8 3.2-1 5 2-.2 3.7-.6 5.2-1.2 6.2-2.4 9-7.1 9.3-13.8Z" /><path d="M5 19.5 13 11.5" /></>,
  }
  return <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{paths[name]}</svg>
}

function Photo({ id, preview = false, onOpen }: { id: string; preview?: boolean; onOpen?: (src: string, alt: string) => void }) {
  const [url, setUrl] = useState(() => peekPlanPhotoDisplayUrl(id, preview))
  const [failed, setFailed] = useState(false)
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    let active = true
    const cached = peekPlanPhotoDisplayUrl(id, preview)
    setFailed(false)
    setUrl(cached)
    if (cached) return () => { active = false }
    void getPlanPhotoForDisplay(id, preview).then((blob) => {
      if (!active) return
      if (!blob) { setFailed(true); return }
      setUrl(cachePlanPhotoDisplayUrl(id, preview, blob))
    }).catch(() => { if (active) setFailed(true) })
    return () => { active = false }
  }, [id, preview, attempt])
  return url && !failed ? (
    <img
      src={url}
      alt="回忆照片"
      loading="lazy"
      onClick={onOpen ? () => onOpen(url, '回忆照片') : undefined}
      onError={() => { evictPlanPhotoDisplayUrl(id, preview); setFailed(true) }}
    />
  ) : <div className="mobile-photo-placeholder">{failed ? <button type="button" onClick={() => setAttempt((value) => value + 1)}>照片加载失败，重试</button> : '照片加载中'}</div>
}

export function MobilePlanApp() {
  const [route, setRoute] = useState<Route>({ page: 'list' })
  const routeRef = useRef(route); routeRef.current = route
  const [items, setItems] = useState<PlanItem[]>([])
  const [tags, setTags] = useState<PlanTag[]>([])
  const [memos, setMemos] = useState<SavedMemoEntry[]>([])
  const [memoFolders, setMemoFolders] = useState<string[]>([])
  const [conflicts, setConflicts] = useState<RecordConflict[]>([])
  const [loaded, setLoaded] = useState(false)
  const [loadError, setLoadError] = useState('')
  const [tab, setTab] = useState<'memo' | 'plan' | 'search'>('memo')
  const [planView, setPlanView] = useState<'wanted' | 'done'>('wanted')
  const [searchScope, setSearchScope] = useState<'all' | 'memo' | 'wanted' | 'done'>('all')
  const [query, setQuery] = useState('')
  const [tagFilter, setTagFilter] = useState('all')
  const [memoFolderFilter, setMemoFolderFilter] = useState('all')
  const [folderDrawerOpen, setFolderDrawerOpen] = useState(false)
  const folderDrawerOpenRef = useRef(folderDrawerOpen); folderDrawerOpenRef.current = folderDrawerOpen
  const [collapsedFolders, setCollapsedFolders] = useState<Set<string>>(() => {
    try {
      const raw = localStorage.getItem('memos_mobile_collapsed_folders')
      if (!raw) return new Set()
      const parsed = JSON.parse(raw)
      return Array.isArray(parsed) ? new Set(parsed.filter((item): item is string => typeof item === 'string')) : new Set()
    } catch {
      return new Set()
    }
  })
  const [drawerCreatingFolder, setDrawerCreatingFolder] = useState(false)
  const [drawerNewFolderName, setDrawerNewFolderName] = useState('')
  const openFolderDrawer = useCallback(() => {
    if (folderDrawerOpenRef.current) return
    history.pushState({ mobilePlan: routeRef.current, folderDrawer: true }, '')
    setFolderDrawerOpen(true)
  }, [])
  const closeFolderDrawer = useCallback(() => {
    if (!folderDrawerOpenRef.current) return
    setFolderDrawerOpen(false)
    setDrawerCreatingFolder(false)
    setDrawerNewFolderName('')
    if (history.state?.folderDrawer) history.back()
  }, [])
  useEffect(() => {
    if (!folderDrawerOpen) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        closeFolderDrawer()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [folderDrawerOpen, closeFolderDrawer])
  const toggleFolderCollapsed = useCallback((folder: string) => {
    setCollapsedFolders((prev) => {
      const next = new Set(prev)
      if (next.has(folder)) next.delete(folder)
      else next.add(folder)
      try { localStorage.setItem('memos_mobile_collapsed_folders', JSON.stringify([...next])) } catch { /* ignore */ }
      return next
    })
  }, [])
  const [draft, setDraft] = useState<PlanDraft | null>(null)
  const draftRef = useRef(draft); draftRef.current = draft
  const [drafts, setDrafts] = useState<PlanDraft[]>([])
  const [draftError, setDraftError] = useState('')
  const draftPersistenceFailed = useRef(false)
  const [memoDraft, setMemoDraft] = useState<MemoDraft | null>(null)
  const [savedMemoDraft, setSavedMemoDraft] = useState<MemoDraft | null>(() => readStoredMemoDraft())
  const [pullDistance, setPullDistance] = useState(0)
  const [pullRefreshing, setPullRefreshing] = useState(false)
  const pullStartYRef = useRef<number | null>(null)
  const listScrollRef = useRef<HTMLElement>(null)
  const [photoLightbox, setPhotoLightbox] = useState<{ src: string; alt: string } | null>(null)
  const photoLightboxRef = useRef(photoLightbox); photoLightboxRef.current = photoLightbox
  const openLightbox = useCallback((src: string, alt: string) => {
    history.pushState({ mobilePlan: routeRef.current, lightbox: true }, '')
    setPhotoLightbox({ src, alt })
  }, [])
  const closeLightbox = useCallback(() => {
    if (!photoLightboxRef.current) return
    setPhotoLightbox(null)
    if (history.state?.lightbox) history.back()
  }, [])
  const [memoEditorPreview, setMemoEditorPreview] = useState(false)
  const [memoTocOpen, setMemoTocOpen] = useState(false)
  const [creatingFolder, setCreatingFolder] = useState(false)
  const [newFolderName, setNewFolderName] = useState('')
  const [pendingShare, setPendingShare] = useState<SharedPlanText | null>(null)
  const [sourceOpen, setSourceOpen] = useState(false)
  const [message, setMessage] = useState('')
  const [busy, setBusy] = useState(false)
  const busyRef = useRef(false)
  const [syncStatus, setSyncStatus] = useState<MobileSyncStatus>(initialSyncStatus)
  const syncRef = useRef<ReturnType<typeof createMobileSync> | null>(null)
  const [confirmDelete, setConfirmDelete] = useState<PlanItem | null>(null)
  const [confirmDeleteMemo, setConfirmDeleteMemo] = useState<SavedMemoEntry | null>(null)
  const [confirmDiscard, setConfirmDiscard] = useState(false)
  const openedShare = useRef('')
  const [tagName, setTagName] = useState('')
  const photoInput = useRef<HTMLInputElement>(null)
  const memoPhotoInput = useRef<HTMLInputElement>(null)
  const memoTextareaRef = useRef<HTMLTextAreaElement>(null)
  const memoDetailScrollRef = useRef<HTMLElement>(null)
  const loadGeneration = useRef(0)

  const selected = (route.page === 'detail' || route.page === 'editor') ? items.find((item) => item.id === route.id) : undefined
  const selectedConflict = selected && conflicts.find((entry) => entry.kind === 'plan' && entry.recordId === selected.id)
  const selectedMemo = (route.page === 'memo-detail' || route.page === 'memo-editor')
    ? memos.find((entry) => memoKey(entry) === route.id || entry.path === route.id)
    : undefined
  const selectedMemoConflict = selectedMemo && conflicts.find((entry) => entry.kind === 'memo' && (entry.recordId === selectedMemo.id || entry.recordId === selectedMemo.path))

  const allMemoFolders = useMemo(() => {
    const seen = new Set<string>()
    const result: string[] = []
    const addWithAncestors = (rawName: string) => {
      const clean = normalizeMemoFolderName(rawName)
      if (!clean || isReservedMemoFolderName(clean)) return
      for (const ancestor of getMemoFolderAncestors(clean)) {
        if (!seen.has(ancestor)) {
          seen.add(ancestor)
          result.push(ancestor)
        }
      }
      if (!seen.has(clean)) {
        seen.add(clean)
        result.push(clean)
      }
    }
    for (const name of memoFolders) addWithAncestors(name)
    for (const memo of memos) {
      if (memo.folder) addWithAncestors(memo.folder)
    }
    return result
  }, [memoFolders, memos])

  const folderChildrenMap = useMemo(() => {
    const map = new Map<string, string[]>()
    for (const folder of allMemoFolders) {
      const parent = getMemoFolderParent(folder) ?? ''
      const list = map.get(parent)
      if (list) list.push(folder)
      else map.set(parent, [folder])
    }
    return map
  }, [allMemoFolders])

  const allFoldersInTreeOrder = useMemo(() => {
    const nodes: Array<{ name: string; baseName: string; depth: number; hasChildren: boolean }> = []
    const visit = (parent: string, depth: number) => {
      const children = folderChildrenMap.get(parent) || []
      for (const name of children) {
        const hasChildren = (folderChildrenMap.get(name)?.length ?? 0) > 0
        nodes.push({ name, baseName: getMemoFolderBaseName(name), depth, hasChildren })
        visit(name, depth + 1)
      }
    }
    visit('', 0)
    return nodes
  }, [folderChildrenMap])

  const visibleFolderTreeNodes = useMemo(() => {
    const nodes: Array<{ name: string; baseName: string; depth: number; hasChildren: boolean; collapsed: boolean }> = []
    const visit = (parent: string, depth: number) => {
      const children = folderChildrenMap.get(parent) || []
      for (const name of children) {
        const hasChildren = (folderChildrenMap.get(name)?.length ?? 0) > 0
        const collapsed = hasChildren && collapsedFolders.has(name)
        nodes.push({ name, baseName: getMemoFolderBaseName(name), depth, hasChildren, collapsed })
        if (!collapsed) visit(name, depth + 1)
      }
    }
    visit('', 0)
    return nodes
  }, [folderChildrenMap, collapsedFolders])

  const { folderDirectCounts, folderSubtreeCounts, unfiledMemoCount } = useMemo(() => {
    const direct = new Map<string, number>()
    const subtree = new Map<string, number>()
    let unfiled = 0
    for (const memo of memos) {
      const clean = memo.folder ? normalizeMemoFolderName(memo.folder) : ''
      if (!clean) {
        unfiled += 1
        continue
      }
      direct.set(clean, (direct.get(clean) ?? 0) + 1)
      subtree.set(clean, (subtree.get(clean) ?? 0) + 1)
      for (const ancestor of getMemoFolderAncestors(clean)) {
        subtree.set(ancestor, (subtree.get(ancestor) ?? 0) + 1)
      }
    }
    return { folderDirectCounts: direct, folderSubtreeCounts: subtree, unfiledMemoCount: unfiled }
  }, [memos])

  const folderPickerOptions = useMemo(() => ([
    { value: '__unfiled__', label: '未分类' },
    ...allFoldersInTreeOrder.map((node) => ({
      value: node.name,
      label: formatFolderDisplayPath(node.name),
    })),
  ]), [allFoldersInTreeOrder])

  const memoHeadings = useMemo(
    () => (selectedMemo ? extractHeadings(memoDetail(selectedMemo.body)) : []),
    [selectedMemo],
  )

  const errorText = (error: unknown) => error instanceof Error ? error.message : String(error)
  const reloadDrafts = useCallback(() => {
    setSavedMemoDraft(readStoredMemoDraft())
    try { const next = readPlanDrafts(); setDrafts(next); if (!draftPersistenceFailed.current) setDraftError(''); return next }
    catch (error) { setDraftError(error instanceof Error ? error.message : String(error)); return [] }
  }, [])
  const reload = useCallback(async () => {
    const generation = ++loadGeneration.current
    try {
      const [bundle, nextFolders] = await Promise.all([
        getMobileRecordBundle(),
        getMemoFolders(),
      ])
      const { planItems: nextItems, planTags: nextTags, savedMemos: nextMemos, conflicts: nextConflicts } = bundle
      if (generation !== loadGeneration.current) return
      const copies = new Set(nextConflicts.filter((entry) => entry.kind === 'plan').flatMap((entry) => entry.versions.map((version) => `conflict-${version.changeId}`)))
      setItems(nextItems.filter((item) => !copies.has(item.id)))
      const tagCopies = new Set(nextConflicts.filter((entry) => entry.kind === 'tag').flatMap((entry) => entry.versions.map((version) => `conflict-${version.changeId}`)))
      setTags(nextTags.filter((tag) => !tagCopies.has(tag.id)))
      const memoCopies = new Set(nextConflicts.filter((entry) => entry.kind === 'memo').flatMap((entry) => entry.versions.map((version) => `conflict-${version.changeId}`)))
      setMemos(nextMemos.filter((memo) => !memoCopies.has(memoKey(memo))))
      setMemoFolders(nextFolders)
      setConflicts(nextConflicts)
      setLoadError('')
      setLoaded(true)
    } catch (error) { if (generation === loadGeneration.current) setLoadError(error instanceof Error ? error.message : String(error)) }
  }, [])
  const navigate = useCallback((next: Route, replace = false) => {
    if (busyRef.current || draftPersistenceFailed.current) return
    if (replace) history.replaceState({ mobilePlan: next }, '')
    else history.pushState({ mobilePlan: next }, '')
    setRoute(next); setConfirmDelete(null); setConfirmDeleteMemo(null); setConfirmDiscard(false); setMemoTocOpen(false); setMessage('')
  }, [])
  const back = () => { if (!busyRef.current && !draftPersistenceFailed.current) history.back() }
  const resume = useCallback((entry: PlanDraft) => {
    if (draftPersistenceFailed.current) return
    setDraft(structuredClone(entry)); setSourceOpen(Boolean(entry.item.sourceUrl)); navigate({ page: 'editor', id: entry.item.id })
  }, [navigate])
  useEffect(() => {
    history.replaceState({ mobilePlan: { page: 'list' } }, '')
    const onBack = (event: PopStateEvent) => {
      if (photoLightboxRef.current) {
        setPhotoLightbox(null)
        return
      }
      if (folderDrawerOpenRef.current) {
        setFolderDrawerOpen(false)
        setDrawerCreatingFolder(false)
        setDrawerNewFolderName('')
        return
      }
      if (busyRef.current || draftPersistenceFailed.current) { history.pushState({ mobilePlan: routeRef.current }, ''); return }
      const next: Route = event.state?.mobilePlan || { page: 'list' }
      if (next.page === 'editor') {
        let stored: PlanDraft | undefined
        try { stored = readPlanDrafts().find((entry) => entry.item.id === next.id) }
        catch (error) { setDraftError(errorText(error)); history.pushState({ mobilePlan: routeRef.current }, ''); return }
        if (stored) { setDraft(stored); setSourceOpen(Boolean(stored.item.sourceUrl)) }
        else { history.replaceState({ mobilePlan: { page: 'list' } }, ''); setRoute({ page: 'list' }); return }
      }
      setRoute(next); setConfirmDelete(null); setConfirmDeleteMemo(null); setConfirmDiscard(false); setMemoTocOpen(false); reloadDrafts()
    }
    const refresh = () => { void reload(); reloadDrafts() }
    window.addEventListener('popstate', onBack)
    window.addEventListener('storage', refresh)
    window.addEventListener('focus', refresh)
    window.addEventListener('memos_local_record_changed', refresh)
    window.addEventListener('memos_folders_changed', refresh)
    reloadDrafts(); void reload()
    syncRef.current = createMobileSync(setSyncStatus)
    return () => {
      ++loadGeneration.current
      window.removeEventListener('popstate', onBack)
      window.removeEventListener('storage', refresh)
      window.removeEventListener('focus', refresh)
      window.removeEventListener('memos_local_record_changed', refresh)
      window.removeEventListener('memos_folders_changed', refresh)
      syncRef.current?.dispose()
    }
  }, [reload, reloadDrafts])
  useEffect(() => {
    let disposed = false
    const check = async () => {
      if (document.visibilityState === 'hidden') return
      try { const share = await readSharedPlan(); if (!disposed) setPendingShare(share) }
      catch (error) { if (!disposed) setMessage(errorText(error)) }
    }
    void check()
    window.addEventListener('memos_android_share', check)
    window.addEventListener('focus', check)
    document.addEventListener('visibilitychange', check)
    return () => { disposed = true; window.removeEventListener('memos_android_share', check); window.removeEventListener('focus', check); document.removeEventListener('visibilitychange', check) }
  }, [])
  useEffect(() => {
    if (!pendingShare || route.page !== 'list' || !loaded || busy || openedShare.current === pendingShare.id) return
    openedShare.current = pendingShare.id
    let cancelled = false
    void (async () => {
      try {
        const committed = items.find((item) => item.id === pendingShare.id)
        const prior = committed ? undefined : (await getRecordHistory()).find((entry) => entry.kind === 'plan' && entry.recordId === pendingShare.id)
        if (cancelled || routeRef.current.page !== 'list') return
        const existing = readPlanDrafts().find((entry) => entry.shareId === pendingShare.id)
        if (committed || prior) {
          if (committed) navigate({ page: 'detail', id: committed.id })
          await acknowledgeSharedPlan(pendingShare.id)
          // Later unsaved edits remain independent of the already committed share receipt.
          const latestDraft = readPlanDrafts().find((entry) => entry.shareId === pendingShare.id)
          if (committed && latestDraft && (samePlanSnapshot({ ...latestDraft.item, updatedAt: committed.updatedAt }, committed)
            || latestDraft.base && samePlanSnapshot(latestDraft.item, latestDraft.base))) removePlanDraft(committed.id)
          reloadDrafts(); setPendingShare(await readSharedPlan())
          if (!committed) setMessage('这条分享已收集过，记录已被删除；已有草稿仍保留')
          return
        }
        const entry = existing || newPlanDraft(pendingShare)
        storePlanDraft(entry); reloadDrafts(); resume(entry)
      } catch (error) { setMessage(errorText(error)) }
    })()
    return () => { cancelled = true }
  }, [pendingShare, route.page, loaded, busy, resume, reloadDrafts, items, navigate])
  useEffect(() => {
    if (!message) return
    const timer = setTimeout(() => setMessage(''), 6000)
    return () => clearTimeout(timer)
  }, [message])
  const patchDraft = (patch: Partial<PlanItem>) => {
    if (!draftRef.current || busyRef.current) return
    const next = { ...draftRef.current, item: { ...draftRef.current.item, ...patch } }
    setDraft(next); draftRef.current = next
    try { storePlanDraft(next); draftPersistenceFailed.current = false; reloadDrafts() }
    catch (error) { draftPersistenceFailed.current = true; setDraftError('草稿暂未保存，请保留当前页面并重试'); setMessage(errorText(error)) }
  }
  const startCreate = () => {
    const existing = drafts.find((entry) => !entry.base && (entry.shareId || entry.item.title.trim() || entry.item.note.trim()))
    if (existing) { resume(existing); return }
    try { const next = newPlanDraft(); storePlanDraft(next); reloadDrafts(); resume(next) }
    catch (error) { setMessage(errorText(error)) }
  }
  const startEdit = () => {
    if (!selected || selectedConflict) return
    try {
      const next = readPlanDrafts().find((entry) => entry.item.id === selected.id) || { item: structuredClone(selected), base: structuredClone(selected) }
      storePlanDraft(next); reloadDrafts(); resume(next)
    } catch (error) { setMessage(errorText(error)) }
  }
  useEffect(() => {
    if (!memoDraft) return
    if (memoDraft.title.trim() || memoDraft.detail.trim()) {
      saveStoredMemoDraft(memoDraft)
      setSavedMemoDraft(memoDraft)
    }
  }, [memoDraft])
  const resumeMemoDraft = (stored: MemoDraft) => {
    setMemoDraft(structuredClone(stored))
    setMemoEditorPreview(false)
    setCreatingFolder(false)
    setNewFolderName('')
    navigate({ page: 'memo-editor', id: memoKey(stored.item) })
  }
  const discardMemoDraft = () => {
    clearStoredMemoDraft()
    setSavedMemoDraft(null)
    setMemoDraft(null)
    history.replaceState({ mobilePlan: { page: 'list' } }, '')
    setRoute({ page: 'list' })
  }
  const startCreateMemo = () => {
    const existingNew = readStoredMemoDraft()
    if (existingNew && !existingNew.base && (existingNew.title.trim() || existingNew.detail.trim())) {
      resumeMemoDraft(existingNew)
      return
    }
    const now = new Date()
    const id = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
    const initialFolder = memoFolderFilter !== 'all' && memoFolderFilter !== '__unfiled__' ? memoFolderFilter : ''
    const entry: SavedMemoEntry = {
      id,
      path: `${id}-${generateMemoFilename(now)}`,
      body: '新建 Memo\n',
      tags: [],
      savedAt: now.toISOString(),
      updatedAt: now.toISOString(),
      ...(initialFolder ? { folder: initialFolder } : {}),
    }
    setMemoDraft({
      item: entry,
      base: null,
      title: '',
      detail: '',
      folder: initialFolder,
    })
    setMemoEditorPreview(false)
    setCreatingFolder(false)
    setNewFolderName('')
    navigate({ page: 'memo-editor', id })
  }
  const startEditMemo = () => {
    if (!selectedMemo || selectedMemoConflict) return
    setMemoDraft({
      item: structuredClone(selectedMemo),
      base: structuredClone(selectedMemo),
      title: memoEditableTitle(selectedMemo.body),
      detail: memoDetail(selectedMemo.body),
      folder: selectedMemo.folder || '',
    })
    setMemoEditorPreview(false)
    setCreatingFolder(false)
    setNewFolderName('')
    navigate({ page: 'memo-editor', id: memoKey(selectedMemo) })
  }
  async function run(work: () => Promise<void>) {
    if (busyRef.current) return
    busyRef.current = true; setBusy(true)
    try { await work() } catch (error) { setMessage(errorText(error)) }
    finally { busyRef.current = false; setBusy(false) }
  }
  const save = (event: FormEvent) => {
    event.preventDefault()
    if (!draft?.item.title.trim()) return
    void run(async () => {
      const cleaned = { ...draft.item, title: draft.item.title.trim(), note: draft.item.note.trim(),
        reflection: draft.item.reflection.trim(), sourceUrl: normalizeSourceUrl(draft.item.sourceUrl || '') }
      const current = (await getPlanItems()).find((item) => item.id === cleaned.id)
      const alreadySaved = current && samePlanSnapshot({ ...current, updatedAt: cleaned.updatedAt }, cleaned)
      const saved = alreadySaved ? current : await savePlanItemIfCurrent(draft.base, cleaned)
      draftPersistenceFailed.current = false
      let cleanupError = ''
      try {
        const savedDraft = { ...draft, base: saved, item: saved }
        storePlanDraft(savedDraft); setDraft(savedDraft); draftRef.current = savedDraft
        if (draft.shareId) { await acknowledgeSharedPlan(draft.shareId); setPendingShare(await readSharedPlan()) }
        removePlanDraft(cleaned.id); reloadDrafts(); setDraft(null)
      } catch { cleanupError = '内容已保存，草稿清理或分享确认暂未完成，可稍后重试' }
      await reload()
      history.replaceState({ mobilePlan: { page: 'detail', id: cleaned.id } }, '')
      setRoute({ page: 'detail', id: cleaned.id }); setTab('plan'); setPlanView(cleaned.completed ? 'done' : 'wanted'); setMessage(cleanupError || '已保存')
      void syncRef.current?.refresh()
    })
  }
  const saveMemo = (event: FormEvent) => {
    event.preventDefault()
    if (!memoDraft) return
    const nextTitle = memoDraft.title.trim() || memoDraft.detail.trim().split('\n')[0]?.replace(/^[-*#\s]+/, '').slice(0, 40) || '无标题 Memo'
    const nextBody = composeMemoBody(nextTitle, memoDraft.detail)
    const cleanFolder = normalizeMemoFolderName(memoDraft.folder)
    void run(async () => {
      if (cleanFolder && !allMemoFolders.includes(cleanFolder)) {
        await saveMemoFolders([...allMemoFolders, cleanFolder])
      }
      const nextItem: SavedMemoEntry = {
        ...memoDraft.item,
        body: nextBody,
        folder: cleanFolder || undefined,
      }
      if (!nextItem.folder) delete nextItem.folder
      const saved = await saveMemoItemIfCurrent(memoDraft.base, nextItem)
      clearStoredMemoDraft()
      setSavedMemoDraft(null)
      setMemoDraft(null)
      await reload()
      const savedKey = memoKey(saved)
      history.replaceState({ mobilePlan: { page: 'memo-detail', id: savedKey } }, '')
      setRoute({ page: 'memo-detail', id: savedKey })
      setTab('memo')
      setMessage('Memo 已保存')
      void syncRef.current?.refresh()
    })
  }
  const toggleMemoTask = (taskIndex: number, checked: boolean) => {
    if (!selectedMemo || selectedMemoConflict) return
    const snapshot = selectedMemo
    const updatedDetail = toggleTaskListItem(memoDetail(snapshot.body), taskIndex, checked)
    const updatedBody = composeMemoBody(memoTitle(snapshot.body), updatedDetail)
    void run(async () => {
      await saveMemoItemIfCurrent(snapshot, { ...snapshot, body: updatedBody })
      await reload()
      void syncRef.current?.refresh()
    })
  }
  const changeSelectedMemoFolder = (nextFolderValue: string) => {
    if (!selectedMemo || selectedMemoConflict) return
    const snapshot = selectedMemo
    const cleanFolder = nextFolderValue === '__unfiled__' ? '' : normalizeMemoFolderName(nextFolderValue)
    void run(async () => {
      const nextItem: SavedMemoEntry = {
        ...snapshot,
        folder: cleanFolder || undefined,
      }
      if (!nextItem.folder) delete nextItem.folder
      await saveMemoItemIfCurrent(snapshot, nextItem)
      await reload()
      setMessage(cleanFolder ? `已移至「${cleanFolder}」` : '已移至「未分类」')
      void syncRef.current?.refresh()
    })
  }
  const toggleSelectedMemoPin = () => {
    if (!selectedMemo || selectedMemoConflict) return
    const snapshot = selectedMemo
    void run(async () => {
      const nextPinned = !snapshot.pinned
      const nextItem: SavedMemoEntry = {
        ...snapshot,
        pinned: nextPinned ? true : undefined,
      }
      if (!nextItem.pinned) delete nextItem.pinned
      await saveMemoItemIfCurrent(snapshot, nextItem)
      await reload()
      setMessage(nextPinned ? '已置顶' : '已取消置顶')
      void syncRef.current?.refresh()
    })
  }
  const applyMemoQuickFormat = (kind: 'task' | 'heading' | 'list' | 'bold' | 'code') => {
    if (!memoDraft) return
    const textarea = memoTextareaRef.current
    const start = textarea?.selectionStart ?? memoDraft.detail.length
    const end = textarea?.selectionEnd ?? memoDraft.detail.length
    if (kind === 'bold') {
      const wrapped = wrapSelection(memoDraft.detail, start, end, '**', '**', '加粗文字')
      setMemoDraft({ ...memoDraft, detail: wrapped.nextText })
      requestAnimationFrame(() => {
        textarea?.focus()
        textarea?.setSelectionRange(wrapped.nextStart, wrapped.nextEnd)
      })
      return
    }
    if (kind === 'code') {
      const wrapped = wrapSelection(memoDraft.detail, start, end, '`', '`', 'code')
      setMemoDraft({ ...memoDraft, detail: wrapped.nextText })
      requestAnimationFrame(() => {
        textarea?.focus()
        textarea?.setSelectionRange(wrapped.nextStart, wrapped.nextEnd)
      })
      return
    }
    const prefix = kind === 'task' ? '- [ ] ' : kind === 'heading' ? '## ' : '- '
    const before = memoDraft.detail.slice(0, start)
    const after = memoDraft.detail.slice(end)
    const needsNewline = before.length > 0 && !before.endsWith('\n')
    const insert = `${needsNewline ? '\n' : ''}${prefix}`
    const nextDetail = `${before}${insert}${after}`
    const nextCursor = start + insert.length
    setMemoDraft({ ...memoDraft, detail: nextDetail })
    requestAnimationFrame(() => {
      textarea?.focus()
      textarea?.setSelectionRange(nextCursor, nextCursor)
    })
  }
  const uploadMemoImages = async (files: FileList | null) => {
    if (!memoDraft || !files?.length) return
    const currentDraft = memoDraft
    void run(async () => {
      const ids: string[] = []
      const markdownSnippets: string[] = []
      for (const file of Array.from(files)) {
        const photoId = await saveMemoImage(file)
        ids.push(photoId)
        const cleanAlt = (file.name || '').replace(/\.[^.]+$/, '').replace(/[\[\]\r\n]+/g, ' ').trim() || '图片'
        markdownSnippets.push(`![${cleanAlt}](memo-photo://${photoId})`)
      }
      const snippet = markdownSnippets.join('\n\n')
      const nextDetail = currentDraft.detail.trim()
        ? `${currentDraft.detail.replace(/\s*$/, '')}\n\n${snippet}\n`
        : `${snippet}\n`
      const nextPhotoIds = mergeMemoPhotoIds(currentDraft.item.photoIds, ids)
      setMemoDraft({
        ...currentDraft,
        detail: nextDetail,
        item: { ...currentDraft.item, photoIds: nextPhotoIds },
      })
      setMessage('图片已插入 Memo')
    })
  }
  const createNewMemoFolder = (overrideName?: string, fromDrawer = false) => {
    const clean = normalizeMemoFolderName(overrideName ?? newFolderName)
    if (!clean || isReservedMemoFolderName(clean)) {
      setMessage('请输入有效的文件夹名称')
      return
    }
    void run(async () => {
      const nextFolders = allMemoFolders.includes(clean) ? allMemoFolders : [...allMemoFolders, clean]
      await saveMemoFolders(nextFolders)
      setMemoFolders(nextFolders)
      if (memoDraft && !fromDrawer) {
        setMemoDraft({ ...memoDraft, folder: clean })
      } else {
        setMemoFolderFilter(clean)
      }
      if (fromDrawer) {
        setDrawerCreatingFolder(false)
        setDrawerNewFolderName('')
        closeFolderDrawer()
      } else {
        setCreatingFolder(false)
        setNewFolderName('')
      }
      setMessage(`已创建文件夹「${formatFolderDisplayPath(clean)}」`)
    })
  }
  const complete = () => {
    if (!selected || selectedConflict) return
    void run(async () => {
      await savePlanItemIfCurrent(selected, { ...selected, completed: !selected.completed,
        completedDate: selected.completed ? undefined : localDateKey() })
      await reload(); setTab('plan'); setPlanView(selected.completed ? 'wanted' : 'done'); setMessage(selected.completed ? '已移回心动' : '已收进回忆，可以补上照片和感想')
    })
  }
  const addTag = () => {
    if (!tagName.trim() || !draft) return
    void run(async () => {
      let tag = tags.find((entry) => entry.name === tagName.trim())
      if (tag && conflicts.some((entry) => entry.kind === 'tag' && entry.recordId === tag!.id)) throw new Error('这个标签有不同版本，请先核对')
      if (!tag) { tag = { id: crypto.randomUUID(), name: tagName.trim(), hue: (tags.length * 137.508 + 215) % 360 }; await addPlanTag(tag); setTags((current) => [...current, tag!]) }
      const next = { ...draft, item: { ...draft.item, tagIds: [...new Set([...draft.item.tagIds, tag.id])] } }
      storePlanDraft(next); setDraft(next); draftRef.current = next; reloadDrafts(); setTagName('')
    })
  }
  const uploadPhotos = async (files: FileList | null) => {
    if (!selected?.completed || !files?.length) return
    const snapshot = selected
    void run(async () => {
      const ids: string[] = []
      for (const file of Array.from(files)) {
        if (!file.type.startsWith('image/')) throw new Error('请选择照片文件')
        if (file.size > 20 * 1024 * 1024) throw new Error('单张照片请控制在 20 MB 以内')
        const id = await savePlanPhoto(file); ids.push(id)
      }
      await savePlanItemIfCurrent(snapshot, { ...snapshot, photoIds: [...snapshot.photoIds, ...ids] })
      await reload(); setMessage('照片已保存到本机')
    })
  }
  const tagChips = (item: PlanItem) => item.tagIds.map((id) => tags.find((tag) => tag.id === id)).filter((tag): tag is PlanTag => !!tag)
    .map((tag) => <span key={tag.id} className={`mobile-tag is-tone-${tagToneIndex(tag.name)}`}>{tag.name}</span>)
  const buttonBack = <button type="button" className="mobile-icon-button" aria-label="返回" disabled={busy || !!draftError && route.page === 'editor'} onClick={back}><ChevronIcon direction="left" /></button>
  const syncButton = <button type="button" className={`mobile-sync-line ${syncStatus.error ? 'has-error' : ''}`} disabled={busy}
    onClick={() => navigate({ page: 'settings' })}><Icon name={syncStatus.running ? 'sync' : 'check'} /><span>{mobileSyncLabel(syncStatus)}</span></button>
  const needles = query.toLocaleLowerCase().trim().split(/\s+/).filter(Boolean)
  const matchesPlanQuery = (item: PlanItem) =>
    needles.every((word) => [item.title, item.note, item.reflection, item.sourceUrl, ...item.tagIds.map((id) => tags.find((tag) => tag.id === id)?.name)].filter(Boolean).join('\n').toLocaleLowerCase().includes(word))
  const matchesMemoQuery = (memo: SavedMemoEntry) =>
    needles.every((word) => [memo.body, memo.folder || '未分类', ...(memo.tags || [])].join('\n').toLocaleLowerCase().includes(word))
  const sortMemos = (list: SavedMemoEntry[]) => [...list].sort((a, b) => {
    if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1
    return (b.updatedAt || b.savedAt).localeCompare(a.updatedAt || a.savedAt)
  })
  const sortPlans = (list: PlanItem[], done: boolean) => [...list].sort((a, b) =>
    (done ? b.completedDate || b.updatedAt : b.createdAt).localeCompare(done ? a.completedDate || a.updatedAt : a.createdAt),
  )
  const visibleItems = sortPlans(
    items.filter((item) => item.completed === (planView === 'done') && (tagFilter === 'all' || item.tagIds.includes(tagFilter))),
    planView === 'done',
  )
  const visibleMemos = sortMemos(
    memos.filter((memo) => {
      const folder = memo.folder ? normalizeMemoFolderName(memo.folder) : ''
      if (memoFolderFilter === 'all') return true
      if (memoFolderFilter === '__unfiled__') return !folder
      return folder === memoFolderFilter
    }),
  )
  const activeChildFolders = memoFolderFilter !== 'all' && memoFolderFilter !== '__unfiled__'
    ? (folderChildrenMap.get(memoFolderFilter) || [])
    : []
  const searchMemoMatches = needles.length ? sortMemos(memos.filter(matchesMemoQuery)) : []
  const searchWantedMatches = needles.length ? sortPlans(items.filter((item) => !item.completed && matchesPlanQuery(item)), false) : []
  const searchDoneMatches = needles.length ? sortPlans(items.filter((item) => item.completed && matchesPlanQuery(item)), true) : []
  const searchTotalMatches = searchMemoMatches.length + searchWantedMatches.length + searchDoneMatches.length
  const otherTabMatches = tab === 'plan'
    ? items.filter((item) => item.completed !== (planView === 'done') && (tagFilter === 'all' || item.tagIds.includes(tagFilter)))
    : []
  const wantedCount = items.filter((item) => !item.completed).length
  const doneCount = items.filter((item) => item.completed).length
  const memoCount = memos.length
  const detectedLink = draft && !draft.item.sourceUrl?.trim() ? extractFirstSourceUrl(`${draft.item.title}\n${draft.item.note}`) : undefined
  const optionalSummary = draft ? [
    ...draft.item.tagIds.map((id) => tags.find((tag) => tag.id === id)?.name).filter(Boolean),
    draft.item.eventDate && `活动 ${shortDate(draft.item.eventDate)}`,
    draft.item.plannedDate && `计划 ${shortDate(draft.item.plannedDate)}`,
    draft.item.companion !== 'undecided' && companionName(draft.item.companion),
    draft.item.completed && draft.item.completedDate && `完成 ${shortDate(draft.item.completedDate)}`,
  ].filter(Boolean).join(' · ') : ''

  const renderMemoCard = (memo: SavedMemoEntry, showFolderBadge = false) => {
    const key = memoKey(memo)
    const title = memoTitle(memo.body)
    const excerpt = memoExcerpt(memo.body)
    const timeStr = formatMemoListTime(memo.updatedAt || memo.savedAt)
    const cleanFolder = memo.folder ? normalizeMemoFolderName(memo.folder) : ''
    const hasConflict = conflicts.some((entry) => entry.kind === 'memo' && (entry.recordId === memo.id || entry.recordId === memo.path))
    return (
      <button
        key={key}
        type="button"
        className="mobile-plan-row mobile-memo-row"
        aria-label={title}
        onClick={() => navigate({ page: 'memo-detail', id: key })}
      >
        <span className="mobile-plan-row-content">
          <span className="mobile-row-head">
            <strong>{memo.pinned && <span className="mobile-pin-mark">置顶</span>}{title}</strong>
          </span>
          {(timeStr || excerpt) && (
            <span className="mobile-card-summary">
              {timeStr && <time className="mobile-inline-date">{timeStr}</time>}
              {excerpt && <span className="mobile-inline-excerpt">{excerpt}</span>}
            </span>
          )}
          {(hasConflict || (showFolderBadge && cleanFolder)) && (
            <span className="mobile-row-meta">
              {showFolderBadge && cleanFolder && <span className="mobile-meta-pill">{formatFolderDisplayPath(cleanFolder)}</span>}
              {hasConflict && <span className="mobile-conflict-label">版本待核对</span>}
            </span>
          )}
        </span>
      </button>
    )
  }

  const renderPlanCard = (item: PlanItem, isDone: boolean) => {
    const dateStr = formatPlanCardDate(item.completedDate || item.plannedDate || item.eventDate)
    const summaryText = isDone ? item.reflection || item.note : item.note
    const chips = tagChips(item)
    const hasConflict = conflicts.some((entry) => entry.kind === 'plan' && entry.recordId === item.id)
    const hasMeta = chips.length > 0 || item.companion !== 'undecided' || Boolean(item.sourceUrl && sourceUrlHost(item.sourceUrl)) || hasConflict
    return (
      <button
        key={item.id}
        type="button"
        className="mobile-plan-row"
        aria-label={item.title}
        onClick={() => navigate({ page: 'detail', id: item.id })}
      >
        {isDone && item.photoIds[0] && (
          <div className="mobile-memory-cover">
            <Photo id={item.photoIds[0]} preview />
            {item.photoIds.length > 1 && <span className="mobile-photo-count">{item.photoIds.length} 张</span>}
          </div>
        )}
        <span className="mobile-plan-row-content">
          <span className="mobile-row-head">
            <strong>{item.title}</strong>
          </span>
          {(dateStr || summaryText) && (
            <span className="mobile-card-summary">
              {dateStr && <time className="mobile-inline-date">{dateStr}</time>}
              {summaryText && <span className="mobile-inline-excerpt">{summaryText}</span>}
            </span>
          )}
          {hasMeta && (
            <span className="mobile-row-meta">
              {chips}
              {item.companion !== 'undecided' && <span className="mobile-meta-pill">{companionName(item.companion)}</span>}
              {item.sourceUrl && sourceUrlHost(item.sourceUrl) && <span className="mobile-meta-link">↗ {sourceUrlHost(item.sourceUrl)}</span>}
              {hasConflict && <span className="mobile-conflict-label">版本待核对</span>}
            </span>
          )}
        </span>
      </button>
    )
  }

  return <div className={`mobile-plan-app ${route.page === 'list' || route.page === 'settings' ? 'is-warm-canvas' : ''}`}>
    {route.page === 'list' ? <>
      <header className="mobile-topbar mobile-home-topbar">
        <div className="mobile-brand">
          <span className="mobile-brand-mark" aria-hidden="true">
            <Icon name={tab === 'memo' ? 'brand' : tab === 'plan' ? 'plan' : 'search'} />
          </span>
          <h1 className="mobile-brand-title">
            {tab === 'memo' ? 'Memos' : tab === 'plan' ? 'Plan' : '搜索'}
          </h1>
        </div>
        <div className="mobile-topbar-actions">
          {tab === 'plan' ? (
            <button
              className="mobile-circle-button"
              type="button"
              aria-label="记心动"
              disabled={!loaded || !!loadError || !!draftError}
              onClick={startCreate}
            >
              <Icon name="compose" />
            </button>
          ) : (
            <button
              className="mobile-circle-button"
              type="button"
              aria-label="记 Memo"
              disabled={!loaded || !!loadError}
              onClick={startCreateMemo}
            >
              <Icon name="compose" />
            </button>
          )}
          <button
            className={`mobile-circle-button mobile-cloud-button ${syncStatus.running ? 'is-syncing' : ''}`}
            type="button"
            aria-label="设置与同步"
            title={mobileSyncLabel(syncStatus)}
            disabled={busy}
            onClick={() => navigate({ page: 'settings' })}
          >
            <Icon name="settings" />
            {(syncStatus.error || syncStatus.pending > 0 || syncStatus.running) && (
              <span className={`mobile-sync-dot ${syncStatus.error ? 'is-error' : syncStatus.running ? 'is-running' : 'is-pending'}`} aria-hidden="true" />
            )}
          </button>
        </div>
      </header>
      {syncStatus.error && syncButton}
      {tab === 'search' && (
        <div className="mobile-search-panel-head">
          <div className="mobile-search-bar">
            <div className="mobile-search">
              <Icon name="search" />
              <input
                autoFocus
                type="search"
                aria-label="搜索关键词"
                placeholder="搜索 Memo、心动和回忆…"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Escape') {
                    event.preventDefault()
                    setQuery('')
                  }
                }}
              />
              {query && (
                <button type="button" className="mobile-search-clear" aria-label="清空搜索" onClick={() => setQuery('')}>
                  <Icon name="close" />
                </button>
              )}
            </div>
          </div>
          <div className="mobile-search-scopes" role="tablist" aria-label="搜索范围">
            {([
              { value: 'all', label: '全部', count: needles.length ? searchTotalMatches : memoCount + wantedCount + doneCount },
              { value: 'memo', label: 'Memo', count: needles.length ? searchMemoMatches.length : memoCount },
              { value: 'wanted', label: '心动', count: needles.length ? searchWantedMatches.length : wantedCount },
              { value: 'done', label: '回忆', count: needles.length ? searchDoneMatches.length : doneCount },
            ] as const).map((scope) => (
              <button
                key={scope.value}
                type="button"
                role="tab"
                aria-selected={searchScope === scope.value}
                onClick={() => setSearchScope(scope.value)}
              >
                <span>{scope.label}</span>
                {scope.count > 0 && <small>{scope.count}</small>}
              </button>
            ))}
          </div>
        </div>
      )}
      {tab === 'memo' && (
        <div className="mobile-section-bar">
          <div className="mobile-section-title-group">
            <span className="mobile-section-title">
              {memoFolderFilter === 'all'
                ? '最近'
                : memoFolderFilter === '__unfiled__'
                  ? '未分类'
                  : formatFolderDisplayPath(memoFolderFilter)}
            </span>
            {memoFolderFilter !== 'all' && (
              <button
                type="button"
                className="mobile-section-clear"
                aria-label="返回全部 Memo"
                onClick={() => setMemoFolderFilter('all')}
              >
                <Icon name="close" />
              </button>
            )}
          </div>
          <button
            type="button"
            className={`mobile-folder-trigger ${memoFolderFilter !== 'all' ? 'is-filtered' : ''}`}
            aria-label="选择文件夹"
            aria-expanded={folderDrawerOpen}
            onClick={openFolderDrawer}
          >
            <Icon name="folder" />
            <span>
              {memoFolderFilter === 'all'
                ? '文件夹'
                : memoFolderFilter === '__unfiled__'
                  ? '未分类'
                  : getMemoFolderBaseName(memoFolderFilter)}
            </span>
            <ChevronIcon direction="down" />
          </button>
        </div>
      )}
      {tab === 'plan' && (
        <div className="mobile-plan-controls">
          <div className="mobile-plan-subtabs-wrap">
            <div className="mobile-plan-subtabs" role="tablist" aria-label="Plan 状态切换">
              <button type="button" role="tab" aria-selected={planView === 'wanted'} onClick={() => setPlanView('wanted')}>
                <span>心动</span>{wantedCount > 0 && <small>{wantedCount}</small>}
              </button>
              <button type="button" role="tab" aria-selected={planView === 'done'} onClick={() => setPlanView('done')}>
                <span>回忆</span>{doneCount > 0 && <small>{doneCount}</small>}
              </button>
            </div>
            {tags.length > 0 && (
              <ChoicePicker
                label="标签筛选"
                value={tagFilter}
                options={[{ value: 'all', label: '筛选' }, ...tags.map((tag) => ({ value: tag.id, label: tag.name }))]}
                onChange={setTagFilter}
              />
            )}
          </div>
        </div>
      )}
      <main
        ref={listScrollRef}
        className="mobile-scroll mobile-home"
        onTouchStart={(event) => {
          if (pullRefreshing || busy || event.touches.length !== 1) return
          if ((listScrollRef.current?.scrollTop ?? 0) <= 0) {
            pullStartYRef.current = event.touches[0].clientY
          }
        }}
        onTouchMove={(event) => {
          if (pullStartYRef.current === null || pullRefreshing) return
          if ((listScrollRef.current?.scrollTop ?? 0) > 0) {
            pullStartYRef.current = null
            setPullDistance(0)
            return
          }
          const delta = event.touches[0].clientY - pullStartYRef.current
          if (delta > 0) {
            setPullDistance(Math.min(84, delta * 0.45))
          } else {
            setPullDistance(0)
          }
        }}
        onTouchEnd={() => {
          if (pullStartYRef.current === null) return
          pullStartYRef.current = null
          if (pullDistance >= PULL_REFRESH_THRESHOLD && !pullRefreshing) {
            setPullRefreshing(true)
            setPullDistance(44)
            void (async () => {
              try {
                if (syncStatus.configured && usesNativeRecordStore()) {
                  await syncRef.current?.sync()
                }
                await reload()
              } catch (error) {
                setMessage(errorText(error))
              } finally {
                setPullRefreshing(false)
                setPullDistance(0)
              }
            })()
          } else {
            setPullDistance(0)
          }
        }}
      >
        {(pullDistance > 6 || pullRefreshing) && (
          <div className="mobile-pull-indicator" style={{ height: `${Math.round(pullDistance)}px` }} role="status">
            {pullRefreshing ? '正在同步…' : pullDistance >= PULL_REFRESH_THRESHOLD ? '松开立即同步' : '下拉刷新同步'}
          </div>
        )}
        {loadError ? <div className="mobile-empty" role="alert"><strong>内容暂时无法读取</strong><p>{loadError}</p><button type="button" onClick={() => { void reload() }}>重新加载</button></div>
          : !loaded ? <p className="mobile-loading" role="status">{tab === 'memo' ? '正在读取 Memo…' : tab === 'plan' ? '正在读取心动…' : '正在读取…'}</p> : tab === 'memo' ? <>
            {conflicts.length > 0 && <button type="button" className="mobile-notice" onClick={() => navigate({ page: 'conflicts' })}>{conflicts.length} 条记录有不同版本，查看并核对<ChevronIcon direction="right" /></button>}
            {savedMemoDraft && (savedMemoDraft.title.trim() || savedMemoDraft.detail.trim()) && (
              <div className="mobile-drafts">
                <button type="button" onClick={() => resumeMemoDraft(savedMemoDraft)}>
                  <span>继续草稿</span>
                  <strong>{savedMemoDraft.title.trim() || memoTitle(savedMemoDraft.detail)}</strong>
                </button>
              </div>
            )}
            {activeChildFolders.length > 0 && (
              <div className="mobile-subfolder-strip" aria-label="子文件夹">
                {activeChildFolders.map((child) => (
                  <button
                    key={child}
                    type="button"
                    className="mobile-subfolder-chip"
                    onClick={() => setMemoFolderFilter(child)}
                  >
                    <Icon name="folder" />
                    <span>{getMemoFolderBaseName(child)}</span>
                    <small>{folderSubtreeCounts.get(child) ?? 0}</small>
                  </button>
                ))}
              </div>
            )}
            {visibleMemos.length ? (
              <div className="mobile-wanted-list mobile-memo-list">
                {visibleMemos.map((memo) => renderMemoCard(memo))}
              </div>
            ) : (
              <div className="mobile-empty">
                <strong>{memoFolderFilter !== 'all' ? '当前文件夹暂无直接 Memo' : '随手记下一篇 Memo'}</strong>
                <p>
                  {memoFolderFilter !== 'all'
                    ? activeChildFolders.length > 0
                      ? '可以点上方子文件夹查看，或直接在这里记一篇新的 Memo。'
                      : '点击右上角新建，或切换其他文件夹查看。'
                    : '支持 Markdown 排版、任务勾选与多端图文同步。'}
                </p>
                {memoFolderFilter !== 'all' && (
                  <button type="button" onClick={() => setMemoFolderFilter('all')}>查看全部 Memo</button>
                )}
              </div>
            )}
          </> : tab === 'plan' ? <>
            {draftError && <p className="mobile-notice" role="alert">{draftError}</p>}
            {conflicts.length > 0 && <button type="button" className="mobile-notice" onClick={() => navigate({ page: 'conflicts' })}>{conflicts.length} 条记录有不同版本，查看并核对<ChevronIcon direction="right" /></button>}
            {visibleItems.length ? (
              <div className={planView === 'done' ? 'mobile-memory-list' : 'mobile-wanted-list'}>
                {visibleItems.map((item) => renderPlanCard(item, planView === 'done'))}
              </div>
            ) : (
              <div className="mobile-empty">
                <strong>{tagFilter !== 'all' ? '没有找到符合条件的内容' : planView === 'wanted' ? '记下一件心动的事' : '体验过的事，收进回忆'}</strong>
                <p>{tagFilter !== 'all' ? '试试其他标签' : planView === 'wanted' ? '想去的地方、想试的事，先写一句就好。' : '之后可以补上那天的照片和感想。'}</p>
                {tagFilter !== 'all' && otherTabMatches.length > 0 && (
                  <button type="button" onClick={() => setPlanView(planView === 'wanted' ? 'done' : 'wanted')}>
                    在「{planView === 'wanted' ? '回忆' : '心动'}」中找到 {otherTabMatches.length} 条 →
                  </button>
                )}
                {tagFilter !== 'all' && (
                  <button type="button" onClick={() => setTagFilter('all')}>清除筛选条件</button>
                )}
              </div>
            )}
          </> : <>
            {!needles.length ? (
              <div className="mobile-search-idle">
                <div className="mobile-search-summary-card">
                  <strong>全局搜索</strong>
                  <p>输入关键词同时检索 {memoCount} 篇 Memo、{wantedCount} 条心动和 {doneCount} 条回忆。</p>
                </div>
                {allFoldersInTreeOrder.length > 0 && (
                  <div className="mobile-search-quick-folders">
                    <span className="mobile-search-group-label">快速进入文件夹</span>
                    <div className="mobile-subfolder-strip">
                      {allFoldersInTreeOrder.slice(0, 8).map((node) => (
                        <button
                          key={node.name}
                          type="button"
                          className="mobile-subfolder-chip"
                          onClick={() => { setMemoFolderFilter(node.name); setTab('memo') }}
                        >
                          <Icon name="folder" />
                          <span>{formatFolderDisplayPath(node.name)}</span>
                          <small>{folderSubtreeCounts.get(node.name) ?? 0}</small>
                        </button>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            ) : (() => {
              const showMemo = searchScope === 'all' || searchScope === 'memo'
              const showWanted = searchScope === 'all' || searchScope === 'wanted'
              const showDone = searchScope === 'all' || searchScope === 'done'
              const scopedCount = (showMemo ? searchMemoMatches.length : 0)
                + (showWanted ? searchWantedMatches.length : 0)
                + (showDone ? searchDoneMatches.length : 0)
              if (scopedCount === 0) {
                return (
                  <div className="mobile-empty">
                    <strong>没有找到匹配的内容</strong>
                    <p>换个关键词，或切换上方范围试试。</p>
                    {searchScope === 'wanted' && searchDoneMatches.length > 0 && (
                      <button type="button" onClick={() => setSearchScope('done')}>在「回忆」中找到 {searchDoneMatches.length} 条 →</button>
                    )}
                    {searchScope === 'done' && searchWantedMatches.length > 0 && (
                      <button type="button" onClick={() => setSearchScope('wanted')}>在「心动」中找到 {searchWantedMatches.length} 条 →</button>
                    )}
                    {searchScope !== 'all' && searchTotalMatches > 0 && (
                      <button type="button" onClick={() => setSearchScope('all')}>在全部结果中查看 {searchTotalMatches} 条 →</button>
                    )}
                    <button type="button" onClick={() => setQuery('')}>清空搜索</button>
                  </div>
                )
              }
              return (
                <div className="mobile-search-results">
                  {showMemo && searchMemoMatches.length > 0 && (
                    <section className="mobile-search-group">
                      {searchScope === 'all' && <h2 className="mobile-search-group-label">Memo · {searchMemoMatches.length}</h2>}
                      <div className="mobile-wanted-list mobile-memo-list">
                        {searchMemoMatches.map((memo) => renderMemoCard(memo, true))}
                      </div>
                    </section>
                  )}
                  {showWanted && searchWantedMatches.length > 0 && (
                    <section className="mobile-search-group">
                      {searchScope === 'all' && <h2 className="mobile-search-group-label">心动 · {searchWantedMatches.length}</h2>}
                      <div className="mobile-wanted-list">
                        {searchWantedMatches.map((item) => renderPlanCard(item, false))}
                      </div>
                    </section>
                  )}
                  {showDone && searchDoneMatches.length > 0 && (
                    <section className="mobile-search-group">
                      {searchScope === 'all' && <h2 className="mobile-search-group-label">回忆 · {searchDoneMatches.length}</h2>}
                      <div className="mobile-memory-list">
                        {searchDoneMatches.map((item) => renderPlanCard(item, true))}
                      </div>
                    </section>
                  )}
                </div>
              )
            })()}
          </>}
      </main>
      <nav className="mobile-bottom-nav" role="tablist" aria-label="模块切换">
        {([
          { value: 'memo', label: 'Memo', icon: 'memo' },
          { value: 'plan', label: 'Plan', icon: 'plan' },
          { value: 'search', label: '搜索', icon: 'search' },
        ] as const).map((entry) => (
          <button
            key={entry.value}
            type="button"
            role="tab"
            className={`mobile-bottom-nav-item ${tab === entry.value ? 'is-active' : ''}`}
            aria-label={entry.label}
            aria-selected={tab === entry.value}
            onClick={() => setTab(entry.value)}
          >
            <Icon name={entry.icon} />
            <span>{entry.label}</span>
          </button>
        ))}
      </nav>
      {folderDrawerOpen && (
        <div
          className="mobile-folder-sheet-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label="选择文件夹"
          onClick={closeFolderDrawer}
        >
          <div className="mobile-folder-sheet" onClick={(event) => event.stopPropagation()}>
            <div className="mobile-folder-sheet-handle" aria-hidden="true" />
            <div className="mobile-folder-sheet-header">
              <h2>文件夹</h2>
              <div className="mobile-folder-sheet-actions">
                <button
                  type="button"
                  className="mobile-text-action is-accent"
                  onClick={() => setDrawerCreatingFolder((open) => !open)}
                >
                  {drawerCreatingFolder ? '取消' : '+ 新建'}
                </button>
                <button
                  type="button"
                  className="mobile-circle-button is-compact"
                  aria-label="关闭文件夹列表"
                  onClick={closeFolderDrawer}
                >
                  <Icon name="close" />
                </button>
              </div>
            </div>
            {drawerCreatingFolder && (
              <div className="mobile-folder-sheet-create">
                <input
                  autoFocus
                  aria-label="新建文件夹名称"
                  placeholder="文件夹名，如 Daily/11月"
                  value={drawerNewFolderName}
                  onChange={(event) => setDrawerNewFolderName(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.nativeEvent.isComposing || event.keyCode === 229) return
                    if (event.key === 'Enter') {
                      event.preventDefault()
                      createNewMemoFolder(drawerNewFolderName, true)
                    } else if (event.key === 'Escape') {
                      event.preventDefault()
                      setDrawerCreatingFolder(false)
                      setDrawerNewFolderName('')
                    }
                  }}
                />
                <button
                  type="button"
                  disabled={!drawerNewFolderName.trim()}
                  onClick={() => createNewMemoFolder(drawerNewFolderName, true)}
                >
                  创建
                </button>
              </div>
            )}
            <div className="mobile-folder-tree" role="group" aria-label="Memo 文件夹筛选">
              <button
                type="button"
                className={`mobile-folder-tree-item ${memoFolderFilter === 'all' ? 'is-active' : ''}`}
                onClick={() => { setMemoFolderFilter('all'); closeFolderDrawer() }}
              >
                <span className="mobile-folder-toggle-spacer" aria-hidden="true" />
                <Icon name="memo" />
                <span className="mobile-folder-tree-name">全部 Memo</span>
                <span className="mobile-folder-tree-count">{memoCount}</span>
              </button>
              <button
                type="button"
                className={`mobile-folder-tree-item ${memoFolderFilter === '__unfiled__' ? 'is-active' : ''}`}
                onClick={() => { setMemoFolderFilter('__unfiled__'); closeFolderDrawer() }}
              >
                <span className="mobile-folder-toggle-spacer" aria-hidden="true" />
                <Icon name="folder" />
                <span className="mobile-folder-tree-name">未分类</span>
                <span className="mobile-folder-tree-count">{unfiledMemoCount}</span>
              </button>
              {visibleFolderTreeNodes.map((node) => {
                const directCount = folderDirectCounts.get(node.name) ?? 0
                const subtreeCount = folderSubtreeCounts.get(node.name) ?? 0
                const shownCount = node.collapsed ? subtreeCount : directCount
                return (
                  <div
                    key={node.name}
                    className={`mobile-folder-tree-row ${memoFolderFilter === node.name ? 'is-active' : ''}`}
                    style={{ paddingLeft: `${12 + node.depth * 18}px` }}
                  >
                    {node.hasChildren ? (
                      <button
                        type="button"
                        className="mobile-folder-toggle"
                        aria-label={node.collapsed ? `展开 ${node.baseName}` : `折叠 ${node.baseName}`}
                        aria-expanded={!node.collapsed}
                        onClick={() => toggleFolderCollapsed(node.name)}
                      >
                        <ChevronIcon direction={node.collapsed ? 'right' : 'down'} />
                      </button>
                    ) : (
                      <span className="mobile-folder-toggle-spacer" aria-hidden="true" />
                    )}
                    <button
                      type="button"
                      className="mobile-folder-tree-select"
                      aria-label={`筛选文件夹 ${node.name}`}
                      aria-pressed={memoFolderFilter === node.name}
                      onClick={() => { setMemoFolderFilter(node.name); closeFolderDrawer() }}
                    >
                      <Icon name="folder" />
                      <span className="mobile-folder-tree-name">{node.baseName}</span>
                      <span className="mobile-folder-tree-count">{shownCount}</span>
                    </button>
                  </div>
                )
              })}
            </div>
          </div>
        </div>
      )}
    </> : route.page === 'memo-detail' ? <>
      <header className="mobile-topbar">
        {buttonBack}
        <span className="mobile-topbar-spacer" />
        <div className="mobile-topbar-actions">
          {memoHeadings.length >= 2 && (
            <button
              className="mobile-icon-button"
              type="button"
              aria-label="文档目录"
              aria-pressed={memoTocOpen}
              onClick={() => setMemoTocOpen((open) => !open)}
            >
              <Icon name="list" />
            </button>
          )}
          <button
            className="mobile-icon-button"
            type="button"
            aria-label="编辑 Memo"
            disabled={busy || !selectedMemo || !!selectedMemoConflict}
            onClick={startEditMemo}
          >
            <Icon name="edit" />
          </button>
        </div>
      </header>
      {memoTocOpen && memoHeadings.length >= 2 && (
        <nav className="mobile-memo-toc" aria-label="章节大纲">
          <div className="mobile-memo-toc-header">
            <span>大纲目录</span>
            <button type="button" onClick={() => setMemoTocOpen(false)} aria-label="收起目录">收起</button>
          </div>
          <div className="mobile-memo-toc-list">
            {memoHeadings.map((heading) => (
              <button
                key={heading.id}
                type="button"
                className={`mobile-memo-toc-item is-h${heading.level}`}
                onClick={() => {
                  const target = memoDetailScrollRef.current?.querySelector(`#${CSS.escape(heading.id)}`)
                  target?.scrollIntoView({ behavior: 'smooth', block: 'start' })
                  setMemoTocOpen(false)
                }}
              >
                <span className="outline-level">H{heading.level}</span>
                <span className="outline-text">{heading.text}</span>
              </button>
            ))}
          </div>
        </nav>
      )}
      <main ref={memoDetailScrollRef} className="mobile-scroll mobile-detail mobile-memo-detail">
        {selectedMemo ? <>
          {selectedMemoConflict && (
            <button type="button" className="mobile-notice" onClick={() => navigate({ page: 'conflicts' })}>
              这篇 Memo 有不同版本，请先核对
            </button>
          )}
          <h1 className="memo-md-doc-title">{memoTitle(selectedMemo.body)}</h1>
          <p className="mobile-memo-meta">
            {formatMemoDateTime(selectedMemo.updatedAt || selectedMemo.savedAt)}
            {' · '}
            {selectedMemo.folder ? formatFolderDisplayPath(normalizeMemoFolderName(selectedMemo.folder)) : '未分类'}
            {' · '}
            {memoWordCount(selectedMemo.body)} 字
          </p>
          <MarkdownPreview
            title=""
            body={memoDetail(selectedMemo.body)}
            onToggleTask={selectedMemoConflict ? undefined : toggleMemoTask}
            onOpenImage={openLightbox}
          />
          <details className="mobile-more">
            <summary className="chevron-summary">更多操作<ChevronIcon direction="right" /></summary>
            <div className="mobile-detail-fields">
              <div>
                <span>所属文件夹</span>
                <ChoicePicker
                  label="所属文件夹"
                  value={selectedMemo.folder ? normalizeMemoFolderName(selectedMemo.folder) : '__unfiled__'}
                  options={folderPickerOptions}
                  onChange={changeSelectedMemoFolder}
                />
              </div>
              <button type="button" disabled={busy || !!selectedMemoConflict} onClick={toggleSelectedMemoPin}>
                <span>置顶状态</span>
                <span>{selectedMemo.pinned ? '已置顶 · 点击取消' : '未置顶 · 点击置顶'}<ChevronIcon direction="right" /></span>
              </button>
            </div>
            <button
              type="button"
              className="mobile-danger"
              disabled={busy || !!selectedMemoConflict}
              onClick={() => setConfirmDeleteMemo(structuredClone(selectedMemo))}
            >
              删除这篇 Memo
            </button>
            {confirmDeleteMemo && (
              <div className="mobile-delete-confirm" role="alertdialog" aria-label="确认删除 Memo">
                <p>删除「{memoTitle(confirmDeleteMemo.body)}」？历史版本仍保留。</p>
                <div>
                  <button type="button" disabled={busy} onClick={() => setConfirmDeleteMemo(null)}>取消</button>
                  <button
                    className="mobile-danger"
                    type="button"
                    disabled={busy}
                    onClick={() => {
                      void run(async () => {
                        await deleteMemoItemIfCurrent(confirmDeleteMemo)
                        await reload()
                        history.replaceState({ mobilePlan: { page: 'list' } }, '')
                        setRoute({ page: 'list' })
                        setConfirmDeleteMemo(null)
                        setMessage('已删除 Memo')
                      })
                    }}
                  >
                    确认删除
                  </button>
                </div>
              </div>
            )}
          </details>
        </> : (
          <div className="mobile-empty" role="status">
            <strong>这篇 Memo 已不存在</strong>
            <p>可能已在其他设备删除。</p>
          </div>
        )}
      </main>
    </> : route.page === 'memo-editor' && memoDraft ? (
      <form className="mobile-page" onSubmit={saveMemo}>
        <header className="mobile-topbar">
          {buttonBack}
          <h1>{memoDraft.base ? '编辑 Memo' : '记 Memo'}</h1>
          <div className="mobile-topbar-actions">
            <button
              type="button"
              className="mobile-preview-toggle"
              aria-pressed={memoEditorPreview}
              onClick={() => setMemoEditorPreview((prev) => !prev)}
            >
              {memoEditorPreview ? '编辑' : '预览'}
            </button>
            <button
              type="submit"
              className="mobile-save"
              disabled={busy || (!memoDraft.title.trim() && !memoDraft.detail.trim())}
            >
              保存
            </button>
          </div>
        </header>
        <fieldset className="mobile-scroll mobile-editor mobile-memo-editor" disabled={busy}>
          {memoEditorPreview ? (
            <div className="mobile-memo-editor-preview">
              <MarkdownPreview
                title={memoDraft.title.trim() || '无标题 Memo'}
                body={memoDraft.detail}
                onOpenImage={openLightbox}
              />
            </div>
          ) : (
            <>
              <input
                className="mobile-title-input"
                autoFocus={!memoDraft.base}
                aria-label="Memo 标题"
                placeholder="标题"
                value={memoDraft.title}
                onChange={(event) => setMemoDraft({ ...memoDraft, title: event.target.value })}
              />
              <div className="mobile-md-toolbar" role="toolbar" aria-label="Markdown 快捷格式">
                <button type="button" onClick={() => applyMemoQuickFormat('task')}>- [ ] 待办</button>
                <button type="button" onClick={() => applyMemoQuickFormat('heading')}>## 标题</button>
                <button type="button" onClick={() => applyMemoQuickFormat('list')}>- 列表</button>
                <button type="button" onClick={() => applyMemoQuickFormat('bold')}>**加粗**</button>
                <button type="button" onClick={() => applyMemoQuickFormat('code')}>`代码`</button>
                <button type="button" onClick={() => memoPhotoInput.current?.click()} aria-label="插入图片">
                  <Icon name="image" />图片
                </button>
                <input
                  ref={memoPhotoInput}
                  hidden
                  type="file"
                  accept="image/png,image/jpeg,image/webp,image/gif"
                  multiple
                  onChange={(event) => {
                    void uploadMemoImages(event.target.files)
                    event.target.value = ''
                  }}
                />
              </div>
              <textarea
                ref={memoTextareaRef}
                className="mobile-note-input mobile-memo-textarea"
                aria-label="Memo 正文"
                placeholder="支持 Markdown 语法，回车自动续写列表…"
                value={memoDraft.detail}
                onChange={(event) => setMemoDraft({ ...memoDraft, detail: event.target.value })}
                onKeyDown={(event) => {
                  const target = event.currentTarget
                  const result = handleEditorKey(
                    event.key,
                    event.shiftKey,
                    event.metaKey,
                    event.ctrlKey,
                    memoDraft.detail,
                    target.selectionStart,
                    target.selectionEnd,
                  )
                  if (result.handled) {
                    event.preventDefault()
                    setMemoDraft({ ...memoDraft, detail: result.nextValue })
                    requestAnimationFrame(() => {
                      const nextArea = memoTextareaRef.current
                      if (!nextArea) return
                      nextArea.setSelectionRange(result.nextStart, result.nextEnd)
                      scrollTextareaCaretIntoView(nextArea)
                    })
                  }
                }}
              />
            </>
          )}
          <div className="mobile-memo-folder-bar">
            <div className="mobile-field-row">
              <span>文件夹</span>
              <div className="mobile-memo-folder-actions">
                <ChoicePicker
                  label="选择文件夹"
                  value={memoDraft.folder || '__unfiled__'}
                  options={folderPickerOptions}
                  onChange={(val) => setMemoDraft({ ...memoDraft, folder: val === '__unfiled__' ? '' : val })}
                />
                <button
                  type="button"
                  className="mobile-text-action is-accent"
                  onClick={() => setCreatingFolder((open) => !open)}
                >
                  {creatingFolder ? '取消' : '+ 新建文件夹'}
                </button>
              </div>
            </div>
            {creatingFolder && (
              <div className="mobile-create-tag">
                <input
                  aria-label="新文件夹名称"
                  placeholder="输入新文件夹名称（支持 父/子）"
                  value={newFolderName}
                  onChange={(event) => setNewFolderName(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.nativeEvent.isComposing || event.keyCode === 229) return
                    if (event.key === 'Enter') {
                      event.preventDefault()
                      createNewMemoFolder()
                    }
                  }}
                />
                <button type="button" disabled={!newFolderName.trim()} onClick={() => createNewMemoFolder()}>创建</button>
              </div>
            )}
          </div>
          {(memoDraft.title.trim() || memoDraft.detail.trim()) && (
            <>
              <p className="mobile-draft-hint">草稿已自动暂存在本机</p>
              <button type="button" className="mobile-text-action" onClick={discardMemoDraft}>丢弃这份草稿</button>
            </>
          )}
        </fieldset>
      </form>
    ) : route.page === 'editor' && draft ? <form className="mobile-page" onSubmit={save}>
      <header className="mobile-topbar">{buttonBack}<h1>{draft.base ? '编辑' : '记心动'}</h1><button type="submit" className="mobile-save" disabled={busy || !draft.item.title.trim()}>保存</button></header>
      <fieldset className="mobile-scroll mobile-editor" disabled={busy}>
        <input key={draft.item.id} className="mobile-title-input" autoFocus={!draft.shareId} aria-label="想做什么" placeholder="想做什么？" value={draft.item.title} onChange={(event) => patchDraft({ title: event.target.value })} />
        <textarea className="mobile-note-input" aria-label="想法与备注" placeholder="想法与备注，之后再补也可以" value={draft.item.note} onChange={(event) => patchDraft({ note: event.target.value })} />
        {sourceOpen ? <label className="mobile-source-field"><span className="mobile-source-header"><span>来源链接</span>{draft.item.sourceUrl && <button type="button" className="mobile-source-clear" onClick={() => patchDraft({ sourceUrl: '' })}>清除</button>}</span><input type="url" inputMode="url" autoCapitalize="none" spellCheck={false} aria-label="来源链接" placeholder="https://" value={draft.item.sourceUrl || ''} onChange={(event) => patchDraft({ sourceUrl: event.target.value })} /></label>
          : <div className="mobile-source-actions"><button type="button" className="mobile-text-action" onClick={() => setSourceOpen(true)}><Icon name="link" />添加来源链接</button></div>}
        {detectedLink && <button type="button" className="mobile-text-action is-accent" onClick={() => {
          const cleanedTitle = draft.item.title.replace(detectedLink.rawUrl, '').replace(/\s+[，。！？、；：.,!?;:]*$/u, '').trim()
          const nextTitle = draft.item.title.includes(detectedLink.rawUrl) ? cleanedTitle || draft.item.title : draft.item.title
          setSourceOpen(true); patchDraft({ title: nextTitle, sourceUrl: detectedLink.normalizedUrl })
        }}><Icon name="link" />提取链接 · {sourceUrlHost(detectedLink.normalizedUrl)}</button>}
        {draft.item.completed && <label className="mobile-reflection-field"><span>那天的感想</span><textarea aria-label="那天的感想" placeholder="留下几句话，之后再回来看看" value={draft.item.reflection} onChange={(event) => patchDraft({ reflection: event.target.value })} /></label>}
        <details className="mobile-optional"><summary className="chevron-summary"><span>补充信息</span>{optionalSummary && <small className="mobile-optional-summary">{optionalSummary}</small>}<ChevronIcon direction="right" /></summary>
          <div className="mobile-optional-content">
            <div className="mobile-edit-tags"><span>标签</span><div>{tags.map((tag) => <button type="button" key={tag.id} className="mobile-tag" aria-pressed={draft.item.tagIds.includes(tag.id)} disabled={conflicts.some((entry) => entry.kind === 'tag' && entry.recordId === tag.id)} onClick={() => patchDraft({ tagIds: draft.item.tagIds.includes(tag.id) ? draft.item.tagIds.filter((id) => id !== tag.id) : [...draft.item.tagIds, tag.id] })}>{tag.name}</button>)}</div>
              <div className="mobile-create-tag"><input aria-label="新标签" placeholder="新标签" value={tagName} onChange={(event) => setTagName(event.target.value)} onKeyDown={(event) => { if (event.key === 'Enter') { event.preventDefault(); addTag() } }} /><button type="button" disabled={!tagName.trim()} onClick={addTag}>添加</button></div>
            </div>
            <div className="mobile-field-row"><span>活动日期</span><DatePicker label="活动日期" value={draft.item.eventDate} clearable onChange={(eventDate) => patchDraft({ eventDate })} /></div>
            <div className="mobile-field-row"><span>计划日期</span><DatePicker label="计划日期" value={draft.item.plannedDate} clearable onChange={(plannedDate) => patchDraft({ plannedDate })} /></div>
            <div className="mobile-field-row"><span>同行方式</span><ChoicePicker label="同行方式" value={draft.item.companion} options={companions} onChange={(companion) => patchDraft({ companion })} /></div>
            {draft.item.completed && <div className="mobile-field-row"><span>完成日期</span><DatePicker label="完成日期" value={draft.item.completedDate} clearable onChange={(completedDate) => patchDraft({ completedDate })} /></div>}
          </div>
        </details>
        {draftError && <div className="mobile-inline-error" role="alert"><p>{draftError}</p><button type="button" className="mobile-text-action" onClick={() => {
          try { storePlanDraft(draft); draftPersistenceFailed.current = false; reloadDrafts(); setMessage('草稿已保存') }
          catch (error) { setMessage(errorText(error)) }
        }}>重试保存草稿</button></div>}
        <p className="mobile-draft-hint">返回后可继续这份草稿</p>
        <button type="button" className="mobile-text-action" onClick={() => setConfirmDiscard(true)}>丢弃这份草稿</button>
        {confirmDiscard && <div className="mobile-delete-confirm" role="alertdialog" aria-label="丢弃草稿"><p>丢弃尚未保存的内容？</p><div><button type="button" onClick={() => setConfirmDiscard(false)}>继续编辑</button><button type="button" className="mobile-danger" onClick={() => { void run(async () => {
          if (draft.shareId) { await acknowledgeSharedPlan(draft.shareId); setPendingShare(await readSharedPlan()) }
          removePlanDraft(draft.item.id); draftPersistenceFailed.current = false; reloadDrafts(); setDraft(null); setConfirmDiscard(false)
          history.replaceState({ mobilePlan: { page: 'list' } }, ''); setRoute({ page: 'list' })
        }) }}>确认丢弃</button></div></div>}
      </fieldset>
    </form> : route.page === 'settings' ? <MobileSettings back={buttonBack} status={syncStatus} sync={syncRef.current} onMessage={setMessage} onConflicts={() => navigate({ page: 'conflicts' })} conflictCount={conflicts.length} />
      : route.page === 'conflicts' ? <MobileConflicts back={buttonBack} conflicts={conflicts} busy={busy} onResolve={(conflict, changeId) => { void run(async () => { await saveReviewedRecord(conflict, changeId); await reload(); setMessage('已保留所选版本') }) }} />
      : <>
        <header className="mobile-topbar"><div className="mobile-back-label">{buttonBack}<span>{selected?.completed ? '回忆' : '心动'}</span></div><span />
          <button className="mobile-icon-button" type="button" aria-label="编辑这条记录" disabled={busy || !selected || !!selectedConflict} onClick={startEdit}><Icon name="edit" /></button></header>
        <main className="mobile-scroll mobile-detail">
          {selected ? <>
            <h1>{selected.title}</h1>{selected.note && <p className="mobile-detail-note">{selected.note}</p>}
            {selectedConflict && <button type="button" className="mobile-notice" onClick={() => navigate({ page: 'conflicts' })}>这条记录有不同版本，请先核对</button>}
            {!selectedConflict && drafts.some((entry) => entry.item.id === selected.id) && <button type="button" className="mobile-notice" onClick={startEdit}><span>有一份未保存的修改草稿，继续编辑</span><ChevronIcon direction="right" /></button>}
            {selected.sourceUrl && <button type="button" className="mobile-source-link" onClick={() => { void openSourceLink(selected.sourceUrl!).catch((error) => setMessage(errorText(error))) }}><Icon name="link" /><span>来源链接{sourceUrlHost(selected.sourceUrl) ? ` · ${sourceUrlHost(selected.sourceUrl)}` : ''}</span><strong>查看原内容 ↗</strong></button>}
            <div className="mobile-detail-fields">
              <button type="button" onClick={startEdit} disabled={busy || !!selectedConflict}><span>标签</span><span>{tagChips(selected).length ? tagChips(selected) : '未添加'}<ChevronIcon direction="right" /></span></button>
              {selected.eventDate && <button type="button" onClick={startEdit} disabled={busy || !!selectedConflict}><span>活动日期</span><span><time>{selected.eventDate.replace(/-/g, '/')}</time><ChevronIcon direction="right" /></span></button>}
              <button type="button" onClick={startEdit} disabled={busy || !!selectedConflict}><span>计划日期</span><span>{selected.plannedDate?.replace(/-/g, '/') || '未安排'}<ChevronIcon direction="right" /></span></button>
              <button type="button" onClick={startEdit} disabled={busy || !!selectedConflict}><span>同行方式</span><span>{companionName(selected.companion)}<ChevronIcon direction="right" /></span></button>
            </div>
            {selected.completed && <section className="mobile-memory-detail"><h2>那天的感想</h2>{selected.reflection ? <p>{selected.reflection}</p> : <button type="button" className="mobile-text-action" onClick={startEdit}>写几句感想</button>}
              {selected.completedDate && <time>{selected.completedDate.replace(/-/g, '/')}</time>}
              <div className="mobile-photos">{selected.photoIds.map((id) => <Photo key={id} id={id} onOpen={openLightbox} />)}</div>
              <button type="button" className="mobile-text-action" disabled={busy || !!selectedConflict} onClick={() => photoInput.current?.click()}><Icon name="plus" />添加照片</button>
              <input ref={photoInput} hidden type="file" accept="image/*" multiple onChange={(event) => { void uploadPhotos(event.target.files); event.target.value = '' }} />
            </section>}
            <details className="mobile-more"><summary className="chevron-summary">更多操作<ChevronIcon direction="right" /></summary>
              <button type="button" className="mobile-danger" disabled={busy || !!selectedConflict} onClick={() => setConfirmDelete(structuredClone(selected))}>删除这条记录</button>
              {confirmDelete && <div className="mobile-delete-confirm" role="alertdialog" aria-label="确认删除"><p>删除「{confirmDelete.title}」？历史版本仍保留。</p><div><button type="button" disabled={busy} onClick={() => setConfirmDelete(null)}>取消</button><button className="mobile-danger" type="button" disabled={busy} onClick={() => { void run(async () => { await deletePlanItemIfCurrent(confirmDelete); await reload(); history.replaceState({ mobilePlan: { page: 'list' } }, ''); setRoute({ page: 'list' }); setConfirmDelete(null); setMessage('已删除') }) }}>确认删除</button></div></div>}
            </details>
          </> : <div className="mobile-empty" role="status"><strong>这条记录已不存在</strong><p>可能已在其他设备删除，未完成草稿仍会保留。</p></div>}
        </main>
        {selected && <footer className="mobile-detail-footer"><button type="button" className="mobile-primary" disabled={busy || !!selectedConflict} onClick={complete}><Icon name="check" />{selected.completed ? '移回心动' : '收进回忆'}</button>{syncButton}</footer>}
      </>}
    {pendingShare && !(route.page === 'editor' && draft?.shareId === pendingShare.id) && <button type="button" className="mobile-share-notice" disabled={busy || !!draftError} onClick={() => {
      if (draftPersistenceFailed.current) return
      openedShare.current = ''; setPendingShare({ ...pendingShare }); navigate({ page: 'list' })
    }}>有一条分享待处理，点此打开</button>}
    {message && <div className="mobile-toast" role="status">{message}</div>}
    {busy && <span className="mobile-saving" role="status">正在保存…</span>}
    {photoLightbox && (
      <div
        className="memo-lightbox-overlay"
        role="dialog"
        aria-modal="true"
        aria-label="图片大图预览"
        onClick={closeLightbox}
      >
        <div className="memo-lightbox-content" onClick={(event) => event.stopPropagation()}>
          <img src={photoLightbox.src} alt={photoLightbox.alt} className="memo-lightbox-img" />
          <div className="memo-lightbox-bar">
            <span className="memo-lightbox-alt">{photoLightbox.alt}</span>
            <button
              type="button"
              className="memo-lightbox-close-btn"
              onClick={closeLightbox}
              aria-label="关闭大图预览"
            >
              关闭
            </button>
          </div>
        </div>
      </div>
    )}
  </div>
}

const SYNC_PROVIDER_OPTIONS: ReadonlyArray<{ value: SyncProvider; label: string }> = [
  { value: 'webdav', label: '坚果云 WebDAV' },
  { value: 'cloudflare', label: 'Cloudflare D1 (SQL)' },
]

function MobileSettings({ back, status, sync, onMessage, onConflicts, conflictCount }: {
  back: ReactNode; status: MobileSyncStatus; sync: ReturnType<typeof createMobileSync> | null
  onMessage: (message: string) => void; onConflicts: () => void; conflictCount: number
}) {
  const [provider, setProvider] = useState<SyncProvider>(() => status.provider || getSyncProvider())
  const [username, setUsername] = useState(status.username || '')
  const [password, setPassword] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [theme, setTheme] = useState(getAppliedTheme())
  const isCloudflare = provider === 'cloudflare'
  useEffect(() => {
    setUsername(status.username || '')
  }, [status.provider, status.username])
  const work = async (action: () => Promise<unknown>) => {
    if (busy) return
    setBusy(true); setError('')
    try { await action() } catch (failure) { setError(failure instanceof Error ? failure.message : String(failure)) } finally { setBusy(false) }
  }
  const onProviderChange = (next: SyncProvider) => {
    setProvider(next)
    setPassword('')
    setError('')
    sync?.switchProvider(next)
  }
  const isCurrentConfigured = status.configured && status.provider === provider
  const credentialForm = (
    <form onSubmit={(event) => { event.preventDefault(); void work(async () => { await sync?.connect(username, password, provider); setPassword(''); onMessage('已连接并同步') }) }}>
      <fieldset disabled={busy || status.running || !usesNativeRecordStore()}>
        {isCloudflare ? <>
          <label>Worker 地址<input type="url" autoComplete="off" autoCapitalize="none" placeholder="https://memos-sync.your-subdomain.workers.dev" value={username} onChange={(event) => setUsername(event.target.value)} required /></label>
          <label>同步 Token<input type="password" autoComplete="off" placeholder={isCurrentConfigured ? '已加密保存，如需更换请重新输入' : 'Worker SYNC_TOKEN'} value={password} onChange={(event) => setPassword(event.target.value)} required /></label>
        </> : <>
          <label>坚果云账号<input type="email" autoComplete="username" autoCapitalize="none" value={username} onChange={(event) => setUsername(event.target.value)} required /></label>
          <label>应用密码<input type="password" autoComplete="off" placeholder={isCurrentConfigured ? '已加密保存，如需更换请重新输入' : ''} value={password} onChange={(event) => setPassword(event.target.value)} required /></label>
        </>}
        <p className="mobile-setting-note">{isCloudflare ? '同步 Token 由安卓系统密钥加密保存在本机。应用在前台时自动同步，离线内容会先保存在本机。' : '应用密码由安卓系统密钥加密保存在本机。应用在前台时自动同步，离线内容会先保存在本机。'}</p>
        <button type="submit" className={isCurrentConfigured ? 'mobile-secondary' : 'mobile-primary'} disabled={!username.trim() || !password}>{isCurrentConfigured ? '更新凭据并同步' : '保存并同步'}</button>
      </fieldset>
    </form>
  )
  return <section className="mobile-page"><header className="mobile-topbar">{back}<h1>设置与同步</h1><span className="mobile-topbar-spacer" /></header>
    <main className="mobile-scroll mobile-settings">
      <h2>与电脑同步</h2>
      <p>{isCloudflare ? '使用与电脑相同的 Cloudflare Worker 地址和同步 Token，通过 D1 SQL 同步。' : '使用与电脑相同的坚果云账号和应用密码，接入已有 Plan 与 Memo。'}</p>
      <p className="mobile-settings-status" role="status">{mobileSyncLabel(status)}</p>
      <div className="mobile-field-row">
        <span>同步方式</span>
        <ChoicePicker
          label="同步方式"
          value={provider}
          options={SYNC_PROVIDER_OPTIONS}
          onChange={onProviderChange}
        />
      </div>
      {isCurrentConfigured ? (
        <div className="mobile-configured-sync">
          <div className="mobile-saved-credential">
            <span>{isCloudflare ? 'Worker 地址' : '坚果云账号'}：{status.username}</span>
            <small>{isCloudflare ? '同步 Token 已安全保存，无需重复输入' : '应用密码已安全保存，无需重复输入'}</small>
          </div>
          <button type="button" className="mobile-primary mobile-sync-now" disabled={busy || status.running} onClick={() => { void work(() => sync!.sync()) }}>
            {status.running || busy ? '正在同步…' : '立即同步'}
          </button>
          <div className="mobile-settings-actions">
            <button type="button" disabled={busy || status.running} onClick={() => { void work(() => sync!.disconnect()) }}>断开连接</button>
          </div>
          <details className="mobile-optional mobile-reconfigure">
            <summary className="chevron-summary"><span>{isCloudflare ? '更换 Worker 地址或 Token' : '更换账号或应用密码'}</span><ChevronIcon direction="right" /></summary>
            {credentialForm}
          </details>
        </div>
      ) : (
        credentialForm
      )}
      {(error || status.error) && <p className="mobile-inline-error" role="alert">{error || status.error}</p>}
      {conflictCount > 0 && <button className="mobile-notice" type="button" disabled={busy} onClick={onConflicts}>{conflictCount} 条记录需要核对<ChevronIcon direction="right" /></button>}
      {!usesNativeRecordStore() && <p className="mobile-setting-note">当前是浏览器预览，正式同步在安卓应用中连接。</p>}
      <h2>外观</h2><button type="button" className="mobile-setting-theme" onClick={() => { void toggleTheme().then((next) => { setTheme(next); void syncAndroidSystemBarTheme(next === 'dark') }).catch((failure) => setError(String(failure))) }}><Icon name="sun" /><span>{theme === 'dark' ? '深色' : '浅色'}模式</span><span>切换</span></button>
      <h2>关于</h2><p>Memo · Plan</p><p>随手记录与心动回忆。手机随时读写，电脑深度整理。</p>
    </main></section>
}

function MobileConflicts({ back, conflicts, busy, onResolve }: { back: ReactNode; conflicts: RecordConflict[]; busy: boolean; onResolve: (conflict: RecordConflict, changeId: string) => void }) {
  const [chosen, setChosen] = useState<Record<string, string>>({})
  const shown = conflicts.filter((entry) => entry.kind === 'plan' || entry.kind === 'tag' || entry.kind === 'memo')
  return <section className="mobile-page"><header className="mobile-topbar">{back}<h1>核对不同版本</h1><span className="mobile-topbar-spacer" /></header><main className="mobile-scroll mobile-conflicts">
    <p>两端修改都已保留。核对后选择要保留的版本，原始历史继续保留。</p>
    {shown.map((conflict) => <section key={`${conflict.kind}:${conflict.recordId}`}><h2>{conflict.kind === 'tag' ? '标签' : conflict.kind === 'memo' ? 'Memo' : 'Plan'}</h2>
      {conflict.versions.map((version) => <label key={version.changeId} className="mobile-conflict-version"><input type="radio" name={conflict.recordId} checked={chosen[conflict.recordId] === version.changeId} disabled={busy} onChange={() => setChosen({ ...chosen, [conflict.recordId]: version.changeId })} />
        <span><strong>{version.operation === 'delete' ? '保留删除结果' : recordTitle(conflict.kind, version.value)}</strong><small>设备 {version.deviceId}</small>
          {version.operation === 'put' && version.kind === 'plan' && <><p>{version.value.note}</p>{version.value.sourceUrl && <p>{version.value.sourceUrl}</p>}{version.value.reflection && <p>{version.value.reflection}</p>}<small>{version.value.photoIds.length} 张照片 · {version.value.completed ? '回忆' : '心动'}</small></>}
          {version.operation === 'put' && version.kind === 'memo' && <><p>{memoExcerpt(version.value.body)}</p><small>{version.value.folder || '未分类'}</small></>}
        </span></label>)}
      <button type="button" className="mobile-primary" disabled={busy || !chosen[conflict.recordId]} onClick={() => onResolve(conflict, chosen[conflict.recordId])}>确认保留所选版本</button>
    </section>)}
    {!shown.length && <p>{conflicts.length ? '其他类型记录的版本请在电脑端核对。' : '目前没有需要核对的版本。'}</p>}
  </main></section>
}
