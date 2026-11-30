import { useEffect, useMemo, useRef, useState } from 'react'
import { invoke } from '@tauri-apps/api/core'
import {
  buildExportFilename,
  buildExportHtml,
  buildExportMarkdown,
  collectMemoExportPhotoIds,
  DEFAULT_MEMO_EXPORT_OPTIONS,
  MEMO_EXPORT_FORMATS,
  MEMO_EXPORT_PNG_WIDTH,
  MEMO_EXPORT_TEMPLATES,
  type MemoExportFormat,
  type MemoExportOptions,
  type MemoExportTemplateId,
} from '../shared/memo-export'
import { getPlanPhotoForDisplay } from '../shared/plan-photos'
import { isWindowsDesktop, revealInFileManagerLabel } from '../shared/platform'
import { usesNativeRecordStore } from '../shared/storage-adapter'
import type { SavedMemoEntry } from '../shared/types'

const EXPORT_PREFS_KEY = 'memos_export_prefs_v1'

interface StoredExportPrefs {
  format?: MemoExportFormat
  template?: MemoExportTemplateId
  includeMeta?: boolean
  includeToc?: boolean
  includeFooter?: boolean
  exportDir?: string
}

interface NativeExportResult {
  path: string
  dir: string
  filename: string
  format: string
  engine: string
}

export interface MemoExportModalProps {
  memo: SavedMemoEntry
  localMemosDir?: string
  resolveMemoTitle?: (href: string) => string | null
  onClose: () => void
  onExported?: (message: string) => void
}

function loadExportPrefs(): {
  format: MemoExportFormat
  options: MemoExportOptions
  exportDir: string
} {
  try {
    const raw = window.localStorage.getItem(EXPORT_PREFS_KEY)
    if (!raw) {
      return { format: 'html', options: { ...DEFAULT_MEMO_EXPORT_OPTIONS }, exportDir: '' }
    }
    const parsed = JSON.parse(raw) as StoredExportPrefs
    const format: MemoExportFormat = MEMO_EXPORT_FORMATS.some((item) => item.id === parsed.format)
      ? parsed.format!
      : 'html'
    const template: MemoExportTemplateId = MEMO_EXPORT_TEMPLATES.some((item) => item.id === parsed.template)
      ? parsed.template!
      : DEFAULT_MEMO_EXPORT_OPTIONS.template
    return {
      format,
      options: {
        template,
        includeMeta: typeof parsed.includeMeta === 'boolean' ? parsed.includeMeta : true,
        includeToc: typeof parsed.includeToc === 'boolean' ? parsed.includeToc : true,
        includeFooter: typeof parsed.includeFooter === 'boolean' ? parsed.includeFooter : true,
      },
      exportDir: typeof parsed.exportDir === 'string' ? parsed.exportDir : '',
    }
  } catch {
    return { format: 'html', options: { ...DEFAULT_MEMO_EXPORT_OPTIONS }, exportDir: '' }
  }
}

function saveExportPrefs(format: MemoExportFormat, options: MemoExportOptions, exportDir: string): void {
  try {
    const payload: StoredExportPrefs = {
      format,
      template: options.template,
      includeMeta: options.includeMeta,
      includeToc: options.includeToc,
      includeFooter: options.includeFooter,
      exportDir: exportDir.trim() || undefined,
    }
    window.localStorage.setItem(EXPORT_PREFS_KEY, JSON.stringify(payload))
  } catch {
    // ignore storage quota / private mode errors
  }
}

function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => {
      if (typeof reader.result === 'string') resolve(reader.result)
      else reject(new Error('图片编码失败'))
    }
    reader.onerror = () => reject(reader.error || new Error('图片读取失败'))
    reader.readAsDataURL(blob)
  })
}

function triggerBrowserDownload(filename: string, content: string, mimeType: string): void {
  const url = URL.createObjectURL(new Blob([content], { type: mimeType }))
  const link = document.createElement('a')
  link.href = url
  link.download = filename
  link.click()
  window.setTimeout(() => URL.revokeObjectURL(url), 1000)
}

