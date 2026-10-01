import { useEffect, useId, useRef } from 'react'

interface DeleteConfirmationProps {
  message: string
  detail?: string
  busy?: boolean
  confirmLabel?: string
  destructive?: boolean
  onCancel: () => void
  onConfirm: () => void
}

export function DeleteConfirmation({ message, detail, busy = false, confirmLabel = '删除', destructive = true, onCancel, onConfirm }: DeleteConfirmationProps) {
  const titleId = useId()
  const detailId = useId()
  const cancelRef = useRef<HTMLButtonElement>(null)
  const confirmRef = useRef<HTMLButtonElement>(null)

  useEffect(() => {
    const previousFocus = document.activeElement as HTMLElement | null
    cancelRef.current?.focus()
    return () => { if (previousFocus?.isConnected) previousFocus.focus() }
  }, [])

  return <div className="delete-confirm-backdrop" onMouseDown={(event) => {
    if (event.target === event.currentTarget && !busy) onCancel()
  }}>
    <div className="delete-confirm-dialog" role="alertdialog" aria-modal="true" aria-labelledby={titleId}
      aria-describedby={detail ? detailId : undefined}
    onKeyDown={(event) => {
      if (event.key === 'Escape' && !busy) { event.stopPropagation(); onCancel() }
      if (event.key !== 'Tab' || busy) return
      if (event.shiftKey && document.activeElement === cancelRef.current) {
        event.preventDefault()
        confirmRef.current?.focus()
      } else if (!event.shiftKey && document.activeElement === confirmRef.current) {
        event.preventDefault()
        cancelRef.current?.focus()
      }
    }}>
      <h2 id={titleId}>{message}</h2>
      {detail && <p id={detailId}>{detail}</p>}
      <div className="delete-confirm-actions">
        <button ref={cancelRef} type="button" disabled={busy} onClick={onCancel}>取消</button>
        <button ref={confirmRef} type="button" className={destructive ? 'is-destructive' : 'is-primary'} disabled={busy} onClick={onConfirm}>{busy && !destructive ? '恢复中…' : confirmLabel}</button>
      </div>
    </div>
  </div>
}
