import { useEffect, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { getTauriVersion, getVersion } from '@tauri-apps/api/app'
import { getDefaultSettings, getSavedMemos, getSettings, saveSettings } from '../shared/settings'
import { createLocalBackup, getLocalDataInventory, type LocalDataInventory } from '../shared/local-backup'
import { BrandGlyph } from '../shared/BrandGlyph'
import { DeleteConfirmation } from './DeleteConfirmation'
import { activateLocalBackupRecovery, createRestorationId, listLocalBackups, previewLocalBackup, restoreLocalBackup, type LocalBackupSummary, type LocalBackupPreview, type BackupRestorationResult, type RecoveryActivationResult } from '../shared/backup-restoration'
import { checkPeriodicBackup, getPeriodicBackupStatus, subscribePeriodicBackup } from '../shared/periodic-backup'
import { syncWebDavOnce, type ManualSyncReport } from '../shared/webdav-sync'
import { getAutoSyncPreferences, getAutoSyncStatus, notifyAutoSyncSettingsChanged, saveAutoSyncPreferences, AUTO_SYNC_STATUS_KEY, type AutoSyncPreferences, type AutoSyncStatus } from '../shared/auto-webdav-sync'
import type { DesktopBlurBehavior, ExtensionSettings } from '../shared/types'

interface SettingsInterfaceProps {
  onMessage: (message: string) => void
}

type SettingsSection = 'general' | 'storage' | 'sync' | 'github' | 'about'
type CredentialStatus = { configured: boolean; username: string | null }

const sections: { id: SettingsSection; label: string }[] = [
  { id: 'general', label: '通用' },
  { id: 'storage', label: '本地存储' },
  { id: 'sync', label: '坚果云同步' },
  { id: 'github', label: 'GitHub' },
  { id: 'about', label: '关于' },
]

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  const unit = bytes < 1024 * 1024 ? 'KB' : bytes < 1024 * 1024 * 1024 ? 'MB' : 'GB'
  const divisor = unit === 'KB' ? 1024 : unit === 'MB' ? 1024 * 1024 : 1024 * 1024 * 1024
  return `${(bytes / divisor).toFixed(1)} ${unit}`
}

function AboutPanel() {
  const [appVersion, setAppVersion] = useState('读取中…')
  const [tauriVersion, setTauriVersion] = useState('读取中…')

  useEffect(() => {
    let active = true
    void Promise.allSettled([getVersion(), getTauriVersion()]).then(([app, tauri]) => {
      if (!active) return
      setAppVersion(app.status === 'fulfilled' ? app.value : '暂不可用')
      setTauriVersion(tauri.status === 'fulfilled' ? tauri.value : '暂不可用')
    })
    return () => { active = false }
  }, [])

  return <div className="main-settings-about">
    <header className="main-settings-about-header">
      <h1>关于</h1>
      <p>关于 Memos Quick Capture</p>
    </header>
    <div className="main-settings-about-panel">
      <div className="main-settings-about-brand">
        <BrandGlyph size={112} />
        <h2>Memos Quick Capture</h2>
        <p>随时记录 Memo 和 Todo 的桌面工具。</p>
      </div>
      <dl className="main-settings-about-details">
        <div><dt>应用版本</dt><dd>{appVersion}</dd></div>
        <div><dt>Tauri 版本</dt><dd>{tauriVersion}</dd></div>
      </dl>
    </div>
  </div>
}

