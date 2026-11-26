import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { beforeEach, afterEach, expect, it, vi } from 'vitest'
import { SyncStatus } from './SyncStatus'
import { publishSyncStatus } from '../shared/sync-status'
const mocks = vi.hoisted(() => ({ pending: vi.fn(), invoke: vi.fn() }))
vi.mock('@tauri-apps/api/core', () => ({ invoke: mocks.invoke }))
vi.mock('../shared/local-sync-queue', () => ({ listPendingSyncChanges: mocks.pending }))
vi.mock('../shared/storage-adapter', () => ({ usesNativeRecordStore: () => true }))
// @ts-expect-error React test environment flag
globalThis.IS_REACT_ACT_ENVIRONMENT = true
let container: HTMLDivElement; let root: ReturnType<typeof createRoot>
beforeEach(() => {
  localStorage.clear(); vi.clearAllMocks(); mocks.pending.mockResolvedValue([]); mocks.invoke.mockResolvedValue({ configured: true })
  container = document.createElement('div'); document.body.appendChild(container); root = createRoot(container)
})
afterEach(async () => { await act(async () => root.unmount()); container.remove() })
it('shows the actual pending queue after an earlier successful sync and refreshes after a manual completion', async () => {
  publishSyncStatus({ state: 'ok', at: 100, lastSuccessAt: 100, detail: '已同步' })
  mocks.pending.mockResolvedValue([{}, {}])
  await act(async () => root.render(<SyncStatus conflicts={0} disabled={false} onOpen={() => {}} />))
  expect(container.textContent).toContain('待上传 2')
  mocks.pending.mockResolvedValue([])
  await act(async () => publishSyncStatus({ state: 'ok', at: 200, lastSuccessAt: 200, detail: '手动同步完成' }))
  expect(container.textContent).toContain('已同步'); expect(container.querySelector('button')!.title).toContain('手动同步完成')
})
it('opens conflict handling first and keeps a sync read failure visible', async () => {
  const open = vi.fn(); mocks.pending.mockRejectedValue(new Error('损坏'))
  await act(async () => root.render(<SyncStatus conflicts={2} disabled={false} onOpen={open} />))
  await act(async () => container.querySelector('button')!.click()); expect(open).toHaveBeenCalledWith(true)
  await act(async () => root.render(<SyncStatus conflicts={0} disabled={false} onOpen={open} />))
  expect(container.textContent).toContain('同步异常')
})
it('does not let a slower stale queue response overwrite the newest status', async () => {
  let complete!: (value: unknown[]) => void
  mocks.pending.mockImplementationOnce(() => new Promise((resolve) => { complete = resolve })).mockResolvedValue([])
  await act(async () => root.render(<SyncStatus conflicts={0} disabled={false} onOpen={() => {}} />))
  await act(async () => publishSyncStatus({ state: 'ok', at: 300, detail: '已同步' }))
  await act(async () => complete([{}, {}, {}]))
  expect(container.textContent).toContain('已同步'); expect(container.textContent).not.toContain('待上传')
})
it('passes active sync provider and refreshes pending count on provider change', async () => {
  localStorage.setItem('memos_sync_provider', 'cloudflare')
  mocks.pending.mockResolvedValue([])
  await act(async () => root.render(<SyncStatus conflicts={0} disabled={false} onOpen={() => {}} />))
  expect(mocks.pending).toHaveBeenCalledWith('cloudflare')
  expect(container.textContent).toContain('等待同步')
  mocks.pending.mockResolvedValue([{}])
  await act(async () => {
    localStorage.setItem('memos_sync_provider', 'webdav')
    window.dispatchEvent(new Event('memos_sync_provider_changed'))
  })
  expect(mocks.pending).toHaveBeenCalledWith('webdav')
  expect(container.textContent).toContain('待上传 1')
})