function memoHeadingTitle(body: string): string {
  return body.split('\n')[0].trim().replace(/^[-*#\s]+/, '') || '无标题 Memo'
}

export function MemoExportModal({
  memo,
  localMemosDir,
  resolveMemoTitle,
  onClose,
  onExported,
}: MemoExportModalProps) {
  const initialPrefs = useMemo(() => loadExportPrefs(), [])
  const [format, setFormat] = useState<MemoExportFormat>(initialPrefs.format)
  const [options, setOptions] = useState<MemoExportOptions>(initialPrefs.options)
  const [exportDir, setExportDir] = useState<string>(initialPrefs.exportDir)
  const [photoDataUrls, setPhotoDataUrls] = useState<Record<string, string>>({})
  const [loadingPhotos, setLoadingPhotos] = useState(false)
  const [exporting, setExporting] = useState(false)
  const [pickingDir, setPickingDir] = useState(false)
  const [exportError, setExportError] = useState('')
  const [exportedResult, setExportedResult] = useState<NativeExportResult | null>(null)
  const closeBtnRef = useRef<HTMLButtonElement | null>(null)

  const isNativeDesktop = usesNativeRecordStore()
  const isWindows = isWindowsDesktop()
  const isMac = !isWindows && typeof navigator !== 'undefined' && /Mac|iPhone|iPad|iPod/i.test(navigator.platform)
  const canPickDir = isMac || isWindows
  const revealFileLabel = revealInFileManagerLabel(isWindows)
  const dirPlaceholder = isWindows ? '默认 %USERPROFILE%\\Documents\\Memos\\Exports' : '默认 ~/Documents/Memos/Exports'

  useEffect(() => {
    saveExportPrefs(format, options, exportDir)
  }, [format, options, exportDir])

  useEffect(() => {
    setExportError('')
    setExportedResult(null)
  }, [format, options, memo.path])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !exporting) {
        event.preventDefault()
        onClose()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [exporting, onClose])

  useEffect(() => {
    if (!isNativeDesktop || exportDir.trim()) return
    let cancelled = false
    void invoke<string>('get_default_export_dir', { localMemosDir: localMemosDir || null })
      .then((dir) => {
        if (!cancelled && dir) setExportDir(dir)
      })
      .catch(() => {
        // leave empty; backend falls back to default Exports directory
      })
    return () => {
      cancelled = true
    }
  }, [isNativeDesktop, localMemosDir, exportDir])

  const photoIds = useMemo(() => collectMemoExportPhotoIds(memo), [memo])

  useEffect(() => {
    if (photoIds.length === 0) {
      setPhotoDataUrls({})
      setLoadingPhotos(false)
      return
    }
    let cancelled = false
    setLoadingPhotos(true)
    void Promise.all(
      photoIds.map(async (id) => {
        try {
          const blob = await getPlanPhotoForDisplay(id, false)
          if (!blob) return [id, ''] as const
          const dataUrl = await blobToDataUrl(blob)
          return [id, dataUrl] as const
        } catch {
          return [id, ''] as const
        }
      }),
    ).then((entries) => {
      if (cancelled) return
      const next: Record<string, string> = {}
      for (const [id, url] of entries) {
        if (url) next[id] = url
      }
      setPhotoDataUrls(next)
      setLoadingPhotos(false)
    })
    return () => {
      cancelled = true
    }
  }, [photoIds])

  const filename = useMemo(() => buildExportFilename(memo, format), [memo, format])
  const markdownContent = useMemo(() => buildExportMarkdown(memo), [memo])
  const previewHtml = useMemo(() => {
    if (format === 'markdown') return ''
    return buildExportHtml({
      memo,
      options,
      renderMode: 'preview',
      previewFormat: format,
      photoDataUrls,
      resolveMemoTitle,
    })
  }, [memo, options, format, photoDataUrls, resolveMemoTitle])

  const activeFormatMeta = MEMO_EXPORT_FORMATS.find((item) => item.id === format) || MEMO_EXPORT_FORMATS[0]
  const activeTemplateMeta =
    MEMO_EXPORT_TEMPLATES.find((item) => item.id === options.template) || MEMO_EXPORT_TEMPLATES[0]

  const previewModeLabel = useMemo(() => {
    if (format === 'markdown') return 'Markdown 原文（含 YAML frontmatter）'
    if (format === 'pdf') return `${activeTemplateMeta.name} · A4 排版预览`
    if (format === 'png') return `${activeTemplateMeta.name} · 分享长图（${MEMO_EXPORT_PNG_WIDTH * 2}px 2x）`
    return `${activeTemplateMeta.name} · 阅读版网页`
  }, [format, activeTemplateMeta.name])

  const handlePickDir = async () => {
    if (!isNativeDesktop || pickingDir || exporting) return
    setPickingDir(true)
    try {
      const chosen = await invoke<string | null>('pick_export_dir', {
        initialDir: exportDir.trim() || null,
      })
      if (chosen) setExportDir(chosen)
    } catch (error) {
      setExportError(error instanceof Error ? error.message : String(error))
    } finally {
      setPickingDir(false)
    }
  }

  const runExport = async (targetFormat: MemoExportFormat) => {
    if (exporting) return
    setExporting(true)
    setExportError('')
    setExportedResult(null)
    const targetFilename = buildExportFilename(memo, targetFormat)
    const targetMeta = MEMO_EXPORT_FORMATS.find((item) => item.id === targetFormat) || activeFormatMeta

    try {
      const payloadContent =
        targetFormat === 'markdown'
          ? markdownContent
          : buildExportHtml({
              memo,
              options,
              renderMode: targetFormat,
              photoDataUrls,
              resolveMemoTitle,
            })

      if (isNativeDesktop) {
        const result = await invoke<NativeExportResult>('export_memo_document', {
          dir: exportDir.trim() || null,
          localMemosDir: localMemosDir || null,
          filename: targetFilename,
          format: targetFormat,
          content: payloadContent,
          pngWidth: targetFormat === 'png' ? MEMO_EXPORT_PNG_WIDTH : null,
        })
        setExportedResult(result)
        if (!exportDir.trim() && result.dir) {
          setExportDir(result.dir)
        }
        onExported?.(`已导出${targetMeta.label}：${result.filename}`)
      } else {
        if (targetFormat === 'html') {
          triggerBrowserDownload(targetFilename, payloadContent, 'text/html;charset=utf-8')
          onExported?.(`已导出${targetMeta.label}`)
          onClose()
        } else if (targetFormat === 'markdown') {
          triggerBrowserDownload(targetFilename, payloadContent, 'text/markdown;charset=utf-8')
          onExported?.(`已导出${targetMeta.label}`)
          onClose()
        } else {
          setExportError('PDF 与长图渲染需要在桌面端应用中执行；可先切换为「阅读版 HTML」下载后打印。')
        }
      }
    } catch (error) {
      setExportError(error instanceof Error ? error.message : String(error))
    } finally {
      setExporting(false)
    }
  }

  const handleOpenExported = async () => {
    if (!exportedResult) return
    try {
      await invoke('open_exported_file', { path: exportedResult.path })
    } catch (error) {
      setExportError(error instanceof Error ? error.message : String(error))
    }
  }

  const handleRevealExported = async () => {
    if (!exportedResult) return
    try {
      await invoke('reveal_exported_file', { path: exportedResult.path })
    } catch (error) {
      setExportError(error instanceof Error ? error.message : String(error))
    }
  }

  return (
    <div
      className="memo-export-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="导出 Memo"
      onClick={() => {
        if (!exporting) onClose()
      }}
    >
      <div className="memo-export-modal" onClick={(event) => event.stopPropagation()}>
        <header className="memo-export-header">
          <div className="memo-export-header-title">
            <h2>导出 Memo</h2>
            <span className="memo-export-header-doc" title={memoHeadingTitle(memo.body)}>
              {memoHeadingTitle(memo.body)}
            </span>
          </div>
          <button
            ref={closeBtnRef}
            type="button"
            className="memo-export-close"
            aria-label="关闭导出窗口"
            disabled={exporting}
            onClick={onClose}
          >
            ✕
          </button>
        </header>

        <div className="memo-export-body">
          <aside className="memo-export-sidebar">
            <section className="memo-export-section">
              <div className="memo-export-section-label">导出格式</div>
              <div className="memo-export-format-grid" role="radiogroup" aria-label="导出格式">
                {MEMO_EXPORT_FORMATS.map((item) => {
                  const selected = item.id === format
                  return (
                    <button
                      key={item.id}
                      type="button"
                      role="radio"
                      aria-checked={selected}
                      className={`memo-export-format-btn ${selected ? 'is-selected' : ''}`}
                      disabled={exporting}
                      onClick={() => setFormat(item.id)}
                    >
                      <span className="memo-export-format-name">{item.label}</span>
                      <span className="memo-export-format-ext">{item.ext}</span>
                    </button>
                  )
                })}
              </div>
              <p className="memo-export-section-hint">{activeFormatMeta.shortDesc}</p>
            </section>

            <section className="memo-export-section">
              <div className="memo-export-section-label">排版模板</div>
              {format === 'markdown' ? (
                <div className="memo-export-muted-box">
                  Markdown 格式直接保留原文与 frontmatter，不应用视觉排版模板。
                </div>
              ) : (
                <div className="memo-export-template-list" role="radiogroup" aria-label="排版模板">
                  {MEMO_EXPORT_TEMPLATES.map((tpl) => {
                    const selected = tpl.id === options.template
                    return (
                      <button
                        key={tpl.id}
                        type="button"
                        role="radio"
                        aria-checked={selected}
                        className={`memo-export-template-card ${selected ? 'is-selected' : ''}`}
                        disabled={exporting}
                        onClick={() => setOptions((prev) => ({ ...prev, template: tpl.id }))}
                      >
                        <span
                          className="memo-export-swatch"
                          style={{
                            background: tpl.swatchBg,
                            borderColor: tpl.swatchAccent,
                          }}
                          aria-hidden="true"
                        >
                          <span
                            className="memo-export-swatch-bar"
                            style={{ background: tpl.swatchAccent }}
                          />
                          <span
                            className="memo-export-swatch-line"
                            style={{ background: tpl.swatchText }}
                          />
                          <span
                            className="memo-export-swatch-line is-short"
                            style={{ background: tpl.swatchText }}
                          />
                        </span>
                        <span className="memo-export-template-info">
                          <span className="memo-export-template-title">
                            {tpl.name}
                            {tpl.badge && <span className="memo-export-template-badge">{tpl.badge}</span>}
                          </span>
                          <span className="memo-export-template-desc">{tpl.description}</span>
                        </span>
                      </button>
                    )
                  })}
                </div>
              )}
            </section>

            {format !== 'markdown' && (
              <section className="memo-export-section">
                <div className="memo-export-section-label">版面元素</div>
                <div className="memo-export-toggles">
                  <label className="memo-export-toggle">
                    <input
                      type="checkbox"
                      checked={options.includeMeta}
                      disabled={exporting}
                      onChange={(event) =>
                        setOptions((prev) => ({ ...prev, includeMeta: event.target.checked }))
                      }
                    />
                    <span>显示时间、字数与标签</span>
                  </label>
                  <label className="memo-export-toggle">
                    <input
                      type="checkbox"
                      checked={options.includeToc}
                      disabled={exporting}
                      onChange={(event) =>
                        setOptions((prev) => ({ ...prev, includeToc: event.target.checked }))
                      }
                    />
                    <span>自动目录速览（多节标题时）</span>
                  </label>
                  <label className="memo-export-toggle">
                    <input
                      type="checkbox"
                      checked={options.includeFooter}
                      disabled={exporting}
                      onChange={(event) =>
                        setOptions((prev) => ({ ...prev, includeFooter: event.target.checked }))
                      }
                    />
                    <span>显示页脚落款</span>
                  </label>
                </div>
              </section>
            )}

            {isNativeDesktop && (
              <section className="memo-export-section">
                <div className="memo-export-section-label">保存目录</div>
                <div className="memo-export-dir-row">
                  <input
                    type="text"
                    className="memo-export-dir-input"
                    aria-label="导出保存目录"
                    value={exportDir}
                    disabled={exporting}
                    placeholder={dirPlaceholder}
                    onChange={(event) => setExportDir(event.target.value)}
                  />
                  {canPickDir && (
                    <button
                      type="button"
                      className="memo-export-dir-btn"
                      disabled={exporting || pickingDir}
                      onClick={() => void handlePickDir()}
                    >
                      {pickingDir ? '…' : '选择'}
                    </button>
                  )}
                </div>
              </section>
            )}
          </aside>

          <section className="memo-export-preview-pane" aria-label="实时效果预览">
            <div className="memo-export-preview-bar">
              <span className="memo-export-preview-meta">
                {previewModeLabel}
                {loadingPhotos && ' · 正在载入本地配图…'}
              </span>
              <span className="memo-export-preview-file" title={filename}>
                {filename}
              </span>
            </div>
            <div className={`memo-export-preview-stage is-format-${format}`}>
              {format === 'markdown' ? (
                <pre className="memo-export-md-preview">{markdownContent}</pre>
              ) : (
                <iframe
                  className="memo-export-preview-frame"
                  title="导出效果实时预览"
                  srcDoc={previewHtml}
                  sandbox="allow-same-origin"
                />
              )}
            </div>
          </section>
        </div>

        <footer className="memo-export-footer">
          <div className="memo-export-status">
            {exportError ? (
              <div className="memo-export-error" role="alert">
                <span>{exportError}</span>
                {(format === 'pdf' || format === 'png') && (
                  <button
                    type="button"
                    className="memo-export-inline-btn"
                    onClick={() => {
                      setFormat('html')
                      void runExport('html')
                    }}
                  >
                    改用 HTML 导出
                  </button>
                )}
              </div>
            ) : exportedResult ? (
              <div className="memo-export-success" role="status">
                <span className="memo-export-success-text" title={exportedResult.path}>
                  已导出：{exportedResult.filename}
                </span>
                <button
                  type="button"
                  className="memo-export-inline-btn"
                  onClick={() => void handleOpenExported()}
                >
                  打开文件
                </button>
                <button
                  type="button"
                  className="memo-export-inline-btn"
                  onClick={() => void handleRevealExported()}
                >
                  {revealFileLabel}
                </button>
              </div>
            ) : (
              <span className="memo-export-footer-hint">
                {format === 'pdf' || format === 'png'
                  ? '将按当前模板与实时预览效果直接渲染导出'
                  : format === 'html'
                    ? '单文件离线网页，含字号调节与打印存为 PDF'
                    : '保留原始 Markdown 正文与属性'}
              </span>
            )}
          </div>
          <div className="memo-export-actions">
            <button
              type="button"
              className="memo-export-btn-secondary"
              disabled={exporting}
              onClick={onClose}
            >
              {exportedResult ? '完成' : '取消'}
            </button>
            <button
              type="button"
              className="memo-export-btn-primary"
              disabled={exporting || loadingPhotos}
              onClick={() => void runExport(format)}
            >
              {exporting ? '正在导出…' : activeFormatMeta.actionLabel}
            </button>
          </div>
        </footer>
      </div>
    </div>
  )
}
