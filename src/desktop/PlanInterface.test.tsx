import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PlanInterface } from './PlanInterface'
import * as settings from '../shared/settings'

// @ts-expect-error React test environment flag
globalThis.IS_REACT_ACT_ENVIRONMENT = true

const photoMocks = vi.hoisted(() => ({
  save: vi.fn(),
  get: vi.fn(),
  remove: vi.fn(),
}))

vi.mock('../shared/plan-photos', () => ({
  savePlanPhoto: photoMocks.save,
  getPlanPhotoForDisplay: photoMocks.get,
  deletePlanPhoto: photoMocks.remove,
}))

function typeInto(input: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const prototype = input instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
  Object.getOwnPropertyDescriptor(prototype, 'value')?.set?.call(input, value)
  input.dispatchEvent(new Event('input', { bubbles: true }))
}

const savedPlan = {
  id: 'plan-1', title: '去青木咖啡', note: '想试试手冲', companion: 'undecided',
  completed: false, reflection: '', photoIds: [],
  createdAt: '2026-09-29T00:00:00Z', updatedAt: '2026-09-29T00:00:00Z',
}

describe('PlanInterface', () => {
  let container: HTMLDivElement
  let root: ReturnType<typeof createRoot>

  beforeEach(() => {
    localStorage.clear()
    photoMocks.save.mockReset().mockResolvedValue('photo-1')
    photoMocks.get.mockReset().mockResolvedValue(new Blob(['image'], { type: 'image/png' }))
    photoMocks.remove.mockReset().mockResolvedValue(undefined)
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('opens a linked Plan directly, toggles its Todo durably and navigates to the task', async () => {
    localStorage.setItem('memos_plan_items', JSON.stringify([{ ...savedPlan, tagIds: [] }]))
    await settings.addTodoItem({ id: 'todo-linked', text: '订票', date: '', completed: false, planId: 'plan-1', createdAt: '2026-01-01', updatedAt: '2026-01-01' })
    const openTodo = vi.fn()
    const message = vi.fn()
    await act(async () => root.render(<PlanInterface query="" initialPlanId="plan-1" onOpenTodo={openTodo} onMessage={message} />))
    expect(container.querySelector('h1')?.textContent).toBe('去青木咖啡')
    expect(container.querySelector('.plan-linked-todo time')?.textContent).toBe('待安排')
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="完成 订票"]')!.click())
    expect((await settings.getTodoItems())[0]).toMatchObject({ completed: true, planId: 'plan-1', date: '' })
    vi.spyOn(settings, 'updateTodoItem').mockRejectedValueOnce(new Error('disk failed'))
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="重新打开 订票"]')!.click())
    expect(message).toHaveBeenCalledWith('Todo 状态保存失败，请重试')
    expect(container.querySelector('.plan-linked-status')?.getAttribute('aria-pressed')).toBe('true')
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="重新打开 订票"]')!.click())
    expect((await settings.getTodoItems())[0].completed).toBe(false)
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="在 Todo 中打开 订票"]')!.click())
    expect(openTodo).toHaveBeenCalledWith('todo-linked')
  })

  it('reports a deleted linked Plan instead of opening an unrelated record', async () => {
    const message = vi.fn()
    await act(async () => root.render(<PlanInterface query="" initialPlanId="missing" onMessage={message} />))
    expect(message).toHaveBeenCalledWith('关联 Plan 已不存在')
    expect(container.querySelector('.plan-detail')).toBeNull()
  })

  it('shows the date before the companion on the right without a date type label', async () => {
    localStorage.setItem('memos_plan_items', JSON.stringify([{
      ...savedPlan, title: '看《杀死比尔》', eventDate: '2026-10-04', companion: 'together', tagIds: ['movie'],
    }]))
    localStorage.setItem('memos_plan_tags', JSON.stringify([{ id: 'movie', name: '电影', hue: 348 }]))
    await act(async () => root.render(<PlanInterface query="" onMessage={vi.fn()} />))

    const row = container.querySelector('.plan-wanted-item') as HTMLButtonElement
    expect(row.querySelector('.plan-wanted-main')?.textContent).toContain('电影')
    expect(row.querySelector('.plan-wanted-main')?.textContent).not.toContain('活动日期')
    expect([...row.querySelectorAll('.plan-wanted-trailing > span')].map((span) => span.textContent))
      .toEqual(['10月4日', '结伴'])
  })

  it('creates a compact intention, then preserves it as an editable done record', async () => {
    await act(async () => root.render(<PlanInterface query="" onMessage={vi.fn()} />))
    expect(container.querySelector('.plan-wanted-section')).not.toBeNull()
    expect(container.querySelector('.plan-filter-label')).toBeNull()
    expect(container.querySelector('.plan-done-section')).toBeNull()
    expect(container.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toBe('心动')
    expect(container.querySelector('.main-sidebar')).toBeNull()
    await act(async () => (container.querySelector('#plan-wanted-tab') as HTMLButtonElement).dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true })))
    expect(container.querySelector('.plan-wanted-section')).toBeNull()
    expect(container.querySelector('.plan-done-section')).not.toBeNull()
    await act(async () => (container.querySelector('#plan-wanted-tab') as HTMLButtonElement).click())

    await act(async () => (container.querySelector('.plan-section-actions > button') as HTMLButtonElement).click())
    expect((container.querySelector('.plan-optional-fields') as HTMLDetailsElement).open).toBe(false)
    await act(async () => typeInto(container.querySelector('.plan-title-input') as HTMLInputElement, '看《杀死比尔》'))
    await act(async () => (container.querySelector('.plan-optional-fields summary') as HTMLElement).click())
    await act(async () => (container.querySelector('.plan-edit-fields .choice-picker-trigger') as HTMLButtonElement).click())
    const soloOption = container.querySelector('.choice-picker-menu button[role="option"]:nth-child(2)') as HTMLButtonElement
    const selectedOption = container.querySelector('.choice-picker-menu button[role="option"]') as HTMLButtonElement
    await act(async () => {
      soloOption.dispatchEvent(new Event('pointerdown', { bubbles: true }))
      selectedOption.dispatchEvent(new FocusEvent('focusout', { bubbles: true, relatedTarget: null }))
    })
    expect(container.querySelector('.choice-picker-menu')).not.toBeNull()
    await act(async () => (container.querySelector('.choice-picker-menu button[role="option"]:nth-child(2)') as HTMLButtonElement).click())
    await act(async () => (container.querySelector('.plan-edit-fields .date-picker-trigger') as HTMLButtonElement).click())
    const selectedDate = new Date()
    const dateValue = `${selectedDate.getFullYear()}-${String(selectedDate.getMonth() + 1).padStart(2, '0')}-04`
    await act(async () => (container.querySelector(`.date-picker-popover button[aria-label="${selectedDate.getFullYear()}年${selectedDate.getMonth() + 1}月4日"]`) as HTMLButtonElement).click())
    await act(async () => container.querySelector('.plan-editing form')?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })))

    let stored = JSON.parse(localStorage.getItem('memos_plan_items') || '[]')
    expect(stored).toMatchObject([{ title: '看《杀死比尔》', eventDate: dateValue, companion: 'solo', completed: false }])
    expect(container.querySelector('.plan-detail h1')?.textContent).toBe('看《杀死比尔》')

    await act(async () => (container.querySelector('.plan-detail-heading button:last-child') as HTMLButtonElement).click())
    expect(container.querySelector('.plan-record-prompt')?.textContent).toContain('写感想')
    stored = JSON.parse(localStorage.getItem('memos_plan_items') || '[]')
    expect(stored[0]).toMatchObject({ completed: true, completedDate: expect.any(String) })
    await act(async () => (container.querySelector('.plan-detail-heading button:first-child') as HTMLButtonElement).click())
    await act(async () => typeInto(container.querySelector('#plan-reflection') as HTMLTextAreaElement, '看完之后还想再看一遍。'))
    await act(async () => container.querySelector('.plan-editing form')?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })))
    await act(async () => (container.querySelector('.plan-back') as HTMLButtonElement).click())
    expect(container.querySelector('.plan-wanted-section')).toBeNull()
    expect(container.querySelectorAll('.plan-gallery-item')).toHaveLength(1)
    expect(container.querySelector('.plan-gallery-cover')).toBeNull()
    expect(container.querySelector('.plan-gallery-item')?.textContent).toContain('看完之后还想再看一遍')
    await act(async () => (container.querySelector('#plan-wanted-tab') as HTMLButtonElement).click())
    expect(container.querySelector('.plan-done-section')).toBeNull()
    expect(container.querySelector('.plan-wanted-item')).toBeNull()
  })

  it('keeps the plan while creating a linked dated Todo', async () => {
    localStorage.setItem('memos_plan_items', JSON.stringify([{ ...savedPlan, plannedDate: '2026-10-03' }]))
    await act(async () => root.render(<PlanInterface query="" onMessage={vi.fn()} />))
    await act(async () => (container.querySelector('.plan-wanted-item') as HTMLButtonElement).click())
    await act(async () => (container.querySelector('.plan-add-todo') as HTMLButtonElement).click())
    expect(container.querySelector('.plan-todo-form .date-picker-trigger')?.textContent).toContain('10月3日')
    await act(async () => typeInto(container.querySelector('.plan-todo-form input[aria-label="Todo 内容"]') as HTMLInputElement, '预约座位'))
    await act(async () => container.querySelector('.plan-todo-form')?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })))
    expect(JSON.parse(localStorage.getItem('memos_todo_items') || '[]')[0]).toMatchObject({ text: '预约座位', date: '2026-10-03', planId: 'plan-1' })
    expect(JSON.parse(localStorage.getItem('memos_plan_items') || '[]')).toHaveLength(1)
    expect(container.querySelector('.plan-linked-todos')?.textContent).toContain('预约座位')
  })

  it('creates a tag from the editor and filters the list without losing older untagged items', async () => {
    localStorage.setItem('memos_plan_items', JSON.stringify([savedPlan]))
    await act(async () => root.render(<PlanInterface query="" onMessage={vi.fn()} />))
    expect(container.querySelector('.plan-tag-filters')).toBeNull()

    await act(async () => (container.querySelector('.plan-new-button') as HTMLButtonElement).click())
    await act(async () => typeInto(container.querySelector('.plan-title-input') as HTMLInputElement, '去上架子鼓体验课'))
    await act(async () => (container.querySelector('.plan-add-tag') as HTMLButtonElement).click())
    await act(async () => typeInto(container.querySelector('.plan-tag-menu input') as HTMLInputElement, '打鼓'))
    await act(async () => (container.querySelector('.plan-tag-create') as HTMLButtonElement).click())
    expect(container.querySelector('.plan-editor-tag')?.textContent).toContain('打鼓')
    await act(async () => container.querySelector('.plan-editing form')?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })))

    const storedItems = JSON.parse(localStorage.getItem('memos_plan_items') || '[]')
    const storedTags = JSON.parse(localStorage.getItem('memos_plan_tags') || '[]')
    expect(storedTags).toMatchObject([{ name: '打鼓', hue: expect.any(Number) }])
    expect(storedItems.find((item: { title: string }) => item.title === '去上架子鼓体验课').tagIds).toEqual([storedTags[0].id])
    await act(async () => (container.querySelector('.plan-back') as HTMLButtonElement).click())
    expect(container.querySelectorAll('.plan-wanted-item')).toHaveLength(2)

    await act(async () => (Array.from(container.querySelectorAll<HTMLButtonElement>('.plan-filter-chip'))
      .find((button) => button.textContent === '打鼓') as HTMLButtonElement).click())
    expect(container.querySelectorAll('.plan-wanted-item')).toHaveLength(1)
    expect(container.querySelector('.plan-wanted-item')?.textContent).toContain('架子鼓体验课')
    expect(container.querySelector('.plan-filter-chip[aria-pressed="true"]')?.textContent).toBe('打鼓')
    await act(async () => (container.querySelector('.plan-new-button') as HTMLButtonElement).click())
    expect(container.querySelector('.plan-editor-tag')?.textContent).toContain('打鼓')
    await act(async () => (container.querySelector('.plan-back') as HTMLButtonElement).click())
    await act(async () => (container.querySelector('.plan-filter-all') as HTMLButtonElement).click())
    expect(container.querySelectorAll('.plan-wanted-item')).toHaveLength(2)
  })

  it('stores added photos with the completed record and shows a gallery cover', async () => {
    vi.stubGlobal('URL', Object.assign(URL, {
      createObjectURL: vi.fn().mockReturnValue('blob:test-photo'),
      revokeObjectURL: vi.fn(),
    }))
    localStorage.setItem('memos_plan_items', JSON.stringify([{ ...savedPlan, completed: true, completedDate: '2026-09-18' }]))
    await act(async () => root.render(<PlanInterface query="" onMessage={vi.fn()} />))
    expect(container.querySelector('.plan-gallery-item')).toBeNull()
    await act(async () => (container.querySelector('#plan-done-tab') as HTMLButtonElement).click())
    await act(async () => (container.querySelector('.plan-gallery-item') as HTMLButtonElement).click())
    const input = container.querySelector('.plan-hidden-input') as HTMLInputElement
    Object.defineProperty(input, 'files', { configurable: true, value: [new File(['image'], 'coffee.png', { type: 'image/png' })] })
    await act(async () => input.dispatchEvent(new Event('change', { bubbles: true })))
    expect(photoMocks.save).toHaveBeenCalledOnce()
    expect(JSON.parse(localStorage.getItem('memos_plan_items') || '[]')[0].photoIds).toEqual(['photo-1'])
    await act(async () => (container.querySelector('.plan-back') as HTMLButtonElement).click())
    expect(container.querySelector('.plan-gallery-item img')?.getAttribute('src')).toBe('blob:test-photo')
    expect(photoMocks.get).toHaveBeenCalledWith('photo-1', true)
    expect(photoMocks.get).toHaveBeenCalledWith('photo-1', false)
  })

  it('shows a retry action when a detail photo cannot be read', async () => {
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: vi.fn(() => 'blob:retry'), revokeObjectURL: vi.fn() }))
    localStorage.setItem('memos_plan_items', JSON.stringify([{ ...savedPlan, completed: true, photoIds: ['photo-1'] }]))
    await act(async () => root.render(<PlanInterface query="" onMessage={vi.fn()} />))
    await act(async () => (container.querySelector('#plan-done-tab') as HTMLButtonElement).click())
    photoMocks.get.mockRejectedValueOnce(new Error('暂时不可读'))
    await act(async () => (container.querySelector('.plan-gallery-item') as HTMLButtonElement).click())
    expect(container.querySelector('[aria-label="照片加载失败"]')).not.toBeNull()
    await act(async () => [...container.querySelectorAll<HTMLButtonElement>('button')].find((button) => button.textContent === '重新加载')!.click())
    expect(container.querySelector('.plan-detail-photo img')?.getAttribute('src')).toBe('blob:retry')
  })

  it('removes a memory photo directly from its detail view', async () => {
    vi.stubGlobal('confirm', vi.fn().mockReturnValue(false))
    localStorage.setItem('memos_plan_items', JSON.stringify([{
      ...savedPlan, completed: true, completedDate: '2026-09-18', photoIds: ['photo-1'],
    }]))
    await act(async () => root.render(<PlanInterface query="" onMessage={vi.fn()} />))
    await act(async () => (container.querySelector('#plan-done-tab') as HTMLButtonElement).click())
    await act(async () => (container.querySelector('.plan-gallery-item') as HTMLButtonElement).click())

    await act(async () => (container.querySelector('button[aria-label="移除照片"]') as HTMLButtonElement).click())

    expect(JSON.parse(localStorage.getItem('memos_plan_items') || '[]')[0].photoIds).toEqual([])
    expect(photoMocks.remove).toHaveBeenCalledWith('photo-1')
    expect(container.querySelector('.plan-detail-photo')).toBeNull()
  })
})
