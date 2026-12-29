import { useEffect, useId, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { getTauriVersion, getVersion } from '@tauri-apps/api/app'
import {
  MEMO_FONT_SIZES,
  getAmapApiKey,
  getDefaultMemoTypographyPreferences,
  getDefaultSettings,
  getMemoTypographyPreferences,
  getSavedMemos,
  getSettings,
  saveAmapApiKey,
  saveMemoTypographyPreferences,
  saveSettings,
} from '../shared/settings'
import { buildMemoExportFiles } from '../shared/memo-format'
import { formatShortcut, isWindowsDesktop } from '../shared/platform'
import { usesNativeRecordStore } from '../shared/storage-adapter'
import { createLocalBackup, getLocalDataInventory, type LocalDataInventory } from '../shared/local-backup'
import { BrandGlyph } from '../shared/BrandGlyph'
import { DeleteConfirmation } from './DeleteConfirmation'
import { CaptureShortcutSettings, type CaptureShortcutSettingsHandle } from './CaptureShortcutSettings'
import { WindowsQuickLookSettings } from './WindowsQuickLookSettings'
import { ChevronIcon } from './ChevronIcon'
import { FontPicker, type FontPresetOption } from './FontPicker'
import { DEFAULT_UI_FONT_STACK, MEMO_PRESET_FONT_STACKS, listSystemFonts, resolveMemoFontStack, resolveUiFontStack } from '../shared/fonts'
import { BackupTransferSettings } from './BackupTransferSettings'
import { desktopReleaseNotes } from './release-notes'
import { activateLocalBackupRecovery, createRestorationId, listLocalBackups, previewLocalBackup, restoreLocalBackup, type LocalBackupSummary, type LocalBackupPreview, type BackupRestorationResult, type RecoveryActivationResult } from '../shared/backup-restoration'
import { checkPeriodicBackup, getPeriodicBackupStatus, subscribePeriodicBackup } from '../shared/periodic-backup'
import { syncCloudflareOnce, syncWebDavOnce, type ManualSyncReport } from '../shared/webdav-sync'
import { getSyncProvider, setSyncProvider, type SyncProvider } from '../shared/sync-provider'
import { getAutoSyncPreferences, getAutoSyncStatus, notifyAutoSyncSettingsChanged, saveAutoSyncPreferences, AUTO_SYNC_STATUS_KEY, type AutoSyncPreferences, type AutoSyncStatus } from '../shared/auto-webdav-sync'
import { testAmapApiKey } from '../shared/footprint-links'
import type { DesktopBlurBehavior, ExtensionSettings, MemoFontFamily, MemoFontSize, MemoTypographyPreferences } from '../shared/types'

interface SettingsInterfaceProps {
  initialSection?: SettingsSection
  onMessage: (message: string) => void
  onDirtyChange?: (dirty: boolean) => void
  onBusyChange?: (busy: boolean) => void
}

type SettingsSection = 'general' | 'storage' | 'sync' | 'github' | 'release-notes' | 'about'
type CredentialStatus = { configured: boolean; username: string | null }
type CloudflareCredentialStatus = { configured: boolean; endpoint: string | null }

const sections: { id: SettingsSection; label: string }[] = [
  { id: 'general', label: '通用' },
  { id: 'storage', label: '本地存储' },
  { id: 'sync', label: '坚果云同步' },
  { id: 'github', label: 'GitHub' },
  { id: 'release-notes', label: '发布说明' },
  { id: 'about', label: '关于' },
]

function ReleaseNotesPanel() {
  return <div className="main-settings-release-notes">
    <header className="main-settings-section-header">
      <h1 id="settings-release-notes-title">发布说明</h1>
    </header>
    {desktopReleaseNotes.map(({ version, changes }) => <section key={version} className="main-settings-release-entry">
      <h2>v{version}</h2>
      <ul>
        {changes.map(({ title, description }) => <li key={title}>
          <strong>{title}</strong>
          <p>{description}</p>
        </li>)}
      </ul>
    </section>)}
  </div>
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  const unit = bytes < 1024 * 1024 ? 'KB' : bytes < 1024 * 1024 * 1024 ? 'MB' : 'GB'
  const divisor = unit === 'KB' ? 1024 : unit === 'MB' ? 1024 * 1024 : 1024 * 1024 * 1024
  return `${(bytes / divisor).toFixed(1)} ${unit}`
}

type LocalUpdateInfo = {
  supported: boolean
  currentVersion: string
  workspaceVersion: string | null
  builtVersion: string | null
  installedVersion: string | null
  projectDir: string
  targetAppPath: string
  canBuild: boolean
}

type LocalUpdateResult = {
  installedVersion: string
  targetAppPath: string
  relaunching: boolean
}

const windowsVersionUrl = 'https://alpacaa1.github.io/memos-desktop/windows.json'
const windowsReleaseUrl = 'https://github.com/alpacaA1/memos-desktop-windows-build/releases/tag/'

type WindowsUpdateManifest = {
  version: string
  sha256: string | null
  size: number | null
  notes: string | null
}

function stableVersionParts(version: unknown): number[] {
  if (typeof version !== 'string' || !/^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/.test(version)) {
    throw new Error('版本号无效')
  }
  const parts = version.split('.').map(Number)
  if (!parts.every(Number.isSafeInteger) || parts.join('.') !== version) throw new Error('版本号无效')
  return parts
}

function parseWindowsUpdateManifest(raw: unknown): WindowsUpdateManifest {
  if (!raw || typeof raw !== 'object') throw new Error('版本信息无效')
  const record = raw as Record<string, unknown>
  stableVersionParts(record.version)
  const sha256 = typeof record.sha256 === 'string' && /^[a-f0-9]{64}$/.test(record.sha256) ? record.sha256 : null
  const size = typeof record.size === 'number' && Number.isSafeInteger(record.size) && record.size > 0 ? record.size : null
  const notes = typeof record.notes === 'string' && record.notes.trim() ? record.notes.trim() : null
  return {
    version: record.version as string,
    sha256,
    size,
    notes,
  }
}

function formatInstallerBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`
  return `${bytes} B`
}

function WindowsUpdateCheck({
  currentVersion,
  onMessage,
  onBusyChange,
}: {
  currentVersion: string
  onMessage: (message: string) => void
  onBusyChange?: (busy: boolean) => void
}) {
  const [status, setStatus] = useState<'idle' | 'checking' | 'latest' | 'available' | 'error'>('idle')
  const [manifest, setManifest] = useState<WindowsUpdateManifest | null>(null)
  const [dialogOpen, setDialogOpen] = useState(false)
  const [installState, setInstallState] = useState<'idle' | 'downloading' | 'launching'>('idle')
  const [installError, setInstallError] = useState<string | null>(null)
  const dialogTitleId = useId()
  const dialogDescId = useId()
  const cancelRef = useRef<HTMLButtonElement>(null)
  const confirmRef = useRef<HTMLButtonElement>(null)

  const installing = installState !== 'idle'
  const latestVersion = manifest?.version ?? null

  useEffect(() => {
    if (!dialogOpen) return
    const previousFocus = document.activeElement as HTMLElement | null
    ;(confirmRef.current ?? cancelRef.current)?.focus()
    return () => {
      if (previousFocus?.isConnected) previousFocus.focus()
    }
  }, [dialogOpen])

  const closeDialog = () => {
    if (installing) return
    setDialogOpen(false)
  }

  const check = async () => {
    setStatus('checking')
    setManifest(null)
    setDialogOpen(false)
    setInstallState('idle')
    setInstallError(null)
    try {
      const current = stableVersionParts(currentVersion)
      const response = await fetch(windowsVersionUrl, {
        cache: 'no-store',
        credentials: 'omit',
        redirect: 'error',
        signal: AbortSignal.timeout(8000),
      })
      if (!response.ok) throw new Error('版本信息不可用')
      const parsed = parseWindowsUpdateManifest(await response.json())
      const latest = stableVersionParts(parsed.version)
      const difference = latest.findIndex((part, index) => part !== current[index])
      const hasNewer = difference !== -1 && latest[difference] > current[difference]
      setManifest(parsed)
      setStatus(hasNewer ? 'available' : 'latest')
      if (hasNewer) setDialogOpen(true)
    } catch {
      setStatus('error')
    }
  }

  const openRelease = () => {
    if (!latestVersion) return
    void invoke('open_external_http_url', { url: `${windowsReleaseUrl}v${latestVersion}` })
      .catch(() => onMessage('无法打开 GitHub 发布页，请重试'))
  }

  const startDownloadAndInstall = async () => {
    if (!manifest?.sha256 || installing) return
    setInstallState('downloading')
    setInstallError(null)
    onBusyChange?.(true)
    try {
      await invoke('download_and_launch_windows_update', {
        version: manifest.version,
        sha256: manifest.sha256,
        expectedSize: manifest.size,
      })
      setInstallState('launching')
      onMessage(`安装包 v${manifest.version} 校验通过，正在启动安装向导…`)
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      setInstallError(msg)
      setInstallState('idle')
      onBusyChange?.(false)
    }
  }

  return <div className="main-settings-about-update">
    <div className="main-settings-about-update-actions">
      <button type="button" className="main-settings-action-secondary" disabled={status === 'checking' || installing || currentVersion === '读取中…'} onClick={() => void check()}>
        {status === 'checking' ? '检查中…' : '检查更新'}
      </button>
      {status === 'available' && manifest && (
        <button type="button" className="main-settings-action-primary" disabled={installing} onClick={() => setDialogOpen(true)}>
          查看更新
        </button>
      )}
    </div>
    <p className="main-settings-about-update-note" role="status">
      {status === 'available' && `发现新版本 ${latestVersion}，当前版本 ${currentVersion}`}
      {status === 'latest' && (latestVersion === currentVersion ? '已是最新版本' : `当前版本 ${currentVersion}，最新正式版 ${latestVersion}`)}
      {status === 'error' && '暂时无法检查更新，请重试'}
    </p>
    {dialogOpen && manifest && (
      <div
        className="delete-confirm-backdrop"
        onMouseDown={(event) => {
          if (event.target === event.currentTarget && !installing) closeDialog()
        }}
      >
        <div
          className="delete-confirm-dialog windows-update-dialog"
          role="dialog"
          aria-modal="true"
          aria-labelledby={dialogTitleId}
          aria-describedby={dialogDescId}
          onKeyDown={(event) => {
            if (event.key === 'Escape' && !installing) {
              event.stopPropagation()
              closeDialog()
            }
          }}
        >
          <h2 id={dialogTitleId}>发现新版本 v{manifest.version}</h2>
          <p className="windows-update-meta">
            <span>当前 v{currentVersion} → 最新 v{manifest.version}</span>
            {manifest.size !== null && <span> · {formatInstallerBytes(manifest.size)}</span>}
          </p>
          {manifest.notes && <div className="windows-update-notes">{manifest.notes}</div>}
          <p id={dialogDescId}>
            {manifest.sha256
              ? '确认后将自动下载官方安装包、校验 SHA-256，并启动安装向导（当前应用会自动退出以便覆盖安装）。'
              : '当前版本清单未附带 SHA-256 校验值，请通过浏览器前往发布页手动下载安装。'}
          </p>
          {installState === 'downloading' && (
            <p className="windows-update-progress" role="status">正在下载安装包并校验 SHA-256，请稍候…</p>
          )}
          {installState === 'launching' && (
            <p className="windows-update-progress" role="status">校验通过，正在启动安装向导…</p>
          )}
          {installError && (
            <pre className="main-settings-about-update-error windows-update-error" role="alert">{installError}</pre>
          )}
          <div className="windows-update-actions">
            <button ref={cancelRef} type="button" className="main-settings-action-secondary" disabled={installing} onClick={closeDialog}>
              稍后再说
            </button>
            {(!manifest.sha256 || installError) && (
              <button
                ref={!manifest.sha256 ? confirmRef : undefined}
                type="button"
                className={manifest.sha256 ? 'main-settings-action-secondary' : 'main-settings-action-primary'}
                disabled={installing}
                onClick={openRelease}
              >
                前往下载
              </button>
            )}
            {manifest.sha256 && (
              <button
                ref={confirmRef}
                type="button"
                className="main-settings-action-primary"
                disabled={installing}
                onClick={() => void startDownloadAndInstall()}
              >
                {installState === 'downloading'
                  ? '下载并校验中…'
                  : installState === 'launching'
                    ? '启动安装中…'
                    : installError
                      ? '重试下载'
                      : '确认下载并安装'}
              </button>
            )}
          </div>
        </div>
      </div>
    )}
  </div>
}

function AboutPanel({ onMessage, onBusyChange }: { onMessage: (message: string) => void; onBusyChange?: (busy: boolean) => void }) {
  const windowsUpdateAvailable = usesNativeRecordStore() && isWindowsDesktop()
  const [appVersion, setAppVersion] = useState('读取中…')
  const [tauriVersion, setTauriVersion] = useState('读取中…')
  const [updateInfo, setUpdateInfo] = useState<LocalUpdateInfo | null>(null)
  const [checking, setChecking] = useState(false)
  const [updatingMode, setUpdatingMode] = useState<'install' | 'rebuild' | null>(null)
  const [updateError, setUpdateError] = useState<string | null>(null)
  const [updateNote, setUpdateNote] = useState<string | null>(null)

  const refreshUpdateInfo = async (silent = false) => {
    setChecking(true)
    if (!silent) setUpdateError(null)
    try {
      const info = await invoke<LocalUpdateInfo>('check_local_update', {})
      if (info && typeof info === 'object') setUpdateInfo(info)
    } catch (error) {
      if (!silent) {
        setUpdateError(error instanceof Error ? error.message : String(error))
      }
    } finally {
      setChecking(false)
    }
  }

  useEffect(() => {
    let active = true
    void Promise.allSettled([getVersion(), getTauriVersion()]).then(([app, tauri]) => {
      if (!active) return
      setAppVersion(app.status === 'fulfilled' ? app.value : '暂不可用')
      setTauriVersion(tauri.status === 'fulfilled' ? tauri.value : '暂不可用')
    })
    if (!windowsUpdateAvailable) void refreshUpdateInfo(true)
    return () => { active = false }
  }, [windowsUpdateAvailable])

  const runUpdate = async (rebuild: boolean) => {
    setUpdatingMode(rebuild ? 'rebuild' : 'install')
    setUpdateError(null)
    setUpdateNote(rebuild ? '正在本地重新构建并替换安装，可能需要 1–2 分钟…' : '正在替换应用并准备重启…')
    onBusyChange?.(true)
    try {
      const result = await invoke<LocalUpdateResult>('install_local_update', { rebuild })
      const msg = `已安装 ${result.installedVersion}，正在重启应用…`
      setUpdateNote(msg)
      onMessage(msg)
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      setUpdateError(msg)
      setUpdateNote(null)
      onBusyChange?.(false)
    } finally {
      setUpdatingMode(null)
    }
  }

  const busy = checking || updatingMode !== null

  return <div className="main-settings-about">
    <header className="main-settings-about-header">
      <h1>关于</h1>
      <p>关于 Memos Quick Capture</p>
    </header>
    <div className="main-settings-about-panel">
      <div className="main-settings-about-brand">
        <BrandGlyph size={64} />
        <div className="main-settings-about-brand-copy">
          <h2>Memos Quick Capture</h2>
          <p>随时记录 Memo 和 Todo 的桌面工具。</p>
        </div>
      </div>
      <dl className="main-settings-about-details">
        <div><dt>应用版本</dt><dd>{appVersion}</dd></div>
        <div><dt>Tauri 版本</dt><dd>{tauriVersion}</dd></div>
        {updateInfo?.supported && (
          <>
            <div><dt>源码版本</dt><dd>{updateInfo.workspaceVersion ?? '未找到项目目录'}</dd></div>
            <div><dt>已构建版本</dt><dd>{updateInfo.builtVersion ?? '未构建'}</dd></div>
            <div><dt>更新目标</dt><dd className="main-settings-about-path" title={updateInfo.targetAppPath}>{updateInfo.targetAppPath}</dd></div>
          </>
        )}
      </dl>
      {windowsUpdateAvailable && <WindowsUpdateCheck currentVersion={appVersion} onMessage={onMessage} onBusyChange={onBusyChange} />}
      {updateInfo?.supported && (
        <div className="main-settings-about-update">
          <div className="main-settings-about-update-actions">
            <button type="button" className="main-settings-action-secondary" disabled={busy} onClick={() => void refreshUpdateInfo(false)}>
              {checking ? '检查中…' : '检查更新'}
            </button>
            <button type="button" className="main-settings-action-primary" disabled={busy || !updateInfo.builtVersion} onClick={() => void runUpdate(false)}>
              {updatingMode === 'install' ? '安装中…' : updateInfo.builtVersion ? `安装已构建版本 (${updateInfo.builtVersion})` : '暂无已构建版本'}
            </button>
            <button type="button" className="main-settings-action-secondary" disabled={busy || !updateInfo.canBuild} onClick={() => void runUpdate(true)}>
              {updatingMode === 'rebuild' ? '构建并更新中…' : '重新构建并更新'}
            </button>
          </div>
          {updateNote && <p className="main-settings-about-update-note" role="status">{updateNote}</p>}
          {updateError && <pre className="main-settings-about-update-error" role="alert">{updateError}</pre>}
        </div>
      )}
    </div>
  </div>
}

export function SettingsInterface({ onMessage, onDirtyChange, onBusyChange, initialSection = 'general' }: SettingsInterfaceProps) {
  const [settings, setSettings] = useState<ExtensionSettings>(getDefaultSettings)
  const [typography, setTypography] = useState<MemoTypographyPreferences>(getDefaultMemoTypographyPreferences)
  const [systemFonts, setSystemFonts] = useState<string[]>([])
  const [systemFontsLoaded, setSystemFontsLoaded] = useState(false)
  const [loadingSystemFonts, setLoadingSystemFonts] = useState(false)
  const [systemFontsError, setSystemFontsError] = useState<string | null>(null)
  const loadSystemFonts = (refresh = false) => {
    if (loadingSystemFonts) return
    if (systemFontsLoaded && !refresh) return
    setLoadingSystemFonts(true)
    setSystemFontsError(null)
    void listSystemFonts(refresh)
      .then((fonts) => {
        setSystemFonts(fonts)
        setSystemFontsLoaded(true)
      })
      .catch((error) => {
        setSystemFontsError(error instanceof Error ? error.message : String(error))
      })
      .finally(() => setLoadingSystemFonts(false))
  }
  const [typewriterMode, setTypewriterMode] = useState<boolean>(() => {
    try {
      return localStorage.getItem('memos_typewriter_mode') === 'true'
    } catch {
      return false
    }
  })
  const [folderDateFilterEnabled, setFolderDateFilterEnabled] = useState<boolean>(() => {
    try {
      return localStorage.getItem('memos_folder_date_filter_enabled') !== 'false'
    } catch {
      return true
    }
  })
  const [isAlwaysOnTop, setIsAlwaysOnTop] = useState(() => localStorage.getItem('memos_always_on_top') !== 'false')
  const [amapKey, setAmapKey] = useState('')
  const [savedAmapKey, setSavedAmapKey] = useState('')
  const [savingAmapKey, setSavingAmapKey] = useState(false)
  const [testingAmapKey, setTestingAmapKey] = useState(false)
  const [amapTestResult, setAmapTestResult] = useState<{ state: 'ok' | 'error'; detail: string } | null>(null)
  useEffect(() => {
    void getAmapApiKey().then((value) => { setAmapKey(value); setSavedAmapKey(value) })
  }, [])
  const runAmapConnectionTest = () => {
    const keyToTest = amapKey.trim()
    if (!keyToTest || testingAmapKey || savingAmapKey) return
    setTestingAmapKey(true)
    setAmapTestResult(null)
    void testAmapApiKey(keyToTest)
      .then((res) => {
        const detail = `已返回「${res.sampleName}」等 ${res.count} 条苏州结果（${res.elapsedMs} ms）`
        setAmapTestResult({ state: 'ok', detail })
        onMessage('高德连接测试通过')
      })
      .catch((err) => {
        const detail = err instanceof Error ? err.message : String(err)
        setAmapTestResult({ state: 'error', detail })
        onMessage(`高德连接测试失败：${detail}`)
      })
      .finally(() => setTestingAmapKey(false))
  }
  const [autostartEnabled, setAutostartEnabled] = useState<boolean | null>(null)
  const [updatingAutostart, setUpdatingAutostart] = useState(false)
  const shortcutSettings = useRef<CaptureShortcutSettingsHandle>(null)
  const [shortcutsDirty, setShortcutsDirty] = useState(false)
  const [shortcutsBusy, setShortcutsBusy] = useState(false)
  const [activeSection, setActiveSection] = useState<SettingsSection>(initialSection)
  const showReleaseNotes = activeSection === 'release-notes'
  const readOnlySection = showReleaseNotes || activeSection === 'about'
  const [saving, setSaving] = useState(false)
  const [savedSettings, setSavedSettings] = useState<ExtensionSettings | null>(null)
  const [saveError, setSaveError] = useState(false)
  const settingsDirty = savedSettings !== null && JSON.stringify(settings) !== JSON.stringify(savedSettings)
  const generalDirty = settingsDirty || shortcutsDirty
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
  const [syncProvider, setSyncProviderState] = useState<SyncProvider>(getSyncProvider)
  const [syncAccount, setSyncAccount] = useState('')
  const [syncPassword, setSyncPassword] = useState('')
  const [cfEndpoint, setCfEndpoint] = useState('')
  const [cfToken, setCfToken] = useState('')
  const [syncBusy, setSyncBusy] = useState(false)
  const [syncReport, setSyncReport] = useState<ManualSyncReport | null>(null)
  const [savedSyncCredentials, setSavedSyncCredentials] = useState<CredentialStatus | null>(null)
  const [savedCfCredentials, setSavedCfCredentials] = useState<CloudflareCredentialStatus | null>(null)
  const [autoSyncStatus, setAutoSyncStatus] = useState<AutoSyncStatus | null>(getAutoSyncStatus)
  const [autoSyncPreferences, setAutoSyncPreferences] = useState<AutoSyncPreferences>(getAutoSyncPreferences)
  const [credentialAction, setCredentialAction] = useState<'save' | 'clear' | null>(null)
  const [credentialReadError, setCredentialReadError] = useState('')
  const [credentialSaveError, setCredentialSaveError] = useState('')
  const [verifyingCredentials, setVerifyingCredentials] = useState(false)
  const [connectionCheck, setConnectionCheck] = useState<{ state: 'ok' | 'error'; detail: string } | null>(null)
  const [transferBusy, setTransferBusy] = useState(false)
  const [exportMemosDir, setExportMemosDir] = useState('')
  const [exportingMemos, setExportingMemos] = useState(false)
  const [exportedMemosResult, setExportedMemosResult] = useState<{ path: string; count: number } | null>(null)
  const storageBusy = inspecting || backingUp || verifyingBackup || restoreBusy || transferBusy || exportingMemos
  const contentRef = useRef<HTMLDivElement>(null)
  const isCloudflare = syncProvider === 'cloudflare'
  const activeSavedCredentials = isCloudflare ? savedCfCredentials : savedSyncCredentials
  const activeIdentifier = isCloudflare ? cfEndpoint.trim() : syncAccount.trim()
  const activeSecret = isCloudflare ? cfToken : syncPassword
  const savedIdentifier = isCloudflare ? (savedCfCredentials?.endpoint || '') : (savedSyncCredentials?.username || '')
  const credentialsDirty = !!activeSecret || activeIdentifier !== savedIdentifier
  const dirty = generalDirty || credentialsDirty
  const useSavedSyncCredentials = !!activeSavedCredentials?.configured && savedIdentifier === activeIdentifier && !activeSecret
  const canUseSyncCredentials = !!activeIdentifier && (!!activeSecret || useSavedSyncCredentials)
  const credentialBusy = credentialAction !== null
  const syncActionsBusy = syncBusy || credentialBusy || verifyingCredentials
  const secretLabel = isCloudflare ? 'Worker 和 Token' : '账号和密码'
  const credentialSaveDetail = credentialAction === 'save' ? '正在保存到本机系统安全存储…'
    : credentialAction === 'clear' ? `正在移除已保存的${secretLabel}…`
    : credentialSaveError ? `保存失败：${credentialSaveError}；输入仍保留${activeSavedCredentials?.configured ? '，先前保存的凭据仍保留' : ''}`
      : credentialReadError ? `无法读取保存状态，可重新保存${secretLabel}`
        : !activeSavedCredentials ? '正在读取保存状态…'
          : credentialsDirty ? `当前${isCloudflare ? 'Worker 地址或 Token' : '账号或密码'}有未保存的修改${activeSavedCredentials.configured ? `（已保存：${savedIdentifier}）` : ''}`
            : activeSavedCredentials.configured ? `已保存到本机系统安全存储 · ${savedIdentifier}` : `尚未保存${secretLabel}`

  useEffect(() => {
    let active = true
    void getSettings().then((value) => {
      if (active) { setSettings(value); setSavedSettings(value) }
    }).catch(() => { if (active) onMessage('设置读取失败，请重新打开设置') })
    void getMemoTypographyPreferences().then((value) => {
      if (active) setTypography(value)
    }).catch(() => { if (active) onMessage('字体设置读取失败') })
    const onTypographyChanged = () => {
      void getMemoTypographyPreferences().then((value) => {
        if (active) setTypography(value)
      }).catch(() => {})
    }
    window.addEventListener('memos_typography_changed', onTypographyChanged)
    return () => {
      active = false
      window.removeEventListener('memos_typography_changed', onTypographyChanged)
    }
  }, [])
  useEffect(() => { onDirtyChange?.(dirty) }, [dirty, onDirtyChange])
  useEffect(() => { onBusyChange?.(saving || shortcutsBusy || storageBusy || syncActionsBusy) }, [saving, shortcutsBusy, storageBusy, syncActionsBusy, onBusyChange])
  useEffect(() => {
    if (!dirty) return
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = '' }
    window.addEventListener('beforeunload', warn)
    return () => window.removeEventListener('beforeunload', warn)
  }, [dirty])
  useEffect(() => subscribePeriodicBackup(setPeriodicBackup), [])
  useEffect(() => {
    let active = true
    void invoke<CredentialStatus>('get_webdav_credential_status').then((status) => {
      if (!active || !status || typeof status !== 'object') return
      setSavedSyncCredentials(status)
      if (status.username) setSyncAccount((current) => current || status.username || '')
    }).catch(() => { if (active) { setCredentialReadError('系统凭据状态读取失败'); onMessage('系统凭据状态读取失败，仍可手动同步') } })
    void invoke<CloudflareCredentialStatus>('get_cloudflare_credential_status').then((status) => {
      if (!active || !status || typeof status !== 'object') return
      setSavedCfCredentials(status)
      if (status.endpoint) setCfEndpoint((current) => current || status.endpoint || '')
    }).catch(() => {
      if (active) setSavedCfCredentials({ configured: false, endpoint: null })
    })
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
    if (contentRef.current) contentRef.current.scrollTop = 0
  }, [activeSection])

  useEffect(() => {
    const syncTypewriterMode = (event: Event) => {
      const customEvent = event as CustomEvent<boolean>
      if (typeof customEvent.detail === 'boolean') {
        setTypewriterMode(customEvent.detail)
        return
      }
      try {
        setTypewriterMode(localStorage.getItem('memos_typewriter_mode') === 'true')
      } catch {}
    }
    window.addEventListener('memos_typewriter_mode_changed', syncTypewriterMode)
    return () => window.removeEventListener('memos_typewriter_mode_changed', syncTypewriterMode)
  }, [])

  useEffect(() => {
    const syncFolderDateFilterEnabled = (event: Event) => {
      const customEvent = event as CustomEvent<boolean>
      if (typeof customEvent.detail === 'boolean') {
        setFolderDateFilterEnabled(customEvent.detail)
        return
      }
      try {
        setFolderDateFilterEnabled(localStorage.getItem('memos_folder_date_filter_enabled') !== 'false')
      } catch {}
    }
    window.addEventListener('memos_folder_date_filter_enabled_changed', syncFolderDateFilterEnabled)
    return () => window.removeEventListener('memos_folder_date_filter_enabled_changed', syncFolderDateFilterEnabled)
  }, [])

  const update = (patch: Partial<ExtensionSettings>) => setSettings((current) => ({ ...current, ...patch }))

  const toggleTypewriterMode = () => {
    const next = !typewriterMode
    try {
      localStorage.setItem('memos_typewriter_mode', String(next))
    } catch {}
    setTypewriterMode(next)
    window.dispatchEvent(new CustomEvent('memos_typewriter_mode_changed', { detail: next }))
    onMessage(next ? '打字机模式：已开启' : '打字机模式：已关闭')
  }

  const toggleFolderDateFilter = () => {
    const next = !folderDateFilterEnabled
    try {
      localStorage.setItem('memos_folder_date_filter_enabled', String(next))
    } catch {}
    setFolderDateFilterEnabled(next)
    window.dispatchEvent(new CustomEvent('memos_folder_date_filter_enabled_changed', { detail: next }))
    onMessage(next ? '文件夹日期筛选：已开启' : '文件夹日期筛选：已关闭')
  }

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
    if (!generalDirty || saving || shortcutsBusy) return
    setSaving(true)
    setSaveError(false)
    try {
      if (shortcutsDirty) await shortcutSettings.current?.save()
      if (settingsDirty) { await saveSettings(settings); setSavedSettings(settings) }
      onMessage('常规设置已保存')
    } catch (error) {
      setSaveError(true)
      onMessage(error instanceof Error ? error.message : '设置保存失败')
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

  const exportAllMemos = async () => {
    setExportingMemos(true)
    setExportedMemosResult(null)
    try {
      const allMemos = await getSavedMemos()
      const exportable = allMemos.filter((memo) => !(memo.id && memo.id.startsWith('conflict-')))
      if (!exportable.length) {
        onMessage('当前没有可导出的 Memo')
        return
      }
      const files = buildMemoExportFiles(exportable)
      if (usesNativeRecordStore()) {
        const destination = exportMemosDir.trim()
        if (!destination) {
          onMessage('请输入导出目标目录的完整路径')
          return
        }
        const path = await invoke<string>('export_memo_files', { destination, files })
        setExportedMemosResult({ path, count: files.length })
        onMessage(`已按子文件夹与标题导出全部 ${files.length} 篇 Memo`)
      } else {
        const url = URL.createObjectURL(new Blob([files.map((file) => file.content).join('\n\n---\n\n')], { type: 'text/markdown;charset=utf-8' }))
        const link = document.createElement('a')
        link.href = url
        link.download = 'memos-export.md'
        link.click()
        window.setTimeout(() => URL.revokeObjectURL(url), 1000)
        onMessage(`已导出 ${files.length} 篇 Memo`)
      }
    } catch (error) {
      onMessage(error instanceof Error ? error.message : String(error))
    } finally {
      setExportingMemos(false)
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

  const switchSyncProvider = (provider: SyncProvider) => {
    setSyncProvider(provider)
    setSyncProviderState(provider)
    setCredentialSaveError('')
    setConnectionCheck(null)
    setSyncReport(null)
    notifyAutoSyncSettingsChanged()
    window.dispatchEvent(new Event('storage'))
  }

  const syncOnce = async () => {
    if (syncActionsBusy || !canUseSyncCredentials) return
    setSyncBusy(true)
    setSyncReport(null)
    try {
      const report = isCloudflare
        ? await syncCloudflareOnce(useSavedSyncCredentials ? undefined : cfEndpoint, useSavedSyncCredentials ? undefined : cfToken, settings.localMemosDir)
        : await syncWebDavOnce(useSavedSyncCredentials ? undefined : syncAccount, useSavedSyncCredentials ? undefined : syncPassword, settings.localMemosDir)
      setSyncReport(report)
      if (report.remaining) onMessage(`已上传 ${report.uploaded} 条，仍有 ${report.remaining} 条待同步；稍后继续`)
      else if (report.markdownFailures) onMessage(`记录已拉取，${report.markdownFailures} 个 Markdown 副本未写入，请核对`)
      else if (report.conflicts) onMessage(`已同步，另保留 ${report.conflicts} 条并发修改副本，请核对`)
      else onMessage(!report.uploaded && !report.imported ? '同步完成：云端已是最新，无新增变更' : `同步完成：上传 ${report.uploaded} 条，拉取 ${report.imported} 条`)
    } catch (error) {
      onMessage(`${error instanceof Error ? error.message : String(error)}；本地记录及待同步状态会保留`)
    } finally { setSyncBusy(false) }
  }

  const saveSyncCredentials = async () => {
    if (syncActionsBusy || !activeIdentifier || !activeSecret) return
    setCredentialAction('save')
    setCredentialSaveError('')
    try {
      if (isCloudflare) {
        const status = await invoke<CloudflareCredentialStatus>('save_cloudflare_credentials', { endpoint: cfEndpoint.trim(), token: cfToken })
        setSavedCfCredentials(status)
        setCfToken('')
        setCfEndpoint(status.endpoint || cfEndpoint.trim())
        setCredentialReadError('')
        notifyAutoSyncSettingsChanged()
        onMessage('Cloudflare Worker 地址和 Token 已保存到本机系统安全存储；连接验证可单独进行')
      } else {
        const status = await invoke<CredentialStatus>('save_webdav_credentials', { username: syncAccount.trim(), appPassword: syncPassword })
        setSavedSyncCredentials(status)
        setSyncPassword('')
        setSyncAccount(status.username || syncAccount.trim())
        setCredentialReadError('')
        notifyAutoSyncSettingsChanged()
        onMessage('坚果云账号和密码已保存到本机系统安全存储；连接验证可单独进行')
      }
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      setCredentialSaveError(detail)
      onMessage(detail)
    }
    finally { setCredentialAction(null) }
  }

  const verifySyncCredentials = async () => {
    if (syncActionsBusy || !canUseSyncCredentials) return
    setVerifyingCredentials(true)
    setConnectionCheck(null)
    try {
      if (isCloudflare) {
        await invoke('verify_cloudflare_credentials', useSavedSyncCredentials ? {} : { endpoint: cfEndpoint.trim(), token: cfToken })
        setConnectionCheck({ state: 'ok', detail: '验证通过' })
        onMessage('Cloudflare Worker 连接验证通过')
      } else {
        await invoke('verify_webdav_credentials', useSavedSyncCredentials ? {} : { username: syncAccount.trim(), appPassword: syncPassword })
        setConnectionCheck({ state: 'ok', detail: '验证通过' })
        onMessage('坚果云连接验证通过')
      }
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      setConnectionCheck({ state: 'error', detail })
      onMessage(`连接验证失败：${detail}${!credentialsDirty && activeSavedCredentials?.configured ? `；已保存的${secretLabel}仍保留` : ''}`)
    } finally { setVerifyingCredentials(false) }
  }

  const clearSyncCredentials = async () => {
    if (syncActionsBusy) return
    setCredentialAction('clear')
    setCredentialSaveError('')
    try {
      if (isCloudflare) {
        const status = await invoke<CloudflareCredentialStatus>('clear_cloudflare_credentials')
        setSavedCfCredentials(status)
        setCfEndpoint('')
        setCfToken('')
        setCredentialReadError('')
        setConnectionCheck(null)
        notifyAutoSyncSettingsChanged()
        onMessage('自动同步已关闭，系统凭据存储中的 Cloudflare Token 已移除')
      } else {
        const status = await invoke<CredentialStatus>('clear_webdav_credentials')
        setSavedSyncCredentials(status)
        setSyncAccount('')
        setSyncPassword('')
        setCredentialReadError('')
        setConnectionCheck(null)
        notifyAutoSyncSettingsChanged()
        onMessage('自动同步已关闭，系统凭据存储中的应用密码已移除')
      }
    } catch (error) { onMessage(error instanceof Error ? error.message : String(error)) }
    finally { setCredentialAction(null) }
  }

  const updateAutoSyncPreferences = (patch: Partial<AutoSyncPreferences>) => {
    const next = { ...autoSyncPreferences, ...patch }
    try {
      saveAutoSyncPreferences(next)
      setAutoSyncPreferences(next)
      onMessage('自动同步时间已保存，仅作用于这台电脑')
    } catch (error) { onMessage(error instanceof Error ? error.message : String(error)) }
  }

  const updateTypography = async (patch: Partial<MemoTypographyPreferences>, reset = false) => {
    const previous = typography
    const next = reset ? getDefaultMemoTypographyPreferences() : { ...typography, ...patch }
    if (!next.uiFontFamily) delete next.uiFontFamily
    setTypography(next)
    try {
      await saveMemoTypographyPreferences(next)
      onMessage(reset ? '已恢复默认字体与字号' : '字体与字号已更新，仅作用于这台电脑')
    } catch (error) {
      setTypography(previous)
      onMessage(error instanceof Error ? error.message : '字体与字号保存失败')
    }
  }

  const uiFontPresets: FontPresetOption[] = [
    { value: '', label: '系统默认', previewFontFamily: DEFAULT_UI_FONT_STACK },
  ]
  const memoFontPresets: FontPresetOption[] = [
    { value: 'system', label: '跟随界面字体（默认）', previewFontFamily: resolveUiFontStack(typography.uiFontFamily) },
    { value: 'serif', label: '衬线阅读体', previewFontFamily: MEMO_PRESET_FONT_STACKS.serif },
    { value: 'mono', label: '等宽代码体', previewFontFamily: MEMO_PRESET_FONT_STACKS.mono },
  ]
  const isDefaultTypography = !typography.uiFontFamily && typography.fontFamily === 'system' && typography.fontSize === 17

  return <div className="main-settings">
    <nav className="main-settings-nav" aria-label="设置分类">
      <div className="main-settings-nav-title">偏好设置</div>
      {sections.map(({ id, label }) => <button key={id} type="button" className={`${activeSection === id ? 'is-selected' : ''} ${id === 'about' ? 'is-about' : ''}`}
        aria-current={activeSection === id ? 'page' : undefined}
        onClick={() => showSection(id)}>
        <svg className="main-settings-nav-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          {id === 'general' && <><circle cx="12" cy="12" r="3" /><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 4.68 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.68a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1Z" /></>}
          {id === 'storage' && <><ellipse cx="12" cy="5" rx="8" ry="3" /><path d="M4 5v14c0 1.66 3.58 3 8 3s8-1.34 8-3V5" /><path d="M4 12c0 1.66 3.58 3 8 3s8-1.34 8-3" /></>}
          {id === 'sync' && <><path d="M17.5 19H9a7 7 0 1 1 6.71-9h1.79a4.5 4.5 0 1 1 0 9Z" /></>}
          {id === 'github' && <><path d="M15 22v-4a4.8 4.8 0 0 0-1-3.5c3 0 6-2 6-5.5.08-1.25-.27-2.48-1-3.5.28-1.15.28-2.35 0-3.5 0 0-1 0-3 1.5-2.64-.5-5.36-.5-8 0C6 2 5 2 5 2c-.3 1.15-.3 2.35 0 3.5A5.4 5.4 0 0 0 4 9c0 3.5 3 5.5 6 5.5-.39.49-.68 1.05-.85 1.65-.17.6-.22 1.23-.15 1.85v4" /><path d="M9 18c-4.51 2-5-2-7-2" /></>}
          {id === 'release-notes' && <><rect x="5" y="3" width="14" height="18" rx="2" /><path d="M9 8h6M9 12h6M9 16h4" /></>}
          {id === 'about' && <><circle cx="12" cy="12" r="9" /><path d="M12 16v-4" /><path d="M12 8h.01" /></>}
        </svg>
        <span>{label}</span>
      </button>)}
    </nav>
    <div className={`main-settings-content ${activeSection === 'about' ? 'is-about' : ''}`} ref={contentRef}
      role={showReleaseNotes ? 'region' : undefined} aria-labelledby={showReleaseNotes ? 'settings-release-notes-title' : undefined}
      tabIndex={showReleaseNotes ? 0 : undefined}>
      <form id="main-settings-form" className="main-settings-form" onSubmit={handleSave} hidden={readOnlySection}>
        <section id="settings-general" className="main-settings-section" hidden={activeSection !== 'general'}>
          <div className="main-settings-section-header">
            <h1>通用</h1>
            <p className="main-settings-save-note">置顶、开机自启与字体排版立即生效；失焦行为与快捷键通过底部“保存常规设置”保存。</p>
          </div>
          <div className="main-settings-subgroup">
            <h3>启动与桌面浮窗</h3>
            <div className="main-settings-row">
              <span className="main-settings-row-copy"><span>登录时自动启动</span><small>登录后显示收起气泡，不抢占当前窗口</small></span>
              <button type="button" className={`main-settings-switch ${autostartEnabled ? 'is-on' : ''}`}
                role="switch" aria-label="登录时自动启动" aria-checked={autostartEnabled === true}
                disabled={autostartEnabled === null || updatingAutostart} onClick={() => { void toggleAutostart() }}>
                <span />
              </button>
            </div>
            <div className="main-settings-row">
              <span className="main-settings-row-copy"><span>始终置顶</span><small>保持桌面速记浮窗位于其他窗口上方</small></span>
              <button type="button" className={`main-settings-switch ${isAlwaysOnTop ? 'is-on' : ''}`}
                role="switch" aria-label="始终置顶" aria-checked={isAlwaysOnTop} onClick={() => { void toggleAlwaysOnTop() }}>
                <span />
              </button>
            </div>
            <label className="main-settings-row" htmlFor="settings-blur">
              <span className="main-settings-row-copy"><span>失焦行为</span><small>点击浮窗外部区域时的窗口表现</small></span>
              <span className="main-settings-select-wrap">
                <select disabled={!savedSettings || saving} id="settings-blur" value={settings.blurBehavior ?? 'none'}
                  onChange={(event) => update({ blurBehavior: event.target.value as DesktopBlurBehavior })}>
                  <option value="none">保持展开</option>
                  <option value="collapse">收缩为悬浮气泡</option>
                  <option value="hide">隐藏到系统托盘</option>
                </select>
                <ChevronIcon />
              </span>
            </label>
          </div>

          <div className="main-settings-subgroup">
            <h3>全局快捷键</h3>
            <CaptureShortcutSettings ref={shortcutSettings} onMessage={onMessage} onDirtyChange={setShortcutsDirty} onBusyChange={setShortcutsBusy} />
          </div>

          <WindowsQuickLookSettings onMessage={onMessage} />

          <div className="main-settings-subgroup">
            <h3>阅读与编辑</h3>
            <div className="main-settings-row">
              <span className="main-settings-row-copy">
                <label htmlFor="settings-ui-font">应用界面字体</label>
                <small>作用于全局菜单、Todo、Plan、足迹与浮窗，支持从电脑本地字体选择</small>
              </span>
              <FontPicker
                id="settings-ui-font"
                label="应用界面字体"
                value={typography.uiFontFamily ?? ''}
                presets={uiFontPresets}
                systemFonts={systemFonts}
                loading={loadingSystemFonts}
                error={systemFontsError}
                onOpen={() => loadSystemFonts(false)}
                onRefresh={() => loadSystemFonts(true)}
                onChange={(value) => { void updateTypography({ uiFontFamily: value || undefined }) }}
              />
            </div>
            <div className="main-settings-row">
              <span className="main-settings-row-copy">
                <label htmlFor="settings-memo-font">Memo 字体</label>
                <small>作用于主界面编辑、分屏与 Markdown 预览，可跟随界面字体或单独指定</small>
              </span>
              <FontPicker
                id="settings-memo-font"
                label="Memo 字体"
                value={typography.fontFamily}
                presets={memoFontPresets}
                systemFonts={systemFonts}
                loading={loadingSystemFonts}
                error={systemFontsError}
                onOpen={() => loadSystemFonts(false)}
                onRefresh={() => loadSystemFonts(true)}
                onChange={(value) => { void updateTypography({ fontFamily: value as MemoFontFamily }) }}
              />
            </div>
            <div className="main-settings-row">
              <label htmlFor="settings-memo-font-size">Memo 字号</label>
              <div className="main-settings-field-with-action">
                <span className="main-settings-select-wrap">
                  <select id="settings-memo-font-size" value={typography.fontSize}
                    onChange={(event) => { void updateTypography({ fontSize: Number(event.target.value) as MemoFontSize }) }}>
                    {MEMO_FONT_SIZES.map((size) => (
                      <option key={size} value={size}>{size === 17 ? '17px（默认）' : `${size}px`}</option>
                    ))}
                  </select>
                  <ChevronIcon />
                </span>
                <button type="button" disabled={isDefaultTypography}
                  onClick={() => { void updateTypography({}, true) }}>恢复默认字体与字号</button>
              </div>
            </div>
            <div
              className="main-settings-font-preview"
              style={{
                fontFamily: resolveMemoFontStack(typography.fontFamily),
                fontSize: `${typography.fontSize}px`,
              }}
            >
              <span className="main-settings-font-preview-tag">Memo 正文预览</span>
              <p>随时记下灵感与日常片段 · The quick brown fox jumps over 12345.</p>
            </div>
            <div className="main-settings-row">
              <span className="main-settings-row-copy">
                <span>打字机模式</span>
                <small>输入时保持光标在编辑区垂直居中（快捷键 {formatShortcut('⌘⌥T')}）</small>
              </span>
              <button
                type="button"
                className={`main-settings-switch ${typewriterMode ? 'is-on' : ''}`}
                role="switch"
                aria-label="打字机模式"
                aria-checked={typewriterMode}
                onClick={toggleTypewriterMode}
              >
                <span />
              </button>
            </div>
            <div className="main-settings-row">
              <span className="main-settings-row-copy">
                <span>文件夹日期筛选</span>
                <small>在左侧文件夹栏底部显示今天、近 7 天与日历筛选入口</small>
              </span>
              <button
                type="button"
                className={`main-settings-switch ${folderDateFilterEnabled ? 'is-on' : ''}`}
                role="switch"
                aria-label="文件夹日期筛选"
                aria-checked={folderDateFilterEnabled}
                onClick={toggleFolderDateFilter}
              >
                <span />
              </button>
            </div>
          </div>

          <div className="main-settings-subgroup">
            <h3>足迹地图搜索（可选）</h3>
            <label className="main-settings-row" htmlFor="settings-amap-key">
              <span className="main-settings-row-copy">
                <span>高德 Web 服务 Key</span>
                <small>仅存本机。不填时仍可粘贴高德/百度/苹果链接或在离线地图手点；填写后可在选点页直接搜苏州店名。</small>
              </span>
              <input
                id="settings-amap-key"
                type="password"
                autoComplete="off"
                placeholder={savedAmapKey ? '已保存（可重新输入替换）' : '可选：个人高德 Web 服务 Key'}
                value={amapKey}
                disabled={savingAmapKey || testingAmapKey}
                onChange={(event) => {
                  setAmapKey(event.target.value)
                  setAmapTestResult(null)
                }}
              />
            </label>
            <div className="main-settings-card-footer">
              <div className="main-settings-sync-actions">
                <button
                  type="button"
                  disabled={savingAmapKey || testingAmapKey || amapKey.trim() === savedAmapKey}
                  onClick={() => {
                    setSavingAmapKey(true)
                    void saveAmapApiKey(amapKey)
                      .then((saved) => {
                        setAmapKey(saved)
                        setSavedAmapKey(saved)
                        onMessage(saved ? '已保存本机高德 Key' : '已清除本机高德 Key')
                      })
                      .catch((err) => onMessage(err instanceof Error ? err.message : '高德 Key 保存失败'))
                      .finally(() => setSavingAmapKey(false))
                  }}
                >
                  {savingAmapKey ? '保存中…' : '保存 Key'}
                </button>
                <button
                  type="button"
                  disabled={savingAmapKey || testingAmapKey || !amapKey.trim()}
                  onClick={runAmapConnectionTest}
                >
                  {testingAmapKey ? '测试中…' : '测试连接'}
                </button>
                {savedAmapKey && (
                  <button
                    type="button"
                    className="is-muted"
                    disabled={savingAmapKey || testingAmapKey}
                    onClick={() => {
                      setSavingAmapKey(true)
                      void saveAmapApiKey('')
                        .then(() => {
                          setAmapKey('')
                          setSavedAmapKey('')
                          setAmapTestResult(null)
                          onMessage('已清除本机高德 Key')
                        })
                        .finally(() => setSavingAmapKey(false))
                    }}
                  >
                    清除 Key
                  </button>
                )}
              </div>
              {(testingAmapKey || amapTestResult) && (
                <div className="main-settings-sync-status-box">
                  <p
                    className={`main-settings-sync-result ${amapTestResult?.state === 'ok' ? 'is-ok' : amapTestResult?.state === 'error' ? 'is-error' : ''}`}
                    role="status"
                    aria-label="高德连接测试状态"
                  >
                    {testingAmapKey
                      ? '连接测试：正在测试苏州地点搜索…'
                      : amapTestResult?.state === 'ok'
                        ? `连接正常 · ${amapTestResult.detail}`
                        : `连接失败 · ${amapTestResult?.detail}`}
                  </p>
                </div>
              )}
            </div>
          </div>
        </section>

        <section id="settings-storage" className="main-settings-section" hidden={activeSection !== 'storage'}>
          <div className="main-settings-section-header">
            <h2>本地存储</h2>
            <p className="main-settings-save-note">管理本地 Markdown 知识库目录、每周自动快照、备份恢复与外部转移。</p>
          </div>
          <div className="main-settings-subgroup">
            <h3>知识库与常规盘点</h3>
            <div className="main-settings-row">
              <label htmlFor="settings-local-dir">Markdown 知识库目录</label>
              <div className="main-settings-field-with-action">
                <input disabled={!savedSettings || saving || storageBusy} id="settings-local-dir" value={settings.localMemosDir ?? ''} onChange={(event) => { update({ localMemosDir: event.target.value }); setInventory(null); setBackupPath('') }} />
                <button type="button" onClick={() => { void invoke('open_memos_dir', { dir: settings.localMemosDir }).catch(() => onMessage('打开目录失败')) }}>打开目录</button>
              </div>
            </div>
            <div className="main-settings-row">
              <span className="main-settings-row-copy"><span>数据盘点与备份</span><small>包括列表记录、全部 Markdown 文件和照片原图</small></span>
              <div className="main-settings-storage-actions">
                <button type="button" disabled={storageBusy} onClick={() => { void inspectLocalData() }}>{inspecting ? '盘点中…' : '查看数量'}</button>
                <button type="button" disabled={storageBusy} onClick={() => { void createBackup() }}>{backingUp ? '备份中…' : '创建本地备份'}</button>
                <button type="button" disabled={storageBusy} onClick={() => { void verifyBackup() }}>{verifyingBackup ? '校验中…' : '校验最近备份'}</button>
              </div>
            </div>
            <div className="main-settings-row">
              <span className="main-settings-row-copy">
                <label htmlFor="settings-export-memos-dir">导出全部 Memo</label>
                <small>按「文件夹/子文件夹/标题.md」结构导出，不改动内部记录与同步日志</small>
              </span>
              <div className="main-settings-field-with-action">
                {usesNativeRecordStore() && (
                  <input
                    id="settings-export-memos-dir"
                    aria-label="全部 Memo 导出目录"
                    placeholder="目标目录完整路径，如 /Users/.../Desktop"
                    disabled={storageBusy}
                    value={exportMemosDir}
                    onChange={(event) => { setExportMemosDir(event.target.value); setExportedMemosResult(null) }}
                  />
                )}
                <button
                  type="button"
                  disabled={storageBusy || (usesNativeRecordStore() && !exportMemosDir.trim())}
                  onClick={() => { void exportAllMemos() }}
                >
                  {exportingMemos ? '导出中…' : '导出全部 Memo'}
                </button>
              </div>
            </div>
            <div className="main-settings-card-footer">
              {exportedMemosResult && (
                <p className="main-settings-backup-path" role="status">
                  已导出 {exportedMemosResult.count} 篇 Memo：<code>{exportedMemosResult.path}</code>{' '}
                  <button
                    type="button"
                    onClick={() => { void invoke('open_memos_dir', { dir: exportedMemosResult.path }).catch(() => onMessage('打开目录失败')) }}
                  >
                    打开目录
                  </button>
                </p>
              )}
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
            </div>
          </div>

          <div className="main-settings-subgroup">
            <h3>数据恢复与紧急接管</h3>
            <div className="main-settings-row">
              <span className="main-settings-row-copy"><span>备份恢复</span><small>先演练，再把备份中的记录恢复为副本；主日志损坏时可切换</small></span>
              <div className="main-settings-storage-actions"><button type="button" disabled={storageBusy} onClick={() => { void loadBackups() }}>{restoreBusy ? '处理中…' : '选择本地备份'}</button></div>
            </div>
            {backups && <div className="main-settings-restore-panel">
              {!backups.length ? <p>还没有已完成的本地备份。</p> : <>
                <div className="main-settings-restore-selector">
                  <label className="sr-only" htmlFor="settings-backup-choice">选择要恢复的备份</label>
                  <span className="main-settings-select-wrap main-settings-backup-select-wrap">
                    <select id="settings-backup-choice" value={selectedBackupId} disabled={storageBusy} onChange={(event) => { setSelectedBackupId(event.target.value); setBackupPreview(null); setRestoration(null); setActivation(null) }}>
                      <option value="">选择要恢复的备份</option>
                      {backups.map((backup) => <option key={backup.backupId} value={backup.backupId}>{backup.automatic ? backup.historical ? '历史自动快照 · ' : '自动快照 · ' : '手动备份 · '}{Number.isFinite(Date.parse(backup.createdAt)) ? new Date(backup.createdAt).toLocaleString('zh-CN') : backup.backupId} · Memo {backup.memoCount} / Todo {backup.todoCount} / Plan {backup.planCount}</option>)}
                    </select>
                    <ChevronIcon />
                  </span>
                  <button type="button" disabled={storageBusy || !selectedBackupId} onClick={() => { void previewBackup() }}>校验并预览</button>
                </div>
                {backupPreview && <div className="main-settings-restore-preview" role="status">
                  <p>备份校验通过：Memo {backupPreview.snapshot.savedMemos.length} 条 · Todo {backupPreview.snapshot.todoItems.length} 条 · Plan {backupPreview.snapshot.planItems.length} 条 · 标签 {backupPreview.snapshot.planTags.length} 个 · 照片 {backupPreview.snapshot.photos.length} 张</p>
                  <p>记录会作为新副本加入，现有内容会保留。备份中的 Markdown 原文件另存到恢复目录。</p>
                  <div className="main-settings-storage-actions">
                    <button type="button" disabled={storageBusy} onClick={() => { void runRestoration('drill') }}>运行恢复演练</button>
                    <button type="button" disabled={storageBusy || !['savedMemos', 'todoItems', 'planItems', 'planTags', 'placeItems', 'visitItems'].some((key) => backupPreview.snapshot[key as keyof LocalBackupPreview['snapshot']]?.length)} onClick={() => { setNewRestoreOperation(false); setConfirmingRestore(true) }}>{restoration?.imported ? '重新核对恢复' : '恢复为副本'}</button>
                    {restoration?.imported && <button type="button" disabled={storageBusy} onClick={() => { setRestoreId(createRestorationId()); setNewRestoreOperation(true); setConfirmingRestore(true) }}>再次恢复为新副本</button>}
                    <button type="button" disabled={storageBusy || !['savedMemos', 'todoItems', 'planItems', 'planTags', 'placeItems', 'visitItems'].some((key) => backupPreview.snapshot[key as keyof LocalBackupPreview['snapshot']]?.length)} onClick={() => setConfirmingActivation(true)}>主日志损坏时启用此备份</button>
                  </div>
                </div>}
              </>}
              {restoration && <p role="status">{restoration.alreadyImported ? '已核对上次恢复，未重复新增' : restoration.imported ? '恢复完成' : '演练通过'}：{restoration.memoCount + restoration.todoCount + restoration.planCount} 条事项、{restoration.tagCount} 个标签、{restoration.photoCount} 张照片。{restoration.detachedReferences > 0 && `备份中有 ${restoration.detachedReferences} 处关联对象已不存在，恢复副本已解除这些关联。`}{restoration.markdownFailures.length > 0 && '部分 Markdown 副本尚未写入，请检查目录后重新核对。'}<br />恢复目录：<code>{restoration.recoveryPath}</code></p>}
              {activation && <p role="status">{activation.alreadyActivated ? '已核对已启用的恢复副本' : '已启用恢复副本'}。{activation.previousPath && <>原日志保留在 <code>{activation.previousPath}</code>。</>}{activation.markdownFailures.length > 0 && `有 ${activation.markdownFailures.length} 个 Markdown 副本未写入，请检查目录。`}<button className="main-settings-restore-reload" type="button" onClick={() => window.location.reload()}>重新载入界面</button></p>}
            </div>}
          </div>

          <div className="main-settings-subgroup">
            <h3>外部目录备份转移</h3>
            <BackupTransferSettings dir={settings.localMemosDir} disabled={saving || shortcutsBusy || inspecting || backingUp || verifyingBackup || restoreBusy || syncActionsBusy}
              onBusyChange={setTransferBusy} onMessage={onMessage} onImported={(id) => {
                void listLocalBackups().then(setBackups).catch(() => onMessage('备份列表刷新失败，请重试'))
                setSelectedBackupId(id); setBackupPreview(null); setRestoration(null); setActivation(null)
              }} />
          </div>
        </section>

        <section id="settings-sync" className="main-settings-section" hidden={activeSection !== 'sync'}>
          <div className="main-settings-section-header">
            <h2>{isCloudflare ? 'Cloudflare D1 同步' : '坚果云同步'}</h2>
            <p className="main-settings-sync-note">{isCloudflare
              ? 'Worker 地址和同步 Token 先保存到本机系统安全存储，连接验证单独执行。记录与照片均通过 D1 SQL 同步，网络异常不会清除已保存凭据。'
              : '账号和密码先保存到本机系统安全存储，连接验证单独执行。保存后自动同步会使用这些凭据，网络异常不会清除已保存的账号和密码。'}</p>
          </div>
          <div className="main-settings-subgroup">
            <h3>同步服务与凭据</h3>
            <label className="main-settings-row" htmlFor="settings-sync-provider">
              <span className="main-settings-row-copy"><span>同步方式</span><small>可在 Cloudflare D1 (SQL) 与坚果云 WebDAV 间切换，两种凭据互不覆盖</small></span>
              <span className="main-settings-select-wrap">
                <select id="settings-sync-provider" value={syncProvider} disabled={syncActionsBusy}
                  onChange={(event) => switchSyncProvider(event.target.value as SyncProvider)}>
                  <option value="webdav">坚果云 WebDAV</option>
                  <option value="cloudflare">Cloudflare D1 (SQL)</option>
                </select>
                <ChevronIcon />
              </span>
            </label>
            {isCloudflare ? <>
              <label className="main-settings-row" htmlFor="settings-cf-endpoint">
                <span>Worker 地址</span>
                <input id="settings-cf-endpoint" type="url" autoComplete="off" value={cfEndpoint} disabled={syncActionsBusy}
                  onChange={(event) => { setCfEndpoint(event.target.value); setCredentialSaveError(''); setConnectionCheck(null) }} placeholder="https://memos-sync.your-subdomain.workers.dev" />
              </label>
              <label className="main-settings-row" htmlFor="settings-cf-token">
                <span>同步 Token</span>
                <input id="settings-cf-token" type="password" autoComplete="off" value={cfToken} disabled={syncActionsBusy}
                  onChange={(event) => { setCfToken(event.target.value); setCredentialSaveError(''); setConnectionCheck(null) }} placeholder={savedCfCredentials?.configured ? '已保存；输入新 Token 以替换' : 'Worker SYNC_TOKEN'} />
              </label>
            </> : <>
              <label className="main-settings-row" htmlFor="settings-sync-account">
                <span>坚果云账号</span>
                <input id="settings-sync-account" type="email" autoComplete="off" value={syncAccount} disabled={syncActionsBusy}
                  onChange={(event) => { setSyncAccount(event.target.value); setCredentialSaveError(''); setConnectionCheck(null) }} placeholder="邮箱地址" />
              </label>
              <label className="main-settings-row" htmlFor="settings-sync-password">
                <span>应用密码</span>
                <input id="settings-sync-password" type="password" autoComplete="off" value={syncPassword} disabled={syncActionsBusy}
                  onChange={(event) => { setSyncPassword(event.target.value); setCredentialSaveError(''); setConnectionCheck(null) }} placeholder={savedSyncCredentials?.configured ? '已保存；输入新密码以替换' : '坚果云第三方应用密码'} />
              </label>
            </>}
            <div className="main-settings-card-footer">
              <div className="main-settings-sync-actions">
                <button type="button" disabled={syncActionsBusy || !activeIdentifier || !activeSecret}
                  onClick={() => { void saveSyncCredentials() }}>{credentialAction === 'save' ? '保存中…' : isCloudflare ? '保存 Worker 和 Token' : '保存账号和密码'}</button>
                <button type="button" disabled={syncActionsBusy || !canUseSyncCredentials}
                  onClick={() => { void verifySyncCredentials() }}>{verifyingCredentials ? '验证中…' : '验证连接'}</button>
                <button type="button" disabled={syncActionsBusy || !canUseSyncCredentials}
                  onClick={() => { void syncOnce() }}>{syncBusy ? '同步中…' : '同步一次'}</button>
                {activeSavedCredentials?.configured && <button type="button" className="is-muted" disabled={syncActionsBusy}
                  onClick={() => { void clearSyncCredentials() }}>{credentialAction === 'clear' ? '移除中…' : isCloudflare ? '关闭自动同步并移除 Token' : '关闭自动同步并移除密码'}</button>}
              </div>
              <div className="main-settings-sync-status-box">
                <p className="main-settings-sync-result" role="status" aria-label={isCloudflare ? 'Cloudflare 凭据保存状态' : '坚果云凭据保存状态'}>凭据保存：{credentialSaveDetail}</p>
                <p className="main-settings-sync-result" role="status" aria-label={isCloudflare ? 'Cloudflare 连接验证状态' : '坚果云连接验证状态'}>连接验证：{verifyingCredentials ? '正在验证…' : connectionCheck ? connectionCheck.state === 'ok' ? '验证通过' : `验证失败 · ${connectionCheck.detail}` : '尚未验证'}</p>
                <p className="main-settings-sync-result" role="status">{activeSavedCredentials?.configured
                  ? `自动同步：已开启 · ${autoSyncStatus?.state === 'off' ? '等待首次运行' : autoSyncStatus?.detail || '等待首次运行'}`
                  : `自动同步：未开启；保存${secretLabel}后启用，也可手动“同步一次”。`}</p>
                {syncReport && <p className="main-settings-sync-result is-report" role="status">
                  {!syncReport.uploaded && !syncReport.imported && !syncReport.remaining
                    ? '云端已是最新，无新增变更。'
                    : `已上传 ${syncReport.uploaded} 条，已拉取 ${syncReport.imported} 条。`}
                  {syncReport.remaining > 0 ? `仍有 ${syncReport.remaining} 条待上传，稍后点击继续。` : '本轮远端事件已核对。'}
                  {syncReport.markdownFailures > 0 && `有 ${syncReport.markdownFailures} 个 Markdown 副本尚未写入。`}
                  {syncReport.conflicts > 0 && `发现 ${syncReport.conflicts} 条并发修改副本，内容已保留，需人工核对。`}
                </p>}
              </div>
            </div>
          </div>

          <div className="main-settings-subgroup">
            <h3>自动同步策略</h3>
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
                <ChevronIcon />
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
                <ChevronIcon />
              </span>
            </label>
            <div className="main-settings-card-footer">
              <p className="main-settings-sync-note">时间只在这台电脑生效；修改后会先检查一次。手动“同步一次”不受间隔限制。</p>
            </div>
          </div>
        </section>

        <section id="settings-github" className="main-settings-section" hidden={activeSection !== 'github'}>
          <div className="main-settings-section-header">
            <h2>GitHub</h2>
            <p className="main-settings-save-note">配置用于归档与推送的 GitHub 仓库信息，修改后通过底部“保存常规设置”保存。</p>
          </div>
          <div className="main-settings-subgroup">
            <h3>仓库与凭据</h3>
            <label className="main-settings-row" htmlFor="settings-token">
              <span className="main-settings-row-copy"><span>Personal Access Token</span><small>需具备目标仓库的读写权限</small></span>
              <input disabled={!savedSettings || saving} id="settings-token" type="password" autoComplete="off" placeholder="ghp_..." value={settings.token} onChange={(event) => update({ token: event.target.value })} />
            </label>
            <label className="main-settings-row" htmlFor="settings-owner"><span>仓库拥有者</span>
              <input disabled={!savedSettings || saving} id="settings-owner" placeholder="例如 octocat" value={settings.owner} onChange={(event) => update({ owner: event.target.value })} />
            </label>
            <label className="main-settings-row" htmlFor="settings-repo"><span>仓库名称</span>
              <input disabled={!savedSettings || saving} id="settings-repo" placeholder="例如 memos-notes" value={settings.repo} onChange={(event) => update({ repo: event.target.value })} />
            </label>
            <label className="main-settings-row" htmlFor="settings-branch"><span>分支</span>
              <input disabled={!savedSettings || saving} id="settings-branch" placeholder="main" value={settings.branch} onChange={(event) => update({ branch: event.target.value })} />
            </label>
            <label className="main-settings-row" htmlFor="settings-path"><span>目录路径</span>
              <input disabled={!savedSettings || saving} id="settings-path" placeholder="memos" value={settings.memosPath} onChange={(event) => update({ memosPath: event.target.value })} />
            </label>
          </div>
        </section>

      </form>
      {showReleaseNotes && <ReleaseNotesPanel />}
      {activeSection === 'about' && <AboutPanel onMessage={onMessage} onBusyChange={onBusyChange} />}
    </div>
    <div className="main-settings-footer" hidden={readOnlySection}>
      <span role="status">{!savedSettings ? '常规设置尚未就绪' : saving || shortcutsBusy ? '正在保存常规设置…' : saveError && generalDirty ? '常规设置保存失败，修改仍保留，请重试' : generalDirty ? '常规设置有未保存的修改' : '常规设置已保存'}{credentialsDirty && '；坚果云凭据有未保存的修改，请在上方单独保存'}</span>
      <button type="submit" form="main-settings-form" disabled={!generalDirty || saving || shortcutsBusy || storageBusy || syncActionsBusy}>{saving || shortcutsBusy ? '保存中…' : '保存常规设置'}</button>
    </div>
    {confirmingRestore && <DeleteConfirmation message={newRestoreOperation ? '再恢复一份新的副本？' : '恢复这份备份？'} detail={newRestoreOperation ? '将另建一批恢复副本。当前记录及此前恢复的副本会保留。' : '备份中的记录将作为新副本加入，现有内容会保留；相关标签、照片和 Todo 关联一起恢复。'} confirmLabel={newRestoreOperation ? '创建新副本' : '恢复为副本'} destructive={false} busy={restoreBusy} onCancel={() => { setConfirmingRestore(false); setNewRestoreOperation(false) }} onConfirm={() => { void runRestoration('import') }} />}
    {confirmingActivation && <DeleteConfirmation message="启用这份备份的恢复副本？" detail="仅在当前记录日志损坏时启用。应用会先校验备份，再切换记录和照片目录；原日志完整保留。" confirmLabel="校验并启用" destructive={false} busy={restoreBusy} onCancel={() => setConfirmingActivation(false)} onConfirm={() => { void activateRecovery() }} />}
  </div>
}
