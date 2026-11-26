import { useEffect, useId, useRef, useState } from 'react'
import type { MemoConflict } from '../shared/local-record-store'

export function MemoConflictDialog({ conflict, onCancel, onResolve }: {
  conflict: MemoConflict
  onCancel: () => void
  onResolve: (source: string, body: string) => Promise<void>
}) {
  const initial = conflict.versions.find((version) => version.memo)!
  const [source, setSource] = useState(initial.changeId)
  const [body, setBody] = useState(initial.memo!.body)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const dialogRef = useRef<HTMLDivElement>(null)
  const titleId = useId()
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null
    dialogRef.current?.querySelector<HTMLButtonElement>('button')?.focus()
    return () => { if (previous?.isConnected) previous.focus() }
  }, [])

  return <div className="delete-confirm-backdrop">
    <div ref={dialogRef} className="memo-conflict-dialog" role="dialog" aria-modal="true" aria-labelledby={titleId}
      onKeyDown={(event) => {
        if (event.key === 'Escape' && !busy) { event.stopPropagation(); onCancel() }
        if (event.key !== 'Tab') return
        const controls = Array.from(dialogRef.current?.querySelectorAll<HTMLElement>('button:not(:disabled), textarea:not(:disabled)') || [])
        const first = controls[0], last = controls[controls.length - 1]
        if (!first) { event.preventDefault(); return }
        if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus() }
        else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus() }
      }}>
      <h2 id={titleId}>处理 Memo 冲突</h2>
      <p>选择要保留的版本，或在下方编辑合并正文。标签和来源沿用所选版本，原版本保留在历史记录中。</p>
      <div className="memo-conflict-versions">
        {conflict.versions.map((version, index) => <section key={version.changeId}>
          <h3>版本 {index + 1}</h3>
          <small title={version.deviceId}>设备 {version.deviceId}</small>
          {version.memo ? <>
            <textarea readOnly aria-label={`版本 ${index + 1} 正文`} value={version.memo.body} />
            <button type="button" disabled={busy} aria-pressed={source === version.changeId} onClick={() => {
              setSource(version.changeId); setBody(version.memo!.body)
            }}>{source === version.changeId ? '已选择此版本' : '使用此版本'}</button>
          </> : <p>此版本已删除。保留编辑内容将恢复这条 Memo。</p>}
        </section>)}
      </div>
      <label className="memo-conflict-result">最终正文
        <textarea disabled={busy} aria-label="合并后的 Memo 正文" value={body} onChange={(event) => setBody(event.target.value)} />
      </label>
      {error && <p className="memo-conflict-error" role="alert">{error}</p>}
      <div className="delete-confirm-actions">
        <button type="button" disabled={busy} onClick={onCancel}>取消</button>
        <button type="button" disabled={busy} className="is-primary" onClick={async () => {
          setBusy(true); setError('')
          try { await onResolve(source, body) }
          catch (cause) { setError(cause instanceof Error ? cause.message : '冲突处理失败'); setBusy(false) }
        }}>{busy ? '保存中…' : '确认保留并同步'}</button>
      </div>
    </div>
  </div>
}
