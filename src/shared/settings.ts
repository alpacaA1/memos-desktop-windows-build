import type {
  CaptureMode,
  ExtensionSettings,
  FloatingLauncherSettings,
  MemoFontFamily,
  MemoFontSize,
  MemoSortDirection,
  MemoSortField,
  MemoSortPreference,
  MemoTypographyPreferences,
  SavedMemoEntry,
  TodoItem,
  PlanItem,
  PlanTag,
} from './types'
import {
  DEFAULT_REPO_OWNER,
  DEFAULT_REPO_NAME,
  DEFAULT_REPO_BRANCH,
  DEFAULT_MEMOS_PATH,
} from './config'
import { storage } from './storage-adapter'
import { getRecordList, mutateRecordList } from './local-record-store'
import { applyGlobalUiFont, isValidLocalFontName, isValidMemoFontFamily } from './fonts'

const SETTINGS_KEY = 'memos_settings'
const CAPTURED_SELECTION_KEY = 'memos_captured_selection'
const PENDING_CAPTURE_MODE_KEY = 'memos_pending_capture_mode'
const TODO_VISIBLE_WEEKDAYS_KEY = 'memos_todo_visible_weekdays'
const MEMO_SORT_PREFERENCE_KEY = 'memos_sort_preference'
const MEMO_TYPOGRAPHY_KEY = 'memos_typography_preferences'
const MEMO_FOLDERS_KEY = 'memos_folders_list'
const FOOTPRINT_AMAP_KEY = 'memos_footprint_amap_key'
export const TODO_WEEKDAYS = [1, 2, 3, 4, 5, 6, 0] as const
export const MEMO_FONT_SIZES: readonly MemoFontSize[] = [13, 14, 15, 16, 17, 18] as const
export const FLOATING_LAUNCHER_ENABLED_KEY = 'memos_floating_launcher_enabled'
export const FLOATING_LAUNCHER_SITE_PREFIX = 'memos_floating_launcher_site:'

/** 默认设置 */
export function getDefaultSettings(): ExtensionSettings {
  return {
    token: '',
    owner: DEFAULT_REPO_OWNER,
    repo: DEFAULT_REPO_NAME,
    branch: DEFAULT_REPO_BRANCH,
    memosPath: DEFAULT_MEMOS_PATH,
    localMemosDir: '~/Documents/Memos',
    blurBehavior: 'none',
  }
}

/** 本机可选的高德 Web 服务 Key（仅存本机，不进同步日志与备份） */
export async function getAmapApiKey(): Promise<string> {
  const result = await storage.get(FOOTPRINT_AMAP_KEY)
  const raw = result[FOOTPRINT_AMAP_KEY]
  return typeof raw === 'string' ? raw.trim() : ''
}

export async function saveAmapApiKey(rawKey: string): Promise<string> {
  const cleaned = rawKey.trim()
  if (cleaned && (cleaned.length > 128 || !/^[A-Za-z0-9]+$/.test(cleaned))) {
    throw new Error('高德 Web 服务 Key 只能包含英文字母和数字')
  }
  await storage.set({ [FOOTPRINT_AMAP_KEY]: cleaned })
  if (typeof window !== 'undefined') window.dispatchEvent(new Event('memos_amap_key_changed'))
  return cleaned
}

/** 读取设置 */
export async function getSettings(): Promise<ExtensionSettings> {
  const result = await storage.get(SETTINGS_KEY)
  const stored = result[SETTINGS_KEY]
  if (!stored) {
    return getDefaultSettings()
  }
  return { ...getDefaultSettings(), ...stored }
}

/** 保存设置 */
export async function saveSettings(settings: ExtensionSettings): Promise<void> {
  await storage.set({ [SETTINGS_KEY]: settings })
}

/** 本机周视图偏好，独立于 Todo 记录及同步日志。星期使用 Date.getDay() 的编号。 */
export async function getTodoVisibleWeekdays(): Promise<number[]> {
  const result = await storage.get(TODO_VISIBLE_WEEKDAYS_KEY)
  const value: unknown = result[TODO_VISIBLE_WEEKDAYS_KEY]
  if (!Array.isArray(value) || !value.length || value.some((day) => !Number.isInteger(day) || day < 0 || day > 6)) {
    return [...TODO_WEEKDAYS]
  }
  return TODO_WEEKDAYS.filter((day) => value.includes(day))
}

