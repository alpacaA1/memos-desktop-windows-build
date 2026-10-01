import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SettingsInterface } from './SettingsInterface'
// @ts-expect-error React test environment flag
globalThis.IS_REACT_ACT_ENVIRONMENT = true
const mocks = vi.hoisted(() => ({ list: vi.fn(), preview: vi.fn(), restore: vi.fn(), activate: vi.fn(), message: vi.fn() }))
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn().mockResolvedValue(false) }))
vi.mock('@tauri-apps/api/app', () => ({ getVersion: vi.fn(), getTauriVersion: vi.fn() }))
vi.mock('../shared/backup-restoration', () => ({ listLocalBackups: mocks.list, previewLocalBackup: mocks.preview, restoreLocalBackup: mocks.restore, activateLocalBackupRecovery: mocks.activate, createRestorationId: () => '00112233445566778899aabbccddeeff' }))
let container: HTMLDivElement
let root: ReturnType<typeof createRoot>
const button = (label: string) => [...container.querySelectorAll<HTMLButtonElement>('button')].find((element) => element.textContent === label)!
const now='2026-09-30T00:00:00Z'
beforeEach(async () => {
  vi.clearAllMocks(); localStorage.clear()
  mocks.list.mockResolvedValue([{ backupId: 'backup-1', createdAt: now, memoCount: 1, todoCount: 0, planCount: 0, tagCount: 0, photoCount: 0, photoBytes: 0, markdownCount: 1 }])
  mocks.preview.mockResolvedValue({ backupId: 'backup-1', sourceChecksum: 'e71fa2190541574b', snapshot: { savedMemos: [{ id: 'one' }], todoItems: [], planItems: [], planTags: [], photos: [] } })
  mocks.restore.mockResolvedValue({ imported: true, memoCount: 1, todoCount: 0, planCount: 0, tagCount: 0, photoCount: 0, markdownCount: 1, detachedReferences: 0, recoveryPath: '/app/restores/r', markdownFailures: [] })
  mocks.activate.mockResolvedValue({ restoreId: '00112233445566778899aabbccddeeff', alreadyActivated: false, livePath: '/app/live', previousPath: '/app/old', markdownFailures: [] })
  container=document.createElement('div'); document.body.appendChild(container); root=createRoot(container)
  await act(async()=>root.render(<SettingsInterface onMessage={mocks.message} />))
})
afterEach(async()=>{ await act(async()=>root.unmount()); container.remove() })
async function selectBackup() {
  await act(async()=>button('选择本地备份').click())
  await act(async()=>{ const select=container.querySelector<HTMLSelectElement>('#settings-backup-choice')!; select.value='backup-1'; select.dispatchEvent(new Event('change',{bubbles:true})) })
  await act(async()=>button('校验并预览').click())
}
describe('backup recovery settings',()=>{
  it('requires verified preview and a second confirmation, with cancellation preserving data',async()=>{
    await selectBackup()
    expect(mocks.restore).not.toHaveBeenCalled()
    await act(async()=>button('恢复为副本').click())
    expect(container.querySelector('[role=alertdialog]')?.textContent).toContain('现有内容会保留')
    expect(document.activeElement?.textContent).toBe('取消')
    await act(async()=>button('取消').click())
    expect(mocks.restore).not.toHaveBeenCalled()
    await act(async()=>button('恢复为副本').click())
    await act(async()=>(container.querySelector('.delete-confirm-actions .is-primary') as HTMLButtonElement).click())
    expect(mocks.restore.mock.calls[0].slice(1,3)).toEqual(['00112233445566778899aabbccddeeff','import'])
    expect(container.textContent).toContain('恢复完成')
    expect(container.querySelector('[role=alertdialog]')).toBeNull()
  })
  it('offers an isolated drill and keeps the import ID for safe retry after failure',async()=>{
    await selectBackup()
    mocks.restore.mockResolvedValueOnce({ imported:false,memoCount:1,todoCount:0,planCount:0,tagCount:0,photoCount:0,recoveryPath:'/drill',detachedReferences:0,markdownFailures:[] })
    await act(async()=>button('运行恢复演练').click())
    expect(mocks.restore.mock.calls[0][2]).toBe('drill')
    mocks.restore.mockRejectedValueOnce(new Error('磁盘已满'))
    await act(async()=>button('恢复为副本').click())
    await act(async()=>(container.querySelector('.delete-confirm-actions .is-primary') as HTMLButtonElement).click())
    expect(container.querySelector('[role=alertdialog]')).toBeTruthy()
    expect(mocks.message).toHaveBeenCalledWith(expect.stringContaining('磁盘已满'))
    await act(async()=>(container.querySelector('.delete-confirm-actions .is-primary') as HTMLButtonElement).click())
    expect(mocks.restore.mock.calls[1][1]).toBe(mocks.restore.mock.calls[2][1])
  })
  it('keeps recovery unavailable after failed validation',async()=>{
    mocks.preview.mockRejectedValue(new Error('备份校验失败'))
    await selectBackup()
    expect(button('恢复为副本')).toBeUndefined()
    expect(mocks.message).toHaveBeenCalledWith('备份校验失败')
  })
  it('requires an explicit second confirmation to create another set of recovered copies',async()=>{
    await selectBackup()
    await act(async()=>button('恢复为副本').click())
    await act(async()=>(container.querySelector('.delete-confirm-actions .is-primary') as HTMLButtonElement).click())
    expect(mocks.restore.mock.calls[0][4]).toBe(false)
    await act(async()=>button('再次恢复为新副本').click())
    expect(container.querySelector('[role=alertdialog]')?.textContent).toContain('另建一批恢复副本')
    await act(async()=>button('取消').click())
    expect(mocks.restore).toHaveBeenCalledTimes(1)
    await act(async()=>button('再次恢复为新副本').click())
    await act(async()=>button('创建新副本').click())
    expect(mocks.restore.mock.calls[1][4]).toBe(true)
  })
  it('requires a separate confirmation before switching a damaged live journal to a verified copy',async()=>{
    await selectBackup()
    await act(async()=>button('主日志损坏时启用此备份').click())
    expect(container.querySelector('[role=alertdialog]')?.textContent).toContain('原日志完整保留')
    await act(async()=>button('取消').click())
    expect(mocks.activate).not.toHaveBeenCalled()
    await act(async()=>button('主日志损坏时启用此备份').click())
    await act(async()=>button('校验并启用').click())
    expect(mocks.activate).toHaveBeenCalledWith(expect.objectContaining({ backupId:'backup-1' }), '00112233445566778899aabbccddeeff', expect.anything())
    expect(container.textContent).toContain('原日志保留在')
  })
})

describe('automatic sync timing settings', () => {
  it('persists separate local and remote intervals from the settings controls', async () => {
    const local = container.querySelector<HTMLSelectElement>('#settings-sync-min-interval')!
    const remote = container.querySelector<HTMLSelectElement>('#settings-sync-remote-interval')!
    expect(local.value).toBe('30')
    expect(remote.value).toBe('5')
    await act(async () => { local.value = '120'; local.dispatchEvent(new Event('change', { bubbles: true })) })
    await act(async () => { remote.value = '10'; remote.dispatchEvent(new Event('change', { bubbles: true })) })
    expect(JSON.parse(localStorage.getItem('memos_webdav_auto_sync_preferences')!)).toEqual({ minIntervalSeconds: 120, remotePollMinutes: 10 })
    expect(mocks.message).toHaveBeenCalledWith('自动同步时间已保存，仅作用于这台电脑')
  })
})
