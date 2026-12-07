import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { invoke } from '@tauri-apps/api/core'
import { getVersion } from '@tauri-apps/api/app'
import * as settingsModule from '../shared/settings'
import * as platform from '../shared/platform'
import * as storage from '../shared/storage-adapter'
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
  vi.mocked(invoke).mockReset().mockImplementation(async (command) => command === 'get_webdav_credential_status' ? { configured: false, username: null } : false as never)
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

it('opens release notes as a read-only settings page and restores the form when leaving it', async () => {
  const releaseNotes = button('发布说明')
  await act(async () => releaseNotes.click())

  expect(releaseNotes.getAttribute('aria-current')).toBe('page')
  const panel = container.querySelector('.main-settings-release-notes')!
  const versions = [...panel.querySelectorAll('h2')].map((heading) => heading.textContent ?? '')
  expect(versions).toContain('v0.2.34')
  expect(versions).toEqual([...versions].sort((a, b) => b.localeCompare(a, 'en', { numeric: true })))
  expect(panel.textContent).toContain('Windows 检查更新')
  expect(container.querySelector<HTMLFormElement>('#main-settings-form')!.hidden).toBe(true)
  expect(container.querySelector<HTMLElement>('.main-settings-footer')!.hidden).toBe(true)

  await act(async () => button('通用').click())
  expect(container.querySelector('.main-settings-release-notes')).toBeNull()
  expect(container.querySelector<HTMLFormElement>('#main-settings-form')!.hidden).toBe(false)
  expect(container.querySelector<HTMLElement>('.main-settings-footer')!.hidden).toBe(false)
})

