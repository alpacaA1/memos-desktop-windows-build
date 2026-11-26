import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest'
import { MobilePlanApp } from './MobilePlanApp'
import { getPlanItems, getSavedMemos } from '../shared/settings'
import { newPlanDraft, readPlanDrafts, storePlanDraft } from './plan-capture'

const platform = vi.hoisted(() => ({ read: vi.fn(), acknowledge: vi.fn(), open: vi.fn(), history: vi.fn(), syncBars: vi.fn() }))
vi.mock('./platform', () => ({ readSharedPlan: platform.read, acknowledgeSharedPlan: platform.acknowledge, openSourceLink: platform.open, syncAndroidSystemBarTheme: platform.syncBars }))
vi.mock('../shared/local-record-store', async (original) => ({ ...await original<typeof import('../shared/local-record-store')>(), getRecordHistory: platform.history }))
let container: HTMLDivElement
let root: Root
async function render() { await act(async () => root.render(<MobilePlanApp />)) }
async function click(label: string) {
  const button = [...container.querySelectorAll('button')].find((entry) => entry.getAttribute('aria-label') === label || entry.textContent?.trim() === label)
  expect(button, label).toBeTruthy()
  await act(async () => button!.click())
}
async function type(label: string, value: string) {
  const input = container.querySelector(`[aria-label="${label}"]`) as HTMLInputElement | HTMLTextAreaElement
  expect(input).toBeTruthy()
  const prototype = input instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
  await act(async () => { Object.getOwnPropertyDescriptor(prototype, 'value')!.set!.call(input, value); input.dispatchEvent(new Event('input', { bubbles: true })) })
}
async function submit() { await act(async () => { container.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })) }) }

beforeEach(() => {
  localStorage.clear(); Reflect.deleteProperty(window, '__TAURI_INTERNALS__')
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  platform.read.mockReset().mockResolvedValue(null); platform.acknowledge.mockReset().mockResolvedValue(undefined); platform.open.mockReset()
  platform.history.mockReset().mockResolvedValue([])
  container = document.createElement('div'); document.body.append(container); root = createRoot(container)
})
afterEach(async () => { await act(async () => root.unmount()); container.remove(); vi.restoreAllMocks() })

