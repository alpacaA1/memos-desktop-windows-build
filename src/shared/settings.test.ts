import { beforeEach, describe, expect, it } from 'vitest'
import {
  FLOATING_LAUNCHER_ENABLED_KEY,
  FLOATING_LAUNCHER_SITE_PREFIX,
  getFloatingLauncherSettings,
  getMemoSortPreference,
  getMemoTypographyPreferences,
  getTodoVisibleWeekdays,
  hideFloatingLauncherOnSite,
  saveMemoSortPreference,
  saveMemoTypographyPreferences,
  setFloatingLauncherEnabled,
  saveTodoVisibleWeekdays,
  showFloatingLauncherOnSite,
} from './settings'

let storageData: Record<string, unknown>

beforeEach(() => {
  storageData = {}
  globalThis.chrome = {
    storage: {
      local: {
        get: async (key: string | null) => (
          key === null ? { ...storageData } : { [key]: storageData[key] }
        ),
        set: async (items: Record<string, unknown>) => {
          Object.assign(storageData, items)
        },
        remove: async (key: string) => {
          delete storageData[key]
        },
      },
    },
  } as unknown as typeof chrome
})

describe('local Todo view preferences', () => {
  it('defaults to the full week and recovers from malformed saved values', async () => {
    for (const value of [undefined, [], [9], ['1'], null, 'workdays']) {
      storageData.memos_todo_visible_weekdays = value
      await expect(getTodoVisibleWeekdays()).resolves.toEqual([1, 2, 3, 4, 5, 6, 0])
    }
  })
  it('normalizes weekday order and keeps the preference separate from records and settings', async () => {
    storageData.memos_settings = { localMemosDir: '/notes' }
    storageData.memos_todo_items = [{ id: 'keep', date: '2026-10-10' }]
    await saveTodoVisibleWeekdays([0, 3, 1, 3])
    await expect(getTodoVisibleWeekdays()).resolves.toEqual([1, 3, 0])
    expect(storageData.memos_settings).toEqual({ localMemosDir: '/notes' })
    expect(storageData.memos_todo_items).toEqual([{ id: 'keep', date: '2026-10-10' }])
  })
  it('rejects empty or invalid choices without overwriting the last saved preference', async () => {
    await saveTodoVisibleWeekdays([1, 2, 3, 4, 5])
    for (const value of [[], [-1], [1, 7], [1.5]]) await expect(saveTodoVisibleWeekdays(value)).rejects.toThrow()
    await expect(getTodoVisibleWeekdays()).resolves.toEqual([1, 2, 3, 4, 5])
  })
})

describe('floating launcher settings', () => {
  it('defaults to enabled with no hidden sites', async () => {
    await expect(getFloatingLauncherSettings()).resolves.toEqual({
      enabled: true,
      hiddenSites: [],
    })
  })

  it('filters invalid hidden site entries', async () => {
    storageData[FLOATING_LAUNCHER_ENABLED_KEY] = false
    storageData[`${FLOATING_LAUNCHER_SITE_PREFIX}${encodeURIComponent('example.com')}`] = true
    storageData[`${FLOATING_LAUNCHER_SITE_PREFIX}not-hidden`] = false
    storageData[`${FLOATING_LAUNCHER_SITE_PREFIX}%E0%A4%A`] = true

    await expect(getFloatingLauncherSettings()).resolves.toEqual({
      enabled: false,
      hiddenSites: ['example.com'],
    })
  })

  it('preserves hidden sites when toggling globally', async () => {
    const siteKey = `${FLOATING_LAUNCHER_SITE_PREFIX}${encodeURIComponent('example.com')}`
    storageData[siteKey] = true

    await setFloatingLauncherEnabled(false)

    expect(storageData[FLOATING_LAUNCHER_ENABLED_KEY]).toBe(false)
    expect(storageData[siteKey]).toBe(true)
  })

  it('adds sites once and can restore them', async () => {
    await hideFloatingLauncherOnSite('b.example.com')
    await hideFloatingLauncherOnSite('a.example.com')
    await hideFloatingLauncherOnSite('b.example.com')

    await expect(getFloatingLauncherSettings()).resolves.toEqual({
      enabled: true,
      hiddenSites: ['a.example.com', 'b.example.com'],
    })

    await showFloatingLauncherOnSite('a.example.com')

    await expect(getFloatingLauncherSettings()).resolves.toEqual({
      enabled: true,
      hiddenSites: ['b.example.com'],
    })
  })
})

