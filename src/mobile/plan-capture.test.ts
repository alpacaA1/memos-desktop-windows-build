import { beforeEach, describe, expect, it } from 'vitest'
import { newPlanDraft, normalizeSourceUrl, readPlanDrafts, removePlanDraft, storePlanDraft, MOBILE_DRAFTS_KEY } from './plan-capture'
import { deletePlanItemIfCurrent, getPlanItems, samePlanSnapshot, savePlanItemIfCurrent } from '../shared/settings'

beforeEach(() => { localStorage.clear(); Reflect.deleteProperty(window, '__TAURI_INTERNALS__') })

describe('Plan mobile capture', () => {
  it('keeps the original share text and extracts a safe source URL without requiring classification', () => {
    const text = '周末去看看这家店\nhttps://example.com/place?id=8。'
    const draft = newPlanDraft({ id: 'share-1', text })
    expect(draft.item).toMatchObject({ title: '周末去看看这家店', note: text, sourceUrl: 'https://example.com/place?id=8', tagIds: [], companion: 'undecided', completed: false })
    expect(draft.shareId).toBe('share-1')
    expect(newPlanDraft({ id: 'share-1', text }).item.id).toBe(draft.item.id)
    expect(draft.item.plannedDate).toBeUndefined()
  })
  it('persists several independent drafts and only removes the completed draft', () => {
    const first = newPlanDraft(); first.item.title = '咖啡'
    const second = newPlanDraft(); second.item.title = '看日落'
    storePlanDraft(first); storePlanDraft(second)
    first.item.note = '朋友推荐'; storePlanDraft(first)
    expect(readPlanDrafts()).toHaveLength(2)
    removePlanDraft(second.item.id)
    expect(readPlanDrafts()).toEqual([first])
  })
  it('reports damaged drafts without overwriting the stored bytes', () => {
    localStorage.setItem(MOBILE_DRAFTS_KEY, '{broken')
    expect(readPlanDrafts).toThrow('草稿读取失败')
    expect(() => storePlanDraft(newPlanDraft())).toThrow()
    expect(localStorage.getItem(MOBILE_DRAFTS_KEY)).toBe('{broken')
  })
  it('only opens public http/https links and rejects embedded credentials or executable schemes', () => {
    expect(normalizeSourceUrl(' https://example.com/攻略 ')).toBe('https://example.com/%E6%94%BB%E7%95%A5')
    expect(normalizeSourceUrl('')).toBeUndefined()
    for (const url of ['javascript:alert(1)', 'file:///etc/passwd', 'intent://foo', 'https://user:secret@example.com', 'not a link']) {
      expect(() => normalizeSourceUrl(url)).toThrow('来源链接')
    }
  })
  it('preserves newer data when a stale editor saves or deletes, keeping source URLs through normal edits', async () => {
    const draft = newPlanDraft(); draft.item.title = '咖啡'; draft.item.sourceUrl = 'https://example.com/'
    const saved = await savePlanItemIfCurrent(null, draft.item)
    const latest = await savePlanItemIfCurrent(saved, { ...saved, note: '电脑刚补的备注' })
    await expect(savePlanItemIfCurrent(saved, { ...saved, title: '旧草稿' })).rejects.toThrow('其他地方修改')
    await expect(deletePlanItemIfCurrent(saved)).rejects.toThrow('其他地方修改')
    await expect(savePlanItemIfCurrent(null, draft.item)).rejects.toThrow('其他地方修改')
    expect(await getPlanItems()).toEqual([latest])
    expect(latest.sourceUrl).toBe('https://example.com/')
  })
  it('treats native field ordering and absent optional fields as the same viewed snapshot', () => {
    const item = newPlanDraft().item
    const reordered = Object.fromEntries(Object.entries(item).reverse()) as typeof item
    expect(samePlanSnapshot(item, { ...reordered, sourceUrl: undefined })).toBe(true)
  })
})
