import type { SavedMemoEntry } from './types'

export type MemoRefTarget =
  | { kind: 'id'; id: string }
  | { kind: 'path'; path: string }

export interface ParsedMemoReference {
  label: string
  href: string
  target: MemoRefTarget
  start: number
  end: number
}

export interface MemoMentionTrigger {
  trigger: '[[' | '【【' | '@'
  triggerStart: number
  cursor: number
  query: string
}

export interface MemoMentionCandidate {
  memo: SavedMemoEntry
  title: string
  excerpt: string
  folder: string
  score: number
}

export interface MemoBacklinkItem {
  memo: SavedMemoEntry
  title: string
  snippet: string
  matchCount: number
}

const SAFE_MEMO_ID_RE = /^[A-Za-z0-9_.-]{1,128}$/
const MEMO_PATH_URI_RE = /^memo:\/\/path\/([^\s)]+)$/
const MEMO_ID_URI_RE = /^memo:\/\/([A-Za-z0-9_.-]{1,128})$/

export function extractMemoTitle(body: string): string {
  return body.split('\n')[0].trim().replace(/^[-*#\s]+/, '') || '无标题 Memo'
}

export function extractMemoBodyWithoutTitle(body: string): string {
  return body.split('\n').slice(1).join('\n')
}

export function buildMemoReferenceUri(memo: Pick<SavedMemoEntry, 'id' | 'path'>): string {
  const id = memo.id?.trim()
  if (id && SAFE_MEMO_ID_RE.test(id)) {
    return `memo://${id}`
  }
  return `memo://path/${encodeURIComponent(memo.path)}`
}

export function parseMemoLinkUri(href: string): MemoRefTarget | null {
  const trimmed = href.trim()
  if (!trimmed) return null
  const pathMatch = trimmed.match(MEMO_PATH_URI_RE)
  if (pathMatch) {
    try {
      const decoded = decodeURIComponent(pathMatch[1])
      return decoded ? { kind: 'path', path: decoded } : null
    } catch {
      return null
    }
  }
  const idMatch = trimmed.match(MEMO_ID_URI_RE)
  if (idMatch) {
    return { kind: 'id', id: idMatch[1] }
  }
  return null
}

export function matchesMemoTarget(
  memo: Pick<SavedMemoEntry, 'id' | 'path'>,
  target: MemoRefTarget,
): boolean {
  if (target.kind === 'id') {
    return !!memo.id && memo.id === target.id
  }
  return memo.path === target.path
}

export function resolveMemoReference(
  hrefOrTarget: string | MemoRefTarget,
  memos: readonly SavedMemoEntry[],
): SavedMemoEntry | undefined {
  const target = typeof hrefOrTarget === 'string' ? parseMemoLinkUri(hrefOrTarget) : hrefOrTarget
  if (!target) return undefined
  return memos.find((memo) => matchesMemoTarget(memo, target))
}

export function sanitizeMemoReferenceLabel(rawTitle: string): string {
  const cleaned = rawTitle
    .replace(/[\[\]\r\n]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return cleaned || '无标题 Memo'
}

export function formatMemoReferenceMarkdown(memo: Pick<SavedMemoEntry, 'id' | 'path' | 'body'>): string {
  const label = sanitizeMemoReferenceLabel(extractMemoTitle(memo.body))
  const uri = buildMemoReferenceUri(memo)
  return `[${label}](${uri})`
}

const FENCE_LINE_RE = /^\s*(`{3,}|~{3,})/
const INLINE_CODE_OR_LINK_RE = /(`[^`\n]+`)|(!\[[^\]]*\]\([^)\s]+\))|(\[([^\]]+)\]\(([^)\s]+)\))/g

/**
 * 提取正文中所有有效的 memo:// 引用，跳过围栏代码块和行内代码。
 */
export function extractMemoReferences(markdown: string): ParsedMemoReference[] {
  const results: ParsedMemoReference[] = []
  const lines = markdown.split('\n')
  let offset = 0
  let inFence = false
  let fenceChar = ''
  let fenceLen = 0

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]
    const fenceMatch = line.match(FENCE_LINE_RE)
    if (!inFence && fenceMatch) {
      inFence = true
      fenceChar = fenceMatch[1][0]
      fenceLen = fenceMatch[1].length
    } else if (inFence && fenceMatch && fenceMatch[1][0] === fenceChar && fenceMatch[1].length >= fenceLen && /^\s*(`{3,}|~{3,})\s*$/.test(line)) {
      inFence = false
    } else if (!inFence) {
      INLINE_CODE_OR_LINK_RE.lastIndex = 0
      let match: RegExpExecArray | null
      while ((match = INLINE_CODE_OR_LINK_RE.exec(line)) !== null) {
        if (match[3] !== undefined) {
          const label = match[4]
          const href = match[5]
          const target = parseMemoLinkUri(href)
          if (target) {
            results.push({
              label,
              href,
              target,
              start: offset + match.index,
              end: offset + match.index + match[0].length,
            })
          }
        }
      }
    }
    offset += line.length + 1
  }
  return results
}

/**
 * 查找光标所在位置是否落在某个 memo:// 引用链接内（用于编辑模式 Cmd/Ctrl+点击快速预览）。
 */
export function findMemoReferenceAtOffset(
  text: string,
  offset: number,
): ParsedMemoReference | null {
  const refs = extractMemoReferences(text)
  for (const ref of refs) {
    if (offset >= ref.start && offset <= ref.end) {
      return ref
    }
  }
  return null
}

function isInsideFencedCodeBlock(text: string, cursor: number): boolean {
  const before = text.slice(0, cursor)
  const lines = before.split('\n')
  let inFence = false
  let fenceChar = ''
  let fenceLen = 0
  for (let i = 0; i < lines.length - 1; i += 1) {
    const line = lines[i]
    const match = line.match(FENCE_LINE_RE)
    if (!inFence && match) {
      inFence = true
      fenceChar = match[1][0]
      fenceLen = match[1].length
    } else if (inFence && match && match[1][0] === fenceChar && match[1].length >= fenceLen && /^\s*(`{3,}|~{3,})\s*$/.test(line)) {
      inFence = false
    }
  }
  return inFence
}

