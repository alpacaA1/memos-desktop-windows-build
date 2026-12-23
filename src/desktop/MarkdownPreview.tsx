import { useEffect, useRef, useState, type MouseEvent as ReactMouseEvent, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { MermaidDiagram } from './MermaidDiagram'
import {
  findTextMatches,
  isSafeMarkdownHref,
  isSafeMarkdownImageSrc,
  parseInlineMarkdown,
  parseMarkdownBlocks,
  parseMemoPhotoUri,
  tokenizeCode,
  type CalloutKind,
  type MarkdownBlock,
  type MarkdownInlineToken,
  type SourceLineSpan,
} from '../shared/markdown-render'
import {
  applyHighlightToBody,
  inspectSegmentSelections,
  removeHighlightFromBody,
  removeMarkAtOccurrence,
  type SegmentSelection,
} from '../shared/preview-highlight'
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
  onChangeBody?: (nextBody: string) => void
  onOpenImage?: (src: string, alt: string) => void
  resolveMemoLink?: (href: string) => MemoLinkResolution | null
  onOpenMemoLink?: (href: string, label: string) => void
}

interface InlineRenderHooks {
  onImageClick?: (src: string, alt: string) => void
  resolveMemoLink?: (href: string) => MemoLinkResolution | null
  onOpenMemoLink?: (href: string, label: string) => void
  onExpandTable?: (tableIndex: number) => void
  tableBlocks?: Array<Extract<MarkdownBlock, { type: 'table' }>>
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

function renderInlineTokens(
  tokens: MarkdownInlineToken[],
  findQuery: string,
  activeMatchIndex: number,
  counter: MatchCounter,
  keyPrefix: string,
  hooks?: InlineRenderHooks,
): ReactNode[] {
  const onImageClick = hooks?.onImageClick
  const nodes: ReactNode[] = []

  tokens.forEach((token, tokenIndex) => {
    const key = `${keyPrefix}-i-${tokenIndex}`
    switch (token.type) {
      case 'text':
        nodes.push(
          renderHighlightedText(
            token.text,
            findQuery,
            activeMatchIndex,
            counter,
            `${keyPrefix}-t-${tokenIndex}`,
          ),
        )
        break
      case 'code':
        nodes.push(
          <code key={key} className="memo-md-inline-code">
            {renderHighlightedText(token.code, findQuery, activeMatchIndex, counter, key)}
          </code>,
        )
        break
      case 'image': {
        const alt = token.alt || 'Memo 图片'
        const photoId = parseMemoPhotoUri(token.src)
        if (photoId) {
          nodes.push(<MemoPhotoAttachment key={key} photoId={photoId} alt={alt} onClick={onImageClick} />)
        } else if (isSafeMarkdownImageSrc(token.src)) {
          nodes.push(
            <span key={key} className="memo-md-image-wrap">
              <img
                src={token.src}
                alt={alt}
                loading="lazy"
                referrerPolicy="no-referrer"
                className={`memo-md-image ${onImageClick ? 'is-clickable' : ''}`}
                onClick={onImageClick ? () => onImageClick(token.src, alt) : undefined}
              />
            </span>,
          )
        } else {
          nodes.push(renderHighlightedText(token.raw, findQuery, activeMatchIndex, counter, key))
        }
        break
      }
      case 'link': {
        if (parseMemoLinkUri(token.href)) {
          const resolved = hooks?.resolveMemoLink ? hooks.resolveMemoLink(token.href) : null
          const isMissing = resolved !== null && !resolved.exists
          const tooltip = isMissing
            ? '被引用的 Memo 已删除或不存在'
            : resolved?.title
              ? `快速预览：${resolved.title}`
              : `快速预览：${token.label}`
          nodes.push(
            <button
              key={key}
              type="button"
              className={`memo-md-ref-link ${isMissing ? 'is-missing' : ''}`}
              data-memo-href={token.href}
              title={tooltip}
              aria-label={isMissing ? `${token.label}（已删除）` : `快速预览引用的文章：${token.label}`}
              onClick={() => hooks?.onOpenMemoLink?.(token.href, token.label)}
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
                {renderHighlightedText(token.label, findQuery, activeMatchIndex, counter, key)}
              </span>
            </button>,
          )
        } else if (isSafeMarkdownHref(token.href)) {
          nodes.push(
            <a key={key} href={token.href} target="_blank" rel="noopener noreferrer" className="memo-md-link">
              {renderHighlightedText(token.label, findQuery, activeMatchIndex, counter, key)}
            </a>,
          )
        } else {
          nodes.push(renderHighlightedText(token.raw, findQuery, activeMatchIndex, counter, key))
        }
        break
      }
      case 'br':
        nodes.push(<br key={key} />)
        break
      case 'bold-italic':
        nodes.push(
          <strong key={key}>
            <em>{renderInlineTokens(token.children, findQuery, activeMatchIndex, counter, key, hooks)}</em>
          </strong>,
        )
        break
      case 'bold':
        nodes.push(
          <strong key={key}>
            {renderInlineTokens(token.children, findQuery, activeMatchIndex, counter, key, hooks)}
          </strong>,
        )
        break
      case 'italic':
        nodes.push(
          <em key={key}>
            {renderInlineTokens(token.children, findQuery, activeMatchIndex, counter, key, hooks)}
          </em>,
        )
        break
      case 'del':
        nodes.push(
          <del key={key}>
            {renderInlineTokens(token.children, findQuery, activeMatchIndex, counter, key, hooks)}
          </del>,
        )
        break
      case 'mark':
        nodes.push(
          <mark key={key} className="memo-md-mark">
            {renderInlineTokens(token.children, findQuery, activeMatchIndex, counter, key, hooks)}
          </mark>,
        )
        break
    }
  })

  return nodes
}

function renderInline(
  text: string,
  findQuery: string,
  activeMatchIndex: number,
  counter: MatchCounter,
  keyPrefix: string,
  hooks?: InlineRenderHooks,
): ReactNode[] {
  return renderInlineTokens(
    parseInlineMarkdown(text),
    findQuery,
    activeMatchIndex,
    counter,
    keyPrefix,
    hooks,
  )
}

function renderParagraphWithBreaks(
  text: string,
  lineSpans: SourceLineSpan[] | undefined,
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
    const span = lineSpans?.[index]
    const content = renderInline(line, findQuery, activeMatchIndex, counter, `${keyPrefix}-ln-${index}`, hooks)
    if (span && span.start < span.end) {
      result.push(
        <span
          key={`${keyPrefix}-seg-${index}`}
          className="memo-md-seg"
          data-md-seg-start={span.start}
          data-md-seg-end={span.end}
        >
          {content}
        </span>,
      )
    } else {
      result.push(...content)
    }
  })
  return result
}

