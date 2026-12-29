export type QuickLookTrigger = 'space' | 'alt_space'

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

export interface QuickLookPreviewPayload {
  path: string
  filename: string
  directory: string
  markdown: string
  sizeBytes: number
  error: string | null
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

export function isQuickLookTrigger(value: unknown): value is QuickLookTrigger {
  return value === 'space' || value === 'alt_space'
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

export function isQuickLookPreviewPayload(value: unknown): value is QuickLookPreviewPayload {
  return (
    isRecord(value)
    && typeof value.path === 'string'
    && typeof value.filename === 'string'
    && typeof value.directory === 'string'
    && typeof value.markdown === 'string'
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