export function SettingsInterface({ onMessage }: SettingsInterfaceProps) {
  const [settings, setSettings] = useState<ExtensionSettings>(getDefaultSettings)
  const [isAlwaysOnTop, setIsAlwaysOnTop] = useState(() => localStorage.getItem('memos_always_on_top') !== 'false')
  const [autostartEnabled, setAutostartEnabled] = useState<boolean | null>(null)
  const [updatingAutostart, setUpdatingAutostart] = useState(false)
  const [activeSection, setActiveSection] = useState<SettingsSection>('general')
  const [saving, setSaving] = useState(false)
  const [inventory, setInventory] = useState<LocalDataInventory | null>(null)
  const [inspecting, setInspecting] = useState(false)
  const [backingUp, setBackingUp] = useState(false)
  const [verifyingBackup, setVerifyingBackup] = useState(false)
  const [backupPath, setBackupPath] = useState('')
  const [periodicBackup, setPeriodicBackup] = useState(getPeriodicBackupStatus)
  const [backups, setBackups] = useState<LocalBackupSummary[] | null>(null)
  const [selectedBackupId, setSelectedBackupId] = useState('')
  const [backupPreview, setBackupPreview] = useState<LocalBackupPreview | null>(null)
  const [restoreId, setRestoreId] = useState('')
  const [restoration, setRestoration] = useState<BackupRestorationResult | null>(null)
  const [activation, setActivation] = useState<RecoveryActivationResult | null>(null)
  const [restoreBusy, setRestoreBusy] = useState(false)
  const [confirmingRestore, setConfirmingRestore] = useState(false)
  const [confirmingActivation, setConfirmingActivation] = useState(false)
  const [newRestoreOperation, setNewRestoreOperation] = useState(false)
  const [syncAccount, setSyncAccount] = useState('')
  const [syncPassword, setSyncPassword] = useState('')
  const [syncBusy, setSyncBusy] = useState(false)
  const [syncReport, setSyncReport] = useState<ManualSyncReport | null>(null)
  const [savedSyncCredentials, setSavedSyncCredentials] = useState<CredentialStatus | null>(null)
  const [autoSyncStatus, setAutoSyncStatus] = useState<AutoSyncStatus | null>(getAutoSyncStatus)
  const [autoSyncPreferences, setAutoSyncPreferences] = useState<AutoSyncPreferences>(getAutoSyncPreferences)
  const [credentialBusy, setCredentialBusy] = useState(false)
  const storageBusy = inspecting || backingUp || verifyingBackup || restoreBusy
  const contentRef = useRef<HTMLDivElement>(null)

  useEffect(() => { void getSettings().then(setSettings) }, [])
  useEffect(() => subscribePeriodicBackup(setPeriodicBackup), [])
  useEffect(() => {
    let active = true
    void invoke<CredentialStatus>('get_webdav_credential_status').then((status) => {
      if (!active || !status || typeof status !== 'object') return
      setSavedSyncCredentials(status)
      if (status.username) setSyncAccount((current) => current || status.username || '')
    }).catch(() => { if (active) onMessage('系统凭据状态读取失败，仍可手动同步') })
    const refresh = () => setAutoSyncStatus(getAutoSyncStatus())
    const onStorage = (event: StorageEvent) => { if (event.key === AUTO_SYNC_STATUS_KEY) refresh() }
    window.addEventListener('storage', onStorage)
    window.addEventListener('memos_auto_sync_status', refresh)
    return () => { active = false; window.removeEventListener('storage', onStorage); window.removeEventListener('memos_auto_sync_status', refresh) }
  }, [])

  useEffect(() => {
    let active = true
    void invoke<boolean>('get_autostart_enabled')
      .then((enabled) => { if (active) setAutostartEnabled(enabled) })
      .catch(() => { if (active) onMessage('开机自启状态读取失败') })
    return () => { active = false }
  }, [])

  useEffect(() => {
    if (activeSection !== 'about') {
      contentRef.current?.querySelector<HTMLElement>(`#settings-${activeSection}`)?.scrollIntoView?.({ behavior: 'smooth', block: 'start' })
    }
  }, [activeSection])

  const update = (patch: Partial<ExtensionSettings>) => setSettings((current) => ({ ...current, ...patch }))

  const toggleAlwaysOnTop = async () => {
    const next = !isAlwaysOnTop
    try {
      await invoke('set_always_on_top', { alwaysOnTop: next })
      localStorage.setItem('memos_always_on_top', String(next))
      setIsAlwaysOnTop(next)
    } catch {
      onMessage('置顶状态更新失败')
    }
  }

  const toggleAutostart = async () => {
    if (autostartEnabled === null || updatingAutostart) return
    const next = !autostartEnabled
    setUpdatingAutostart(true)
    try {
      const enabled = await invoke<boolean>('set_autostart_enabled', { enabled: next })
      setAutostartEnabled(enabled)
      if (enabled !== next) onMessage('开机自启状态更新失败')
    } catch {
      onMessage('开机自启状态更新失败')
    } finally {
      setUpdatingAutostart(false)
    }
  }

  const handleSave = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    setSaving(true)
    try {
      await saveSettings(settings)
      onMessage('设置已保存')
    } catch {
      onMessage('设置保存失败')
    } finally {
      setSaving(false)
    }
  }

  const inspectLocalData = async () => {
    setInspecting(true)
    try {
      setInventory(await getLocalDataInventory(settings.localMemosDir))
    } catch (error) {
      onMessage(error instanceof Error ? error.message : '本地数据盘点失败')
    } finally {
      setInspecting(false)
    }
  }

  const createBackup = async () => {
    setBackingUp(true)
    setBackupPath('')
    try {
      const result = await createLocalBackup(settings.localMemosDir)
      setInventory(result.inventory)
      setBackupPath(result.path)
      onMessage('本地备份已完成，文件数量和大小已核对')
    } catch (error) {
      onMessage(error instanceof Error ? error.message : '本地备份失败')
    } finally {
      setBackingUp(false)
    }
  }

  const verifyBackup = async () => {
    setVerifyingBackup(true)
    try {
      const path = await invoke<string>('verify_latest_local_backup')
      setBackupPath(path)
      onMessage('最近一次本地备份校验通过')
    } catch (error) {
      onMessage(error instanceof Error ? error.message : String(error))
    } finally {
      setVerifyingBackup(false)
    }
  }

  const showSection = (id: SettingsSection) => {
    setActiveSection(id)
  }

  const loadBackups = async () => {
    setRestoreBusy(true)
    try { setBackups(await listLocalBackups()) }
    catch (error) { onMessage(error instanceof Error ? error.message : String(error)) }
    finally { setRestoreBusy(false) }
  }

  const previewBackup = async () => {
    if (!selectedBackupId) return
    setRestoreBusy(true)
    setBackupPreview(null)
    setRestoration(null)
    setActivation(null)
    try {
      setBackupPreview(await previewLocalBackup(selectedBackupId))
      setRestoreId(createRestorationId())
    } catch (error) { onMessage(error instanceof Error ? error.message : String(error)) }
    finally { setRestoreBusy(false) }
  }

  const runRestoration = async (mode: 'import' | 'drill') => {
    if (!backupPreview || storageBusy) return
    setRestoreBusy(true)
    try {
      const result = await restoreLocalBackup(backupPreview, mode === 'drill' ? createRestorationId() : restoreId, mode, settings.localMemosDir, mode === 'import' && newRestoreOperation)
      setRestoration(result)
      if (result.imported) setRestoreId(result.restoreId)
      setConfirmingRestore(false)
      setNewRestoreOperation(false)
      onMessage(mode === 'drill' ? '恢复演练通过，记录和原图已在独立目录重建' : result.markdownFailures.length ? '记录已恢复，部分 Markdown 副本未写入；可重新核对并重试' : result.alreadyImported ? '这份备份已恢复过，本次已核对恢复凭据' : '备份已恢复为副本')
    } catch (error) { onMessage(`${error instanceof Error ? error.message : String(error)}；保留当前备份选择后重试即可`) }
    finally { setRestoreBusy(false) }
  }

  const activateRecovery = async () => {
    if (!backupPreview || storageBusy) return
    setRestoreBusy(true)
    try {
      const result = await activateLocalBackupRecovery(backupPreview, restoreId, settings.localMemosDir)
      setActivation(result)
      setRestoreId(result.restoreId)
      setConfirmingActivation(false)
      onMessage(result.markdownFailures.length ? '恢复副本已启用，部分 Markdown 文件未写入，请核对后重新载入界面' : '恢复副本已启用，正在重新载入界面')
      if (!result.markdownFailures.length && '__TAURI_INTERNALS__' in window) window.setTimeout(() => { window.location.reload() }, 800)
    } catch (error) { onMessage(`${error instanceof Error ? error.message : String(error)}；原有日志保留，请核对后重试`) }
    finally { setRestoreBusy(false) }
  }

  const syncOnce = async () => {
    if (syncBusy) return
    setSyncBusy(true)
    setSyncReport(null)
    try {
      const useSaved = savedSyncCredentials?.configured && savedSyncCredentials.username === syncAccount.trim() && !syncPassword
      const report = await syncWebDavOnce(useSaved ? undefined : syncAccount, useSaved ? undefined : syncPassword, settings.localMemosDir)
      setSyncReport(report)
      if (report.remaining) onMessage(`已上传 ${report.uploaded} 条，仍有 ${report.remaining} 条待同步；稍后继续`)
      else if (report.markdownFailures) onMessage(`记录已拉取，${report.markdownFailures} 个 Markdown 副本未写入，请核对`)
      else if (report.conflicts) onMessage(`已同步，另保留 ${report.conflicts} 条并发修改副本，请核对`)
      else onMessage(`同步完成：上传 ${report.uploaded} 条，拉取 ${report.imported} 条`)
    } catch (error) {
      onMessage(`${error instanceof Error ? error.message : String(error)}；本地记录及待同步状态会保留`)
    } finally { setSyncBusy(false) }
  }

  const saveSyncCredentials = async () => {
    if (credentialBusy || !syncAccount.trim() || !syncPassword) return
    setCredentialBusy(true)
    try {
      await getSavedMemos()
      const status = await invoke<CredentialStatus>('save_webdav_credentials', { username: syncAccount.trim(), appPassword: syncPassword })
      setSavedSyncCredentials(status)
      setSyncPassword('')
      notifyAutoSyncSettingsChanged()
      onMessage('账号已验证，应用密码已保存到系统凭据存储；自动同步已开启')
    } catch (error) { onMessage(error instanceof Error ? error.message : String(error)) }
    finally { setCredentialBusy(false) }
  }

  const clearSyncCredentials = async () => {
    if (credentialBusy) return
    setCredentialBusy(true)
    try {
      const status = await invoke<CredentialStatus>('clear_webdav_credentials')
      setSavedSyncCredentials(status)
      setSyncPassword('')
      notifyAutoSyncSettingsChanged()
      onMessage('自动同步已关闭，系统凭据存储中的应用密码已移除')
    } catch (error) { onMessage(error instanceof Error ? error.message : String(error)) }
    finally { setCredentialBusy(false) }
  }

  const updateAutoSyncPreferences = (patch: Partial<AutoSyncPreferences>) => {
    const next = { ...autoSyncPreferences, ...patch }
    try {
      saveAutoSyncPreferences(next)
      setAutoSyncPreferences(next)
      onMessage('自动同步时间已保存，仅作用于这台电脑')
    } catch (error) { onMessage(error instanceof Error ? error.message : String(error)) }
  }

  return <div className="main-settings">
    <nav className="main-settings-nav" aria-label="设置分类">
      {sections.map(({ id, label }) => <button key={id} type="button" className={`${activeSection === id ? 'is-selected' : ''} ${id === 'about' ? 'is-about' : ''}`}
        onClick={() => showSection(id)}>{label}</button>)}
    </nav>
    <div className={`main-settings-content ${activeSection === 'about' ? 'is-about' : ''}`} ref={contentRef}>
      <form className="main-settings-form" onSubmit={handleSave} hidden={activeSection === 'about'}>
        <h1>设置</h1>
        <section id="settings-general" className="main-settings-section">
          <h2>启动</h2>
          <div className="main-settings-row">
            <span className="main-settings-row-copy"><span>登录时自动启动</span><small>登录后显示收起气泡，不抢占当前窗口</small></span>
            <button type="button" className={`main-settings-switch ${autostartEnabled ? 'is-on' : ''}`}
              role="switch" aria-label="登录时自动启动" aria-checked={autostartEnabled === true}
              disabled={autostartEnabled === null || updatingAutostart} onClick={() => { void toggleAutostart() }}>
              <span />
            </button>
          </div>
          <h2>浮窗</h2>
          <div className="main-settings-row">
            <span>始终置顶</span>
            <button type="button" className={`main-settings-switch ${isAlwaysOnTop ? 'is-on' : ''}`}
              role="switch" aria-label="始终置顶" aria-checked={isAlwaysOnTop} onClick={() => { void toggleAlwaysOnTop() }}>
              <span />
            </button>
          </div>
          <label className="main-settings-row" htmlFor="settings-blur">
            <span>失焦行为</span>
            <span className="main-settings-select-wrap">
              <select id="settings-blur" value={settings.blurBehavior ?? 'none'}
                onChange={(event) => update({ blurBehavior: event.target.value as DesktopBlurBehavior })}>
                <option value="none">保持展开</option>
                <option value="collapse">收缩为悬浮气泡</option>
                <option value="hide">隐藏到系统托盘</option>
              </select>
              <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m5 7 5 5 5-5" /></svg>
            </span>
          </label>
        </section>

        <section id="settings-storage" className="main-settings-section">
          <h2>本地存储</h2>
          <div className="main-settings-row">
            <label htmlFor="settings-local-dir">Markdown 知识库目录</label>
            <div className="main-settings-field-with-action">
              <input id="settings-local-dir" value={settings.localMemosDir ?? ''} onChange={(event) => { update({ localMemosDir: event.target.value }); setInventory(null); setBackupPath('') }} />
              <button type="button" onClick={() => { void invoke('open_memos_dir', { dir: settings.localMemosDir }).catch(() => onMessage('打开目录失败')) }}>打开目录</button>
            </div>
          </div>
          <div className="main-settings-row">
            <span className="main-settings-row-copy"><span>数据盘点</span><small>包括列表记录、全部 Markdown 文件和照片原图</small></span>
            <div className="main-settings-storage-actions">
              <button type="button" disabled={storageBusy} onClick={() => { void inspectLocalData() }}>{inspecting ? '盘点中…' : '查看数量'}</button>
              <button type="button" disabled={storageBusy} onClick={() => { void createBackup() }}>{backingUp ? '备份中…' : '创建本地备份'}</button>
              <button type="button" disabled={storageBusy} onClick={() => { void verifyBackup() }}>{verifyingBackup ? '校验中…' : '校验最近备份'}</button>
            </div>
          </div>
          {inventory && <div className="main-settings-storage-summary" role="status">
            <span>Memo 列表 {inventory.memoListCount} 条 · Markdown {inventory.markdownCount} 个（{formatBytes(inventory.markdownBytes)}）</span>
            <span>Todo {inventory.todoCount} 条 · Plan {inventory.planCount} 条 · 标签 {inventory.tagCount} 个</span>
            <span>照片 {inventory.photoCount} 张（{formatBytes(inventory.photoBytes)}）</span>
            {inventory.missingMemoPaths.length > 0 && <strong>有 {inventory.missingMemoPaths.length} 条 Memo 没有对应 Markdown；正文仍会写入备份清单。</strong>}
            {inventory.missingPhotoIds.length > 0 && <strong>有 {inventory.missingPhotoIds.length} 张关联照片在本机缺失，备份前需要检查。</strong>}
          </div>}
          {backupPath && <p className="main-settings-backup-path">本地备份：<code>{backupPath}</code></p>}
          <p className="main-settings-backup-path" role="status">每周自动快照：{periodicBackup.status === 'created' || periodicBackup.status === 'current'
            ? `本周已完成（${new Date(periodicBackup.createdAt!).toLocaleString('zh-CN')}）`
            : periodicBackup.status === 'running' ? '检查中…'
              : periodicBackup.status === 'error' ? `失败：${periodicBackup.error}`
                : periodicBackup.status === 'notReady' ? '等待本地记录准备完成' : '等待检查'}
            {(periodicBackup.status === 'error' || periodicBackup.status === 'notReady') && <button type="button" onClick={() => { void checkPeriodicBackup() }}>重新检查</button>}
          </p>
          <div className="main-settings-row">
            <span className="main-settings-row-copy"><span>备份恢复</span><small>先演练，再把备份中的记录恢复为副本</small></span>
            <div className="main-settings-storage-actions"><button type="button" disabled={storageBusy} onClick={() => { void loadBackups() }}>{restoreBusy ? '处理中…' : '选择本地备份'}</button></div>
          </div>
          {backups && <div className="main-settings-restore-panel">
            {!backups.length ? <p>还没有已完成的本地备份。</p> : <>
              <div className="main-settings-restore-selector">
                <label className="sr-only" htmlFor="settings-backup-choice">选择要恢复的备份</label>
                <select id="settings-backup-choice" value={selectedBackupId} disabled={storageBusy} onChange={(event) => { setSelectedBackupId(event.target.value); setBackupPreview(null); setRestoration(null); setActivation(null) }}>
                  <option value="">选择要恢复的备份</option>
                  {backups.map((backup) => <option key={backup.backupId} value={backup.backupId}>{backup.automatic ? backup.historical ? '历史自动快照 · ' : '自动快照 · ' : '手动备份 · '}{Number.isFinite(Date.parse(backup.createdAt)) ? new Date(backup.createdAt).toLocaleString('zh-CN') : backup.backupId} · Memo {backup.memoCount} / Todo {backup.todoCount} / Plan {backup.planCount}</option>)}
                </select>
                <button type="button" disabled={storageBusy || !selectedBackupId} onClick={() => { void previewBackup() }}>校验并预览</button>
              </div>
              {backupPreview && <div className="main-settings-restore-preview" role="status">
                <p>备份校验通过：Memo {backupPreview.snapshot.savedMemos.length} 条 · Todo {backupPreview.snapshot.todoItems.length} 条 · Plan {backupPreview.snapshot.planItems.length} 条 · 标签 {backupPreview.snapshot.planTags.length} 个 · 照片 {backupPreview.snapshot.photos.length} 张</p>
                <p>记录会作为新副本加入，现有内容会保留。备份中的 Markdown 原文件另存到恢复目录。</p>
                <div className="main-settings-storage-actions">
                  <button type="button" disabled={storageBusy} onClick={() => { void runRestoration('drill') }}>运行恢复演练</button>
                  <button type="button" disabled={storageBusy || !['savedMemos', 'todoItems', 'planItems', 'planTags'].some((key) => backupPreview.snapshot[key as keyof LocalBackupPreview['snapshot']].length)} onClick={() => { setNewRestoreOperation(false); setConfirmingRestore(true) }}>{restoration?.imported ? '重新核对恢复' : '恢复为副本'}</button>
                  {restoration?.imported && <button type="button" disabled={storageBusy} onClick={() => { setRestoreId(createRestorationId()); setNewRestoreOperation(true); setConfirmingRestore(true) }}>再次恢复为新副本</button>}
                  <button type="button" disabled={storageBusy || !['savedMemos', 'todoItems', 'planItems', 'planTags'].some((key) => backupPreview.snapshot[key as keyof LocalBackupPreview['snapshot']].length)} onClick={() => setConfirmingActivation(true)}>主日志损坏时启用此备份</button>
                </div>
              </div>}
            </>}
            {restoration && <p role="status">{restoration.alreadyImported ? '已核对上次恢复，未重复新增' : restoration.imported ? '恢复完成' : '演练通过'}：{restoration.memoCount + restoration.todoCount + restoration.planCount} 条事项、{restoration.tagCount} 个标签、{restoration.photoCount} 张照片。{restoration.detachedReferences > 0 && `备份中有 ${restoration.detachedReferences} 处关联对象已不存在，恢复副本已解除这些关联。`}{restoration.markdownFailures.length > 0 && '部分 Markdown 副本尚未写入，请检查目录后重新核对。'}<br />恢复目录：<code>{restoration.recoveryPath}</code></p>}
            {activation && <p role="status">{activation.alreadyActivated ? '已核对已启用的恢复副本' : '已启用恢复副本'}。{activation.previousPath && <>原日志保留在 <code>{activation.previousPath}</code>。</>}{activation.markdownFailures.length > 0 && `有 ${activation.markdownFailures.length} 个 Markdown 副本未写入，请检查目录。`}<button className="main-settings-restore-reload" type="button" onClick={() => window.location.reload()}>重新载入界面</button></p>}
          </div>}
        </section>

        <section id="settings-sync" className="main-settings-section">
          <h2>坚果云同步</h2>
          <p className="main-settings-sync-note">手动同步始终可用。在 macOS 或 Windows 上保存应用密码后，可在启动、联网和修改记录后自动同步。</p>
          <label className="main-settings-row" htmlFor="settings-sync-account">
            <span>坚果云账号</span>
            <input id="settings-sync-account" type="email" autoComplete="off" value={syncAccount}
              onChange={(event) => setSyncAccount(event.target.value)} placeholder="邮箱地址" />
          </label>
          <label className="main-settings-row" htmlFor="settings-sync-password">
            <span>应用密码</span>
            <input id="settings-sync-password" type="password" autoComplete="off" value={syncPassword}
              onChange={(event) => setSyncPassword(event.target.value)} placeholder="坚果云第三方应用密码" />
          </label>
          <label className="main-settings-row" htmlFor="settings-sync-min-interval">
            <span className="main-settings-row-copy"><span>同步最短间隔</span><small>修改记录、恢复联网或返回应用后</small></span>
            <span className="main-settings-select-wrap">
              <select id="settings-sync-min-interval" value={autoSyncPreferences.minIntervalSeconds}
                onChange={(event) => updateAutoSyncPreferences({ minIntervalSeconds: Number(event.target.value) as AutoSyncPreferences['minIntervalSeconds'] })}>
                <option value={30}>30 秒（当前默认）</option>
                <option value={60}>1 分钟</option>
                <option value={120}>2 分钟</option>
                <option value={300}>5 分钟</option>
              </select>
              <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m5 7 5 5 5-5" /></svg>
            </span>
          </label>
          <label className="main-settings-row" htmlFor="settings-sync-remote-interval">
            <span className="main-settings-row-copy"><span>定期检查远端</span><small>无操作时检查其他设备的新记录</small></span>
            <span className="main-settings-select-wrap">
              <select id="settings-sync-remote-interval" value={autoSyncPreferences.remotePollMinutes}
                onChange={(event) => updateAutoSyncPreferences({ remotePollMinutes: Number(event.target.value) as AutoSyncPreferences['remotePollMinutes'] })}>
                <option value={5}>每 5 分钟（当前默认）</option>
                <option value={10}>每 10 分钟</option>
                <option value={30}>每 30 分钟</option>
              </select>
              <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m5 7 5 5 5-5" /></svg>
            </span>
          </label>
          <p className="main-settings-sync-note">时间只在这台电脑生效；修改后会先检查一次。手动“同步一次”不受间隔限制。</p>
          <div className="main-settings-sync-actions">
            <button type="button" disabled={syncBusy || credentialBusy || !syncAccount.trim() || (!syncPassword && !(savedSyncCredentials?.configured && savedSyncCredentials.username === syncAccount.trim()))}
              onClick={() => { void syncOnce() }}>{syncBusy ? '同步中…' : '同步一次'}</button>
            <button type="button" disabled={syncBusy || credentialBusy || !syncAccount.trim() || !syncPassword}
              onClick={() => { void saveSyncCredentials() }}>{credentialBusy ? '处理中…' : '保存密码并开启自动同步'}</button>
            {savedSyncCredentials?.configured && <button type="button" className="is-muted" disabled={syncBusy || credentialBusy}
              onClick={() => { void clearSyncCredentials() }}>关闭自动同步并移除密码</button>}
          </div>
          <p className="main-settings-sync-result" role="status">{savedSyncCredentials?.configured
            ? `自动同步已开启 · ${autoSyncStatus?.detail || '等待首次运行'}`
            : '自动同步未开启；每次需要在两台电脑分别点击“同步一次”。'}</p>
          {syncReport && <p className="main-settings-sync-result" role="status">
            已上传 {syncReport.uploaded} 条，已拉取 {syncReport.imported} 条。
            {syncReport.remaining > 0 ? `仍有 ${syncReport.remaining} 条待上传，稍后点击继续。` : '本轮远端事件已核对。'}
            {syncReport.markdownFailures > 0 && `有 ${syncReport.markdownFailures} 个 Markdown 副本尚未写入。`}
            {syncReport.conflicts > 0 && `发现 ${syncReport.conflicts} 条并发修改副本，内容已保留，需人工核对。`}
          </p>}
        </section>

        <section id="settings-github" className="main-settings-section">
          <h2>GitHub</h2>
          <label className="main-settings-row" htmlFor="settings-token"><span>Token</span>
            <input id="settings-token" type="password" autoComplete="off" value={settings.token} onChange={(event) => update({ token: event.target.value })} />
          </label>
          <label className="main-settings-row" htmlFor="settings-owner"><span>仓库拥有者</span>
            <input id="settings-owner" value={settings.owner} onChange={(event) => update({ owner: event.target.value })} />
          </label>
          <label className="main-settings-row" htmlFor="settings-repo"><span>仓库名称</span>
            <input id="settings-repo" value={settings.repo} onChange={(event) => update({ repo: event.target.value })} />
          </label>
          <label className="main-settings-row" htmlFor="settings-branch"><span>分支</span>
            <input id="settings-branch" value={settings.branch} onChange={(event) => update({ branch: event.target.value })} />
          </label>
          <label className="main-settings-row" htmlFor="settings-path"><span>目录路径</span>
            <input id="settings-path" value={settings.memosPath} onChange={(event) => update({ memosPath: event.target.value })} />
          </label>
        </section>

        <div className="main-settings-footer"><button type="submit" disabled={saving}>{saving ? '保存中…' : '保存设置'}</button></div>
      </form>
      {activeSection === 'about' && <AboutPanel />}
    </div>
    {confirmingRestore && <DeleteConfirmation message={newRestoreOperation ? '再恢复一份新的副本？' : '恢复这份备份？'} detail={newRestoreOperation ? '将另建一批恢复副本。当前记录及此前恢复的副本会保留。' : '备份中的记录将作为新副本加入，现有内容会保留；相关标签、照片和 Todo 关联一起恢复。'} confirmLabel={newRestoreOperation ? '创建新副本' : '恢复为副本'} destructive={false} busy={restoreBusy} onCancel={() => { setConfirmingRestore(false); setNewRestoreOperation(false) }} onConfirm={() => { void runRestoration('import') }} />}
    {confirmingActivation && <DeleteConfirmation message="启用这份备份的恢复副本？" detail="仅在当前记录日志损坏时启用。应用会先校验备份，再切换记录和照片目录；原日志完整保留。" confirmLabel="校验并启用" destructive={false} busy={restoreBusy} onCancel={() => setConfirmingActivation(false)} onConfirm={() => { void activateRecovery() }} />}
  </div>
}