function renderTableElement(
  block: Extract<MarkdownBlock, { type: 'table' }>,
  key: string,
  findQuery: string,
  activeMatchIndex: number,
  counter: MatchCounter,
  hooks?: InlineRenderHooks,
): ReactNode {
  return (
    <table className="memo-md-table">
      <thead>
        <tr>
          {block.headers.map((header, colIdx) => {
            const span = block.headerSpans?.[colIdx]
            return (
              <th
                key={`${key}-th-${colIdx}`}
                style={block.aligns[colIdx] ? { textAlign: block.aligns[colIdx]! } : undefined}
                data-md-seg-start={span && span.start < span.end ? span.start : undefined}
                data-md-seg-end={span && span.start < span.end ? span.end : undefined}
              >
                {renderInline(header, findQuery, activeMatchIndex, counter, `${key}-th-${colIdx}`, hooks)}
              </th>
            )
          })}
        </tr>
      </thead>
      <tbody>
        {block.rows.map((row, rowIdx) => (
          <tr key={`${key}-tr-${rowIdx}`}>
            {block.headers.map((_, colIdx) => {
              const span = block.rowCellSpans?.[rowIdx]?.[colIdx]
              return (
                <td
                  key={`${key}-td-${rowIdx}-${colIdx}`}
                  style={block.aligns[colIdx] ? { textAlign: block.aligns[colIdx]! } : undefined}
                  data-md-seg-start={span && span.start < span.end ? span.start : undefined}
                  data-md-seg-end={span && span.start < span.end ? span.end : undefined}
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
              )
            })}
          </tr>
        ))}
      </tbody>
    </table>
  )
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
          {renderParagraphWithBreaks(block.text, block.lineSpans, findQuery, activeMatchIndex, counter, key, hooks)}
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
                <span
                  data-md-seg-start={item.textSpan && item.textSpan.start < item.textSpan.end ? item.textSpan.start : undefined}
                  data-md-seg-end={item.textSpan && item.textSpan.start < item.textSpan.end ? item.textSpan.end : undefined}
                >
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
    case 'table': {
      const tableIndex = hooks?.tableBlocks ? hooks.tableBlocks.length : -1
      if (hooks?.tableBlocks) {
        hooks.tableBlocks.push(block)
      }
      return (
        <div key={key} className="memo-md-table-container">
          {hooks?.onExpandTable && tableIndex >= 0 && (
            <button
              type="button"
              className="memo-md-table-expand-btn"
              title="宽屏查看表格"
              aria-label="宽屏查看表格"
              onClick={() => hooks.onExpandTable?.(tableIndex)}
            >
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <polyline points="15 3 21 3 21 9" />
                <polyline points="9 21 3 21 3 15" />
                <line x1="21" y1="3" x2="14" y2="10" />
                <line x1="3" y1="21" x2="10" y2="14" />
              </svg>
            </button>
          )}
          <div className="memo-md-table-wrap">
            {renderTableElement(block, key, findQuery, activeMatchIndex, counter, hooks)}
          </div>
        </div>
      )
    }
  }
}

