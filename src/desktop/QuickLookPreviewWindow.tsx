import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { renderMarkdownPreviewBody } from '../quicklook/markdown-preview'
import {
  formatPreviewFileSize,
  isQuickLookPreviewPayload,
  type QuickLookPreviewPayload,
} from '../shared/windows-quicklook'

export function QuickLookPreviewWindow() {
  const [payload, setPayload] = useState<QuickLookPreviewPayload | null>(null)
  const [actionError, setActionError] = useState('')
  const [opening, setOpening] = useState(false)
  const scrollRef = useRef<HTMLDivElement>(null)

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

  useEffect(() => {
    let active = true
    let unlisten: (() => void) | undefined

    void invoke<unknown>('get_quicklook_preview_state')
      .then((initial) => {
        if (!active || !isQuickLookPreviewPayload(initial)) return
        setPayload(initial)
        setActionError('')
      })
      .catch(() => {})

    void listen<unknown>('memos_quicklook_preview_updated', (event) => {
      if (!active || !isQuickLookPreviewPayload(event.payload)) return
      setPayload(event.payload)
      setActionError('')
      if (scrollRef.current) scrollRef.current.scrollTop = 0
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
  }, [])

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

  const renderedHtml = useMemo(() => {
    if (!payload || payload.error) return ''
    return renderMarkdownPreviewBody(payload.markdown)
  }, [payload])

  const sizeLabel = payload ? formatPreviewFileSize(payload.sizeBytes) : ''
  const subtitle = [payload?.directory, sizeLabel].filter(Boolean).join(' · ')

  const handleContentClick = (event: React.MouseEvent<HTMLElement>) => {
    const anchor = (event.target as HTMLElement | null)?.closest<HTMLAnchorElement>('a[href]')
    if (!anchor) return
    const href = anchor.getAttribute('href') ?? ''
    if (!href) return
    if (href.startsWith('#')) return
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
            {payload?.filename || 'Markdown 预览'}
          </strong>
          {subtitle && (
            <span className="quicklook-subtitle" title={payload?.directory ?? ''}>
              {subtitle}
            </span>
          )}
        </div>
        <div className="quicklook-actions">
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

      <div ref={scrollRef} className="quicklook-body">
        {!payload ? (
          <div className="quicklook-empty">
            <p>正在准备预览内容…</p>
          </div>
        ) : payload.error ? (
          <div className="quicklook-error-state" role="alert">
            <p>{payload.error}</p>
            <button
              type="button"
              className="quicklook-btn is-primary"
              disabled={opening}
              onClick={() => { void openExternal() }}
            >
              使用默认应用打开
            </button>
          </div>
        ) : (
          <main
            className="main-markdown-preview quicklook-markdown"
            onClick={handleContentClick}
            dangerouslySetInnerHTML={{ __html: renderedHtml }}
          />
        )}
      </div>
    </div>
  )
}
