import type { PlanItem } from '../shared/types'
import { parseSyncChange } from '../shared/sync-journal'
import { extractFirstSourceUrl } from '../shared/plan-links'
export { extractFirstSourceUrl, normalizeSourceUrl, sourceUrlHost } from '../shared/plan-links'

export const MOBILE_DRAFTS_KEY = 'memos_mobile_plan_drafts_v1'
export interface SharedPlanText { id: string; text: string; title?: string }
export interface PlanDraft { item: PlanItem; base: PlanItem | null; shareId?: string }

export function newPlanDraft(shared?: SharedPlanText): PlanDraft {
  const now = new Date().toISOString()
  const text = shared?.text.trim() || ''
  const extracted = extractFirstSourceUrl(text)
  const sourceUrl = extracted?.normalizedUrl
  const remaining = extracted ? text.replace(extracted.rawUrl, '').trim() : text
  const title = shared ? shared.title?.trim() || remaining.split('\n').find((line) => line.trim())?.trim() || '记下一件心动的事' : ''
  return { base: null, ...(shared ? { shareId: shared.id } : {}), item: {
    id: shared?.id || crypto.randomUUID(), title, note: shared ? text : '', sourceUrl, companion: 'undecided',
    completed: false, reflection: '', photoIds: [], tagIds: [], createdAt: now, updatedAt: now,
  } }
}

function validateDraft(draft: PlanDraft): void {
  if (!draft?.item || draft.base !== null && draft.base?.id !== draft.item.id
    || draft.shareId !== undefined && typeof draft.shareId !== 'string') throw new Error('心动草稿格式无效，请保留本机数据后重试')
  for (const item of [draft.item, draft.base].filter((value): value is PlanItem => value !== null)) {
    parseSyncChange({ version: 1, changeId: 'draft', deviceId: 'draft', sequence: 1, kind: 'plan',
      recordId: item.id, parents: [], operation: 'put', value: item })
  }
}

export function readPlanDrafts(): PlanDraft[] {
  const raw = localStorage.getItem(MOBILE_DRAFTS_KEY)
  if (!raw) return []
  let drafts: PlanDraft[]
  try { drafts = JSON.parse(raw) } catch { throw new Error('心动草稿读取失败，请保留本机数据后重试') }
  if (!Array.isArray(drafts)) throw new Error('心动草稿格式无效')
  drafts.forEach(validateDraft)
  if (new Set(drafts.map((draft) => draft.item.id)).size !== drafts.length) throw new Error('心动草稿 ID 重复')
  return drafts
}

export function storePlanDraft(draft: PlanDraft): void {
  validateDraft(draft)
  const drafts = readPlanDrafts()
  localStorage.setItem(MOBILE_DRAFTS_KEY, JSON.stringify([draft, ...drafts.filter((entry) => entry.item.id !== draft.item.id)]))
}

export function removePlanDraft(id: string): void {
  localStorage.setItem(MOBILE_DRAFTS_KEY, JSON.stringify(readPlanDrafts().filter((draft) => draft.item.id !== id)))
}

export function localDateKey(): string {
  const date = new Date()
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
}

export function shortDate(value?: string): string {
  if (!value) return '未安排'
  const [, month, day] = value.split('-')
  return `${Number(month)}月${Number(day)}日`
}
