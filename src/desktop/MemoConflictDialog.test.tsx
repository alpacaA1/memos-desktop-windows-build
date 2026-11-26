import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { describe, expect, it, vi } from 'vitest'
import { MemoConflictDialog } from './MemoConflictDialog'
import type { MemoConflict } from '../shared/local-record-store'

// @ts-expect-error React's test environment flag is not part of the DOM types.
globalThis.IS_REACT_ACT_ENVIRONMENT = true

const conflict: MemoConflict = { recordId: 'memo.md', versions: ['A', 'B'].map((body, index) => ({
  changeId: `head-${index}`, deviceId: `device-${index}`, memo: {
    id: 'memo.md', path: 'memo.md', body, tags: [], savedAt: '2026-10-02T00:00:00Z',
  },
})) }

describe('Memo conflict dialog', () => {
  it('keeps versions read-only, selects the chosen source and retains the draft after save failure', async () => {
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    const onResolve = vi.fn().mockRejectedValue(new Error('冲突版本已变化'))
    const onCancel = vi.fn()
    try {
      await act(async () => root.render(<MemoConflictDialog conflict={conflict} onCancel={onCancel} onResolve={onResolve} />))
      expect(container.querySelectorAll('textarea[readonly]')).toHaveLength(2)
      const buttons = () => Array.from(container.querySelectorAll('button'))
      await act(async () => buttons().find((button) => button.textContent === '使用此版本')!.click())
      const result = container.querySelector<HTMLTextAreaElement>('[aria-label="合并后的 Memo 正文"]')!
      expect(result.value).toBe('B')
      await act(async () => buttons().find((button) => button.textContent === '确认保留并同步')!.click())
      expect(onResolve).toHaveBeenCalledWith('head-1', 'B')
      expect(container.querySelector('[role="alert"]')?.textContent).toBe('冲突版本已变化')
      expect(result.value).toBe('B')
      await act(async () => buttons().find((button) => button.textContent === '取消')!.click())
      expect(onCancel).toHaveBeenCalledOnce()
    } finally {
      await act(async () => root.unmount())
      container.remove()
    }
  })
})
