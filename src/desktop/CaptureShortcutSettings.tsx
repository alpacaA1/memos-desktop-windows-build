import { forwardRef, useCallback, useEffect, useImperativeHandle, useRef, useState } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { formatCaptureShortcut, isCaptureShortcut, isCaptureShortcutStatus, shortcutConfigEqual, shortcutConfigError, shortcutEqual, shortcutError, shortcutFromKey, type CaptureShortcut, type CaptureShortcutConfig, type CaptureShortcutStatus } from '../shared/capture-shortcuts'

type Mode = 'memo' | 'todo'
type Session = { mode: Mode; token: string; ready: boolean; unlisten?: () => void }
export type CaptureShortcutSettingsHandle = { save: () => Promise<void> }
const releaseListener = (unlisten?: () => void) => {
  try { void Promise.resolve(unlisten?.()).catch(() => {}) }
  catch { /* Native recording release must still run if listener cleanup fails. */ }
}

export const CaptureShortcutSettings = forwardRef<CaptureShortcutSettingsHandle, {
  onMessage: (message: string) => void; onDirtyChange: (dirty: boolean) => void; onBusyChange: (busy: boolean) => void
}>(function CaptureShortcutSettings({ onMessage, onDirtyChange, onBusyChange }, ref) {
  const [status, setStatus] = useState<CaptureShortcutStatus>()
  const [draft, setDraft] = useState<CaptureShortcutConfig>()
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [recording, setRecording] = useState<Mode>()
  const [ready, setReady] = useState(false)
  const [error, setError] = useState('')
  const session = useRef<Session>()
  const busyRef = useRef(false)
  const stopRecording = useCallback((updateUi = true) => {
    const current = session.current
    session.current = undefined
    releaseListener(current?.unlisten)
    if (current) void invoke('set_capture_shortcut_recording', { token: current.token, active: false }).catch(() => {})
    if (updateUi) { setRecording(undefined); setReady(false) }
  }, [])
  useEffect(() => {
    let active = true
    void invoke<unknown>('get_capture_shortcut_status').then((value) => {
      if (!active) return
      if (!isCaptureShortcutStatus(value)) throw new Error('快捷键配置不可用，请使用最新桌面应用。')
      setStatus(value); setDraft(structuredClone(value.config))
    }).catch((cause) => { if (active) setError(cause instanceof Error ? cause.message : String(cause)) })
      .finally(() => { if (active) setLoading(false) })
    const onWindowBlur = () => stopRecording()
    window.addEventListener('blur', onWindowBlur)
    return () => { active = false; window.removeEventListener('blur', onWindowBlur); stopRecording(false) }
  }, [stopRecording])
  const dirty = !!status && !!draft && !shortcutConfigEqual(status.config, draft)
  const validation = status && draft ? shortcutConfigError(draft, status.platform) : ''
  useEffect(() => onDirtyChange(dirty), [dirty, onDirtyChange])
  useEffect(() => onBusyChange(busy), [busy, onBusyChange])

  const save = async () => {
    if (!status || !draft || !status.editable || busyRef.current) return
    const invalid = shortcutConfigError(draft, status.platform)
    if (invalid) { setError(invalid); throw new Error(invalid) }
    stopRecording(); busyRef.current = true; setBusy(true); setError('')
    try {
      const result = await invoke<unknown>('set_capture_shortcuts', { config: draft })
      if (!isCaptureShortcutStatus(result)) throw new Error('快捷键保存结果无法读取，请重新打开设置核对。')
      setStatus(result); setDraft(structuredClone(result.config))
      onMessage('快捷键已保存并生效，仅作用于这台电脑')
    } catch (cause) {
      const text = cause instanceof Error ? cause.message : String(cause)
      setError(text); throw new Error(text)
    } finally { busyRef.current = false; setBusy(false) }
  }
  useImperativeHandle(ref, () => ({ save }))
  const assign = (binding: CaptureShortcut) => {
    const current = session.current
    if (!current || !current.ready || !status) return
    const invalid = shortcutError(binding, status.platform)
    if (invalid) { setError(invalid); return }
    setDraft((value) => value ? { ...value, [current.mode]: binding } : value)
    setError(''); stopRecording()
  }
  const startRecording = async (mode: Mode, button: HTMLButtonElement) => {
    if (!status?.editable || busyRef.current) return
    stopRecording()
    const current: Session = { mode, token: crypto.randomUUID(), ready: false }
    session.current = current; setRecording(mode); setReady(false); setError('')
    try {
      current.unlisten = await listen<{ token: string; binding: CaptureShortcut }>('memos_capture_shortcut_recorded', (event) => {
        if (session.current === current && event.payload.token === current.token && isCaptureShortcut(event.payload.binding)) assign(event.payload.binding)
      })
      if (session.current !== current) { releaseListener(current.unlisten); return }
      await invoke('set_capture_shortcut_recording', { token: current.token, active: true })
      if (session.current !== current) { await invoke('set_capture_shortcut_recording', { token: current.token, active: false }); return }
      current.ready = true; setReady(true); button.focus()
    } catch (cause) {
      if (session.current === current) { stopRecording(); setError(cause instanceof Error ? cause.message : String(cause)) }
    }
  }
  const unavailable = loading || busy || !status?.editable
  return <div className="capture-shortcut-settings">
    <div className="main-settings-row"><span className="main-settings-row-copy"><span>全局快捷键状态</span><small>在其他应用中也能随时呼出速记浮窗</small></span>
      <span className="capture-shortcut-status" role="status">{loading ? '正在读取…' : status?.detail || '请在桌面应用中配置'}</span></div>
    {(['memo', 'todo'] as const).map((mode) => <div className="main-settings-row" key={mode}>
      <span className="main-settings-row-copy">
        <span>写 {mode === 'memo' ? 'Memo' : 'Todo'}</span>
        <small>{mode === 'memo' ? '打开浮窗并定位到 Memo 输入' : '打开浮窗并定位到 Todo 输入'}</small>
      </span>
      <div className="capture-shortcut-control">
        <button type="button" className={`capture-shortcut-key ${recording === mode ? 'is-recording' : ''}`} aria-label={`录入 ${mode === 'memo' ? 'Memo' : 'Todo'} 快捷键`} aria-pressed={recording === mode}
          disabled={unavailable || !!recording && recording !== mode} onClick={(event) => { if (!recording) void startRecording(mode, event.currentTarget) }}
          onBlur={() => { if (session.current?.mode === mode) stopRecording() }} onKeyDown={(event) => {
            if (!session.current || session.current.mode !== mode) return
            if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); setError(''); stopRecording(); return }
            if (event.key === 'Tab') return
            event.preventDefault(); event.stopPropagation()
            if (!session.current.ready || event.nativeEvent.isComposing || event.repeat || /^(Control|Alt|Shift|Meta)/.test(event.code) || event.getModifierState('AltGraph')) return
            assign(shortcutFromKey(event.nativeEvent, status!.platform))
          }}>{recording === mode ? ready ? '请按下组合键…' : '准备录入…' : draft && status ? formatCaptureShortcut(draft[mode], status.platform) : '未设置'}</button>
        <button type="button" className="capture-shortcut-clear" aria-label={`停用 ${mode === 'memo' ? 'Memo' : 'Todo'} 快捷键`} disabled={unavailable || !!recording || !draft?.[mode]}
          onClick={() => { setDraft((value) => value ? { ...value, [mode]: null } : value); setError('') }}>停用</button>
        {status && draft && shortcutEqual(status.config[mode], draft[mode]) && draft[mode] && <small className="capture-shortcut-badge">{status[mode] ? '已启用' : '未注册'}</small>}
      </div>
    </div>)}
    <div className="capture-shortcut-footer">
      <p className="capture-shortcut-hint">点击组合键后按新快捷键，Esc 取消。支持修饰键加字母、数字、空格、Enter、反引号和 {status?.platform === 'windows' ? 'F1–F11' : 'F1–F12'}。</p>
      <div className="capture-shortcut-actions">
        {dirty && <span>尚未保存，原快捷键仍生效</span>}
        {recording && <button type="button" onClick={() => stopRecording()}>取消录入</button>}
        <button type="button" disabled={unavailable || !!recording} onClick={() => { setDraft(structuredClone(status!.defaults)); setError('') }}>恢复默认</button>
        <button type="button" className="is-primary" disabled={unavailable || !dirty || !!validation || !!recording} onClick={() => { void save().catch((cause: Error) => onMessage(cause.message)) }}>{busy ? '保存中…' : '保存快捷键'}</button>
      </div>
    </div>
    {(error || validation) && <p className="capture-shortcut-error" role="alert">{error || validation}</p>}
  </div>
})
