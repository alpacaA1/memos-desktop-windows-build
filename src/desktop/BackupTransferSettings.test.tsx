import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { beforeEach, afterEach, expect, it, vi } from 'vitest'
import { BackupTransferSettings } from './BackupTransferSettings'
const mocks = vi.hoisted(() => ({ invoke: vi.fn(), create: vi.fn(), list: vi.fn(), busy: vi.fn(), imported: vi.fn() }))
vi.mock('@tauri-apps/api/core', () => ({ invoke: mocks.invoke }))
vi.mock('../shared/local-backup', () => ({ createLocalBackup: mocks.create }))
vi.mock('../shared/backup-restoration', () => ({ listLocalBackups: mocks.list }))
// @ts-expect-error React test environment flag
globalThis.IS_REACT_ACT_ENVIRONMENT = true
let container: HTMLDivElement; let root: ReturnType<typeof createRoot>
const button = (label: string) => [...container.querySelectorAll<HTMLButtonElement>('button')].find((item) => item.textContent === label)!
const input = (label: string, value: string) => { const field = container.querySelector<HTMLInputElement>(`[aria-label="${label}"]`)!; Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, value); field.dispatchEvent(new Event('input', { bubbles: true })) }
beforeEach(async () => {
  vi.resetAllMocks(); localStorage.clear(); mocks.create.mockResolvedValue({ backupId: 'backup-test' })
  container = document.createElement('div'); document.body.appendChild(container); root = createRoot(container)
  await act(async () => root.render(<BackupTransferSettings disabled={false} onBusyChange={mocks.busy} onImported={mocks.imported} onMessage={() => {}} />))
})
afterEach(async () => { await act(async () => root.unmount()); container.remove() })
it('retries the same completed backup after an external copy failure', async () => {
  mocks.invoke.mockRejectedValueOnce(new Error('外盘断开')).mockResolvedValue('/external/backup-test')
  await act(async () => input('备份目标目录', '/external'))
  await act(async () => button('创建并导出备份').click())
  expect(container.textContent).toContain('外盘断开')
  await act(async () => button('重试导出备份').click())
  expect(mocks.create).toHaveBeenCalledTimes(1)
  expect(mocks.invoke.mock.calls[0]).toEqual(mocks.invoke.mock.calls[1])
  expect(container.textContent).toContain('外部备份已校验')
})
it('requires a verified Return preview and keeps the reviewed checksum after a failed restore', async () => {
  const checksum = '0123456789abcdef'
  mocks.invoke.mockResolvedValueOnce({ checksum, entryCount: 2 }).mockRejectedValueOnce(new Error('备份发生变化'))
    .mockResolvedValueOnce({ imported: 0, alreadyImported: true })
  await act(async () => input('Return 备份文件', '/external/return-backup.json'))
  await act(async () => button('校验并预览 Return 备份').click())
  expect(container.querySelector('[role="alertdialog"]')).not.toBeNull()
  expect(mocks.invoke).toHaveBeenCalledTimes(1)
  await act(async () => button('恢复为副本').click())
  expect(container.textContent).toContain('备份发生变化')
  expect(container.querySelector('[role="alertdialog"]')).not.toBeNull()
  await act(async () => button('恢复为副本').click())
  expect(mocks.invoke.mock.calls[1]).toEqual(['restore_return_backup', { source: '/external/return-backup.json', checksum }])
  expect(mocks.invoke.mock.calls[1]).toEqual(mocks.invoke.mock.calls[2])
  expect(container.textContent).toContain('未重复添加')
})
