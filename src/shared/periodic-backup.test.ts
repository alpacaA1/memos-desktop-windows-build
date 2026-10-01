import { afterEach, expect, it, vi } from 'vitest'
import { checkPeriodicBackup } from './periodic-backup'

const mocks = vi.hoisted(() => ({ invoke: vi.fn(), memos: vi.fn(), settings: vi.fn() }))
vi.mock('@tauri-apps/api/core', () => ({ invoke: mocks.invoke }))
vi.mock('./storage-adapter', () => ({ usesNativeRecordStore: () => true }))
vi.mock('./settings', () => ({ getSavedMemos: mocks.memos, getSettings: mocks.settings }))

afterEach(() => { vi.useRealTimers(); vi.clearAllMocks() })

it('checks once on Monday and schedules the next complete snapshot for the following Monday', async () => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date(2026, 8, 28, 10, 0)) // Monday in the local timezone.
  mocks.memos.mockResolvedValue([])
  mocks.settings.mockResolvedValue({ localMemosDir: '/memos' })
  mocks.invoke.mockResolvedValue({ status: 'created', path: '/backups/backup-1', createdAt: '2026-09-28T02:00:00.000Z' })
  const result = await checkPeriodicBackup()
  expect(result.status).toBe('created')
  expect(mocks.invoke).toHaveBeenCalledTimes(1)
  await vi.advanceTimersByTimeAsync(2 * 60_000)
  expect(mocks.invoke).toHaveBeenCalledTimes(1)
})
