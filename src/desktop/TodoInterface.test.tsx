import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { TodoInterface } from './TodoInterface'
import * as settings from '../shared/settings'
import * as platform from '../shared/platform'

// @ts-expect-error React test environment flag
globalThis.IS_REACT_ACT_ENVIRONMENT = true
let container: HTMLDivElement
let root: ReturnType<typeof createRoot>
const button = (text: string) => [...container.querySelectorAll<HTMLButtonElement>('button')].find((el) => el.textContent === text)!
const setText = (value: string) => {
  const input = container.querySelector('textarea')!
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, value)
  input.dispatchEvent(new Event('input', { bubbles: true }))
}
beforeEach(async () => {
  localStorage.clear()
  localStorage.setItem('memos_todo_items', JSON.stringify([]))
  container = document.createElement('div'); document.body.appendChild(container); root = createRoot(container)
  await act(async () => root.render(<TodoInterface query="" onMessage={() => {}} />))
})
afterEach(async () => { await act(async () => root.unmount()); container.remove(); vi.restoreAllMocks(); vi.useRealTimers() })

describe('Todo toolbar and batch operations', () => {
  it('places 多选 to the left of 上一周 and hides the 待安排 row and in-page 显示日期 picker', () => {
    expect(container.querySelector('.todo-unscheduled')).toBeNull()
    expect(container.querySelector('.todo-weekday-trigger')).toBeNull()
    expect(container.querySelector('.batch-toolbar')).toBeNull()
    const headingControls = [...container.querySelectorAll('.todo-calendar-heading > div > button')]
    const selectIndex = headingControls.findIndex((el) => el.textContent === '多选')
    const prevWeekIndex = headingControls.findIndex((el) => el.getAttribute('aria-label') === '上一周')
    expect(selectIndex).toBeGreaterThanOrEqual(0)
    expect(prevWeekIndex).toBe(selectIndex + 1)
  })
  it('locks view changes during a batch and preserves selection after failure', async () => {
    const date = container.querySelector<HTMLElement>('.todo-day')!.dataset.date!
    await settings.addTodoItem({ id: 'batch-a', text: '批量 A', date, completed: false, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() })
    await act(async () => window.dispatchEvent(new Event('focus')))
    await act(async () => button('多选').click())
    const checkbox = container.querySelector<HTMLInputElement>('[aria-label="选择 Todo：批量 A"]')!
    await act(async () => checkbox.click())
    let fail!: (reason: Error) => void
    vi.spyOn(settings, 'rescheduleTodoItems').mockImplementation(() => new Promise((_resolve, reject) => { fail = reject }))
    await act(async () => button('移回待安排').click())
    expect(container.querySelector('[aria-label="下一周"]')?.matches(':disabled')).toBe(true)
    expect(button('退出多选').disabled).toBe(true)
    await act(async () => fail(new Error('磁盘写满')))
    expect(checkbox.checked).toBe(true)
    expect(container.textContent).toContain('已选 1 条')
    expect(container.querySelector('[aria-label="下一周"]')?.matches(':disabled')).toBe(false)
  })
  it('creates on a day, edits date/completion, and clears date without changing completion', async () => {
    const date = container.querySelector<HTMLElement>('.todo-day')!.dataset.date!
    await act(async () => container.querySelector<HTMLButtonElement>('.todo-day .todo-day-create')!.click())
    await act(async () => setText('可调整日期'))
    await act(async () => button('保存').click())
    expect((await settings.getTodoItems())[0].date).toBe(date)
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="编辑 可调整日期"]')!.click())
    await act(async () => button('未完成').click())
    await act(async () => button('保存').click())
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="编辑 可调整日期"]')!.click())
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Todo 日期"]')!.click())
    await act(async () => button('清除').click())
    await act(async () => button('保存').click())
    expect((await settings.getTodoItems())[0]).toMatchObject({ date: '', completed: true, text: '可调整日期' })
  })
})

