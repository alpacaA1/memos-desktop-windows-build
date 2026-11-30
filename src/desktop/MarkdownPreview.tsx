import { useEffect, useState, type ReactNode } from 'react'
import { MermaidDiagram } from './MermaidDiagram'
import {
  findTextMatches,
  isSafeMarkdownHref,
  isSafeMarkdownImageSrc,
  parseMarkdownBlocks,
  parseMemoPhotoUri,
  tokenizeCode,
  INLINE_TOKEN_REGEX,
  type CalloutKind,
  type MarkdownBlock,
} from '../shared/markdown-render'
import { cachePlanPhotoDisplayUrl, evictPlanPhotoDisplayUrl, getPlanPhotoForDisplay, peekPlanPhotoDisplayUrl } from '../shared/plan-photos'
import { parseMemoLinkUri } from '../shared/memo-references'

export interface MemoLinkResolution {
  title: string
  exists: boolean
}

interface MarkdownPreviewProps {
  title: string
  body: string
  findQuery?: string
  activeMatchIndex?: number
  onToggleTask?: (taskIndex: number, newChecked: boolean) => void
  onOpenImage?: (src: string, alt: string) => void
  resolveMemoLink?: (href: string) => MemoLinkResolution | null
  onOpenMemoLink?: (href: string, label: string) => void
}

interface InlineRenderHooks {
  onImageClick?: (src: string, alt: string) => void
  resolveMemoLink?: (href: string) => MemoLinkResolution | null
  onOpenMemoLink?: (href: string, label: string) => void
}

interface MatchCounter {
  current: number
}

const CALLOUT_LABELS: Record<CalloutKind, string> = {
  NOTE: '提示',
  TIP: '技巧',
  IMPORTANT: '重要',
  WARNING: '注意',
  CAUTION: '警告',
}

function renderHighlightedText(
  text: string,
  findQuery: string,
  activeMatchIndex: number,
  counter: MatchCounter,
  keyPrefix: string,
): ReactNode {
  if (!findQuery) return text
  const ranges = findTextMatches(text, findQuery)
  if (!ranges.length) return text
  const parts: ReactNode[] = []
  let cursor = 0
  ranges.forEach((range, idx) => {
    if (range.start > cursor) {
      parts.push(text.slice(cursor, range.start))
    }
    const matchNumber = counter.current++
    const isCurrent = matchNumber === activeMatchIndex
    parts.push(
      <mark
        key={`${keyPrefix}-m-${idx}`}
        data-match-index={matchNumber}
        className={`memo-find-mark ${isCurrent ? 'is-current' : ''}`}
      >
        {text.slice(range.start, range.end)}
      </mark>,
    )
    cursor = range.end
  })
  if (cursor < text.length) {
    parts.push(text.slice(cursor))
  }
  return parts
}

function MemoPhotoAttachment({
  photoId,
  alt,
  onClick,
}: {
  photoId: string
  alt: string
  onClick?: (url: string, alt: string) => void
}) {
  const [url, setUrl] = useState(() => peekPlanPhotoDisplayUrl(photoId))
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    let active = true
    const cached = peekPlanPhotoDisplayUrl(photoId)
    setUrl(cached)
    setFailed(false)
    if (cached) return () => { active = false }
    void getPlanPhotoForDisplay(photoId)
      .then((blob) => {
        if (!active) return
        if (!blob) {
          setFailed(true)
          return
        }
        setUrl(cachePlanPhotoDisplayUrl(photoId, false, blob))
      })
      .catch(() => {
        if (active) setFailed(true)
      })
    return () => {
      active = false
    }
  }, [photoId])

  if (failed) {
    return (
      <span className="memo-md-image-placeholder is-error" role="img" aria-label={`${alt}（图片读取失败）`}>
        图片读取失败（{alt}）
      </span>
    )
  }
  if (!url) {
    return (
      <span className="memo-md-image-placeholder" aria-live="polite">
        图片加载中…
      </span>
    )
  }
  return (
    <span className="memo-md-image-wrap">
      <img
        src={url}
        alt={alt}
        className={`memo-md-image ${onClick ? 'is-clickable' : ''}`}
        data-photo-id={photoId}
        onClick={onClick ? () => onClick(url, alt) : undefined}
        onError={() => {
          evictPlanPhotoDisplayUrl(photoId)
          setFailed(true)
        }}
      />
    </span>
  )
}

