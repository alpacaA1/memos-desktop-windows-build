import type { MemoData, SavedMemoEntry } from './types'

/**
 * 生成 Memo 文件名
 * 格式：YYYY-MM-DD-HHmmss.md
 */
export function generateMemoFilename(date: Date = new Date()): string {
  const yyyy = date.getFullYear()
  const MM = String(date.getMonth() + 1).padStart(2, '0')
  const dd = String(date.getDate()).padStart(2, '0')
  const HH = String(date.getHours()).padStart(2, '0')
  const mm = String(date.getMinutes()).padStart(2, '0')
  const ss = String(date.getSeconds()).padStart(2, '0')
  return `${yyyy}-${MM}-${dd}-${HH}${mm}${ss}.md`
}

/**
 * 格式化 ISO 日期字符串（带时区偏移）
 */
export function formatISODate(date: Date = new Date()): string {
  const offset = -date.getTimezoneOffset()
  const sign = offset >= 0 ? '+' : '-'
  const absOffset = Math.abs(offset)
  const offsetHH = String(Math.floor(absOffset / 60)).padStart(2, '0')
  const offsetMM = String(absOffset % 60).padStart(2, '0')

  const yyyy = date.getFullYear()
  const MM = String(date.getMonth() + 1).padStart(2, '0')
  const dd = String(date.getDate()).padStart(2, '0')
  const HH = String(date.getHours()).padStart(2, '0')
  const mm = String(date.getMinutes()).padStart(2, '0')
  const ss = String(date.getSeconds()).padStart(2, '0')

  return `${yyyy}-${MM}-${dd}T${HH}:${mm}:${ss}${sign}${offsetHH}:${offsetMM}`
}

/**
 * 格式化 tags 为 YAML 数组表示
 */
function formatTags(tags: string[]): string {
  if (tags.length === 0) return '[]'
  return `[${tags.map((t) => t.trim()).filter(Boolean).join(', ')}]`
}

const MEMO_PHOTO_URI_REGEX = /memo-photo:\/\/([A-Za-z0-9_-]{1,128})/g

/**
 * 从 Memo 正文中提取引用的本地原图 ID（去重且保持出现顺序）
 */
export function extractMemoPhotoIds(body: string): string[] {
  const seen = new Set<string>()
  MEMO_PHOTO_URI_REGEX.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = MEMO_PHOTO_URI_REGEX.exec(body)) !== null) {
    seen.add(match[1])
  }
  return [...seen]
}

/**
 * 合并 Memo 原图 ID 列表（过滤非法 ID，为空时返回 undefined）
 */
export function mergeMemoPhotoIds(...lists: Array<readonly string[] | undefined>): string[] | undefined {
  const seen = new Set<string>()
  for (const list of lists) {
    if (!list) continue
    for (const id of list) {
      if (typeof id === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(id)) {
        seen.add(id)
      }
    }
  }
  return seen.size > 0 ? [...seen] : undefined
}

/**
 * 将 MemoData 格式化为带 frontmatter 的 Markdown 文件内容
 *
 * 输出格式：
 * ```
 * ---
 * date: 2026-06-30T14:20:00+08:00
 * tags: [idea, note]
 * sourceTitle: Example Page
 * sourceUrl: https://example.com
 * ---
 *
 * Memo body text.
 * ```
 */
export function formatMemo(data: MemoData, date: Date = new Date()): string {
  const lines: string[] = ['---']
  lines.push(`date: ${formatISODate(date)}`)
  lines.push(`tags: ${formatTags(data.tags)}`)
  if (data.folder?.trim()) {
    lines.push(`folder: "${data.folder.trim().replace(/"/g, '\\"')}"`)
  }
  if (data.pinned) {
    lines.push('pinned: true')
  }
  if (data.photoIds?.length) {
    lines.push(`photos: ${formatTags(data.photoIds)}`)
  }

  if (data.sourceTitle) {
    lines.push(`sourceTitle: "${data.sourceTitle.replace(/"/g, '\\"')}"`)
  }
  if (data.sourceUrl) {
    lines.push(`sourceUrl: ${data.sourceUrl}`)
  }

  lines.push('---')
  lines.push('')
  lines.push(data.body)
  lines.push('')

  return lines.join('\n')
}

/**
 * 生成 Git commit 消息
 */
export function generateCommitMessage(data: MemoData): string {
  const preview = data.body.slice(0, 50).replace(/\n/g, ' ')
  const suffix = data.body.length > 50 ? '…' : ''
  return `memo: ${preview}${suffix}`
}

const WINDOWS_RESERVED_NAME_REGEX = /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(\.|$)/i

/**
 * 清理单个导出文件名或目录段，确保跨平台安全且不触发保留名
 */
export function sanitizeExportSegment(raw: string, fallback = '无标题', maxLength = 80): string {
  const cleaned = raw
    .replace(/[\x00-\x1f\x7f/\\?%*:|"<>]+/g, '-')
    .replace(/\s+/g, ' ')
    .replace(/-{2,}/g, '-')
    .trim()
    .replace(/^\.+|\.+$/g, '')
    .trim()

  const truncated = [...cleaned]
    .slice(0, maxLength)
    .join('')
    .trim()
    .replace(/\.+$/g, '')
    .trim()

  if (!truncated || truncated === '.' || truncated === '..') {
    return fallback
  }
  return WINDOWS_RESERVED_NAME_REGEX.test(truncated) ? `${truncated}_` : truncated
}

function memoExportTitle(body: string): string {
  const firstLine = (body || '').split('\n')[0] || ''
  return firstLine.trim().replace(/^[-*#\s]+/, '').trim()
}

export interface MemoExportFile {
  filename: string
  content: string
}

/**
 * 将 Memo 列表转换为按「子文件夹/标题.md」组织的导出清单（自动去重并防目录冲突）
 */
export function buildMemoExportFiles(memos: ReadonlyArray<SavedMemoEntry>): MemoExportFile[] {
  const usedPaths = new Set<string>()
  const usedDirs = new Set<string>()

  // 预收集所有目录前缀，防止根目录某条 Memo 标题恰好与目录名同名（例如目录叫 foo.md）
  const prepared = memos.map((memo) => {
    const rawFolder = (memo.folder || '').trim()
    const folderSegments = rawFolder
      ? rawFolder
          .split('/')
          .map((seg) => seg.trim())
          .filter(Boolean)
          .slice(0, 15)
          .map((seg) => sanitizeExportSegment(seg, '未分类', 64))
      : []
    for (let depth = 1; depth <= folderSegments.length; depth++) {
      usedDirs.add(folderSegments.slice(0, depth).join('/').toLowerCase())
    }
    const titleStem = sanitizeExportSegment(memoExportTitle(memo.body), '无标题', 80)
    return { memo, folderSegments, titleStem }
  })

  return prepared.map(({ memo, folderSegments, titleStem }) => {
    const prefix = folderSegments.length ? `${folderSegments.join('/')}/` : ''
    let candidate = `${prefix}${titleStem}.md`
    let suffix = 2
    while (usedPaths.has(candidate.toLowerCase()) || usedDirs.has(candidate.toLowerCase())) {
      candidate = `${prefix}${titleStem}-${suffix++}.md`
    }
    usedPaths.add(candidate.toLowerCase())
    return {
      filename: candidate,
      content: formatMemo(memo, new Date(memo.savedAt)),
    }
  })
}
