import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { usesNativeRecordStore } from '../shared/storage-adapter'
import { fileManagerName, formatShortcut, isWindowsDesktop, revealInFileManagerLabel } from '../shared/platform'
import { buildMemoExportFiles, formatMemo, generateMemoFilename, mergeMemoPhotoIds } from '../shared/memo-format'
import { saveMemoImage } from '../shared/plan-photos'
import { resolveMemoFontStack } from '../shared/fonts'
import { renderMarkdownHighlight } from '../editor/markdown-highlight'
import { buildDocMatchEntries, extractSearchSnippet, renderSearchHighlight } from './search-highlight'
import {
  addSavedMemo,
  addTagsToMemos,
  deleteMemoFolder,
  deleteMemosBatch,
  getDefaultMemoSortPreference,
  getDefaultMemoTypographyPreferences,
  getMemoFolderAncestors,
  getMemoFolderBaseName,
  getMemoFolderParent,
  getMemoFolders,
  getMemoSortPreference,
  getMemoTypographyPreferences,
  getSavedMemos,
  getSettings,
  getTodoVisibleWeekdays,
  isMemoFolderSameOrDescendant,
  isReservedMemoFolderName,
  MEMO_FONT_SIZES,
  moveMemosToFolder,
  normalizeMemoFolderName,
  normalizeMemoFolderSegment,
  renameMemoFolder,
  replaceMemoFolderPrefix,
  saveMemoFolders,
  saveMemoSortPreference,
  saveMemoTypographyPreferences,
  saveTodoVisibleWeekdays,
  TODO_WEEKDAYS,
  updateSavedMemo,
} from '../shared/settings'
import type {
  MemoFontFamily,
  MemoFontSize,
  MemoReadingMode,
  MemoSortDirection,
  MemoSortField,
  MemoSortPreference,
  MemoTypographyPreferences,
  PlanItem,
  SavedMemoEntry,
} from '../shared/types'
import {
  computeTextStatistics,
  copyAsRichText,
  extractHeadings,
  findTextMatches,
  formatChineseCopy,
  MEMO_QUICK_TEMPLATES,
  replaceAllMatches,
  replaceSingleMatch,
  toggleTaskListItem,
  wrapSelection,
  type MarkdownHeading,
  type MarkdownTemplate,
} from '../shared/markdown-render'
import {
  ENTER_BOTTOM_SCROLL_LINES,
  handleEditorKey,
  scrollTextareaCaretIntoView,
  scrollTextareaOnEnterAtBottom,
} from '../editor/editor-shortcuts'
import { ChevronIcon } from './ChevronIcon'
import { ChoicePicker } from './ChoicePicker'
import { DatePicker } from './DatePicker'
import { MarkdownPreview, type MemoLinkResolution } from './MarkdownPreview'
import { MemoBacklinksSection } from './MemoBacklinksSection'
import { MemoExportModal } from './MemoExportModal'
import { computeTextareaPopoverCoords, MemoMentionPopover, type CaretPopoverCoords } from './MemoMentionPopover'
import { MemoQuickPreviewDrawer } from './MemoQuickPreviewDrawer'
import { MemoSidePane, type SidePaneMode } from './MemoSidePane'
import {
  applyMemoMentionReplacement,
  buildMemoReferenceUri,
  detectMemoMentionTrigger,
  extractMemoTitle,
  filterMentionCandidates,
  findMemoBacklinks,
  findMemoReferenceAtOffset,
  resolveMemoReference,
  type MemoMentionTrigger,
} from '../shared/memo-references'
import { TodoInterface } from './TodoInterface'
import { PlanInterface } from './PlanInterface'
import { FootprintInterface } from './FootprintInterface'
import { SettingsInterface } from './SettingsInterface'
import { ReturnApp } from './ReturnApp'
import { DeleteConfirmation } from './DeleteConfirmation'
import { deleteMemoWithLocalFile } from './delete-memo'
import { getMemoConflicts, getRecordConflicts, resolveMemoConflict, type MemoConflict } from '../shared/local-record-store'
import { MemoConflictDialog } from './MemoConflictDialog'
import { RecordTools, type RecordToolMode } from './RecordTools'
import type { SearchEntry } from '../shared/record-tools'
import { SyncStatus } from './SyncStatus'

type Section = 'Memo' | 'Todo' | 'Plan' | '足迹'
type Destination = Section | 'Return' | 'Records'
const UNCATEGORIZED_FOLDER = Symbol('uncategorized folder')
type MemoFolderFilter = string | typeof UNCATEGORIZED_FOLDER
type MemoDatePreset = 'today' | 'last7days'
type MemoDateFilter =
  | null
  | { kind: MemoDatePreset }
  | { kind: 'date'; value: string }

const MEMO_DATE_PRESETS: ReadonlyArray<{ kind: MemoDatePreset; label: string; displayLabel: string }> = [
  { kind: 'today', label: '今天', displayLabel: '今天' },
  { kind: 'last7days', label: '近7天', displayLabel: '近 7 天' },
]

function localDateKey(date: Date): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
}

function parseLocalDateKey(key: string): Date {
  const [year, month, day] = key.split('-').map(Number)
  return new Date(year, month - 1, day)
}

function memoFilterTime(memo: SavedMemoEntry, sortField: MemoSortField): string {
  return sortField === 'updatedAt' ? (memo.updatedAt || memo.savedAt) : memo.savedAt
}

function matchesMemoDateFilter(memo: SavedMemoEntry, filter: MemoDateFilter, sortField: MemoSortField, today: Date): boolean {
  if (!filter) return true
  const date = new Date(memoFilterTime(memo, sortField))
  if (Number.isNaN(date.getTime())) return false
  if (filter.kind === 'date') {
    return localDateKey(date) === filter.value
  }
  const memoDay = new Date(date.getFullYear(), date.getMonth(), date.getDate())
  const todayDay = new Date(today.getFullYear(), today.getMonth(), today.getDate())
  if (filter.kind === 'today') {
    return memoDay.getTime() === todayDay.getTime()
  }
  const start = new Date(todayDay.getFullYear(), todayDay.getMonth(), todayDay.getDate() - 6)
  return memoDay.getTime() >= start.getTime() && memoDay.getTime() <= todayDay.getTime()
}

function formatMemoDateFilterLabel(filter: MemoDateFilter): string {
  if (!filter) return ''
  if (filter.kind === 'date') return filter.value.replace(/-/g, '/')
  return MEMO_DATE_PRESETS.find((preset) => preset.kind === filter.kind)?.displayLabel || ''
}
type MemoContextMenu = { path: string; x: number; y: number }
type FolderContextMenu = { folder: string; x: number; y: number }
type FolderDropMode = 'inside' | 'before' | 'after'
type FolderTreeNode = {
  path: string
  baseName: string
  parent: string | null
  depth: number
  hasChildren: boolean
  isExpanded: boolean
}

interface ImportedUrlImage {
  key: string
  alt: string
  mimeType: string
  base64Data: string
}

