export type QuickLookTrigger = 'space' | 'alt_space'

export type QuickLookKind = 'markdown' | 'image' | 'pdf' | 'excel' | 'word'

export interface WindowsQuickLookConfig {
  enabled: boolean
  trigger: QuickLookTrigger
}

export interface WindowsQuickLookStatus {
  platform: string
  supported: boolean
  active: boolean
  detail: string
  config: WindowsQuickLookConfig
}

export interface QuickLookSheet {
  name: string
  rows: string[][]
  totalRows: number
  totalCols: number
  truncatedRows: boolean
  truncatedCols: boolean
}

export interface QuickLookPreviewPayload {
  token: number
  kind: QuickLookKind
  mimeType: string
  path: string
  filename: string
  directory: string
  markdown: string
  sheets: QuickLookSheet[]
  sizeBytes: number
  error: string | null
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

export function isQuickLookTrigger(value: unknown): value is QuickLookTrigger {
  return value === 'space' || value === 'alt_space'
}

export function isQuickLookKind(value: unknown): value is QuickLookKind {
  return (
    value === 'markdown'
    || value === 'image'
    || value === 'pdf'
    || value === 'excel'
    || value === 'word'
  )
}

export function isWindowsQuickLookConfig(value: unknown): value is WindowsQuickLookConfig {
  return isRecord(value) && typeof value.enabled === 'boolean' && isQuickLookTrigger(value.trigger)
}

export function isWindowsQuickLookStatus(value: unknown): value is WindowsQuickLookStatus {
  return (
    isRecord(value)
    && typeof value.platform === 'string'
    && typeof value.supported === 'boolean'
    && typeof value.active === 'boolean'
    && typeof value.detail === 'string'
    && isWindowsQuickLookConfig(value.config)
  )
}

export function isQuickLookSheet(value: unknown): value is QuickLookSheet {
  return (
    isRecord(value)
    && typeof value.name === 'string'
    && Array.isArray(value.rows)
    && typeof value.totalRows === 'number'
    && typeof value.totalCols === 'number'
    && typeof value.truncatedRows === 'boolean'
    && typeof value.truncatedCols === 'boolean'
  )
}

export function isQuickLookPreviewPayload(value: unknown): value is QuickLookPreviewPayload {
  return (
    isRecord(value)
    && typeof value.token === 'number'
    && isQuickLookKind(value.kind)
    && typeof value.mimeType === 'string'
    && typeof value.path === 'string'
    && typeof value.filename === 'string'
    && typeof value.directory === 'string'
    && typeof value.markdown === 'string'
    && Array.isArray(value.sheets)
    && value.sheets.every(isQuickLookSheet)
    && typeof value.sizeBytes === 'number'
    && (value.error === null || typeof value.error === 'string')
  )
}

export function formatPreviewFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return ''
  if (bytes < 1024) return `${bytes} B`
  const kb = bytes / 1024
  if (kb < 1024) return `${kb < 10 ? kb.toFixed(1) : Math.round(kb)} KB`
  return `${(kb / 1024).toFixed(1)} MB`
}

export function excelColumnLabel(index: number): string {
  let n = index + 1
  let label = ''
  while (n > 0) {
    const rem = (n - 1) % 26
    label = String.fromCharCode(65 + rem) + label
    n = Math.floor((n - 1) / 26)
  }
  return label
}