export async function saveTodoVisibleWeekdays(days: readonly number[]): Promise<void> {
  if (!days.length || days.some((day) => !Number.isInteger(day) || day < 0 || day > 6)) {
    throw new Error('至少选择一个有效的星期')
  }
  await storage.set({ [TODO_VISIBLE_WEEKDAYS_KEY]: TODO_WEEKDAYS.filter((day) => days.includes(day)) })
  if (typeof window !== 'undefined') window.dispatchEvent(new Event('memos_todo_view_changed'))
}

const VALID_SORT_FIELDS: readonly MemoSortField[] = ['savedAt', 'updatedAt', 'title']
const VALID_SORT_DIRECTIONS: readonly MemoSortDirection[] = ['desc', 'asc']

export function getDefaultMemoSortPreference(): MemoSortPreference {
  return { field: 'savedAt', direction: 'desc' }
}

/** 本机 Memo 列表排序偏好，独立于 Memo 记录与同步日志。 */
export async function getMemoSortPreference(): Promise<MemoSortPreference> {
  const result = await storage.get(MEMO_SORT_PREFERENCE_KEY)
  const raw = result[MEMO_SORT_PREFERENCE_KEY]
  if (!raw || typeof raw !== 'object') return getDefaultMemoSortPreference()
  const candidate = raw as Partial<MemoSortPreference>
  if (!VALID_SORT_FIELDS.includes(candidate.field as MemoSortField) || !VALID_SORT_DIRECTIONS.includes(candidate.direction as MemoSortDirection)) {
    return getDefaultMemoSortPreference()
  }
  return { field: candidate.field as MemoSortField, direction: candidate.direction as MemoSortDirection }
}

export async function saveMemoSortPreference(preference: MemoSortPreference): Promise<void> {
  if (!VALID_SORT_FIELDS.includes(preference.field) || !VALID_SORT_DIRECTIONS.includes(preference.direction)) {
    throw new Error('排序配置无效')
  }
  await storage.set({ [MEMO_SORT_PREFERENCE_KEY]: { field: preference.field, direction: preference.direction } })
  if (typeof window !== 'undefined') window.dispatchEvent(new Event('memos_sort_preference_changed'))
}

export function getDefaultMemoTypographyPreferences(): MemoTypographyPreferences {
  return { fontFamily: 'system', fontSize: 17 }
}

/** 本机全局界面与 Memo 阅读/编辑字体及字号偏好。 */
export async function getMemoTypographyPreferences(): Promise<MemoTypographyPreferences> {
  const result = await storage.get(MEMO_TYPOGRAPHY_KEY)
  const raw = result[MEMO_TYPOGRAPHY_KEY]
  if (!raw || typeof raw !== 'object') return getDefaultMemoTypographyPreferences()
  const candidate = raw as Partial<MemoTypographyPreferences>
  if (!isValidMemoFontFamily(candidate.fontFamily) || !MEMO_FONT_SIZES.includes(candidate.fontSize as MemoFontSize)) {
    return getDefaultMemoTypographyPreferences()
  }
  const normalizedFontFamily = (candidate.fontFamily as string).trim() as MemoFontFamily
  const normalizedUiFont = isValidLocalFontName(candidate.uiFontFamily) ? candidate.uiFontFamily.trim() : undefined
  return normalizedUiFont
    ? { uiFontFamily: normalizedUiFont, fontFamily: normalizedFontFamily, fontSize: candidate.fontSize as MemoFontSize }
    : { fontFamily: normalizedFontFamily, fontSize: candidate.fontSize as MemoFontSize }
}

export async function saveMemoTypographyPreferences(preferences: MemoTypographyPreferences): Promise<void> {
  if (!isValidMemoFontFamily(preferences.fontFamily) || !MEMO_FONT_SIZES.includes(preferences.fontSize)) {
    throw new Error('字体或字号配置无效')
  }
  if (preferences.uiFontFamily !== undefined && preferences.uiFontFamily !== '' && !isValidLocalFontName(preferences.uiFontFamily)) {
    throw new Error('界面字体配置无效')
  }
  const normalizedFontFamily = preferences.fontFamily.trim() as MemoFontFamily
  const normalizedUiFont = isValidLocalFontName(preferences.uiFontFamily) ? preferences.uiFontFamily.trim() : undefined
  const next: MemoTypographyPreferences = normalizedUiFont
    ? { uiFontFamily: normalizedUiFont, fontFamily: normalizedFontFamily, fontSize: preferences.fontSize }
    : { fontFamily: normalizedFontFamily, fontSize: preferences.fontSize }
  await storage.set({ [MEMO_TYPOGRAPHY_KEY]: next })
  applyGlobalUiFont(next.uiFontFamily)
  if (typeof window !== 'undefined') window.dispatchEvent(new Event('memos_typography_changed'))
}

