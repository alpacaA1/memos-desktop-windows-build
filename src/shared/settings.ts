import type {
  CaptureMode,
  ExtensionSettings,
  FloatingLauncherSettings,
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

const SETTINGS_KEY = 'memos_settings'
const CAPTURED_SELECTION_KEY = 'memos_captured_selection'
const PENDING_CAPTURE_MODE_KEY = 'memos_pending_capture_mode'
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
      updated = value
      return value
    })
    return { list: next, result: updated }
  })
}

/** 按 path 或 id 删除本地 memo 条目 */
export async function deleteSavedMemo(pathOrId: string): Promise<void> {
  await mutateRecordList('memo', (list) => ({ list: list.filter((item) => item.id !== pathOrId && item.path !== pathOrId), result: undefined }))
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
