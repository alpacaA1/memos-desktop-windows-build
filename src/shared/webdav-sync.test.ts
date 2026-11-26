import { beforeEach, expect, it, vi } from 'vitest'
import { syncWebDavOnce } from './webdav-sync'
import { getAutoSyncStatus } from './sync-status'
const mocks = vi.hoisted(() => ({ invoke: vi.fn() }))
vi.mock('@tauri-apps/api/core', () => ({ invoke: mocks.invoke }))
vi.mock('./local-backup', () => ({ createLocalBackup: vi.fn(), getLocalDataInventory: async () => ({ missingPhotoIds: [], photoBytes: 0, markdownBytes: 0 }) }))
vi.mock('./backup-restoration', () => ({ listLocalBackups: async () => [], previewLocalBackup: vi.fn() }))
vi.mock('./settings', () => ({ getSavedMemos: async () => [] }))
beforeEach(() => {
  localStorage.clear(); vi.clearAllMocks()
  mocks.invoke.mockImplementation(async (command: string) => command === 'upload_pending_webdav_changes' ? { uploaded: 2, remaining: 0 }
    : command === 'pull_webdav_changes' ? { imported: 0, totalRemote: 0, memoIds: [] } : { changes: [] })
})
it('publishes manual upload completion even when there are no remote records to import', async () => {
  const refresh = vi.fn(); window.addEventListener('memos_auto_sync_status', refresh)
  try { await syncWebDavOnce(); expect(refresh).toHaveBeenCalledTimes(2); expect(getAutoSyncStatus()).toMatchObject({ state: 'ok', lastSuccessAt: expect.any(Number) }) }
  finally { window.removeEventListener('memos_auto_sync_status', refresh) }
})
it('publishes manual authentication failures while keeping the previous successful time', async () => {
  await syncWebDavOnce(); const previous = getAutoSyncStatus()!.lastSuccessAt
  mocks.invoke.mockRejectedValue(new Error('HTTP 401'))
  await expect(syncWebDavOnce()).rejects.toThrow('HTTP 401')
  expect(getAutoSyncStatus()).toMatchObject({ state: 'auth', lastSuccessAt: previous })
})