describe('Windows version check', () => {
  beforeEach(async () => {
    vi.spyOn(platform, 'isWindowsDesktop').mockReturnValue(true)
    vi.spyOn(storage, 'usesNativeRecordStore').mockReturnValue(true)
    vi.mocked(getVersion).mockResolvedValue('0.2.9')
    await act(async () => button('关于').click())
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.mocked(getVersion).mockReset()
    vi.unstubAllGlobals()
  })

  it('checks only on request, pops up update dialog, and falls back to browser when sha256 is absent', async () => {
    const fetchVersion = vi.fn().mockResolvedValue(new Response(JSON.stringify({ version: '0.2.10', url: 'https://example.com/' })))
    vi.stubGlobal('fetch', fetchVersion)
    expect(fetchVersion).not.toHaveBeenCalled()
    expect(invoke).not.toHaveBeenCalledWith('check_local_update', {})

    await act(async () => button('检查更新').click())
    expect(fetchVersion).toHaveBeenCalledWith('https://alpacaa1.github.io/memos-desktop/windows.json', expect.objectContaining({ credentials: 'omit', redirect: 'error' }))
    expect(container.querySelector('.main-settings-about [role="status"]')?.textContent).toContain('发现新版本 0.2.10，当前版本 0.2.9')
    expect(container.querySelector('[role="dialog"]')?.textContent).toContain('发现新版本 v0.2.10')
    await act(async () => button('前往下载').click())
    expect(invoke).toHaveBeenCalledWith('open_external_http_url', { url: 'https://github.com/alpacaA1/memos-desktop-windows-build/releases/tag/v0.2.10' })
  })

  it('downloads and launches installer after confirming in the update dialog, and handles errors with retry/fallback', async () => {
    const sha256 = 'a'.repeat(64)
    const fetchVersion = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      version: '0.3.2',
      sha256,
      size: 5_347_738,
      notes: '修复同步并新增应用内更新',
    })))
    vi.stubGlobal('fetch', fetchVersion)

    await act(async () => button('检查更新').click())
    const dialog = container.querySelector('[role="dialog"]')!
    expect(dialog).not.toBeNull()
    expect(dialog.textContent).toContain('发现新版本 v0.3.2')
    expect(dialog.textContent).toContain('5.1 MB')
    expect(dialog.textContent).toContain('修复同步并新增应用内更新')

    // Closing with 稍后再说 keeps the inline 查看更新 button to reopen later.
    await act(async () => button('稍后再说').click())
    expect(container.querySelector('[role="dialog"]')).toBeNull()
    await act(async () => button('查看更新').click())
    expect(container.querySelector('[role="dialog"]')).not.toBeNull()

    // First attempt fails: shows error and offers both 重试下载 and 前往下载 fallback.
    vi.mocked(invoke).mockImplementationOnce(async () => { throw new Error('仓库尚未设为公开') })
    await act(async () => button('确认下载并安装').click())
    expect(invoke).toHaveBeenCalledWith('download_and_launch_windows_update', {
      version: '0.3.2',
      sha256,
      expectedSize: 5_347_738,
    })
    expect(container.querySelector('[role="dialog"] [role="alert"]')?.textContent).toContain('仓库尚未设为公开')
    expect(button('前往下载')).toBeDefined()

    // Retry succeeds and enters launching state.
    vi.mocked(invoke).mockResolvedValueOnce({ version: '0.3.2', installerPath: 'C:\\updates\\setup.exe', launching: true })
    await act(async () => button('重试下载').click())
    expect(container.querySelector('[role="dialog"]')?.textContent).toContain('校验通过，正在启动安装向导')
  })

  it('reports request or data failures and recovers on retry without offering a downgrade', async () => {
    vi.stubGlobal('fetch', vi.fn()
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(new Response(JSON.stringify({ version: '0.2.10-preview' })))
      .mockResolvedValueOnce(new Response(JSON.stringify({ version: '0.2.9' })))
      .mockResolvedValueOnce(new Response(JSON.stringify({ version: '0.2.8' }))))

    for (let attempt = 0; attempt < 2; attempt++) {
      await act(async () => button('检查更新').click())
      expect(container.querySelector('.main-settings-about [role="status"]')?.textContent).toBe('暂时无法检查更新，请重试')
      expect(container.querySelector('[role="dialog"]')).toBeNull()
      expect(button('查看更新')).toBeUndefined()
    }
    await act(async () => button('检查更新').click())
    expect(container.querySelector('.main-settings-about [role="status"]')?.textContent).toBe('已是最新版本')
    expect(container.querySelector('[role="dialog"]')).toBeNull()
    await act(async () => button('检查更新').click())
    expect(container.querySelector('.main-settings-about [role="status"]')?.textContent).toBe('当前版本 0.2.9，最新正式版 0.2.8')
    expect(container.querySelector('[role="dialog"]')).toBeNull()
    expect(button('查看更新')).toBeUndefined()
  })
})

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


describe('settings save state', () => {
  const blur = () => container.querySelector<HTMLSelectElement>('#settings-blur')!
  const changeBlur = async (value: string) => act(async () => {
    blur().value = value; blur().dispatchEvent(new Event('change', { bubbles: true }))
  })
  it('tracks unsaved changes, preserves them on save failure and clears them after retry', async () => {
    const save = vi.spyOn(settingsModule, 'saveSettings').mockRejectedValueOnce(new Error('write failed')).mockResolvedValueOnce(undefined)
    expect(button('保存常规设置').disabled).toBe(true)
    await changeBlur('collapse')
    expect(container.textContent).toContain('有未保存的修改')
    expect(button('保存常规设置').disabled).toBe(false)
    await act(async () => container.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })))
    expect(container.textContent).toContain('保存失败，修改仍保留')
    expect(blur().value).toBe('collapse')
    await act(async () => container.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })))
    expect(save).toHaveBeenCalledTimes(2)
    expect(button('保存常规设置').disabled).toBe(true)
    expect(container.textContent).toContain('常规设置已保存')
    save.mockRestore()
  })
  it('clears dirty state when reverting a field and keeps immediate options independent', async () => {
    await changeBlur('hide')
    expect(button('保存常规设置').disabled).toBe(false)
    await changeBlur('none')
    expect(button('保存常规设置').disabled).toBe(true)
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="始终置顶"]')!.click())
    expect(button('保存常规设置').disabled).toBe(true)
  })
})

