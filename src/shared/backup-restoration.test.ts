import { beforeEach, describe, expect, it, vi } from 'vitest'
import { activateLocalBackupRecovery, createRestorationId, previewLocalBackup, restoreLocalBackup, type LocalBackupPreview } from './backup-restoration'

const mocks = vi.hoisted(() => ({ invoke: vi.fn(), memos: vi.fn() }))
vi.mock('@tauri-apps/api/core', () => ({ invoke: mocks.invoke }))
vi.mock('./settings', () => ({ getSavedMemos: mocks.memos }))
vi.mock('./local-backup', () => ({ createBackupFromReader: vi.fn() }))
const now = '2026-09-30T00:00:00Z'
const restoreId = '00112233445566778899aabbccddeeff'
const fixture = (): LocalBackupPreview => ({ backupId: 'backup-1', path: '/app/backups/backup-1', sourceChecksum: 'e71fa2190541574b', markdownCount: 1, snapshot: {
  format: 'memos-local-backup-v1', createdAt: now,
  savedMemos: [{ id: 'memo-1', path: 'one.md', body: '正文', tags: [], savedAt: now }], todoItems: [],
  planItems: [{ id: 'plan-1', title: '电影', note: '', companion: 'solo', completed: false, reflection: '', photoIds: ['photo-1'], tagIds: [], createdAt: now, updatedAt: now }],
  planTags: [], photos: [{ id: 'photo-1', size: 3, mimeType: 'image/png' }],
} })
const result = (imported = true) => ({ restoreId, recoveryPath: '/app/restores/restore-1', imported, alreadyImported: false, sequence: 8, memoCount: 1, todoCount: 0, planCount: 1, tagCount: 0, photoCount: 1, markdownCount: 1, detachedReferences: 0 })

beforeEach(() => {
  vi.clearAllMocks()
  localStorage.clear()
  mocks.memos.mockResolvedValue([{ id: `restore-${restoreId}-memo-1`, path: `restore-${restoreId}-1.md`, body: '已恢复', tags: [], savedAt: now }])
  mocks.invoke.mockImplementation(async (cmd, args) => cmd === 'preview_local_backup' ? fixture() : cmd === 'restore_local_backup' ? result() : cmd === 'reserve_local_backup_restore' ? args.proposedRestoreId : true)
})

