import { beforeEach, describe, expect, it, vi } from 'vitest'
import { deleteMemoWithLocalFile } from './delete-memo'

const mocks = vi.hoisted(() => ({ invoke: vi.fn(), read: vi.fn(), remove: vi.fn() }))
vi.mock('@tauri-apps/api/core', () => ({ invoke: mocks.invoke }))
vi.mock('../shared/settings', () => ({ getSavedMemos: mocks.read, deleteSavedMemo: mocks.remove }))

beforeEach(() => {
  vi.clearAllMocks()
  mocks.read.mockResolvedValue([{ id: 'one.md', path: 'one.md', body: '需要保留的正文', tags: [], savedAt: '2026-09-30T00:00:00Z' }])
  mocks.invoke.mockResolvedValue(undefined)
  mocks.remove.mockResolvedValue(undefined)
})

describe('Memo deletion with a journal commit', () => {
  it('completes the pre-migration read before removing the Markdown', async () => {
    await deleteMemoWithLocalFile('one.md', '/memos')
    expect(mocks.read.mock.invocationCallOrder[0]).toBeLessThan(mocks.invoke.mock.invocationCallOrder[0])
    expect(mocks.invoke).toHaveBeenCalledWith('delete_local_memo', { dir: '/memos', filename: 'one.md' })
    expect(mocks.remove).toHaveBeenCalledWith('one.md')
  })

  it('restores the Markdown copy if the deletion event cannot be committed', async () => {
    mocks.remove.mockRejectedValue(new Error('Disk full'))
    mocks.read.mockResolvedValueOnce([{ id: 'one.md', path: 'one.md', body: '删除前正文', tags: [], savedAt: '2026-09-30T00:00:00Z' }])
      .mockResolvedValueOnce([{ id: 'one.md', path: 'one.md', body: '另一窗口的新正文', tags: [], savedAt: '2026-09-30T00:00:00Z' }])
    await expect(deleteMemoWithLocalFile('one.md', '/memos')).rejects.toThrow('Disk full')
    expect(mocks.invoke).toHaveBeenCalledWith('restore_local_memo_if_missing', expect.objectContaining({ dir: '/memos', filename: 'one.md', content: expect.stringContaining('另一窗口的新正文'), record: expect.objectContaining({ body: '另一窗口的新正文' }) }))
  })

  it('does not recreate a Markdown after an uncertain reply when the tombstone was committed', async () => {
    mocks.remove.mockRejectedValue(new Error('Lost reply'))
    mocks.read.mockResolvedValueOnce([{ id: 'one.md', path: 'one.md', body: '旧正文', tags: [], savedAt: '2026-09-30T00:00:00Z' }]).mockResolvedValueOnce([])
    await expect(deleteMemoWithLocalFile('one.md')).resolves.toBeUndefined()
    expect(mocks.invoke).toHaveBeenCalledTimes(2)
  })

  it('does not delete the file when the migration or backup read fails', async () => {
    mocks.read.mockRejectedValue(new Error('备份失败'))
    await expect(deleteMemoWithLocalFile('one.md')).rejects.toThrow('备份失败')
    expect(mocks.invoke).not.toHaveBeenCalled()
    expect(mocks.remove).not.toHaveBeenCalled()
  })
})
