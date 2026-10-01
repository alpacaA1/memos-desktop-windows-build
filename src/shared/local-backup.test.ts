import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createLocalBackup, getLocalDataInventory } from './local-backup'

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  savedMemos: vi.fn(),
  todoItems: vi.fn(),
  planItems: vi.fn(),
  planTags: vi.fn(),
  listPhotos: vi.fn(),
  getPhoto: vi.fn(),
}))

vi.mock('@tauri-apps/api/core', () => ({ invoke: mocks.invoke }))
vi.mock('./settings', () => ({
  getSavedMemos: mocks.savedMemos,
  getTodoItems: mocks.todoItems,
  getPlanItems: mocks.planItems,
  getPlanTags: mocks.planTags,
}))
vi.mock('./plan-photos', () => ({ listPlanPhotos: mocks.listPhotos, getPlanPhoto: mocks.getPhoto }))

describe('local backup preflight', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.savedMemos.mockResolvedValue([{ id: 'memo-1', path: 'memo-1.md' }])
    mocks.todoItems.mockResolvedValue([{ id: 'todo-1' }])
    mocks.planItems.mockResolvedValue([{ id: 'plan-1', photoIds: ['photo-1'] }])
    mocks.planTags.mockResolvedValue([{ id: 'tag-1' }])
    mocks.listPhotos.mockResolvedValue([{ id: 'photo-1', size: 3, mimeType: 'image/png' }])
    const photoBytes = new Uint8Array([1, 2, 3])
    mocks.getPhoto.mockResolvedValue({
      size: photoBytes.length,
      type: 'image/png',
      slice: (start: number, end: number) => ({ arrayBuffer: async () => photoBytes.slice(start, end).buffer }),
    })
    mocks.invoke.mockImplementation(async (command: string) => {
      if (command === 'list_local_memo_files') return [
        { filename: 'memo-1.md', size: 10, modifiedAtMillis: 1 },
        { filename: 'older.md', size: 20, modifiedAtMillis: 2 },
      ]
      if (command === 'begin_local_backup') return 'backup-test'
      if (command === 'finish_local_backup') return '/app/backups/backup-test'
      return undefined
    })
  })

  it('counts Markdown outside the cached Memo list and reports missing referenced photos', async () => {
    mocks.listPhotos.mockResolvedValue([])
    const inventory = await getLocalDataInventory('~/Documents/Memos')
    expect(inventory).toMatchObject({
      memoListCount: 1,
      markdownCount: 2,
      markdownBytes: 30,
      photoCount: 0,
      missingPhotoIds: ['photo-1'],
    })
    await expect(createLocalBackup('~/Documents/Memos')).rejects.toThrow('关联照片在本机缺失')
    expect(mocks.invoke).not.toHaveBeenCalledWith('begin_local_backup', expect.anything())
  })

  it('only completes after copying the referenced photo bytes', async () => {
    const result = await createLocalBackup('~/Documents/Memos')
    expect(result.path).toBe('/app/backups/backup-test')
    expect(mocks.invoke).toHaveBeenCalledWith('begin_local_backup', expect.objectContaining({
      snapshot: expect.objectContaining({ format: 'memos-local-backup-v1', savedMemos: [{ id: 'memo-1', path: 'memo-1.md' }] }),
    }))
    expect(mocks.invoke).toHaveBeenCalledWith('append_local_backup_photo', {
      backupId: 'backup-test', photoId: 'photo-1', offset: 0, bytes: [1, 2, 3],
    })
    expect(mocks.invoke).toHaveBeenCalledWith('finish_local_backup', { backupId: 'backup-test' })
  })
})