/** 初始化本机全局字体并在同窗口/跨窗口变更时实时同步。 */
export async function initFonts(): Promise<void> {
  const sync = async () => {
    const prefs = await getMemoTypographyPreferences()
    applyGlobalUiFont(prefs.uiFontFamily)
  }
  await sync()
  if (typeof window !== 'undefined') {
    window.addEventListener('memos_typography_changed', () => { void sync().catch(() => {}) })
    window.addEventListener('storage', (event) => {
      if (!event.key || event.key === MEMO_TYPOGRAPHY_KEY) {
        void sync().catch(() => {})
      }
    })
  }
}

/** 读取页面内悬浮入口设置 */
export async function getFloatingLauncherSettings(): Promise<FloatingLauncherSettings> {
  const result = await storage.get(null)
  const hiddenSites = Object.entries(result)
    .filter(([key, value]) => key.startsWith(FLOATING_LAUNCHER_SITE_PREFIX) && value === true)
    .map(([key]) => decodeFloatingSiteKey(key))
    .filter((site): site is string => Boolean(site))
    .sort()

  return {
    enabled: result[FLOATING_LAUNCHER_ENABLED_KEY] !== false,
    hiddenSites,
  }
}

/** 设置是否在网页中显示悬浮入口 */
export async function setFloatingLauncherEnabled(enabled: boolean): Promise<void> {
  await storage.set({
    [FLOATING_LAUNCHER_ENABLED_KEY]: enabled,
  })
}

/** 在指定网站隐藏悬浮入口 */
export async function hideFloatingLauncherOnSite(site: string): Promise<void> {
  if (!site) return
  await storage.set({
    [getFloatingSiteStorageKey(site)]: true,
  })
}

/** 恢复指定网站的悬浮入口 */
export async function showFloatingLauncherOnSite(site: string): Promise<void> {
  if (!site) return
  await storage.remove(getFloatingSiteStorageKey(site))
}

function getFloatingSiteStorageKey(site: string): string {
  return `${FLOATING_LAUNCHER_SITE_PREFIX}${encodeURIComponent(site)}`
}

function decodeFloatingSiteKey(key: string): string | null {
  try {
    return decodeURIComponent(key.slice(FLOATING_LAUNCHER_SITE_PREFIX.length)) || null
  } catch {
    return null
  }
}

/** 检查是否已可用（纯本地存储模式下始终可用） */
export async function isConfigured(): Promise<boolean> {
  return true
}

/** 读取本地保存的 memo 列表 */
export async function getSavedMemos(): Promise<SavedMemoEntry[]> {
  return getRecordList('memo')
}

