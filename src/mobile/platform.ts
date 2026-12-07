import { invoke } from '@tauri-apps/api/core'
import { usesNativeRecordStore } from '../shared/storage-adapter'
import { getSettings, saveSettings } from '../shared/settings'
import { normalizeSourceUrl, type SharedPlanText } from './plan-capture'

export async function prepareMobileStorage(): Promise<void> {
  if (!usesNativeRecordStore()) return
  const localMemosDir = await invoke<string>('get_android_memos_dir')
  const settings = await getSettings()
  if (settings.localMemosDir !== localMemosDir) await saveSettings({ ...settings, localMemosDir })
}

export async function readSharedPlan(): Promise<SharedPlanText | null> {
  return usesNativeRecordStore() ? invoke('read_android_share') : null
}

export async function acknowledgeSharedPlan(id: string): Promise<void> {
  if (usesNativeRecordStore()) await invoke('acknowledge_android_share', { id })
}

export async function openSourceLink(input: string): Promise<void> {
  const url = normalizeSourceUrl(input)
  if (!url) return
  if (usesNativeRecordStore()) await invoke('open_android_link', { url })
  else window.open(url, '_blank', 'noopener,noreferrer')
}

export async function syncAndroidSystemBarTheme(dark: boolean): Promise<void> {
  if (!usesNativeRecordStore()) return
  try { await invoke('set_android_system_bar_theme', { dark }) } catch { /* ignore on non-Android runtimes */ }
}

export interface ImportedAndroidPhoto {
  id: string
  mimeType: string
  size: number
  name: string
  exifLat?: number
  exifLng?: number
  exifDate?: string
}

/**
 * 调用安卓原生相册选择器并直接通过 ContentResolver + Rust 写入不可变原图库（含 HEIC 自动转 JPEG）。
 * 非安卓环境返回 `'unavailable'`，由调用方平滑回退到 `<input type="file">`。
 */
export async function pickAndroidPhotos(options?: {
  maxCount?: number
  maxBytes?: number
}): Promise<ImportedAndroidPhoto[] | null | 'unavailable'> {
  if (!usesNativeRecordStore()) return 'unavailable'
  try {
    return await invoke<ImportedAndroidPhoto[] | null>('pick_android_photos', {
      maxCount: options?.maxCount ?? 9,
      maxBytes: options?.maxBytes ?? 20 * 1024 * 1024,
    })
  } catch (err) {
    const msg = typeof err === 'string' ? err : err instanceof Error ? err.message : ''
    if (msg.includes('Command pick_android_photos not found') || msg.includes('not found')) {
      return 'unavailable'
    }
    throw err
  }
}