function isInsideInlineCode(lineBeforeCursor: string): boolean {
  let backticks = 0
  for (let i = 0; i < lineBeforeCursor.length; i += 1) {
    if (lineBeforeCursor[i] === '`') backticks += 1
  }
  return backticks % 2 === 1
}

/**
 * 在编辑区光标位置检测 `[[`、`【【` 或 `@` 引用触发。
 */
export function detectMemoMentionTrigger(
  text: string,
  cursor: number,
): MemoMentionTrigger | null {
  if (cursor < 0 || cursor > text.length) return null
  if (isInsideFencedCodeBlock(text, cursor)) return null

  const lineStart = text.lastIndexOf('\n', Math.max(0, cursor - 1)) + 1
  const lineBefore = text.slice(lineStart, cursor)
  if (isInsideInlineCode(lineBefore)) return null

  // 优先检测显式双括号 [[ 或 【【（允许搜索词包含空格，最多回溯 60 字符）
  const bracketCandidates: Array<{ token: '[[' | '【【'; idx: number }> = []
  const asciiIdx = lineBefore.lastIndexOf('[[')
  if (asciiIdx !== -1) bracketCandidates.push({ token: '[[', idx: asciiIdx })
  const cjkIdx = lineBefore.lastIndexOf('【【')
  if (cjkIdx !== -1) bracketCandidates.push({ token: '【【', idx: cjkIdx })

  if (bracketCandidates.length > 0) {
    bracketCandidates.sort((a, b) => b.idx - a.idx)
    const latest = bracketCandidates[0]
    const after = lineBefore.slice(latest.idx + 2)
    if (
      after.length <= 60 &&
      !/[\]】\r\n()]/.test(after)
    ) {
      return {
        trigger: latest.token,
        triggerStart: lineStart + latest.idx,
        cursor,
        query: after,
      }
    }
  }

  // 检测 @ 触发（避免在邮箱或 URL 路径内误触发，且遇到空格自动收起）
  const atIdx = lineBefore.lastIndexOf('@')
  if (atIdx !== -1) {
    const charBefore = atIdx > 0 ? lineBefore[atIdx - 1] : ''
    const validBoundary = !charBefore || !/[A-Za-z0-9._:/-]/.test(charBefore)
    const after = lineBefore.slice(atIdx + 1)
    if (
      validBoundary &&
      after.length <= 40 &&
      !/[\s[\]()<>]/.test(after)
    ) {
      return {
        trigger: '@',
        triggerStart: lineStart + atIdx,
        cursor,
        query: after,
      }
    }
  }

  return null
}

/**
 * 将触发区段替换为 `[标题](memo://...)`，若光标紧跟自动补全的 `]]` 或 `】】` 也一并消费。
 */
export function applyMemoMentionReplacement(
  text: string,
  triggerStart: number,
  cursor: number,
  memo: Pick<SavedMemoEntry, 'id' | 'path' | 'body'>,
): { nextText: string; nextCursor: number } {
  const insertion = formatMemoReferenceMarkdown(memo)
  let replaceEnd = cursor
  const trailing = text.slice(cursor, cursor + 2)
  if (trailing === ']]' || trailing === '】】') {
    replaceEnd = cursor + 2
  }
  const nextText = text.slice(0, triggerStart) + insertion + text.slice(replaceEnd)
  return {
    nextText,
    nextCursor: triggerStart + insertion.length,
  }
}

