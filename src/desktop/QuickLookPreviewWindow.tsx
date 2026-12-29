import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { renderMarkdownPreviewBody } from '../quicklook/markdown-preview'
import {
  excelColumnLabel,
  formatPreviewFileSize,
  isQuickLookPreviewPayload,
  type QuickLookPreviewPayload,
} from '../shared/windows-quicklook'

function toUint8Array(data: unknown): Uint8Array {
  if (data instanceof Uint8Array) return data
  if (data instanceof ArrayBuffer) return new Uint8Array(data)
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
  if (Array.isArray(data)) return new Uint8Array(data)
  throw new Error('预览文件数据格式无效')
}

export function QuickLookPreviewWindow() {
  const [payload, setPayload] = useState<QuickLookPreviewPayload | null>(null)
  const [actionError, setActionError] = useState('')
  const [opening, setOpening] = useState(false)
  const [binaryLoading, setBinaryLoading] = useState(false)
  const [binaryError, setBinaryError] = useState('')
  const [blobUrl, setBlobUrl] = useState<string | null>(null)
  const [imageDimensions, setImageDimensions] = useState<{ width: number; height: number } | null>(null)
  const [imageActualSize, setImageActualSize] = useState(false)
  const [activeSheetIndex, setActiveSheetIndex] = useState(0)

  const scrollRef = useRef<HTMLDivElement>(null)
  const docxHostRef = useRef<HTMLDivElement>(null)

  const closePreview = useCallback(() => {
    void invoke('close_quicklook_preview').catch(() => {})
  }, [])

  const openExternal = useCallback(async () => {
    if (opening) return
    setOpening(true)
    setActionError('')
    try {
      await invoke('open_quicklook_preview_external')
    } catch (cause) {
      setActionError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setOpening(false)
    }
  }, [opening])

  const applyPayload = useCallback((next: QuickLookPreviewPayload) => {
    setPayload(next)
    setActionError('')
    setBinaryError('')
    setImageDimensions(null)
    setImageActualSize(false)
    setActiveSheetIndex(0)
    if (scrollRef.current) scrollRef.current.scrollTop = 0
  }, [])

  useEffect(() => {
    let active = true
    let unlisten: (() => void) | undefined

    void invoke<unknown>('get_quicklook_preview_state')
      .then((initial) => {
        if (!active || !isQuickLookPreviewPayload(initial)) return
        applyPayload(initial)
      })
      .catch(() => {})

    void listen<unknown>('memos_quicklook_preview_updated', (event) => {
      if (!active || !isQuickLookPreviewPayload(event.payload)) return
      applyPayload(event.payload)
    }).then((dispose) => {
      if (!active) {
        dispose()
      } else {
        unlisten = dispose
      }
    }).catch(() => {})

    return () => {
      active = false
      unlisten?.()
    }
  }, [applyPayload])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.repeat) return
      if (event.key === 'Escape') {
        event.preventDefault()
        closePreview()
        return
      }
      if (event.code === 'Space' && !event.ctrlKey && !event.metaKey && !event.shiftKey) {
        event.preventDefault()
        closePreview()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [closePreview])

  // Load binary streams for Image, PDF, and Word (.docx)
  useEffect(() => {
    let cancelled = false
    let createdUrl: string | null = null

    setBlobUrl(null)
    setBinaryError('')
    if (docxHostRef.current) docxHostRef.current.innerHTML = ''

    if (!payload || payload.error || (payload.kind !== 'image' && payload.kind !== 'pdf' && payload.kind !== 'word')) {
      setBinaryLoading(false)
      return () => {}
    }

    setBinaryLoading(true)
    void (async () => {
      try {
        const raw = await invoke<unknown>('read_quicklook_preview_binary', { token: payload.token })
        if (cancelled) return
        const bytes = toUint8Array(raw)

        if (payload.kind === 'image' || payload.kind === 'pdf') {
          const blob = new Blob([bytes.slice()], { type: payload.mimeType })
          createdUrl = URL.createObjectURL(blob)
          if (cancelled) {
            URL.revokeObjectURL(createdUrl)
            return
          }
          setBlobUrl(createdUrl)
        } else if (payload.kind === 'word') {
          const { renderAsync } = await import('docx-preview')
          if (cancelled) return
          const host = docxHostRef.current
          if (!host) return
          host.innerHTML = ''
          await renderAsync(bytes.slice().buffer, host, undefined, {
            inWrapper: true,
            ignoreWidth: false,
            ignoreHeight: false,
            breakPages: true,
            useBase64URL: true,
            className: 'quicklook-docx',
          })
        }
      } catch (cause) {
        if (cancelled) return
        const detail = cause instanceof Error ? cause.message : String(cause)
        setBinaryError(
          payload.kind === 'word'
            ? `Word 文档解析失败，请点击「使用默认应用打开」查看（${detail}）`
            : `文件加载失败：${detail}`,
        )
      } finally {
        if (!cancelled) setBinaryLoading(false)
      }
    })()

    return () => {
      cancelled = true
      if (createdUrl) URL.revokeObjectURL(createdUrl)
    }
  }, [payload])

  const renderedMarkdownHtml = useMemo(() => {
    if (!payload || payload.kind !== 'markdown' || payload.error) return ''
    return renderMarkdownPreviewBody(payload.markdown)
  }, [payload])

  const activeSheet = payload?.kind === 'excel'
    ? (payload.sheets[activeSheetIndex] ?? payload.sheets[0] ?? null)
    : null

  const sizeLabel = payload ? formatPreviewFileSize(payload.sizeBytes) : ''
  const extraMeta = payload?.kind === 'image' && imageDimensions
    ? `${imageDimensions.width} × ${imageDimensions.height}`
    : payload?.kind === 'excel' && activeSheet
      ? `${activeSheet.totalRows} 行 × ${activeSheet.totalCols} 列`
      : ''
  const subtitle = [payload?.directory, sizeLabel, extraMeta].filter(Boolean).join(' · ')
  const displayError = payload?.error || binaryError

  const handleMarkdownClick = (event: React.MouseEvent<HTMLElement>) => {
    const anchor = (event.target as HTMLElement | null)?.closest<HTMLAnchorElement>('a[href]')
    if (!anchor) return
    const href = anchor.getAttribute('href') ?? ''
    if (!href || href.startsWith('#')) return
    event.preventDefault()
    if (/^https?:\/\//i.test(href)) {
      void invoke('open_external_http_url', { url: href }).catch((cause) => {
        setActionError(cause instanceof Error ? cause.message : String(cause))
      })
    }
  }

  return (
    <div className="quicklook-window">
      <header className="quicklook-header" data-tauri-drag-region>
        <div className="quicklook-file-meta" data-tauri-drag-region>
          <strong className="quicklook-filename" title={payload?.path ?? ''}>
            {payload?.filename || '文件预览'}
          </strong>
          {subtitle && (
            <span className="quicklook-subtitle" title={payload?.directory ?? ''}>
              {subtitle}
            </span>
          )}
        </div>
        <div className="quicklook-actions">
          {payload?.kind === 'image' && blobUrl && !displayError && (
            <button
              type="button"
              className="quicklook-btn"
              onClick={() => setImageActualSize((current) => !current)}
            >
              {imageActualSize ? '适应窗口' : '原始尺寸'}
            </button>
          )}
          <span className="quicklook-hint">Space / Esc 关闭</span>
          {payload && (
            <button
              type="button"
              className="quicklook-btn"
              disabled={opening}
              onClick={() => { void openExternal() }}
            >
              {opening ? '正在打开…' : '默认应用打开'}
            </button>
          )}
          <button
            type="button"
            className="quicklook-btn quicklook-btn-close"
            aria-label="关闭预览"
            onClick={closePreview}
          >
            关闭
          </button>
        </div>
      </header>

      {actionError && (
        <div className="quicklook-banner" role="alert">
          {actionError}
        </div>
      )}

      <div
        ref={scrollRef}
        className={`quicklook-body ${payload?.kind === 'pdf' && !displayError ? 'is-pdf' : ''} ${payload?.kind === 'excel' && !displayError ? 'is-excel' : ''}`}
      >
        {!payload ? (
          <div className="quicklook-empty">
            <p>正在准备预览内容…</p>
          </div>
        ) : displayError ? (
          <div className="quicklook-error-state" role="alert">
            <p>{displayError}</p>
            <button
              type="button"
              className="quicklook-btn is-primary"
              disabled={opening}
              onClick={() => { void openExternal() }}
            >
              使用默认应用打开
            </button>
          </div>
        ) : payload.kind === 'markdown' ? (
          <main
            className="main-markdown-preview quicklook-markdown"
            onClick={handleMarkdownClick}
            dangerouslySetInnerHTML={{ __html: renderedMarkdownHtml }}
          />
        ) : payload.kind === 'image' ? (
          <div className={`quicklook-image-stage ${imageActualSize ? 'is-actual' : ''}`}>
            {binaryLoading || !blobUrl ? (
              <p className="quicklook-loading-copy">正在加载图片…</p>
            ) : (
              <img
                src={blobUrl}
                alt={payload.filename}
                className="quicklook-image"
                onClick={() => setImageActualSize((current) => !current)}
                onLoad={(event) => {
                  const img = event.currentTarget
                  if (img.naturalWidth > 0 && img.naturalHeight > 0) {
                    setImageDimensions({ width: img.naturalWidth, height: img.naturalHeight })
                  }
                }}
              />
            )}
          </div>
        ) : payload.kind === 'pdf' ? (
          binaryLoading || !blobUrl ? (
            <div className="quicklook-empty">
              <p>正在加载 PDF…</p>
            </div>
          ) : (
            <iframe
              className="quicklook-pdf-frame"
              src={`${blobUrl}#view=FitH`}
              title={payload.filename}
            />
          )
        ) : payload.kind === 'excel' ? (
          <div className="quicklook-excel-shell">
            {activeSheet && (activeSheet.truncatedRows || activeSheet.truncatedCols) && (
              <div className="quicklook-sheet-notice" role="status">
                当前预览前 {activeSheet.rows.length} 行 × {activeSheet.rows[0]?.length ?? 0} 列（共 {activeSheet.totalRows} 行 × {activeSheet.totalCols} 列），完整内容请使用默认应用打开
              </div>
            )}
            <div className="quicklook-excel-scroll">
              {!activeSheet || activeSheet.rows.length === 0 ? (
                <div className="quicklook-empty">
                  <p>该工作表暂无数据</p>
                </div>
              ) : (
                <table className="quicklook-excel-table">
                  <thead>
                    <tr>
                      <th className="quicklook-excel-corner" aria-label="行号" />
                      {Array.from({ length: activeSheet.rows[0]?.length ?? 0 }, (_, colIndex) => (
                        <th key={colIndex}>{excelColumnLabel(colIndex)}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {activeSheet.rows.map((row, rowIndex) => (
                      <tr key={rowIndex}>
                        <th scope="row" className="quicklook-excel-rownum">{rowIndex + 1}</th>
                        {row.map((cell, colIndex) => (
                          <td key={colIndex}>{cell}</td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
            {payload.sheets.length > 0 && (
              <div className="quicklook-sheet-tabs" role="tablist" aria-label="工作表">
                {payload.sheets.map((sheet, index) => (
                  <button
                    key={`${sheet.name}-${index}`}
                    type="button"
                    role="tab"
                    aria-selected={index === activeSheetIndex}
                    className={`quicklook-sheet-tab ${index === activeSheetIndex ? 'is-active' : ''}`}
                    onClick={() => setActiveSheetIndex(index)}
                  >
                    {sheet.name}
                  </button>
                ))}
              </div>
            )}
          </div>
        ) : (
          <div className="quicklook-word-stage">
            {binaryLoading && (
              <div className="quicklook-empty">
                <p>正在解析 Word 文档…</p>
              </div>
            )}
            <div
              ref={docxHostRef}
              className="quicklook-docx-host"
              hidden={binaryLoading}
            />
          </div>
        )}
      </div>
    </div>
  )
}
