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