type PreviewContextMenuState =
  | {
      kind: 'selection'
      x: number
      y: number
      mode: 'highlight' | 'unhighlight'
      selections: SegmentSelection[]
      copyText: string
    }
  | {
      kind: 'mark'
      x: number
      y: number
      segStart: number
      segEnd: number
      markIndex: number
      copyText: string
    }

function isIgnoredSegmentTextNode(node: Text): boolean {
  const parent = node.parentElement
  if (!parent) return false
  return Boolean(parent.closest('.memo-md-image-placeholder'))
}

function rangeIntersectsNode(range: Range, node: Node): boolean {
  if (typeof range.intersectsNode === 'function') {
    try {
      return range.intersectsNode(node)
    } catch {
      // fallback below
    }
  }
  const nodeRange = document.createRange()
  nodeRange.selectNodeContents(node)
  return (
    range.compareBoundaryPoints(Range.END_TO_START, nodeRange) < 0 &&
    range.compareBoundaryPoints(Range.START_TO_END, nodeRange) > 0
  )
}

function extractSegmentSelectionsFromRange(container: HTMLElement, range: Range): SegmentSelection[] {
  const segments = container.querySelectorAll<HTMLElement>('[data-md-seg-start][data-md-seg-end]')
  const results: SegmentSelection[] = []

  segments.forEach((segEl) => {
    if (!rangeIntersectsNode(range, segEl)) return
    const segStart = Number(segEl.getAttribute('data-md-seg-start'))
    const segEnd = Number(segEl.getAttribute('data-md-seg-end'))
    if (!Number.isFinite(segStart) || !Number.isFinite(segEnd) || segStart >= segEnd) return

    const walker = document.createTreeWalker(segEl, NodeFilter.SHOW_TEXT)
    let offset = 0
    let visibleStart: number | null = null
    let visibleEnd: number | null = null

    let current = walker.nextNode()
    while (current) {
      const textNode = current as Text
      if (!isIgnoredSegmentTextNode(textNode)) {
        const len = textNode.data.length
        if (len > 0 && rangeIntersectsNode(range, textNode)) {
          const nodeRange = document.createRange()
          nodeRange.selectNodeContents(textNode)
          const startsAtOrBefore = range.compareBoundaryPoints(Range.START_TO_START, nodeRange) <= 0
          const endsAtOrAfter = range.compareBoundaryPoints(Range.END_TO_END, nodeRange) >= 0

          const s = range.startContainer === textNode
            ? Math.min(len, Math.max(0, range.startOffset))
            : startsAtOrBefore
              ? 0
              : len
          const e = range.endContainer === textNode
            ? Math.min(len, Math.max(0, range.endOffset))
            : endsAtOrAfter
              ? len
              : 0

          if (e > s) {
            if (visibleStart === null) visibleStart = offset + s
            visibleEnd = offset + e
          }
        }
        offset += len
      }
      current = walker.nextNode()
    }

    if (visibleStart !== null && visibleEnd !== null && visibleEnd > visibleStart) {
      results.push({ segStart, segEnd, visibleStart, visibleEnd })
    }
  })

  return results
}