describe('saved memo local storage operations', () => {
  it('adds and updates local memos properly', async () => {
    const { addSavedMemo, getSavedMemos, updateSavedMemo, deleteSavedMemo } = await import('./settings')

    const memo1 = await addSavedMemo({
      path: '2026-09-21-0001.md',
      body: 'First memo',
      tags: ['tag1'],
      savedAt: '2026-09-21T00:00:00Z',
    })

    expect(memo1.id).toBeDefined()
    expect(memo1.body).toBe('First memo')

    const list1 = await getSavedMemos()
    expect(list1).toHaveLength(1)
    expect(list1[0].body).toBe('First memo')

    // Update in-place
    const updated = await updateSavedMemo(memo1.id!, { body: 'Updated first memo' })
    expect(updated?.body).toBe('Updated first memo')

    const list2 = await getSavedMemos()
    expect(list2[0].body).toBe('Updated first memo')

    // Add with same id updates existing
    await addSavedMemo({
      id: memo1.id,
      path: memo1.path,
      body: 'Updated again via addSavedMemo',
      tags: ['tag1'],
      savedAt: '2026-09-21T00:00:00Z',
    })

    const list3 = await getSavedMemos()
    expect(list3).toHaveLength(1)
    expect(list3[0].body).toBe('Updated again via addSavedMemo')

    // Delete
    await deleteSavedMemo(memo1.id!)
    const list4 = await getSavedMemos()
    expect(list4).toHaveLength(0)
  })
})

describe('plan item storage', () => {
  it('keeps fixed event dates, personal dates, and completed memories on one item', async () => {
    const { addPlanItem, getPlanItems, updatePlanItem, deletePlanItem } = await import('./settings')
    const item = {
      id: 'plan-1', title: '看电影', note: '', companion: 'undecided' as const,
      eventDate: '2026-10-04', completed: false, reflection: '', photoIds: [], tagIds: [],
      createdAt: '2026-09-29T00:00:00Z', updatedAt: '2026-09-29T00:00:00Z',
    }
    await addPlanItem(item)
    await updatePlanItem(item.id, {
      plannedDate: '2026-10-04', completed: true, completedDate: '2026-10-04',
      reflection: '看完了', photoIds: ['photo-1'],
    })
    expect(await getPlanItems()).toMatchObject([{
      id: 'plan-1', eventDate: '2026-10-04', plannedDate: '2026-10-04',
      completed: true, reflection: '看完了', photoIds: ['photo-1'],
    }])
    await deletePlanItem(item.id)
    expect(await getPlanItems()).toEqual([])
  })

  it('loads older items without tags and keeps created tags available', async () => {
    const { addPlanTag, getPlanItems, getPlanTags } = await import('./settings')
    storageData.memos_plan_items = [{
      id: 'old-plan', title: '旧事项', note: '', companion: 'undecided', completed: false,
      reflection: '', photoIds: [], createdAt: '2026-09-29T00:00:00Z', updatedAt: '2026-09-29T00:00:00Z',
    }]
    expect((await getPlanItems())[0].tagIds).toEqual([])

    await addPlanTag({ id: 'tag-1', name: '打鼓', hue: 215 })
    expect(await getPlanTags()).toEqual([{ id: 'tag-1', name: '打鼓', hue: 215 }])
  })
})

describe('memo sort and typography preferences', () => {
  it('persists memo sort preferences locally and falls back on malformed values', async () => {
    await expect(getMemoSortPreference()).resolves.toEqual({ field: 'savedAt', direction: 'desc' })
    await saveMemoSortPreference({ field: 'title', direction: 'asc' })
    await expect(getMemoSortPreference()).resolves.toEqual({ field: 'title', direction: 'asc' })

    storageData.memos_sort_preference = { field: 'invalid', direction: 'up' }
    await expect(getMemoSortPreference()).resolves.toEqual({ field: 'savedAt', direction: 'desc' })
  })

  it('persists memo typography preferences including local UI and Memo fonts and rejects invalid values', async () => {
    await expect(getMemoTypographyPreferences()).resolves.toEqual({ fontFamily: 'system', fontSize: 17 })
    await saveMemoTypographyPreferences({ fontFamily: 'serif', fontSize: 18 })
    await expect(getMemoTypographyPreferences()).resolves.toEqual({ fontFamily: 'serif', fontSize: 18 })

    await saveMemoTypographyPreferences({ uiFontFamily: 'LXGW WenKai', fontFamily: '微软雅黑', fontSize: 16 })
    await expect(getMemoTypographyPreferences()).resolves.toEqual({
      uiFontFamily: 'LXGW WenKai',
      fontFamily: '微软雅黑',
      fontSize: 16,
    })

    await expect(
      saveMemoTypographyPreferences({ fontFamily: 'serif', fontSize: 22 as 17 }),
    ).rejects.toThrow()
    await expect(
      saveMemoTypographyPreferences({ uiFontFamily: 'Bad;Font', fontFamily: 'system', fontSize: 17 }),
    ).rejects.toThrow()
    await expect(
      saveMemoTypographyPreferences({ fontFamily: '.SF NS', fontSize: 17 }),
    ).rejects.toThrow()
    await expect(getMemoTypographyPreferences()).resolves.toEqual({
      uiFontFamily: 'LXGW WenKai',
      fontFamily: '微软雅黑',
      fontSize: 16,
    })
  })
})

