import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { formatMemo } from './memo-format'
import { getMemoFolders, getSettings, normalizeMemoFolderName, saveMemoFolders } from './settings'
import { usesNativeRecordStore } from './storage-adapter'
import type { SavedMemoEntry } from './types'

export interface ExternalMemoCreatedPayload {
  memo: SavedMemoEntry
  sequence?: number
}

let started = false

export async function handleExternalMemoCreated(
  payload: ExternalMemoCreatedPayload,
  isPrimaryWindow: boolean,
): Promise<void> {
  const { memo, sequence } = payload
  if (!memo || typeof memo.path !== 'string') return

  if (isPrimaryWindow) {
    if (memo.folder) {
      const normalized = normalizeMemoFolderName(memo.folder)
      if (normalized) {
        try {
          const existing = await getMemoFolders()
          if (!existing.includes(normalized)) {
            await saveMemoFolders([...existing, normalized])
          }
        } catch {
          // Folder list is a UI convenience; the journal record remains authoritative.
        }
      }
    }

    try {
      const settings = await getSettings()
      await invoke('save_local_memo', {
        dir: settings.localMemosDir,
        filename: memo.path,
        content: formatMemo(memo, new Date(memo.savedAt)),
        record: memo,
      })
    } catch {
      // Best-effort Markdown mirror; journal commit already succeeded.
    }

    if (typeof sequence === 'number') {
      try {
        localStorage.setItem('memos_record_revision', String(sequence))
      } catch {
        // Ignore storage quota issues.
      }
    }
  }

  if (typeof window !== 'undefined') {
    window.dispatchEvent(new Event('memos_local_record_changed'))
  }
}

export function startExternalMemoBridge(options: { isPrimaryWindow: boolean }): void {
  if (!usesNativeRecordStore() || started) return
  started = true
  void listen<ExternalMemoCreatedPayload>('memos_external_memo_created', (event) => {
    void handleExternalMemoCreated(event.payload, options.isPrimaryWindow)
  }).catch((err) => {
    console.warn('startExternalMemoBridge error:', err)
  })
}
