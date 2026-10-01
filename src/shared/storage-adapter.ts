/**
 * 统一存储适配器
 *
 * 动态检测 chrome.storage.local（浏览器扩展环境），
 * 在桌面端（Tauri）或独立运行环境使用 localStorage，保证两端及单测环境完全兼容。
 */

export interface StorageAdapter {
  get<T = any>(keys: string | string[] | null): Promise<Record<string, T>>
  set(items: Record<string, any>): Promise<void>
  remove(keys: string | string[]): Promise<void>
}

function hasChromeStorage(): boolean {
  return (
    typeof chrome !== 'undefined' &&
    typeof chrome.storage !== 'undefined' &&
    typeof chrome.storage.local !== 'undefined'
  )
}

export function usesNativeRecordStore(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window && !hasChromeStorage()
}

export const storage: StorageAdapter = {
  async get<T = any>(keys: string | string[] | null): Promise<Record<string, T>> {
    if (hasChromeStorage()) {
      return chrome.storage.local.get(keys) as Promise<Record<string, T>>
    }

    if (typeof window === 'undefined' || typeof window.localStorage === 'undefined') {
      return {}
    }

    if (keys === null) {
      const all: Record<string, T> = {}
      for (let i = 0; i < localStorage.length; i++) {
        const key = localStorage.key(i)
        if (key) {
          try {
            all[key] = JSON.parse(localStorage.getItem(key) || 'null')
          } catch {
            all[key] = localStorage.getItem(key) as unknown as T
          }
        }
      }
      return all
    }

    const keyList = Array.isArray(keys) ? keys : [keys]
    const result: Record<string, T> = {}
    for (const key of keyList) {
      const val = localStorage.getItem(key)
      if (val !== null) {
        try {
          result[key] = JSON.parse(val)
        } catch {
          result[key] = val as unknown as T
        }
      }
    }
    return result
  },

  async set(items: Record<string, any>): Promise<void> {
    if (hasChromeStorage()) {
      return chrome.storage.local.set(items)
    }

    if (typeof window === 'undefined' || typeof window.localStorage === 'undefined') {
      return
    }

    for (const [key, value] of Object.entries(items)) {
      localStorage.setItem(key, JSON.stringify(value))
    }
  },

  async remove(keys: string | string[]): Promise<void> {
    if (hasChromeStorage()) {
      return chrome.storage.local.remove(keys)
    }

    if (typeof window === 'undefined' || typeof window.localStorage === 'undefined') {
      return
    }

    const keyList = Array.isArray(keys) ? keys : [keys]
    for (const key of keyList) {
      localStorage.removeItem(key)
    }
  },
}