describe('overdue and linked Todo', () => {
  it('includes only past unfinished tasks and persists moving to today or unscheduled', async () => {
    const now = new Date()
    const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`
    for (const [id, date, completed] of [['old', '2020-01-01', false], ['old-two', '2020-02-01', false], ['done', '2020-01-01', true], ['today', today, false], ['future', '2099-01-01', false], ['none', '', false]] as const) {
      await settings.addTodoItem({ id, text: id, date, completed, createdAt: now.toISOString(), updatedAt: now.toISOString() })
    }
    await act(async () => window.dispatchEvent(new Event('focus')))
    expect(container.querySelector('.todo-overdue-toggle')?.textContent).toContain('2')
    await act(async () => container.querySelector<HTMLButtonElement>('.todo-overdue-toggle')!.click())
    expect(container.querySelectorAll('.todo-overdue-row')).toHaveLength(2)
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="将 old 移到今天"]')!.click())
    expect((await settings.getTodoItems()).find((item) => item.id === 'old')?.date).toBe(today)
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="将 old-two 移回待安排"]')!.click())
    expect((await settings.getTodoItems()).find((item) => item.id === 'old-two')?.date).toBe('')
    expect(container.querySelector('.todo-overdue')).toBeNull()
    await act(async () => window.dispatchEvent(new Event('focus')))
    expect(container.querySelector('.todo-overdue')).toBeNull()
  })
  it('opens the target task outside the current week and exposes its Plan link', async () => {
    await settings.addTodoItem({ id: 'linked', text: '订票', date: '2020-01-01', completed: false, planId: 'plan-1', createdAt: '2020-01-01', updatedAt: '2020-01-01' })
    const open = vi.fn()
    await act(async () => root.unmount())
    root = createRoot(container)
    await act(async () => root.render(<TodoInterface query="" onMessage={vi.fn()} initialTodoId="linked" onOpenPlan={open} />))
    expect(container.querySelector<HTMLTextAreaElement>('textarea')?.value).toBe('订票')
    expect(container.querySelector('.todo-day[data-date="2020-01-01"]')).not.toBeNull()
    await act(async () => button('取消').click())
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="查看 订票 的关联 Plan"]')!.click())
    expect(open).toHaveBeenCalledWith('plan-1')
  })
  it('restores the task when an overdue move fails to save', async () => {
    await settings.addTodoItem({ id: 'old', text: '未保存任务', date: '2020-01-01', completed: false, createdAt: '2020-01-01', updatedAt: '2020-01-01' })
    await act(async () => window.dispatchEvent(new Event('focus')))
    vi.spyOn(settings, 'updateTodoItem').mockRejectedValueOnce(new Error('disk failed'))
    const message = vi.fn()
    await act(async () => root.render(<TodoInterface query="" onMessage={message} />))
    await act(async () => container.querySelector<HTMLButtonElement>('.todo-overdue-toggle')!.click())
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="将 未保存任务 移到今天"]')!.click())
    expect(message).toHaveBeenCalledWith('Todo 保存失败')
    expect(container.querySelector('.todo-overdue-items')?.textContent).toContain('未保存任务')
    expect((await settings.getTodoItems())[0].date).toBe('2020-01-01')
  })
})

describe('weekday display preferences', () => {
  const dates = () => [...container.querySelectorAll<HTMLElement>('.todo-day')].map((day) => day.dataset.date!)
  const workdays = async () => {
    await act(async () => settings.saveTodoVisibleWeekdays([1, 2, 3, 4, 5]))
  }
  const remount = async (props: Partial<Parameters<typeof TodoInterface>[0]> = {}) => {
    await act(async () => root.unmount())
    root = createRoot(container)
    await act(async () => root.render(<TodoInterface query="" onMessage={vi.fn()} {...props} />))
  }

  it('persists five workday columns across remounts without changing records', async () => {
    const allDates = dates()
    await settings.addTodoItem({ id: 'wide', text: '长文本保持原样，任务卡跟随日期列自适应', date: allDates[0], completed: false, createdAt: '2026-01-01', updatedAt: '2026-01-01' })
    await act(async () => window.dispatchEvent(new Event('focus')))
    const before = await settings.getTodoItems()
    await workdays()
    expect(dates()).toEqual(allDates.slice(0, 5))
    expect(container.querySelector('.todo-calendar-scroll')?.getAttribute('style')).toContain('--todo-day-count: 5')
    expect(await settings.getTodoVisibleWeekdays()).toEqual([1, 2, 3, 4, 5])
    await remount()
    expect(dates()).toEqual(allDates.slice(0, 5))
    expect(await settings.getTodoItems()).toEqual(before)
    await act(async () => settings.saveTodoVisibleWeekdays([...settings.TODO_WEEKDAYS]))
    expect(dates()).toEqual(allDates)
  })

  it('supports arbitrary weekdays via memos_todo_view_changed', async () => {
    const allDates = dates()
    await act(async () => settings.saveTodoVisibleWeekdays([1, 0]))
    expect(dates()).toEqual([allDates[0], allDates[6]])
    expect(await settings.getTodoVisibleWeekdays()).toEqual([1, 0])
  })

  it('temporarily reveals hidden tasks and searches every date without modifying the preference', async () => {
    const allDates = dates()
    for (const [id, date, completed] of [['weekend-open', allDates[5], false], ['weekend-done', allDates[6], true]] as const) {
      await settings.addTodoItem({ id, text: id, date, completed, createdAt: '2026-01-01', updatedAt: '2026-01-01' })
    }
    await act(async () => window.dispatchEvent(new Event('focus')))
    await workdays()
    expect(container.querySelector('.todo-hidden-days-notice')?.textContent).toContain('1 条未完成任务')
    expect(container.querySelector('.todo-week-grid')?.textContent).not.toContain('weekend-open')
    await act(async () => button('临时查看').click())
    expect(dates()).toHaveLength(7)
    expect(container.querySelector('.todo-week-grid')?.textContent).toContain('weekend-open')
    expect(await settings.getTodoVisibleWeekdays()).toEqual([1, 2, 3, 4, 5])
    await act(async () => button('恢复筛选').click())
    expect(dates()).toHaveLength(5)
    await act(async () => root.render(<TodoInterface query="weekend" onMessage={vi.fn()} />))
    expect(container.querySelectorAll('.todo-search-result')).toHaveLength(2)
  })

  it('reveals a linked Sunday task while keeping the saved weekday filter', async () => {
    await act(async () => settings.saveTodoVisibleWeekdays([1, 2, 3, 4, 5]))
    await settings.addTodoItem({ id: 'hidden-link', text: '周日关联任务', date: '2020-01-05', completed: false, planId: 'plan-1', createdAt: '2020-01-01', updatedAt: '2020-01-01' })
    await remount({ initialTodoId: 'hidden-link' })
    expect(container.querySelector<HTMLTextAreaElement>('textarea')?.value).toBe('周日关联任务')
    expect(container.querySelector('.todo-day[data-date="2020-01-05"]')).not.toBeNull()
    await act(async () => button('取消').click())
    expect(container.querySelector('.todo-hidden-days-notice')?.textContent).toContain('正在临时显示整周')
    await act(async () => button('恢复筛选').click())
    expect(dates()).toHaveLength(5)
    expect(await settings.getTodoVisibleWeekdays()).toEqual([1, 2, 3, 4, 5])
  })

  it('temporarily reveals today on a hidden weekend, then returns to the filter on week navigation', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date(2026, 9, 10, 12))
    await act(async () => settings.saveTodoVisibleWeekdays([1, 2, 3, 4, 5]))
    await remount()
    expect(dates()).toHaveLength(5)
    expect(container.querySelector('.todo-hidden-days-notice')?.textContent).toContain('今天未在周视图中展示')
    await act(async () => button('今天').click())
    expect(container.querySelector('.todo-day.is-today')?.getAttribute('data-date')).toBe('2026-10-10')
    expect(await settings.getTodoVisibleWeekdays()).toEqual([1, 2, 3, 4, 5])
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="下一周"]')!.click())
    expect(dates()).toHaveLength(5)
  })

  it('keeps actual dates and weekly navigation correct across month boundaries', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date(2026, 8, 30, 12))
    await act(async () => settings.saveTodoVisibleWeekdays([2, 0]))
    await remount()
    expect(dates()).toEqual(['2026-09-29', '2026-10-04'])
    expect(container.querySelector('.todo-calendar-heading strong')?.textContent).toBe('2026年10月')
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="下一周"]')!.click())
    expect(dates()).toEqual(['2026-10-06', '2026-10-11'])
  })

  it('automatically updates today and is-today highlight on day change or window focus', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date(2026, 9, 13, 12)) // 2026-10-13 (Tuesday)
    await remount()
    expect(container.querySelector('.todo-day.is-today')?.getAttribute('data-date')).toBe('2026-10-13')

    // Advance time to Wednesday
    vi.setSystemTime(new Date(2026, 9, 14, 12)) // 2026-10-14 (Wednesday)
    await act(async () => {
      window.dispatchEvent(new Event('focus'))
    })
    expect(container.querySelector('.todo-day.is-today')?.getAttribute('data-date')).toBe('2026-10-14')
  })

  it('shows the in-page weekday picker on Windows, enforces at least one day, and rolls back on save failure', async () => {
    vi.spyOn(platform, 'isWindowsDesktop').mockReturnValue(true)
    const messages: string[] = []
    await act(async () => root.render(<TodoInterface query="" onMessage={(msg) => messages.push(msg)} />))

    const trigger = container.querySelector<HTMLButtonElement>('.todo-weekday-trigger')!
    expect(trigger).not.toBeNull()
    await act(async () => trigger.click())
    expect(container.querySelector('.todo-weekday-menu')).not.toBeNull()

    await act(async () => button('工作日').click())
    expect(dates()).toHaveLength(5)
    expect(await settings.getTodoVisibleWeekdays()).toEqual([1, 2, 3, 4, 5])

    // Unchecking down to 1 day disables the remaining checked box
    const checkboxes = () => [...container.querySelectorAll<HTMLInputElement>('.todo-weekday-options input[type="checkbox"]')]
    for (const index of [1, 2, 3, 4]) {
      await act(async () => checkboxes()[index].click())
    }
    expect(dates()).toHaveLength(1)
    expect(checkboxes()[0].checked).toBe(true)
    expect(checkboxes()[0].disabled).toBe(true)

    // Save failure reverts to last saved preference
    vi.spyOn(settings, 'saveTodoVisibleWeekdays').mockRejectedValueOnce(new Error('写入失败'))
    await act(async () => button('整周').click())
    expect(dates()).toHaveLength(1)
    expect(messages).toContain('展示日期保存失败，原设置已保留，请重试')
  })
})