function clampMenuPosition(x: number, y: number, menuWidth = 172, menuHeight = 84): { left: number; top: number } {
  const vw = typeof window !== 'undefined' ? window.innerWidth : 1200
  const vh = typeof window !== 'undefined' ? window.innerHeight : 800
  const left = Math.max(8, Math.min(x, vw - menuWidth - 8))
  const top = Math.max(8, Math.min(y, vh - menuHeight - 8))
  return { left, top }
}

export function MarkdownPreview({
  title,
  body,
  findQuery = '',
  activeMatchIndex = 0,
  onToggleTask,
  onChangeBody,
  onOpenImage,
  resolveMemoLink,
  onOpenMemoLink,
}: MarkdownPreviewProps) {
  const blocks = parseMarkdownBlocks(body, { includeSourceSpans: true })
  const counter: MatchCounter = { current: 0 }
  const taskCounter: MatchCounter = { current: 0 }
  const headingCounter: MatchCounter = { current: 0 }
  const containerRef = useRef<HTMLDivElement | null>(null)
  const menuRef = useRef<HTMLDivElement | null>(null)
  const [copiedCodeKey, setCopiedCodeKey] = useState<string | null>(null)
  const [lightbox, setLightbox] = useState<{ src: string; alt: string } | null>(null)
  const [expandedTableIndex, setExpandedTableIndex] = useState<number | null>(null)
  const [contextMenu, setContextMenu] = useState<PreviewContextMenuState | null>(null)

  useEffect(() => {
    if (!lightbox) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        setLightbox(null)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [lightbox])

  useEffect(() => {
    if (expandedTableIndex === null) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return
      if (document.querySelector('.memo-preview-context-menu')) return
      e.preventDefault()
      setExpandedTableIndex(null)
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [expandedTableIndex])

  useEffect(() => {
    if (!contextMenu) return
    const closeMenu = () => setContextMenu(null)
    const onPointerDown = (event: MouseEvent) => {
      if (menuRef.current && event.target instanceof Node && menuRef.current.contains(event.target)) return
      closeMenu()
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        closeMenu()
      }
    }
    window.addEventListener('mousedown', onPointerDown, true)
    window.addEventListener('keydown', onKeyDown)
    window.addEventListener('scroll', closeMenu, true)
    window.addEventListener('resize', closeMenu)
    return () => {
      window.removeEventListener('mousedown', onPointerDown, true)
      window.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('scroll', closeMenu, true)
      window.removeEventListener('resize', closeMenu)
    }
  }, [contextMenu])

  const handleCopyCode = async (code: string, blockKey: string) => {
    try {
      await navigator.clipboard.writeText(code)
      setCopiedCodeKey(blockKey)
      window.setTimeout(() => setCopiedCodeKey((curr) => (curr === blockKey ? null : curr)), 1600)
    } catch {
      // ignore
    }
  }

  const handleCopyText = async (text: string) => {
    if (!text) return
    try {
      await navigator.clipboard.writeText(text)
    } catch {
      // ignore
    }
  }

  const handleContextMenu = (event: ReactMouseEvent<HTMLDivElement>) => {
    const rootEl = event.currentTarget
    if (!onChangeBody || !rootEl) return

    const selection = window.getSelection()
    if (selection && !selection.isCollapsed && selection.rangeCount > 0) {
      const range = selection.getRangeAt(0)
      if (rootEl.contains(range.commonAncestorContainer)) {
        const selections = extractSegmentSelectionsFromRange(rootEl, range)
        const inspected = inspectSegmentSelections(body, selections)
        if (inspected.canAct) {
          event.preventDefault()
          event.stopPropagation()
          setContextMenu({
            kind: 'selection',
            x: event.clientX,
            y: event.clientY,
            mode: inspected.mode,
            selections,
            copyText: selection.toString(),
          })
          return
        }
      }
      // Selection is only in headings / code blocks / whitespace: keep default browser menu
      setContextMenu(null)
      return
    }

    // No text selected: check if user right-clicked directly on an existing highlight mark
    const targetEl = event.target instanceof Element ? event.target : null
    const markEl = targetEl?.closest('mark.memo-md-mark')
    const segEl = markEl?.closest('[data-md-seg-start][data-md-seg-end]')
    if (markEl && segEl && rootEl.contains(segEl)) {
      const segStart = Number(segEl.getAttribute('data-md-seg-start'))
      const segEnd = Number(segEl.getAttribute('data-md-seg-end'))
      const allMarks = Array.from(segEl.querySelectorAll('mark.memo-md-mark'))
      const markIndex = allMarks.indexOf(markEl)
      if (Number.isFinite(segStart) && Number.isFinite(segEnd) && segStart < segEnd && markIndex >= 0) {
        event.preventDefault()
        event.stopPropagation()
        setContextMenu({
          kind: 'mark',
          x: event.clientX,
          y: event.clientY,
          segStart,
          segEnd,
          markIndex,
          copyText: markEl.textContent || '',
        })
        return
      }
    }

    setContextMenu(null)
  }

  const handleApplyContextAction = () => {
    if (!contextMenu || !onChangeBody) return
    let nextBody = body
    if (contextMenu.kind === 'selection') {
      nextBody =
        contextMenu.mode === 'highlight'
          ? applyHighlightToBody(body, contextMenu.selections)
          : removeHighlightFromBody(body, contextMenu.selections)
    } else {
      nextBody = removeMarkAtOccurrence(
        body,
        contextMenu.segStart,
        contextMenu.segEnd,
        contextMenu.markIndex,
      ).nextBody
    }
    setContextMenu(null)
    window.getSelection()?.removeAllRanges()
    if (nextBody !== body) {
      onChangeBody(nextBody)
    }
  }

  const handleImageClick = (src: string, alt: string) => {
    if (onOpenImage) {
      onOpenImage(src, alt)
      return
    }
    setLightbox({ src, alt })
  }

  const tableBlocks: Array<Extract<MarkdownBlock, { type: 'table' }>> = []
  const inlineHooks: InlineRenderHooks = {
    onImageClick: handleImageClick,
    resolveMemoLink,
    onOpenMemoLink,
    onExpandTable: (idx) => setExpandedTableIndex(idx),
    tableBlocks,
  }

  const renderedBlocks = blocks.map((block, index) =>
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

  const expandedTableBlock =
    expandedTableIndex !== null && expandedTableIndex >= 0 && expandedTableIndex < tableBlocks.length
      ? tableBlocks[expandedTableIndex]
      : null

  useEffect(() => {
    if (expandedTableIndex !== null && expandedTableIndex >= tableBlocks.length) {
      setExpandedTableIndex(null)
    }
  }, [expandedTableIndex, tableBlocks.length])

  const menuPosition = contextMenu ? clampMenuPosition(contextMenu.x, contextMenu.y) : null

  return (
    <div
      ref={containerRef}
      className="main-markdown-preview"
      aria-label="Memo Markdown 预览"
      onContextMenu={handleContextMenu}
    >
      {title && (
        <h1 className="memo-md-doc-title">
          {renderHighlightedText(title, findQuery, activeMatchIndex, counter, 'doc-title')}
        </h1>
      )}
      {blocks.length > 0 ? renderedBlocks : !title && <p className="memo-md-empty">暂无正文内容</p>}

      {contextMenu && menuPosition && typeof document !== 'undefined' &&
        createPortal(
          <div
            ref={menuRef}
            className="main-memo-context-menu memo-preview-context-menu"
            role="menu"
            aria-label="预览文本操作"
            style={{ left: `${menuPosition.left}px`, top: `${menuPosition.top}px` }}
            onContextMenu={(e) => e.preventDefault()}
          >
            <button
              type="button"
              role="menuitem"
              className="is-neutral"
              onMouseDown={(e) => e.preventDefault()}
              onClick={handleApplyContextAction}
            >
              {contextMenu.kind === 'selection' && contextMenu.mode === 'highlight' ? (
                <>
                  <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <path d="M9.7 2.8 13.2 6.3 6.6 12.9H3.1V9.4L9.7 2.8Z" />
                    <path d="M8.4 4.1 11.9 7.6" />
                    <path d="M2.5 14.2h11" />
                  </svg>
                  <span>高亮</span>
                </>
              ) : (
                <>
                  <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <path d="M9.7 2.8 13.2 6.3 6.6 12.9H3.1V9.4L9.7 2.8Z" />
                    <path d="M2.2 2.2 13.8 13.8" />
                  </svg>
                  <span>取消高亮</span>
                </>
              )}
            </button>
            {contextMenu.copyText && (
              <button
                type="button"
                role="menuitem"
                className="is-neutral"
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => {
                  const textToCopy = contextMenu.copyText
                  setContextMenu(null)
                  void handleCopyText(textToCopy)
                }}
              >
                <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <rect x="5.2" y="5.2" width="8.3" height="8.3" rx="1.6" />
                  <path d="M3.2 10.8H2.8A1.3 1.3 0 0 1 1.5 9.5V2.8A1.3 1.3 0 0 1 2.8 1.5h6.7a1.3 1.3 0 0 1 1.3 1.3v.4" />
                </svg>
                <span>{contextMenu.kind === 'mark' ? '复制高亮内容' : '复制'}</span>
              </button>
            )}
          </div>,
          document.body,
        )}

      {expandedTableBlock && typeof document !== 'undefined' &&
        createPortal(
          <div
            className="memo-lightbox-overlay memo-table-lightbox-overlay"
            role="dialog"
            aria-modal="true"
            aria-label="表格宽屏查看"
            onClick={() => setExpandedTableIndex(null)}
          >
            <div className="memo-table-lightbox-panel" onClick={(e) => e.stopPropagation()}>
              <div className="memo-table-lightbox-head">
                <span className="memo-table-lightbox-title">
                  表格宽屏查看
                  <span className="memo-table-lightbox-meta">
                    {expandedTableBlock.headers.length} 列 · {expandedTableBlock.rows.length} 行
                  </span>
                </span>
                <button
                  type="button"
                  className="memo-table-lightbox-close-btn"
                  onClick={() => setExpandedTableIndex(null)}
                  aria-label="关闭表格宽屏查看"
                >
                  关闭
                </button>
              </div>
              <div
                className="memo-table-lightbox-scroll"
                onContextMenu={handleContextMenu}
              >
                {renderTableElement(
                  expandedTableBlock,
                  `table-lightbox-${expandedTableIndex}`,
                  findQuery,
                  activeMatchIndex,
                  { current: 0 },
                  { onImageClick: handleImageClick, resolveMemoLink, onOpenMemoLink },
                )}
              </div>
            </div>
          </div>,
          document.body,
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
