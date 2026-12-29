import {
  CALLOUT_LABELS,
  parseInlineMarkdown,
  parseMarkdownBlocks,
  tokenizeCode,
  type MarkdownBlock,
  type MarkdownInlineToken,
} from '../shared/markdown-render'
import { parseMemoLinkUri } from '../shared/memo-references'
import themeCss from '../styles/theme.css?raw'
import memoCss from '../styles/main-interface.css?raw'

const readerCss = `
  :root { color-scheme: light; background: var(--card); }
  :root[data-theme="dark"] { color-scheme: dark; }
  body { font-size: 17px; }
  main { max-width: 980px; margin: 0 auto; padding: 24px clamp(16px, 6vw, 64px) 32px; }
  main > :first-child { margin-top: 0; }
  .memo-md-task-item { display: list-item; }
  .memo-md-task-checkbox { margin-right: 7px; color: var(--ring); }
`

function escapeHtml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

function markdownBody(markdown: string): string {
  const normalized = markdown.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n')
  if (!/^---[ \t]*\n[\w-]+:[ \t]/.test(normalized)) return normalized
  const delimiter = /^---[ \t]*$/gm
  delimiter.lastIndex = normalized.indexOf('\n') + 1
  const end = delimiter.exec(normalized)
  return end ? normalized.slice(delimiter.lastIndex + 1) : normalized
}

function renderInlineTokens(tokens: MarkdownInlineToken[]): string {
  return tokens.map((token) => {
    switch (token.type) {
      case 'text': return escapeHtml(token.text)
      case 'br': return '<br>'
      case 'code': return `<code class="memo-md-inline-code">${escapeHtml(token.code)}</code>`
      case 'bold': return `<strong>${renderInlineTokens(token.children)}</strong>`
      case 'italic': return `<em>${renderInlineTokens(token.children)}</em>`
      case 'bold-italic': return `<strong><em>${renderInlineTokens(token.children)}</em></strong>`
      case 'del': return `<del>${renderInlineTokens(token.children)}</del>`
      case 'mark': return `<mark class="memo-md-mark">${renderInlineTokens(token.children)}</mark>`
      case 'image': return `<span class="memo-md-image-placeholder">图片：${escapeHtml(token.alt || '未命名')}</span>`
      case 'link': {
        const label = escapeHtml(token.label)
        if (parseMemoLinkUri(token.href)) return `<span class="memo-md-ref-link">${label}</span>`
        if (!/^(https?:\/\/|mailto:|#)/i.test(token.href)) return label
        return `<a class="memo-md-link" href="${escapeHtml(token.href)}" rel="noreferrer">${label}</a>`
      }
    }
  }).join('')
}

function renderInline(text: string): string {
  return renderInlineTokens(parseInlineMarkdown(text))
}

function renderBlock(block: MarkdownBlock): string {
  switch (block.type) {
    case 'heading':
      return `<h${block.level} class="memo-md-heading is-h${block.level}">${renderInline(block.text)}</h${block.level}>`
    case 'paragraph':
      return `<p class="memo-md-paragraph">${block.text.split('\n').map(renderInline).join('<br>')}</p>`
    case 'hr': return '<hr class="memo-md-hr">'
    case 'code': {
      const header = block.language
        ? `<div class="memo-md-code-header"><span class="memo-md-code-lang">${escapeHtml(block.language)}</span></div>`
        : ''
      const code = tokenizeCode(block.code).map(({ type, value }) =>
        `<span class="memo-tok-${type}">${escapeHtml(value)}</span>`,
      ).join('')
      return `<div class="memo-md-code-block">${header}<pre><code>${code}</code></pre></div>`
    }
    case 'blockquote': {
      const title = block.callout ? `<div class="memo-md-callout-title">${CALLOUT_LABELS[block.callout]}</div>` : ''
      return `<blockquote class="memo-md-blockquote">${title}${block.blocks.map(renderBlock).join('')}</blockquote>`
    }
    case 'list': {
      const tag = block.ordered ? 'ol' : 'ul'
      const attributes = block.ordered ? ` start="${block.start}" type="${block.listType ?? '1'}"` : ''
      const items = block.items.map((item) => {
        const content = renderInline(item.text) + (item.children?.map(renderBlock).join('') ?? '')
        if (item.checked === undefined) return `<li>${content}</li>`
        const state = item.checked ? '已完成' : '未完成'
        const mark = item.checked ? '☑' : '☐'
        return `<li class="memo-md-task-item"><span class="memo-md-task-checkbox" role="img" aria-label="${state}">${mark}</span>${content}</li>`
      }).join('')
      return `<${tag} class="memo-md-list"${attributes}>${items}</${tag}>`
    }
    case 'table': {
      const row = (cells: string[], tag: 'th' | 'td') => `<tr>${block.headers.map((_, index) => {
        const align = block.aligns[index]
        return `<${tag}${align ? ` style="text-align:${align}"` : ''}>${renderInline(cells[index] ?? '')}</${tag}>`
      }).join('')}</tr>`
      return `<div class="memo-md-table-container"><div class="memo-md-table-wrap"><table class="memo-md-table"><thead>${row(block.headers, 'th')}</thead><tbody>${block.rows.map((cells) => row(cells, 'td')).join('')}</tbody></table></div></div>`
    }
  }
}

export function renderMarkdownPreviewBody(markdown: string): string {
  return parseMarkdownBlocks(markdownBody(markdown)).map(renderBlock).join('') || '<p class="memo-md-empty">暂无正文内容</p>'
}

export function renderMarkdownPreview(markdown: string, isDark: boolean): string {
  const content = renderMarkdownPreviewBody(markdown)
  return `<!doctype html>
<html lang="zh-CN" data-theme="${isDark ? 'dark' : 'light'}">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<style>${themeCss}\n${memoCss}\n${readerCss}</style>
<main class="main-markdown-preview">${content}</main>
</html>`
}