function renderInline(
  text: string,
  findQuery: string,
  activeMatchIndex: number,
  counter: MatchCounter,
  keyPrefix: string,
  hooks?: InlineRenderHooks,
): ReactNode[] {
  const onImageClick = hooks?.onImageClick
  const nodes: ReactNode[] = []
  let lastIndex = 0
  let tokenIndex = 0
  INLINE_TOKEN_REGEX.lastIndex = 0
  let match: RegExpExecArray | null

  while ((match = INLINE_TOKEN_REGEX.exec(text)) !== null) {
    if (match.index > lastIndex) {
      nodes.push(
        renderHighlightedText(
          text.slice(lastIndex, match.index),
          findQuery,
          activeMatchIndex,
          counter,
          `${keyPrefix}-t-${tokenIndex++}`,
        ),
      )
    }
    const key = `${keyPrefix}-i-${tokenIndex++}`
    if (match[1] !== undefined) {
      const codeContent = match[1].slice(1, -1)
      nodes.push(
        <code key={key} className="memo-md-inline-code">
          {renderHighlightedText(codeContent, findQuery, activeMatchIndex, counter, key)}
        </code>,
      )
    } else if (match[2] !== undefined) {
      const alt = match[3] || 'Memo 图片'
      const src = match[4]
      const photoId = parseMemoPhotoUri(src)
      if (photoId) {
        nodes.push(<MemoPhotoAttachment key={key} photoId={photoId} alt={alt} onClick={onImageClick} />)
      } else if (isSafeMarkdownImageSrc(src)) {
        nodes.push(
          <span key={key} className="memo-md-image-wrap">
            <img
              src={src}
              alt={alt}
              loading="lazy"
              referrerPolicy="no-referrer"
              className={`memo-md-image ${onImageClick ? 'is-clickable' : ''}`}
              onClick={onImageClick ? () => onImageClick(src, alt) : undefined}
            />
          </span>,
        )
      } else {
        nodes.push(renderHighlightedText(match[2], findQuery, activeMatchIndex, counter, key))
      }
    } else if (match[5] !== undefined) {
      const label = match[6]
      const url = match[7]
      if (parseMemoLinkUri(url)) {
        const resolved = hooks?.resolveMemoLink ? hooks.resolveMemoLink(url) : null
        const isMissing = resolved !== null && !resolved.exists
        const tooltip = isMissing
          ? '被引用的 Memo 已删除或不存在'
          : resolved?.title
            ? `快速预览：${resolved.title}`
            : `快速预览：${label}`
        nodes.push(
          <button
            key={key}
            type="button"
            className={`memo-md-ref-link ${isMissing ? 'is-missing' : ''}`}
            data-memo-href={url}
            title={tooltip}
            aria-label={isMissing ? `${label}（已删除）` : `快速预览引用的文章：${label}`}
            onClick={() => hooks?.onOpenMemoLink?.(url, label)}
          >
            <svg
              className="memo-md-ref-icon"
              viewBox="0 0 16 16"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.45"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <path d="M4 2.5h5.2L12.5 5.8v7.7a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1v-10a1 1 0 0 1 1-1Z" />
              <path d="M9 2.5v3.5h3.5" />
            </svg>
            <span className="memo-md-ref-label">
              {renderHighlightedText(label, findQuery, activeMatchIndex, counter, key)}
            </span>
          </button>,
        )
      } else if (isSafeMarkdownHref(url)) {
        nodes.push(
          <a key={key} href={url} target="_blank" rel="noopener noreferrer" className="memo-md-link">
            {renderHighlightedText(label, findQuery, activeMatchIndex, counter, key)}
          </a>,
        )
      } else {
        nodes.push(renderHighlightedText(match[5], findQuery, activeMatchIndex, counter, key))
      }
    } else if (match[8] !== undefined) {
      nodes.push(
        <strong key={key}>
          <em>{renderHighlightedText(match[9], findQuery, activeMatchIndex, counter, key)}</em>
        </strong>,
      )
    } else if (match[10] !== undefined) {
      nodes.push(
        <strong key={key}>
          {renderHighlightedText(match[11], findQuery, activeMatchIndex, counter, key)}
        </strong>,
      )
    } else if (match[12] !== undefined) {
      nodes.push(
        <em key={key}>
          {renderHighlightedText(match[13], findQuery, activeMatchIndex, counter, key)}
        </em>,
      )
    } else if (match[14] !== undefined) {
      nodes.push(
        <del key={key}>
          {renderHighlightedText(match[15], findQuery, activeMatchIndex, counter, key)}
        </del>,
      )
    } else if (match[16] !== undefined) {
      nodes.push(
        <mark key={key} className="memo-md-mark">
          {renderHighlightedText(match[17], findQuery, activeMatchIndex, counter, key)}
        </mark>,
      )
    }
    lastIndex = INLINE_TOKEN_REGEX.lastIndex
  }

  if (lastIndex < text.length) {
    nodes.push(
      renderHighlightedText(
        text.slice(lastIndex),
        findQuery,
        activeMatchIndex,
        counter,
        `${keyPrefix}-tail`,
      ),
    )
  }

  return nodes
}

