import { beforeEach, describe, expect, it, vi } from 'vitest'

const { invokeMock } = vi.hoisted(() => ({
  invokeMock: vi.fn(),
}))

vi.mock('@tauri-apps/api/core', () => ({
  invoke: invokeMock,
}))

vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn(async () => () => {}),
}))

import { handleExternalMemoCreated } from './external-memo-sync'

describe('handleExternalMemoCreated', () => {
  beforeEach(() => {
    localStorage.clear()
    invokeMock.mockReset()
    invokeMock.mockResolvedValue('/tmp/2026-12-14-100000.md')
  })

  it('writes markdown mirror, ensures folder, updates revision, and dispatches refresh in primary window', async () => {
    const events: string[] = []
    const onChanged = () => events.push('record_changed')
    const onFolders = () => events.push('folders_changed')
    window.addEventListener('memos_local_record_changed', onChanged)
    window.addEventListener('memos_folders_changed', onFolders)

    const memo = {
      id: 'mcp-1',
      path: '2026-12-14-100000.md',
      body: '观察世界还需要练习吗？当然！',
      tags: ['观察'],
      folder: 'later',
      sourceTitle: '观察世界还需要练习吗？当然！',
      sourceUrl: 'https://www.xiaohongshu.com/explore/6aaa8b6f000000000d02691f',
      savedAt: '2026-12-14T10:00:00Z',
      updatedAt: '2026-12-14T10:00:00Z',
    }

    await handleExternalMemoCreated({ memo, sequence: 12 }, true)

    window.removeEventListener('memos_local_record_changed', onChanged)
    window.removeEventListener('memos_folders_changed', onFolders)

    expect(JSON.parse(localStorage.getItem('memos_folders_list') || '[]')).toContain('later')
    expect(localStorage.getItem('memos_record_revision')).toBe('12')
    expect(invokeMock).toHaveBeenCalledWith(
      'save_local_memo',
      expect.objectContaining({
        filename: '2026-12-14-100000.md',
        record: memo,
      }),
    )
    expect(events).toContain('folders_changed')
    expect(events).toContain('record_changed')
  })

  it('only dispatches refresh in secondary window without duplicating markdown writes', async () => {
    const events: string[] = []
    const onChanged = () => events.push('record_changed')
    window.addEventListener('memos_local_record_changed', onChanged)

    await handleExternalMemoCreated(
      {
        memo: {
          id: 'mcp-2',
          path: '2026-12-14-100001.md',
          body: '第二条测试',
          tags: [],
          folder: 'later',
          savedAt: '2026-12-14T10:00:01Z',
        },
        sequence: 13,
      },
      false,
    )

    window.removeEventListener('memos_local_record_changed', onChanged)

    expect(invokeMock).not.toHaveBeenCalled()
    expect(events).toEqual(['record_changed'])
  })
})