function cleanExcerptText(raw: string): string {
  return raw
    .replace(/!\[([^\]]*)\]\([^)\s]+\)/g, (_, alt: string) => (alt ? `[图片:${alt}]` : '[图片]'))
    .replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, '$1')
    .replace(/[#>*`~_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function memoSortTimestamp(memo: SavedMemoEntry): number {
  const time = Date.parse(memo.updatedAt || memo.savedAt || '')
  return Number.isNaN(time) ? 0 : time
}

/**
 * 筛选并排序可供提及的候选 Memo。
 */
export function filterMentionCandidates(
  memos: readonly SavedMemoEntry[],
  query: string,
  options?: {
    excludeMemo?: Pick<SavedMemoEntry, 'id' | 'path'> | null
    excludePaths?: ReadonlySet<string>
    limit?: number
  },
): MemoMentionCandidate[] {
  const limit = options?.limit ?? 20
  const trimmed = query.trim().toLocaleLowerCase()
  const terms = trimmed ? trimmed.split(/\s+/).filter(Boolean) : []
  const excludeMemo = options?.excludeMemo
  const excludePaths = options?.excludePaths

  const candidates: MemoMentionCandidate[] = []
  for (const memo of memos) {
    if (excludeMemo && (memo.path === excludeMemo.path || (excludeMemo.id && memo.id === excludeMemo.id))) {
      continue
    }
    if (excludePaths?.has(memo.path)) continue

    const title = extractMemoTitle(memo.body)
    const bodyWithoutTitle = extractMemoBodyWithoutTitle(memo.body)
    const cleanedBody = cleanExcerptText(bodyWithoutTitle)
    const folder = memo.folder || ''
    const tagsText = (memo.tags || []).join(' ')

    const titleLower = title.toLocaleLowerCase()
    const folderLower = folder.toLocaleLowerCase()
    const tagsLower = tagsText.toLocaleLowerCase()
    const bodyLower = cleanedBody.toLocaleLowerCase()

    if (terms.length === 0) {
      candidates.push({
        memo,
        title,
        excerpt: cleanedBody.slice(0, 72),
        folder,
        score: memo.pinned ? 10 : 0,
      })
      continue
    }

    const combined = `${titleLower}\n${folderLower}\n${tagsLower}\n${bodyLower}`
    if (!terms.every((term) => combined.includes(term))) {
      continue
    }

    let score = 0
    if (titleLower === trimmed) score += 120
    else if (titleLower.startsWith(trimmed)) score += 90
    else if (titleLower.includes(trimmed)) score += 70

    for (const term of terms) {
      if (titleLower.includes(term)) score += 30
      else if (folderLower.includes(term) || tagsLower.includes(term)) score += 14
      else if (bodyLower.includes(term)) score += 8
    }

    let excerpt = cleanedBody.slice(0, 72)
    const firstBodyTerm = terms.find((term) => bodyLower.includes(term))
    if (firstBodyTerm) {
      const idx = bodyLower.indexOf(firstBodyTerm)
      if (idx >= 0) {
        const start = Math.max(0, idx - 18)
        const end = Math.min(cleanedBody.length, idx + firstBodyTerm.length + 46)
        excerpt = `${start > 0 ? '…' : ''}${cleanedBody.slice(start, end)}${end < cleanedBody.length ? '…' : ''}`
      }
    }

    candidates.push({
      memo,
      title,
      excerpt,
      folder,
      score,
    })
  }

  candidates.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score
    return memoSortTimestamp(b.memo) - memoSortTimestamp(a.memo)
  })

  return candidates.slice(0, limit)
}

/**
 * 计算引用了目标 Memo 的反向链接列表。
 */
export function findMemoBacklinks(
  targetMemo: SavedMemoEntry,
  allMemos: readonly SavedMemoEntry[],
  options?: { excludePaths?: ReadonlySet<string> },
): MemoBacklinkItem[] {
  const results: MemoBacklinkItem[] = []
  const excludePaths = options?.excludePaths

  for (const memo of allMemos) {
    if (memo.path === targetMemo.path || (targetMemo.id && memo.id === targetMemo.id)) {
      continue
    }
    if (excludePaths?.has(memo.path)) continue

    const refs = extractMemoReferences(memo.body)
    const matching = refs.filter((ref) => matchesMemoTarget(targetMemo, ref.target))
    if (matching.length === 0) continue

    const first = matching[0]
    const lineStart = memo.body.lastIndexOf('\n', Math.max(0, first.start - 1)) + 1
    const rawLineEnd = memo.body.indexOf('\n', first.end)
    const lineEnd = rawLineEnd === -1 ? memo.body.length : rawLineEnd
    const rawLine = memo.body.slice(lineStart, lineEnd)
    const snippet = rawLine
      .replace(/\[([^\]]+)\]\(memo:\/\/[^)\s]+\)/g, '「$1」')
      .replace(/!\[([^\]]*)\]\([^)\s]+\)/g, (_, alt: string) => (alt ? `[图片:${alt}]` : '[图片]'))
      .replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, '$1')
      .replace(/^\s*[-*+>#]+\s*/, '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 96)

    results.push({
      memo,
      title: extractMemoTitle(memo.body),
      snippet: snippet || cleanExcerptText(extractMemoBodyWithoutTitle(memo.body)).slice(0, 96),
      matchCount: matching.length,
    })
  }

  results.sort((a, b) => memoSortTimestamp(b.memo) - memoSortTimestamp(a.memo))
  return results
}
