import type { MemoData } from './types'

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