/** 追加或保存一条 memo 到本地存储 */
export async function addSavedMemo(entry: SavedMemoEntry): Promise<SavedMemoEntry> {
  const now = new Date().toISOString()
  const proposedId = entry.id || `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
  return mutateRecordList('memo', (list) => {
    const index = list.findIndex((item) => Boolean(entry.id) && item.id === entry.id || item.path === entry.path)
    const result = { ...(index >= 0 ? list[index] : {}), ...entry,
      id: index >= 0 ? list[index].id || proposedId : proposedId, updatedAt: entry.updatedAt || now }
    if (index >= 0) list[index] = result
    else list.unshift(result)
    return { list, result }
  })
}

const RESERVED_MEMO_ROOT_FOLDERS = new Set(['全部', '全部 Memo', '未分类'])

/** 规范化单级文件夹名称段（去除首尾空白、路径分隔符与非法路径段） */
export function normalizeMemoFolderSegment(name: string): string {
  const clean = name.replace(/[/\\\x00]/g, '').trim()
  if (!clean || clean === '.' || clean === '..') return ''
  return clean
}

/** 规范化多级文件夹路径（以 `/` 分隔，去除空段、首尾空白与非法段） */
export function normalizeMemoFolderName(name: string): string {
  return name
    .replace(/[\\\x00]/g, '')
    .split('/')
    .map((part) => part.trim())
    .filter((part) => part.length > 0 && part !== '.' && part !== '..')
    .join('/')
}

/** 检查文件夹路径是否命中系统保留根分组名称 */
export function isReservedMemoFolderName(name: string): boolean {
  const clean = normalizeMemoFolderName(name)
  if (!clean) return false
  const root = clean.split('/')[0]
  return RESERVED_MEMO_ROOT_FOLDERS.has(clean) || RESERVED_MEMO_ROOT_FOLDERS.has(root)
}

/** 获取文件夹的父路径（根目录返回 null） */
export function getMemoFolderParent(folder: string): string | null {
  const clean = normalizeMemoFolderName(folder)
  const index = clean.lastIndexOf('/')
  return index === -1 ? null : clean.slice(0, index)
}

/** 获取文件夹最后一级显示名称 */
export function getMemoFolderBaseName(folder: string): string {
  const clean = normalizeMemoFolderName(folder)
  const index = clean.lastIndexOf('/')
  return index === -1 ? clean : clean.slice(index + 1)
}

/** 获取文件夹由浅到深的所有祖先路径 */
export function getMemoFolderAncestors(folder: string): string[] {
  const clean = normalizeMemoFolderName(folder)
  if (!clean) return []
  const parts = clean.split('/')
  const ancestors: string[] = []
  for (let i = 1; i < parts.length; i++) {
    ancestors.push(parts.slice(0, i).join('/'))
  }
  return ancestors
}

/** 判断 folder 是否与 ancestor 相同或为其子文件夹 */
export function isMemoFolderSameOrDescendant(folder: string, ancestor: string): boolean {
  const cleanFolder = normalizeMemoFolderName(folder)
  const cleanAncestor = normalizeMemoFolderName(ancestor)
  if (!cleanFolder || !cleanAncestor) return false
  return cleanFolder === cleanAncestor || cleanFolder.startsWith(`${cleanAncestor}/`)
}

/** 替换文件夹路径前缀（用于重命名或移动子树） */
export function replaceMemoFolderPrefix(folder: string, from: string, to: string): string {
  const cleanFolder = normalizeMemoFolderName(folder)
  const cleanFrom = normalizeMemoFolderName(from)
  const cleanTo = normalizeMemoFolderName(to)
  if (cleanFolder === cleanFrom) return cleanTo
  if (cleanFolder.startsWith(`${cleanFrom}/`)) {
    return `${cleanTo}${cleanFolder.slice(cleanFrom.length)}`
  }
  return cleanFolder
}

function sanitizeMemoFolderList(rawList: readonly unknown[]): string[] {
  const seen = new Set<string>()
  const folders: string[] = []
  for (const item of rawList) {
    if (typeof item !== 'string') continue
    const clean = normalizeMemoFolderName(item)
    if (!clean || isReservedMemoFolderName(clean)) continue
    for (const ancestor of getMemoFolderAncestors(clean)) {
      if (!seen.has(ancestor)) {
        seen.add(ancestor)
        folders.push(ancestor)
      }
    }
    if (!seen.has(clean)) {
      seen.add(clean)
      folders.push(clean)
    }
  }
  return folders
}

/** 读取本机自定义 Memo 文件夹列表 */
export async function getMemoFolders(): Promise<string[]> {
  const result = await storage.get(MEMO_FOLDERS_KEY)
  const raw = result[MEMO_FOLDERS_KEY]
  if (!Array.isArray(raw)) return []
  return sanitizeMemoFolderList(raw)
}

/** 保存本机自定义 Memo 文件夹列表 */
export async function saveMemoFolders(folders: readonly string[]): Promise<string[]> {
  const next = sanitizeMemoFolderList(folders)
  await storage.set({ [MEMO_FOLDERS_KEY]: next })
  if (typeof window !== 'undefined') window.dispatchEvent(new Event('memos_folders_changed'))
  return next
}

/** 按 path 或 id 更新本地 memo 条目 */
export async function updateSavedMemo(
  pathOrId: string,
  patch: Partial<Omit<SavedMemoEntry, 'path'>>,
): Promise<SavedMemoEntry | null> {
  return mutateRecordList('memo', (list) => {
    let updated: SavedMemoEntry | null = null
    const next = list.map((item) => {
      if (item.id !== pathOrId && item.path !== pathOrId) return item
      const value = { ...item, ...patch, id: item.id, updatedAt: new Date().toISOString() }
      if (!value.folder) delete value.folder
      if (value.pinned === undefined) delete value.pinned
      updated = value
      return value
    })
    return { list: next, result: updated }
  })
}

/** 重命名或移动文件夹（含子文件夹），并在单个事务中同步更新受影响 Memo 的 folder 字段 */
export async function renameMemoFolder(
  oldName: string,
  newName: string,
): Promise<{ folders: string[]; updatedMemos: SavedMemoEntry[] }> {
  const isUnfiled = oldName === '__unfiled__' || normalizeMemoFolderName(oldName) === '未分类'
  const from = isUnfiled ? '' : normalizeMemoFolderName(oldName)
  const to = normalizeMemoFolderName(newName)
  if ((!isUnfiled && !from) || !to) throw new Error('文件夹名称不能为空')
  if (isReservedMemoFolderName(to)) throw new Error('不能使用系统保留分组名称')
  if (!isUnfiled && from !== to && isMemoFolderSameOrDescendant(to, from)) {
    throw new Error('不能将文件夹移入自身或子文件夹')
  }
  const currentFolders = await getMemoFolders()
  if (!isUnfiled && from !== to) {
    const outsideFolders = new Set(
      currentFolders.filter((item) => !isMemoFolderSameOrDescendant(item, from)),
    )
    if (outsideFolders.has(to)) {
      throw new Error('同名文件夹已存在')
    }
    for (const item of currentFolders) {
      if (isMemoFolderSameOrDescendant(item, from)) {
        const rewritten = replaceMemoFolderPrefix(item, from, to)
        if (outsideFolders.has(rewritten)) {
          throw new Error('目标位置已存在同名子文件夹')
        }
      }
    }
  } else if (isUnfiled && currentFolders.includes(to)) {
    throw new Error('同名文件夹已存在')
  }
  const updatedMemos = await mutateRecordList('memo', (list) => {
    if (!isUnfiled && from !== to) {
      const outsideMemoFolders = new Set<string>()
      for (const memo of list) {
        const memoFolder = memo.folder ? normalizeMemoFolderName(memo.folder) : ''
        if (!memoFolder || isMemoFolderSameOrDescendant(memoFolder, from)) continue
        outsideMemoFolders.add(memoFolder)
        for (const ancestor of getMemoFolderAncestors(memoFolder)) {
          if (!isMemoFolderSameOrDescendant(ancestor, from)) outsideMemoFolders.add(ancestor)
        }
      }
      if (outsideMemoFolders.has(to)) {
        throw new Error('同名文件夹已存在')
      }
      for (const memo of list) {
        const memoFolder = memo.folder ? normalizeMemoFolderName(memo.folder) : ''
        if (memoFolder && isMemoFolderSameOrDescendant(memoFolder, from)) {
          const rewritten = replaceMemoFolderPrefix(memoFolder, from, to)
          if (outsideMemoFolders.has(rewritten)) {
            throw new Error('目标位置已存在同名子文件夹')
          }
        }
      }
    }
    const changed: SavedMemoEntry[] = []
    const updatedAt = new Date().toISOString()
    const next = list.map((memo) => {
      const memoFolder = memo.folder ? normalizeMemoFolderName(memo.folder) : ''
      if (isUnfiled) {
        if (memoFolder !== '') return memo
        const updated = { ...memo, folder: to, updatedAt }
        changed.push(updated)
        return updated
      }
      if (!isMemoFolderSameOrDescendant(memoFolder, from)) return memo
      const rewritten = replaceMemoFolderPrefix(memoFolder, from, to)
      if (rewritten === memoFolder && memo.folder === rewritten) return memo
      const updated = { ...memo, folder: rewritten, updatedAt }
      changed.push(updated)
      return updated
    })
    return { list: next, result: changed }
  })
  const hasFromInList = currentFolders.some((item) => isMemoFolderSameOrDescendant(item, from))
  const nextFolders = isUnfiled
    ? (currentFolders.includes(to) ? currentFolders : [...currentFolders, to])
    : hasFromInList
      ? currentFolders.map((item) => (
          isMemoFolderSameOrDescendant(item, from) ? replaceMemoFolderPrefix(item, from, to) : item
        ))
      : [...currentFolders, to]
  const folders = await saveMemoFolders(nextFolders)
  return { folders, updatedMemos }
}

/** 删除文件夹及其子文件夹，并清除对应 Memo 的 folder 字段（不删除 Memo 本身） */
export async function deleteMemoFolder(
  folderName: string,
): Promise<{ folders: string[]; updatedMemos: SavedMemoEntry[] }> {
  const target = normalizeMemoFolderName(folderName)
  if (!target) throw new Error('文件夹名称无效')
  const updatedMemos = await mutateRecordList('memo', (list) => {
    const changed: SavedMemoEntry[] = []
    const updatedAt = new Date().toISOString()
    const next = list.map((memo) => {
      const memoFolder = memo.folder ? normalizeMemoFolderName(memo.folder) : ''
      if (!isMemoFolderSameOrDescendant(memoFolder, target)) return memo
      const updated = { ...memo, updatedAt }
      delete updated.folder
      changed.push(updated)
      return updated
    })
    return { list: next, result: changed }
  })
  const currentFolders = await getMemoFolders()
  const folders = await saveMemoFolders(
    currentFolders.filter((item) => !isMemoFolderSameOrDescendant(item, target)),
  )
  return { folders, updatedMemos }
}

/** 按 path 或 id 删除本地 memo 条目 */
export async function deleteSavedMemo(pathOrId: string): Promise<void> {
  await mutateRecordList('memo', (list) => ({ list: list.filter((item) => item.id !== pathOrId && item.path !== pathOrId), result: undefined }))
}

/** 一批标签修改与待同步事件共同提交；选中的记录缺失时整批拒绝。 */
export async function addTagsToMemos(entries: Pick<SavedMemoEntry, 'path' | 'id'>[], tags: string[]): Promise<SavedMemoEntry[]> {
  const selected = new Map(entries.map((entry) => [entry.id || entry.path, entry]))
  const additions = [...new Set(tags.map((tag) => tag.trim().replace(/^#/, '')).filter(Boolean))]
  if (!selected.size || !additions.length) throw new Error('请选择 Memo 并填写标签')
  return mutateRecordList('memo', (list) => {
    if ([...selected.values()].some(({ path, id }) => !list.some((memo) => memo.path === path && memo.id === id))) throw new Error('选中的 Memo 已发生变化，请重新选择')
    const matches = (memo: SavedMemoEntry) => { const entry = selected.get(memo.id || memo.path); return entry?.path === memo.path && entry.id === memo.id }
    const updatedAt = new Date().toISOString()
    const next = list.map((memo) => matches(memo)
      ? { ...memo, tags: [...new Set([...memo.tags, ...additions])], updatedAt } : memo)
    return { list: next, result: next.filter(matches) }
  })
}

/** 批量移动一批 Memo 到指定文件夹（或移出文件夹），在单个事务中核对 ID 与路径后原子提交。 */
export async function moveMemosToFolder(
  entries: Pick<SavedMemoEntry, 'path' | 'id'>[],
  targetFolder: string | undefined,
): Promise<SavedMemoEntry[]> {
  const selected = new Map(entries.map((entry) => [entry.id || entry.path, entry]))
  if (!selected.size) throw new Error('请选择 Memo')
  const normalized = targetFolder ? normalizeMemoFolderName(targetFolder) : undefined
  if (normalized && isReservedMemoFolderName(normalized)) {
    throw new Error('不能使用系统保留分组名称')
  }
  return mutateRecordList('memo', (list) => {
    if ([...selected.values()].some(({ path, id }) => !list.some((memo) => memo.path === path && memo.id === id))) {
      throw new Error('选中的 Memo 已发生变化，请重新选择')
    }
    const matches = (memo: SavedMemoEntry) => {
      const entry = selected.get(memo.id || memo.path)
      return entry?.path === memo.path && entry.id === memo.id
    }
    const updatedAt = new Date().toISOString()
    const changed: SavedMemoEntry[] = []
    const next = list.map((memo) => {
      if (!matches(memo)) return memo
      const current = memo.folder ? normalizeMemoFolderName(memo.folder) : undefined
      if (current === normalized && memo.folder === normalized) {
        changed.push(memo)
        return memo
      }
      const updated = { ...memo, updatedAt }
      if (normalized) updated.folder = normalized
      else delete updated.folder
      changed.push(updated)
      return updated
    })
    return { list: next, result: changed }
  })
}

/** 批量删除一批 Memo，在单个事务中核对 ID 与路径后原子提交，并返回被删除的记录快照。 */
export async function deleteMemosBatch(
  entries: Pick<SavedMemoEntry, 'path' | 'id'>[],
): Promise<SavedMemoEntry[]> {
  const selected = new Map(entries.map((entry) => [entry.id || entry.path, entry]))
  if (!selected.size) throw new Error('请选择 Memo')
  return mutateRecordList('memo', (list) => {
    if ([...selected.values()].some(({ path, id }) => !list.some((memo) => memo.path === path && memo.id === id))) {
      throw new Error('选中的 Memo 已发生变化，请重新选择')
    }
    const matches = (memo: SavedMemoEntry) => {
      const entry = selected.get(memo.id || memo.path)
      return entry?.path === memo.path && entry.id === memo.id
    }
    const removed = list.filter(matches)
    const next = list.filter((memo) => !matches(memo))
    return { list: next, result: removed }
  })
}

/** 保存右键菜单捕获的选区数据 */
export async function setCapturedSelection(data: {
  text: string
  pageTitle: string
  pageUrl: string
}): Promise<void> {
  await storage.set({ [CAPTURED_SELECTION_KEY]: data })
}

/** 读取并清除捕获的选区数据 */
export async function consumeCapturedSelection(): Promise<{
  text: string
  pageTitle: string
  pageUrl: string
} | null> {
  const result = await storage.get(CAPTURED_SELECTION_KEY)
  const data = result[CAPTURED_SELECTION_KEY] || null
  if (data) {
    await storage.remove(CAPTURED_SELECTION_KEY)
  }
  return data
}

/** 设置下次打开 Popup 时默认选中的记录模式 */
export async function setPendingCaptureMode(mode: CaptureMode): Promise<void> {
  await storage.set({ [PENDING_CAPTURE_MODE_KEY]: mode })
}

/** 读取并清除下次打开 Popup 时默认选中的记录模式 */
export async function consumePendingCaptureMode(): Promise<CaptureMode | null> {
  const result = await storage.get(PENDING_CAPTURE_MODE_KEY)
  const mode = result[PENDING_CAPTURE_MODE_KEY] || null
  if (mode) {
    await storage.remove(PENDING_CAPTURE_MODE_KEY)
  }
  return mode === 'memo' || mode === 'todo' ? mode : null
}

/** 读取本地 Todo 列表 */
export async function getTodoItems(): Promise<TodoItem[]> {
  return getRecordList('todo')
}

/** 添加一条 Todo，并默认排在同日未完成待办的最前面 */
export async function addTodoItem(item: TodoItem): Promise<TodoItem> {
  return mutateRecordList('todo', (list) => {
    const others = list.filter((entry) => entry.id !== item.id)
    const sameDayOpenTodos = others.filter((entry) => entry.date === item.date && !entry.completed)
    const lowestOrder = Math.min(0, ...sameDayOpenTodos.map((entry) => entry.sortOrder ?? 0))
    const result = item.completed ? item : { ...item, sortOrder: lowestOrder - 1 }
    return { list: [result, ...others], result }
  })
}

/** 更新一条 Todo */
export async function updateTodoItem(
  id: string,
  patch: Partial<Pick<TodoItem, 'text' | 'date' | 'completed' | 'sortOrder'>>,
): Promise<TodoItem | null> {
  return mutateRecordList('todo', (list) => {
    const next = list.map((item) => item.id === id ? { ...item, ...patch, updatedAt: new Date().toISOString() } : item)
    return { list: next, result: next.find((item) => item.id === id) || null }
  })
}

/** 持久化一组 Todo 的手动排序 */
export async function reorderTodoItems(ids: string[]): Promise<TodoItem[]> {
  return mutateRecordList('todo', (list) => {
    const order = new Map(ids.map((id, index) => [id, index]))
    const next = list.map((item) => {
      const sortOrder = order.get(item.id)
      return sortOrder === undefined ? item : { ...item, sortOrder }
    })
    return { list: next, result: next }
  })
}

/** 删除一条 Todo */
export async function deleteTodoItem(id: string): Promise<void> {
  await mutateRecordList('todo', (list) => ({ list: list.filter((item) => item.id !== id), result: undefined }))
}

/** 批量改期保持正文、完成状态和 Plan 关联，作为一个不可变事务提交。 */
export async function rescheduleTodoItems(ids: string[], date: string): Promise<TodoItem[]> {
  const selected = new Set(ids)
  if (!selected.size) throw new Error('请选择 Todo')
  if (date && (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(date)) || new Date(`${date}T00:00:00Z`).toISOString().slice(0, 10) !== date)) throw new Error('日期无效')
  return mutateRecordList('todo', (list) => {
    if ([...selected].some((id) => !list.some((item) => item.id === id))) throw new Error('选中的 Todo 已发生变化，请重新选择')
    const updatedAt = new Date().toISOString()
    const order = new Map([false, true].map((completed) => [completed,
      Math.min(0, ...list.filter((item) => item.date === date && item.completed === completed && !selected.has(item.id)).map((item) => item.sortOrder ?? 0)) - selected.size]))
    const next = list.map((item) => {
      if (!selected.has(item.id)) return item
      const sortOrder = order.get(item.completed)!
      order.set(item.completed, sortOrder + 1)
      return { ...item, date, sortOrder, updatedAt }
    })
    return { list: next, result: next }
  })
}

/** 桌面端 Plan 模块的数据。照片正文单独保存在 IndexedDB。 */
export async function getPlanItems(): Promise<PlanItem[]> {
  return getRecordList('plan')
}

export async function getPlanTags(): Promise<PlanTag[]> {
  return getRecordList('tag')
}

export async function addPlanTag(tag: PlanTag): Promise<void> {
  await mutateRecordList('tag', (list) => ({ list: [...list.filter((item) => item.id !== tag.id), tag], result: undefined }))
}

export async function addPlanItem(item: PlanItem): Promise<void> {
  await mutateRecordList('plan', (list) => ({ list: [item, ...list.filter((entry) => entry.id !== item.id)], result: undefined }))
}

export async function updatePlanItem(
  id: string,
  patch: Partial<Omit<PlanItem, 'id' | 'createdAt'>>,
): Promise<PlanItem | null> {
  return mutateRecordList('plan', (list) => {
    let updated: PlanItem | null = null
    const next = list.map((item) => {
      if (item.id !== id) return item
      const value = { ...item, ...patch, updatedAt: new Date().toISOString() }
      updated = value
      return value
    })
    return { list: next, result: updated }
  })
}

export async function deletePlanItem(id: string): Promise<void> {
  await mutateRecordList('plan', (list) => ({ list: list.filter((item) => item.id !== id), result: undefined }))
}

/** 在每次日志提交重试时核对编辑时的快照，防止移动端草稿覆盖后来收到的修改。 */
export function samePlanSnapshot(first: PlanItem | null, second: PlanItem | null): boolean {
  const stable = (value: unknown): string => {
    if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`
    if (value && typeof value === 'object') return `{${Object.entries(value).filter(([, entry]) => entry !== undefined)
      .sort(([a], [b]) => a.localeCompare(b)).map(([key, entry]) => `${JSON.stringify(key)}:${stable(entry)}`).join(',')}}`
    return JSON.stringify(value) ?? 'null'
  }
  return stable(first) === stable(second)
}

