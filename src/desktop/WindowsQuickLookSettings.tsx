import { useEffect, useState } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { ChoicePicker } from './ChoicePicker'
import {
  isWindowsQuickLookStatus,
  type QuickLookTrigger,
  type WindowsQuickLookConfig,
  type WindowsQuickLookStatus,
} from '../shared/windows-quicklook'

const TRIGGER_OPTIONS: ReadonlyArray<{ value: QuickLookTrigger; label: string }> = [
  { value: 'space', label: '空格键（Space）' },
  { value: 'alt_space', label: 'Alt + Space（防冲突）' },
]

export function WindowsQuickLookSettings({
  onMessage,
}: {
  onMessage: (message: string) => void
}) {
  const [status, setStatus] = useState<WindowsQuickLookStatus | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    let active = true
    void invoke<unknown>('get_windows_quicklook_status')
      .then((value) => {
        if (!active || !isWindowsQuickLookStatus(value)) return
        setStatus(value)
      })
      .catch(() => {})
    return () => {
      active = false
    }
  }, [])

  if (!status?.supported) {
    return null
  }

  const applyConfig = async (next: WindowsQuickLookConfig) => {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      const updated = await invoke<unknown>('set_windows_quicklook_config', { config: next })
      if (!isWindowsQuickLookStatus(updated)) {
        throw new Error('空格预览保存结果无法读取，请重新打开设置核对。')
      }
      setStatus(updated)
      onMessage(
        updated.config.enabled
          ? updated.config.trigger === 'alt_space'
            ? '已切换为 Alt + Space 触发文件预览（仅作用于这台电脑）'
            : '已开启资源管理器空格预览（仅作用于这台电脑）'
          : '已关闭资源管理器空格预览',
      )
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause)
      setError(message)
      onMessage(message)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="main-settings-subgroup">
      <h3>文件预览</h3>
      <div className="main-settings-row">
        <span className="main-settings-row-copy">
          <span>资源管理器空格预览</span>
          <small>在 Windows 资源管理器或桌面选中 Markdown、PDF、图片、Word (.docx) 或 Excel 按快捷键快速预览（需保持本应用运行）</small>
        </span>
        <button
          type="button"
          className={`main-settings-switch ${status.config.enabled ? 'is-on' : ''}`}
          role="switch"
          aria-label="资源管理器空格预览"
          aria-checked={status.config.enabled}
          disabled={busy}
          onClick={() => {
            void applyConfig({
              ...status.config,
              enabled: !status.config.enabled,
            })
          }}
        >
          <span />
        </button>
      </div>
      <div className="main-settings-row">
        <span className="main-settings-row-copy">
          <span>预览触发方式</span>
          <small>如已安装 QuickLook / PowerToys Peek，可改为 Alt + Space 避免快捷键冲突</small>
        </span>
        <ChoicePicker
          label="预览触发方式"
          value={status.config.trigger}
          options={TRIGGER_OPTIONS}
          disabled={busy || !status.config.enabled}
          onChange={(trigger) => {
            if (trigger === status.config.trigger) return
            void applyConfig({
              ...status.config,
              trigger,
            })
          }}
        />
      </div>
      <div className="main-settings-row">
        <span className="main-settings-row-copy">
          <span>监听状态</span>
          <small>配置仅保存在本机，不会同步到其他设备</small>
        </span>
        <span className="capture-shortcut-status" role="status">{status.detail}</span>
      </div>
      {error && <p className="capture-shortcut-error" role="alert">{error}</p>}
    </div>
  )
}
