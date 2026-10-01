import { beforeEach, describe, expect, it } from 'vitest'
import {
  FLOATING_LAUNCHER_ENABLED_KEY,
  FLOATING_LAUNCHER_SITE_PREFIX,
  getFloatingLauncherSettings,
  hideFloatingLauncherOnSite,
  setFloatingLauncherEnabled,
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
