import { invoke } from '@tauri-apps/api/core'
import { deleteSavedMemo, getSavedMemos } from '../shared/settings'
import { formatMemo } from '../shared/memo-format'

export async function deleteMemoWithLocalFile(filename: string, dir?: string): Promise<void> {
  // Reading first completes migration/backup before the Markdown is removed.
  const memo = (await getSavedMemos()).find((entry) => entry.path === filename)
  const cleanup = () => memo?.id
    ? invoke('delete_local_memo_if_deleted', { dir, filename, recordId: memo.id })
    : invoke('delete_local_memo', { dir, filename })
  await invoke('delete_local_memo', { dir, filename })
  try {
    await deleteSavedMemo(filename)
  } catch (error) {
    let latest = memo
    try {
      latest = (await getSavedMemos()).find((entry) => entry.path === filename)
      // A reply may fail after the native transaction was already published.
      if (!latest) {
        await cleanup()
        return
      }
    } catch { /* The pre-delete body is still available if rereading fails. */ }
    if (latest) {
      try { await invoke('restore_local_memo_if_missing', { dir, filename, content: formatMemo(latest, new Date(latest.savedAt)), record: latest }) }
      catch { throw new Error('记录删除未完成，Markdown 副本恢复失败；记录正文仍保留，请重试') }
    }
    throw error
  }
  // Remove a copy written by another window between the initial unlink and tombstone commit.
  await cleanup()
}
