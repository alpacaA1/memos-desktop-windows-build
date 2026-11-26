import { useEffect, useId, useState, type ReactNode } from 'react'

interface MermaidDiagramProps {
  code: string
  blockKey: string
  onCopyCode?: (code: string, blockKey: string) => void
  copiedCodeKey?: string | null
}

let mermaidInstance: typeof import('mermaid').default | null = null

async function getMermaid() {
  if (mermaidInstance) return mermaidInstance
  const module = await import('mermaid')
  mermaidInstance = module.default
  return mermaidInstance
}

export function MermaidDiagram({
  code,
  blockKey,
  onCopyCode,
  copiedCodeKey,
}: MermaidDiagramProps): ReactNode {
  const [svg, setSvg] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [viewMode, setViewMode] = useState<'chart' | 'code'>('chart')
  const [loading, setLoading] = useState(true)
  const uniqueId = useId().replace(/:/g, '_')
  const elementId = `mermaid_${uniqueId}`

  useEffect(() => {
    let active = true
    setLoading(true)
    setError(null)

    const renderChart = async () => {
      try {
        const isDark =
          document.documentElement.getAttribute('data-theme') === 'dark' ||
          (typeof window !== 'undefined' &&
            window.matchMedia?.('(prefers-color-scheme: dark)').matches)

        const mermaid = await getMermaid()
        mermaid.initialize({
          startOnLoad: false,
          securityLevel: 'loose',
          theme: isDark ? 'dark' : 'default',
          fontFamily: 'inherit',
          suppressErrorRendering: true,
        })

        // mermaid.render needs a container or temporary id
        const renderId = `${elementId}_${Math.random().toString(36).slice(2, 7)}`
        const { svg: renderedSvg } = await mermaid.render(renderId, code)
        if (active) {
          setSvg(renderedSvg)
          setError(null)
          setLoading(false)
        }
      } catch (err: unknown) {
        if (active) {
          const message = err instanceof Error ? err.message : String(err)
          setError(message || 'Mermaid 语法解析失败')
          setSvg(null)
          setLoading(false)
        }
      }
    }

    void renderChart()

    return () => {
      active = false
    }
  }, [code, elementId])

  const isCopied = copiedCodeKey === blockKey

  return (
    <div className="memo-md-mermaid-block" data-testid="mermaid-block">
      <div className="memo-md-code-header">
        <div className="memo-md-mermaid-tag-wrap">
          <span className="memo-md-code-lang">mermaid</span>
          {error && <span className="memo-md-mermaid-error-tag">语法提示</span>}
        </div>
        <div className="memo-md-code-actions">
          <button
            type="button"
            className="memo-md-code-copy-btn"
            aria-label={viewMode === 'chart' ? '查看 Mermaid 源码' : '查看 Mermaid 图表'}
            onClick={() => setViewMode(viewMode === 'chart' ? 'code' : 'chart')}
          >
            {viewMode === 'chart' ? '源码' : '图表'}
          </button>
          {onCopyCode && (
            <button
              type="button"
              className="memo-md-code-copy-btn"
              aria-label="复制代码"
              onClick={() => onCopyCode(code, blockKey)}
            >
              {isCopied ? '已复制' : '复制'}
            </button>
          )}
        </div>
      </div>

      {viewMode === 'code' ? (
        <pre className="memo-md-mermaid-pre">
          <code>{code}</code>
        </pre>
      ) : loading && !svg ? (
        <div className="memo-md-mermaid-loading">图表渲染中…</div>
      ) : error ? (
        <div className="memo-md-mermaid-fallback">
          <div className="memo-md-mermaid-error-msg">{error}</div>
          <pre className="memo-md-mermaid-pre">
            <code>{code}</code>
          </pre>
        </div>
      ) : (
        <div
          className="memo-md-mermaid-container"
          dangerouslySetInnerHTML={{ __html: svg || '' }}
        />
      )}
    </div>
  )
}