interface UrlImportPayload {
  title: string
  markdown: string
  images: ImportedUrlImage[]
  sourceUrl: string
}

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
  return body.split('\n')[0].replace(/^\s*[-*#]+\s*/, '')
}

function memoDetail(body: string) {
  return body.split('\n').slice(1).join('\n')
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

function sanitizeImageAlt(filename: string, index: number): string {
  const base = (filename || '')
    .replace(/\.[^.]+$/, '')
    .replace(/[\[\]\r\n]+/g, ' ')
    .trim()
  return base || `图片 ${index + 1}`
}

type MemoSortCombinedKey =
  | 'savedAt-desc'
  | 'savedAt-asc'
  | 'updatedAt-desc'
  | 'updatedAt-asc'
  | 'title-asc'
  | 'title-desc'

const MEMO_SORT_OPTIONS: ReadonlyArray<{ value: MemoSortCombinedKey; label: string }> = [
  { value: 'savedAt-desc', label: '按创建时间 · 降序' },
  { value: 'savedAt-asc', label: '按创建时间 · 升序' },
  { value: 'updatedAt-desc', label: '按修改时间 · 降序' },
  { value: 'updatedAt-asc', label: '按修改时间 · 升序' },
  { value: 'title-asc', label: '按标题 · 升序' },
  { value: 'title-desc', label: '按标题 · 降序' },
]

function groupLabelForMemo(memo: SavedMemoEntry, sortField: MemoSortField): string {
  if (memo.pinned) return '置顶'
  if (sortField === 'title') return '按标题'
  const time = sortField === 'updatedAt' ? (memo.updatedAt || memo.savedAt) : memo.savedAt
  return dayLabel(time)
}

export function MainInterface({ initialPage }: { initialPage?: 'return' } = {}) {
  const [section, setSection] = useState<Section>('Memo')
  const [targetTodoId, setTargetTodoId] = useState<string | null>(null)
  const [targetPlanId, setTargetPlanId] = useState<string | null>(null)
  const [pendingPlanForFootprint, setPendingPlanForFootprint] = useState<PlanItem | null>(null)
  const [showSettings, setShowSettings] = useState(false)
  const [settingsSection, setSettingsSection] = useState<'general' | 'sync'>('general')
  const [showReturn, setShowReturn] = useState(initialPage === 'return')
  const [recordTool, setRecordTool] = useState<RecordToolMode | null>(null)
  const [recordToolNavigation, setRecordToolNavigation] = useState(0)
  const [recordToolsBusy, setRecordToolsBusy] = useState(false)
  const [settingsBusy, setSettingsBusy] = useState(false)
  const navigationBusy = recordToolsBusy || settingsBusy
  const [historyRecordId, setHistoryRecordId] = useState<string>()
  const [searchNavigation, setSearchNavigation] = useState(0)
  const [recordConflictCount, setRecordConflictCount] = useState(0)
  const [settingsDirty, setSettingsDirty] = useState(false)
  const [pendingSection, setPendingSection] = useState<Destination | null>(null)
  const leaveSettings = (next: Destination) => {
    if (navigationBusy) return
    if (showSettings && settingsDirty) { setPendingSection(next); return }
    setTargetTodoId(null)
    setTargetPlanId(null)
    setSearchExpanded(false)
    if (next !== 'Return' && next !== 'Records') setSection(next)
    setHistoryRecordId(undefined)
    setRecordTool(next === 'Records' ? 'search' : null)
    setShowReturn(next === 'Return')
    setShowSettings(false)
  }
  const openReturnPage = useRef(() => leaveSettings('Return'))
  openReturnPage.current = () => leaveSettings('Return')
  useEffect(() => {
    if (!usesNativeRecordStore()) return
    let disposed = false
    let unlisten: (() => void) | undefined
    void listen('memos_open_return', () => openReturnPage.current()).then((stop) => {
      if (disposed) stop()
      else unlisten = stop
    }).catch(() => { if (!disposed) flash('Return 入口初始化失败，请重新打开主界面') })
    return () => { disposed = true; unlisten?.() }
  }, [])
  useEffect(() => {
    if (!usesNativeRecordStore()) return
    let disposed = false
    let unlisten: (() => void) | undefined
    const syncMenu = async () => {
      try {
        const days = await getTodoVisibleWeekdays()
        if (!disposed) await invoke('sync_todo_weekdays_menu', { days })
      } catch {
        // Ignore menu sync failures outside desktop menu lifecycle
      }
    }
    void syncMenu()
    const onViewChanged = () => { void syncMenu() }
    window.addEventListener('memos_todo_view_changed', onViewChanged)
    void listen<string>('memos_todo_weekdays_action', async (event) => {
      const action = event.payload
      const current: number[] = await getTodoVisibleWeekdays().catch(() => [...TODO_WEEKDAYS])
      let next: number[] = current
      if (action === 'workdays') {
        next = [1, 2, 3, 4, 5]
      } else if (action === 'all') {
        next = [...TODO_WEEKDAYS]
      } else if (action.startsWith('toggle:')) {
        const day = Number(action.slice(7))
        if (Number.isInteger(day) && day >= 0 && day <= 6) {
          if (current.includes(day)) {
            if (current.length > 1) next = current.filter((d) => d !== day)
          } else {
            next = TODO_WEEKDAYS.filter((d) => d === day || current.includes(d))
          }
        }
      }
      if (next.length !== current.length || next.some((d, i) => d !== current[i])) {
        try {
          await saveTodoVisibleWeekdays(next)
          await invoke('sync_todo_weekdays_menu', { days: next }).catch(() => {})
        } catch {
          flash('展示日期保存失败，原设置已保留，请重试')
          await invoke('sync_todo_weekdays_menu', { days: current }).catch(() => {})
        }
      } else {
        await invoke('sync_todo_weekdays_menu', { days: current }).catch(() => {})
      }
    }).then((stop) => {
      if (disposed) stop()
      else unlisten = stop
    }).catch(() => {})
    return () => {
      disposed = true
      window.removeEventListener('memos_todo_view_changed', onViewChanged)
      unlisten?.()
    }
  }, [])
  const applyMemoFontSizeAction = async (action: string) => {
    const current = await getMemoTypographyPreferences().catch(() => getDefaultMemoTypographyPreferences())
    const currentIdx = MEMO_FONT_SIZES.indexOf(current.fontSize)
    let nextSize: MemoFontSize = current.fontSize
    if (action === 'increase') {
      const nextIdx = currentIdx >= 0 ? Math.min(MEMO_FONT_SIZES.length - 1, currentIdx + 1) : MEMO_FONT_SIZES.length - 1
      nextSize = MEMO_FONT_SIZES[nextIdx]
    } else if (action === 'decrease') {
      const nextIdx = currentIdx >= 0 ? Math.max(0, currentIdx - 1) : 0
      nextSize = MEMO_FONT_SIZES[nextIdx]
    } else if (action === 'reset') {
      nextSize = getDefaultMemoTypographyPreferences().fontSize
    } else if (action.startsWith('set:')) {
      const parsed = Number(action.slice(4))
      if (MEMO_FONT_SIZES.includes(parsed as MemoFontSize)) {
        nextSize = parsed as MemoFontSize
      }
    }
    if (nextSize !== current.fontSize) {
      try {
        const updated = { ...current, fontSize: nextSize }
        await saveMemoTypographyPreferences(updated)
        if (usesNativeRecordStore()) {
          await invoke('sync_memo_font_size_menu', { fontSize: nextSize }).catch(() => {})
        }
        flash(`字号已调整为 ${nextSize}px`)
      } catch {
        flash('字号保存失败，原设置已保留，请重试')
        if (usesNativeRecordStore()) {
          await invoke('sync_memo_font_size_menu', { fontSize: current.fontSize }).catch(() => {})
        }
      }
    } else if (usesNativeRecordStore()) {
      await invoke('sync_memo_font_size_menu', { fontSize: current.fontSize }).catch(() => {})
    }
  }

  useEffect(() => {
    if (!usesNativeRecordStore()) return
    let disposed = false
    let unlisten: (() => void) | undefined
    const syncFontSizeMenu = async () => {
      try {
        const prefs = await getMemoTypographyPreferences()
        if (!disposed) await invoke('sync_memo_font_size_menu', { fontSize: prefs.fontSize })
      } catch {
        // Ignore menu sync failures outside desktop menu lifecycle
      }
    }
    void syncFontSizeMenu()
    const onTypographyChanged = () => { void syncFontSizeMenu() }
    window.addEventListener('memos_typography_changed', onTypographyChanged)
    void listen<string>('memos_font_size_action', async (event) => {
      await applyMemoFontSizeAction(event.payload)
    }).then((stop) => {
      if (disposed) stop()
      else unlisten = stop
    }).catch(() => {})
    return () => {
      disposed = true
      window.removeEventListener('memos_typography_changed', onTypographyChanged)
      unlisten?.()
    }
  }, [])
  const [memos, setMemos] = useState<SavedMemoEntry[]>([])
  const [conflicts, setConflicts] = useState<MemoConflict[]>([])
  const [reviewingConflict, setReviewingConflict] = useState<MemoConflict | null>(null)
  const [selectedPath, setSelectedPath] = useState<string | null>(null)
  const [query, setQuery] = useState('')
  const [sortPref, setSortPref] = useState<MemoSortPreference>(getDefaultMemoSortPreference)
  const [typography, setTypography] = useState<MemoTypographyPreferences>(getDefaultMemoTypographyPreferences)
  const [readingMode, setReadingMode] = useState<MemoReadingMode>('edit')
  const [docFindOpen, setDocFindOpen] = useState(false)
  const [docFindQuery, setDocFindQuery] = useState('')
  const [docReplaceText, setDocReplaceText] = useState('')
  const [docMatchIndex, setDocMatchIndex] = useState(0)
  const [docMatchListOpen, setDocMatchListOpen] = useState(false)
  const [memoUndoVersion, setMemoUndoVersion] = useState(0)
  const memoUndoStackRef = useRef<Map<string, { stack: string[]; lastAt: number }>>(new Map())
  const memoRedoStackRef = useRef<Map<string, string[]>>(new Map())
  const [activeHeadingId, setActiveHeadingId] = useState<string | null>(null)
  const [zenMode, setZenMode] = useState(false)
  const [showToolsMenu, setShowToolsMenu] = useState(false)
  const [templateSubmenuOpen, setTemplateSubmenuOpen] = useState(false)
  const toolsMenuBtnRef = useRef<HTMLButtonElement>(null)
  const toolsMenuRef = useRef<HTMLDivElement>(null)
  const templateTriggerRef = useRef<HTMLButtonElement>(null)
  const templateSubmenuRef = useRef<HTMLDivElement>(null)
  const templateSubmenuCloseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const focusTemplateSubmenuOnOpenRef = useRef(false)
  const [selectingMemos, setSelectingMemos] = useState(false)
  const [selectedMemoPaths, setSelectedMemoPaths] = useState<Map<string, SavedMemoEntry>>(new Map())
  const lastSelectedMemoKeyRef = useRef<string | null>(null)
  const draggedMemoBatchRef = useRef<SavedMemoEntry[] | null>(null)
  const [batchMoveFolder, setBatchMoveFolder] = useState('')
  const [confirmingBatchDelete, setConfirmingBatchDelete] = useState(false)
  const [batchTags, setBatchTags] = useState('')
  const [exportDirectory, setExportDirectory] = useState('')
  const [memoBatchBusy, setMemoBatchBusy] = useState(false)
  const memoBatchBusyRef = useRef(false)
  const [markdownRetries, setMarkdownRetries] = useState<SavedMemoEntry[]>([])
  const [todoQuery, setTodoQuery] = useState('')
  const [planQuery, setPlanQuery] = useState('')
  const [footprintQuery, setFootprintQuery] = useState('')
  const [searchExpanded, setSearchExpanded] = useState(false)
  const searchInputRef = useRef<HTMLInputElement>(null)
  const [message, setMessage] = useState('')
  const [confirmingDeletePath, setConfirmingDeletePath] = useState<string | null>(null)
  const [deletingMemoPath, setDeletingMemoPath] = useState<string | null>(null)
  const [memoContextMenu, setMemoContextMenu] = useState<MemoContextMenu | null>(null)
  const [moveSubmenuOpen, setMoveSubmenuOpen] = useState(false)
  const [infoMemoPath, setInfoMemoPath] = useState<string | null>(null)
  const [exportMemoPath, setExportMemoPath] = useState<string | null>(null)
  const [exportLocalMemosDir, setExportLocalMemosDir] = useState<string | undefined>(undefined)
  const [sidebarWidth, setSidebarWidth] = useState(() => {
    try {
      const saved = Number(localStorage.getItem('memos_main_sidebar_width'))
      return Number.isFinite(saved) && saved >= 220 ? saved : 320
    } catch {
      return 320
    }
  })
  const saveQueue = useRef<Promise<unknown>>(Promise.resolve())
  const pendingDiskMap = useRef<Map<string, SavedMemoEntry>>(new Map())
  const diskTimers = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map())
  const activeEditingMap = useRef<Map<string, { body: string; photoIds?: string[] }>>(new Map())
  const pendingRecordSaves = useRef<Map<string, { body: string; photoIds?: string[] }>>(new Map())
  const titleRef = useRef<HTMLInputElement>(null)
  const bodyTextareaRef = useRef<HTMLTextAreaElement>(null)
  const editorHighlightRef = useRef<HTMLDivElement>(null)
  const pendingEnterScrollRef = useRef<{ path: string; prevScrollTop: number } | null>(null)
  const lastBodySelectionRef = useRef<{ path: string; start: number; end: number } | null>(null)
  const [selectedCharCount, setSelectedCharCount] = useState(0)
  const imageInputRef = useRef<HTMLInputElement>(null)
  const [insertingImage, setInsertingImage] = useState(false)
  const editorScrollRef = useRef<HTMLDivElement>(null)
  const previewScrollRef = useRef<HTMLDivElement>(null)
  const docFindInputRef = useRef<HTMLInputElement>(null)
  const scrollRatioRef = useRef(0)
  const syncingScrollSourceRef = useRef<'editor' | 'preview' | null>(null)
  const sidebarRef = useRef<HTMLElement>(null)
  const contextMenuRef = useRef<HTMLDivElement>(null)
  const moveTriggerRef = useRef<HTMLButtonElement>(null)
  const moveSubmenuRef = useRef<HTMLDivElement>(null)
  const moveSubmenuCloseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const focusMoveSubmenuOnOpenRef = useRef(false)
  const contextMenuOriginRef = useRef<HTMLButtonElement | null>(null)
  const stopSidebarResize = useRef<(() => void) | null>(null)
  const focusNewMemo = useRef(false)
  const [typewriterMode, setTypewriterMode] = useState<boolean>(() => {
    try {
      return localStorage.getItem('memos_typewriter_mode') === 'true'
    } catch {
      return false
    }
  })
  const [wideReading, setWideReading] = useState<boolean>(() => {
    try {
      return localStorage.getItem('memos_wide_reading_mode') === 'true'
    } catch {
      return false
    }
  })
  const [showShortcutsModal, setShowShortcutsModal] = useState(false)
  const [customFolders, setCustomFolders] = useState<string[]>([])
  const [activeFolder, setActiveFolder] = useState<MemoFolderFilter>('__all__')
  const activeFolderPath = typeof activeFolder === 'string' && activeFolder !== '__all__' ? activeFolder : undefined
  const [dateFilter, setDateFilter] = useState<MemoDateFilter>(null)
  const [dateFilterTodayKey, setDateFilterTodayKey] = useState(() => localDateKey(new Date()))
  const [folderDateFilterEnabled, setFolderDateFilterEnabled] = useState<boolean>(() => {
    try {
      return localStorage.getItem('memos_folder_date_filter_enabled') !== 'false'
    } catch {
      return true
    }
  })
  const [folderSidebarCollapsed, setFolderSidebarCollapsed] = useState<boolean>(() => {
    try {
      return localStorage.getItem('memos_folder_sidebar_collapsed') === 'true'
    } catch {
      return false
    }
  })
  const [creatingFolder, setCreatingFolder] = useState(false)
  const [creatingFolderParent, setCreatingFolderParent] = useState<string | null>(null)
  const [newFolderName, setNewFolderName] = useState('')
  const newFolderInputRef = useRef<HTMLInputElement>(null)
  const [collapsedFolders, setCollapsedFolders] = useState<string[]>(() => {
    try {
      const raw = JSON.parse(localStorage.getItem('memos_collapsed_folders') || '[]')
      return Array.isArray(raw) ? raw.filter((item): item is string => typeof item === 'string') : []
    } catch {
      return []
    }
  })
  const [renamingFolder, setRenamingFolder] = useState<string | null>(null)
  const [renameFolderValue, setRenameFolderValue] = useState('')
  const renameFolderInputRef = useRef<HTMLInputElement>(null)
  const [confirmingDeleteFolder, setConfirmingDeleteFolder] = useState<string | null>(null)
  const [folderContextMenu, setFolderContextMenu] = useState<FolderContextMenu | null>(null)
  const folderContextMenuRef = useRef<HTMLDivElement>(null)
  const [importingUrlOpen, setImportingUrlOpen] = useState(false)
  const [importUrlValue, setImportUrlValue] = useState('')
  const [importingUrlBusy, setImportingUrlBusy] = useState(false)
  const importUrlInputRef = useRef<HTMLInputElement>(null)
  const [draggedMemoPath, setDraggedMemoPath] = useState<string | null>(null)
  const [draggedFolder, setDraggedFolder] = useState<string | null>(null)
  const draggedFolderRef = useRef<string | null>(null)
  const [dragOverFolder, setDragOverFolder] = useState<{ folder: string; mode: FolderDropMode } | null>(null)
  const [dragOverRoot, setDragOverRoot] = useState(false)
  const readingMainRef = useRef<HTMLDivElement>(null)
  const dismissedMentionRef = useRef<{ path: string; triggerStart: number } | null>(null)
  const [inlineMention, setInlineMention] = useState<MemoMentionTrigger | null>(null)
  const [inlineMentionCoords, setInlineMentionCoords] = useState<CaretPopoverCoords | null>(null)
  const [inlineMentionActiveIndex, setInlineMentionActiveIndex] = useState(0)
  const [previewRefStack, setPreviewRefStack] = useState<Array<{ href: string; label: string }>>([])
  const [previewBacklinksExpanded, setPreviewBacklinksExpanded] = useState(true)
  const [sidePaneOpen, setSidePaneOpen] = useState(false)
  const [sidePanePath, setSidePanePath] = useState<string | null>(null)
  const [sidePaneMode, setSidePaneMode] = useState<SidePaneMode>('preview')
  const [sidePanePickerOpen, setSidePanePickerOpen] = useState(false)
  const [sidePaneFocusTitleToken, setSidePaneFocusTitleToken] = useState(0)
  const [sidePaneWidth, setSidePaneWidth] = useState<number>(() => {
    try {
      const saved = Number(localStorage.getItem('memos_side_pane_width'))
      return Number.isFinite(saved) && saved >= 300 && saved <= 720 ? saved : 430
    } catch {
      return 430
    }
  })
  const stopSidePaneResize = useRef<(() => void) | null>(null)
  const autoCollapsedFolderForSidePaneRef = useRef(false)
  const [editBacklinksExpanded, setEditBacklinksExpanded] = useState(false)

  const updateCollapsedFolders = (updater: (prev: string[]) => string[]) => {
    setCollapsedFolders((prev) => {
      const next = [...new Set(updater(prev))]
      try {
        localStorage.setItem('memos_collapsed_folders', JSON.stringify(next))
      } catch {}
      return next
    })
  }

  const toggleFolderExpanded = (folder: string) => {
    updateCollapsedFolders((prev) => (
      prev.includes(folder) ? prev.filter((item) => item !== folder) : [...prev, folder]
    ))
  }

  const expandFolderPath = (folder: string) => {
    const toExpand = new Set([folder, ...getMemoFolderAncestors(folder)])
    updateCollapsedFolders((prev) => prev.filter((item) => !toExpand.has(item)))
  }

  const toggleFolderSidebar = () => {
    autoCollapsedFolderForSidePaneRef.current = false
    setFolderSidebarCollapsed((prev) => {
      const next = !prev
      try {
        localStorage.setItem('memos_folder_sidebar_collapsed', String(next))
      } catch {}
      return next
    })
  }

  const toggleTypewriterMode = () => {
    setTypewriterMode((prev) => {
      const next = !prev
      try {
        localStorage.setItem('memos_typewriter_mode', String(next))
      } catch {}
      window.dispatchEvent(new CustomEvent('memos_typewriter_mode_changed', { detail: next }))
      flash(next ? '打字机模式：已开启（光标始终居中）' : '打字机模式：已关闭')
      return next
    })
  }

  const toggleWideReading = () => {
    setWideReading((prev) => {
      const next = !prev
      try {
        localStorage.setItem('memos_wide_reading_mode', String(next))
      } catch {}
      window.dispatchEvent(new CustomEvent('memos_wide_reading_mode_changed', { detail: next }))
      flash(next ? '宽屏阅读：已开启' : '宽屏阅读：已关闭')
      return next
    })
  }

  useEffect(() => {
    const syncWideReading = (event: Event) => {
      const customEvent = event as CustomEvent<boolean>
      if (typeof customEvent.detail === 'boolean') {
        setWideReading(customEvent.detail)
        return
      }
      try {
        setWideReading(localStorage.getItem('memos_wide_reading_mode') === 'true')
      } catch {}
    }
    window.addEventListener('memos_wide_reading_mode_changed', syncWideReading)
    return () => window.removeEventListener('memos_wide_reading_mode_changed', syncWideReading)
  }, [])

  useEffect(() => {
    const syncTypewriterMode = (event: Event) => {
      const customEvent = event as CustomEvent<boolean>
      if (typeof customEvent.detail === 'boolean') {
        setTypewriterMode(customEvent.detail)
        return
      }
      try {
        setTypewriterMode(localStorage.getItem('memos_typewriter_mode') === 'true')
      } catch {}
    }
    window.addEventListener('memos_typewriter_mode_changed', syncTypewriterMode)
    return () => window.removeEventListener('memos_typewriter_mode_changed', syncTypewriterMode)
  }, [])

  useEffect(() => {
    const syncFolderDateFilterEnabled = (event: Event) => {
      const customEvent = event as CustomEvent<boolean>
      let next: boolean
      if (typeof customEvent.detail === 'boolean') {
        next = customEvent.detail
      } else {
        try {
          next = localStorage.getItem('memos_folder_date_filter_enabled') !== 'false'
        } catch {
          next = true
        }
      }
      setFolderDateFilterEnabled(next)
      if (!next) setDateFilter(null)
    }
    window.addEventListener('memos_folder_date_filter_enabled_changed', syncFolderDateFilterEnabled)
    window.addEventListener('storage', syncFolderDateFilterEnabled)
    return () => {
      window.removeEventListener('memos_folder_date_filter_enabled_changed', syncFolderDateFilterEnabled)
      window.removeEventListener('storage', syncFolderDateFilterEnabled)
    }
  }, [])

  const isWindows = isWindowsDesktop()
  const kbd = (mac: string) => formatShortcut(mac, isWindows)
  const fmName = fileManagerName(isWindows)
  const revealLabel = revealInFileManagerLabel(isWindows)

  const handleRevealInFinder = async (filename: string) => {
    flushMarkdown()
    try {
      const settings = await getSettings()
      await invoke('reveal_local_memo', { dir: settings.localMemosDir, filename })
      flash(`已在${fmName}中显示该文件`)
    } catch (err: unknown) {
      flash(err instanceof Error ? err.message : `打开${fmName}失败`)
    }
  }

  const handleOpenExternal = async (filename: string) => {
    flushMarkdown()
    try {
      const settings = await getSettings()
      await invoke('open_local_memo_external', { dir: settings.localMemosDir, filename })
      flash('已在外部应用中打开')
    } catch (err: unknown) {
      flash(err instanceof Error ? err.message : '外部应用打开失败')
    }
  }

  const handleRevealFolderInFinder = async () => {
    flushMarkdown()
    try {
      const settings = await getSettings()
      await invoke('open_memos_dir', { dir: settings.localMemosDir })
      flash(`已在${fmName}中显示文件夹`)
    } catch (err: unknown) {
      flash(err instanceof Error ? err.message : `打开${fmName}失败`)
    }
  }

  const handleOpenFolderInTerminal = async () => {
    flushMarkdown()
    try {
      const settings = await getSettings()
      await invoke('open_memos_dir_in_terminal', { dir: settings.localMemosDir })
      flash('已在终端中打开文件夹')
    } catch (err: unknown) {
      flash(err instanceof Error ? err.message : '打开终端失败')
    }
  }

  const handleCopyMemoLink = async (memo: SavedMemoEntry) => {
    const link = `[[${memoTitle(memo.body)}]]`
    try {
      await navigator.clipboard?.writeText(link)
      flash('已拷贝笔记链接')
    } catch {
      flash('拷贝链接失败')
    }
  }

  const handleCopyMemoPath = async (memo: SavedMemoEntry) => {
    try {
      const settings = await getSettings()
      const dir = settings.localMemosDir?.replace(/[/\\]+$/, '')
      const fullPath = dir ? `${dir}/${memo.path}` : memo.path
      await navigator.clipboard?.writeText(fullPath)
      flash('已拷贝文件路径')
    } catch {
      flash('拷贝路径失败')
    }
  }

  const openExportModal = async (memo: SavedMemoEntry) => {
    flushMarkdown()
    setExportMemoPath(memo.path)
    try {
      const settings = await getSettings()
      setExportLocalMemosDir(settings.localMemosDir || undefined)
    } catch {
      setExportLocalMemosDir(undefined)
    }
  }

  const duplicateMemo = (sourceMemo: SavedMemoEntry) => {
    if (conflictFor(sourceMemo) || memoBatchBusyRef.current) return
    flushMarkdown()
    const now = new Date()
    const path = generateMemoFilename(now).replace(/\.md$/, `-${Math.random().toString(36).slice(2, 8)}.md`)
    const duplicatedTitle = `${memoTitle(sourceMemo.body)} 副本`
    const detail = memoDetail(sourceMemo.body)
    const duplicatedBody = detail ? `${duplicatedTitle}\n${detail}` : duplicatedTitle
    const entry: SavedMemoEntry = {
      id: path,
      path,
      body: duplicatedBody,
      tags: [...(sourceMemo.tags || [])],
      ...(sourceMemo.folder ? { folder: sourceMemo.folder } : {}),
      ...(sourceMemo.photoIds?.length ? { photoIds: [...sourceMemo.photoIds] } : {}),
      savedAt: now.toISOString(),
      updatedAt: now.toISOString(),
    }
    setMemos((entries) => [entry, ...entries])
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
      flash('已制作副本')
    }).catch(() => flash('制作副本失败'))
  }

  useEffect(() => () => {
    stopSidebarResize.current?.()
    stopSidePaneResize.current?.()
  }, [])

  useEffect(() => {
    setSelectedCharCount(0)
    if (!focusNewMemo.current) return
    focusNewMemo.current = false
    titleRef.current?.focus()
  }, [selectedPath])

  const scheduleRecordSave = (path: string, body: string, photoIds?: string[]) => {
    const pending = pendingRecordSaves.current
    const queued = pending.get(path)
    if (queued) {
      queued.body = body
      queued.photoIds = photoIds
      return
    }

    const payload = { body, photoIds }
    pending.set(path, payload)
    // Queue the record before blur or navigation can queue its Markdown copy.
    saveQueue.current = saveQueue.current.then(async () => {
      if (pending.get(path) !== payload) return
      pending.delete(path)
      try {
        await updateSavedMemo(
          path,
          payload.photoIds !== undefined ? { body: payload.body, photoIds: payload.photoIds } : { body: payload.body },
        )
      } catch {
        flash('自动保存失败')
      } finally {
        const active = activeEditingMap.current.get(path)
        if (active?.body === payload.body && active.photoIds === payload.photoIds && !pending.has(path)) {
          activeEditingMap.current.delete(path)
        }
      }
    })
  }

  const clearPendingSaveForPath = (path: string) => {
    const timer = diskTimers.current.get(path)
    if (timer) {
      clearTimeout(timer)
      diskTimers.current.delete(path)
    }
    pendingDiskMap.current.delete(path)
    pendingRecordSaves.current.delete(path)
    activeEditingMap.current.delete(path)
  }

  const flushMarkdown = (targetPath?: string) => {
    if (targetPath) {
      const timer = diskTimers.current.get(targetPath)
      if (timer) {
        clearTimeout(timer)
        diskTimers.current.delete(targetPath)
      }
      const memo = pendingDiskMap.current.get(targetPath)
      pendingDiskMap.current.delete(targetPath)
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
      return
    }

    for (const timer of diskTimers.current.values()) {
      clearTimeout(timer)
    }
    diskTimers.current.clear()
    const memosToWrite = [...pendingDiskMap.current.values()]
    pendingDiskMap.current.clear()
    if (!memosToWrite.length) return
    saveQueue.current = saveQueue.current.then(async () => {
      const settings = await getSettings()
      for (const memo of memosToWrite) {
        await invoke('save_local_memo', {
          dir: settings.localMemosDir,
          filename: memo.path,
          content: formatMemo(memo, new Date(memo.savedAt)),
          record: memo,
        })
      }
    }).catch(() => flash('本地 Markdown 写入失败，请检查保存目录'))
  }

  useEffect(() => () => { flushMarkdown() }, [])

  useEffect(() => {
    let active = true
    const refresh = async () => {
      if (active) setDateFilterTodayKey(localDateKey(new Date()))
      try {
        const [entries, pending, allConflicts] = await Promise.all([getSavedMemos(), getMemoConflicts(), getRecordConflicts()])
        if (active) {
          const merged = activeEditingMap.current.size > 0
            ? entries.map((entry) => {
                const editing = activeEditingMap.current.get(entry.path)
                return editing
                  ? {
                      ...entry,
                      body: editing.body,
                      ...(editing.photoIds !== undefined ? { photoIds: editing.photoIds } : {}),
                    }
                  : entry
              })
            : entries
          setMemos(merged)
          setConflicts(pending)
          setRecordConflictCount(allConflicts.length)
        }
      } catch (error) {
        if (active) flash(error instanceof Error ? error.message : 'Memo 读取失败')
      }
    }
    void refresh()
    window.addEventListener('focus', refresh)
    window.addEventListener('storage', refresh)
    window.addEventListener('memos_local_record_changed', refresh)
    return () => {
      active = false
      window.removeEventListener('focus', refresh)
      window.removeEventListener('storage', refresh)
      window.removeEventListener('memos_local_record_changed', refresh)
    }
  }, [])

  useEffect(() => {
    let active = true
    const loadPreferences = async () => {
      const [savedSort, savedTypography, savedFolders] = await Promise.all([
        getMemoSortPreference().catch(() => getDefaultMemoSortPreference()),
        getMemoTypographyPreferences().catch(() => getDefaultMemoTypographyPreferences()),
        getMemoFolders().catch(() => []),
      ])
      if (active) {
        setSortPref(savedSort)
        setTypography(savedTypography)
        setCustomFolders(savedFolders)
      }
    }
    void loadPreferences()
    const onSortChanged = () => { void getMemoSortPreference().then((val) => { if (active) setSortPref(val) }).catch(() => {}) }
    const onTypographyChanged = () => { void getMemoTypographyPreferences().then((val) => { if (active) setTypography(val) }).catch(() => {}) }
    const onFoldersChanged = () => { void getMemoFolders().then((val) => { if (active) setCustomFolders(val) }).catch(() => {}) }
    const onStorage = () => { void loadPreferences() }
    window.addEventListener('memos_sort_preference_changed', onSortChanged)
    window.addEventListener('memos_typography_changed', onTypographyChanged)
    window.addEventListener('memos_folders_changed', onFoldersChanged)
    window.addEventListener('storage', onStorage)
    return () => {
      active = false
      window.removeEventListener('memos_sort_preference_changed', onSortChanged)
      window.removeEventListener('memos_typography_changed', onTypographyChanged)
      window.removeEventListener('memos_folders_changed', onFoldersChanged)
      window.removeEventListener('storage', onStorage)
    }
  }, [])

  const updateSortPreference = async (next: MemoSortPreference) => {
    const previous = sortPref
    setSortPref(next)
    try {
      await saveMemoSortPreference(next)
    } catch {
      setSortPref(previous)
      flash('排序偏好保存失败')
    }
  }

  useEffect(() => {
    const search = (event: KeyboardEvent) => {
      if (!event.isComposing && (event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k' && !showSettings && !showReturn && !navigationBusy && !document.querySelector('[aria-modal="true"]')) {
        event.preventDefault(); setHistoryRecordId(undefined); setRecordTool('search'); setRecordToolNavigation((value) => value + 1)
      }
    }
    window.addEventListener('keydown', search)
    return () => window.removeEventListener('keydown', search)
  }, [showSettings, showReturn, navigationBusy])

  const openSearchRecord = (entry: SearchEntry) => {
    flushMarkdown()
    setRecordTool(null)
    setSearchNavigation((value) => value + 1)
    setQuery(''); setTodoQuery(''); setPlanQuery('')
    setTargetTodoId(null); setTargetPlanId(null)
    if (entry.kind === 'memo') { setSection('Memo'); setActiveFolder('__all__'); setDateFilter(null); setSelectedPath(entry.path || null) }
    else if (entry.kind === 'todo') { setSection('Todo'); setTargetTodoId(entry.id) }
    else { setSection('Plan'); setTargetPlanId(entry.id) }
  }

  const allFolders = useMemo(() => {
    const seen = new Set<string>()
    const list: string[] = []
    const addWithAncestors = (raw: string) => {
      const clean = normalizeMemoFolderName(raw)
      if (!clean || isReservedMemoFolderName(clean)) return
      for (const ancestor of getMemoFolderAncestors(clean)) {
        if (!seen.has(ancestor)) {
          seen.add(ancestor)
          list.push(ancestor)
        }
      }
      if (!seen.has(clean)) {
        seen.add(clean)
        list.push(clean)
      }
    }
    for (const name of customFolders) addWithAncestors(name)
    for (const memo of memos) {
      if (memo.folder) addWithAncestors(memo.folder)
    }
    return list
  }, [customFolders, memos])

  const collapsedFolderSet = useMemo(() => new Set(collapsedFolders), [collapsedFolders])

  const { folderChildrenMap, allFoldersInTreeOrder, allFolderTreeNodes, visibleFolderNodes } = useMemo(() => {
    const childrenMap = new Map<string | null, string[]>()
    for (const folder of allFolders) {
      const parent = getMemoFolderParent(folder)
      const siblings = childrenMap.get(parent) || []
      siblings.push(folder)
      childrenMap.set(parent, siblings)
    }
    const fullOrder: string[] = []
    const fullNodes: Array<{ path: string; baseName: string; depth: number }> = []
    const visible: FolderTreeNode[] = []
    const visit = (parent: string | null, depth: number, ancestorCollapsed: boolean) => {
      const children = childrenMap.get(parent) || []
      for (const path of children) {
        const baseName = getMemoFolderBaseName(path)
        fullOrder.push(path)
        fullNodes.push({ path, baseName, depth })
        const childList = childrenMap.get(path) || []
        const hasChildren = childList.length > 0
        const isExpanded = !collapsedFolderSet.has(path)
        if (!ancestorCollapsed) {
          visible.push({
            path,
            baseName,
            parent,
            depth,
            hasChildren,
            isExpanded,
          })
        }
        if (hasChildren) {
          visit(path, depth + 1, ancestorCollapsed || !isExpanded)
        }
      }
    }
    visit(null, 0, false)
    return {
      folderChildrenMap: childrenMap,
      allFoldersInTreeOrder: fullOrder,
      allFolderTreeNodes: fullNodes,
      visibleFolderNodes: visible,
    }
  }, [allFolders, collapsedFolderSet])

  const filterToday = useMemo(() => parseLocalDateKey(dateFilterTodayKey), [dateFilterTodayKey])
  const dateFilterKey = dateFilter ? (dateFilter.kind === 'date' ? `date:${dateFilter.value}` : dateFilter.kind) : ''
  const dateFilterLabel = formatMemoDateFilterLabel(dateFilter)
  const dateFilterFieldLabel = sortPref.field === 'updatedAt' ? '修改时间' : '创建时间'

  const dateFilteredMemos = useMemo(
    () => (dateFilter ? memos.filter((memo) => matchesMemoDateFilter(memo, dateFilter, sortPref.field, filterToday)) : memos),
    [memos, dateFilter, sortPref.field, filterToday],
  )

  const hasUncategorizedMemos = useMemo(
    () => memos.some((memo) => !(memo.folder ? normalizeMemoFolderName(memo.folder) : '')),
    [memos],
  )

  const folderCounts = useMemo(() => {
    const byFolder = new Map<string, number>()
    const subtreeByFolder = new Map<string, number>()
    let uncategorized = 0
    for (const memo of dateFilteredMemos) {
      const folder = memo.folder ? normalizeMemoFolderName(memo.folder) : ''
      if (folder) {
        byFolder.set(folder, (byFolder.get(folder) || 0) + 1)
        subtreeByFolder.set(folder, (subtreeByFolder.get(folder) || 0) + 1)
        for (const ancestor of getMemoFolderAncestors(folder)) {
          subtreeByFolder.set(ancestor, (subtreeByFolder.get(ancestor) || 0) + 1)
        }
      } else {
        uncategorized += 1
      }
    }
    return {
      all: dateFilteredMemos.length,
      uncategorized,
      byFolder,
      subtreeByFolder,
    }
  }, [dateFilteredMemos])

  useEffect(() => {
    if (activeFolder === UNCATEGORIZED_FOLDER && !hasUncategorizedMemos && !memoBatchBusy) {
      setActiveFolder('__all__')
    }
  }, [activeFolder, hasUncategorizedMemos, memoBatchBusy])

  const selectFolderFilter = (filter: MemoFolderFilter) => {
    flushMarkdown()
    if (query) setQuery('')
    setSearchExpanded(false)
    setActiveFolder(filter)
    setSelectedPath(null)
  }

  const selectDateFilter = (next: MemoDateFilter) => {
    flushMarkdown()
    setDateFilterTodayKey(localDateKey(new Date()))
    setDateFilter(next)
    setSelectedPath(null)
  }

  const toggleDateFilterPreset = (preset: MemoDatePreset) => {
    selectDateFilter(dateFilter?.kind === preset ? null : { kind: preset })
  }

  const filtered = useMemo(() => {
    const needle = query.trim().toLocaleLowerCase()
    return dateFilteredMemos.filter((memo) => {
      if (needle) {
        return [memo.body, memo.sourceTitle, memo.folder, ...(memo.tags || [])]
          .some((value) => value?.toLocaleLowerCase().includes(needle))
      }
      const memoFolder = memo.folder ? normalizeMemoFolderName(memo.folder) : ''
      return activeFolder === '__all__' || memoFolder === (activeFolderPath ?? '')
    }).sort((a, b) => {
      const pinDiff = Number(Boolean(b.pinned)) - Number(Boolean(a.pinned))
      if (pinDiff !== 0) return pinDiff
      const dir = sortPref.direction === 'asc' ? 1 : -1
      if (sortPref.field === 'title') {
        const titleCmp = memoTitle(a.body).localeCompare(memoTitle(b.body), 'zh-CN')
        if (titleCmp !== 0) return titleCmp * dir
      } else if (sortPref.field === 'updatedAt') {
        const timeA = a.updatedAt || a.savedAt
        const timeB = b.updatedAt || b.savedAt
        const cmp = timeA.localeCompare(timeB)
        if (cmp !== 0) return cmp * dir
      }
      return a.savedAt.localeCompare(b.savedAt) * dir
    })
  }, [dateFilteredMemos, activeFolder, activeFolderPath, query, sortPref])
  const selected = filtered.find((memo) => memo.path === selectedPath) || memos.find((memo) => memo.path === selectedPath) || filtered[0] || null
  const needsFirstFolder = activeFolder === '__all__' && allFolders.length === 0
  const resolveNewMemoFolder = () => activeFolder === '__all__' ? selected?.folder || allFolders[0] : activeFolderPath

  const memoStats = useMemo(() => {
    if (!selected?.body) return { characters: 0, chineseChars: 0, englishWords: 0, paragraphs: 0, readingTimeMinutes: 0 }
    return computeTextStatistics(memoDetail(selected.body))
  }, [selected?.body])

  const handleBodySelection = (el: HTMLTextAreaElement) => {
    const start = el.selectionStart ?? 0
    const end = el.selectionEnd ?? 0
    lastBodySelectionRef.current = {
      path: selected?.path || '',
      start,
      end,
    }
    if (start !== end) {
      const slice = el.value.slice(Math.min(start, end), Math.max(start, end))
      setSelectedCharCount(computeTextStatistics(slice).characters)
    } else {
      setSelectedCharCount(0)
    }
    if (typewriterMode && editorScrollRef.current) {
      try {
        const textBefore = el.value.slice(0, start)
        const lines = textBefore.split('\n')
        const caretY = el.offsetTop + (lines.length - 1) * 26.7
        const targetScroll = caretY - editorScrollRef.current.clientHeight * 0.42
        editorScrollRef.current.scrollTo({ top: Math.max(0, targetScroll), behavior: 'smooth' })
      } catch {
        // ignore
      }
    }
  }
  const conflictFor = (memo: SavedMemoEntry) => conflicts.find((conflict) => conflict.recordId === memo.id
    || conflict.versions.some((version) => memo.id === `conflict-${version.changeId}`))
  const selectedConflict = selected ? conflictFor(selected) : undefined
  const memoToDelete = memos.find((memo) => memo.path === confirmingDeletePath) || null
  const memoSelectKey = (memo: SavedMemoEntry) => memo.id || memo.path
  const selectableFiltered = useMemo(
    () => filtered.filter((memo) => !conflicts.some((conflict) => conflict.recordId === memo.id
      || conflict.versions.some((version) => memo.id === `conflict-${version.changeId}`))),
    [filtered, conflicts],
  )
  const conflictedMemoPaths = useMemo(
    () => new Set(
      memos
        .filter((memo) => conflicts.some((conflict) => conflict.recordId === memo.id
          || conflict.versions.some((version) => memo.id === `conflict-${version.changeId}`)))
        .map((memo) => memo.path),
    ),
    [memos, conflicts],
  )
  const currentBacklinks = useMemo(
    () => (selected ? findMemoBacklinks(selected, memos, { excludePaths: conflictedMemoPaths }) : []),
    [selected, memos, conflictedMemoPaths],
  )
  const inlineMentionCandidates = useMemo(
    () => (inlineMention && selected
      ? filterMentionCandidates(memos, inlineMention.query, {
          excludeMemo: selected,
          excludePaths: conflictedMemoPaths,
          limit: 20,
        })
      : []),
    [inlineMention, selected, memos, conflictedMemoPaths],
  )
  const activePreviewRef = previewRefStack.length > 0 ? previewRefStack[previewRefStack.length - 1] : null
  const activePreviewMemo = useMemo(
    () => (activePreviewRef ? resolveMemoReference(activePreviewRef.href, memos) ?? null : null),
    [activePreviewRef, memos],
  )

  useEffect(() => {
    setInlineMentionActiveIndex(0)
  }, [inlineMention?.query, inlineMention?.triggerStart])

  useEffect(() => {
    setInlineMention(null)
    setInlineMentionCoords(null)
    dismissedMentionRef.current = null
    setEditBacklinksExpanded(false)
  }, [selected?.path])

  useEffect(() => {
    if (readingMode === 'preview') {
      setInlineMention(null)
      setInlineMentionCoords(null)
    }
  }, [readingMode])

  useEffect(() => {
    if (section !== 'Memo' || showSettings || showReturn || recordTool) {
      setInlineMention(null)
      setInlineMentionCoords(null)
      setPreviewRefStack([])
      setSidePanePickerOpen(false)
    }
  }, [section, showSettings, showReturn, recordTool])

  const sidePaneMemo = useMemo(
    () => (sidePanePath ? memos.find((memo) => memo.path === sidePanePath) || null : null),
    [memos, sidePanePath],
  )
  const sidePaneConflict = sidePaneMemo ? conflictFor(sidePaneMemo) : undefined

  useEffect(() => {
    if (sidePanePath && !memos.some((memo) => memo.path === sidePanePath)) {
      setSidePanePath(null)
    }
  }, [memos, sidePanePath])

  const clampSidePaneWidth = (next: number) => {
    const containerWidth = readingMainRef.current?.clientWidth || 920
    const maxWidth = Math.min(720, Math.max(320, Math.floor(containerWidth - 300)))
    return Math.max(300, Math.min(maxWidth, Math.round(next)))
  }

  const persistSidePaneWidth = (next: number) => {
    const clamped = clampSidePaneWidth(next)
    setSidePaneWidth(clamped)
    try {
      localStorage.setItem('memos_side_pane_width', String(clamped))
    } catch {}
  }

  const startSidePaneResize = (event: React.MouseEvent<HTMLDivElement>) => {
    event.preventDefault()
    stopSidePaneResize.current?.()
    const startX = event.clientX
    const startWidth = sidePaneWidth
    const onMove = (moveEvent: MouseEvent) => {
      persistSidePaneWidth(startWidth + (startX - moveEvent.clientX))
    }
    const onUp = () => {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
      document.body.style.cursor = ''
      stopSidePaneResize.current = null
    }
    document.body.style.cursor = 'col-resize'
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
    stopSidePaneResize.current = onUp
  }

  const resizeSidePaneWithKey = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'ArrowLeft') {
      event.preventDefault()
      persistSidePaneWidth(sidePaneWidth + 24)
    } else if (event.key === 'ArrowRight') {
      event.preventDefault()
      persistSidePaneWidth(sidePaneWidth - 24)
    }
  }

  const prepareOpenSidePane = () => {
    if (selected && selectedPath !== selected.path) {
      setSelectedPath(selected.path)
    }
    setPreviewRefStack([])
    setShowToolsMenu(false)
    if (readingMode === 'split') {
      captureScrollRatio()
      setReadingMode('edit')
    }
    if (!sidePaneOpen && !folderSidebarCollapsed) {
      autoCollapsedFolderForSidePaneRef.current = true
      setFolderSidebarCollapsed(true)
    }
    setSidePaneOpen(true)
  }

  const closeSidePane = () => {
    flushMarkdown(sidePanePath || undefined)
    setSidePanePickerOpen(false)
    setSidePaneOpen(false)
    setSidePanePath(null)
    if (autoCollapsedFolderForSidePaneRef.current) {
      autoCollapsedFolderForSidePaneRef.current = false
      setFolderSidebarCollapsed(false)
    }
  }

  const openMemoInSidePane = (memo: SavedMemoEntry, mode: SidePaneMode = 'preview') => {
    if (memoBatchBusyRef.current) return
    if (selected && memo.path === selected.path) {
      flash('当前文章已在左侧主栏打开')
      return
    }
    flushMarkdown()
    prepareOpenSidePane()
    setSidePanePath(memo.path)
    setSidePaneMode(conflictFor(memo) ? 'preview' : mode)
    setSidePanePickerOpen(false)
  }

  const createMemoInSidePane = () => {
    if (memoBatchBusyRef.current) return
    flushMarkdown()
    prepareOpenSidePane()
    const now = new Date()
    const path = generateMemoFilename(now).replace(/\.md$/, `-${Math.random().toString(36).slice(2, 8)}.md`)
    const assignedFolder = resolveNewMemoFolder()
    const entry: SavedMemoEntry = {
      id: path,
      path,
      body: '',
      tags: [],
      ...(assignedFolder ? { folder: assignedFolder } : {}),
      savedAt: now.toISOString(),
      updatedAt: now.toISOString(),
    }
    setMemos((entries) => [entry, ...entries])
    setSidePanePath(path)
    setSidePaneMode('edit')
    setSidePanePickerOpen(false)
    setSidePaneFocusTitleToken((n) => n + 1)
    saveQueue.current = saveQueue.current.then(async () => {
      await addSavedMemo(entry)
      const settings = await getSettings()
      await invoke('save_local_memo', {
        dir: settings.localMemosDir,
        filename: path,
        content: formatMemo(entry, now),
        record: entry,
      })
    }).catch(() => flash('右侧新建保存失败'))
  }

  const ensureFolderIncludesMemo = (memo: SavedMemoEntry) => {
    if (activeFolder === '__all__') return
    const folder = memo.folder ? normalizeMemoFolderName(memo.folder) : ''
    const inCurrentFolder = activeFolderPath
      ? folder === activeFolderPath || folder.startsWith(`${activeFolderPath}/`)
      : !folder
    if (!inCurrentFolder) setActiveFolder('__all__')
  }

  const swapMainAndSidePane = () => {
    if (memoBatchBusyRef.current || !selected || !sidePaneMemo) return
    flushMarkdown()
    const prevMainPath = selected.path
    const prevSideMemo = sidePaneMemo
    ensureFolderIncludesMemo(prevSideMemo)
    setSelectedPath(prevSideMemo.path)
    setSidePanePath(prevMainPath)
    setSidePanePickerOpen(false)
  }

  const openSidePaneMemoInMain = (memo: SavedMemoEntry) => {
    if (memoBatchBusyRef.current) return
    flushMarkdown()
    closeSidePane()
    ensureFolderIncludesMemo(memo)
    setSelectedPath(memo.path)
  }

  const openMemoLinkInSidePane = (href: string, label: string) => {
    const found = resolveMemoReference(href, memos)
    if (!found) {
      flash(`找不到文章「${label || '目标文章'}」`)
      return
    }
    openMemoInSidePane(found, 'preview')
  }

  const resolveMemoLinkForPreview = (href: string): MemoLinkResolution | null => {
    const found = resolveMemoReference(href, memos)
    if (!found) return { title: '', exists: false }
    return { title: extractMemoTitle(found.body), exists: true }
  }

  const openMemoQuickPreviewFromMain = (href: string, label: string) => {
    setPreviewRefStack([{ href, label }])
  }

  const openMemoQuickPreviewNested = (href: string, label: string) => {
    setPreviewRefStack((prev) => {
      const top = prev[prev.length - 1]
      if (top && top.href === href) return prev
      return [...prev, { href, label }]
    })
  }

  const openMemoQuickPreviewEntry = (memo: SavedMemoEntry) => {
    openMemoQuickPreviewFromMain(buildMemoReferenceUri(memo), extractMemoTitle(memo.body))
  }

  const openMemoFromReference = (memo: SavedMemoEntry) => {
    if (memoBatchBusyRef.current) return
    setPreviewRefStack([])
    if (sidePanePath === memo.path) {
      closeSidePane()
    }
    ensureFolderIncludesMemo(memo)
    setSelectedPath(memo.path)
  }

  const syncInlineMention = (el: HTMLTextAreaElement, forceClose = false) => {
    if (forceClose || !selected || conflictFor(selected) || memoBatchBusy || readingMode === 'preview') {
      setInlineMention(null)
      setInlineMentionCoords(null)
      return
    }
    const start = el.selectionStart ?? 0
    const end = el.selectionEnd ?? 0
    if (start !== end) {
      setInlineMention(null)
      setInlineMentionCoords(null)
      return
    }
    const detected = detectMemoMentionTrigger(el.value, start)
    if (!detected) {
      setInlineMention(null)
      setInlineMentionCoords(null)
      if (dismissedMentionRef.current && dismissedMentionRef.current.path === selected.path) {
        dismissedMentionRef.current = null
      }
      return
    }
    if (
      dismissedMentionRef.current &&
      dismissedMentionRef.current.path === selected.path &&
      dismissedMentionRef.current.triggerStart === detected.triggerStart
    ) {
      setInlineMention(null)
      setInlineMentionCoords(null)
      return
    }
    dismissedMentionRef.current = null
    setInlineMention(detected)
    setInlineMentionCoords(computeTextareaPopoverCoords(el, detected.triggerStart, readingMainRef.current))
  }

  const handleSelectInlineMention = (targetMemo: SavedMemoEntry) => {
    if (!selected || !inlineMention || conflictFor(selected) || memoBatchBusy) return
    const detail = memoDetail(selected.body)
    const { nextText, nextCursor } = applyMemoMentionReplacement(
      detail,
      inlineMention.triggerStart,
      inlineMention.cursor,
      targetMemo,
    )
    const nextBody = editMemoDetail(selected.body, nextText)
    setInlineMention(null)
    setInlineMentionCoords(null)
    dismissedMentionRef.current = null
    editMemo(selected, nextBody, false)
    lastBodySelectionRef.current = { path: selected.path, start: nextCursor, end: nextCursor }
    window.requestAnimationFrame(() => {
      const el = bodyTextareaRef.current
      if (!el) return
      el.focus()
      el.setSelectionRange(nextCursor, nextCursor)
      scrollTextareaCaretIntoView(el, {
        baseBottomPadding: 24,
        syncElements: [editorHighlightRef.current],
      })
      handleBodySelection(el)
    })
  }

  const allFilteredSelected = selectableFiltered.length > 0
    && selectableFiltered.every((memo) => selectedMemoPaths.has(memoSelectKey(memo)))
  const batchFolderOptions = useMemo(() => {
    const options = allFoldersInTreeOrder.map((folder) => {
      const depth = Math.min(getMemoFolderAncestors(folder).length, 4)
      const label = depth > 0 ? `${folder.split('/').join(' / ')}` : folder
      return { value: folder, label }
    })
    return [...options, { value: '__unfiled__', label: '移至未分类' }]
  }, [allFoldersInTreeOrder])

  const resolveDefaultBatchMoveFolder = () => {
    const preferredChild = activeFolderPath ? folderChildrenMap.get(activeFolderPath)?.[0] : undefined
    const preferredOther = allFoldersInTreeOrder.find((folder) => folder !== activeFolderPath)
    return preferredChild || preferredOther || allFoldersInTreeOrder[0] || '__unfiled__'
  }

  useEffect(() => {
    setBatchMoveFolder(resolveDefaultBatchMoveFolder())
  }, [activeFolder])

  useEffect(() => {
    const fallback = resolveDefaultBatchMoveFolder()
    setBatchMoveFolder((current) => {
      if (
        current
        && current !== '__unfiled__'
        && current !== activeFolderPath
        && batchFolderOptions.some((option) => option.value === current)
      ) {
        return current
      }
      return fallback
    })
  }, [allFoldersInTreeOrder, folderChildrenMap, batchFolderOptions])

  useEffect(() => {
    setSelectedMemoPaths(new Map())
    lastSelectedMemoKeyRef.current = null
    setConfirmingBatchDelete(false)
  }, [activeFolder, dateFilterKey, query, section, showSettings, showReturn, recordTool])

  const exitMemoSelection = () => {
    if (memoBatchBusyRef.current) return
    flushMarkdown()
    setSelectingMemos(false)
    setSelectedMemoPaths(new Map())
    setConfirmingBatchDelete(false)
    setMemoContextMenu(null)
    lastSelectedMemoKeyRef.current = null
  }

  const enterMemoSelection = (initialMemos: SavedMemoEntry[]) => {
    if (memoBatchBusyRef.current) return
    flushMarkdown()
    setMemoContextMenu(null)
    const valid = initialMemos.filter((memo) => !conflictFor(memo))
    setSelectingMemos(true)
    setBatchMoveFolder(resolveDefaultBatchMoveFolder())
    setSelectedMemoPaths(new Map(valid.map((memo) => [memoSelectKey(memo), memo])))
    lastSelectedMemoKeyRef.current = valid.length ? memoSelectKey(valid[valid.length - 1]) : null
  }

  const selectMemo = (memo: SavedMemoEntry, shiftKey = false) => {
    if (memoBatchBusyRef.current || conflictFor(memo)) return
    const key = memoSelectKey(memo)
    if (shiftKey && lastSelectedMemoKeyRef.current) {
      const anchorIdx = selectableFiltered.findIndex((item) => memoSelectKey(item) === lastSelectedMemoKeyRef.current)
      const targetIdx = selectableFiltered.findIndex((item) => memoSelectKey(item) === key)
      if (anchorIdx !== -1 && targetIdx !== -1) {
        const [start, end] = anchorIdx < targetIdx ? [anchorIdx, targetIdx] : [targetIdx, anchorIdx]
        setSelectedMemoPaths((current) => {
          const next = new Map(current)
          for (let i = start; i <= end; i++) {
            const item = selectableFiltered[i]
            next.set(memoSelectKey(item), item)
          }
          return next
        })
        lastSelectedMemoKeyRef.current = key
        return
      }
    }
    setSelectedMemoPaths((current) => {
      const next = new Map(current)
      if (next.has(key)) next.delete(key)
      else next.set(key, memo)
      return next
    })
    lastSelectedMemoKeyRef.current = key
  }

  const handleMemoRowClick = (event: React.MouseEvent<HTMLButtonElement>, memo: SavedMemoEntry) => {
    setMemoContextMenu(null)
    if (selectingMemos) {
      selectMemo(memo, event.shiftKey)
      return
    }
    if ((event.metaKey || event.ctrlKey) && !memoBatchBusyRef.current && !conflictFor(memo)) {
      event.preventDefault()
      const initial: SavedMemoEntry[] = []
      if (selected && selected.path !== memo.path && filtered.some((item) => item.path === selected.path) && !conflictFor(selected)) {
        initial.push(selected)
      }
      initial.push(memo)
      enterMemoSelection(initial)
      return
    }
    if (event.shiftKey && !memoBatchBusyRef.current && !conflictFor(memo)) {
      event.preventDefault()
      const anchorKey = selected ? memoSelectKey(selected) : null
      const anchorIdx = anchorKey ? selectableFiltered.findIndex((item) => memoSelectKey(item) === anchorKey) : -1
      const targetIdx = selectableFiltered.findIndex((item) => memoSelectKey(item) === memoSelectKey(memo))
      if (anchorIdx !== -1 && targetIdx !== -1) {
        const [start, end] = anchorIdx < targetIdx ? [anchorIdx, targetIdx] : [targetIdx, anchorIdx]
        enterMemoSelection(selectableFiltered.slice(start, end + 1))
      } else {
        enterMemoSelection([memo])
      }
      return
    }
    if (event.altKey && !memoBatchBusyRef.current) {
      event.preventDefault()
      openMemoInSidePane(memo, 'preview')
      return
    }
    flushMarkdown()
    if (sidePaneOpen && sidePanePath === memo.path) {
      closeSidePane()
    }
    setSelectedPath(memo.path)
  }

  const toggleSelectAllFiltered = () => {
    if (memoBatchBusyRef.current || !selectableFiltered.length) return
    if (allFilteredSelected) {
      setSelectedMemoPaths(new Map())
      lastSelectedMemoKeyRef.current = null
    } else {
      setSelectedMemoPaths(new Map(selectableFiltered.map((memo) => [memoSelectKey(memo), memo])))
      lastSelectedMemoKeyRef.current = memoSelectKey(selectableFiltered[selectableFiltered.length - 1])
    }
  }

  const writeBatchMarkdown = async (entries: SavedMemoEntry[]) => {
    if (!usesNativeRecordStore()) return 0
    const failed: SavedMemoEntry[] = []
    const succeeded = new Set<string>()
    const settings = await getSettings()
    for (const entry of entries) {
      try {
        const written = await invoke<string | null>('save_local_memo', { dir: settings.localMemosDir, filename: entry.path, content: formatMemo(entry, new Date(entry.savedAt)), record: entry })
        if (written) succeeded.add(entry.path)
        else failed.push(entry)
      }
      catch { failed.push(entry) }
    }
    setMarkdownRetries((current) => [...new Map([...current.filter((memo) => !succeeded.has(memo.path)), ...failed].map((memo) => [memo.path, memo])).values()])
    return failed.length
  }
  const runMemoBatch = async (work: () => Promise<void>) => {
    if (memoBatchBusyRef.current) return
    memoBatchBusyRef.current = true; setMemoBatchBusy(true); setRecordToolsBusy(true)
    flushMarkdown()
    try { await saveQueue.current; await work() }
    catch (error) { flash(`${error instanceof Error ? error.message : String(error)}；选择和输入已保留`) }
    finally { memoBatchBusyRef.current = false; setMemoBatchBusy(false); setRecordToolsBusy(false) }
  }
  const moveBatchMemos = (sourceEntries: SavedMemoEntry[], targetFolder: string | undefined) => runMemoBatch(async () => {
    const normalized = targetFolder && targetFolder !== '__unfiled__' ? normalizeMemoFolderName(targetFolder) : undefined
    const entries = await moveMemosToFolder(sourceEntries, normalized)
    if (usesNativeRecordStore()) setMarkdownRetries((current) => [...new Map([...current, ...entries].map((memo) => [memo.path, memo])).values()])
    const latest = await getSavedMemos()
    setMemos(latest)
    const movedKeys = new Set(entries.map((memo) => memoSelectKey(memo)))
    const leavesCurrentFolder = activeFolder !== '__all__' && activeFolderPath !== normalized
    setSelectedMemoPaths((current) => {
      if (!current.size) return current
      const next = new Map(current)
      for (const key of movedKeys) {
        if (leavesCurrentFolder) {
          next.delete(key)
        } else {
          const refreshed = latest.find((memo) => memoSelectKey(memo) === key)
          if (refreshed) next.set(key, refreshed)
        }
      }
      if (leavesCurrentFolder && next.size === 0) {
        setSelectingMemos(false)
        lastSelectedMemoKeyRef.current = null
      }
      return next
    })
    const failures = await writeBatchMarkdown(entries)
    const destLabel = normalized ? `移入「${normalized}」` : '移出文件夹'
    flash(failures
      ? `已将 ${entries.length} 条 Memo ${destLabel}，${failures} 个 Markdown 副本待重试`
      : `已将 ${entries.length} 条 Memo ${destLabel}`)
  })
  const tagSelectedMemos = () => runMemoBatch(async () => {
    const entries = await addTagsToMemos([...selectedMemoPaths.values()], batchTags.split(/[，,\s]+/))
    if (usesNativeRecordStore()) setMarkdownRetries((current) => [...new Map([...current, ...entries].map((memo) => [memo.path, memo])).values()])
    const latest = await getSavedMemos()
    setMemos(latest)
    setSelectedMemoPaths((current) => {
      const next = new Map(current)
      for (const updated of entries) {
        const key = memoSelectKey(updated)
        if (next.has(key)) next.set(key, updated)
      }
      return next
    })
    const failures = await writeBatchMarkdown(entries)
    flash(failures ? `标签已保存，${failures} 个 Markdown 副本待重试` : '所选 Memo 标签已保存')
  })
  const deleteSelectedMemos = () => runMemoBatch(async () => {
    const removed = await deleteMemosBatch([...selectedMemoPaths.values()])
    const removedPaths = new Set(removed.map((memo) => memo.path))
    for (const path of removedPaths) clearPendingSaveForPath(path)
    if (sidePanePath && removedPaths.has(sidePanePath)) {
      setSidePanePath(null)
    }
    setMarkdownRetries((current) => current.filter((memo) => !removedPaths.has(memo.path)))
    let fileCleanupFailures = 0
    if (usesNativeRecordStore()) {
      const settings = await getSettings()
      for (const memo of removed) {
        try {
          if (memo.id) {
            await invoke('delete_local_memo_if_deleted', { dir: settings.localMemosDir, filename: memo.path, recordId: memo.id })
          } else {
            await invoke('delete_local_memo', { dir: settings.localMemosDir, filename: memo.path })
          }
        } catch {
          fileCleanupFailures++
        }
      }
    }
    setMemos(await getSavedMemos())
    setSelectedPath((current) => (current && removedPaths.has(current) ? null : current))
    setConfirmingBatchDelete(false)
    setSelectedMemoPaths(new Map())
    setSelectingMemos(false)
    lastSelectedMemoKeyRef.current = null
    flash(fileCleanupFailures
      ? `已删除 ${removed.length} 条 Memo，${fileCleanupFailures} 个本地 Markdown 清理失败`
      : `已删除 ${removed.length} 条 Memo`)
  })
  const exportSelectedMemos = () => runMemoBatch(async () => {
    const entries = (await getSavedMemos()).filter((memo) => selectedMemoPaths.get(memo.id || memo.path)?.path === memo.path)
    if (!entries.length || entries.length !== selectedMemoPaths.size) throw new Error('所选 Memo 已发生变化，请重新选择')
    const files = buildMemoExportFiles(entries)
    if (usesNativeRecordStore()) {
      const path = await invoke<string>('export_memo_files', { destination: exportDirectory.trim(), files })
      flash(`已按子文件夹与标题导出 ${files.length} 个 Markdown：${path}`)
    } else {
      const url = URL.createObjectURL(new Blob([files.map((file) => file.content).join('\n\n---\n\n')], { type: 'text/markdown;charset=utf-8' }))
      const link = document.createElement('a'); link.href = url; link.download = 'memos-export.md'; link.click()
      setTimeout(() => URL.revokeObjectURL(url), 1000); flash('所选 Memo 已导出')
    }
  })

  useEffect(() => {
    setConfirmingDeletePath(null)
    scrollRatioRef.current = 0
    setDocMatchIndex(0)
    setDocMatchListOpen(false)
  }, [selected?.path])

  useEffect(() => {
    setDocMatchIndex(0)
    setDocMatchListOpen(false)
  }, [query, docFindOpen])

  const getEditorScrollableEl = (): HTMLElement | null => {
    const outer = editorScrollRef.current
    const inner = bodyTextareaRef.current
    if (outer && outer.scrollHeight > outer.clientHeight) return outer
    return inner || outer
  }

  const captureScrollRatio = () => {
    const activeEl = readingMode === 'preview' ? previewScrollRef.current : getEditorScrollableEl()
    if (!activeEl) return
    const maxScroll = activeEl.scrollHeight - activeEl.clientHeight
    scrollRatioRef.current = maxScroll > 0 ? Math.max(0, Math.min(1, activeEl.scrollTop / maxScroll)) : 0
  }

  const switchReadingMode = (nextMode: MemoReadingMode) => {
    if (nextMode === readingMode) return
    if (nextMode === 'split' && sidePaneOpen) {
      closeSidePane()
    }
    captureScrollRatio()
    setReadingMode(nextMode)
  }

  useLayoutEffect(() => {
    const applyRatio = (el: HTMLElement | null) => {
      if (!el) return
      const maxScroll = el.scrollHeight - el.clientHeight
      el.scrollTop = maxScroll > 0 ? Math.round(scrollRatioRef.current * maxScroll) : 0
    }
    applyRatio(editorScrollRef.current)
    applyRatio(bodyTextareaRef.current)
    if (editorHighlightRef.current && bodyTextareaRef.current) {
      editorHighlightRef.current.scrollTop = bodyTextareaRef.current.scrollTop
      editorHighlightRef.current.scrollLeft = bodyTextareaRef.current.scrollLeft
    }
    applyRatio(previewScrollRef.current)
  }, [readingMode, selected?.path])

  useLayoutEffect(() => {
    if (editorHighlightRef.current && bodyTextareaRef.current) {
      editorHighlightRef.current.scrollTop = bodyTextareaRef.current.scrollTop
      editorHighlightRef.current.scrollLeft = bodyTextareaRef.current.scrollLeft
    }
  }, [selected?.body, readingMode, typography.fontFamily, typography.fontSize, activePreviewRef, sidePaneOpen])

  const handlePaneScroll = (source: 'editor' | 'preview') => {
    const sourceEl = source === 'editor' ? getEditorScrollableEl() : previewScrollRef.current
    if (!sourceEl) return
    const maxScroll = sourceEl.scrollHeight - sourceEl.clientHeight
    const ratio = maxScroll > 0 ? Math.max(0, Math.min(1, sourceEl.scrollTop / maxScroll)) : 0
    scrollRatioRef.current = ratio
    if (outlineHeadings.length > 0) {
      const idx = Math.min(outlineHeadings.length - 1, Math.max(0, Math.round(ratio * (outlineHeadings.length - 1))))
      const nextActive = outlineHeadings[idx]?.id
      if (nextActive && nextActive !== activeHeadingId) {
        setActiveHeadingId(nextActive)
      }
    }
    if (readingMode !== 'split') return
    if (syncingScrollSourceRef.current && syncingScrollSourceRef.current !== source) return
    const targetEl = source === 'editor' ? previewScrollRef.current : getEditorScrollableEl()
    if (!targetEl) return
    syncingScrollSourceRef.current = source
    const targetMax = targetEl.scrollHeight - targetEl.clientHeight
    targetEl.scrollTop = targetMax > 0 ? Math.round(ratio * targetMax) : 0
    window.requestAnimationFrame(() => {
      if (syncingScrollSourceRef.current === source) syncingScrollSourceRef.current = null
    })
  }

  const activeFindQuery = docFindOpen ? docFindQuery : query.trim()
  const docMatches = useMemo(
    () => (selected && activeFindQuery ? findTextMatches(selected.body, activeFindQuery) : []),
    [selected?.body, activeFindQuery],
  )
  const docMatchEntries = useMemo(
    () => (selected && !docFindOpen && query.trim() ? buildDocMatchEntries(selected.body, query.trim()) : []),
    [selected?.body, docFindOpen, query],
  )
  const activeDocMatchIndex = docMatches.length ? Math.min(docMatchIndex, docMatches.length - 1) : 0
  const activeDetailMatchIndex = useMemo(() => {
    if (!selected || !activeFindQuery || !docMatches.length) return -1
    const firstNewline = selected.body.indexOf('\n')
    const line0End = firstNewline === -1 ? selected.body.length : firstNewline
    const activeMatch = docMatches[activeDocMatchIndex]
    if (!activeMatch || activeMatch.start <= line0End) return -1
    return docMatches.filter((m) => m.start > line0End).indexOf(activeMatch)
  }, [selected?.body, activeFindQuery, docMatches, activeDocMatchIndex])

  const selectDocMatchInEditor = (index: number, focusEditor = false) => {
    if (!selected || !docMatches.length) return
    const match = docMatches[index]
    if (!match) return
    const firstNewline = selected.body.indexOf('\n')
    const line0End = firstNewline === -1 ? selected.body.length : firstNewline
    if (match.start > line0End && bodyTextareaRef.current) {
      const detailStart = match.start - (line0End + 1)
      const detailEnd = match.end - (line0End + 1)
      if (focusEditor) bodyTextareaRef.current.focus()
      bodyTextareaRef.current.setSelectionRange(detailStart, detailEnd)
    } else if (match.end <= line0End && titleRef.current) {
      const prefixLen = (selected.body.split('\n')[0].match(/^(\s*[-*#]+\s*)/)?.[0] || '').length
      const start = Math.max(0, match.start - prefixLen)
      const end = Math.max(start, match.end - prefixLen)
      if (focusEditor) titleRef.current.focus()
      titleRef.current.setSelectionRange(start, end)
    }
  }

  useEffect(() => {
    if (!activeFindQuery || !docMatches.length) return
    if (readingMode !== 'edit') {
      const mark = previewScrollRef.current?.querySelector<HTMLElement>(`[data-match-index="${activeDocMatchIndex}"]`)
      mark?.scrollIntoView?.({ block: 'nearest' })
    }
    if (readingMode !== 'preview' && editorHighlightRef.current && bodyTextareaRef.current) {
      if (activeDetailMatchIndex >= 0) {
        const editorMark = editorHighlightRef.current.querySelector<HTMLElement>(`[data-editor-match-index="${activeDetailMatchIndex}"]`)
        if (editorMark) {
          const textarea = bodyTextareaRef.current
          const markTop = editorMark.offsetTop
          const markBottom = markTop + editorMark.offsetHeight
          if (markTop < textarea.scrollTop + 24 || markBottom > textarea.scrollTop + textarea.clientHeight - 24) {
            textarea.scrollTop = Math.max(0, markTop - textarea.clientHeight / 3)
            editorHighlightRef.current.scrollTop = textarea.scrollTop
          }
        }
      } else {
        bodyTextareaRef.current.scrollTop = 0
        editorHighlightRef.current.scrollTop = 0
      }
    }
  }, [activeFindQuery, activeDocMatchIndex, activeDetailMatchIndex, docMatches.length, readingMode, selected?.body])

  const jumpToDocMatch = (nextIndex: number, keepListOpen = false) => {
    if (!docMatches.length) return
    const bounded = ((nextIndex % docMatches.length) + docMatches.length) % docMatches.length
    setDocMatchIndex(bounded)
    if (!keepListOpen) setDocMatchListOpen(false)
    if (readingMode !== 'preview') selectDocMatchInEditor(bounded, false)
  }

  const stepDocMatch = (delta: 1 | -1) => {
    jumpToDocMatch(activeDocMatchIndex + delta, true)
  }


  useEffect(() => {
    if (!zenMode) return
    const onZenKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.defaultPrevented && !inlineMention && !sidePanePickerOpen && previewRefStack.length === 0) {
        e.preventDefault()
        setZenMode(false)
      }
    }
    window.addEventListener('keydown', onZenKey)
    return () => window.removeEventListener('keydown', onZenKey)
  }, [zenMode, inlineMention, sidePanePickerOpen, previewRefStack.length])

  const cancelTemplateSubmenuClose = () => {
    if (templateSubmenuCloseTimerRef.current !== null) {
      clearTimeout(templateSubmenuCloseTimerRef.current)
      templateSubmenuCloseTimerRef.current = null
    }
  }

  const scheduleTemplateSubmenuClose = () => {
    cancelTemplateSubmenuClose()
    templateSubmenuCloseTimerRef.current = setTimeout(() => {
      templateSubmenuCloseTimerRef.current = null
      setTemplateSubmenuOpen(false)
    }, 140)
  }

  useEffect(() => {
    if (!showToolsMenu) {
      setTemplateSubmenuOpen(false)
      cancelTemplateSubmenuClose()
      return
    }
    const closeToolsMenu = (e: MouseEvent | KeyboardEvent) => {
      if (e instanceof KeyboardEvent && e.key === 'Escape') {
        if (templateSubmenuOpen && templateSubmenuRef.current?.contains(document.activeElement)) {
          e.preventDefault()
          setTemplateSubmenuOpen(false)
          templateTriggerRef.current?.focus()
          return
        }
        setShowToolsMenu(false)
        setTemplateSubmenuOpen(false)
        toolsMenuBtnRef.current?.focus()
      } else if (e instanceof MouseEvent && !(e.target as HTMLElement)?.closest('.main-tools-menu-wrap')) {
        setShowToolsMenu(false)
        setTemplateSubmenuOpen(false)
      }
    }
    document.addEventListener('pointerdown', closeToolsMenu)
    document.addEventListener('keydown', closeToolsMenu)
    return () => {
      cancelTemplateSubmenuClose()
      document.removeEventListener('pointerdown', closeToolsMenu)
      document.removeEventListener('keydown', closeToolsMenu)
    }
  }, [showToolsMenu, templateSubmenuOpen])

  useEffect(() => {
    if (!templateSubmenuOpen) {
      focusTemplateSubmenuOnOpenRef.current = false
      return
    }
    if (!focusTemplateSubmenuOnOpenRef.current) return
    focusTemplateSubmenuOnOpenRef.current = false
    const frame = window.requestAnimationFrame(() => {
      const firstItem = templateSubmenuRef.current?.querySelector<HTMLButtonElement>('button[role="menuitem"]:not(:disabled)')
      firstItem?.focus()
    })
    return () => window.cancelAnimationFrame(frame)
  }, [templateSubmenuOpen])

  const cancelMoveSubmenuClose = () => {
    if (moveSubmenuCloseTimerRef.current !== null) {
      clearTimeout(moveSubmenuCloseTimerRef.current)
      moveSubmenuCloseTimerRef.current = null
    }
  }

  const scheduleMoveSubmenuClose = () => {
    cancelMoveSubmenuClose()
    moveSubmenuCloseTimerRef.current = setTimeout(() => {
      moveSubmenuCloseTimerRef.current = null
      setMoveSubmenuOpen(false)
    }, 140)
  }

  useEffect(() => {
    setMoveSubmenuOpen(false)
    cancelMoveSubmenuClose()
    if (!memoContextMenu) return
    const closeOnOutsideClick = (event: PointerEvent) => {
      const target = event.target as Node
      if (!contextMenuRef.current?.contains(target) && !moveSubmenuRef.current?.contains(target)) {
        setMemoContextMenu(null)
      }
    }
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      if (moveSubmenuRef.current?.contains(document.activeElement)) {
        setMoveSubmenuOpen(false)
        moveTriggerRef.current?.focus()
        return
      }
      setMemoContextMenu(null)
      contextMenuOriginRef.current?.focus()
    }
    const closeOnScroll = (event: Event) => {
      const target = event.target as Node | null
      if (target && (contextMenuRef.current?.contains(target) || moveSubmenuRef.current?.contains(target))) return
      setMemoContextMenu(null)
    }
    document.addEventListener('pointerdown', closeOnOutsideClick)
    document.addEventListener('keydown', closeOnEscape)
    window.addEventListener('scroll', closeOnScroll, true)
    window.addEventListener('resize', closeOnScroll)
    return () => {
      cancelMoveSubmenuClose()
      document.removeEventListener('pointerdown', closeOnOutsideClick)
      document.removeEventListener('keydown', closeOnEscape)
      window.removeEventListener('scroll', closeOnScroll, true)
      window.removeEventListener('resize', closeOnScroll)
    }
  }, [memoContextMenu])

  useEffect(() => {
    if (!folderContextMenu) return
    const closeOnOutsideClick = (event: PointerEvent) => {
      if (!folderContextMenuRef.current?.contains(event.target as Node)) setFolderContextMenu(null)
    }
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setFolderContextMenu(null)
    }
    const closeOnScroll = () => setFolderContextMenu(null)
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
  }, [folderContextMenu])

  useLayoutEffect(() => {
    const clampMenu = (el: HTMLDivElement | null, pos: { x: number; y: number } | null) => {
      if (!el || !pos) return
      const rect = el.getBoundingClientRect()
      if (!rect.width && !rect.height) return
      const nextX = rect.right > window.innerWidth - 8 ? Math.max(8, window.innerWidth - rect.width - 8) : pos.x
      const nextY = rect.bottom > window.innerHeight - 8 ? Math.max(8, window.innerHeight - rect.height - 8) : pos.y
      el.style.left = `${nextX}px`
      el.style.top = `${nextY}px`
    }
    clampMenu(contextMenuRef.current, memoContextMenu)
    clampMenu(folderContextMenuRef.current, folderContextMenu)
    if (memoContextMenu && moveSubmenuOpen && moveSubmenuRef.current && contextMenuRef.current && moveTriggerRef.current) {
      const submenuEl = moveSubmenuRef.current
      const menuRect = contextMenuRef.current.getBoundingClientRect()
      const triggerRect = moveTriggerRef.current.getBoundingClientRect()
      const subRect = submenuEl.getBoundingClientRect()
      if (subRect.width || subRect.height) {
        const preferRight = menuRect.right + 4
        const fitsRight = preferRight + subRect.width <= window.innerWidth - 8
        const nextX = fitsRight
          ? preferRight
          : Math.max(8, menuRect.left - subRect.width - 4)
        const preferTop = triggerRect.top - 5
        const nextY = preferTop + subRect.height > window.innerHeight - 8
          ? Math.max(8, window.innerHeight - subRect.height - 8)
          : Math.max(8, preferTop)
        submenuEl.style.left = `${nextX}px`
        submenuEl.style.top = `${nextY}px`
      }
      if (focusMoveSubmenuOnOpenRef.current) {
        focusMoveSubmenuOnOpenRef.current = false
        const firstEnabled = submenuEl.querySelector<HTMLButtonElement>('button[role="menuitem"]:not(:disabled)')
        firstEnabled?.focus()
      }
    }
  }, [memoContextMenu, folderContextMenu, moveSubmenuOpen, allFolderTreeNodes.length])

  const flash = (text: string) => {
    setMessage(text)
    window.setTimeout(() => setMessage(''), 2200)
  }

  const recordMemoUndo = (path: string, previousBody: string, forceNewEntry = false) => {
    const now = Date.now()
    const record = memoUndoStackRef.current.get(path) || { stack: [], lastAt: 0 }
    if (forceNewEntry || now - record.lastAt > 700 || record.stack.length === 0) {
      if (record.stack[record.stack.length - 1] !== previousBody) {
        record.stack.push(previousBody)
        if (record.stack.length > 50) record.stack.shift()
      }
    }
    record.lastAt = forceNewEntry ? 0 : now
    memoUndoStackRef.current.set(path, record)
    setMemoUndoVersion((v) => v + 1)
  }

  const editMemo = (
    memo: SavedMemoEntry,
    body: string,
    isUndoOrReplace = false,
    nextPhotoIds?: string[],
    options?: { selectInMain?: boolean },
  ) => {
    if (conflictFor(memo)) return
    if (!isUndoOrReplace && body !== memo.body) {
      recordMemoUndo(memo.path, memo.body, false)
    }
    const resolvedPhotoIds = nextPhotoIds !== undefined ? nextPhotoIds : memo.photoIds
    const updated: SavedMemoEntry = {
      ...memo,
      body,
      ...(resolvedPhotoIds?.length ? { photoIds: resolvedPhotoIds } : {}),
      updatedAt: new Date().toISOString(),
    }
    activeEditingMap.current.set(memo.path, { body, photoIds: resolvedPhotoIds })
    if (options?.selectInMain !== false) {
      setSelectedPath(memo.path)
    }
    setMemos((entries) => entries.map((entry) => entry.path === memo.path ? updated : entry))
    scheduleRecordSave(memo.path, body, resolvedPhotoIds)
    pendingDiskMap.current.set(memo.path, updated)
    const prevTimer = diskTimers.current.get(memo.path)
    if (prevTimer) clearTimeout(prevTimer)
    diskTimers.current.set(memo.path, setTimeout(() => flushMarkdown(memo.path), 500))
  }

  const insertMemoImages = async (memo: SavedMemoEntry, files: File[]) => {
    if (!files.length || conflictFor(memo) || memoBatchBusyRef.current || insertingImage) return
    setInsertingImage(true)
    try {
      const saved: Array<{ id: string; alt: string }> = []
      for (let i = 0; i < files.length; i++) {
        const file = files[i]
        const id = await saveMemoImage(file)
        saved.push({ id, alt: sanitizeImageAlt(file.name, i) })
      }
      const snippet = saved.map(({ id, alt }) => `![${alt}](memo-photo://${id})`).join('\n')
      const detail = memoDetail(memo.body)
      const savedSel = lastBodySelectionRef.current?.path === memo.path ? lastBodySelectionRef.current : null
      const start = savedSel ? Math.min(savedSel.start, detail.length) : detail.length
      const end = savedSel ? Math.min(Math.max(start, savedSel.end), detail.length) : detail.length
      const before = detail.slice(0, start)
      const after = detail.slice(end)
      const prefix = before.length > 0 && !before.endsWith('\n') ? '\n' : ''
      const suffix = after.length > 0 && !after.startsWith('\n') ? '\n' : ''
      const nextDetail = `${before}${prefix}${snippet}${suffix}${after}`
      const nextCursor = before.length + prefix.length + snippet.length
      lastBodySelectionRef.current = { path: memo.path, start: nextCursor, end: nextCursor }
      const nextBody = editMemoDetail(memo.body, nextDetail)
      const nextPhotoIds = mergeMemoPhotoIds(
        memo.photoIds,
        saved.map((item) => item.id),
      )
      recordMemoUndo(memo.path, memo.body, true)
      editMemo(memo, nextBody, true, nextPhotoIds)
      flash(saved.length > 1 ? `已插入 ${saved.length} 张图片` : '图片已插入')
    } catch (error) {
      flash(`${error instanceof Error ? error.message : '图片插入失败'}；正文内容已保留`)
    } finally {
      setInsertingImage(false)
    }
  }

  const canUndoSelectedMemo = useMemo(() => {
    void memoUndoVersion
    if (!selected) return false
    return (memoUndoStackRef.current.get(selected.path)?.stack.length ?? 0) > 0
  }, [selected?.path, memoUndoVersion])

  const canRedoSelectedMemo = useMemo(() => {
    void memoUndoVersion
    if (!selected) return false
    return (memoRedoStackRef.current.get(selected.path)?.length ?? 0) > 0
  }, [selected?.path, memoUndoVersion])

  const undoSelectedMemo = () => {
    if (!selected || conflictFor(selected) || memoBatchBusy) return false
    const record = memoUndoStackRef.current.get(selected.path)
    if (!record || !record.stack.length) return false
    const previousBody = record.stack.pop()!
    record.lastAt = 0
    const redoList = memoRedoStackRef.current.get(selected.path) || []
    redoList.push(selected.body)
    memoRedoStackRef.current.set(selected.path, redoList)
    setMemoUndoVersion((v) => v + 1)
    editMemo(selected, previousBody, true)
    flash('已撤销修改')
    return true
  }

  const redoSelectedMemo = () => {
    if (!selected || conflictFor(selected) || memoBatchBusy) return false
    const redoList = memoRedoStackRef.current.get(selected.path)
    if (!redoList || !redoList.length) return false
    const nextBody = redoList.pop()!
    const record = memoUndoStackRef.current.get(selected.path) || { stack: [], lastAt: 0 }
    record.stack.push(selected.body)
    record.lastAt = 0
    memoUndoStackRef.current.set(selected.path, record)
    setMemoUndoVersion((v) => v + 1)
    editMemo(selected, nextBody, true)
    flash('已重做修改')
    return true
  }

  const handleWrapText = (prefix: string, suffix: string, placeholder: string) => {
    if (!selected || conflictFor(selected) || memoBatchBusy || !bodyTextareaRef.current) return
    const textarea = bodyTextareaRef.current
    const detail = memoDetail(selected.body)
    const start = textarea.selectionStart ?? 0
    const end = textarea.selectionEnd ?? 0
    const { nextText, nextStart, nextEnd } = wrapSelection(detail, start, end, prefix, suffix, placeholder)
    const nextBody = editMemoDetail(selected.body, nextText)
    editMemo(selected, nextBody, false)
    window.requestAnimationFrame(() => {
      if (bodyTextareaRef.current) {
        bodyTextareaRef.current.focus()
        bodyTextareaRef.current.setSelectionRange(nextStart, nextEnd)
        lastBodySelectionRef.current = { path: selected.path, start: nextStart, end: nextEnd }
      }
    })
  }

  const handleFormatChinese = () => {
    if (!selected || conflictFor(selected) || memoBatchBusy) return
    const formatted = formatChineseCopy(selected.body)
    if (formatted !== selected.body) {
      editMemo(selected, formatted, false)
      flash('已完成正文排版')
    } else {
      flash('正文排版已规范，无需调整')
    }
  }

  const handleCopyRichText = async () => {
    if (!selected) return
    await copyAsRichText(selected.body)
    flash('已复制为富文本（可直接粘贴至公众号、飞书或邮件）')
  }

  const insertTemplate = (template: MarkdownTemplate) => {
    if (!selected || conflictFor(selected) || memoBatchBusy) return
    const detail = memoDetail(selected.body)
    const savedSel = lastBodySelectionRef.current?.path === selected.path ? lastBodySelectionRef.current : null
    const start = savedSel ? Math.min(savedSel.start, detail.length) : detail.length
    const end = savedSel ? Math.min(Math.max(start, savedSel.end), detail.length) : detail.length
    const before = detail.slice(0, start)
    const after = detail.slice(end)
    const prefix = before.length > 0 && !before.endsWith('\n') ? '\n\n' : ''
    const suffix = after.length > 0 && !after.startsWith('\n') ? '\n\n' : ''
    const nextDetail = `${before}${prefix}${template.content}${suffix}${after}`
    const nextCursor = before.length + prefix.length + template.content.length
    lastBodySelectionRef.current = { path: selected.path, start: nextCursor, end: nextCursor }
    const nextBody = editMemoDetail(selected.body, nextDetail)
    editMemo(selected, nextBody, false)
    flash(`已插入「${template.label}」模板`)
  }

  const handleToggleTaskInPreview = (taskIndex: number, newChecked: boolean) => {
    if (!selected || conflictFor(selected) || memoBatchBusy) return
    const nextBody = toggleTaskListItem(selected.body, taskIndex, newChecked)
    if (nextBody !== selected.body) {
      editMemo(selected, nextBody, false)
    }
  }

  const handleChangeBodyInPreview = (nextDetail: string) => {
    if (!selected || conflictFor(selected) || memoBatchBusy) return
    const nextBody = editMemoDetail(selected.body, nextDetail)
    if (nextBody !== selected.body) {
      editMemo(selected, nextBody, false)
    }
  }

  const handleDropImages = (event: React.DragEvent) => {
    if (!selected || conflictFor(selected) || memoBatchBusy) return
    const files = Array.from(event.dataTransfer?.files || []).filter((f) =>
      f.type.startsWith('image/'),
    )
    if (files.length > 0) {
      event.preventDefault()
      event.stopPropagation()
      void insertMemoImages(selected, files)
    }
  }

  const outlineHeadings = useMemo(() => {
    if (!selected) return []
    return extractHeadings(memoDetail(selected.body))
  }, [selected?.body])

  useEffect(() => {
    setActiveHeadingId(outlineHeadings[0]?.id ?? null)
  }, [selected?.path, outlineHeadings])

  const handleNavigateHeading = (h: MarkdownHeading) => {
    if (!selected) return
    setActiveHeadingId(h.id)
    if (readingMode !== 'edit') {
      const el = previewScrollRef.current?.querySelector<HTMLElement>(`#${CSS.escape(h.id)}`)
      if (el) {
        el.scrollIntoView({ behavior: 'smooth', block: 'start' })
        return
      }
    }
    if (bodyTextareaRef.current) {
      const detail = memoDetail(selected.body)
      const idx = detail.indexOf(h.text)
      if (idx !== -1) {
        bodyTextareaRef.current.focus()
        bodyTextareaRef.current.setSelectionRange(idx, idx + h.text.length)
      }
    }
  }

  const handleReplaceSingle = () => {
    if (!selected || !docMatches.length || conflictFor(selected) || memoBatchBusy) return
    const targetMatch = docMatches[activeDocMatchIndex]
    if (!targetMatch) return
    recordMemoUndo(selected.path, selected.body, true)
    const { nextText } = replaceSingleMatch(selected.body, targetMatch, docReplaceText)
    editMemo(selected, nextText, true)
  }

  const handleReplaceAll = () => {
    if (!selected || !docMatches.length || conflictFor(selected) || memoBatchBusy) return
    recordMemoUndo(selected.path, selected.body, true)
    const { nextText, count } = replaceAllMatches(selected.body, docFindQuery, docReplaceText)
    if (count > 0) {
      editMemo(selected, nextText, true)
      setDocMatchIndex(0)
      flash(`已替换 ${count} 处`)
    }
  }

  const togglePinMemo = (memo: SavedMemoEntry) => {
    if (conflictFor(memo) || memoBatchBusyRef.current) return
    flushMarkdown()
    const nextPinned = !memo.pinned
    const updated: SavedMemoEntry = {
      ...memo,
      pinned: nextPinned ? true : undefined,
      updatedAt: new Date().toISOString(),
    }
    setMemos((entries) => entries.map((entry) => entry.path === memo.path ? updated : entry))
    saveQueue.current = saveQueue.current.then(async () => {
      const saved = await updateSavedMemo(memo.path, { pinned: nextPinned ? true : undefined })
      const record = saved || updated
      const settings = await getSettings()
      await invoke('save_local_memo', {
        dir: settings.localMemosDir,
        filename: record.path,
        content: formatMemo(record, new Date(record.savedAt)),
        record,
      })
      flash(nextPinned ? 'Memo 已置顶' : '已取消置顶')
    }).catch(() => flash('置顶状态更新失败'))
  }

  const moveMemoToFolder = (memo: SavedMemoEntry, targetFolder: string | undefined) => {
    if (conflictFor(memo) || memoBatchBusyRef.current) return
    const normalized = targetFolder ? normalizeMemoFolderName(targetFolder) : undefined
    const currentFolder = memo.folder ? normalizeMemoFolderName(memo.folder) : undefined
    if (currentFolder === normalized) return
    flushMarkdown()
    const updated: SavedMemoEntry = {
      ...memo,
      updatedAt: new Date().toISOString(),
    }
    if (normalized) updated.folder = normalized
    else delete updated.folder
    setMemos((entries) => entries.map((entry) => entry.path === memo.path ? updated : entry))
    saveQueue.current = saveQueue.current.then(async () => {
      const saved = await updateSavedMemo(memo.path, { folder: normalized })
      const record = saved || updated
      const settings = await getSettings()
      await invoke('save_local_memo', {
        dir: settings.localMemosDir,
        filename: record.path,
        content: formatMemo(record, new Date(record.savedAt)),
        record,
      })
      flash(normalized ? `已移入「${normalized}」` : '已移出文件夹')
    }).catch(() => flash('文件夹移动失败'))
  }

  const reorderSiblingFolder = (sourceFolder: string, targetFolder: string, position: 'before' | 'after') => {
    if (memoBatchBusyRef.current || !sourceFolder || !targetFolder || sourceFolder === targetFolder) return
    if (isMemoFolderSameOrDescendant(targetFolder, sourceFolder)) return
    const sourceBlock = allFolders.filter((item) => isMemoFolderSameOrDescendant(item, sourceFolder))
    const remaining = allFolders.filter((item) => !isMemoFolderSameOrDescendant(item, sourceFolder))
    const targetStartIdx = remaining.indexOf(targetFolder)
    if (!sourceBlock.length || targetStartIdx === -1) return
    let insertIdx = targetStartIdx
    if (position === 'after') {
      insertIdx = targetStartIdx + 1
      while (insertIdx < remaining.length && isMemoFolderSameOrDescendant(remaining[insertIdx], targetFolder)) {
        insertIdx++
      }
    }
    const nextOrder = [
      ...remaining.slice(0, insertIdx),
      ...sourceBlock,
      ...remaining.slice(insertIdx),
    ]
    setCustomFolders(nextOrder)
    void saveMemoFolders(nextOrder).catch(() => {
      flash('文件夹顺序保存失败')
    })
  }

  const moveFolderToPath = async (oldPath: string, newPath: string, successMessage?: string) => {
    const cleanOld = normalizeMemoFolderName(oldPath)
    const cleanNew = normalizeMemoFolderName(newPath)
    if (!cleanOld || !cleanNew || cleanOld === cleanNew) {
      setRenamingFolder(null)
      setRenameFolderValue('')
      return
    }
    await runMemoBatch(async () => {
      const { folders, updatedMemos } = await renameMemoFolder(cleanOld, cleanNew)
      setCustomFolders(folders)
      if (updatedMemos.length && usesNativeRecordStore()) {
        setMarkdownRetries((current) => [...new Map([...current, ...updatedMemos].map((memo) => [memo.path, memo])).values()])
      }
      setMemos(await getSavedMemos())
      updateCollapsedFolders((prev) =>
        prev.map((item) => (
          isMemoFolderSameOrDescendant(item, cleanOld)
            ? replaceMemoFolderPrefix(item, cleanOld, cleanNew)
            : item
        )),
      )
      const newParent = getMemoFolderParent(cleanNew)
      if (newParent) expandFolderPath(newParent)
      setActiveFolder((current) => (
        typeof current === 'string' && current !== '__all__' && isMemoFolderSameOrDescendant(current, cleanOld)
          ? replaceMemoFolderPrefix(current, cleanOld, cleanNew)
          : current
      ))
      setRenamingFolder(null)
      setRenameFolderValue('')
      const failures = updatedMemos.length ? await writeBatchMarkdown(updatedMemos) : 0
      const baseMsg = successMessage || `已重命名为「${cleanNew}」`
      flash(failures ? `${baseMsg}，${failures} 个 Markdown 副本待重试` : baseMsg)
    })
  }

  const computeFolderDropMode = (
    event: React.DragEvent<HTMLDivElement>,
    sourceFolder: string,
    targetFolder: string,
  ): FolderDropMode | null => {
    if (sourceFolder === targetFolder || isMemoFolderSameOrDescendant(targetFolder, sourceFolder)) {
      return null
    }
    const rect = event.currentTarget.getBoundingClientRect()
    if (rect.height <= 0) {
      if (getMemoFolderParent(sourceFolder) === getMemoFolderParent(targetFolder)) {
        const fromIdx = allFolders.indexOf(sourceFolder)
        const toIdx = allFolders.indexOf(targetFolder)
        return fromIdx < toIdx ? 'after' : 'before'
      }
      return 'inside'
    }
    const ratio = (event.clientY - rect.top) / rect.height
    if (ratio < 0.25) return 'before'
    if (ratio > 0.75) return 'after'
    return 'inside'
  }

  const handleDropFolderOnTarget = (sourceFolder: string, targetFolder: string, mode: FolderDropMode) => {
    if (memoBatchBusyRef.current || !sourceFolder || !targetFolder || sourceFolder === targetFolder) return
    if (isMemoFolderSameOrDescendant(targetFolder, sourceFolder)) return
    const baseName = getMemoFolderBaseName(sourceFolder)
    if (mode === 'inside') {
      if (getMemoFolderParent(sourceFolder) === targetFolder) return
      const targetPath = `${targetFolder}/${baseName}`
      void moveFolderToPath(sourceFolder, targetPath, `已移入「${targetFolder}」`)
      return
    }
    const sourceParent = getMemoFolderParent(sourceFolder)
    const targetParent = getMemoFolderParent(targetFolder)
    if (sourceParent === targetParent) {
      reorderSiblingFolder(sourceFolder, targetFolder, mode)
      return
    }
    const targetPath = targetParent ? `${targetParent}/${baseName}` : baseName
    void moveFolderToPath(
      sourceFolder,
      targetPath,
      targetParent ? `已移入「${targetParent}」` : '已移至根目录',
    )
  }

  const startCreateFolder = (parent: string | null) => {
    if (memoBatchBusyRef.current) return
    setFolderContextMenu(null)
    setRenamingFolder(null)
    setCreatingFolderParent(parent)
    setCreatingFolder(true)
    if (parent) {
      expandFolderPath(parent)
    }
    const baseLabel = parent ? '新建子文件夹' : '新建文件夹'
    let defaultName = baseLabel
    let index = 2
    while (allFolders.includes(parent ? `${parent}/${defaultName}` : defaultName)) {
      defaultName = `${baseLabel} ${index++}`
    }
    setNewFolderName(defaultName)
    window.requestAnimationFrame(() => {
      newFolderInputRef.current?.focus()
      newFolderInputRef.current?.select()
    })
  }

  const handleCreateFolder = async () => {
    const parent = creatingFolderParent
    const cleanPart = normalizeMemoFolderName(newFolderName)
    if (!cleanPart) {
      setCreatingFolder(false)
      setCreatingFolderParent(null)
      setNewFolderName('')
      return
    }
    const targetPath = parent ? normalizeMemoFolderName(`${parent}/${cleanPart}`) : cleanPart
    if (!targetPath || isReservedMemoFolderName(targetPath)) {
      flash('不能使用系统保留分组名称')
      return
    }
    if (allFolders.includes(targetPath)) {
      setCreatingFolder(false)
      setCreatingFolderParent(null)
      setNewFolderName('')
      expandFolderPath(targetPath)
      setActiveFolder(targetPath)
      setSelectedPath(null)
      flash(`已切换到文件夹「${targetPath}」`)
      return
    }
    try {
      const next = await saveMemoFolders([...allFolders, targetPath])
      setCustomFolders(next)
      setCreatingFolder(false)
      setCreatingFolderParent(null)
      setNewFolderName('')
      expandFolderPath(targetPath)
      setActiveFolder(targetPath)
      setSelectedPath(null)
      flash(`文件夹「${targetPath}」已创建`)
    } catch (error) {
      flash(error instanceof Error ? error.message : '新建文件夹失败')
    }
  }

  const startRenameFolder = (folder: string) => {
    if (memoBatchBusyRef.current) return
    setCreatingFolder(false)
    setCreatingFolderParent(null)
    setFolderContextMenu(null)
    setRenamingFolder(folder)
    setRenameFolderValue(getMemoFolderBaseName(folder))
    window.requestAnimationFrame(() => {
      renameFolderInputRef.current?.focus()
      renameFolderInputRef.current?.select()
    })
  }

  const handleRenameFolder = async (oldName: string) => {
    const parent = getMemoFolderParent(oldName)
    const cleanSegment = normalizeMemoFolderSegment(renameFolderValue)
    if (!cleanSegment) {
      setRenamingFolder(null)
      setRenameFolderValue('')
      return
    }
    const nextPath = parent ? `${parent}/${cleanSegment}` : cleanSegment
    if (nextPath === oldName) {
      setRenamingFolder(null)
      setRenameFolderValue('')
      return
    }
    await moveFolderToPath(oldName, nextPath, `已重命名为「${nextPath}」`)
  }

  const startRenameMemo = (memo: SavedMemoEntry) => {
    if (conflictFor(memo) || memoBatchBusyRef.current) return
    flushMarkdown()
    setMemoContextMenu(null)
    setSelectedPath(memo.path)
    window.requestAnimationFrame(() => {
      titleRef.current?.focus()
      titleRef.current?.select()
    })
  }

  const handleDeleteFolder = async (folderName: string) => {
    await runMemoBatch(async () => {
      const { folders, updatedMemos } = await deleteMemoFolder(folderName)
      setCustomFolders(folders)
      if (updatedMemos.length && usesNativeRecordStore()) {
        setMarkdownRetries((current) => [...new Map([...current, ...updatedMemos].map((memo) => [memo.path, memo])).values()])
      }
      setMemos(await getSavedMemos())
      updateCollapsedFolders((prev) => prev.filter((item) => !isMemoFolderSameOrDescendant(item, folderName)))
      if (activeFolderPath && isMemoFolderSameOrDescendant(activeFolderPath, folderName)) {
        setActiveFolder(getMemoFolderParent(folderName) || '__all__')
        setSelectedPath(null)
      }
      setConfirmingDeleteFolder(null)
      const failures = updatedMemos.length ? await writeBatchMarkdown(updatedMemos) : 0
      flash(failures ? `文件夹已删除，${failures} 个 Markdown 副本待重试` : '文件夹已删除，其中文件仍可在「全部」中查看')
    })
  }

  const createMemo = () => {
    if (memoBatchBusyRef.current) return
    if (needsFirstFolder) {
      setFolderSidebarCollapsed(false)
      setCreatingFolderParent(null)
      setCreatingFolder(true)
      setNewFolderName('')
      window.requestAnimationFrame(() => newFolderInputRef.current?.focus())
      flash('请先新建并选择一个文件夹')
      return
    }
    flushMarkdown()
    if (readingMode === 'preview') setReadingMode('edit')
    const now = new Date()
    const path = generateMemoFilename(now).replace(/\.md$/, `-${Math.random().toString(36).slice(2, 8)}.md`)
    const assignedFolder = resolveNewMemoFolder()
    const entry: SavedMemoEntry = {
      id: path,
      path,
      body: '',
      tags: [],
      ...(assignedFolder ? { folder: assignedFolder } : {}),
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
    }).catch(() => flash('新增保存失败'))
  }

  const handleImportUrl = async (customUrl?: string) => {
    const targetUrl = (customUrl ?? importUrlValue).trim()
    if (!targetUrl || importingUrlBusy || memoBatchBusyRef.current) return
    if (!activeFolderPath) {
      setFolderSidebarCollapsed(false)
      flash('请先在左侧选择一个文件夹后再导入')
      return
    }
    flushMarkdown()
    setImportingUrlBusy(true)
    setMessage('正在解析文档与图片，请稍候…')
    try {
      const payload = await invoke<UrlImportPayload>('import_url_markdown', { url: targetUrl })
      let finalMarkdown = payload.markdown || ''
      const savedPhotoIds: string[] = []

      for (let i = 0; i < (payload.images || []).length; i++) {
        const img = payload.images[i]
        if (!img.base64Data) {
          finalMarkdown = finalMarkdown.split(`![${img.alt}](__MEMOS_IMG_${img.key}__)`).join('')
          continue
        }
        try {
          const bin = atob(img.base64Data)
          const bytes = new Uint8Array(bin.length)
          for (let j = 0; j < bin.length; j++) {
            bytes[j] = bin.charCodeAt(j)
          }
          const mime = (img.mimeType || 'image/jpeg').toLowerCase()
          const ext = mime.includes('png')
            ? 'png'
            : mime.includes('webp')
              ? 'webp'
              : mime.includes('gif')
                ? 'gif'
                : 'jpg'
          const file = new File([bytes], `${img.key || `img_${i + 1}`}.${ext}`, { type: mime })
          const photoId = await saveMemoImage(file)
          savedPhotoIds.push(photoId)
          finalMarkdown = finalMarkdown.split(`__MEMOS_IMG_${img.key}__`).join(`memo-photo://${photoId}`)
        } catch {
          finalMarkdown = finalMarkdown.split(`![${img.alt}](__MEMOS_IMG_${img.key}__)`).join('')
        }
      }

      const cleanTitle = (payload.title || '导入文档').replace(/[\u200B-\u200D\uFEFF\r\n]+/g, ' ').trim() || '导入文档'
      finalMarkdown = finalMarkdown.replace(/[\u200B-\u200D\uFEFF]/g, '')
      const now = new Date()
      const path = generateMemoFilename(now).replace(/\.md$/, `-${Math.random().toString(36).slice(2, 8)}.md`)
      const body = `${cleanTitle}\n${finalMarkdown}`
      const entry: SavedMemoEntry = {
        id: path,
        path,
        body,
        tags: [],
        sourceUrl: payload.sourceUrl || targetUrl,
        sourceTitle: cleanTitle,
        folder: activeFolderPath,
        ...(savedPhotoIds.length ? { photoIds: savedPhotoIds } : {}),
        savedAt: now.toISOString(),
      }
      await addSavedMemo(entry)
      const settings = await getSettings()
      await invoke('save_local_memo', {
        dir: settings.localMemosDir,
        filename: path,
        content: formatMemo(entry, now),
        record: entry,
      })
      setMemos(await getSavedMemos())
      setQuery('')
      setSelectedPath(path)
      if (readingMode === 'edit') setReadingMode('preview')
      setImportingUrlOpen(false)
      setImportUrlValue('')
      flash(savedPhotoIds.length ? `已导入「${cleanTitle}」（含 ${savedPhotoIds.length} 张图片）` : `已导入「${cleanTitle}」`)
    } catch (error) {
      flash(error instanceof Error ? error.message : String(error))
    } finally {
      setImportingUrlBusy(false)
    }
  }

  const removeMemo = async (path: string) => {
    if (deletingMemoPath) return
    setDeletingMemoPath(path)
    try {
      flushMarkdown()
      await saveQueue.current
      const settings = await getSettings()
      await deleteMemoWithLocalFile(path, settings.localMemosDir)
      clearPendingSaveForPath(path)
      setMemos((entries) => entries.filter((memo) => memo.path !== path))
      setSelectedPath((current) => current === path ? null : current)
      setSidePanePath((current) => current === path ? null : current)
      setConfirmingDeletePath(null)
      flash('Memo 已删除')
    } catch {
      flash('删除 Memo 失败')
    } finally {
      setDeletingMemoPath(null)
    }
  }

  useEffect(() => {
    if (!showShortcutsModal) return
    const onEscape = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        setShowShortcutsModal(false)
      }
    }
    window.addEventListener('keydown', onEscape)
    return () => window.removeEventListener('keydown', onEscape)
  }, [showShortcutsModal])

  useEffect(() => {
    if (!selectingMemos) return
    const onBatchKey = (event: KeyboardEvent) => {
      if (event.isComposing || showSettings || showReturn || recordTool || section !== 'Memo' || document.querySelector('[aria-modal="true"]')) return
      if (event.key === 'Escape') {
        if (document.querySelector('.choice-picker-menu')) return
        event.preventDefault()
        exitMemoSelection()
        return
      }
      if ((event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'a') {
        const tag = (document.activeElement as HTMLElement | null)?.tagName
        if (tag === 'INPUT' || tag === 'TEXTAREA') return
        event.preventDefault()
        if (!memoBatchBusyRef.current && selectableFiltered.length) {
          setSelectedMemoPaths(new Map(selectableFiltered.map((memo) => [memoSelectKey(memo), memo])))
          lastSelectedMemoKeyRef.current = memoSelectKey(selectableFiltered[selectableFiltered.length - 1])
        }
      }
    }
    window.addEventListener('keydown', onBatchKey)
    return () => window.removeEventListener('keydown', onBatchKey)
  }, [selectingMemos, showSettings, showReturn, recordTool, section, selectableFiltered])

  useEffect(() => {
    const onMemoShortcuts = (event: KeyboardEvent) => {
      if (event.isComposing || showSettings || showReturn || recordTool || navigationBusy || section !== 'Memo' || selectingMemos || document.querySelector('[aria-modal="true"]')) return

      const isAltArrow = event.altKey && (event.key === 'ArrowDown' || event.key === 'ArrowUp')
      const isCmdJ = (event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'j'
      if (isAltArrow || isCmdJ) {
        event.preventDefault()
        const delta = (event.key === 'ArrowDown' || (isCmdJ && !event.shiftKey)) ? 1 : -1
        const currentIndex = filtered.findIndex((m) => m.path === (selected?.path || ''))
        const targetIndex = currentIndex === -1 ? 0 : currentIndex + delta
        if (targetIndex >= 0 && targetIndex < filtered.length) {
          flushMarkdown()
          const target = filtered[targetIndex]
          setSelectedPath(target.path)
          window.requestAnimationFrame(() => {
            const el = [...document.querySelectorAll<HTMLButtonElement>('.main-memo-row')].find((b) => b.getAttribute('data-memo-path') === target.path)
            el?.scrollIntoView?.({ block: 'nearest' })
          })
        }
        return
      }

      if (event.metaKey || event.ctrlKey) {
        const key = event.key.toLowerCase()

        if (event.key === '/' || event.key === '?') {
          event.preventDefault()
          setShowShortcutsModal((prev) => !prev)
          return
        }

        if (event.shiftKey && !event.altKey && key === 'n') {
          event.preventDefault()
          createMemoInSidePane()
          return
        }

        if (!event.shiftKey && !event.altKey && key === 'n') {
          event.preventDefault()
          createMemo()
          return
        }

        if (!event.shiftKey && !event.altKey && key === 'd' && selected) {
          event.preventDefault()
          setConfirmingDeletePath(selected.path)
          return
        }

        if (!event.shiftKey && !event.altKey && key === '1') {
          event.preventDefault()
          switchReadingMode('edit')
          return
        } else if (!event.shiftKey && !event.altKey && key === '2') {
          event.preventDefault()
          switchReadingMode('split')
          return
        } else if (!event.shiftKey && !event.altKey && key === '3') {
          event.preventDefault()
          switchReadingMode('preview')
          return
        }

        if (event.altKey && key === 't') {
          event.preventDefault()
          toggleTypewriterMode()
          return
        }

        if (event.altKey && key === 'r' && selected) {
          event.preventDefault()
          void handleRevealInFinder(selected.path)
          return
        }

        if (event.altKey && key === 'o' && selected) {
          event.preventDefault()
          void handleOpenExternal(selected.path)
          return
        }

        if (key === 'f') {
          if (event.shiftKey) {
            event.preventDefault()
            setZenMode((z) => !z)
          } else {
            event.preventDefault()
            setDocFindOpen(true)
            window.requestAnimationFrame(() => docFindInputRef.current?.focus())
          }
          return
        } else if (event.key === '\\') {
          event.preventDefault()
          switchReadingMode(readingMode === 'split' ? 'edit' : 'split')
          return
        } else if (event.altKey && key === 'c') {
          event.preventDefault()
          void handleCopyRichText()
          return
        } else if (event.shiftKey && key === 'e' && selected) {
          event.preventDefault()
          void openExportModal(selected)
          return
        } else if (!event.altKey && (event.key === '=' || event.key === '+')) {
          event.preventDefault()
          void applyMemoFontSizeAction('increase')
          return
        } else if (!event.altKey && !event.shiftKey && event.key === '-') {
          event.preventDefault()
          void applyMemoFontSizeAction('decrease')
          return
        } else if (!event.altKey && !event.shiftKey && event.key === '0') {
          event.preventDefault()
          void applyMemoFontSizeAction('reset')
          return
        }
      }
    }
    window.addEventListener('keydown', onMemoShortcuts)
    return () => window.removeEventListener('keydown', onMemoShortcuts)
  }, [showSettings, showReturn, recordTool, navigationBusy, section, selected, readingMode, filtered, typewriterMode, sidePaneOpen, sidePanePath, activeFolder, allFolders, folderSidebarCollapsed])

  const openMemoContextMenu = (event: React.MouseEvent<HTMLButtonElement>, path: string) => {
    event.preventDefault()
    if (memos.some((memo) => memo.path === path && conflictFor(memo))) return
    contextMenuOriginRef.current = event.currentTarget
    setMemoContextMenu({
      path,
      x: Math.max(8, Math.min(event.clientX, window.innerWidth - 176)),
      y: Math.max(8, Math.min(event.clientY, window.innerHeight - 48)),
    })
  }

  const reviewConflict = async (recordId: string) => {
    flushMarkdown()
    await saveQueue.current
    try {
      const pending = await getMemoConflicts()
      setConflicts(pending)
      const conflict = pending.find((item) => item.recordId === recordId)
      if (conflict) setReviewingConflict(conflict)
      else flash('此冲突已处理，请重新查看记录')
    } catch (error) { flash(error instanceof Error ? error.message : '冲突读取失败') }
  }

  const finishConflict = async (source: string, body: string) => {
    if (!reviewingConflict) return
    const memo = await resolveMemoConflict(reviewingConflict, source, body)
    setReviewingConflict(null)
    setSelectedPath(memo.path)
    try {
      const [entries, pending] = await Promise.all([getSavedMemos(), getMemoConflicts()])
      setMemos(entries); setConflicts(pending)
    } catch {
      flash('冲突已保存，但列表刷新失败，请重新打开主界面')
      return
    }
    try {
      const settings = await getSettings()
      const written = await invoke('save_local_memo', { dir: settings.localMemosDir, filename: memo.path,
        content: formatMemo(memo, new Date(memo.savedAt)), record: memo })
      flash(written ? '冲突已处理，等待下次同步' : '冲突已处理；Markdown 副本待更新')
    } catch { flash('冲突已处理；本地 Markdown 写入失败，请检查保存目录') }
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
    <div className={`main-interface ${zenMode ? 'is-zen-mode' : ''} ${isWindows ? 'is-windows' : ''}`}>
      <header className="main-topbar" onMouseDown={(event) => {
        if (event.button === 0 && event.target === event.currentTarget) void invoke('start_drag').catch(() => {})
      }}>
        <button type="button" className={`main-settings-trigger ${showSettings ? 'is-selected' : ''}`}
          title="设置" aria-label="设置" aria-pressed={showSettings} disabled={navigationBusy} onClick={() => { if (showSettings) leaveSettings(section); else { setSettingsSection('general'); setRecordTool(null); setShowReturn(false); setShowSettings(true) } }}>
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M10.3 4.3a1.8 1.8 0 0 1 3.4 0 1.8 1.8 0 0 0 2.6 1.1 1.8 1.8 0 0 1 2.4 2.4 1.8 1.8 0 0 0 1.1 2.6 1.8 1.8 0 0 1 0 3.4 1.8 1.8 0 0 0-1.1 2.6 1.8 1.8 0 0 1-2.4 2.4 1.8 1.8 0 0 0-2.6 1.1 1.8 1.8 0 0 1-3.4 0 1.8 1.8 0 0 0-2.6-1.1 1.8 1.8 0 0 1-2.4-2.4 1.8 1.8 0 0 0-1.1-2.6 1.8 1.8 0 0 1 0-3.4 1.8 1.8 0 0 0 1.1-2.6 1.8 1.8 0 0 1 2.4-2.4 1.8 1.8 0 0 0 2.6-1.1Z" />
            <circle cx="12" cy="12" r="3" />
          </svg>
        </button>
        <button type="button" className={`main-return-trigger ${showReturn ? 'is-selected' : ''}`}
          title="Return / 回来" aria-label="打开 Return / 回来" aria-pressed={showReturn} disabled={navigationBusy}
          onClick={() => leaveSettings(showReturn ? section : 'Return')}>
          <span className="main-return-icon" aria-hidden="true" />
        </button>
        <button type="button" className={`main-record-tools-trigger ${recordTool ? 'is-selected' : ''}`}
          title={recordConflictCount ? `记录中心 · ${recordConflictCount} 条同步冲突` : '记录中心'} aria-label="打开记录中心" aria-pressed={!!recordTool} disabled={navigationBusy}
          onClick={() => leaveSettings(recordTool ? section : 'Records')}>
          <span className="main-record-tools-icon" aria-hidden="true" />
          {!!recordConflictCount && <span className="main-record-tools-dot" aria-hidden="true" />}
        </button>
        <SyncStatus conflicts={recordConflictCount} disabled={navigationBusy || (showSettings && settingsDirty)} onOpen={(conflicted) => {
          if (conflicted) { leaveSettings('Records'); setRecordTool('conflicts') }
          else { setSettingsSection('sync'); setRecordTool(null); setShowReturn(false); setShowSettings(true) }
        }} />
        <nav className="main-section-switch" aria-label="主界面模块">
          {(['Memo', 'Todo', 'Plan', '足迹'] as const).map((item) => (
            <button key={item} type="button" disabled={navigationBusy} className={!showSettings && !showReturn && !recordTool && section === item ? 'is-selected' : ''}
              aria-current={!showSettings && !showReturn && !recordTool && section === item ? 'page' : undefined} onClick={() => leaveSettings(item)}><span>{item}</span></button>
          ))}
        </nav>
        {!showSettings && !showReturn && !recordTool && (() => {
          const searchConfig = section === 'Memo'
            ? { value: query, disabled: navigationBusy, label: '搜索 Memo', onChange: (value: string) => { setQuery(value); setSelectedPath(null) } }
            : section === 'Todo'
              ? { value: todoQuery, disabled: navigationBusy, label: '搜索 Todo', onChange: setTodoQuery }
              : section === 'Plan'
                ? { value: planQuery, disabled: false, label: '搜索 Plan', onChange: setPlanQuery }
                : { value: footprintQuery, disabled: false, label: '搜索足迹', onChange: setFootprintQuery }
          const expanded = searchExpanded || searchConfig.value.length > 0
          const expandAndFocusSearch = () => {
            if (searchConfig.disabled) return
            setSearchExpanded(true)
            window.requestAnimationFrame(() => {
              searchInputRef.current?.focus()
            })
          }
          return (
            <div
              className={`main-search ${expanded ? 'is-expanded' : ''}`}
              title={expanded ? undefined : searchConfig.label}
              onMouseDown={(event) => {
                event.stopPropagation()
                if (!expanded) {
                  event.preventDefault()
                  expandAndFocusSearch()
                }
              }}
              onClick={() => {
                if (!expanded) {
                  expandAndFocusSearch()
                } else if (document.activeElement !== searchInputRef.current) {
                  searchInputRef.current?.focus()
                }
              }}
            >
              <button
                type="button"
                className="main-search-icon-btn"
                tabIndex={-1}
                disabled={searchConfig.disabled}
                aria-label={searchConfig.label}
                onMouseDown={(event) => event.preventDefault()}
                onClick={(event) => {
                  event.stopPropagation()
                  expandAndFocusSearch()
                }}
              >
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="m16.5 16.5 4 4"/></svg>
              </button>
              <input
                ref={searchInputRef}
                type="search"
                disabled={searchConfig.disabled}
                value={searchConfig.value}
                onChange={(event) => searchConfig.onChange(event.target.value)}
                onFocus={() => setSearchExpanded(true)}
                onBlur={() => { if (!searchConfig.value) setSearchExpanded(false) }}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' && section === 'Memo' && !docFindOpen && query.trim() && docMatches.length > 0) {
                    if (event.nativeEvent.isComposing || event.keyCode === 229) return
                    event.preventDefault()
                    stepDocMatch(event.shiftKey ? -1 : 1)
                  } else if (event.key === 'Escape') {
                    if (searchConfig.value) searchConfig.onChange('')
                    else {
                      setSearchExpanded(false)
                      searchInputRef.current?.blur()
                    }
                  }
                }}
                placeholder={searchConfig.label}
                aria-label={searchConfig.label}
              />
              {expanded && searchConfig.value && (
                <button
                  type="button"
                  className="main-search-clear"
                  aria-label="清空搜索"
                  disabled={searchConfig.disabled}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={(event) => {
                    event.stopPropagation()
                    searchConfig.onChange('')
                    searchInputRef.current?.focus()
                  }}
                >
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
                    <path d="M6 6l12 12M18 6L6 18" />
                  </svg>
                </button>
              )}
            </div>
          )
        })()}
      </header>

      {pendingSection && <DeleteConfirmation message="设置尚未保存，仍要离开？" detail="取消后可继续编辑并保存；离开将放弃未保存的设置，立即生效的选项会保留。"
        confirmLabel="放弃修改并离开" onCancel={() => setPendingSection(null)} onConfirm={() => {
          if (pendingSection !== 'Return' && pendingSection !== 'Records') setSection(pendingSection)
          setHistoryRecordId(undefined); setRecordTool(pendingSection === 'Records' ? 'search' : null)
          setShowReturn(pendingSection === 'Return'); setTargetTodoId(null); setTargetPlanId(null)
          setPendingSection(null); setSettingsDirty(false); setShowSettings(false)
        }} />}
      {showSettings ? <SettingsInterface key={settingsSection} initialSection={settingsSection} onMessage={flash} onDirtyChange={setSettingsDirty} onBusyChange={setSettingsBusy} /> : showReturn ? <ReturnApp embedded /> : recordTool ? <RecordTools key={recordToolNavigation} initialMode={recordTool} initialRecordId={historyRecordId}
        onClose={() => setRecordTool(null)} onOpenRecord={openSearchRecord} onMessage={flash} onBusyChange={setRecordToolsBusy} /> : section === 'Memo' ? (
        <div className="main-workspace">
          {!folderSidebarCollapsed && (
            <aside className="main-folder-sidebar" aria-label="文件夹导航">
              <div className="main-folder-header">
                <span className="main-folder-heading">文件夹</span>
                <div className="main-folder-header-actions">
                  <button
                    type="button"
                    className="main-folder-icon-btn"
                    disabled={memoBatchBusy}
                    aria-label="新建文件夹"
                    title="新建文件夹"
                    onClick={() => startCreateFolder(null)}
                  >
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                      <path d="M3 6.5A2 2 0 0 1 5 4.5h3.9a2 2 0 0 1 1.48.66l1.24 1.38c.38.42.92.66 1.48.66H19a2 2 0 0 1 2 2v8.3a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6.5Z" />
                      <path d="M12 10.5v5M9.5 13h5" />
                    </svg>
                  </button>
                  <button
                    type="button"
                    className="main-folder-icon-btn"
                    aria-label="收起文件夹栏"
                    title="收起文件夹栏"
                    onClick={toggleFolderSidebar}
                  >
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                      <rect x="3" y="4.5" width="18" height="15" rx="2.5" />
                      <path d="M9 4.5v15" />
                    </svg>
                  </button>
                </div>
              </div>
              <div className="main-folder-list">
                <div
                  className={`main-folder-all-wrap ${activeFolder === '__all__' ? 'is-selected' : ''} ${dragOverRoot ? 'is-drop-target' : ''}`}
                  onDragOver={(e) => {
                    const activeDraggedFolder = draggedFolderRef.current || draggedFolder
                    if (!activeDraggedFolder || !getMemoFolderParent(activeDraggedFolder)) return
                    e.preventDefault()
                    if (e.dataTransfer) e.dataTransfer.dropEffect = 'move'
                    setDragOverFolder(null)
                    setDragOverRoot(true)
                  }}
                  onDragLeave={(e) => {
                    const related = e.relatedTarget as Node | null
                    if (!related || !e.currentTarget.contains(related)) {
                      setDragOverRoot(false)
                    }
                  }}
                  onDrop={(e) => {
                    e.preventDefault()
                    setDragOverRoot(false)
                    const sourceFolder = draggedFolderRef.current || draggedFolder || e.dataTransfer?.getData('application/x-memos-folder')
                    if (!sourceFolder || !getMemoFolderParent(sourceFolder)) return
                    draggedFolderRef.current = null
                    setDraggedFolder(null)
                    void moveFolderToPath(sourceFolder, getMemoFolderBaseName(sourceFolder), '已移至根目录')
                  }}
                >
                  <span className="main-folder-chevron-spacer" aria-hidden="true" />
                  <button
                    type="button"
                    disabled={memoBatchBusy}
                    className={`main-folder-item ${activeFolder === '__all__' ? 'is-selected' : ''}`}
                    aria-current={activeFolder === '__all__' ? 'true' : undefined}
                    onClick={() => selectFolderFilter('__all__')}
                    onContextMenu={(e) => {
                      e.preventDefault()
                      if (memoBatchBusy) return
                      setMemoContextMenu(null)
                      setFolderContextMenu({
                        folder: '__all__',
                        x: Math.max(8, Math.min(e.clientX, window.innerWidth - 196)),
                        y: Math.max(8, Math.min(e.clientY, window.innerHeight - 160)),
                      })
                    }}
                  >
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                      <rect x="3.5" y="4" width="17" height="16" rx="2.5" fill={activeFolder === '__all__' ? 'currentColor' : 'none'} fillOpacity={activeFolder === '__all__' ? 0.12 : 0} />
                      <path d="M7.5 9h9M7.5 13h6" />
                    </svg>
                    <span className="main-folder-name">全部</span>
                    <span className="main-folder-count">{folderCounts.all}</span>
                  </button>
                </div>

                {hasUncategorizedMemos && (
                  <div className={`main-folder-all-wrap ${activeFolder === UNCATEGORIZED_FOLDER ? 'is-selected' : ''}`}>
                    <span className="main-folder-chevron-spacer" aria-hidden="true" />
                    <button
                      type="button"
                      disabled={memoBatchBusy}
                      className={`main-folder-item ${activeFolder === UNCATEGORIZED_FOLDER ? 'is-selected' : ''}`}
                      aria-current={activeFolder === UNCATEGORIZED_FOLDER ? 'true' : undefined}
                      onClick={() => selectFolderFilter(UNCATEGORIZED_FOLDER)}
                    >
                      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                        <path d="M3.5 13 6 5.5h12l2.5 7.5v3.5a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2Z" fill={activeFolder === UNCATEGORIZED_FOLDER ? 'currentColor' : 'none'} fillOpacity={activeFolder === UNCATEGORIZED_FOLDER ? 0.12 : 0} />
                        <path d="M3.5 13H8l1.5 2h5l1.5-2h4.5" />
                      </svg>
                      <span className="main-folder-name">未分类</span>
                      <span className="main-folder-count">{folderCounts.uncategorized}</span>
                    </button>
                  </div>
                )}

                {(visibleFolderNodes.length > 0 || creatingFolder) && <div className="main-folder-divider" role="separator" />}

                {creatingFolder && creatingFolderParent === null && (
                  <div className="main-folder-edit-row" style={{ '--folder-depth': 0 } as React.CSSProperties}>
                    <svg className="main-folder-edit-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                      <path d="M3 6.5A2 2 0 0 1 5 4.5h3.9a2 2 0 0 1 1.48.66l1.24 1.38c.38.42.92.66 1.48.66H19a2 2 0 0 1 2 2v8.3a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6.5Z" fill="currentColor" fillOpacity="0.14" />
                    </svg>
                    <input
                      ref={newFolderInputRef}
                      type="text"
                      aria-label="新文件夹名称"
                      placeholder="新建文件夹"
                      value={newFolderName}
                      onChange={(e) => setNewFolderName(e.target.value)}
                      onBlur={() => { void handleCreateFolder() }}
                      onKeyDown={(e) => {
                        if (e.nativeEvent.isComposing || e.keyCode === 229) return
                        if (e.key === 'Enter') {
                          e.preventDefault()
                          void handleCreateFolder()
                        } else if (e.key === 'Escape') {
                          e.preventDefault()
                          setCreatingFolder(false)
                          setCreatingFolderParent(null)
                          setNewFolderName('')
                        }
                      }}
                    />
                    <button
                      type="button"
                      className="main-folder-edit-confirm"
                      aria-label="确认新建文件夹"
                      title="确认新建文件夹"
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => { void handleCreateFolder() }}
                    >
                      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                        <polyline points="20 6 9 17 4 12" />
                      </svg>
                    </button>
                  </div>
                )}

                {visibleFolderNodes.length ? visibleFolderNodes.map((node) => {
                  const folder = node.path
                  const dropMode = dragOverFolder?.folder === folder ? dragOverFolder.mode : null
                  return (
                    <Fragment key={folder}>
                      <div
                        data-folder-name={folder}
                        data-folder-depth={node.depth}
                        style={{ '--folder-depth': Math.min(node.depth, 4) } as React.CSSProperties}
                        draggable={!memoBatchBusy && renamingFolder !== folder}
                        className={`main-folder-row-wrap ${activeFolder === folder ? 'is-selected' : ''} ${dropMode === 'inside' ? 'is-drop-target' : dropMode === 'before' ? 'is-drop-before' : dropMode === 'after' ? 'is-drop-after' : ''} ${draggedFolder === folder ? 'is-dragging' : ''}`}
                        onDragStart={(e) => {
                          if (memoBatchBusy || renamingFolder === folder) return
                          setFolderContextMenu(null)
                          draggedFolderRef.current = folder
                          setDraggedFolder(folder)
                          e.dataTransfer?.setData('application/x-memos-folder', folder)
                          if (e.dataTransfer) e.dataTransfer.effectAllowed = 'move'
                        }}
                        onDragEnd={() => {
                          draggedFolderRef.current = null
                          setDraggedFolder(null)
                          setDragOverFolder(null)
                          setDragOverRoot(false)
                        }}
                        onDragOver={(e) => {
                          const activeDraggedFolder = draggedFolderRef.current || draggedFolder
                          if (activeDraggedFolder) {
                            const nextMode = computeFolderDropMode(e, activeDraggedFolder, folder)
                            if (nextMode) {
                              e.preventDefault()
                              if (e.dataTransfer) e.dataTransfer.dropEffect = 'move'
                              setDragOverRoot(false)
                              setDragOverFolder({ folder, mode: nextMode })
                            }
                            return
                          }
                          if (!draggedMemoPath) return
                          e.preventDefault()
                          setDragOverFolder({ folder, mode: 'inside' })
                        }}
                        onDragLeave={(e) => {
                          const related = e.relatedTarget as Node | null
                          if (!related || !e.currentTarget.contains(related)) {
                            if (dragOverFolder?.folder === folder) setDragOverFolder(null)
                          }
                        }}
                        onDrop={(e) => {
                          e.preventDefault()
                          const currentDropMode = dragOverFolder?.folder === folder ? dragOverFolder.mode : null
                          setDragOverFolder(null)
                          setDragOverRoot(false)
                          const sourceFolder = draggedFolderRef.current || draggedFolder || e.dataTransfer?.getData('application/x-memos-folder')
                          if (sourceFolder) {
                            draggedFolderRef.current = null
                            setDraggedFolder(null)
                            const resolvedMode = currentDropMode || computeFolderDropMode(e, sourceFolder, folder)
                            if (resolvedMode) handleDropFolderOnTarget(sourceFolder, folder, resolvedMode)
                            return
                          }
                          const batch = draggedMemoBatchRef.current
                          draggedMemoBatchRef.current = null
                          const path = draggedMemoPath || e.dataTransfer?.getData('text/plain')
                          setDraggedMemoPath(null)
                          if (batch && batch.length > 0) {
                            void moveBatchMemos(batch, folder)
                            return
                          }
                          const target = memos.find((m) => m.path === path)
                          if (target) moveMemoToFolder(target, folder)
                        }}
                      >
                        {renamingFolder === folder ? (
                          <div className="main-folder-edit-row is-inline-rename">
                            <svg className="main-folder-edit-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                              <path d="M3 6.5A2 2 0 0 1 5 4.5h3.9a2 2 0 0 1 1.48.66l1.24 1.38c.38.42.92.66 1.48.66H19a2 2 0 0 1 2 2v8.3a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6.5Z" fill="currentColor" fillOpacity="0.14" />
                            </svg>
                            <input
                              ref={renameFolderInputRef}
                              type="text"
                              aria-label={`重命名文件夹 ${folder} 输入框`}
                              value={renameFolderValue}
                              onChange={(e) => setRenameFolderValue(e.target.value)}
                              onBlur={() => { void handleRenameFolder(folder) }}
                              onKeyDown={(e) => {
                                if (e.nativeEvent.isComposing || e.keyCode === 229) return
                                if (e.key === 'Enter') {
                                  e.preventDefault()
                                  void handleRenameFolder(folder)
                                } else if (e.key === 'Escape') {
                                  e.preventDefault()
                                  setRenamingFolder(null)
                                  setRenameFolderValue('')
                                }
                              }}
                            />
                          </div>
                        ) : (
                          <>
                            {node.hasChildren ? (
                              <button
                                type="button"
                                className="main-folder-chevron-btn"
                                disabled={memoBatchBusy}
                                aria-expanded={node.isExpanded}
                                aria-label={node.isExpanded ? `收起文件夹 ${node.baseName}` : `展开文件夹 ${node.baseName}`}
                                onClick={(e) => {
                                  e.stopPropagation()
                                  toggleFolderExpanded(folder)
                                }}
                              >
                                <ChevronIcon direction={node.isExpanded ? 'down' : 'right'} />
                              </button>
                            ) : (
                              <span className="main-folder-chevron-spacer" aria-hidden="true" />
                            )}
                            <button
                              type="button"
                              disabled={memoBatchBusy}
                              title={folder}
                              className={`main-folder-item ${activeFolder === folder ? 'is-selected' : ''}`}
                              onClick={() => selectFolderFilter(folder)}
                              onKeyDown={(e) => {
                                if (e.key === 'ArrowRight' && node.hasChildren && !node.isExpanded) {
                                  e.preventDefault()
                                  toggleFolderExpanded(folder)
                                } else if (e.key === 'ArrowLeft') {
                                  if (node.hasChildren && node.isExpanded) {
                                    e.preventDefault()
                                    toggleFolderExpanded(folder)
                                  } else if (node.parent) {
                                    e.preventDefault()
                                    flushMarkdown()
                                    setActiveFolder(node.parent)
                                    setSelectedPath(null)
                                  }
                                }
                              }}
                              onDoubleClick={() => startRenameFolder(folder)}
                              onContextMenu={(e) => {
                                e.preventDefault()
                                if (memoBatchBusy) return
                                setMemoContextMenu(null)
                                setFolderContextMenu({
                                  folder,
                                  x: Math.max(8, Math.min(e.clientX, window.innerWidth - 196)),
                                  y: Math.max(8, Math.min(e.clientY, window.innerHeight - 220)),
                                })
                              }}
                            >
                              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                                <path
                                  d="M3 6.5A2 2 0 0 1 5 4.5h3.9a2 2 0 0 1 1.48.66l1.24 1.38c.38.42.92.66 1.48.66H19a2 2 0 0 1 2 2v8.3a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6.5Z"
                                  fill={activeFolder === folder ? 'currentColor' : 'none'}
                                  fillOpacity={activeFolder === folder ? 0.14 : 0}
                                />
                              </svg>
                              <span className="main-folder-name">{node.baseName}</span>
                              <span className="main-folder-count">{folderCounts.byFolder.get(folder) || 0}</span>
                            </button>
                          </>
                        )}
                      </div>
                      {creatingFolder && creatingFolderParent === folder && (
                        <div
                          className="main-folder-edit-row is-nested-create"
                          style={{ '--folder-depth': Math.min(node.depth + 1, 4) } as React.CSSProperties}
                        >
                          <svg className="main-folder-edit-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                            <path d="M3 6.5A2 2 0 0 1 5 4.5h3.9a2 2 0 0 1 1.48.66l1.24 1.38c.38.42.92.66 1.48.66H19a2 2 0 0 1 2 2v8.3a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6.5Z" fill="currentColor" fillOpacity="0.14" />
                          </svg>
                          <input
                            ref={newFolderInputRef}
                            type="text"
                            aria-label="新文件夹名称"
                            placeholder="新建子文件夹"
                            value={newFolderName}
                            onChange={(e) => setNewFolderName(e.target.value)}
                            onBlur={() => { void handleCreateFolder() }}
                            onKeyDown={(e) => {
                              if (e.nativeEvent.isComposing || e.keyCode === 229) return
                              if (e.key === 'Enter') {
                                e.preventDefault()
                                void handleCreateFolder()
                              } else if (e.key === 'Escape') {
                                e.preventDefault()
                                setCreatingFolder(false)
                                setCreatingFolderParent(null)
                                setNewFolderName('')
                              }
                            }}
                          />
                          <button
                            type="button"
                            className="main-folder-edit-confirm"
                            aria-label="确认新建文件夹"
                            title="确认新建文件夹"
                            onMouseDown={(e) => e.preventDefault()}
                            onClick={() => { void handleCreateFolder() }}
                          >
                            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                              <polyline points="20 6 9 17 4 12" />
                            </svg>
                          </button>
                        </div>
                      )}
                    </Fragment>
                  )
                }) : !creatingFolder && (
                  <p className="main-folder-empty">点击上方图标新建文件夹，或将 Memo 拖入分类</p>
                )}
              </div>
              {folderDateFilterEnabled && (
                <section className="main-folder-date-section" aria-label="按日期筛选">
                  <div className="main-folder-date-row" role="group" aria-label="快捷日期筛选">
                    {MEMO_DATE_PRESETS.map((preset) => {
                      const isActive = dateFilter?.kind === preset.kind
                      return (
                        <button
                          key={preset.kind}
                          type="button"
                          disabled={memoBatchBusy}
                          aria-pressed={isActive}
                          className={`main-folder-date-preset ${isActive ? 'is-selected' : ''}`}
                          onClick={() => toggleDateFilterPreset(preset.kind)}
                        >
                          {preset.label}
                        </button>
                      )
                    })}
                    <DatePicker
                      label="筛选具体日期"
                      value={dateFilter?.kind === 'date' ? dateFilter.value : undefined}
                      onChange={(next) => selectDateFilter(next ? { kind: 'date', value: next } : null)}
                      clearable
                      iconOnly
                      placement="above"
                      disabled={memoBatchBusy}
                      className={`main-folder-date-picker ${dateFilter?.kind === 'date' ? 'is-active' : ''}`}
                    />
                  </div>
                </section>
              )}
            </aside>
          )}
          <aside ref={sidebarRef} className="main-sidebar" style={{ width: sidebarWidth }}>
            <div className="main-sidebar-controls">
              {selectingMemos ? (
                <div className="main-batch-header" aria-label="Memo 多选状态">
                  <span className="main-batch-count" role="status">已选 {selectedMemoPaths.size} 条</span>
                  <div className="main-batch-header-actions">
                    <button
                      type="button"
                      className="main-batch-link-btn"
                      disabled={memoBatchBusy || !selectableFiltered.length}
                      onClick={toggleSelectAllFiltered}
                    >
                      {allFilteredSelected ? '取消全选' : '全选'}
                    </button>
                    <button
                      type="button"
                      className="main-batch-done-btn"
                      disabled={memoBatchBusy}
                      onClick={exitMemoSelection}
                    >
                      完成
                    </button>
                  </div>
                </div>
              ) : (
                <>
                  <div className="main-sidebar-top-row">
                    <button
                      className="main-create-button"
                      type="button"
                      disabled={memoBatchBusy || needsFirstFolder}
                      title={`新增 (${kbd('⌘N')})`}
                      onClick={createMemo}
                    >
                      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                        <path d="M11 4H6a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-5" />
                        <path d="M18.38 3.62a1.8 1.8 0 0 1 2.54 2.54L12.5 14.58l-3.5.92.92-3.5 8.46-8.38Z" />
                      </svg>
                      <span>新增</span>
                    </button>
                    <button
                      type="button"
                      className={`main-import-url-btn ${importingUrlOpen || importingUrlBusy ? 'is-active' : ''}`}
                      disabled={memoBatchBusy || importingUrlBusy || !activeFolderPath}
                      aria-label="从链接导入 Markdown"
                      title={!activeFolderPath ? '请先在左侧选择一个文件夹后再导入' : '从链接导入 Markdown（支持飞书文档与网页，含图片）'}
                      onClick={() => {
                        setImportingUrlOpen((prev) => {
                          const next = !prev
                          if (next) {
                            window.requestAnimationFrame(() => importUrlInputRef.current?.focus())
                          }
                          return next
                        })
                      }}
                    >
                      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                        <path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71" />
                        <path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71" />
                      </svg>
                    </button>
                  </div>
                  {importingUrlOpen && (
                    <div className="main-import-url-row">
                      <input
                        ref={importUrlInputRef}
                        type="url"
                        disabled={importingUrlBusy}
                        aria-label="导入文档链接输入框"
                        placeholder="粘贴飞书文档或网页链接，回车导入…"
                        value={importUrlValue}
                        onChange={(e) => setImportUrlValue(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.nativeEvent.isComposing || e.keyCode === 229) return
                          if (e.key === 'Enter') {
                            e.preventDefault()
                            void handleImportUrl()
                          } else if (e.key === 'Escape') {
                            e.preventDefault()
                            setImportingUrlOpen(false)
                            setImportUrlValue('')
                          }
                        }}
                      />
                      <button
                        type="button"
                        className="main-folder-edit-confirm"
                        disabled={importingUrlBusy || !importUrlValue.trim()}
                        aria-label="确认从链接导入"
                        title="开始导入"
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={() => { void handleImportUrl() }}
                      >
                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                          <polyline points="20 6 9 17 4 12" />
                        </svg>
                      </button>
                    </div>
                  )}
                  <div className="main-memo-sort-bar">
                    <ChoicePicker
                      label="Memo 排序方式"
                      value={`${sortPref.field}-${sortPref.direction}` as MemoSortCombinedKey}
                      options={MEMO_SORT_OPTIONS}
                      onChange={(val) => {
                        const [field, direction] = val.split('-') as [MemoSortField, MemoSortDirection]
                        void updateSortPreference({ field, direction })
                      }}
                    />
                  </div>
                  {dateFilter && (
                    <div className="main-date-filter-bar" role="status" aria-label="当前日期筛选">
                      <span className="main-date-filter-chip">
                        <span className="main-date-filter-chip-text">{dateFilterFieldLabel}：{dateFilterLabel}</span>
                        <button
                          type="button"
                          className="main-date-filter-chip-clear"
                          disabled={memoBatchBusy}
                          aria-label="清除当前日期筛选"
                          title="清除日期筛选"
                          onClick={() => selectDateFilter(null)}
                        >
                          <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" aria-hidden="true">
                            <path d="M4.5 4.5l7 7M11.5 4.5l-7 7" />
                          </svg>
                        </button>
                      </span>
                    </div>
                  )}
                </>
              )}
            </div>
            <div className="main-memo-list">
              {conflicts.length > 0 && <button type="button" className="memo-conflict-notice"
                onClick={() => { void reviewConflict(conflicts[0].recordId) }}>有 {conflicts.length} 条 Memo 冲突待处理</button>}
              {filtered.length ? filtered.map((memo, index) => {
                const isFirstPinned = memo.pinned && (index === 0 || !filtered[index - 1].pinned)
                const displayTime = sortPref.field === 'updatedAt' ? (memo.updatedAt || memo.savedAt) : memo.savedAt
                const key = memoSelectKey(memo)
                const isConflicted = Boolean(conflictFor(memo))
                const isChecked = selectingMemos && selectedMemoPaths.has(key)
                const isRowActive = selectingMemos ? isChecked : selected?.path === memo.path
                const isSidePaneRow = !selectingMemos && sidePaneOpen && sidePanePath === memo.path
                const searchNeedle = query.trim()
                const rowTitle = memoTitle(memo.body)
                const rowMatchCount = searchNeedle ? findTextMatches(memo.body, searchNeedle).length : 0
                const rowSnippet = searchNeedle ? extractSearchSnippet(memoDetail(memo.body), searchNeedle) : null
                const rowFolderLabel = memo.folder ? normalizeMemoFolderName(memo.folder).split('/').join(' / ') : ''
                return <div key={key}>
                  {isFirstPinned && <div className="main-day-label">置顶</div>}
                  <div className={`main-memo-select-row ${selectingMemos ? 'is-selecting' : ''} ${isChecked ? 'is-checked' : ''}`}>
                    {selectingMemos && (
                      <input
                        type="checkbox"
                        className="batch-checkbox"
                        aria-label={`选择 Memo：${rowTitle}`}
                        checked={isChecked}
                        disabled={memoBatchBusy || isConflicted}
                        onClick={(event) => event.stopPropagation()}
                        onChange={() => selectMemo(memo)}
                      />
                    )}
                    <button
                      type="button"
                      disabled={memoBatchBusy || (selectingMemos && isConflicted)}
                      draggable={!memoBatchBusy && !isConflicted}
                      data-memo-path={memo.path}
                      aria-pressed={selectingMemos ? isChecked : undefined}
                      className={`main-memo-row ${isRowActive ? 'is-selected' : ''} ${isSidePaneRow ? 'is-side-pane' : ''} ${memoContextMenu?.path === memo.path ? 'has-context-menu' : ''}`}
                      onDragStart={(e) => {
                        if (selectingMemos && selectedMemoPaths.has(key)) {
                          draggedMemoBatchRef.current = [...selectedMemoPaths.values()]
                        } else {
                          draggedMemoBatchRef.current = null
                        }
                        setDraggedMemoPath(memo.path)
                        e.dataTransfer?.setData('text/plain', memo.path)
                      }}
                      onDragEnd={() => {
                        draggedMemoBatchRef.current = null
                        setDraggedMemoPath(null)
                        setDragOverFolder(null)
                      }}
                      onClick={(event) => handleMemoRowClick(event, memo)}
                      onDoubleClick={() => { if (!selectingMemos) startRenameMemo(memo) }}
                      onContextMenu={(event) => { if (!selectingMemos) openMemoContextMenu(event, memo.path) }}
                    >
                      <strong>{isConflicted ? '待处理冲突 · ' : ''}{memo.pinned ? '置顶 · ' : ''}{renderSearchHighlight(rowTitle, searchNeedle)}</strong>
                      {rowSnippet && (
                        <p className="main-memo-row-snippet">{renderSearchHighlight(rowSnippet, searchNeedle)}</p>
                      )}
                      <div className="main-memo-row-sub">
                        <time>{dateLabel(displayTime)}</time>
                        {isSidePaneRow && (
                          <span className="main-memo-side-badge">右侧</span>
                        )}
                        {searchNeedle && rowMatchCount > 0 && (
                          <span className="main-memo-match-count">{rowMatchCount} 处</span>
                        )}
                        {searchNeedle && rowFolderLabel && (
                          <span className="main-memo-row-folder">{renderSearchHighlight(rowFolderLabel, searchNeedle)}</span>
                        )}
                      </div>
                    </button>
                  </div>
                </div>
              }) : <div className="main-list-empty">
                <p>
                  {query
                    ? '没有找到符合条件的 Memo'
                    : dateFilter
                      ? `当前日期筛选（${dateFilterLabel}）下没有 Memo`
                      : activeFolderPath && (folderCounts.subtreeByFolder.get(activeFolderPath) || 0) > 0
                        ? '该文件夹暂无直接 Memo，可展开左侧子文件夹查看或点击上方新增'
                        : '还没有 Memo，点击上方按钮开始记录'}
                </p>
                {dateFilter && (
                  <button
                    type="button"
                    className="main-list-empty-action"
                    disabled={memoBatchBusy}
                    onClick={() => selectDateFilter(null)}
                  >
                    清除日期筛选
                  </button>
                )}
              </div>}
            </div>
          </aside>
          <div className="main-sidebar-resize" role="separator" aria-label="调整侧边栏宽度" aria-orientation="vertical" tabIndex={0}
            onMouseDown={startSidebarResize} onKeyDown={resizeSidebarWithKey} />

          <main
            className={`main-reading-pane ${activePreviewRef || sidePaneOpen ? 'has-side-pane' : ''} ${wideReading ? 'is-wide-reading' : ''}`}
            style={{
              '--memo-font-family': resolveMemoFontStack(typography.fontFamily),
              '--memo-font-size': `${typography.fontSize}px`,
            } as React.CSSProperties}
          >
            {!!markdownRetries.length && <div className="batch-toolbar" role="status"><span>{markdownRetries.length} 个 Markdown 副本待写入</span><button type="button" disabled={memoBatchBusy} onClick={() => { void runMemoBatch(async () => {
              const current = await getSavedMemos(); const paths = new Set(markdownRetries.map((memo) => memo.path))
              setMarkdownRetries((pending) => pending.filter((memo) => current.some((entry) => entry.path === memo.path)))
              const count = await writeBatchMarkdown(current.filter((memo) => paths.has(memo.path)))
              flash(count ? '仍有副本写入失败，请检查目录后重试' : 'Markdown 副本已更新')
            }) }}>重试副本写入</button></div>}
            {selectingMemos ? (
              <div className="main-batch-panel" role="region" aria-label="Memo 批量操作">
                <div className="main-batch-panel-inner">
                  <div className="main-batch-panel-head">
                    <h2>{selectedMemoPaths.size ? `已选择 ${selectedMemoPaths.size} 条 Memo` : '选择左侧 Memo 开始整理'}</h2>
                    <p>
                      {selectedMemoPaths.size
                        ? '可直接拖动已选条目到左侧文件夹，或在下方批量处理；按 Esc 退出多选。'
                        : `点击左侧列表勾选条目，支持 Shift 区间连选与 ${kbd('⌘A')} 全选；按 Esc 退出多选。`}
                    </p>
                    {selectedMemoPaths.size > 0 && (
                      <div className="main-batch-selection-chips" aria-label="已选 Memo 预览">
                        {[...selectedMemoPaths.values()].slice(0, 4).map((memo) => (
                          <span key={memoSelectKey(memo)} className="main-batch-chip">{memoTitle(memo.body)}</span>
                        ))}
                        {selectedMemoPaths.size > 4 && (
                          <span className="main-batch-chip is-more">等 {selectedMemoPaths.size} 条</span>
                        )}
                      </div>
                    )}
                  </div>

                  <div className="main-batch-section">
                    <div className="main-batch-section-label">移动到文件夹</div>
                    <div className="main-batch-action-row">
                      <ChoicePicker
                        label="目标文件夹"
                        value={batchMoveFolder}
                        options={batchFolderOptions}
                        disabled={memoBatchBusy || !selectedMemoPaths.size}
                        placeholder="选择目标文件夹"
                        onChange={setBatchMoveFolder}
                      />
                      <button
                        type="button"
                        className="main-batch-primary-btn"
                        disabled={memoBatchBusy || !selectedMemoPaths.size || !batchMoveFolder}
                        onClick={() => {
                          void moveBatchMemos(
                            [...selectedMemoPaths.values()],
                            batchMoveFolder === '__unfiled__' ? undefined : batchMoveFolder,
                          )
                        }}
                      >
                        移动
                      </button>
                    </div>
                  </div>

                  <div className="main-batch-section">
                    <div className="main-batch-section-label">批量添加标签</div>
                    <div className="main-batch-action-row">
                      <input
                        type="text"
                        aria-label="批量添加标签"
                        placeholder="标签，以逗号分隔"
                        value={batchTags}
                        disabled={memoBatchBusy}
                        onChange={(event) => setBatchTags(event.target.value)}
                        onKeyDown={(event) => {
                          if (event.nativeEvent.isComposing || event.keyCode === 229) return
                          if (event.key === 'Enter' && selectedMemoPaths.size && batchTags.trim() && !memoBatchBusy) {
                            event.preventDefault()
                            void tagSelectedMemos()
                          }
                        }}
                      />
                      <button
                        type="button"
                        className="main-batch-secondary-btn"
                        disabled={memoBatchBusy || !selectedMemoPaths.size || !batchTags.trim()}
                        onClick={() => { void tagSelectedMemos() }}
                      >
                        添加标签
                      </button>
                    </div>
                  </div>

                  <div className="main-batch-section">
                    <div className="main-batch-section-label">导出 Markdown（按子文件夹与标题命名）</div>
                    <div className="main-batch-action-row">
                      {usesNativeRecordStore() && (
                        <input
                          type="text"
                          aria-label="Memo 导出目录"
                          placeholder="导出目录完整路径"
                          value={exportDirectory}
                          disabled={memoBatchBusy}
                          onChange={(event) => setExportDirectory(event.target.value)}
                        />
                      )}
                      <button
                        type="button"
                        className="main-batch-secondary-btn"
                        disabled={memoBatchBusy || !selectedMemoPaths.size || (usesNativeRecordStore() && !exportDirectory.trim())}
                        onClick={() => { void exportSelectedMemos() }}
                      >
                        导出 Markdown
                      </button>
                    </div>
                  </div>

                  <div className="main-batch-section is-danger">
                    <div className="main-batch-danger-row">
                      <div>
                        <div className="main-batch-section-label">删除所选 Memo</div>
                        <p className="main-batch-danger-hint">会同时移除记录与对应本地 Markdown 副本。</p>
                      </div>
                      <button
                        type="button"
                        className="main-batch-danger-btn"
                        disabled={memoBatchBusy || !selectedMemoPaths.size}
                        onClick={() => setConfirmingBatchDelete(true)}
                      >
                        删除所选 ({selectedMemoPaths.size})
                      </button>
                    </div>
                  </div>
                </div>
              </div>
            ) : selected ? <>
              {zenMode && (
                <div className="main-zen-bar">
                  <span className="main-zen-hint">专注模式 · 按 Esc 或 {kbd('⌘⇧F')} 退出</span>
                  <button
                    type="button"
                    className="main-zen-exit-btn"
                    aria-label="退出专注模式"
                    onClick={() => setZenMode(false)}
                  >
                    退出专注
                  </button>
                </div>
              )}
              <div className="main-reading-toolbar">
                <div className="main-reading-meta">
                  <input
                    ref={titleRef}
                    className="main-edit-title"
                    aria-label="Memo 标题"
                    readOnly={!!selectedConflict || memoBatchBusy}
                    placeholder="无标题 Memo"
                    value={editableTitle(selected.body)}
                    onChange={(event) => editMemo(selected, editMemoTitle(selected.body, event.target.value))}
                    onKeyDown={(event) => {
                      if (event.nativeEvent.isComposing || event.keyCode === 229) return
                      if (event.key === 'Enter') {
                        event.preventDefault()
                        flushMarkdown()
                        event.currentTarget.blur()
                      }
                    }}
                  />
                </div>
                <div className="main-reading-tools" role="group" aria-label="阅读与整理工具">
                  <button
                    type="button"
                    className={`main-reading-tool-button is-icon ${!folderSidebarCollapsed ? 'is-active' : ''}`}
                    aria-label={folderSidebarCollapsed ? '展开文件夹栏' : '收起文件夹栏'}
                    title={folderSidebarCollapsed ? '展开文件夹栏' : '收起文件夹栏'}
                    aria-pressed={!folderSidebarCollapsed}
                    onClick={toggleFolderSidebar}
                  >
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                      <rect x="3" y="4.5" width="18" height="15" rx="2.5" />
                      <path d="M9 4.5v15" />
                    </svg>
                  </button>
                  <div className="main-reading-mode-switch" role="group" aria-label="阅读与编辑模式">
                    <button
                      type="button"
                      disabled={memoBatchBusy}
                      aria-label={readingMode === 'preview' ? '预览' : '编辑'}
                      title={readingMode === 'preview' ? '当前：预览模式（点击切换为编辑）' : '当前：编辑模式（点击切换为预览）'}
                      aria-pressed={readingMode === 'edit' || readingMode === 'preview'}
                      onClick={() => switchReadingMode(readingMode === 'edit' ? 'preview' : 'edit')}
                    >
                      {readingMode === 'preview' ? (
                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                          <path d="M2 12s3.5-6.5 10-6.5S22 12 22 12s-3.5 6.5-10 6.5S2 12 2 12Z" />
                          <circle cx="12" cy="12" r="3" />
                        </svg>
                      ) : (
                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                          <path d="M12 20h9" />
                          <path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z" />
                        </svg>
                      )}
                    </button>
                  </div>
                  <button
                    type="button"
                    className={`main-reading-tool-button is-icon ${sidePaneOpen ? 'is-active' : ''}`}
                    disabled={memoBatchBusy}
                    aria-label={sidePaneOpen ? '关闭右侧分屏' : '在右侧并排打开文章'}
                    title={sidePaneOpen ? '关闭右侧分屏' : `在右侧并排打开或新建文章（${kbd('⇧⌘N')} 直接新建）`}
                    aria-pressed={sidePaneOpen}
                    onClick={() => {
                      if (sidePaneOpen) {
                        closeSidePane()
                      } else {
                        prepareOpenSidePane()
                      }
                    }}
                  >
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                      <rect x="3" y="4.5" width="18" height="15" rx="2.5" />
                      <path d="M12.5 4.5v15" />
                      <path d="M16.5 10.2v3.6" />
                      <path d="M14.7 12h3.6" />
                    </svg>
                  </button>
                  <div className="main-tools-menu-wrap">
                    <button
                      ref={toolsMenuBtnRef}
                      type="button"
                      className={`main-reading-tool-button is-icon ${showToolsMenu ? 'is-active' : ''}`}
                      disabled={memoBatchBusy}
                      aria-pressed={showToolsMenu}
                      aria-haspopup="menu"
                      aria-label="更多写作工具"
                      title="更多写作工具"
                      onClick={() => setShowToolsMenu((v) => !v)}
                    >
                      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                        <circle cx="12" cy="12" r="1.5" fill="currentColor"/>
                        <circle cx="19" cy="12" r="1.5" fill="currentColor"/>
                        <circle cx="5" cy="12" r="1.5" fill="currentColor"/>
                      </svg>
                    </button>
                    {showToolsMenu && (
                      <div
                        ref={toolsMenuRef}
                        className="main-tools-menu"
                        role="menu"
                        aria-label="更多写作工具菜单"
                        onMouseOver={(event) => {
                          if (!templateSubmenuOpen) return
                          const target = event.target as HTMLElement | null
                          if (target?.closest('.main-tools-submenu-wrap')) return
                          if (target?.closest('button[role="menuitem"]')) {
                            scheduleTemplateSubmenuClose()
                          }
                        }}
                        onKeyDown={(event) => {
                          if (templateSubmenuRef.current?.contains(event.target as Node)) return
                          if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
                            const items = [...(toolsMenuRef.current?.querySelectorAll<HTMLButtonElement>(':scope > button[role="menuitem"]:not(:disabled), :scope > .main-tools-submenu-wrap > button[role="menuitem"]:not(:disabled)') || [])]
                            if (!items.length) return
                            event.preventDefault()
                            const idx = items.indexOf(document.activeElement as HTMLButtonElement)
                            const nextIdx = event.key === 'ArrowDown'
                              ? (idx + 1) % items.length
                              : (idx <= 0 ? items.length - 1 : idx - 1)
                            items[nextIdx]?.focus()
                          }
                        }}
                      >
                        <button
                          type="button"
                          role="menuitem"
                          className={`main-tools-menu-item ${readingMode === 'split' ? 'is-active' : ''}`}
                          aria-label="双栏预览"
                          aria-pressed={readingMode === 'split'}
                          onClick={() => {
                            setShowToolsMenu(false)
                            switchReadingMode(readingMode === 'split' ? 'edit' : 'split')
                          }}
                        >
                          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                            <rect x="3" y="4.5" width="18" height="15" rx="2.5" />
                            <line x1="12" y1="4.5" x2="12" y2="19.5" />
                          </svg>
                          <span className="tools-menu-label">{readingMode === 'split' ? '退出双栏' : '双栏预览'}</span>
                          <kbd className="tools-menu-kbd">{kbd('⌘2')}</kbd>
                        </button>
                        <button
                          type="button"
                          role="menuitem"
                          className={`main-tools-menu-item ${wideReading ? 'is-active' : ''}`}
                          aria-label="宽屏阅读"
                          aria-pressed={wideReading}
                          onClick={() => {
                            setShowToolsMenu(false)
                            toggleWideReading()
                          }}
                        >
                          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                            <polyline points="16 8 20 12 16 16" />
                            <polyline points="8 8 4 12 8 16" />
                            <line x1="4" y1="12" x2="20" y2="12" />
                          </svg>
                          <span className="tools-menu-label">{wideReading ? '退出宽屏' : '宽屏阅读'}</span>
                        </button>
                        <button
                          type="button"
                          role="menuitem"
                          className="main-tools-menu-item"
                          aria-label="专注写作模式"
                          onClick={() => {
                            setShowToolsMenu(false)
                            setZenMode(true)
                          }}
                        >
                          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                            <polyline points="15 3 21 3 21 9"/>
                            <polyline points="9 21 3 21 3 15"/>
                            <line x1="21" y1="3" x2="14" y2="10"/>
                            <line x1="3" y1="21" x2="10" y2="14"/>
                          </svg>
                          <span className="tools-menu-label">专注写作模式</span>
                          <kbd className="tools-menu-kbd">{kbd('⌘⇧F')}</kbd>
                        </button>

                        <div className="main-tools-menu-divider" role="separator" />

                        <button
                          type="button"
                          role="menuitem"
                          className="main-tools-menu-item"
                          aria-label="文内查找与替换"
                          onClick={() => {
                            setShowToolsMenu(false)
                            setDocFindOpen(true)
                            window.requestAnimationFrame(() => docFindInputRef.current?.focus())
                          }}
                        >
                          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                            <circle cx="11" cy="11" r="7"/><path d="m16.5 16.5 4 4"/>
                          </svg>
                          <span className="tools-menu-label">文内查找与替换</span>
                          <kbd className="tools-menu-kbd">{kbd('⌘F')}</kbd>
                        </button>
                        <button
                          type="button"
                          role="menuitem"
                          className="main-tools-menu-item"
                          aria-label="一键排版"
                          disabled={!!selectedConflict}
                          onClick={() => {
                            setShowToolsMenu(false)
                            handleFormatChinese()
                          }}
                        >
                          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                            <path d="M4 7V4h16v3M9 20h6M12 4v16"/>
                          </svg>
                          <span className="tools-menu-label">一键中文排版</span>
                        </button>
                        <button
                          type="button"
                          role="menuitem"
                          className="main-tools-menu-item"
                          aria-label="插入图片"
                          disabled={!!selectedConflict || insertingImage}
                          onClick={() => {
                            setShowToolsMenu(false)
                            imageInputRef.current?.click()
                          }}
                        >
                          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                            <rect x="3" y="3" width="18" height="18" rx="2" ry="2"/>
                            <circle cx="8.5" cy="8.5" r="1.5"/>
                            <polyline points="21 15 16 10 5 21"/>
                          </svg>
                          <span className="tools-menu-label">{insertingImage ? '插入中…' : '插入本地图片'}</span>
                        </button>
                        <div
                          className="main-tools-submenu-wrap"
                          onMouseEnter={() => {
                            if (selectedConflict) return
                            cancelTemplateSubmenuClose()
                            setTemplateSubmenuOpen(true)
                          }}
                          onMouseLeave={scheduleTemplateSubmenuClose}
                        >
                          <button
                            ref={templateTriggerRef}
                            type="button"
                            role="menuitem"
                            aria-haspopup="menu"
                            aria-expanded={templateSubmenuOpen}
                            aria-label="插入模板"
                            disabled={!!selectedConflict}
                            className={`main-tools-menu-item main-tools-submenu-trigger ${templateSubmenuOpen ? 'is-submenu-open' : ''}`}
                            onClick={() => {
                              cancelTemplateSubmenuClose()
                              setTemplateSubmenuOpen((open) => !open)
                            }}
                            onKeyDown={(event) => {
                              if (event.key === 'ArrowLeft' || event.key === 'ArrowRight' || event.key === 'Enter' || event.key === ' ') {
                                event.preventDefault()
                                cancelTemplateSubmenuClose()
                                focusTemplateSubmenuOnOpenRef.current = true
                                setTemplateSubmenuOpen(true)
                              }
                            }}
                          >
                            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                              <rect x="4" y="4" width="16" height="16" rx="2" />
                              <path d="M8 9h8M8 13h8M8 17h5" />
                            </svg>
                            <span className="tools-menu-label">插入模板</span>
                            <span className="tools-menu-submenu-chevron" aria-hidden="true">
                              <ChevronIcon direction="right" />
                            </span>
                          </button>
                          {templateSubmenuOpen && !selectedConflict && (
                            <div
                              ref={templateSubmenuRef}
                              className="main-tools-menu main-tools-submenu"
                              role="menu"
                              aria-label="插入快捷模板"
                              onKeyDown={(event) => {
                                if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') {
                                  event.preventDefault()
                                  setTemplateSubmenuOpen(false)
                                  templateTriggerRef.current?.focus()
                                  return
                                }
                                if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
                                  const items = [...(templateSubmenuRef.current?.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]:not(:disabled)') || [])]
                                  if (!items.length) return
                                  event.preventDefault()
                                  const idx = items.indexOf(document.activeElement as HTMLButtonElement)
                                  const nextIdx = event.key === 'ArrowDown'
                                    ? (idx + 1) % items.length
                                    : (idx <= 0 ? items.length - 1 : idx - 1)
                                  items[nextIdx]?.focus()
                                }
                              }}
                            >
                              {MEMO_QUICK_TEMPLATES.map((tpl) => (
                                <button
                                  key={tpl.id}
                                  type="button"
                                  role="menuitem"
                                  className="main-tools-menu-item"
                                  aria-label={`插入模板：${tpl.label}`}
                                  onClick={() => {
                                    setTemplateSubmenuOpen(false)
                                    setShowToolsMenu(false)
                                    insertTemplate(tpl)
                                  }}
                                >
                                  <span className="tools-menu-label">{tpl.label}</span>
                                </button>
                              ))}
                            </div>
                          )}
                        </div>

                        <div className="main-tools-menu-divider" role="separator" />

                        <button
                          type="button"
                          role="menuitem"
                          className="main-tools-menu-item"
                          aria-label="复制为富文本"
                          onClick={() => {
                            setShowToolsMenu(false)
                            void handleCopyRichText()
                          }}
                        >
                          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                            <path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2"/>
                            <rect x="8" y="2" width="8" height="4" rx="1" ry="1"/>
                            <path d="M9 14l2 2 4-4"/>
                          </svg>
                          <span className="tools-menu-label">复制为富文本</span>
                          <kbd className="tools-menu-kbd">{kbd('⌘⌥C')}</kbd>
                        </button>
                        <button
                          type="button"
                          role="menuitem"
                          className="main-tools-menu-item"
                          aria-label="导出 Memo"
                          onClick={() => {
                            setShowToolsMenu(false)
                            void openExportModal(selected)
                          }}
                        >
                          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                            <path d="M12 3v12m0-12-4 4m4-4 4 4" />
                            <path d="M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2" />
                          </svg>
                          <span className="tools-menu-label">导出…</span>
                          <kbd className="tools-menu-kbd">{kbd('⇧⌘E')}</kbd>
                        </button>
                        <button
                          type="button"
                          role="menuitem"
                          className="main-tools-menu-item"
                          aria-label="查看此 Memo 历史版本"
                          onClick={() => {
                            setShowToolsMenu(false)
                            setHistoryRecordId(selected.id)
                            setRecordTool('history')
                          }}
                        >
                          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                            <path d="M3 11a9 9 0 1 1 3 8M3 4v7h7M12 7v5l3 2" />
                          </svg>
                          <span className="tools-menu-label">查看历史版本</span>
                        </button>

                        <div className="main-tools-menu-divider" role="separator" />

                        <button
                          type="button"
                          role="menuitem"
                          className="main-tools-menu-item"
                          aria-label="快捷键速查"
                          onClick={() => {
                            setShowToolsMenu(false)
                            setShowShortcutsModal(true)
                          }}
                        >
                          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                            <circle cx="12" cy="12" r="10"/>
                            <path d="M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3"/>
                            <line x1="12" y1="17" x2="12.01" y2="17"/>
                          </svg>
                          <span className="tools-menu-label">快捷键速查</span>
                          <kbd className="tools-menu-kbd">{kbd('⌘/')}</kbd>
                        </button>
                      </div>
                    )}
                  </div>
                  <input
                    ref={imageInputRef}
                    type="file"
                    accept="image/png,image/jpeg,image/webp,image/gif"
                    multiple
                    hidden
                    aria-label="选择要插入的本地图片"
                    onChange={(event) => {
                      const files = Array.from(event.target.files || [])
                      event.target.value = ''
                      if (files.length && selected) {
                        void insertMemoImages(selected, files)
                      }
                    }}
                  />
                </div>
              </div>
              {docFindOpen && (
                <div className="main-doc-find-bar" role="region" aria-label="当前 Memo 查找与替换">
                  <div className="main-doc-find-row">
                    <div className="main-doc-find-group">
                      <div className="main-doc-find-input-wrap">
                        <input
                          ref={docFindInputRef}
                          type="search"
                          aria-label="在当前 Memo 中查找"
                          placeholder="查找…"
                          value={docFindQuery}
                          onChange={(event) => {
                            setDocFindQuery(event.target.value)
                            setDocMatchIndex(0)
                          }}
                          onKeyDown={(event) => {
                            if (event.key === 'Escape') {
                              event.preventDefault()
                              setDocFindOpen(false)
                            } else if (event.key === 'Enter') {
                              event.preventDefault()
                              stepDocMatch(event.shiftKey ? -1 : 1)
                            }
                          }}
                        />
                        <span className="main-doc-find-count" role="status">
                          {!docFindQuery
                            ? '0 / 0'
                            : docMatches.length
                              ? `${activeDocMatchIndex + 1} / ${docMatches.length}`
                              : '0 / 0'}
                        </span>
                      </div>
                      <button
                        type="button"
                        className="is-icon"
                        disabled={!docMatches.length}
                        aria-label="上一处匹配"
                        title={`上一处匹配 (${kbd('⇧↩')})`}
                        onClick={() => stepDocMatch(-1)}
                      >
                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                          <polyline points="18 15 12 9 6 15" />
                        </svg>
                      </button>
                      <button
                        type="button"
                        className="is-icon"
                        disabled={!docMatches.length}
                        aria-label="下一处匹配"
                        title={`下一处匹配 (${kbd('↩')})`}
                        onClick={() => stepDocMatch(1)}
                      >
                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                          <polyline points="6 9 12 15 18 9" />
                        </svg>
                      </button>
                    </div>
                    {readingMode !== 'preview' && (
                      <div className="main-doc-find-group">
                        <input
                          type="text"
                          aria-label="替换为"
                          placeholder="替换为…"
                          disabled={!!selectedConflict || memoBatchBusy}
                          value={docReplaceText}
                          onChange={(event) => setDocReplaceText(event.target.value)}
                          onKeyDown={(event) => {
                            if (event.key === 'Escape') {
                              event.preventDefault()
                              setDocFindOpen(false)
                            } else if (event.key === 'Enter') {
                              event.preventDefault()
                              handleReplaceSingle()
                            }
                          }}
                        />
                        <button
                          type="button"
                          disabled={!!selectedConflict || memoBatchBusy || !docMatches.length}
                          onClick={handleReplaceSingle}
                        >
                          替换
                        </button>
                        <button
                          type="button"
                          disabled={!!selectedConflict || memoBatchBusy || !docMatches.length}
                          onClick={handleReplaceAll}
                        >
                          全部替换
                        </button>
                        <button
                          type="button"
                          disabled={!!selectedConflict || memoBatchBusy || !canUndoSelectedMemo}
                          aria-label="撤销替换或编辑"
                          onClick={undoSelectedMemo}
                        >
                          撤销
                        </button>
                        <button
                          type="button"
                          disabled={!!selectedConflict || memoBatchBusy || !canRedoSelectedMemo}
                          aria-label="重做替换或编辑"
                          onClick={redoSelectedMemo}
                        >
                          重做
                        </button>
                      </div>
                    )}
                    <button
                      type="button"
                      className="is-icon is-close"
                      aria-label="关闭文内查找"
                      title="关闭 (Esc)"
                      onClick={() => setDocFindOpen(false)}
                    >
                      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                        <line x1="18" y1="6" x2="6" y2="18" />
                        <line x1="6" y1="6" x2="18" y2="18" />
                      </svg>
                    </button>
                  </div>
                </div>
              )}
              {!docFindOpen && query.trim() && (
                <div className="main-search-jump-bar" role="region" aria-label="当前 Memo 搜索匹配定位">
                  <div className="main-search-jump-row">
                    <span className="main-search-jump-query">
                      搜索「<strong>{query.trim()}</strong>」
                    </span>
                    {docMatches.length > 0 ? (
                      <button
                        type="button"
                        className={`main-search-jump-count-btn ${docMatchListOpen ? 'is-open' : ''}`}
                        aria-expanded={docMatchListOpen}
                        aria-label="展开或收起全部匹配片段"
                        onClick={() => setDocMatchListOpen((open) => !open)}
                      >
                        <span role="status">第 {activeDocMatchIndex + 1} / {docMatches.length} 处</span>
                        <ChevronIcon direction={docMatchListOpen ? 'up' : 'down'} />
                      </button>
                    ) : (
                      <span className="main-search-jump-meta" role="status">通过标签或文件夹匹配</span>
                    )}
                    <div className="main-search-jump-actions">
                      <button
                        type="button"
                        className="main-search-jump-step"
                        disabled={!docMatches.length}
                        aria-label="上一处匹配"
                        title={`上一处匹配 (${kbd('⇧↩')})`}
                        onClick={() => stepDocMatch(-1)}
                      >
                        <ChevronIcon direction="up" />
                      </button>
                      <button
                        type="button"
                        className="main-search-jump-step"
                        disabled={!docMatches.length}
                        aria-label="下一处匹配"
                        title={`下一处匹配 (${kbd('↩')})`}
                        onClick={() => stepDocMatch(1)}
                      >
                        <ChevronIcon direction="down" />
                      </button>
                    </div>
                  </div>
                  {docMatchListOpen && docMatchEntries.length > 0 && (
                    <div className="main-search-match-list" role="listbox" aria-label="当前文章全部匹配片段">
                      {docMatchEntries.map((entry) => (
                        <button
                          key={`dm-${entry.index}-${entry.start}`}
                          type="button"
                          role="option"
                          aria-selected={entry.index === activeDocMatchIndex}
                          className={`main-search-match-item ${entry.index === activeDocMatchIndex ? 'is-active' : ''}`}
                          onClick={() => jumpToDocMatch(entry.index)}
                        >
                          <span className="main-search-match-loc">{entry.isTitle ? '标题' : `第 ${entry.lineNumber} 行`}</span>
                          <span className="main-search-match-snippet">{renderSearchHighlight(entry.snippet, query.trim())}</span>
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              )}
              {selectedConflict && <button type="button" className="memo-conflict-notice"
                onClick={() => { void reviewConflict(selectedConflict.recordId) }}>这条 Memo 有多个版本，点击查看并处理</button>}
              <div ref={readingMainRef} className={`main-reading-main ${activePreviewRef || sidePaneOpen ? 'has-ref-preview' : ''}`}>
                <div className={`main-reading-body is-${readingMode}`}>
                {readingMode !== 'preview' && (
                  <div
                    ref={editorScrollRef}
                    className="main-reading-scroll is-editor"
                    onScroll={() => handlePaneScroll('editor')}
                  >
                    <article
                      className={`main-reading-content ${typewriterMode ? 'is-typewriter' : ''}`}
                      onDragOver={(event) => {
                        if (event.dataTransfer?.types?.includes('Files')) event.preventDefault()
                      }}
                      onDrop={handleDropImages}
                    >
                    <div className="main-edit-highlight-wrap">
                      <div
                        ref={editorHighlightRef}
                        className="main-edit-highlight-layer"
                        aria-hidden="true"
                      >
                        {renderMarkdownHighlight(
                          memoDetail(selected.body),
                          activeFindQuery,
                          activeDetailMatchIndex,
                        )}
                      </div>
                      <textarea
                        ref={bodyTextareaRef}
                        className="main-edit-body"
                        aria-label="Memo 正文"
                        readOnly={!!selectedConflict || memoBatchBusy}
                        value={memoDetail(selected.body)}
                        onScroll={() => {
                          if (editorHighlightRef.current && bodyTextareaRef.current) {
                            editorHighlightRef.current.scrollTop = bodyTextareaRef.current.scrollTop
                            editorHighlightRef.current.scrollLeft = bodyTextareaRef.current.scrollLeft
                          }
                          if (inlineMention && bodyTextareaRef.current) {
                            setInlineMentionCoords(
                              computeTextareaPopoverCoords(
                                bodyTextareaRef.current,
                                inlineMention.triggerStart,
                                readingMainRef.current,
                              ),
                            )
                          }
                          handlePaneScroll('editor')
                        }}
                        onSelect={(event) => handleBodySelection(event.currentTarget)}
                        onClick={(event) => {
                          const el = event.currentTarget
                          handleBodySelection(el)
                          syncInlineMention(el)
                          if ((event.metaKey || event.ctrlKey) && el.selectionStart === el.selectionEnd) {
                            const clickedRef = findMemoReferenceAtOffset(el.value, el.selectionStart ?? 0)
                            if (clickedRef) {
                              openMemoQuickPreviewFromMain(clickedRef.href, clickedRef.label)
                            }
                          }
                        }}
                        onKeyUp={(event) => {
                          handleBodySelection(event.currentTarget)
                          if (
                            event.key === 'ArrowDown' ||
                            event.key === 'ArrowUp' ||
                            event.key === 'Enter' ||
                            event.key === 'Tab' ||
                            event.key === 'Escape'
                          ) {
                            return
                          }
                          syncInlineMention(event.currentTarget)
                        }}
                        onCompositionEnd={(event) => {
                          syncInlineMention(event.currentTarget)
                        }}
                        onKeyDown={(event) => {
                          pendingEnterScrollRef.current = null
                          const isMeta = event.metaKey || event.ctrlKey
                          const isComposing = event.nativeEvent.isComposing || event.keyCode === 229
                          if (inlineMention && !isMeta && !isComposing) {
                            if (event.key === 'ArrowDown') {
                              event.preventDefault()
                              if (inlineMentionCandidates.length > 0) {
                                setInlineMentionActiveIndex((prev) => (prev + 1) % inlineMentionCandidates.length)
                              }
                              return
                            }
                            if (event.key === 'ArrowUp') {
                              event.preventDefault()
                              if (inlineMentionCandidates.length > 0) {
                                setInlineMentionActiveIndex(
                                  (prev) => (prev - 1 + inlineMentionCandidates.length) % inlineMentionCandidates.length,
                                )
                              }
                              return
                            }
                            if (event.key === 'Enter' || event.key === 'Tab') {
                              if (inlineMentionCandidates.length > 0) {
                                event.preventDefault()
                                const chosen =
                                  inlineMentionCandidates[
                                    Math.min(inlineMentionActiveIndex, inlineMentionCandidates.length - 1)
                                  ]
                                if (chosen) handleSelectInlineMention(chosen.memo)
                                return
                              }
                            }
                            if (event.key === 'Escape') {
                              event.preventDefault()
                              event.stopPropagation()
                              dismissedMentionRef.current = {
                                path: selected.path,
                                triggerStart: inlineMention.triggerStart,
                              }
                              setInlineMention(null)
                              setInlineMentionCoords(null)
                              return
                            }
                          }
                          if (isMeta && !isComposing) {
                            const key = event.key.toLowerCase()
                            if (!event.shiftKey && key === 'z') {
                              if (undoSelectedMemo()) {
                                event.preventDefault()
                                return
                              }
                            } else if ((event.shiftKey && key === 'z') || key === 'y') {
                              if (redoSelectedMemo()) {
                                event.preventDefault()
                                return
                              }
                            } else if (!event.shiftKey && key === 'b') {
                              event.preventDefault()
                              handleWrapText('**', '**', '加粗文本')
                              return
                            } else if (!event.shiftKey && key === 'i') {
                              event.preventDefault()
                              handleWrapText('*', '*', '斜体文本')
                              return
                            } else if (!event.shiftKey && key === 'e') {
                              event.preventDefault()
                              handleWrapText('`', '`', '代码')
                              return
                            } else if ((event.shiftKey && key === 's') || (event.shiftKey && key === 'x')) {
                              event.preventDefault()
                              handleWrapText('~~', '~~', '删除线文本')
                              return
                            } else if (event.shiftKey && key === 'h') {
                              event.preventDefault()
                              handleWrapText('==', '==', '高亮文本')
                              return
                            }
                          } else if (!isMeta && !isComposing) {
                            const textarea = bodyTextareaRef.current
                            if (textarea) {
                              const isPlainEnter = event.key === 'Enter' && !event.altKey
                              const prevScrollTop = textarea.scrollTop
                              const currentDetail = memoDetail(selected.body)
                              const prevNewlines = currentDetail.split('\n').length
                              const result = handleEditorKey(
                                event.key,
                                event.shiftKey,
                                event.metaKey,
                                event.ctrlKey,
                                currentDetail,
                                textarea.selectionStart ?? 0,
                                textarea.selectionEnd ?? 0,
                              )
                              if (result.handled) {
                                event.preventDefault()
                                const insertedNewline = isPlainEnter && result.nextValue.split('\n').length > prevNewlines
                                const nextBody = editMemoDetail(selected.body, result.nextValue)
                                editMemo(selected, nextBody, false)
                                window.requestAnimationFrame(() => {
                                  const el = bodyTextareaRef.current
                                  if (!el) return
                                  el.setSelectionRange(result.nextStart, result.nextEnd)
                                  const scrollOptions = {
                                    baseBottomPadding: 24,
                                    syncElements: [editorHighlightRef.current],
                                  }
                                  if (
                                    !insertedNewline ||
                                    !scrollTextareaOnEnterAtBottom(el, {
                                      ...scrollOptions,
                                      lines: ENTER_BOTTOM_SCROLL_LINES,
                                      previousScrollTop: prevScrollTop,
                                    })
                                  ) {
                                    scrollTextareaCaretIntoView(el, scrollOptions)
                                  }
                                  handleBodySelection(el)
                                })
                                return
                              }
                              if (isPlainEnter && !textarea.readOnly) {
                                pendingEnterScrollRef.current = {
                                  path: selected.path,
                                  prevScrollTop,
                                }
                              }
                            }
                          }
                        }}
                        onPaste={(event) => {
                          const itemFiles = Array.from(event.clipboardData?.items || [])
                            .filter((item) => item.kind === 'file')
                            .map((item) => item.getAsFile())
                            .filter((file): file is File => file !== null)
                          const files = itemFiles.length
                            ? itemFiles
                            : Array.from(event.clipboardData?.files || [])
                          if (files.length > 0) {
                            event.preventDefault()
                            void insertMemoImages(selected, files)
                          }
                        }}
                        onChange={(event) => {
                          const pendingEnter = pendingEnterScrollRef.current
                          pendingEnterScrollRef.current = null
                          editMemo(selected, editMemoDetail(selected.body, event.target.value))
                          handleBodySelection(event.currentTarget)
                          syncInlineMention(event.currentTarget)
                          if (pendingEnter && pendingEnter.path === selected.path) {
                            const prevScrollTop = pendingEnter.prevScrollTop
                            window.requestAnimationFrame(() => {
                              const el = bodyTextareaRef.current
                              if (!el) return
                              scrollTextareaOnEnterAtBottom(el, {
                                lines: ENTER_BOTTOM_SCROLL_LINES,
                                baseBottomPadding: 24,
                                previousScrollTop: prevScrollTop,
                                syncElements: [editorHighlightRef.current],
                              })
                            })
                          }
                        }}
                      />
                    </div>
                    </article>
                  </div>
                )}
                {readingMode !== 'edit' && (
                  <div
                    ref={previewScrollRef}
                    className="main-reading-scroll is-preview"
                    onScroll={() => handlePaneScroll('preview')}
                  >
                    <article
                      className={`main-reading-content ${typewriterMode ? 'is-typewriter' : ''}`}
                      onDragOver={(event) => {
                        if (event.dataTransfer?.types?.includes('Files')) event.preventDefault()
                      }}
                      onDrop={handleDropImages}
                    >
                      <MarkdownPreview
                        title={editableTitle(selected.body)}
                        body={memoDetail(selected.body)}
                        findQuery={activeFindQuery}
                        activeMatchIndex={activeFindQuery ? activeDocMatchIndex : -1}
                        onToggleTask={handleToggleTaskInPreview}
                        onChangeBody={!conflictFor(selected) && !memoBatchBusy ? handleChangeBodyInPreview : undefined}
                        resolveMemoLink={resolveMemoLinkForPreview}
                        onOpenMemoLink={openMemoQuickPreviewFromMain}
                      />
                      <MemoBacklinksSection
                        backlinks={currentBacklinks}
                        expanded={previewBacklinksExpanded}
                        variant="inline"
                        disableNavigate={memoBatchBusy}
                        onToggle={() => setPreviewBacklinksExpanded((prev) => !prev)}
                        onPreviewMemo={openMemoQuickPreviewEntry}
                        onOpenMemo={openMemoFromReference}
                      />
                    </article>
                  </div>
                )}
                  <div
                    className="main-reading-stat-pill"
                    role="status"
                    aria-label="字数与阅读时长统计"
                    title={`${memoStats.chineseChars} 汉字 · ${memoStats.englishWords} 英文单词 · ${memoStats.paragraphs} 段落`}
                  >
                    {selectedCharCount > 0
                      ? `选中 ${selectedCharCount} 字`
                      : `${memoStats.characters} 字 · 约 ${memoStats.readingTimeMinutes} 分钟`}
                  </div>
                </div>
                {inlineMention && readingMode !== 'preview' && (
                  <MemoMentionPopover
                    mode="inline"
                    candidates={inlineMentionCandidates}
                    activeIndex={Math.min(inlineMentionActiveIndex, Math.max(0, inlineMentionCandidates.length - 1))}
                    query={inlineMention.query}
                    triggerLabel={inlineMention.trigger}
                    position={inlineMentionCoords}
                    onActiveIndexChange={setInlineMentionActiveIndex}
                    onSelect={handleSelectInlineMention}
                    onClose={() => {
                      dismissedMentionRef.current = {
                        path: selected.path,
                        triggerStart: inlineMention.triggerStart,
                      }
                      setInlineMention(null)
                      setInlineMentionCoords(null)
                    }}
                  />
                )}
                {outlineHeadings.length > 0 && !activePreviewRef && (
                  <aside className="main-memo-outline is-ag-style" aria-label="文章大纲目录">
                    <nav className="main-memo-outline-list" aria-label="章节导航">
                      {outlineHeadings.map((h) => {
                        const isActive = activeHeadingId === h.id
                        return (
                          <button
                            key={h.id}
                            type="button"
                            className={`main-memo-outline-item is-h${h.level} ${isActive ? 'is-active' : ''}`}
                            title={h.text}
                            aria-label={h.text}
                            onClick={() => handleNavigateHeading(h)}
                          >
                            <span className="ag-outline-popover-row" style={{ paddingLeft: `${(h.level - 1) * 10}px` }}>
                              <span className="outline-level">H{h.level}</span>
                              <span className="outline-text">{h.text}</span>
                            </span>
                            <span
                              className={`ag-outline-marker ${h.level <= 2 ? 'is-bar' : 'is-dot'}`}
                              aria-hidden="true"
                            />
                          </button>
                        )
                      })}
                    </nav>
                  </aside>
                )}
                {activePreviewRef && (
                  <MemoQuickPreviewDrawer
                    memo={activePreviewMemo}
                    missingLabel={activePreviewRef.label}
                    canGoBack={previewRefStack.length > 1}
                    disableOpenInEditor={memoBatchBusy}
                    resolveMemoLink={resolveMemoLinkForPreview}
                    onOpenMemoLink={openMemoQuickPreviewNested}
                    onGoBack={() => setPreviewRefStack((prev) => prev.slice(0, -1))}
                    onOpenInEditor={openMemoFromReference}
                    onOpenInSidePane={(target) => openMemoInSidePane(target, 'edit')}
                    onEditDetail={
                      activePreviewMemo && !conflictFor(activePreviewMemo) && !memoBatchBusy
                        ? (target, nextDetail) =>
                            editMemo(target, editMemoDetail(target.body, nextDetail), false, undefined, {
                              selectInMain: false,
                            })
                        : undefined
                    }
                    onClose={() => setPreviewRefStack([])}
                  />
                )}
                {!activePreviewRef && sidePaneOpen && (
                  <MemoSidePane
                    memo={sidePaneMemo}
                    mainMemo={selected}
                    allMemos={memos}
                    conflictedPaths={conflictedMemoPaths}
                    mode={sidePaneMode}
                    width={sidePaneWidth}
                    isConflicted={!!sidePaneConflict}
                    disabled={memoBatchBusy}
                    focusTitleToken={sidePaneFocusTitleToken}
                    pickerOpen={sidePanePickerOpen}
                    onPickerOpenChange={setSidePanePickerOpen}
                    onModeChange={setSidePaneMode}
                    onResizeStart={startSidePaneResize}
                    onResizeKeyDown={resizeSidePaneWithKey}
                    onEditBody={(target, nextBody) => editMemo(target, nextBody, false, undefined, { selectInMain: false })}
                    onSelectMemo={(target) => openMemoInSidePane(target, 'preview')}
                    onCreateNew={createMemoInSidePane}
                    onSwapWithMain={swapMainAndSidePane}
                    onOpenInMain={openSidePaneMemoInMain}
                    onFlush={flushMarkdown}
                    resolveMemoLink={resolveMemoLinkForPreview}
                    onOpenMemoLink={openMemoLinkInSidePane}
                    onClose={closeSidePane}
                  />
                )}
              </div>
              {readingMode === 'edit' && currentBacklinks.length > 0 && (
                <MemoBacklinksSection
                  backlinks={currentBacklinks}
                  expanded={editBacklinksExpanded}
                  variant="dock"
                  disableNavigate={memoBatchBusy}
                  onToggle={() => setEditBacklinksExpanded((prev) => !prev)}
                  onPreviewMemo={openMemoQuickPreviewEntry}
                  onOpenMemo={openMemoFromReference}
                />
              )}
            </> : (
              <div className="main-reading-empty">
                {folderSidebarCollapsed && (
                  <button
                    type="button"
                    className="main-reading-tool-button is-icon"
                    aria-label="展开文件夹栏"
                    title="展开文件夹栏"
                    onClick={toggleFolderSidebar}
                  >
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                      <rect x="3" y="4.5" width="18" height="15" rx="2.5" />
                      <path d="M9 4.5v15" />
                    </svg>
                  </button>
                )}
                <span>选择一条 Memo 查看内容</span>
              </div>
            )}
          </main>
        </div>
      ) : section === 'Todo' ? <TodoInterface key={`${targetTodoId || 'todo'}-${searchNavigation}`} query={todoQuery} onMessage={flash} initialTodoId={targetTodoId} onBusyChange={setRecordToolsBusy} onOpenPlan={(id) => {
          setTargetPlanId(id); setTargetTodoId(null); setPlanQuery(''); setSection('Plan')
        }} />
        : section === 'Plan' ? <PlanInterface key={`${targetPlanId || 'plan'}-${searchNavigation}`} query={planQuery} onMessage={flash} initialPlanId={targetPlanId} onOpenTodo={(id) => {
          setTargetTodoId(id); setTargetPlanId(null); setTodoQuery(''); setSection('Todo')
        }} onCheckinPlan={(plan) => {
          setPendingPlanForFootprint(plan); setTargetPlanId(null); setSection('足迹')
        }} />
        : <FootprintInterface
          query={footprintQuery}
          onMessage={flash}
          onBusyChange={setRecordToolsBusy}
          initialPlanToCheckin={pendingPlanForFootprint}
          onConsumePlanCheckin={() => setPendingPlanForFootprint(null)}
          onOpenPlan={(id) => {
            setTargetPlanId(id); setTargetTodoId(null); setPlanQuery(''); setSection('Plan')
          }}
        />}
      {section === 'Memo' && memoContextMenu && (() => {
        const targetMemo = memos.find((memo) => memo.path === memoContextMenu.path)
        const currentMemoFolder = targetMemo?.folder ? normalizeMemoFolderName(targetMemo.folder) : undefined
        const canMoveMemo = Boolean(
          targetMemo && (allFolderTreeNodes.some((node) => node.path !== currentMemoFolder) || currentMemoFolder),
        )
        return (
          <>
            <div
              ref={contextMenuRef}
              className="main-memo-context-menu"
              role="menu"
              aria-label="Memo 操作"
              style={{ left: memoContextMenu.x, top: memoContextMenu.y }}
              onMouseOver={(event) => {
                if (!moveSubmenuOpen) return
                const hoveredBtn = (event.target as HTMLElement | null)?.closest('button[role="menuitem"]')
                if (hoveredBtn && hoveredBtn !== moveTriggerRef.current) {
                  scheduleMoveSubmenuClose()
                }
              }}
            >
              {targetMemo && (
                <button
                  type="button"
                  role="menuitem"
                  className="is-neutral"
                  disabled={selected?.path === targetMemo.path || memoBatchBusy}
                  onClick={() => {
                    contextMenuOriginRef.current?.focus()
                    setMemoContextMenu(null)
                    openMemoInSidePane(targetMemo, 'preview')
                  }}
                >
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <rect x="3" y="4.5" width="18" height="15" rx="2.5" />
                    <path d="M12.5 4.5v15" />
                  </svg>
                  <span className="context-menu-label">在右侧并排打开</span>
                  <kbd className="context-menu-kbd">{kbd('⌥点击')}</kbd>
                </button>
              )}
              <button
                type="button"
                role="menuitem"
                className="is-neutral"
                onClick={() => {
                  const path = memoContextMenu.path
                  setMemoContextMenu(null)
                  setInfoMemoPath(path)
                }}
              >
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <circle cx="12" cy="12" r="9" />
                  <path d="M12 16v-4M12 8h.01" />
                </svg>
                <span className="context-menu-label">显示简介</span>
                <kbd className="context-menu-kbd">{kbd('⌥⌘I')}</kbd>
              </button>
              <button
                type="button"
                role="menuitem"
                className="is-neutral"
                onClick={() => {
                  const path = memoContextMenu.path
                  contextMenuOriginRef.current?.focus()
                  setMemoContextMenu(null)
                  void handleRevealInFinder(path)
                }}
              >
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/>
                </svg>
                <span className="context-menu-label">{revealLabel}</span>
                <kbd className="context-menu-kbd">{kbd('⌥⌘R')}</kbd>
              </button>
              <button
                type="button"
                role="menuitem"
                className="is-neutral"
                onClick={() => {
                  const path = memoContextMenu.path
                  contextMenuOriginRef.current?.focus()
                  setMemoContextMenu(null)
                  void handleOpenExternal(path)
                }}
              >
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/>
                  <polyline points="15 3 21 3 21 9"/>
                  <line x1="10" y1="14" x2="21" y2="3"/>
                </svg>
                <span className="context-menu-label">在外部应用中打开</span>
              </button>
              {targetMemo && (
                <>
                  <button
                    type="button"
                    role="menuitem"
                    className="is-neutral"
                    onClick={() => {
                      contextMenuOriginRef.current?.focus()
                      setMemoContextMenu(null)
                      void handleCopyMemoLink(targetMemo)
                    }}
                  >
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                      <path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71" />
                      <path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71" />
                    </svg>
                    <span className="context-menu-label">拷贝链接</span>
                    <kbd className="context-menu-kbd">{kbd('⌥⌘U')}</kbd>
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    className="is-neutral"
                    onClick={() => {
                      contextMenuOriginRef.current?.focus()
                      setMemoContextMenu(null)
                      void handleCopyMemoPath(targetMemo)
                    }}
                  >
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                      <rect x="9" y="9" width="13" height="13" rx="2" />
                      <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
                    </svg>
                    <span className="context-menu-label">拷贝路径</span>
                    <kbd className="context-menu-kbd">{kbd('⌥⌘C')}</kbd>
                  </button>
                </>
              )}
              <div className="main-context-menu-divider" role="separator" />
              {targetMemo && (
                <>
                  <button
                    type="button"
                    role="menuitem"
                    className="is-neutral"
                    onClick={() => {
                      contextMenuOriginRef.current?.focus()
                      setMemoContextMenu(null)
                      togglePinMemo(targetMemo)
                    }}
                  >
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                      <path d="M5 3v18M5 4h12l-2.5 4L17 12H5" />
                    </svg>
                    <span className="context-menu-label">{targetMemo.pinned ? '取消置顶 Memo' : '置顶 Memo'}</span>
                    <kbd className="context-menu-kbd">{kbd('⇧⌘P')}</kbd>
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    className="is-neutral"
                    onClick={() => {
                      contextMenuOriginRef.current?.focus()
                      setMemoContextMenu(null)
                      duplicateMemo(targetMemo)
                    }}
                  >
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                      <rect x="8" y="8" width="12" height="12" rx="2" />
                      <path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2" />
                      <path d="M14 11v6M11 14h6" />
                    </svg>
                    <span className="context-menu-label">制作副本</span>
                    <kbd className="context-menu-kbd">{kbd('⌘D')}</kbd>
                  </button>
                </>
              )}
              <button
                type="button"
                role="menuitem"
                className="is-neutral"
                onClick={() => {
                  setMemoContextMenu(null)
                  if (targetMemo) startRenameMemo(targetMemo)
                }}
              >
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M12 20h9" />
                  <path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z" />
                </svg>
                <span className="context-menu-label">重命名 Memo</span>
                <kbd className="context-menu-kbd">{kbd('⌘R')}</kbd>
              </button>
              {targetMemo && (
                <button
                  type="button"
                  role="menuitem"
                  className="is-neutral"
                  onClick={() => {
                    contextMenuOriginRef.current?.focus()
                    setMemoContextMenu(null)
                    void openExportModal(targetMemo)
                  }}
                >
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <path d="M12 3v12m0-12-4 4m4-4 4 4" />
                    <path d="M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2" />
                  </svg>
                  <span className="context-menu-label">导出…</span>
                  <kbd className="context-menu-kbd">{kbd('⇧⌘E')}</kbd>
                </button>
              )}
              <button
                type="button"
                role="menuitem"
                className="is-neutral"
                onClick={() => {
                  contextMenuOriginRef.current?.focus()
                  enterMemoSelection(targetMemo ? [targetMemo] : [])
                }}
              >
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <polyline points="9 11 12 14 22 4"/>
                  <path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11"/>
                </svg>
                <span className="context-menu-label">多选</span>
              </button>
              {canMoveMemo && (
                <button
                  ref={moveTriggerRef}
                  type="button"
                  role="menuitem"
                  aria-haspopup="menu"
                  aria-expanded={moveSubmenuOpen}
                  className={`is-neutral context-menu-submenu-trigger ${moveSubmenuOpen ? 'is-submenu-open' : ''}`}
                  onMouseEnter={() => {
                    cancelMoveSubmenuClose()
                    setMoveSubmenuOpen(true)
                  }}
                  onMouseLeave={scheduleMoveSubmenuClose}
                  onClick={() => {
                    cancelMoveSubmenuClose()
                    setMoveSubmenuOpen((open) => !open)
                  }}
                  onKeyDown={(event) => {
                    if (event.key === 'ArrowRight' || event.key === 'Enter' || event.key === ' ') {
                      event.preventDefault()
                      cancelMoveSubmenuClose()
                      focusMoveSubmenuOnOpenRef.current = true
                      setMoveSubmenuOpen(true)
                    } else if (event.key === 'ArrowLeft' && moveSubmenuOpen) {
                      event.preventDefault()
                      setMoveSubmenuOpen(false)
                    }
                  }}
                >
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <path d="M3 7v10a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-6l-2-2H5a2 2 0 0 0-2 2Z" />
                  </svg>
                  <span className="context-menu-label">移至</span>
                  <span className="context-menu-submenu-chevron" aria-hidden="true">
                    <ChevronIcon direction="right" />
                  </span>
                </button>
              )}
              <div className="main-context-menu-divider" role="separator" />
              <button type="button" role="menuitem" onClick={() => {
                const path = memoContextMenu.path
                contextMenuOriginRef.current?.focus()
                setMemoContextMenu(null)
                setConfirmingDeletePath(path)
              }}>
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M4 7h16M9 7V4h6v3m3 0-1 13H7L6 7"/><path d="M10 11v5m4-5v5"/></svg>
                <span className="context-menu-label">删除 Memo</span>
                <kbd className="context-menu-kbd">{kbd('⌘⌫')}</kbd>
              </button>
            </div>
            {canMoveMemo && targetMemo && moveSubmenuOpen && (
              <div
                ref={moveSubmenuRef}
                className="main-memo-context-menu main-memo-context-submenu"
                role="menu"
                aria-label="移至文件夹"
                style={{ left: memoContextMenu.x, top: memoContextMenu.y }}
                onMouseEnter={cancelMoveSubmenuClose}
                onMouseLeave={scheduleMoveSubmenuClose}
                onKeyDown={(event) => {
                  if (event.key === 'ArrowLeft') {
                    event.preventDefault()
                    setMoveSubmenuOpen(false)
                    moveTriggerRef.current?.focus()
                    return
                  }
                  if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
                    const items = [...(moveSubmenuRef.current?.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]:not(:disabled)') || [])]
                    if (!items.length) return
                    event.preventDefault()
                    const idx = items.indexOf(document.activeElement as HTMLButtonElement)
                    const nextIdx = event.key === 'ArrowDown'
                      ? (idx + 1) % items.length
                      : (idx <= 0 ? items.length - 1 : idx - 1)
                    items[nextIdx]?.focus()
                  }
                }}
              >
                {allFolderTreeNodes.map((node) => {
                  const isCurrent = node.path === currentMemoFolder
                  return (
                    <button
                      key={node.path}
                      type="button"
                      role="menuitem"
                      disabled={isCurrent}
                      aria-current={isCurrent ? 'true' : undefined}
                      title={node.path}
                      className={`is-neutral context-submenu-folder-item ${isCurrent ? 'is-current-folder' : ''}`}
                      style={{ '--folder-depth': Math.min(node.depth, 5) } as CSSProperties}
                      onClick={() => {
                        contextMenuOriginRef.current?.focus()
                        setMoveSubmenuOpen(false)
                        setMemoContextMenu(null)
                        moveMemoToFolder(targetMemo, node.path)
                      }}
                    >
                      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                        <path d="M3 7v10a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-6l-2-2H5a2 2 0 0 0-2 2Z" />
                      </svg>
                      <span className="context-menu-label">{node.baseName}</span>
                      {isCurrent && (
                        <svg className="context-submenu-check" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                          <path d="m3.5 8.5 3 3 6-6.5" />
                        </svg>
                      )}
                    </button>
                  )
                })}
                {currentMemoFolder && (
                  <>
                    <div className="main-context-menu-divider" role="separator" />
                    <button
                      type="button"
                      role="menuitem"
                      className="is-neutral context-submenu-unfile-item"
                      onClick={() => {
                        contextMenuOriginRef.current?.focus()
                        setMoveSubmenuOpen(false)
                        setMemoContextMenu(null)
                        moveMemoToFolder(targetMemo, undefined)
                      }}
                    >
                      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                        <path d="M3 7v10a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-6l-2-2H5a2 2 0 0 0-2 2Z" />
                        <path d="M9 13h6" />
                      </svg>
                      <span className="context-menu-label">移出文件夹</span>
                    </button>
                  </>
                )}
              </div>
            )}
          </>
        )
      })()}
      {section === 'Memo' && folderContextMenu && (
        <div
          ref={folderContextMenuRef}
          className="main-memo-context-menu"
          role="menu"
          aria-label="文件夹操作"
          style={{ left: folderContextMenu.x, top: folderContextMenu.y }}
        >
          {folderContextMenu.folder !== '__all__' && (
            <button
              type="button"
              role="menuitem"
              className="is-neutral"
              onClick={() => startCreateFolder(folderContextMenu.folder)}
            >
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M3 7v10a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-6l-2-2H5a2 2 0 0 0-2 2Z" />
                <path d="M12 11v6M9 14h6" />
              </svg>
              <span className="context-menu-label">新建子文件夹</span>
            </button>
          )}
          <button
            type="button"
            role="menuitem"
            className="is-neutral"
            onClick={() => startCreateFolder(null)}
          >
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M3 7v10a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-6l-2-2H5a2 2 0 0 0-2 2Z" />
              <path d="M12 11v6M9 14h6" />
            </svg>
            <span className="context-menu-label">新建文件夹</span>
            <kbd className="context-menu-kbd">{kbd('⇧⌘N')}</kbd>
          </button>
          {folderContextMenu.folder !== '__all__' && (
            <button
              type="button"
              role="menuitem"
              className="is-neutral"
              onClick={() => startRenameFolder(folderContextMenu.folder)}
            >
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M12 20h9" />
                <path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z" />
              </svg>
              <span className="context-menu-label">重命名文件夹</span>
            </button>
          )}
          {folderContextMenu.folder !== '__all__' && getMemoFolderParent(folderContextMenu.folder) !== null && (
            <button
              type="button"
              role="menuitem"
              className="is-neutral"
              onClick={() => {
                const target = folderContextMenu.folder
                setFolderContextMenu(null)
                void moveFolderToPath(target, getMemoFolderBaseName(target), '已移至根目录')
              }}
            >
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M12 19V5m0 0-5 5m5-5 5 5" />
              </svg>
              <span className="context-menu-label">移至根目录</span>
            </button>
          )}
          <button
            type="button"
            role="menuitem"
            className="is-neutral"
            onClick={() => {
              setFolderContextMenu(null)
              void handleRevealFolderInFinder()
            }}
          >
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/>
            </svg>
            <span className="context-menu-label">{revealLabel}</span>
            <kbd className="context-menu-kbd">{kbd('⌥⌘R')}</kbd>
          </button>
          <button
            type="button"
            role="menuitem"
            className="is-neutral"
            onClick={() => {
              setFolderContextMenu(null)
              void handleOpenFolderInTerminal()
            }}
          >
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <polyline points="4 17 10 11 4 5" />
              <line x1="12" y1="19" x2="20" y2="19" />
            </svg>
            <span className="context-menu-label">在终端中打开</span>
            <kbd className="context-menu-kbd">{kbd('⌘J')}</kbd>
          </button>
          {folderContextMenu.folder !== '__all__' && (
            <>
              <div className="main-context-menu-divider" role="separator" />
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  const target = folderContextMenu.folder
                  setFolderContextMenu(null)
                  setConfirmingDeleteFolder(target)
                }}
              >
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M4 7h16M9 7V4h6v3m3 0-1 13H7L6 7" />
                  <path d="M10 11v5m4-5v5" />
                </svg>
                <span className="context-menu-label">删除文件夹</span>
                <kbd className="context-menu-kbd">{kbd('⌘⌫')}</kbd>
              </button>
            </>
          )}
        </div>
      )}
      {section === 'Memo' && exportMemoPath && (() => {
        const exportMemo = memos.find((m) => m.path === exportMemoPath)
        if (!exportMemo) return null
        return (
          <MemoExportModal
            memo={exportMemo}
            localMemosDir={exportLocalMemosDir}
            resolveMemoTitle={(href) => resolveMemoLinkForPreview(href)?.title ?? null}
            onClose={() => setExportMemoPath(null)}
            onExported={(msg) => flash(msg)}
          />
        )
      })()}
      {section === 'Memo' && infoMemoPath && (() => {
        const infoMemo = memos.find((m) => m.path === infoMemoPath)
        if (!infoMemo) return null
        const stats = computeTextStatistics(infoMemo.body)
        return (
          <div
            className="delete-confirm-backdrop"
            role="dialog"
            aria-modal="true"
            aria-label="文档简介"
            onClick={() => setInfoMemoPath(null)}
          >
            <div className="delete-confirm-dialog memo-info-dialog" onClick={(e) => e.stopPropagation()}>
              <h2>文档简介</h2>
              <dl className="memo-info-list">
                <div><dt>标题</dt><dd>{memoTitle(infoMemo.body)}</dd></div>
                <div><dt>文件夹</dt><dd>{infoMemo.folder || '—'}</dd></div>
                <div><dt>字数统计</dt><dd>{stats.characters} 字（{stats.chineseChars} 汉字 · {stats.englishWords} 词）</dd></div>
                <div><dt>段落与阅读</dt><dd>{stats.paragraphs} 段 · 约 {stats.readingTimeMinutes} 分钟</dd></div>
                <div><dt>创建时间</dt><dd>{dateLabel(infoMemo.savedAt)}</dd></div>
                <div><dt>修改时间</dt><dd>{dateLabel(infoMemo.updatedAt || infoMemo.savedAt)}</dd></div>
                <div><dt>文件名称</dt><dd>{infoMemo.path}</dd></div>
              </dl>
              <div className="delete-confirm-actions">
                <button type="button" onClick={() => setInfoMemoPath(null)}>关闭</button>
              </div>
            </div>
          </div>
        )
      })()}
      {section === 'Memo' && confirmingDeleteFolder && (
        <DeleteConfirmation
          message={`删除文件夹「${confirmingDeleteFolder}」？`}
          detail={(folderChildrenMap.get(confirmingDeleteFolder)?.length || 0) > 0
            ? '其子文件夹也会一并删除；文件夹内的文件不会被删除，仍可在「全部」中查看。'
            : '文件夹内的文件不会被删除，仍可在「全部」中查看。'}
          confirmLabel="删除文件夹"
          busy={memoBatchBusy}
          onCancel={() => setConfirmingDeleteFolder(null)}
          onConfirm={() => { void handleDeleteFolder(confirmingDeleteFolder) }}
        />
      )}
      {section === 'Memo' && confirmingBatchDelete && selectedMemoPaths.size > 0 && (
        <DeleteConfirmation
          message={`删除所选 ${selectedMemoPaths.size} 条 Memo？`}
          detail="所选 Memo 及对应的本地 Markdown 文件将被删除，无法恢复。"
          confirmLabel="确认删除"
          busy={memoBatchBusy}
          onCancel={() => setConfirmingBatchDelete(false)}
          onConfirm={() => { void deleteSelectedMemos() }}
        />
      )}
      {section === 'Memo' && memoToDelete && <DeleteConfirmation message="删除这条 Memo？"
        detail={`「${memoTitle(memoToDelete.body)}」及对应的本地 Markdown 文件将被删除，无法恢复。`}
        busy={deletingMemoPath === memoToDelete.path} onCancel={() => setConfirmingDeletePath(null)}
        onConfirm={() => { void removeMemo(memoToDelete.path) }} />}
      {showShortcutsModal && (
        <div
          className="shortcuts-modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label="键盘快捷键速查"
          onClick={() => setShowShortcutsModal(false)}
        >
          <div
            className="shortcuts-modal-card"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="shortcuts-modal-header">
              <h2>键盘快捷键速查</h2>
              <button
                type="button"
                className="shortcuts-modal-close"
                aria-label="关闭快捷键速查"
                onClick={() => setShowShortcutsModal(false)}
              >
                ✕
              </button>
            </div>
            <div className="shortcuts-modal-body">
              <section>
                <div className="shortcuts-section-title">核心导航与操作</div>
                <div className="shortcuts-grid">
                  <div className="shortcuts-row">
                    <span>新增</span>
                    <span className="shortcut-badge">{kbd('⌘ N')}</span>
                  </div>
                  <div className="shortcuts-row">
                    <span>在右侧并排新建</span>
                    <span className="shortcut-badge">{kbd('⌘ ⇧ N')}</span>
                  </div>
                  <div className="shortcuts-row">
                    <span>在右侧打开已有文章</span>
                    <span className="shortcut-badge">{kbd('⌥ 点击列表')}</span>
                  </div>
                  <div className="shortcuts-row">
                    <span>下一条 Memo</span>
                    <span className="shortcut-badge">{kbd('⌥ ↓ 或 ⌘ J')}</span>
                  </div>
                  <div className="shortcuts-row">
                    <span>上一条 Memo</span>
                    <span className="shortcut-badge">{kbd('⌥ ↑ 或 ⌘ ⇧ J')}</span>
                  </div>
                  <div className="shortcuts-row">
                    <span>删除当前 Memo</span>
                    <span className="shortcut-badge">{kbd('⌘ D')}</span>
                  </div>
                  <div className="shortcuts-row">
                    <span>全局记录搜索</span>
                    <span className="shortcut-badge">{kbd('⌘ K')}</span>
                  </div>
                </div>
              </section>

              <section>
                <div className="shortcuts-section-title">视图与书写模式</div>
                <div className="shortcuts-grid">
                  <div className="shortcuts-row">
                    <span>纯编辑模式</span>
                    <span className="shortcut-badge">{kbd('⌘ 1')}</span>
                  </div>
                  <div className="shortcuts-row">
                    <span>双栏分栏模式</span>
                    <span className="shortcut-badge">{kbd('⌘ 2 或 ⌘ \\')}</span>
                  </div>
                  <div className="shortcuts-row">
                    <span>纯预览模式</span>
                    <span className="shortcut-badge">{kbd('⌘ 3')}</span>
                  </div>
                  <div className="shortcuts-row">
                    <span>打字机滚动模式</span>
                    <span className="shortcut-badge">{kbd('⌘ ⌥ T')}</span>
                  </div>
                  <div className="shortcuts-row">
                    <span>专注写作禅模式</span>
                    <span className="shortcut-badge">{kbd('⌘ ⇧ F')}</span>
                  </div>
                  <div className="shortcuts-row">
                    <span>调整字号（增大 / 减小 / 重置）</span>
                    <span className="shortcut-badge">{kbd('⌘ + / ⌘ - / ⌘ 0')}</span>
                  </div>
                </div>
              </section>

              <section>
                <div className="shortcuts-section-title">编辑与本地协同</div>
                <div className="shortcuts-grid">
                  <div className="shortcuts-row">
                    <span>文内查找与替换</span>
                    <span className="shortcut-badge">{kbd('⌘ F')}</span>
                  </div>
                  <div className="shortcuts-row">
                    <span>引用 Memo 文章</span>
                    <span className="shortcut-badge">[[ / 【【 / @</span>
                  </div>
                  <div className="shortcuts-row">
                    <span>高亮选中文本</span>
                    <span className="shortcut-badge">{kbd('⌘ ⇧ H')}</span>
                  </div>
                  <div className="shortcuts-row">
                    <span>复制为富文本</span>
                    <span className="shortcut-badge">{kbd('⌘ ⌥ C')}</span>
                  </div>
                  <div className="shortcuts-row">
                    <span>导出 Memo（HTML / PDF / 长图）</span>
                    <span className="shortcut-badge">{kbd('⇧ ⌘ E')}</span>
                  </div>
                  <div className="shortcuts-row">
                    <span>增大 / 减小 / 默认字号</span>
                    <span className="shortcut-badge">{kbd('⌘ =')} / {kbd('⌘ -')} / {kbd('⌘ 0')}</span>
                  </div>
                  <div className="shortcuts-row">
                    <span>{revealLabel}</span>
                    <span className="shortcut-badge">{kbd('⌘ ⌥ R')}</span>
                  </div>
                  <div className="shortcuts-row">
                    <span>在外部应用打开</span>
                    <span className="shortcut-badge">{kbd('⌘ ⌥ O')}</span>
                  </div>
                </div>
              </section>
            </div>
          </div>
        </div>
      )}
      {message && <div className="main-toast" role="status">{message}</div>}
      {reviewingConflict && <MemoConflictDialog key={reviewingConflict.recordId} conflict={reviewingConflict}
        onCancel={() => setReviewingConflict(null)} onResolve={finishConflict} />}
    </div>
  )
}