describe('independent WebDAV credential saving and validation', () => {
  const saved = { configured: true, username: 'a@example.com' }
  const savedState = () => container.querySelector('[aria-label="坚果云凭据保存状态"]')!.textContent!
  const validationState = () => container.querySelector('[aria-label="坚果云连接验证状态"]')!.textContent!
  const input = (id: string) => container.querySelector<HTMLInputElement>(id)!
  async function typeInto(id: string, value: string) {
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input(id), value)
      input(id).dispatchEvent(new Event('input', { bubbles: true }))
    })
  }
  async function enterCredentials() {
    await typeInto('#settings-sync-account', saved.username)
    await typeInto('#settings-sync-password', 'test-app-password')
  }

  it('saves offline without reading records or validating, then retains saved status after a 503', async () => {
    const records = vi.spyOn(settingsModule, 'getSavedMemos').mockRejectedValue(new Error('local journal unavailable'))
    const dirty = vi.fn()
    await act(async () => root.render(<SettingsInterface onMessage={mocks.message} onDirtyChange={dirty} />))
    vi.mocked(invoke).mockImplementation(async (command) => {
      if (command === 'save_webdav_credentials') return saved as never
      if (command === 'verify_webdav_credentials') throw new Error('坚果云服务暂时不可用（HTTP 503）')
      return false as never
    })
    try {
      await enterCredentials()
      expect(savedState()).toContain('有未保存的修改')
      expect(dirty).toHaveBeenLastCalledWith(true)
      expect(button('保存常规设置').disabled).toBe(true)
      expect(container.querySelector('.main-settings-footer')!.textContent).toContain('坚果云凭据有未保存的修改')
      await act(async () => button('保存账号和密码').click())
      expect(invoke).toHaveBeenCalledWith('save_webdav_credentials', { username: saved.username, appPassword: 'test-app-password' })
      expect(vi.mocked(invoke).mock.calls.some(([command]) => command === 'verify_webdav_credentials')).toBe(false)
      expect(records).not.toHaveBeenCalled()
      expect(savedState()).toContain('已保存到本机系统安全存储')
      expect(validationState()).toContain('尚未验证')
      expect(input('#settings-sync-password').value).toBe('')
      expect(dirty).toHaveBeenLastCalledWith(false)
      expect(JSON.stringify({ ...localStorage })).not.toContain('test-app-password')

      await act(async () => button('验证连接').click())
      expect(invoke).toHaveBeenCalledWith('verify_webdav_credentials', {})
      expect(validationState()).toContain('HTTP 503')
      expect(savedState()).toContain('已保存到本机系统安全存储')
      expect(vi.mocked(invoke).mock.calls.filter(([command]) => command === 'save_webdav_credentials')).toHaveLength(1)
      expect(vi.mocked(invoke).mock.calls.some(([command]) => command === 'clear_webdav_credentials')).toBe(false)
      expect(mocks.message).toHaveBeenLastCalledWith(expect.stringContaining('已保存的账号和密码仍保留'))
    } finally { records.mockRestore() }
  })

  it('preserves entered credentials and reports a secure storage failure instead of claiming they were saved', async () => {
    vi.mocked(invoke).mockRejectedValueOnce(new Error('钥匙串访问失败'))
    await enterCredentials()
    await act(async () => button('保存账号和密码').click())
    expect(savedState()).toContain('保存失败：钥匙串访问失败')
    expect(savedState()).not.toContain('已保存到本机系统安全存储')
    expect(input('#settings-sync-password').value).toBe('test-app-password')
    expect(button('保存账号和密码').disabled).toBe(false)
    expect(validationState()).toContain('尚未验证')
  })

  it('loads saved status on reopening and verifies using the keychain without restoring a password into the input', async () => {
    vi.mocked(invoke).mockImplementation(async (command) => command === 'get_webdav_credential_status' ? saved as never : false as never)
    await act(async () => root.render(<SettingsInterface key="reopened" onMessage={mocks.message} />))
    expect(input('#settings-sync-account').value).toBe(saved.username)
    expect(input('#settings-sync-password').value).toBe('')
    expect(input('#settings-sync-password').placeholder).toContain('已保存')
    expect(savedState()).toContain('已保存到本机系统安全存储')
    expect(button('验证连接').disabled).toBe(false)
    await act(async () => button('验证连接').click())
    expect(invoke).toHaveBeenCalledWith('verify_webdav_credentials', {})
    expect(validationState()).toContain('验证通过')
    expect(vi.mocked(invoke).mock.calls.some(([command]) => command === 'save_webdav_credentials')).toBe(false)
  })

  it('validates unsaved input separately and locks conflicting actions until the request completes', async () => {
    let complete!: () => void
    vi.mocked(invoke).mockImplementation(async (command) => {
      if (command === 'verify_webdav_credentials') await new Promise<void>((resolve) => { complete = resolve })
      return undefined as never
    })
    await enterCredentials()
    await act(async () => button('验证连接').click())
    expect(invoke).toHaveBeenCalledWith('verify_webdav_credentials', { username: saved.username, appPassword: 'test-app-password' })
    expect(validationState()).toContain('正在验证')
    expect(input('#settings-sync-password').disabled).toBe(true)
    expect(button('保存账号和密码').disabled).toBe(true)
    expect(button('同步一次').disabled).toBe(true)
    await act(async () => complete())
    expect(validationState()).toContain('验证通过')
    expect(savedState()).toContain('有未保存的修改')
    expect(input('#settings-sync-password').value).toBe('test-app-password')
    expect(vi.mocked(invoke).mock.calls.some(([command]) => command === 'save_webdav_credentials')).toBe(false)
  })

  it('keeps credential drafts separate when ordinary settings are saved', async () => {
    const save = vi.spyOn(settingsModule, 'saveSettings').mockResolvedValue(undefined)
    try {
      await enterCredentials()
      const blur = container.querySelector<HTMLSelectElement>('#settings-blur')!
      await act(async () => { blur.value = 'collapse'; blur.dispatchEvent(new Event('change', { bubbles: true })) })
      expect(button('保存常规设置').disabled).toBe(false)
      await act(async () => container.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })))
      expect(save).toHaveBeenCalledTimes(1)
      expect(savedState()).toContain('有未保存的修改')
      expect(button('保存常规设置').disabled).toBe(true)
      expect(vi.mocked(invoke).mock.calls.some(([command]) => command === 'save_webdav_credentials')).toBe(false)
    } finally { save.mockRestore() }
  })

  it('shows removal separately from saving and clears both local credential and validation status', async () => {
    let complete!: () => void
    vi.mocked(invoke).mockImplementation(async (command) => {
      if (command === 'get_webdav_credential_status') return saved as never
      if (command === 'clear_webdav_credentials') {
        await new Promise<void>((resolve) => { complete = resolve })
        return { configured: false, username: null } as never
      }
      return undefined as never
    })
    await act(async () => root.render(<SettingsInterface key="saved-removal" onMessage={mocks.message} />))
    await act(async () => button('验证连接').click())
    expect(validationState()).toContain('验证通过')
    await act(async () => button('关闭自动同步并移除密码').click())
    expect(savedState()).toContain('正在移除')
    expect(button('保存账号和密码').disabled).toBe(true)
    await act(async () => complete())
    expect(savedState()).toContain('尚未保存')
    expect(validationState()).toContain('尚未验证')
    expect(input('#settings-sync-account').value).toBe('')
  })
})

