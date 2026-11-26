import { invoke } from '@tauri-apps/api/core'
import { usesNativeRecordStore } from './storage-adapter'

export const RETURN_SOURCES = { self: '自己', recall: '事后回想', gpt: 'GPT', friend: '朋友', reading: '阅读', other: '其他' } as const
export const RETURN_CLOSENESS = { close: '很像', some: '有一点像', unknown: '还不知道', not: '不太像', changed: '已经不像了' } as const
export type ReturnSource = keyof typeof RETURN_SOURCES
export type ReturnCloseness = keyof typeof RETURN_CLOSENESS
export interface ReturnWording { id: string; text: string; createdAt: string; parentId: string }
export interface ReturnReview { id: string; wordingId: string; closeness: ReturnCloseness; createdAt: string }
export interface ReturnEntry {
  id: string
  text: string
  source: ReturnSource
  createdAt: string
  wordings: ReturnWording[]
  reviews: ReturnReview[]
  claimedIds: string[]
  revisit: boolean
}
interface ReturnView { schemaVersion: 1; sequence: number; entries: ReturnEntry[] }
interface ReturnCommit { committed: boolean; view: ReturnView }
export const RETURN_STORAGE_KEY = 'memos_return_preview_v1'
export const RETURN_CHANGED_EVENT = 'memos_return_changed'
const REVISION_KEY = 'memos_return_revision'
const emptyView = (): ReturnView => ({ schemaVersion: 1, sequence: 0, entries: [] })
let operations: Promise<unknown> = Promise.resolve()

function parseView(input: unknown): ReturnView {
  const fail = (): never => { throw new Error('Return 本地记录格式损坏，请保留原文件后检查') }
  if (!input || typeof input !== 'object') return fail()
  const view = input as ReturnView
  if (view.schemaVersion !== 1 || !Number.isSafeInteger(view.sequence) || view.sequence < 0 || !Array.isArray(view.entries)) return fail()
  const ids = new Set<string>()
  const validText = (text: unknown) => typeof text === 'string' && !!text.trim() && text.length <= 20000
  const validDate = (date: unknown) => typeof date === 'string' && Number.isFinite(Date.parse(date))
  for (const entry of view.entries) {
    if (!entry || typeof entry.id !== 'string' || !entry.id || ids.has(entry.id) || !validText(entry.text)
      || !Object.prototype.hasOwnProperty.call(RETURN_SOURCES, entry.source) || !validDate(entry.createdAt)
      || !Array.isArray(entry.wordings) || !Array.isArray(entry.reviews) || !Array.isArray(entry.claimedIds)
      || typeof entry.revisit !== 'boolean') return fail()
    ids.add(entry.id)
    const wordingIds = new Set(['original'])
    for (const wording of entry.wordings) {
      if (!wording || typeof wording.id !== 'string' || !wording.id || wordingIds.has(wording.id)
        || !validText(wording.text) || !validDate(wording.createdAt) || !wordingIds.has(wording.parentId)) return fail()
      wordingIds.add(wording.id)
    }
    const reviewIds = new Set<string>()
    for (const review of entry.reviews) {
      if (!review || typeof review.id !== 'string' || !review.id || reviewIds.has(review.id)
        || !wordingIds.has(review.wordingId) || !Object.prototype.hasOwnProperty.call(RETURN_CLOSENESS, review.closeness) || !validDate(review.createdAt)) return fail()
      reviewIds.add(review.id)
    }
    if (new Set(entry.claimedIds).size !== entry.claimedIds.length || entry.claimedIds.some((id) => !wordingIds.has(id))) return fail()
  }
  return view
}

async function readView(): Promise<ReturnView> {
  if (usesNativeRecordStore()) return parseView(await invoke('read_return_store'))
  const raw = localStorage.getItem(RETURN_STORAGE_KEY)
  if (raw === null) return emptyView()
  try { return parseView(JSON.parse(raw)) } catch { throw new Error('Return 本地记录格式损坏，请保留原数据后检查') }
}

function notifyChanged() {
  window.dispatchEvent(new Event(RETURN_CHANGED_EVENT))
  try { localStorage.setItem(REVISION_KEY, crypto.randomUUID()) } catch { /* Native journal is already committed. */ }
}