function renderParagraphWithBreaks(
  text: string,
  findQuery: string,
  activeMatchIndex: number,
  counter: MatchCounter,
  keyPrefix: string,
  hooks?: InlineRenderHooks,
): ReactNode[] {
  const lines = text.split('\n')
  const result: ReactNode[] = []
  lines.forEach((line, index) => {
    if (index > 0) result.push(<br key={`${keyPrefix}-br-${index}`} />)
    result.push(
      ...renderInline(line, findQuery, activeMatchIndex, counter, `${keyPrefix}-ln-${index}`, hooks),
    )
  })
  return result
}

function renderBlock(
  block: MarkdownBlock,
  index: number,
  findQuery: string,
  activeMatchIndex: number,
  counter: MatchCounter,
  taskCounter: MatchCounter,
  headingCounter: MatchCounter,
  keyPrefix: string,
  onToggleTask?: (taskIndex: number, newChecked: boolean) => void,
  onCopyCode?: (code: string, blockKey: string) => void,
  copiedCodeKey?: string | null,
  hooks?: InlineRenderHooks,
): ReactNode {
  const key = `${keyPrefix}-b-${index}`
  switch (block.type) {
    case 'heading': {
      const Tag = `h${block.level}` as 'h1' | 'h2' | 'h3' | 'h4' | 'h5' | 'h6'
      const headingIdx = headingCounter.current++
      const slug = block.text.trim().slice(0, 24).replace(/[^\w\u4e00-\u9fa5]+/g, '-').replace(/^-+|-+$/g, '') || 'heading'
      const id = `heading-${headingIdx}-${slug}`
      return (
        <Tag key={key} id={id} className={`memo-md-heading is-h${block.level}`}>
          {renderInline(block.text, findQuery, activeMatchIndex, counter, key, hooks)}
        </Tag>
      )
    }
    case 'paragraph':
      return (
        <p key={key} className="memo-md-paragraph">
          {renderParagraphWithBreaks(block.text, findQuery, activeMatchIndex, counter, key, hooks)}
        </p>
      )
    case 'hr':
      return <hr key={key} className="memo-md-hr" />
    case 'code': {
      if (block.language.toLowerCase() === 'mermaid') {
        return (
          <MermaidDiagram
            key={key}
            code={block.code}
            blockKey={key}
            onCopyCode={onCopyCode}
            copiedCodeKey={copiedCodeKey}
          />
        )
      }
      const tokens = tokenizeCode(block.code)
      return (
        <div key={key} className="memo-md-code-block">
          <div className="memo-md-code-header">
            {block.language ? <span className="memo-md-code-lang">{block.language}</span> : <span />}
            {onCopyCode && (
              <button
                type="button"
                className="memo-md-code-copy-btn"
                aria-label="复制代码"
                onClick={() => onCopyCode(block.code, key)}
              >
                {copiedCodeKey === key ? '已复制' : '复制'}
              </button>
            )}
          </div>
          <pre>
            <code data-language={block.language || undefined}>
              {tokens.map((token, tokenIdx) => (
                <span key={`${key}-tok-${tokenIdx}`} className={`memo-tok-${token.type}`}>
                  {renderHighlightedText(
                    token.value,
                    findQuery,
                    activeMatchIndex,
                    counter,
                    `${key}-tok-${tokenIdx}`,
                  )}
                </span>
              ))}
            </code>
          </pre>
        </div>
      )
    }
    case 'blockquote':
      return (
        <blockquote
          key={key}
          className={`memo-md-blockquote ${block.callout ? `is-callout is-${block.callout.toLowerCase()}` : ''}`}
        >
          {block.callout && <div className="memo-md-callout-title">{CALLOUT_LABELS[block.callout]}</div>}
          {block.blocks.map((child, childIdx) =>
            renderBlock(
              child,
              childIdx,
              findQuery,
              activeMatchIndex,
              counter,
              taskCounter,
              headingCounter,
              key,
              onToggleTask,
              onCopyCode,
              copiedCodeKey,
              hooks,
            ),
          )}
        </blockquote>
      )
    case 'list': {
      const ListTag = block.ordered ? 'ol' : 'ul'
      return (
        <ListTag
          key={key}
          className="memo-md-list"
          type={block.ordered && block.listType && block.listType !== '1' ? block.listType : undefined}
          start={block.ordered && block.start !== 1 ? block.start : undefined}
        >
          {block.items.map((item, itemIdx) => {
            const currentTaskIdx = item.checked !== undefined ? taskCounter.current++ : undefined
            return (
              <li
                key={`${key}-li-${itemIdx}`}
                className={item.checked !== undefined ? 'memo-md-task-item' : undefined}
              >
                {item.checked !== undefined && (
                  <input
                    type="checkbox"
                    checked={item.checked}
                    readOnly={!onToggleTask}
                    onChange={
                      onToggleTask && currentTaskIdx !== undefined
                        ? (e) => onToggleTask(currentTaskIdx, e.target.checked)
                        : undefined
                    }
                    tabIndex={onToggleTask ? 0 : -1}
                    aria-label={`切换任务状态: ${item.text}`}
                    className={`memo-md-task-checkbox ${onToggleTask ? 'is-interactive' : ''}`}
                  />
                )}
                <span>
                  {renderInline(item.text, findQuery, activeMatchIndex, counter, `${key}-li-${itemIdx}`, hooks)}
                </span>
                {item.children?.map((child, childIdx) =>
                  renderBlock(
                    child,
                    childIdx,
                    findQuery,
                    activeMatchIndex,
                    counter,
                    taskCounter,
                    headingCounter,
                    `${key}-li-${itemIdx}-sub`,
                    onToggleTask,
                    onCopyCode,
                    copiedCodeKey,
                    hooks,
                  ),
                )}
              </li>
            )
          })}
        </ListTag>
      )
    }
    case 'table':
      return (
        <div key={key} className="memo-md-table-wrap">
          <table className="memo-md-table">
            <thead>
              <tr>
                {block.headers.map((header, colIdx) => (
                  <th
                    key={`${key}-th-${colIdx}`}
                    style={block.aligns[colIdx] ? { textAlign: block.aligns[colIdx]! } : undefined}
                  >
                    {renderInline(header, findQuery, activeMatchIndex, counter, `${key}-th-${colIdx}`, hooks)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {block.rows.map((row, rowIdx) => (
                <tr key={`${key}-tr-${rowIdx}`}>
                  {block.headers.map((_, colIdx) => (
                    <td
                      key={`${key}-td-${rowIdx}-${colIdx}`}
                      style={block.aligns[colIdx] ? { textAlign: block.aligns[colIdx]! } : undefined}
                    >
                      {renderInline(
                        row[colIdx] ?? '',
                        findQuery,
                        activeMatchIndex,
                        counter,
                        `${key}-td-${rowIdx}-${colIdx}`,
                        hooks,
                      )}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )
  }
}

export function MarkdownPreview({
  title,
  body,
  findQuery = '',
  activeMatchIndex = 0,
  onToggleTask,
  onOpenImage,
  resolveMemoLink,
  onOpenMemoLink,
}: MarkdownPreviewProps) {
  const blocks = parseMarkdownBlocks(body)
  const counter: MatchCounter = { current: 0 }
  const taskCounter: MatchCounter = { current: 0 }
  const headingCounter: MatchCounter = { current: 0 }
  const [copiedCodeKey, setCopiedCodeKey] = useState<string | null>(null)
  const [lightbox, setLightbox] = useState<{ src: string; alt: string } | null>(null)

  useEffect(() => {
    if (!lightbox) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setLightbox(null)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [lightbox])

  const handleCopyCode = async (code: string, blockKey: string) => {
    try {
      await navigator.clipboard.writeText(code)
      setCopiedCodeKey(blockKey)
      window.setTimeout(() => setCopiedCodeKey((curr) => (curr === blockKey ? null : curr)), 1600)
    } catch {
      // ignore
    }
  }

  const handleImageClick = (src: string, alt: string) => {
    if (onOpenImage) {
      onOpenImage(src, alt)
      return
    }
    setLightbox({ src, alt })
  }

  const inlineHooks: InlineRenderHooks = {
    onImageClick: handleImageClick,
    resolveMemoLink,
    onOpenMemoLink,
  }

  return (
    <div className="main-markdown-preview" aria-label="Memo Markdown 预览">
      {title && (
        <h1 className="memo-md-doc-title">
          {renderHighlightedText(title, findQuery, activeMatchIndex, counter, 'doc-title')}
        </h1>
      )}
      {blocks.length > 0 ? (
        blocks.map((block, index) =>
          renderBlock(
            block,
            index,
            findQuery,
            activeMatchIndex,
            counter,
            taskCounter,
            headingCounter,
            'root',
            onToggleTask,
            handleCopyCode,
            copiedCodeKey,
            inlineHooks,
          ),
        )
      ) : (
        !title && <p className="memo-md-empty">暂无正文内容</p>
      )}

      {lightbox && (
        <div
          className="memo-lightbox-overlay"
          role="dialog"
          aria-modal="true"
          aria-label="图片大图预览"
          onClick={() => setLightbox(null)}
        >
          <div className="memo-lightbox-content" onClick={(e) => e.stopPropagation()}>
            <img src={lightbox.src} alt={lightbox.alt} referrerPolicy="no-referrer" className="memo-lightbox-img" />
            <div className="memo-lightbox-bar">
              <span className="memo-lightbox-alt">{lightbox.alt}</span>
              <button
                type="button"
                className="memo-lightbox-close-btn"
                onClick={() => setLightbox(null)}
                aria-label="关闭大图预览"
              >
                关闭
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
