import { useRef, useState } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { createLocalBackup } from '../shared/local-backup'
import { listLocalBackups } from '../shared/backup-restoration'
import { RETURN_CHANGED_EVENT } from '../shared/return-store'
import { DeleteConfirmation } from './DeleteConfirmation'

export function BackupTransferSettings({ dir, disabled, onBusyChange, onMessage, onImported }: {
  dir?: string; disabled: boolean; onBusyChange: (busy: boolean) => void; onMessage: (message: string) => void; onImported: (id: string) => void
}) {
  const [destination, setDestination] = useState('')
  const [source, setSource] = useState('')
  const [returnSource, setReturnSource] = useState('')
  const [result, setResult] = useState('')
  const [busy, setBusy] = useState(false)
  const busyRef = useRef(false)
  const [preview, setPreview] = useState<{ source: string; checksum: string; entryCount: number }>()
  const [exportId, setExportId] = useState<string>()
  const run = async (work: () => Promise<void>) => {
    if (disabled || busyRef.current) return
    busyRef.current = true; setBusy(true); onBusyChange(true)
    try { await work() }
    catch (error) { setResult(`${error instanceof Error ? error.message : String(error)}；输入已保留，可重试`) }
    finally { busyRef.current = false; setBusy(false); onBusyChange(false) }
  }
  return <div className="main-settings-transfer">
    <div className="main-settings-transfer-block">
      <div className="main-settings-transfer-head">
        <h4>外部备份导出与导入</h4>
        <p>普通备份包含 Memo、Todo、Plan、标签、照片原图和 Markdown。Return 使用独立备份。</p>
      </div>
      <div className="main-settings-row">
        <label htmlFor="settings-transfer-dest">备份目标目录</label>
        <div className="main-settings-transfer-control">
          <input id="settings-transfer-dest" type="text" aria-label="备份目标目录" placeholder="已存在的目录完整路径" value={destination} disabled={disabled || busy}
            onChange={(event) => setDestination(event.target.value)} />
          <div className="main-settings-storage-actions">
            <button type="button" disabled={disabled || busy || !destination.trim()} onClick={() => { void run(async () => {
              // A failed external copy retries the same completed local backup.
              const id = exportId ?? (await createLocalBackup(dir)).backupId
              setExportId(id)
              const path = await invoke<string>('export_local_backup', { backupId: id, destination: destination.trim() })
              setResult(`外部备份已校验：${path}`); setExportId(undefined); onMessage('外部备份已完成并校验')
            }) }}>{exportId ? '重试导出备份' : '创建并导出备份'}</button>
            <button type="button" disabled={disabled || busy || !destination.trim()} onClick={() => { void run(async () => {
              const path = await invoke<string>('export_return_backup', { destination: destination.trim() })
              setResult(`Return 独立备份已校验：${path}`); onMessage('Return 独立备份已完成')
            }) }}>导出 Return 独立备份</button>
          </div>
        </div>
      </div>
      <div className="main-settings-row">
        <label htmlFor="settings-transfer-source">外部备份目录</label>
        <div className="main-settings-field-with-action">
          <input id="settings-transfer-source" type="text" aria-label="外部备份目录" placeholder="backup-… 文件夹的完整路径" disabled={disabled || busy} value={source} onChange={(event) => setSource(event.target.value)} />
          <button type="button" disabled={disabled || busy || !source.trim()} onClick={() => { void run(async () => {
            const id = await invoke<string>('import_external_backup', { source: source.trim() })
            const backups = await listLocalBackups()
            if (!backups.some((backup) => backup.backupId === id)) throw new Error('导入结果无法确认')
            onImported(id); setResult('外部备份已校验并加入列表，请先预览与演练，再恢复为副本。')
          }) }}>校验并加入恢复列表</button>
        </div>
      </div>
    </div>
    <div className="main-settings-transfer-block">
      <div className="main-settings-transfer-head">
        <h4>Return 独立恢复</h4>
        <p>恢复为新的本地副本，保留当前原句与历史；同一备份重试不会重复添加。Return 不上传到同步服务。</p>
      </div>
      <div className="main-settings-row">
        <label htmlFor="settings-transfer-return">Return 备份文件</label>
        <div className="main-settings-field-with-action">
          <input id="settings-transfer-return" type="text" aria-label="Return 备份文件" placeholder="return-backup-… .json 的完整路径" disabled={disabled || busy} value={returnSource} onChange={(event) => { setReturnSource(event.target.value); setPreview(undefined) }} />
          <button type="button" disabled={disabled || busy || !returnSource.trim()} onClick={() => { void run(async () => {
            const source = returnSource.trim()
            const value = await invoke<{ checksum: string; entryCount: number }>('preview_return_backup', { source })
            if (!/^[a-f0-9]{16}$/.test(value?.checksum) || !Number.isSafeInteger(value.entryCount) || value.entryCount < 0) throw new Error('Return 预览格式无效')
            setPreview({ ...value, source })
          }) }}>校验并预览 Return 备份</button>
        </div>
      </div>
    </div>
    {result && <p className="main-settings-backup-path" role="status">{result}</p>}
    {preview && <DeleteConfirmation message={`恢复 ${preview.entryCount} 条 Return 为副本？`} detail="原句、说法与核对历史会一起恢复；当前记录完整保留。" confirmLabel="恢复为副本" destructive={false} busy={busy}
      onCancel={() => setPreview(undefined)} onConfirm={() => { void run(async () => {
        const value = await invoke<{ imported: number; alreadyImported: boolean }>('restore_return_backup', { source: preview.source, checksum: preview.checksum })
        if (!Number.isSafeInteger(value?.imported) || value.imported < 0 || typeof value.alreadyImported !== 'boolean') throw new Error('Return 恢复结果无法确认')
        window.dispatchEvent(new Event(RETURN_CHANGED_EVENT))
        try { localStorage.setItem('memos_return_revision', crypto.randomUUID()) } catch { /* Durable journal is authoritative. */ }
        setResult(value.alreadyImported ? '这份 Return 备份已恢复过，本次未重复添加。' : `已恢复 ${value.imported} 条 Return 副本。`)
        setPreview(undefined); onMessage('Return 备份恢复已完成')
      }) }} />}
  </div>
}