describe('mobile Plan app', () => {
  it('defaults to the Memo tab on launch with bottom 3-tab navigation', async () => {
    await render()
    const memoTab = container.querySelector('.mobile-bottom-nav [aria-label="Memo"]')
    const planTab = container.querySelector('.mobile-bottom-nav [aria-label="Plan"]')
    const searchTab = container.querySelector('.mobile-bottom-nav [aria-label="搜索"]')
    expect(memoTab?.getAttribute('aria-selected')).toBe('true')
    expect(planTab?.getAttribute('aria-selected')).toBe('false')
    expect(searchTab?.getAttribute('aria-selected')).toBe('false')
    expect(container.querySelector('[aria-label="记 Memo"]')).not.toBeNull()
  })
  it('captures one sentence with optional metadata collapsed and no screenshot requirement', async () => {
    await render(); await click('Plan'); await click('记心动'); await type('想做什么', '找个晴天看日落')
    expect((container.querySelector('.mobile-optional') as HTMLDetailsElement).open).toBe(false)
    expect(container.querySelector('input[type="file"]')).toBeNull()
    await submit()
    expect((await getPlanItems())[0]).toMatchObject({ title: '找个晴天看日落', tagIds: [], completed: false })
    expect(readPlanDrafts()).toEqual([])
    expect(container.querySelector('.mobile-detail h1')?.textContent).toBe('找个晴天看日落')
  })
  it('restores a draft after returning to the list and remounting the application', async () => {
    await render(); await click('Plan'); await click('记心动'); await type('想做什么', '去试试咖啡'); await type('想法与备注', '朋友推荐')
    await act(async () => { window.dispatchEvent(new PopStateEvent('popstate', { state: { mobilePlan: { page: 'list' } } })) })
    expect(container.textContent).not.toContain('继续草稿')
    await act(async () => root.unmount()); root = createRoot(container); await render()
    await click('Plan'); await click('记心动')
    expect((container.querySelector('[aria-label="想法与备注"]') as HTMLTextAreaElement).value).toBe('朋友推荐')
  })
  it('keeps a stale draft when another device updates the selected Plan', async () => {
    const draft = newPlanDraft(); draft.item.title = '原心动'
    localStorage.setItem('memos_plan_items', JSON.stringify([draft.item]))
    await render(); await click('Plan'); await click('原心动'); await click('编辑这条记录'); await type('想法与备注', '手机草稿')
    localStorage.setItem('memos_plan_items', JSON.stringify([{ ...draft.item, note: '电脑新备注' }]))
    await submit()
    expect(container.textContent).toContain('已在其他地方修改')
    expect((container.querySelector('[aria-label="想法与备注"]') as HTMLTextAreaElement).value).toBe('手机草稿')
    expect((await getPlanItems())[0].note).toBe('电脑新备注')
    expect(readPlanDrafts()[0].item.note).toBe('手机草稿')
  })
  it('imports a text share into a reviewable draft and acknowledges only after saving', async () => {
    platform.read.mockResolvedValue({ id: 'share-test', title: '想去看展', text: '展览详情 https://example.com/exhibition' })
    await render()
    expect((container.querySelector('[aria-label="想做什么"]') as HTMLInputElement).value).toBe('想去看展')
    expect(platform.acknowledge).not.toHaveBeenCalled()
    await submit()
    expect(platform.acknowledge).toHaveBeenCalledWith('share-test')
    expect((await getPlanItems())[0]).toMatchObject({ title: '想去看展', sourceUrl: 'https://example.com/exhibition', note: '展览详情 https://example.com/exhibition' })
  })
  it('rejects unsafe source links while retaining the editor content', async () => {
    await render(); await click('Plan'); await click('记心动'); await type('想做什么', '看日落'); await click('添加来源链接'); await type('来源链接', 'javascript:alert(1)'); await submit()
    expect(container.textContent).toContain('http 或 https')
    expect(await getPlanItems()).toEqual([])
    expect(readPlanDrafts()[0].item.title).toBe('看日落')
  })
  it('leaves a shared draft after Back without a list banner and offers an explicit discard action', async () => {
    platform.read.mockResolvedValue({ id: 'shared-back', text: '朋友提到的地方' })
    await render()
    await act(async () => { window.dispatchEvent(new PopStateEvent('popstate', { state: { mobilePlan: { page: 'list' } } })) })
    expect(container.querySelector('.mobile-home')).not.toBeNull()
    expect(container.textContent).not.toContain('继续草稿')
    await click('Plan'); await click('记心动'); await click('丢弃这份草稿')
    platform.read.mockResolvedValue(null)
    await click('确认丢弃')
    expect(platform.acknowledge).toHaveBeenCalledWith('shared-back')
    expect(readPlanDrafts()).toEqual([])
    expect(await getPlanItems()).toEqual([])
  })
  it('acknowledges an already committed share after restart without overwriting its newer content', async () => {
    const shared = { id: 'shared-restart', text: '原来的分享' }
    const oldDraft = newPlanDraft(shared)
    storePlanDraft(oldDraft)
    localStorage.setItem('memos_plan_items', JSON.stringify([{ ...oldDraft.item, note: '电脑之后修改的内容' }]))
    platform.read.mockResolvedValueOnce(shared).mockResolvedValue(null)
    await render()
    expect(platform.acknowledge).toHaveBeenCalledWith(shared.id)
    expect((await getPlanItems())).toHaveLength(1)
    expect((await getPlanItems())[0].note).toBe('电脑之后修改的内容')
    expect(readPlanDrafts()).toHaveLength(1)
  })
  it('preserves later unsaved edits when acknowledging an already committed share', async () => {
    const shared = { id: 'share-with-later-edits', text: '原分享' }
    const original = newPlanDraft(shared)
    localStorage.setItem('memos_plan_items', JSON.stringify([original.item]))
    storePlanDraft({ ...original, base: original.item, item: { ...original.item, note: '确认失败后又写的草稿' } })
    platform.read.mockResolvedValueOnce(shared).mockResolvedValue(null)
    await render()
    expect(platform.acknowledge).toHaveBeenCalledWith(shared.id)
    expect(readPlanDrafts()[0].item.note).toBe('确认失败后又写的草稿')
  })
  it('does not recreate a previously collected share after its record was deleted', async () => {
    const shared = { id: 'share-already-deleted', text: '已删除的分享' }
    platform.read.mockResolvedValueOnce(shared).mockResolvedValue(null)
    platform.history.mockResolvedValue([{ kind: 'plan', recordId: shared.id, deleted: true }])
    await render()
    expect(platform.acknowledge).toHaveBeenCalledWith(shared.id)
    expect(await getPlanItems()).toEqual([])
    expect(readPlanDrafts()).toEqual([])
    expect(container.textContent).toContain('记录已被删除')
  })
  it('blocks system Back when the latest draft cannot be persisted and retries without losing input', async () => {
    await render(); await click('Plan'); await click('记心动'); await type('想做什么', '旧的内容')
    const realSet = Storage.prototype.setItem
    const writer = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key, value) {
      if (key === 'memos_mobile_plan_drafts_v1') throw new DOMException('quota', 'QuotaExceededError')
      realSet.call(this, key, value)
    })
    await type('想做什么', '内存中尚未落盘的新内容')
    await act(async () => { window.dispatchEvent(new PopStateEvent('popstate', { state: { mobilePlan: { page: 'list' } } })) })
    expect((container.querySelector('[aria-label="想做什么"]') as HTMLInputElement).value).toBe('内存中尚未落盘的新内容')
    expect(container.textContent).toContain('草稿暂未保存')
    writer.mockRestore(); await click('重试保存草稿')
    expect(readPlanDrafts()[0].item.title).toBe('内存中尚未落盘的新内容')
  })
  it('does not delete a newer version received after the confirmation dialog opened', async () => {
    const item = newPlanDraft().item; item.title = '咖啡'
    localStorage.setItem('memos_plan_items', JSON.stringify([item]))
    await render(); await click('Plan'); await click('咖啡'); await click('删除这条记录')
    localStorage.setItem('memos_plan_items', JSON.stringify([{ ...item, note: '电脑的新内容' }]))
    await act(async () => { window.dispatchEvent(new Event('storage')) })
    await click('确认删除')
    expect(container.textContent).toContain('重新查看后再删除')
    expect((await getPlanItems())[0].note).toBe('电脑的新内容')
  })
  it('moves a Plan into memories and keeps the reflection/photo entry there', async () => {
    const draft = newPlanDraft(); draft.item.title = '去看日落'
    localStorage.setItem('memos_plan_items', JSON.stringify([draft.item]))
    await render(); await click('Plan'); await click('去看日落'); await click('收进回忆')
    expect((await getPlanItems())[0]).toMatchObject({ completed: true, completedDate: expect.any(String) })
    expect(container.textContent).toContain('添加照片')
    expect(container.textContent).toContain('写几句感想')
  })
  it('extracts a pasted URL in manual editor and shows source domain and metadata summary', async () => {
    await render(); await click('Plan'); await click('记心动')
    await type('想做什么', '周末逛旧书店 https://www.example.com/books?id=1。')
    await click('提取链接 · example.com')
    expect((container.querySelector('[aria-label="想做什么"]') as HTMLInputElement).value).toBe('周末逛旧书店')
    expect((container.querySelector('[aria-label="来源链接"]') as HTMLInputElement).value).toBe('https://www.example.com/books?id=1')
    await submit()
    expect(container.querySelector('.mobile-source-link')?.textContent).toContain('来源链接 · example.com')
  })
  it('discovers cross-scope search matches in the dedicated Search tab and clears cleanly', async () => {
    const doneItem = { ...newPlanDraft().item, title: '山谷露营', completed: true, completedDate: '2026-11-10' }
    localStorage.setItem('memos_plan_items', JSON.stringify([doneItem]))
    await render(); await click('搜索'); await type('搜索关键词', '露营')
    const wantedScopeBtn = [...container.querySelectorAll('.mobile-search-scopes button')].find((btn) => btn.textContent?.includes('心动')) as HTMLButtonElement
    await act(async () => wantedScopeBtn.click())
    expect(container.textContent).toContain('在「回忆」中找到 1 条 →')
    await click('在「回忆」中找到 1 条 →')
    expect(container.querySelector('.mobile-plan-row strong')?.textContent).toBe('山谷露营')
    await click('清空搜索')
    expect((container.querySelector('[aria-label="搜索关键词"]') as HTMLInputElement).value).toBe('')
  })
  it('creates a Markdown memo with folder from the default Memo tab and renders interactive tasks and TOC', async () => {
    await render()
    await click('记 Memo')
    await type('Memo 标题', '移动端技术笔记')
    await type('Memo 正文', '## 第一节\n- [ ] 待完成事项\n## 第二节\n正文内容')
    await click('+ 新建文件夹')
    await type('新文件夹名称', 'AI 笔记')
    await click('创建')
    await submit()

    const saved = await getSavedMemos()
    expect(saved).toHaveLength(1)
    expect(saved[0].folder).toBe('AI 笔记')
    expect(saved[0].body).toContain('移动端技术笔记')
    expect(container.querySelector('.main-markdown-preview')).not.toBeNull()
    expect(container.querySelector('[aria-label="文档目录"]')).not.toBeNull()

    const checkbox = container.querySelector('.memo-md-task-checkbox') as HTMLInputElement
    expect(checkbox).not.toBeNull()
    expect(checkbox.checked).toBe(false)
    await act(async () => { checkbox.click() })
    expect((await getSavedMemos())[0].body).toContain('- [x] 待完成事项')
  })
  it('filters mobile Memos via nested folder tree sheet and protects against deleting a stale Memo snapshot', async () => {
    localStorage.setItem('memos_saved_list', JSON.stringify([
      {
        id: 'memo-1',
        path: 'memo-1.md',
        body: '飞书导入文章\n正文段落',
        folder: '技术资料/前端',
        tags: [],
        savedAt: '2026-11-16T08:00:00.000Z',
        updatedAt: '2026-11-16T08:00:00.000Z',
      },
      {
        id: 'memo-2',
        path: 'memo-2.md',
        body: '随手速记\n未分类内容',
        tags: [],
        savedAt: '2026-11-16T07:00:00.000Z',
        updatedAt: '2026-11-16T07:00:00.000Z',
      },
    ]))
    await render()
    expect(container.querySelectorAll('.mobile-memo-row')).toHaveLength(2)
    await click('选择文件夹')
    expect(container.querySelector('[aria-label="筛选文件夹 技术资料"]')).not.toBeNull()
    expect(container.querySelector('[aria-label="筛选文件夹 技术资料/前端"]')).not.toBeNull()
    await click('筛选文件夹 技术资料/前端')
    expect(container.querySelectorAll('.mobile-memo-row')).toHaveLength(1)
    await click('飞书导入文章')
    await click('删除这篇 Memo')
    localStorage.setItem('memos_saved_list', JSON.stringify([
      {
        id: 'memo-1',
        path: 'memo-1.md',
        body: '飞书导入文章\n电脑端更新后的正文',
        folder: '技术资料/前端',
        tags: [],
        savedAt: '2026-11-16T08:00:00.000Z',
        updatedAt: '2026-11-16T09:00:00.000Z',
      },
    ]))
    await act(async () => { window.dispatchEvent(new Event('storage')) })
    await click('确认删除')
    expect(container.textContent).toContain('重新查看后再删除')
    expect((await getSavedMemos())[0].body).toContain('电脑端更新后的正文')
  })
})
