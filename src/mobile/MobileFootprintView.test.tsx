// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MobileFootprintView } from './MobileFootprintView'
import type { PlaceItem, PlanTag, VisitItem } from '../shared/types'

const storeMocks = vi.hoisted(() => ({
  saveVisitItem: vi.fn(),
  createPlaceWithVisit: vi.fn(),
  savePlaceItem: vi.fn(),
  deletePlaceWithVisits: vi.fn(),
  deleteVisitItem: vi.fn(),
  mergePlaces: vi.fn(),
}))

vi.mock('../shared/footprint-store', async () => {
  const actual = await vi.importActual<typeof import('../shared/footprint-store')>('../shared/footprint-store')
  return {
    ...actual,
    saveVisitItem: storeMocks.saveVisitItem,
    createPlaceWithVisit: storeMocks.createPlaceWithVisit,
    savePlaceItem: storeMocks.savePlaceItem,
    deletePlaceWithVisits: storeMocks.deletePlaceWithVisits,
    deleteVisitItem: storeMocks.deleteVisitItem,
    mergePlaces: storeMocks.mergePlaces,
  }
})

const now = '2026-12-05T10:00:00Z'
const sampleTags: PlanTag[] = [
  { id: 'tag-coffee', name: '咖啡', hue: 36 },
  { id: 'tag-unused', name: '只给Plan用', hue: 215 },
]
const samplePlaces: PlaceItem[] = [
  {
    id: 'place-1',
    name: '平江路咖啡',
    tagIds: ['tag-coffee'],
    city: 'suzhou',
    area: '姑苏区',
    lat: 31.3145,
    lng: 120.6345,
    source: 'gps',
    note: '早上去人少',
    createdAt: now,
    updatedAt: now,
  },
]
const sampleVisits: VisitItem[] = [
  {
    id: 'visit-1',
    placeId: 'place-1',
    date: '2026-12-01',
    text: '冬日手冲',
    photoIds: [],
    companion: 'solo',
    createdAt: now,
    updatedAt: now,
  },
]

let container: HTMLDivElement
let root: Root

async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20))
  })
}

async function clickButton(textOrLabel: string) {
  const button = [...container.querySelectorAll('button')].find(
    (entry) => entry.getAttribute('aria-label') === textOrLabel || entry.textContent?.trim() === textOrLabel,
  )
  expect(button, `button "${textOrLabel}"`).toBeTruthy()
  await act(async () => {
    button!.click()
  })
  await flush()
}

async function setInputValue(selector: string, value: string) {
  const el = container.querySelector(selector) as HTMLInputElement | HTMLTextAreaElement | null
  expect(el, `input "${selector}"`).toBeTruthy()
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
  await act(async () => {
    Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, value)
    el!.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

describe('MobileFootprintView', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
    storeMocks.saveVisitItem.mockResolvedValue(sampleVisits[0])
    storeMocks.createPlaceWithVisit.mockResolvedValue({ place: samplePlaces[0], visit: sampleVisits[0] })
    storeMocks.deletePlaceWithVisits.mockResolvedValue(undefined)
    storeMocks.mergePlaces.mockResolvedValue(undefined)
    container = document.createElement('div')
    document.body.append(container)
    root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
  })

  it('scopes tag filter strip to tags used on places and opens place detail', async () => {
    await act(async () => {
      root.render(
        <MobileFootprintView
          places={samplePlaces}
          visits={sampleVisits}
          tags={sampleTags}
          busy={false}
          checkinTrigger={0}
          onChanged={vi.fn().mockResolvedValue(undefined)}
          onOpenLightbox={vi.fn()}
        />,
      )
    })
    await flush()

    const buttons = [...container.querySelectorAll('button')].map((b) => b.textContent?.trim())
    expect(buttons).toContain('咖啡')
    expect(buttons).not.toContain('只给Plan用')

    const placeBtn = [...container.querySelectorAll('button')].find((b) => b.textContent?.includes('平江路咖啡'))
    expect(placeBtn).toBeTruthy()
    await act(async () => placeBtn!.click())
    await flush()

    expect(container.textContent).toContain('早上去人少')
    expect(container.textContent).toContain('冬日手冲')
  })

  it('opens picker without default selection or automatic GPS lookup and creates new place on explicit choice', async () => {
    const getCurrentPosition = vi.fn()
    Object.defineProperty(navigator, 'geolocation', {
      configurable: true,
      value: { getCurrentPosition },
    })
    const onChanged = vi.fn().mockResolvedValue(undefined)

    await act(async () => {
      root.render(
        <MobileFootprintView
          places={samplePlaces}
          visits={sampleVisits}
          tags={sampleTags}
          busy={false}
          checkinTrigger={0}
          onChanged={onChanged}
          onOpenLightbox={vi.fn()}
        />,
      )
    })
    await flush()

    await clickButton('+ 打卡')
    expect(getCurrentPosition).not.toHaveBeenCalled()
    expect(container.textContent).toContain('请先选择或新建地点')
    expect(container.querySelector('input.mf-text-input')).toBeNull()

    const createBtn = [...container.querySelectorAll('button')].find((b) => b.textContent?.includes('新建地点'))
    expect(createBtn).toBeTruthy()
    await act(async () => createBtn!.click())
    await flush()

    await setInputValue('input.mf-text-input', '东方之门湖滨')
    await clickButton('用这个新地点打卡')
    expect((container.querySelector('input.mf-place-title-input') as HTMLInputElement | null)?.value).toBe('东方之门湖滨')

    await clickButton('保存')
    expect(storeMocks.createPlaceWithVisit).toHaveBeenCalledTimes(1)
    expect(storeMocks.createPlaceWithVisit.mock.calls[0][0]).toMatchObject({
      name: '东方之门湖滨',
      city: 'suzhou',
    })
    expect(onChanged).toHaveBeenCalledTimes(1)
  })

  it('edits an existing visit and requires confirmation before deleting a visit', async () => {
    const onChanged = vi.fn().mockResolvedValue(undefined)
    storeMocks.deleteVisitItem.mockResolvedValue(undefined)

    await act(async () => {
      root.render(
        <MobileFootprintView
          places={samplePlaces}
          visits={sampleVisits}
          tags={sampleTags}
          busy={false}
          checkinTrigger={0}
          onChanged={onChanged}
          onOpenLightbox={vi.fn()}
        />,
      )
    })
    await flush()

    const placeBtn = [...container.querySelectorAll('button')].find((b) => b.textContent?.includes('平江路咖啡'))
    expect(placeBtn).toBeTruthy()
    await act(async () => placeBtn!.click())
    await flush()

    // 编辑已有打卡
    await clickButton('编辑这次打卡')
    expect((container.querySelector('textarea.mf-checkin-textarea') as HTMLTextAreaElement | null)?.value).toBe('冬日手冲')
    await setInputValue('textarea.mf-checkin-textarea', '改成热拿铁')
    await clickButton('结伴')
    await clickButton('保存')

    expect(storeMocks.saveVisitItem).toHaveBeenCalledTimes(1)
    expect(storeMocks.saveVisitItem.mock.calls[0][0]).toMatchObject({
      id: 'visit-1',
      placeId: 'place-1',
      date: '2026-12-01',
      text: '改成热拿铁',
      companion: 'together',
    })

    // 删除打卡需二次确认
    await clickButton('删除这次打卡')
    expect(storeMocks.deleteVisitItem).not.toHaveBeenCalled()
    await clickButton('确认删除')
    expect(storeMocks.deleteVisitItem).toHaveBeenCalledWith('visit-1')
  })
})