describe('memo typography settings', () => {
  afterEach(() => {
    document.documentElement.style.removeProperty('--font-sans')
    vi.restoreAllMocks()
  })

  it('reads local system fonts, searches and saves global UI and Memo fonts, and restores defaults', async () => {
    vi.spyOn(storage, 'usesNativeRecordStore').mockReturnValue(true)
    vi.mocked(invoke).mockImplementation(async (command: string) => {
      if (command === 'list_system_fonts') return ['JetBrains Mono', 'LXGW WenKai', '微软雅黑']
      if (command === 'get_webdav_credential_status') return { configured: false, username: null }
      return false as never
    })

    const uiFontBtn = container.querySelector<HTMLButtonElement>('#settings-ui-font')!
    const memoFontBtn = container.querySelector<HTMLButtonElement>('#settings-memo-font')!
    const sizeSelect = container.querySelector<HTMLSelectElement>('#settings-memo-font-size')!
    const resetBtn = button('恢复默认字体与字号')
    expect(uiFontBtn.textContent).toContain('系统默认')
    expect(memoFontBtn.textContent).toContain('跟随界面字体（默认）')
    expect(sizeSelect.value).toBe('17')
    expect(resetBtn.disabled).toBe(true)

    // Open UI font picker, load system fonts, search, and pick a local font.
    await act(async () => uiFontBtn.click())
    expect(invoke).toHaveBeenCalledWith('list_system_fonts', { refresh: false })
    const searchInput = container.querySelector<HTMLInputElement>('.font-picker-search')!
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
      setter.call(searchInput, 'WenKai')
      searchInput.dispatchEvent(new Event('input', { bubbles: true }))
    })
    const localOption = [...container.querySelectorAll<HTMLButtonElement>('[role="option"]')]
      .find((node) => node.textContent?.includes('LXGW WenKai'))!
    await act(async () => localOption.click())
    expect(uiFontBtn.textContent).toContain('LXGW WenKai')
    expect(document.documentElement.style.getPropertyValue('--font-sans')).toContain('"LXGW WenKai"')

    // Open Memo font picker and choose a different local font.
    await act(async () => memoFontBtn.click())
    const memoOption = [...container.querySelectorAll<HTMLButtonElement>('[role="option"]')]
      .find((node) => node.textContent?.includes('微软雅黑'))!
    await act(async () => memoOption.click())

    await act(async () => {
      sizeSelect.value = '18'
      sizeSelect.dispatchEvent(new Event('change', { bubbles: true }))
    })
    expect(JSON.parse(localStorage.getItem('memos_typography_preferences')!)).toEqual({
      uiFontFamily: 'LXGW WenKai',
      fontFamily: '微软雅黑',
      fontSize: 18,
    })
    expect(resetBtn.disabled).toBe(false)

    await act(async () => resetBtn.click())
    expect(uiFontBtn.textContent).toContain('系统默认')
    expect(memoFontBtn.textContent).toContain('跟随界面字体（默认）')
    expect(sizeSelect.value).toBe('17')
    expect(document.documentElement.style.getPropertyValue('--font-sans')).toBe('')
    expect(JSON.parse(localStorage.getItem('memos_typography_preferences')!)).toEqual({
      fontFamily: 'system',
      fontSize: 17,
    })
    expect(mocks.message).toHaveBeenCalledWith('已恢复默认字体与字号')
  })

  it('checks local update info and triggers install in the About section', async () => {
    vi.mocked(invoke).mockImplementation(async (command: string) => {
      if (command === 'check_local_update') {
        return {
          supported: true,
          currentVersion: '0.1.0',
          workspaceVersion: '0.2.3',
          builtVersion: '0.2.3',
          installedVersion: '0.1.0',
          projectDir: '/tmp/memos-extension',
          targetAppPath: '/Applications/Memos Desktop.app',
          canBuild: true,
        } as never
      }
      if (command === 'install_local_update') {
        return {
          installedVersion: '0.2.3',
          targetAppPath: '/Applications/Memos Desktop.app',
          relaunching: true,
        } as never
      }
      return false as never
    })

    await act(async () => button('关于').click())
    expect(container.textContent).toContain('0.2.3')
    expect(container.textContent).toContain('/Applications/Memos Desktop.app')

    await act(async () => button('安装已构建版本 (0.2.3)').click())
    expect(vi.mocked(invoke)).toHaveBeenCalledWith('install_local_update', { rebuild: false })
    expect(mocks.message).toHaveBeenCalledWith('已安装 0.2.3，正在重启应用…')
  })

  it('hides macOS-only local update metadata in About when unsupported (e.g. Windows)', async () => {
    vi.mocked(invoke).mockImplementation(async (command: string) => {
      if (command === 'check_local_update') {
        return {
          supported: false,
          currentVersion: '0.2.31',
          workspaceVersion: null,
          builtVersion: null,
          installedVersion: null,
          projectDir: '',
          targetAppPath: '/Applications/Memos Desktop.app',
          canBuild: false,
        } as never
      }
      return false as never
    })

    await act(async () => button('关于').click())
    expect(container.textContent).not.toContain('/Applications/Memos Desktop.app')
    expect(container.textContent).not.toContain('更新目标')
  })

  it('toggles typewriter mode in general reading settings and notifies listeners', async () => {
    localStorage.removeItem('memos_typewriter_mode')
    const events: boolean[] = []
    const onChanged = (event: Event) => {
      events.push((event as CustomEvent<boolean>).detail)
    }
    window.addEventListener('memos_typewriter_mode_changed', onChanged)
    try {
      const toggle = container.querySelector<HTMLButtonElement>('button[role="switch"][aria-label="打字机模式"]')!
      expect(toggle).toBeTruthy()
      expect(toggle.getAttribute('aria-checked')).toBe('false')

      await act(async () => toggle.click())
      expect(toggle.getAttribute('aria-checked')).toBe('true')
      expect(localStorage.getItem('memos_typewriter_mode')).toBe('true')
      expect(events).toEqual([true])
      expect(mocks.message).toHaveBeenCalledWith('打字机模式：已开启')
    } finally {
      window.removeEventListener('memos_typewriter_mode_changed', onChanged)
    }
  })

  it('tests Amap Web Service Key connectivity from general settings and reports status', async () => {
    const originalFetch = globalThis.fetch
    try {
      globalThis.fetch = vi.fn(async () => ({
        ok: true,
        json: async () => ({
          status: '1',
          pois: [
            { id: 'B01', name: '苏州博物馆', address: '东北街204号', adname: '姑苏区', location: '120.6323,31.3210' },
          ],
        }),
      })) as unknown as typeof fetch

      const keyInput = container.querySelector<HTMLInputElement>('#settings-amap-key')!
      const testBtn = button('测试连接')
      expect(testBtn.disabled).toBe(true)

      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(keyInput, 'amapTestKey123')
        keyInput.dispatchEvent(new Event('input', { bubbles: true }))
      })
      expect(button('测试连接').disabled).toBe(false)

      await act(async () => button('测试连接').click())
      const status = container.querySelector('[aria-label="高德连接测试状态"]')
      expect(status?.textContent).toContain('连接正常')
      expect(status?.textContent).toContain('苏州博物馆')
      expect(mocks.message).toHaveBeenCalledWith('高德连接测试通过')

      globalThis.fetch = vi.fn(async () => ({
        ok: true,
        json: async () => ({ status: '0', info: 'INVALID_USER_KEY', infocode: '10001' }),
      })) as unknown as typeof fetch

      await act(async () => button('测试连接').click())
      expect(container.querySelector('[aria-label="高德连接测试状态"]')?.textContent).toContain('Key 无效')
    } finally {
      globalThis.fetch = originalFetch
    }
  })
})