describe('backup recovery client', () => {
  it('checks record fields and missing originals before enabling recovery', async () => {
    expect((await previewLocalBackup('backup-1')).snapshot.savedMemos).toHaveLength(1)
    const missing = fixture(); missing.snapshot.photos = []
    mocks.invoke.mockResolvedValue(missing)
    await expect(previewLocalBackup('backup-1')).rejects.toThrow('缺少关联照片')
    const invalid = fixture(); invalid.snapshot.todoItems = [{ id: 'invalid' } as any]
    mocks.invoke.mockResolvedValue(invalid)
    await expect(previewLocalBackup('backup-1')).rejects.toThrow('字段无效')
  })

  it('retries a lost completion reply with the same ID and writes only new, guarded Markdown copies', async () => {
    const implementation = mocks.invoke.getMockImplementation()!
    let lost = true
    mocks.invoke.mockImplementation(async (cmd, args) => {
      if (cmd === 'restore_local_backup' && lost) { lost = false; throw new Error('Reply lost') }
      return implementation(cmd, args)
    })
    const outcome = await restoreLocalBackup(fixture(), restoreId, 'import', '/memos')
    const restores = mocks.invoke.mock.calls.filter(([cmd]) => cmd === 'restore_local_backup')
    expect(restores).toHaveLength(2)
    expect(restores[0][1]).toEqual(restores[1][1])
    expect(restores[0][1]).toMatchObject({ restoreId, sourceChecksum: fixture().sourceChecksum, import: true })
    expect(mocks.invoke).toHaveBeenCalledWith('restore_local_memo_if_missing', expect.objectContaining({ dir: '/memos', filename: `restore-${restoreId}-1.md`, record: expect.objectContaining({ body: '已恢复' }) }))
    expect(outcome.markdownFailures).toEqual([])
    expect(localStorage.getItem('memos_record_revision')).toBe('8')
  })

  it('runs a drill without reading, migrating or notifying the live record store', async () => {
    mocks.memos.mockRejectedValue(new Error('当前日志损坏'))
    mocks.invoke.mockResolvedValue(result(false))
    expect((await restoreLocalBackup(fixture(), restoreId, 'drill')).imported).toBe(false)
    expect(mocks.memos).not.toHaveBeenCalled()
    expect(mocks.invoke.mock.calls[0][1]).toMatchObject({ import: false })
    expect(localStorage.getItem('memos_record_revision')).toBeNull()
  })

  it('reports secondary Markdown failure without turning a committed recovery into a failure', async () => {
    mocks.invoke.mockImplementation(async (cmd, args) => {
      if (cmd === 'reserve_local_backup_restore') return args.proposedRestoreId
      if (cmd === 'restore_local_backup') return result()
      if (cmd === 'restore_local_memo_if_missing') throw new Error('知识库目录只读')
    })
    const outcome = await restoreLocalBackup(fixture(), restoreId, 'import')
    expect(outcome.imported).toBe(true)
    expect(outcome.markdownFailures).toEqual([`restore-${restoreId}-1.md`])
    expect(mocks.invoke.mock.calls.filter(([cmd]) => cmd === 'restore_local_backup')).toHaveLength(1)
  })

  it('stops importing when normal migration cannot preserve the current data', async () => {
    mocks.memos.mockRejectedValue(new Error('迁移备份失败'))
    await expect(restoreLocalBackup(fixture(), restoreId, 'import')).rejects.toThrow('迁移备份失败')
    expect(mocks.invoke).not.toHaveBeenCalled()
    expect(createRestorationId()).toMatch(/^[a-f0-9]{32}$/)
  })

  it('reuses the durable operation ID when the interface proposes a new ID after restart', async () => {
    const newlyProposed = 'ffffffffffffffffffffffffffffffff'
    mocks.invoke.mockImplementation(async (cmd) => cmd === 'reserve_local_backup_restore' ? restoreId : cmd === 'restore_local_backup' ? { ...result(), alreadyImported: true } : true)
    const outcome = await restoreLocalBackup(fixture(), newlyProposed, 'import')
    expect(outcome.restoreId).toBe(restoreId)
    expect(mocks.invoke).toHaveBeenCalledWith('reserve_local_backup_restore', expect.objectContaining({ proposedRestoreId: newlyProposed }))
    expect(mocks.invoke).toHaveBeenCalledWith('restore_local_backup', expect.objectContaining({ restoreId }))
  })

  it('activates a staged copy after a damaged journal without reading the old live store first', async () => {
    const implementation = mocks.invoke.getMockImplementation()!
    let lost = true
    mocks.invoke.mockImplementation(async (cmd, args) => {
      if (cmd === 'activate_local_backup_recovery') {
        if (lost) { lost = false; throw new Error('Reply lost') }
        return { restoreId, alreadyActivated: true, livePath: '/app/recovery/queue', previousPath: '/app/old-queue' }
      }
      return implementation(cmd, args)
    })
    const outcome = await activateLocalBackupRecovery(fixture(), restoreId, '/memos')
    const attempts = mocks.invoke.mock.calls.filter(([cmd]) => cmd === 'activate_local_backup_recovery')
    expect(attempts).toHaveLength(2)
    expect(attempts[0][1]).toEqual(attempts[1][1])
    expect(mocks.memos).toHaveBeenCalledTimes(1)
    expect(outcome).toMatchObject({ restoreId, alreadyActivated: true, markdownFailures: [] })
    expect(mocks.invoke).toHaveBeenCalledWith('restore_local_memo_if_missing', expect.objectContaining({ dir: '/memos' }))
  })

  it('reserves a fresh operation when a previously activated copy becomes damaged', async () => {
    const created = '11223344556677889900aabbccddeeff'
    mocks.invoke.mockImplementation(async (cmd, args) => {
      if (cmd === 'reserve_local_backup_restore') return args.newOperation ? created : restoreId
      if (cmd === 'activate_local_backup_recovery') {
        if (args.restoreId === restoreId) throw new Error('已启用的恢复副本已损坏，需要新建恢复操作')
        return { restoreId: created, alreadyActivated: false, livePath: '/new', previousPath: '/old' }
      }
      return true
    })
    const outcome = await activateLocalBackupRecovery(fixture(), restoreId)
    expect(outcome.restoreId).toBe(created)
    expect(mocks.invoke).toHaveBeenCalledWith('reserve_local_backup_restore', expect.objectContaining({ newOperation: true }))
    expect(mocks.invoke.mock.calls.filter(([cmd]) => cmd === 'activate_local_backup_recovery').map(([, args]) => args.restoreId)).toEqual([restoreId, restoreId, created])
  })
})