export async function savePlanItemIfCurrent(expected: PlanItem | null, item: PlanItem): Promise<PlanItem> {
  return mutateRecordList('plan', (list) => {
    const current = list.find((entry) => entry.id === item.id)
    if (!samePlanSnapshot(current ?? null, expected)) {
      throw new Error('这条心动已在其他地方修改，草稿已保留，请复制内容后重新打开')
    }
    const next = { ...item, updatedAt: new Date().toISOString() }
    return { list: current ? list.map((entry) => entry.id === item.id ? next : entry) : [next, ...list], result: next }
  })
}

export async function deletePlanItemIfCurrent(expected: PlanItem): Promise<void> {
  await mutateRecordList('plan', (list) => {
    if (!samePlanSnapshot(list.find((item) => item.id === expected.id) ?? null, expected)) {
      throw new Error('这条心动已在其他地方修改，请重新查看后再删除')
    }
    return { list: list.filter((item) => item.id !== expected.id), result: undefined }
  })
}

export function sameMemoSnapshot(first: SavedMemoEntry | null, second: SavedMemoEntry | null): boolean {
  const stable = (value: unknown): string => {
    if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`
    if (value && typeof value === 'object') return `{${Object.entries(value).filter(([, entry]) => entry !== undefined)
      .sort(([a], [b]) => a.localeCompare(b)).map(([key, entry]) => `${JSON.stringify(key)}:${stable(entry)}`).join(',')}}`
    return JSON.stringify(value) ?? 'null'
  }
  return stable(first) === stable(second)
}

export async function saveMemoItemIfCurrent(expected: SavedMemoEntry | null, item: SavedMemoEntry): Promise<SavedMemoEntry> {
  const proposedId = item.id || `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
  return mutateRecordList('memo', (list) => {
    const current = list.find((entry) => Boolean(item.id) && entry.id === item.id || entry.path === item.path)
    if (!sameMemoSnapshot(current ?? null, expected)) {
      throw new Error('这条 Memo 已在其他地方修改，请复制内容后重新打开')
    }
    const next: SavedMemoEntry & { id: string } = {
      ...item,
      id: current?.id || proposedId,
      updatedAt: new Date().toISOString(),
    }
    if (!next.folder) delete next.folder
    if (next.pinned === undefined) delete next.pinned
    if (!next.photoIds?.length) delete next.photoIds
    return {
      list: current
        ? list.map((entry) => (entry.id === current.id && entry.path === current.path ? next : entry))
        : [next, ...list],
      result: next,
    }
  })
}

export async function deleteMemoItemIfCurrent(expected: SavedMemoEntry): Promise<void> {
  await mutateRecordList('memo', (list) => {
    const current = list.find((item) => Boolean(expected.id) && item.id === expected.id || item.path === expected.path)
    if (!sameMemoSnapshot(current ?? null, expected)) {
      throw new Error('这条 Memo 已在其他地方修改，请重新查看后再删除')
    }
    return {
      list: list.filter((item) => !(Boolean(expected.id) && item.id === expected.id || item.path === expected.path)),
      result: undefined,
    }
  })
}
