/** Memo 数据 */
export interface MemoData {
  body: string
  tags: string[]
  folder?: string
  pinned?: boolean
  photoIds?: string[]
  sourceTitle?: string
  sourceUrl?: string
}

/** Memo 列表排序字段与方向（本机偏好） */
export type MemoSortField = 'savedAt' | 'updatedAt' | 'title'
export type MemoSortDirection = 'desc' | 'asc'
export interface MemoSortPreference {
  field: MemoSortField
  direction: MemoSortDirection
}

/** Memo 阅读与编辑及全局界面字体、字号（本机偏好） */
export type MemoFontPreset = 'system' | 'serif' | 'mono'
export type MemoFontFamily = MemoFontPreset | (string & {})
export type MemoFontSize = 13 | 14 | 15 | 16 | 17 | 18
export interface MemoTypographyPreferences {
  uiFontFamily?: string
  fontFamily: MemoFontFamily
  fontSize: MemoFontSize
}

/** Memo 主界面阅读视图模式 */
export type MemoReadingMode = 'edit' | 'preview' | 'split'

/** Popup 记录模式 */
export type CaptureMode = 'memo' | 'todo'

/** 桌面端失焦动作 */
export type DesktopBlurBehavior = 'none' | 'collapse' | 'hide'

/** 扩展设置（存储在 chrome.storage.local 或桌面端 localStorage） */
export interface ExtensionSettings {
  token: string
  owner: string
  repo: string
  branch: string
  memosPath: string
  /** 桌面端本地 Markdown 知识库保存目录 */
  localMemosDir?: string
  /** 桌面端失焦行为 */
  blurBehavior?: DesktopBlurBehavior
}

/** 页面内悬浮记录入口设置 */
export interface FloatingLauncherSettings {
  enabled: boolean
  hiddenSites: string[]
}

/** Popup → Background 消息：保存 Memo */
export interface SaveMemoMessage {
  type: 'SAVE_MEMO'
  data: MemoData
}

/** Popup → Background 消息：编辑已保存的 Memo */
export interface EditMemoMessage {
  type: 'EDIT_MEMO'
  path: string
  /** 本地缓存中保存的 sha（如有），缺失时由 background 主动获取 */
  sha?: string
  data: MemoData
}

/** Popup → Background 消息：删除已保存的 Memo */
export interface DeleteMemoMessage {
  type: 'DELETE_MEMO'
  path: string
  sha?: string
}

/** Popup / Content → Background 消息：打开设置页面 */
export interface OpenOptionsMessage {
  type: 'OPEN_OPTIONS_PAGE'
}

/** Background 消息联合类型 */
export type MemoMessage = SaveMemoMessage | EditMemoMessage | DeleteMemoMessage | OpenOptionsMessage

/** Background → Popup 响应 */
export interface SaveMemoResponse {
  success: boolean
  /** 成功时返回文件路径 */
  path?: string
  /** 成功时返回文件 sha（用于后续编辑/删除） */
  sha?: string
  /** 失败时返回错误信息 */
  error?: string
}

/** 已保存的 Memo 条目 */
export interface SavedMemoEntry {
  /** 本地唯一标识 */
  id?: string
  path: string
  /** GitHub 文件 sha，用于远端编辑和删除；本地模式下可选 */
  sha?: string
  body: string
  tags: string[]
  /** 所属文件夹路径（支持用 `/` 分隔多级子文件夹，随原生日志同步；未设置时归入「未分类」） */
  folder?: string
  /** 是否在列表中置顶（随原生日志同步） */
  pinned?: boolean
  /** 关联的本地原图 ID 列表（随原生日志与照片库同步） */
  photoIds?: string[]
  sourceTitle?: string
  sourceUrl?: string
  savedAt: string
  /** 最近一次本地更新的时间（ISO） */
  updatedAt?: string
}

/** 日维度 Todo 条目（存储在 chrome.storage.local） */
export interface TodoItem {
  id: string
  text: string
  date: string
  completed: boolean
  /** 同一日期、同一完成状态内的手动排序值 */
  sortOrder?: number
  createdAt: string
  updatedAt: string
  sourceTitle?: string
  sourceUrl?: string
  /** 创建此 Todo 的 Plan 条目 */
  planId?: string
}

/** 一件想做或已经做过的事，独立于按日执行的 Todo */
export interface PlanItem {
  id: string
  title: string
  note: string
  /** 收集时保留的原始网页链接，旧设备仍可原样保留此可选字段。 */
  sourceUrl?: string
  companion: 'undecided' | 'solo' | 'together'
  /** 活动自身的固定日期 */
  eventDate?: string
  /** 自己决定去做的日期 */
  plannedDate?: string
  completed: boolean
  completedDate?: string
  reflection: string
  photoIds: string[]
  tagIds: string[]
  createdAt: string
  updatedAt: string
}

/** Plan 事项共用的自定义标签 */
export interface PlanTag {
  id: string
  name: string
  hue: number
}

/** 足迹地点的坐标来源 */
export type PlaceSource = 'gps' | 'search' | 'link' | 'manual'

/** 足迹地点（同一地点可挂多次打卡） */
export interface PlaceItem {
  id: string
  name: string
  /** 共用 PlanTag 的标签 ID 列表 */
  tagIds: string[]
  /** 城市 ID，如 suzhou；外地足迹照常记录，不上主图 */
  city: string
  /** 区划名，如 工业园区 / 姑苏区 */
  area?: string
  /** 一律 WGS-84，保留 6 位小数 */
  lat: number
  lng: number
  source: PlaceSource
  accuracyM?: number
  sourceUrl?: string
  note?: string
  /** 合并到另一地点时记录目标 placeId，用于离线并发打卡归并兜底 */
  mergedInto?: string
  createdAt: string
  updatedAt: string
}

/** 足迹打卡记录（隶属于某个 Place） */
export interface VisitItem {
  id: string
  placeId: string
  /** YYYY-MM-DD，可补记过去日期 */
  date: string
  text?: string
  /** 复用现有原生照片库 */
  photoIds: string[]
  /** 与 Plan 共用同行三态 */
  companion: PlanItem['companion']
  /** 从 Plan「去过了」生成时指回该 Plan */
  planId?: string
  createdAt: string
  updatedAt: string
}

/** Background → Popup：右键菜单捕获的选区数据 */
export interface CapturedSelection {
  text: string
  pageTitle: string
  pageUrl: string
}
