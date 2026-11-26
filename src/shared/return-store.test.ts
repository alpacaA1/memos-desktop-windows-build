import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  appendReturnWording, getReturnEntries, makeReturnEntry, RETURN_STORAGE_KEY,
  reviewReturnWording, saveReturnEntry, setReturnClaim, setReturnRevisit,
} from './return-store'

const invokeMock = vi.fn()
vi.mock('@tauri-apps/api/core', () => ({ invoke: (...args: unknown[]) => invokeMock(...args) }))

describe('Return store', () => {
  beforeEach(() => { localStorage.clear(); invokeMock.mockReset() })
  afterEach(() => {
    Reflect.deleteProperty(window, '__TAURI_INTERNALS__')
    vi.restoreAllMocks()
  })

  it('keeps a fragment complete without recognition, review or follow-up', async () => {
    const fragment = makeReturnEntry('  今天有点烦。  ')
    await saveReturnEntry(fragment)
    expect(await getReturnEntries()).toEqual([{ ...fragment, text: '今天有点烦。', claimedIds: [], reviews: [], wordings: [], revisit: false }])
    await saveReturnEntry(fragment)
    expect(await getReturnEntries()).toHaveLength(1)
  })

  it('never turns a closeness check or a new wording into a claim', async () => {
    const fragment = makeReturnEntry('你可能害怕不确定。', 'gpt')
    await saveReturnEntry(fragment)
    await reviewReturnWording(fragment.id, 'original', 'close')
    const updated = await appendReturnWording(fragment.id, '不确定时，我容易主动做点什么。', 'original')
    expect(updated.claimedIds).toEqual([])
    expect(updated.source).toBe('gpt')
    expect(updated.text).toBe(fragment.text)
    expect(updated.revisit).toBe(false)
  })

  it('allows competing wordings to be claimed together and withdrawn independently', async () => {
    const fragment = makeReturnEntry('我想继续聊。')
    await saveReturnEntry(fragment)
    await setReturnClaim(fragment.id, 'original', true)
    const updated = await appendReturnWording(fragment.id, '我也想安静一会儿。', 'original')
    const other = updated.wordings[0].id
    await setReturnClaim(fragment.id, other, true)
    await setReturnRevisit(fragment.id, true)
    const result = await setReturnClaim(fragment.id, 'original', false)
    expect(result.claimedIds).toEqual([other])
    expect(result.text).toBe(fragment.text)
    expect(result.wordings).toHaveLength(1)
    expect(result.revisit).toBe(true)
  })

  it('rejects broken references and corrupted storage rather than returning an empty list', async () => {
    const fragment = makeReturnEntry('有点失落。')
    await saveReturnEntry(fragment)
    await expect(setReturnClaim(fragment.id, 'missing', true)).rejects.toThrow('损坏')
    expect((await getReturnEntries())[0].claimedIds).toEqual([])
    localStorage.setItem(RETURN_STORAGE_KEY, '{broken')
    await expect(getReturnEntries()).rejects.toThrow('损坏')
  })

  it('rebases native edits onto a newer window commit without losing its review', async () => {
    Object.defineProperty(window, '__TAURI_INTERNALS__', { configurable: true, value: {} })
    const fragment = makeReturnEntry('有点空。')
    const otherReview = { id: 'other-review', wordingId: 'original', closeness: 'some', createdAt: '2026-10-08T10:00:00Z' }
    let attempts = 0
    invokeMock.mockImplementation(async (command: string, args?: { expectedSequence: number; entry: typeof fragment }) => {
      if (command === 'read_return_store') return { schemaVersion: 1, sequence: 1, entries: [fragment] }
      if (command === 'commit_return_entry') {
        attempts++
        if (attempts === 1) return { committed: false, view: { schemaVersion: 1, sequence: 2, entries: [{ ...fragment, reviews: [otherReview] }] } }
        expect(args?.expectedSequence).toBe(2)
        expect(args?.entry.reviews).toEqual([otherReview])
        return { committed: true, view: { schemaVersion: 1, sequence: 3, entries: [args!.entry] } }
      }
    })
    const saved = await setReturnClaim(fragment.id, 'original', true)
    expect(saved.claimedIds).toEqual(['original'])
    expect(saved.reviews).toHaveLength(1)
  })

  it('does not fall back to browser storage after a native read failure', async () => {
    await saveReturnEntry(makeReturnEntry('浏览器里的旧内容。'))
    Object.defineProperty(window, '__TAURI_INTERNALS__', { configurable: true, value: {} })
    invokeMock.mockRejectedValue(new Error('Return 日志缺页'))
    await expect(getReturnEntries()).rejects.toThrow('缺页')
  })
})
