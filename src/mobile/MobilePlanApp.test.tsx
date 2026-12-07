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
  it('follows Memo references by ID and legacy path and restores each reading position on Back', async () => {
    const legacyPath = '旧笔记/第三篇.md'
    const savedAt = '2026-11-16T08:00:00.000Z'
    localStorage.setItem('memos_saved_list', JSON.stringify([
      { id: 'first', path: 'first.md', body: '第一篇\n[旧标题](memo://second)', tags: [], savedAt },
      { id: 'second', path: 'renamed.md', body: `第二篇\n[旧笔记](memo://path/${encodeURIComponent(legacyPath)})`, tags: [], savedAt },
      { path: legacyPath, body: '第三篇\n旧正文', tags: [], savedAt },
    ]))
    await render()
    await click('第一篇')
    const reading = () => container.querySelector<HTMLElement>('.mobile-memo-detail')!
    const title = () => reading().querySelector('h1')?.textContent
    expect(reading().querySelector('.memo-md-ref-link')?.getAttribute('title')).toContain('第二篇')
    reading().scrollTop = 180
    await click('快速预览引用的文章：旧标题')
    expect(title()).toBe('第二篇')
    expect(reading().scrollTop).toBe(0)
    reading().scrollTop = 70
    await click('快速预览引用的文章：旧笔记')
    expect(title()).toBe('第三篇')
    expect(reading().scrollTop).toBe(0)

    await act(async () => {
      const popped = new Promise<void>((resolve) => window.addEventListener('popstate', () => resolve(), { once: true }))
      container.querySelector<HTMLButtonElement>('[aria-label="返回"]')!.click()
      await popped
    })
    expect(title()).toBe('第二篇')
    expect(reading().scrollTop).toBe(70)
    await act(async () => {
      const popped = new Promise<void>((resolve) => window.addEventListener('popstate', () => resolve(), { once: true }))
      history.back()
      await popped
    })
    expect(title()).toBe('第一篇')
    expect(reading().scrollTop).toBe(180)
  })
  it('shows feedback for a missing Memo and keeps the source page and history intact', async () => {
    localStorage.setItem('memos_saved_list', JSON.stringify([
      { id: 'first', path: 'first.md', body: '第一篇\n[缺失笔记](memo://missing)\n\n[本文](memo://first)', tags: [], savedAt: '2026-11-16T08:00:00.000Z' },
    ]))
    await render()
    await click('第一篇')
    const historyLength = history.length
    await click('缺失笔记（已删除）')
    expect(container.querySelector('.mobile-toast')?.textContent).toContain('找不到 Memo「缺失笔记」')
    await click('快速预览引用的文章：本文')
    expect(container.querySelector('.mobile-memo-detail h1')?.textContent).toBe('第一篇')
    expect(history.length).toBe(historyLength)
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
  it('switches between compact, medium, and expanded master-detail tiers on viewport resize without losing an active draft', async () => {
    let viewportWidth = 1280
    const listeners = new Map<string, Set<(event: MediaQueryListEvent) => void>>()
    const matchesQuery = (query: string) => {
      const match = /\(min-width:\s*(\d+)px\)/.exec(query)
      return match ? viewportWidth >= Number(match[1]) : false
    }
    const originalMatchMedia = window.matchMedia
    window.matchMedia = vi.fn((query: string) => ({
      media: query,
      get matches() { return matchesQuery(query) },
      onchange: null,
      addEventListener: (_type: string, listener: EventListenerOrEventListenerObject) => {
        const fn = listener as (event: MediaQueryListEvent) => void
        const set = listeners.get(query) ?? new Set()
        set.add(fn)
        listeners.set(query, set)
      },
      removeEventListener: (_type: string, listener: EventListenerOrEventListenerObject) => {
        listeners.get(query)?.delete(listener as (event: MediaQueryListEvent) => void)
      },
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => true,
    })) as unknown as typeof window.matchMedia
    const setViewport = async (nextWidth: number) => {
      viewportWidth = nextWidth
      await act(async () => {
        for (const [query, fns] of listeners) {
          const event = { matches: matchesQuery(query), media: query } as MediaQueryListEvent
          for (const fn of fns) fn(event)
        }
      })
    }

    try {
      const first = newPlanDraft().item; first.title = '去海边看日出'
      const second = newPlanDraft().item; second.title = '学做手冲咖啡'
      localStorage.setItem('memos_plan_items', JSON.stringify([first, second]))
      await render()

      const app = () => container.querySelector('.mobile-plan-app')!
      expect(app().getAttribute('data-layout')).toBe('expanded')
      expect(container.querySelector('.mobile-master-pane')).not.toBeNull()
      expect(container.querySelector('.mobile-detail-pane .mobile-pane-placeholder')).not.toBeNull()

      await click('Plan')
      const baseHistoryLength = history.length
      await click('去海边看日出')
      expect(container.querySelector('.mobile-detail-pane .mobile-detail h1')?.textContent).toBe('去海边看日出')
      expect(container.querySelector('.mobile-master-pane .mobile-plan-row.is-selected')?.getAttribute('aria-label')).toBe('去海边看日出')
      expect(container.querySelector('.mobile-detail-pane [aria-label="返回"]')).toBeNull()
      const afterFirstSelectLength = history.length
      expect(afterFirstSelectLength).toBe(baseHistoryLength + 1)

      await click('学做手冲咖啡')
      expect(container.querySelector('.mobile-detail-pane .mobile-detail h1')?.textContent).toBe('学做手冲咖啡')
      expect(container.querySelector('.mobile-master-pane .mobile-plan-row.is-selected')?.getAttribute('aria-label')).toBe('学做手冲咖啡')
      expect(history.length).toBe(afterFirstSelectLength)

      // Switching to the Memo tab while viewing a Plan detail clears the mismatched right pane back to the Memo placeholder
      await click('Memo')
      expect(container.querySelector('.mobile-detail-pane .mobile-pane-placeholder')).not.toBeNull()
      await click('Plan')

      // Open composer in right pane while keeping list visible, then rotate to portrait tablet (800dp) and phone (390dp)
      await click('记心动')
      expect(container.querySelector('.mobile-master-pane')).not.toBeNull()
      expect(container.querySelector('.mobile-detail-pane form')).not.toBeNull()
      await type('想做什么', '横屏写一半的草稿')

      await setViewport(800)
      expect(app().getAttribute('data-layout')).toBe('medium')
      expect(container.querySelector('.mobile-split-shell')).toBeNull()
      expect((container.querySelector('[aria-label="想做什么"]') as HTMLInputElement).value).toBe('横屏写一半的草稿')

      await setViewport(390)
      expect(app().getAttribute('data-layout')).toBe('compact')
      expect((container.querySelector('[aria-label="想做什么"]') as HTMLInputElement).value).toBe('横屏写一半的草稿')

      await setViewport(1280)
      expect(app().getAttribute('data-layout')).toBe('expanded')
      expect(container.querySelector('.mobile-master-pane')).not.toBeNull()
      expect((container.querySelector('.mobile-detail-pane [aria-label="想做什么"]') as HTMLInputElement).value).toBe('横屏写一半的草稿')
    } finally {
      window.matchMedia = originalMatchMedia
    }
  })
  it('auto-opens an incoming text share in expanded two-pane mode while viewing a detail item and shows Back for Memo reference jumps', async () => {
    const originalMatchMedia = window.matchMedia
    window.matchMedia = vi.fn((query: string) => ({
      media: query,
      matches: true,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => true,
    })) as unknown as typeof window.matchMedia

    try {
      const savedAt = '2026-11-16T08:00:00.000Z'
      localStorage.setItem('memos_saved_list', JSON.stringify([
        { id: 'memo-a', path: 'a.md', body: '源笔记\n[跳到目标](memo://memo-b)', tags: [], savedAt },
        { id: 'memo-b', path: 'b.md', body: '目标笔记\n正文内容', tags: [], savedAt },
      ]))
      await render()

      await click('源笔记')
      expect(container.querySelector('.mobile-detail-pane .mobile-memo-detail h1')?.textContent).toBe('源笔记')
      expect(container.querySelector('.mobile-detail-pane [aria-label="返回"]')).toBeNull()

      await click('快速预览引用的文章：跳到目标')
      expect(container.querySelector('.mobile-detail-pane .mobile-memo-detail h1')?.textContent).toBe('目标笔记')
      expect(container.querySelector('.mobile-detail-pane [aria-label="返回"]')).not.toBeNull()

      // Incoming text share while viewing Memo detail in expanded mode opens right-pane Plan editor
      platform.read.mockResolvedValue({ id: 'tablet-share', title: '平板分享心动', text: '详情 https://example.com/tablet' })
      await act(async () => { window.dispatchEvent(new Event('memos_android_share')) })
      expect((container.querySelector('.mobile-detail-pane [aria-label="想做什么"]') as HTMLInputElement).value).toBe('平板分享心动')
      expect(platform.acknowledge).not.toHaveBeenCalled()
      await submit()
      expect(platform.acknowledge).toHaveBeenCalledWith('tablet-share')
      expect(container.querySelector('.mobile-detail-pane .mobile-detail h1')?.textContent).toBe('平板分享心动')
    } finally {
      window.matchMedia = originalMatchMedia
    }
  })
  it('renders sticky Markdown accessory bar and overflow discard menu in immersive Memo editor', async () => {
    await render()
    await click('记 Memo')
    const form = container.querySelector('form.mobile-immersive-page')!
    const fieldset = form.querySelector('fieldset.mobile-immersive-editor')!
    const accessory = form.querySelector('.mobile-md-accessory')!
    expect(accessory).not.toBeNull()
    expect(fieldset.contains(accessory)).toBe(false)

    await type('Memo 标题', '沉浸输入草稿')
    await click('- [ ] 待办')
    expect((container.querySelector('[aria-label="Memo 正文"]') as HTMLTextAreaElement).value).toBe('- [ ] ')

    await click('更多编辑操作')
    await click('丢弃这份草稿')
    expect(container.querySelector('.mobile-home')).not.toBeNull()
    expect(localStorage.getItem('memos_mobile_memo_draft_v1')).toBeNull()
  })
  it('supports tablet Focus Mode and Side-by-Side Memo split with swap, snapshot protection, and portrait degradation', async () => {
    let viewportWidth = 1280
    const listeners = new Map<string, Set<(event: MediaQueryListEvent) => void>>()
    const matchesQuery = (query: string) => {
      const match = /\(min-width:\s*(\d+)px\)/.exec(query)
      return match ? viewportWidth >= Number(match[1]) : false
    }
    const originalMatchMedia = window.matchMedia
    window.matchMedia = vi.fn((query: string) => ({
      media: query,
      get matches() { return matchesQuery(query) },
      onchange: null,
      addEventListener: (_type: string, listener: EventListenerOrEventListenerObject) => {
        const fn = listener as (event: MediaQueryListEvent) => void
        const set = listeners.get(query) ?? new Set()
        set.add(fn)
        listeners.set(query, set)
      },
      removeEventListener: (_type: string, listener: EventListenerOrEventListenerObject) => {
        listeners.get(query)?.delete(listener as (event: MediaQueryListEvent) => void)
      },
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => true,
    })) as unknown as typeof window.matchMedia
    const setViewport = async (nextWidth: number) => {
      viewportWidth = nextWidth
      await act(async () => {
        for (const [query, fns] of listeners) {
          const event = { matches: matchesQuery(query), media: query } as MediaQueryListEvent
          for (const fn of fns) fn(event)
        }
      })
    }

    try {
      const savedAt = '2026-11-16T08:00:00.000Z'
      localStorage.setItem('memos_saved_list', JSON.stringify([
        { id: 'memo-main', path: 'main.md', body: '主篇架构笔记\n主篇正文内容', folder: '工作', tags: [], savedAt },
        { id: 'memo-ref', path: 'ref.md', body: '参考对照笔记\n参考正文内容', folder: '工作', tags: [], savedAt },
      ]))
      await render()

      await click('主篇架构笔记')
      expect(container.querySelector('.mobile-master-pane')).not.toBeNull()

      // Enter Focus Mode -> left list collapses; Escape exits back to split
      await click('专注阅读')
      expect(container.querySelector('.mobile-plan-app')?.getAttribute('data-workspace')).toBe('focus')
      expect(container.querySelector('.mobile-master-pane')).toBeNull()
      await act(async () => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })) })
      expect(container.querySelector('.mobile-plan-app')?.getAttribute('data-workspace')).toBe('split')
      expect(container.querySelector('.mobile-master-pane')).not.toBeNull()

      // Open Side-by-Side -> left list auto-collapses and side pane appears
      await click('右侧并排打开')
      expect(container.querySelector('.mobile-plan-app')?.getAttribute('data-workspace')).toBe('side-by-side')
      expect(container.querySelector('.mobile-master-pane')).toBeNull()
      expect(container.querySelector('.mobile-side-pane')).not.toBeNull()

      // Select secondary Memo in side pane and verify swap
      const sideOption = [...container.querySelectorAll('.mobile-side-pane button[role="option"]')].find((el) => el.textContent?.includes('参考对照笔记')) as HTMLButtonElement
      expect(sideOption).toBeTruthy()
      await act(async () => { sideOption.click() })
      expect(container.querySelector('.mobile-side-pane .memo-md-doc-title')?.textContent).toBe('参考对照笔记')

      await click('与左侧主篇互换')
      expect(container.querySelector('.mobile-detail-pane .memo-md-doc-title')?.textContent).toBe('参考对照笔记')
      expect(container.querySelector('.mobile-side-pane .memo-md-doc-title')?.textContent).toBe('主篇架构笔记')

      // Edit side pane Memo, insert main reference, and verify stale snapshot protection before saving cleanly
      await click('编辑右侧文章')
      await click('↗ 引用主篇')
      expect((container.querySelector('[aria-label="右侧 Memo 正文"]') as HTMLTextAreaElement).value).toContain('[参考对照笔记](memo://memo-ref)')

      // Rotate down to portrait (800dp): side pane collapses into top status bar while keeping the side draft intact
      await setViewport(800)
      expect(container.querySelector('.mobile-side-pane')).toBeNull()
      expect(container.querySelector('.mobile-side-collapsed-bar')?.textContent).toContain('并排草稿')

      // Rotate back to landscape (1280dp): side pane and draft are restored seamlessly
      await setViewport(1280)
      expect(container.querySelector('.mobile-side-pane')).not.toBeNull()
      expect((container.querySelector('[aria-label="右侧 Memo 正文"]') as HTMLTextAreaElement).value).toContain('[参考对照笔记](memo://memo-ref)')

      // Simulate competing edit on another device -> stale snapshot must be rejected without clobbering newer content
      const stored = JSON.parse(localStorage.getItem('memos_saved_list') || '[]')
      stored[0].body = '主篇架构笔记\n电脑端最新修改'
      localStorage.setItem('memos_saved_list', JSON.stringify(stored))
      const sideSaveBtn = container.querySelector('.mobile-side-pane .mobile-save') as HTMLButtonElement
      await act(async () => { sideSaveBtn.click() })
      expect(container.textContent).toContain('已在其他地方修改')
      expect((await getSavedMemos()).find((m) => m.id === 'memo-main')?.body).toContain('电脑端最新修改')
    } finally {
      window.matchMedia = originalMatchMedia
    }
  })
})
