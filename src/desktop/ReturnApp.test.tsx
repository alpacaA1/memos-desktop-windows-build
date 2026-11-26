import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ReturnApp } from './ReturnApp'
import { getReturnEntries, makeReturnEntry, RETURN_STORAGE_KEY, saveReturnEntry } from '../shared/return-store'
import * as returnStore from '../shared/return-store'

// @ts-expect-error React test environment flag
globalThis.IS_REACT_ACT_ENVIRONMENT = true
const invokeMock = vi.fn()
vi.mock('@tauri-apps/api/core', () => ({ invoke: (...args: unknown[]) => invokeMock(...args) }))

function typeInto(input: HTMLTextAreaElement, value: string) {
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(input, value)
  input.dispatchEvent(new Event('input', { bubbles: true }))
}

describe('Return interface', () => {
  let container: HTMLDivElement
  let root: ReturnType<typeof createRoot>
  const button = (text: string) => [...container.querySelectorAll<HTMLButtonElement>('button')].find((item) => item.textContent === text)!
  beforeEach(() => {
    localStorage.clear(); sessionStorage.clear(); invokeMock.mockReset()
    container = document.createElement('div'); document.body.appendChild(container)
    root = createRoot(container)
  })
  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove(); Reflect.deleteProperty(window, '__TAURI_INTERNALS__'); vi.restoreAllMocks()
  })

  it('captures one sentence without forcing a check and ignores IME submission', async () => {
    await act(async () => root.render(<ReturnApp capture />))
    const textarea = container.querySelector<HTMLTextAreaElement>('textarea')!
    await act(async () => typeInto(textarea, '下午那件事，现在想想有点失落。'))
    await act(async () => textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', metaKey: true, isComposing: true, bubbles: true })))
    expect(await getReturnEntries()).toEqual([])
    await act(async () => textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', metaKey: true, bubbles: true })))
    expect((await getReturnEntries())[0].text).toBe('下午那件事，现在想想有点失落。')
    expect(textarea.value).toBe('')
    expect(container.textContent).not.toContain('核对这句话')
    expect(container.querySelector('[role="status"]')?.textContent).toBe('已留下。')
  })

  it('preserves the draft and does not hide the native window when saving fails', async () => {
    Object.defineProperty(window, '__TAURI_INTERNALS__', { configurable: true, value: {} })
    invokeMock.mockRejectedValue(new Error('Return 日志不可读'))
    await act(async () => root.render(<ReturnApp capture />))
    const textarea = container.querySelector<HTMLTextAreaElement>('textarea')!
    await act(async () => typeInto(textarea, '这句不要丢。'))
    await act(async () => container.querySelector<HTMLButtonElement>('[type="submit"]')!.click())
    expect(textarea.value).toBe('这句不要丢。')
    expect(sessionStorage.getItem('return-capture-text')).toBe('这句不要丢。')
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('日志不可读')
    expect(invokeMock.mock.calls.some(([command]) => command === 'hide_window')).toBe(false)
  })

  it('saves an embedded native capture and returns to the page without hiding the main window', async () => {
    Object.defineProperty(window, '__TAURI_INTERNALS__', { configurable: true, value: {} })
    const entries: returnStore.ReturnEntry[] = []
    vi.spyOn(returnStore, 'getReturnEntries').mockImplementation(async () => [...entries])
    const save = vi.spyOn(returnStore, 'saveReturnEntry').mockImplementation(async (entry) => { entries.push(entry); return entry })
    await act(async () => root.render(<ReturnApp embedded />))
    await act(async () => button('留一句').click())
    await act(async () => typeInto(container.querySelector<HTMLTextAreaElement>('#return-capture-text')!, '只需要留一下。'))
    await act(async () => container.querySelector<HTMLButtonElement>('[type="submit"]')!.click())
    expect(save).toHaveBeenCalledTimes(1)
    expect(container.querySelector('.return-reflection.return-page')).not.toBeNull()
    expect(sessionStorage.getItem('return-capture-text')).toBeNull()
    expect(invokeMock.mock.calls.some(([command]) => command === 'hide_window' || command === 'open_return_window')).toBe(false)
    await act(async () => button('看看留下的话 →').click())
    expect(container.querySelector('.return-sentence')?.textContent).toBe('只需要留一下。')
  })

  it('keeps fragment-only home empty and requires active recognition after a check', async () => {
    const fragment = makeReturnEntry('你可能在确认关系。', 'gpt')
    await saveReturnEntry(fragment)
    await act(async () => root.render(<ReturnApp />))
    expect(container.textContent).toContain('这里可以先空着。')
    expect(container.textContent).not.toContain('还想再看看')
    expect(container.querySelectorAll('.return-sentence-row')).toHaveLength(0)
    await act(async () => button('看看留下的话 →').click())
    await act(async () => container.querySelector<HTMLButtonElement>('.return-sentence-row')!.click())
    await act(async () => button('很像').click())
    expect((await getReturnEntries())[0].claimedIds).toEqual([])
    await act(async () => button('暂时认领这句').click())
    expect((await getReturnEntries())[0].claimedIds).toEqual(['original'])
    await act(async () => typeInto(container.querySelector<HTMLTextAreaElement>('#return-own-wording')!, '我更在意不知道现在是什么状态。'))
    await act(async () => button('保留这句话').click())
    const saved = (await getReturnEntries())[0]
    expect(saved.text).toBe(fragment.text)
    expect(saved.wordings[0].text).toBe('我更在意不知道现在是什么状态。')
    expect(saved.claimedIds).toEqual(['original'])
    expect(container.querySelector('.return-detail-sentence')?.textContent).toBe(saved.wordings[0].text)
    await act(async () => button('暂时认领这句').click())
    expect((await getReturnEntries())[0].claimedIds).toHaveLength(2)
    await act(async () => button('← 返回').click())
    await act(async () => button('← 回看').click())
    expect(container.querySelectorAll('.return-sentence-row')).toHaveLength(2)
  })

  it('shows a read error without pretending corrupted data is an empty space', async () => {
    localStorage.setItem(RETURN_STORAGE_KEY, 'broken')
    await act(async () => root.render(<ReturnApp />))
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('损坏')
    expect(container.textContent).not.toContain('这里可以先空着。')
  })
})