function mutateEntry(id: string, mutate: (current: ReturnEntry | undefined) => ReturnEntry): Promise<ReturnEntry> {
  const work = async () => {
    let view = await readView()
    for (let attempt = 0; attempt < 8; attempt++) {
      const entry = mutate(view.entries.find((item) => item.id === id))
      parseView({ ...view, entries: [...view.entries.filter((item) => item.id !== id), entry] })
      if (usesNativeRecordStore()) {
        const response = await invoke<ReturnCommit>('commit_return_entry', { expectedSequence: view.sequence, entry })
        view = parseView(response.view)
        if (!response.committed) continue
      } else {
        const next: ReturnView = { ...view, sequence: view.sequence + 1, entries: [...view.entries.filter((item) => item.id !== id), entry] }
        localStorage.setItem(RETURN_STORAGE_KEY, JSON.stringify(next))
      }
      notifyChanged()
      return entry
    }
    throw new Error('Return 正在被其他窗口修改，请稍后重试')
  }
  const lockedWork = async (): Promise<ReturnEntry> => {
    if (!usesNativeRecordStore() && navigator.locks) return await navigator.locks.request(RETURN_STORAGE_KEY, work)
    return work()
  }
  const result = operations.then(lockedWork)
  operations = result.catch(() => undefined)
  return result
}

export async function getReturnEntries(): Promise<ReturnEntry[]> {
  return (await readView()).entries.sort((a, b) => b.createdAt.localeCompare(a.createdAt))
}

export function makeReturnEntry(text: string, source: ReturnSource = 'self'): ReturnEntry {
  if (!text.trim()) throw new Error('先留下一句话就好')
  return { id: crypto.randomUUID(), text: text.trim(), source, createdAt: new Date().toISOString(), wordings: [], reviews: [], claimedIds: [], revisit: false }
}

export function saveReturnEntry(entry: ReturnEntry): Promise<ReturnEntry> {
  return mutateEntry(entry.id, (current) => {
    if (current && (current.text !== entry.text || current.source !== entry.source || current.createdAt !== entry.createdAt)) {
      throw new Error('这条 Return 的原句已经存在，请重新留下')
    }
    return current ?? entry
  })
}

function requireEntry(entry: ReturnEntry | undefined): ReturnEntry {
  if (!entry) throw new Error('这条 Return 已无法找到，请重新打开')
  return entry
}

export function getReturnWordings(entry: ReturnEntry) {
  return [{ id: 'original', text: entry.text, createdAt: entry.createdAt, parentId: '', original: true },
    ...entry.wordings.map((wording) => ({ ...wording, original: false }))]
}

export function appendReturnWording(entryId: string, text: string, parentId: string): Promise<ReturnEntry> {
  const wording: ReturnWording = { id: crypto.randomUUID(), text: text.trim(), createdAt: new Date().toISOString(), parentId }
  return mutateEntry(entryId, (current) => {
    const entry = requireEntry(current)
    return { ...entry, wordings: [...entry.wordings, wording] }
  })
}

export function reviewReturnWording(entryId: string, wordingId: string, closeness: ReturnCloseness): Promise<ReturnEntry> {
  const review: ReturnReview = { id: crypto.randomUUID(), wordingId, closeness, createdAt: new Date().toISOString() }
  return mutateEntry(entryId, (current) => {
    const entry = requireEntry(current)
    return { ...entry, reviews: [...entry.reviews, review] }
  })
}

export function setReturnClaim(entryId: string, wordingId: string, claimed: boolean): Promise<ReturnEntry> {
  return mutateEntry(entryId, (current) => {
    const entry = requireEntry(current)
    const claimedIds = entry.claimedIds.filter((id) => id !== wordingId)
    if (claimed) claimedIds.push(wordingId)
    return { ...entry, claimedIds }
  })
}

export function setReturnRevisit(entryId: string, revisit: boolean): Promise<ReturnEntry> {
  return mutateEntry(entryId, (current) => ({ ...requireEntry(current), revisit }))
}
