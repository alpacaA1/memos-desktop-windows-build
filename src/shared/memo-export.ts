import {
  computeTextStatistics,
  isSafeMarkdownHref,
  isSafeMarkdownImageSrc,
  parseInlineMarkdown,
  parseMarkdownBlocks,
  parseMemoPhotoUri,
  tokenizeCode,
  type CalloutKind,
  type MarkdownBlock,
  type MarkdownInlineToken,
} from './markdown-render'
import { extractMemoPhotoIds, formatMemo, sanitizeExportSegment } from './memo-format'
import { parseMemoLinkUri } from './memo-references'
import type { SavedMemoEntry } from './types'

function memoTitle(body: string): string {
  return body.split('\n')[0].trim().replace(/^[-*#\s]+/, '') || '无标题 Memo'
}

function memoDetail(body: string): string {
  return body.split('\n').slice(1).join('\n')
}

export type MemoExportFormat = 'html' | 'pdf' | 'png' | 'markdown'
export type MemoExportTemplateId = 'parchment' | 'minimal' | 'card'
export type MemoExportRenderMode = 'preview' | 'html' | 'pdf' | 'png'

export interface MemoExportOptions {
  template: MemoExportTemplateId
  includeMeta: boolean
  includeToc: boolean
  includeFooter: boolean
}

export interface MemoExportTemplateMeta {
  id: MemoExportTemplateId
  name: string
  badge?: string
  description: string
  swatchBg: string
  swatchSurface: string
  swatchAccent: string
  swatchText: string
}

export interface MemoExportFormatMeta {
  id: MemoExportFormat
  label: string
  ext: string
  shortDesc: string
  actionLabel: string
}

export const DEFAULT_MEMO_EXPORT_OPTIONS: MemoExportOptions = {
  template: 'parchment',
  includeMeta: true,
  includeToc: true,
  includeFooter: true,
}

export const MEMO_EXPORT_FORMATS: readonly MemoExportFormatMeta[] = [
  {
    id: 'html',
    label: '阅读版 HTML',
    ext: '.html',
    shortDesc: '单文件网页，自带目录与打印',
    actionLabel: '导出 HTML',
  },
  {
    id: 'pdf',
    label: '排版 PDF',
    ext: '.pdf',
    shortDesc: 'A4 纸感排版，分页防断行',
    actionLabel: '导出 PDF',
  },
  {
    id: 'png',
    label: '分享长图',
    ext: '.png',
    shortDesc: '2x 高清长图，适合直接分享',
    actionLabel: '导出长图',
  },
  {
    id: 'markdown',
    label: 'Markdown',
    ext: '.md',
    shortDesc: '保留原始 Markdown 文本',
    actionLabel: '导出 Markdown',
  },
] as const

export const MEMO_EXPORT_TEMPLATES: readonly MemoExportTemplateMeta[] = [
  {
    id: 'parchment',
    name: '纸感书卷',
    badge: '默认',
    description: '暖米白纸底 · 典雅衬线标题',
    swatchBg: '#f5f4ed',
    swatchSurface: '#faf9f5',
    swatchAccent: '#1B365D',
    swatchText: '#141413',
  },
  {
    id: 'minimal',
    name: '极简白纸',
    description: '通透白底 · 现代无衬线排版',
    swatchBg: '#ffffff',
    swatchSurface: '#f7f8fa',
    swatchAccent: '#2563eb',
    swatchText: '#18181b',
  },
  {
    id: 'card',
    name: '暖灰卡片',
    description: '画布衬框 · 长图分享更出片',
    swatchBg: '#eceae2',
    swatchSurface: '#fcfbf7',
    swatchAccent: '#9a5b32',
    swatchText: '#1c1917',
  },
] as const

export const MEMO_EXPORT_PNG_WIDTH = 680

export interface BuildExportHtmlParams {
  memo: SavedMemoEntry
  options: MemoExportOptions
  renderMode: MemoExportRenderMode
  previewFormat?: MemoExportFormat
  photoDataUrls?: Record<string, string>
  resolveMemoTitle?: (href: string) => string | null
}

interface TocHeading {
  id: string
  level: 1 | 2 | 3 | 4 | 5 | 6
  text: string
}

const CALLOUT_META: Record<CalloutKind, { label: string; color: string }> = {
  NOTE: { label: '提示', color: '#2563eb' },
  TIP: { label: '技巧', color: '#0f766e' },
  IMPORTANT: { label: '重要', color: '#7c3aed' },
  WARNING: { label: '注意', color: '#b45309' },
  CAUTION: { label: '警告', color: '#dc2626' },
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function stripInlineSyntax(text: string): string {
  return text
    .replace(/<br\s*\/?>/gi, ' ')
    .replace(/<mark(?:\s[^>\n]*)?>((?:(?!<\/?mark(?:\s[^>\n]*)?>)[^\n])+)<\/mark\s*>/gi, '$1')
    .replace(/<del(?:\s[^>\n]*)?>((?:(?!<\/?del(?:\s[^>\n]*)?>)[^\n])+)<\/del\s*>/gi, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/\*\*\*([^*]+)\*\*\*/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\*([^*]+)\*/g, '$1')
    .replace(/~~([^~]+)~~/g, '$1')
    .replace(/==([^=]+)==/g, '$1')
    .replace(/\s+/g, ' ')
    .trim()
}

function formatExportDate(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return iso
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${date.getFullYear()} 年 ${date.getMonth() + 1} 月 ${date.getDate()} 日 ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

function formatShortDate(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return iso
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${date.getFullYear()}.${pad(date.getMonth() + 1)}.${pad(date.getDate())}`
}

export function buildExportFilename(memo: SavedMemoEntry, format: MemoExportFormat): string {
  const safeTitle = sanitizeExportSegment(memoTitle(memo.body), '无标题')
  const meta = MEMO_EXPORT_FORMATS.find((item) => item.id === format)
  const ext = meta?.ext ?? '.html'
  return `${safeTitle}${ext}`
}

export function buildExportMarkdown(memo: SavedMemoEntry): string {
  return formatMemo(memo, new Date(memo.savedAt))
}

export function collectMemoExportPhotoIds(memo: SavedMemoEntry): string[] {
  const ids = new Set<string>(extractMemoPhotoIds(memo.body))
  for (const photoId of memo.photoIds ?? []) {
    if (photoId) ids.add(photoId)
  }
  return Array.from(ids)
}

function collectTocHeadings(blocks: MarkdownBlock[]): TocHeading[] {
  const allHeadings: TocHeading[] = []
  let index = 0
  for (const block of blocks) {
    if (block.type === 'heading' && block.level <= 3) {
      index += 1
      allHeadings.push({
        id: `sec-${index}`,
        level: block.level,
        text: stripInlineSyntax(block.text) || block.text.trim(),
      })
    }
  }
  return allHeadings
}

function renderInlineTokensHtml(
  tokens: MarkdownInlineToken[],
  photoDataUrls: Record<string, string>,
  resolveMemoTitle?: (href: string) => string | null,
): string {
  let result = ''
  for (const token of tokens) {
    switch (token.type) {
      case 'text':
        result += escapeHtml(token.text)
        break
      case 'code':
        result += `<code class="inline-code">${escapeHtml(token.code)}</code>`
        break
      case 'image': {
        const alt = escapeHtml(token.alt || '配图')
        const photoId = parseMemoPhotoUri(token.src)
        if (photoId) {
          const dataUrl = photoDataUrls[photoId]
          if (dataUrl) {
            result += `<figure class="memo-figure"><img src="${dataUrl}" alt="${alt}" />${token.alt ? `<figcaption>${alt}</figcaption>` : ''}</figure>`
          } else {
            result += `<div class="memo-image-placeholder">本地图片：${alt}</div>`
          }
        } else if (isSafeMarkdownImageSrc(token.src)) {
          result += `<figure class="memo-figure"><img src="${encodeURI(token.src)}" alt="${alt}" referrerpolicy="no-referrer" />${token.alt ? `<figcaption>${alt}</figcaption>` : ''}</figure>`
        }
        break
      }
      case 'link': {
        if (parseMemoLinkUri(token.href)) {
          const resolvedTitle = resolveMemoTitle?.(token.href) || token.label
          result += `<span class="memo-ref-pill">${escapeHtml(resolvedTitle)}</span>`
        } else if (isSafeMarkdownHref(token.href)) {
          result += `<a href="${encodeURI(token.href)}" target="_blank" rel="noopener noreferrer">${escapeHtml(token.label)}</a>`
        } else {
          result += escapeHtml(token.label)
        }
        break
      }
      case 'br':
        result += '<br />'
        break
      case 'bold-italic':
        result += `<strong><em>${renderInlineTokensHtml(token.children, photoDataUrls, resolveMemoTitle)}</em></strong>`
        break
      case 'bold':
        result += `<strong>${renderInlineTokensHtml(token.children, photoDataUrls, resolveMemoTitle)}</strong>`
        break
      case 'italic':
        result += `<em>${renderInlineTokensHtml(token.children, photoDataUrls, resolveMemoTitle)}</em>`
        break
      case 'del':
        result += `<del>${renderInlineTokensHtml(token.children, photoDataUrls, resolveMemoTitle)}</del>`
        break
      case 'mark':
        result += `<mark>${renderInlineTokensHtml(token.children, photoDataUrls, resolveMemoTitle)}</mark>`
        break
    }
  }
  return result
}

function renderInlineHtml(
  text: string,
  photoDataUrls: Record<string, string>,
  resolveMemoTitle?: (href: string) => string | null,
): string {
  return renderInlineTokensHtml(parseInlineMarkdown(text), photoDataUrls, resolveMemoTitle)
}

function renderCodeBlockHtml(code: string, language: string): string {
  const tokens = tokenizeCode(code)
  const highlighted = tokens
    .map((token) => {
      const safe = escapeHtml(token.value)
      if (token.type === 'plain') return safe
      return `<span class="tok-${token.type}">${safe}</span>`
    })
    .join('')
  const langLabel = language.trim()
  const header = langLabel
    ? `<div class="code-lang">${escapeHtml(langLabel)}</div>`
    : ''
  return `<div class="code-block">${header}<pre><code>${highlighted}</code></pre></div>`
}

function renderBlocksHtml(
  blocks: MarkdownBlock[],
  photoDataUrls: Record<string, string>,
  headingCounter: { value: number },
  resolveMemoTitle?: (href: string) => string | null,
): string {
  let out = ''
  for (const block of blocks) {
    switch (block.type) {
      case 'heading': {
        let idAttr = ''
        if (block.level <= 3) {
          headingCounter.value += 1
          idAttr = ` id="sec-${headingCounter.value}"`
        }
        const tag = `h${block.level}`
        out += `<${tag}${idAttr} class="md-h md-h${block.level}">${renderInlineHtml(block.text, photoDataUrls, resolveMemoTitle)}</${tag}>`
        break
      }
      case 'paragraph': {
        const rendered = renderInlineHtml(block.text, photoDataUrls, resolveMemoTitle)
        const trimmed = block.text.trim()
        // Pure image paragraph renders cleanly without wrapping <figure> in <p>
        if (/^!\[[^\]]*\]\([^)]+\)$/.test(trimmed)) {
          out += rendered
        } else {
          out += `<p>${rendered}</p>`
        }
        break
      }
      case 'code': {
        out += renderCodeBlockHtml(block.code, block.language)
        break
      }
      case 'blockquote': {
        if (block.callout) {
          const meta = CALLOUT_META[block.callout]
          out += `<blockquote class="callout callout-${block.callout.toLowerCase()}" style="--callout-accent:${meta.color};"><div class="callout-title">${meta.label}</div>${renderBlocksHtml(block.blocks, photoDataUrls, headingCounter, resolveMemoTitle)}</blockquote>`
        } else {
          out += `<blockquote class="pull-quote">${renderBlocksHtml(block.blocks, photoDataUrls, headingCounter, resolveMemoTitle)}</blockquote>`
        }
        break
      }
      case 'list': {
        const tag = block.ordered ? 'ol' : 'ul'
        const startAttr = block.ordered && block.start !== 1 ? ` start="${block.start}"` : ''
        const hasTasks = block.items.some((item) => item.checked !== undefined)
        const cls = hasTasks ? ' class="task-list"' : ''
        let itemsHtml = ''
        for (const item of block.items) {
          const checkHtml =
            item.checked !== undefined
              ? `<span class="task-box ${item.checked ? 'is-checked' : ''}" aria-hidden="true">${item.checked ? '✓' : ''}</span>`
              : ''
          const childHtml = item.children
            ? renderBlocksHtml(item.children, photoDataUrls, headingCounter, resolveMemoTitle)
            : ''
          const liCls = item.checked !== undefined ? ` class="task-item${item.checked ? ' is-done' : ''}"` : ''
          itemsHtml += `<li${liCls}>${checkHtml}<span class="task-text">${renderInlineHtml(item.text, photoDataUrls, resolveMemoTitle)}</span>${childHtml}</li>`
        }
        out += `<${tag}${startAttr}${cls}>${itemsHtml}</${tag}>`
        break
      }
      case 'table': {
        const headerCells = block.headers
          .map((cell, idx) => {
            const align = block.aligns[idx] ? ` style="text-align:${block.aligns[idx]};"` : ''
            return `<th${align}>${renderInlineHtml(cell, photoDataUrls, resolveMemoTitle)}</th>`
          })
          .join('')
        const bodyRows = block.rows
          .map((row) => {
            const cols = row
              .map((cell, idx) => {
                const align = block.aligns[idx] ? ` style="text-align:${block.aligns[idx]};"` : ''
                return `<td${align}>${renderInlineHtml(cell, photoDataUrls, resolveMemoTitle)}</td>`
              })
              .join('')
            return `<tr>${cols}</tr>`
          })
          .join('')
        out += `<div class="table-wrap"><table><thead><tr>${headerCells}</tr></thead><tbody>${bodyRows}</tbody></table></div>`
        break
      }
      case 'hr': {
        out += '<hr class="md-hr" />'
        break
      }
    }
  }
  return out
}

function buildTemplateCss(
  template: MemoExportTemplateId,
  renderMode: MemoExportRenderMode,
  previewFormat?: MemoExportFormat,
): string {
  const themeVars: Record<MemoExportTemplateId, string> = {
    parchment: `
  :root {
    --page-bg: #f5f4ed;
    --sheet-bg: #f5f4ed;
    --surface: #faf9f5;
    --surface-soft: #efede3;
    --ink: #141413;
    --ink-soft: #3d3d3a;
    --muted: #5e5d59;
    --stone: #87867f;
    --accent: #1B365D;
    --accent-soft: #EEF2F7;
    --border: #e5e3d8;
    --border-strong: #d5d2c5;
    --mark-bg: #f6e7a6;
    --mark-ink: #1f1d17;
    --code-bg: #faf9f5;
    --title-font: "TsangerJinKai02", "Songti SC", "STSong", "Source Han Serif SC", "Noto Serif CJK SC", "STZhongsong", "Microsoft YaHei UI", "Microsoft YaHei", Georgia, serif;
    --body-font: "PingFang SC", "Source Han Sans SC", "Noto Sans CJK SC", "Microsoft YaHei UI", "Microsoft YaHei", "Segoe UI", -apple-system, BlinkMacSystemFont, sans-serif;
    --quote-font: "TsangerJinKai02", "Songti SC", "STSong", "Source Han Serif SC", "STZhongsong", "KaiTi", "Microsoft YaHei", Georgia, serif;
  }`,
    minimal: `
  :root {
    --page-bg: #ffffff;
    --sheet-bg: #ffffff;
    --surface: #f7f8fa;
    --surface-soft: #eff2f6;
    --ink: #18181b;
    --ink-soft: #27272a;
    --muted: #52525b;
    --stone: #71717a;
    --accent: #2563eb;
    --accent-soft: #eff6ff;
    --border: #e4e4e7;
    --border-strong: #d4d4d8;
    --mark-bg: #fef08a;
    --mark-ink: #18181b;
    --code-bg: #f8fafc;
    --title-font: "PingFang SC", "SF Pro Display", "Microsoft YaHei UI", "Microsoft YaHei", "Segoe UI", -apple-system, BlinkMacSystemFont, "Helvetica Neue", sans-serif;
    --body-font: "PingFang SC", "Microsoft YaHei UI", "Microsoft YaHei", "Segoe UI", -apple-system, BlinkMacSystemFont, "Helvetica Neue", sans-serif;
    --quote-font: "PingFang SC", "Microsoft YaHei UI", "Microsoft YaHei", "Segoe UI", -apple-system, BlinkMacSystemFont, sans-serif;
  }`,
    card: `
  :root {
    --page-bg: #eceae2;
    --sheet-bg: #fcfbf7;
    --surface: #f5f2ea;
    --surface-soft: #ece7db;
    --ink: #1c1917;
    --ink-soft: #3a3531;
    --muted: #625b54;
    --stone: #8a8278;
    --accent: #9a5b32;
    --accent-soft: #f5ebe3;
    --border: #e5dfd3;
    --border-strong: #d6cec0;
    --mark-bg: #f7e2a8;
    --mark-ink: #1c1917;
    --code-bg: #f6f3ec;
    --title-font: "TsangerJinKai02", "Songti SC", "STSong", "Source Han Serif SC", "Noto Serif CJK SC", "STZhongsong", "Microsoft YaHei UI", "Microsoft YaHei", Georgia, serif;
    --body-font: "PingFang SC", "Source Han Sans SC", "Noto Sans CJK SC", "Microsoft YaHei UI", "Microsoft YaHei", "Segoe UI", -apple-system, BlinkMacSystemFont, sans-serif;
    --quote-font: "TsangerJinKai02", "Songti SC", "STSong", "Source Han Serif SC", "STZhongsong", "KaiTi", "Microsoft YaHei", Georgia, serif;
  }`,
  }

  const isCardLayout = template === 'card'
  const isPngTarget = renderMode === 'png' || (renderMode === 'preview' && previewFormat === 'png')
  const isPdfPreview = renderMode === 'preview' && previewFormat === 'pdf'

  const cardShellCss = isCardLayout
    ? `
  body {
    padding: ${isPngTarget ? '28px 24px 32px' : '40px 20px 64px'};
  }
  .page {
    max-width: ${isPngTarget ? '632px' : '720px'};
    background: var(--sheet-bg);
    border: 1px solid var(--border);
    border-radius: 16px;
    padding: ${isPngTarget ? '36px 34px 32px' : '44px 48px 40px'};
    box-shadow: 0 12px 32px rgba(28, 25, 23, 0.06), 0 1px 3px rgba(28, 25, 23, 0.04);
    position: relative;
    overflow: hidden;
  }
  .page::before {
    content: "";
    position: absolute;
    top: 0;
    left: 0;
    right: 0;
    height: 3px;
    background: var(--accent);
    opacity: 0.85;
  }`
    : `
  body {
    padding: ${isPngTarget ? '40px 38px 44px' : isPdfPreview ? '28px 24px 40px' : '46px 26px 80px'};
  }
  .page {
    max-width: ${isPngTarget ? '604px' : '700px'};
    ${
      isPdfPreview
        ? `background: var(--sheet-bg);
    border: 1px solid var(--border);
    border-radius: 6px;
    padding: 40px 44px 36px;
    box-shadow: 0 8px 24px rgba(15, 23, 42, 0.08);`
        : ''
    }
  }`

  const pdfPreviewBgCss =
    isPdfPreview && !isCardLayout
      ? `
  html, body {
    background: #e7e9ee;
  }`
      : ''

  return `${themeVars[template]}

  @page {
    size: A4;
    margin: 18mm 20mm 19mm 20mm;
    background: var(--sheet-bg);
  }

  * {
    box-sizing: border-box;
    margin: 0;
    padding: 0;
  }

  html {
    background: var(--page-bg);
    color: var(--ink);
    scroll-behavior: smooth;
    -webkit-font-smoothing: antialiased;
    -webkit-print-color-adjust: exact;
    print-color-adjust: exact;
  }

  body {
    background: var(--page-bg);
    color: var(--ink);
    font-family: var(--body-font);
    font-size: 16px;
    font-weight: 400;
    line-height: 1.68;
  }

  .page {
    margin: 0 auto;
  }

  ${cardShellCss}
  ${pdfPreviewBgCss}

  .reading-bar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    margin-bottom: 32px;
    padding-bottom: 13px;
    border-bottom: 1px solid var(--border);
    font-size: 12.5px;
    color: var(--stone);
  }
  .reading-bar-left {
    display: flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
  }
  .reading-tag {
    display: inline-block;
    background: var(--accent-soft);
    color: var(--accent);
    font-size: 11.5px;
    font-weight: 500;
    padding: 2px 8px;
    border-radius: 4px;
    letter-spacing: 0.04em;
  }
  .reading-actions {
    display: flex;
    align-items: center;
    gap: 6px;
    flex: none;
  }
  .reading-btn {
    border: 1px solid var(--border);
    background: var(--surface);
    color: var(--ink-soft);
    font: inherit;
    font-size: 12px;
    padding: 4px 9px;
    border-radius: 6px;
    cursor: pointer;
    transition: background 0.14s ease, border-color 0.14s ease;
  }
  .reading-btn:hover {
    background: var(--surface-soft);
    border-color: var(--border-strong);
  }

  .essay-header {
    margin-bottom: 30px;
    padding-bottom: 22px;
    border-bottom: 1px solid var(--border);
  }
  .essay-eyebrow {
    font-size: 11.5px;
    font-weight: 600;
    letter-spacing: 0.1em;
    color: var(--accent);
    margin-bottom: 10px;
    text-transform: uppercase;
  }
  .essay-title {
    font-family: var(--title-font);
    font-size: ${isPngTarget ? '28px' : '31px'};
    font-weight: ${template === 'minimal' ? '700' : '600'};
    line-height: 1.26;
    color: var(--ink);
    letter-spacing: ${template === 'minimal' ? '-0.015em' : '0.015em'};
    margin-bottom: 14px;
    word-break: break-word;
  }
  .essay-meta {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px 12px;
    font-size: 12.5px;
    color: var(--stone);
    font-variant-numeric: tabular-nums;
  }
  .essay-meta-dot {
    color: var(--border-strong);
  }
  .essay-tags {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
    margin-top: 12px;
  }
  .essay-tag {
    display: inline-block;
    font-size: 11.5px;
    font-weight: 500;
    padding: 2px 9px;
    border-radius: 999px;
    background: var(--accent-soft);
    color: var(--accent);
  }

  .toc-card {
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 8px;
    padding: 16px 20px;
    margin: 0 0 30px 0;
    break-inside: avoid;
  }
  .toc-label {
    font-size: 11px;
    font-weight: 600;
    letter-spacing: 0.1em;
    color: var(--accent);
    margin-bottom: 10px;
  }
  .toc-list {
    list-style: none;
    display: grid;
    grid-template-columns: ${isPngTarget ? '1fr' : '1fr 1fr'};
    gap: 7px 18px;
  }
  .toc-list a {
    display: flex;
    align-items: baseline;
    gap: 8px;
    text-decoration: none;
    color: var(--ink-soft);
    font-size: 13.5px;
    line-height: 1.45;
  }
  .toc-list a:hover {
    color: var(--accent);
  }
  .toc-list .is-sub {
    padding-left: 14px;
    font-size: 13px;
    color: var(--muted);
  }
  .toc-num {
    color: var(--accent);
    font-family: var(--title-font);
    font-size: 12.5px;
    font-weight: 600;
    font-variant-numeric: tabular-nums;
    flex: none;
  }

  .essay-body {
    word-break: break-word;
  }
  .essay-body > *:first-child {
    margin-top: 0;
  }

  .md-h {
    font-family: var(--title-font);
    color: var(--ink);
    font-weight: ${template === 'minimal' ? '650' : '600'};
    line-height: 1.32;
    break-after: avoid;
    page-break-after: avoid;
  }
  .md-h1 {
    font-size: 24px;
    margin: 34px 0 14px;
  }
  .md-h2 {
    font-size: 20px;
    margin: 32px 0 14px;
    border-left: 3px solid var(--accent);
    border-radius: 1.5px;
    padding-left: 11px;
  }
  .md-h3 {
    font-size: 17px;
    margin: 24px 0 10px;
  }
  .md-h4, .md-h5, .md-h6 {
    font-size: 15.5px;
    margin: 18px 0 8px;
    color: var(--ink-soft);
  }

  .essay-body p {
    margin: 0 0 15px 0;
    color: var(--ink);
    text-align: justify;
    text-justify: inter-ideograph;
    orphans: 3;
    widows: 3;
  }

  .essay-body a {
    color: var(--accent);
    text-decoration: underline;
    text-decoration-thickness: 1px;
    text-underline-offset: 3px;
  }

  .essay-body strong {
    font-weight: 600;
    color: var(--ink);
  }

  .essay-body del {
    color: var(--stone);
    text-decoration: line-through;
  }

  .essay-body mark {
    background: var(--mark-bg);
    color: var(--mark-ink);
    padding: 1px 5px;
    border-radius: 3px;
    box-decoration-break: clone;
    -webkit-box-decoration-break: clone;
  }

  .memo-ref-pill {
    display: inline-block;
    padding: 1px 7px;
    border-radius: 4px;
    background: var(--accent-soft);
    color: var(--accent);
    font-size: 0.92em;
    font-weight: 500;
  }

  .inline-code {
    padding: 1.5px 6px;
    margin: 0 2px;
    font-size: 0.87em;
    font-family: "SFMono-Regular", Menlo, Monaco, Consolas, monospace;
    background: var(--surface);
    border: 1px solid var(--border);
    color: var(--accent);
    border-radius: 4px;
  }

  .pull-quote {
    margin: 20px 0;
    padding: 12px 18px;
    background: var(--surface);
    border-left: 3px solid var(--accent);
    border-radius: 0 6px 6px 0;
    font-family: var(--quote-font);
    color: var(--ink-soft);
    break-inside: avoid;
  }
  .pull-quote p {
    margin: 0 0 8px 0;
    color: inherit;
    text-align: left;
  }
  .pull-quote p:last-child {
    margin-bottom: 0;
  }

  .callout {
    margin: 20px 0;
    padding: 13px 16px;
    background: var(--surface);
    border: 1px solid var(--border);
    border-left: 3.5px solid var(--callout-accent, var(--accent));
    border-radius: 6px;
    break-inside: avoid;
  }
  .callout-title {
    font-size: 12px;
    font-weight: 600;
    letter-spacing: 0.06em;
    color: var(--callout-accent, var(--accent));
    margin-bottom: 6px;
  }
  .callout p {
    margin: 0 0 8px 0;
    font-size: 14.5px;
    color: var(--ink-soft);
    text-align: left;
  }
  .callout p:last-child {
    margin-bottom: 0;
  }

  .essay-body ul,
  .essay-body ol {
    margin: 0 0 16px 0;
    padding-left: 22px;
    color: var(--ink);
  }
  .essay-body li {
    margin: 5px 0;
    line-height: 1.65;
  }
  .essay-body li > ul,
  .essay-body li > ol {
    margin: 6px 0 4px;
  }
  .essay-body ul.task-list {
    list-style: none;
    padding-left: 2px;
  }
  .essay-body li.task-item {
    display: flex;
    align-items: flex-start;
    gap: 8px;
  }
  .task-box {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 15px;
    height: 15px;
    margin-top: 5px;
    border-radius: 4px;
    border: 1.5px solid var(--border-strong);
    background: var(--surface);
    color: #fff;
    font-size: 10px;
    font-weight: 700;
    flex: none;
  }
  .task-box.is-checked {
    background: var(--accent);
    border-color: var(--accent);
  }
  .essay-body li.task-item.is-done > .task-text {
    color: var(--stone);
    text-decoration: line-through;
  }

  .code-block {
    margin: 18px 0;
    background: var(--code-bg);
    border: 1px solid var(--border);
    border-radius: 8px;
    overflow: hidden;
    break-inside: avoid;
  }
  .code-lang {
    padding: 5px 14px;
    font-size: 11px;
    font-weight: 600;
    letter-spacing: 0.06em;
    text-transform: uppercase;
    color: var(--stone);
    border-bottom: 1px solid var(--border);
    background: var(--surface-soft);
  }
  .code-block pre {
    margin: 0;
    padding: 13px 16px;
    overflow-x: auto;
    font-family: "SFMono-Regular", Menlo, Monaco, Consolas, monospace;
    font-size: 13px;
    line-height: 1.6;
    color: var(--ink-soft);
    white-space: pre-wrap;
    word-break: break-word;
  }
  .tok-keyword { color: #7c3aed; font-weight: 500; }
  .tok-string { color: #0f766e; }
  .tok-comment { color: #8c8c84; font-style: italic; }
  .tok-number { color: #b45309; }
  .tok-function { color: #1d4ed8; }

  .table-wrap {
    margin: 18px 0;
    overflow-x: auto;
    break-inside: avoid;
  }
  table {
    border-collapse: collapse;
    width: 100%;
    font-size: 14px;
    color: var(--ink);
  }
  th, td {
    padding: 9px 12px;
    border: 1px solid var(--border);
    text-align: left;
  }
  th {
    background: var(--surface);
    font-weight: 600;
    color: var(--ink);
  }

  .memo-figure {
    margin: 18px 0;
    text-align: center;
    break-inside: avoid;
  }
  .memo-figure img {
    max-width: 100%;
    height: auto;
    border-radius: 8px;
    display: block;
    margin: 0 auto;
    border: 1px solid var(--border);
  }
  .memo-figure figcaption {
    margin-top: 7px;
    font-size: 12.5px;
    color: var(--stone);
  }
  .memo-image-placeholder {
    margin: 14px 0;
    padding: 12px 16px;
    border: 1px dashed var(--border-strong);
    border-radius: 8px;
    text-align: center;
    font-size: 13px;
    color: var(--stone);
    background: var(--surface);
  }

  .md-hr {
    border: 0;
    border-top: 1px solid var(--border);
    margin: 26px 0;
  }

  .essay-footer {
    margin-top: 40px;
    padding-top: 14px;
    border-top: 1px solid var(--border);
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 12px;
    font-size: 12px;
    color: var(--stone);
  }

  body.size-sm { font-size: 14.5px; }
  body.size-lg { font-size: 18px; }

  @media (max-width: 600px) {
    .toc-list { grid-template-columns: 1fr; }
    .reading-bar { flex-direction: column; align-items: flex-start; }
  }

  @media print {
    html, body {
      background: var(--sheet-bg);
    }
    body {
      padding: 0;
      font-size: 9.8pt;
      line-height: 1.56;
    }
    .page {
      max-width: none;
      border: none;
      border-radius: 0;
      box-shadow: none;
      padding: 0;
    }
    .page::before {
      display: none;
    }
    .reading-bar {
      display: none;
    }
    .essay-header {
      margin-bottom: 16pt;
      padding-bottom: 11pt;
    }
    .essay-title {
      font-size: 21pt;
      margin-bottom: 7pt;
    }
    .essay-meta {
      font-size: 8.2pt;
    }
    .toc-card {
      padding: 10pt 14pt;
      margin-bottom: 16pt;
      border-width: 0.6pt;
      border-radius: 6pt;
    }
    .md-h1 { font-size: 15.5pt; margin: 18pt 0 7pt; }
    .md-h2 { font-size: 13.2pt; margin: 17pt 0 7pt; }
    .md-h3 { font-size: 11.2pt; margin: 13pt 0 5pt; }
    .essay-body p { margin-bottom: 8.5pt; }
    .pull-quote, .callout { margin: 11pt 0; padding: 8pt 12pt; }
    .code-block pre { font-size: 8.4pt; padding: 8pt 10pt; }
    .essay-footer { margin-top: 22pt; padding-top: 8pt; font-size: 8pt; }
  }`
}

export function buildExportHtml({
  memo,
  options,
  renderMode,
  previewFormat,
  photoDataUrls = {},
  resolveMemoTitle,
}: BuildExportHtmlParams): string {
  const title = memoTitle(memo.body)
  const detail = memoDetail(memo.body)
  const hasDetail = detail.trim().length > 0
  const blocks = hasDetail ? parseMarkdownBlocks(detail) : []
  const tocHeadings = collectTocHeadings(blocks)
  const stats = computeTextStatistics(memo.body)
  const headingCounter = { value: 0 }
  const bodyHtml = hasDetail
    ? renderBlocksHtml(blocks, photoDataUrls, headingCounter, resolveMemoTitle)
    : ''

  const tags = (memo.tags ?? []).filter(Boolean)
  const eyebrowText = memo.folder ? `MEMO · ${memo.folder}` : 'MEMO NOTE'

  const readingBarHtml =
    renderMode === 'html'
      ? `<nav class="reading-bar" aria-label="阅读工具栏">
      <div class="reading-bar-left">
        <span class="reading-tag">${escapeHtml(memo.folder || 'Memo')}</span>
        <span>${escapeHtml(formatShortDate(memo.savedAt))}</span>
      </div>
      <div class="reading-actions">
        <button type="button" class="reading-btn" onclick="document.body.className='size-sm'">A-</button>
        <button type="button" class="reading-btn" onclick="document.body.className=''">默认</button>
        <button type="button" class="reading-btn" onclick="document.body.className='size-lg'">A+</button>
        <button type="button" class="reading-btn" onclick="window.print()">打印 / 存为 PDF</button>
      </div>
    </nav>`
      : ''

  const headerHtml = options.includeMeta
    ? `<header class="essay-header">
      <div class="essay-eyebrow">${escapeHtml(eyebrowText)}</div>
      <h1 class="essay-title">${escapeHtml(title)}</h1>
      <div class="essay-meta">
        <span>${escapeHtml(formatExportDate(memo.savedAt))}</span>
        <span class="essay-meta-dot">·</span>
        <span>约 ${stats.characters} 字</span>
        <span class="essay-meta-dot">·</span>
        <span>预计阅读 ${stats.readingTimeMinutes} 分钟</span>
      </div>
      ${
        tags.length > 0
          ? `<div class="essay-tags">${tags.map((tag) => `<span class="essay-tag">#${escapeHtml(tag)}</span>`).join('')}</div>`
          : ''
      }
    </header>`
    : `<header class="essay-header">
      <h1 class="essay-title">${escapeHtml(title)}</h1>
    </header>`

  const tocHtml =
    options.includeToc && tocHeadings.length >= 2
      ? `<section class="toc-card" aria-label="目录速览">
      <div class="toc-label">目录速览</div>
      <ol class="toc-list">
        ${tocHeadings
          .map((item, idx) => {
            const num = String(idx + 1).padStart(2, '0')
            const subCls = item.level >= 3 ? ' class="is-sub"' : ''
            return `<li${subCls}><a href="#${item.id}"><span class="toc-num">${num}</span><span>${escapeHtml(item.text)}</span></a></li>`
          })
          .join('\n        ')}
      </ol>
    </section>`
      : ''

  const footerHtml = options.includeFooter
    ? `<footer class="essay-footer">
      <span>Memos Desktop</span>
      <span>${escapeHtml(formatShortDate(memo.updatedAt || memo.savedAt))}</span>
    </footer>`
    : ''

  const pngMeasureScript =
    renderMode === 'png'
      ? `<script>
(function(){
  function updateHeight(){
    var bodyH = document.body ? document.body.scrollHeight : 0;
    var docH = document.documentElement ? document.documentElement.scrollHeight : 0;
    var h = Math.ceil(Math.max(bodyH, docH));
    document.documentElement.setAttribute('data-render-height', String(h));
  }
  updateHeight();
  window.addEventListener('load', function(){
    if (document.fonts && document.fonts.ready) {
      document.fonts.ready.then(updateHeight, updateHeight);
    } else {
      updateHeight();
    }
  });
})();
</script>`
      : ''

  const css = buildTemplateCss(options.template, renderMode, previewFormat)

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>${escapeHtml(title)}</title>
<style>
${css}
</style>
</head>
<body>
  <article class="page">
    ${readingBarHtml}
    ${headerHtml}
    ${tocHtml}
    <main class="essay-body">
      ${bodyHtml}
    </main>
    ${footerHtml}
  </article>
  ${pngMeasureScript}
</body>
</html>`
}