describe('nested memo folders', () => {
  it('normalizes multi-level folder paths and auto-registers missing ancestors', async () => {
    const {
      getMemoFolderAncestors,
      getMemoFolderBaseName,
      getMemoFolderParent,
      getMemoFolders,
      normalizeMemoFolderName,
      saveMemoFolders,
    } = await import('./settings')

    expect(normalizeMemoFolderName(' Examples / 11 / ')).toBe('Examples/11')
    expect(normalizeMemoFolderName('a//../b/./c')).toBe('a/b/c')
    expect(getMemoFolderParent('Examples/11')).toBe('Examples')
    expect(getMemoFolderParent('Examples')).toBeNull()
    expect(getMemoFolderBaseName('Examples/11')).toBe('11')
    expect(getMemoFolderAncestors('Examples/11/Deep')).toEqual(['Examples', 'Examples/11'])

    const saved = await saveMemoFolders(['Examples/11', 'Guide', '全部/illegal'])
    expect(saved).toEqual(['Examples', 'Examples/11', 'Guide'])
    await expect(getMemoFolders()).resolves.toEqual(['Examples', 'Examples/11', 'Guide'])
  })

  it('renames and deletes parent folders together with subfolders and memos atomically', async () => {
    const {
      addSavedMemo,
      deleteMemoFolder,
      getMemoFolders,
      getSavedMemos,
      renameMemoFolder,
      saveMemoFolders,
    } = await import('./settings')

    await saveMemoFolders(['Examples', 'Examples/11', 'Examples/11/Deep', 'Guide'])
    await addSavedMemo({ id: 'm1', path: 'm1.md', body: 'Root', tags: [], folder: 'Examples', savedAt: '2026-10-01T00:00:00Z' })
    await addSavedMemo({ id: 'm2', path: 'm2.md', body: 'Child', tags: [], folder: 'Examples/11', savedAt: '2026-10-02T00:00:00Z' })
    await addSavedMemo({ id: 'm3', path: 'm3.md', body: 'Deep', tags: [], folder: 'Examples/11/Deep', savedAt: '2026-10-03T00:00:00Z' })
    await addSavedMemo({ id: 'm4', path: 'm4.md', body: 'Other', tags: [], folder: 'Guide', savedAt: '2026-10-04T00:00:00Z' })

    // Cannot move a folder into its own descendant
    await expect(renameMemoFolder('Examples', 'Examples/11/Loop')).rejects.toThrow('不能将文件夹移入自身或子文件夹')

    // Rename parent folder -> updates all descendants & memos
    const renamed = await renameMemoFolder('Examples', 'Demos')
    expect(renamed.folders).toEqual(['Demos', 'Demos/11', 'Demos/11/Deep', 'Guide'])
    expect(renamed.updatedMemos.map((m) => [m.id, m.folder]).sort()).toEqual([
      ['m1', 'Demos'],
      ['m2', 'Demos/11'],
      ['m3', 'Demos/11/Deep'],
    ])

    // Move subfolder to root
    const moved = await renameMemoFolder('Demos/11', '11')
    expect(moved.folders).toEqual(['Demos', '11', '11/Deep', 'Guide'])
    expect((await getSavedMemos()).find((m) => m.id === 'm3')?.folder).toBe('11/Deep')

    // Delete folder with subfolder -> clears folder on both without deleting memos
    const deleted = await deleteMemoFolder('11')
    expect(deleted.folders).toEqual(['Demos', 'Guide'])
    await expect(getMemoFolders()).resolves.toEqual(['Demos', 'Guide'])
    const memos = await getSavedMemos()
    expect(memos).toHaveLength(4)
    expect(memos.find((m) => m.id === 'm2')?.folder).toBeUndefined()
    expect(memos.find((m) => m.id === 'm3')?.folder).toBeUndefined()
    expect(memos.find((m) => m.id === 'm1')?.folder).toBe('Demos')
  })

  it('batch moves and batch deletes memos strictly by both ID and path', async () => {
    const {
      deleteMemosBatch,
      getSavedMemos,
      moveMemosToFolder,
    } = await import('./settings')

    storageData.memos_saved_list = [
      { id: 'id-a', path: 'same.md', body: 'A', tags: [], folder: 'Daily', savedAt: '2026-10-01T00:00:00Z' },
      { id: 'id-b', path: 'same.md', body: 'B', tags: [], folder: 'Daily', savedAt: '2026-10-02T00:00:00Z' },
      { id: 'id-c', path: 'c.md', body: 'C', tags: [], folder: 'Daily', savedAt: '2026-10-03T00:00:00Z' },
    ]

    const moved = await moveMemosToFolder([{ id: 'id-a', path: 'same.md' }], 'Daily/11月 W3')
    expect(moved.map((m) => [m.id, m.folder])).toEqual([['id-a', 'Daily/11月 W3']])
    const afterMove = await getSavedMemos()
    expect(afterMove.find((m) => m.id === 'id-b')?.folder).toBe('Daily')

    await expect(
      moveMemosToFolder([{ id: 'id-missing', path: 'same.md' }], 'Notes'),
    ).rejects.toThrow('选中的 Memo 已发生变化')

    const removed = await deleteMemosBatch([{ id: 'id-a', path: 'same.md' }, { id: 'id-c', path: 'c.md' }])
    expect(removed.map((m) => m.id)).toEqual(['id-a', 'id-c'])
    expect((await getSavedMemos()).map((m) => m.id)).toEqual(['id-b'])
  })
})
