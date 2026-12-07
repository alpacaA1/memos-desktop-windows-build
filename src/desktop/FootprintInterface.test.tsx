// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { FootprintInterface } from './FootprintInterface'
import type { PlaceItem, PlanTag, VisitItem } from '../shared/types'

const mocks = vi.hoisted(() => ({
  getPlaceItems: vi.fn(),
  getVisitItems: vi.fn(),
  getPlanTags: vi.fn(),
  getRecordConflicts: vi.fn(),
  createPlaceWithVisit: vi.fn(),
  saveVisitItem: vi.fn(),
  savePlaceItem: vi.fn(),
  deletePlaceWithVisits: vi.fn(),
  deleteVisitItem: vi.fn(),
  mergePlaces: vi.fn(),
}))

vi.mock('../shared/footprint-store', async () => {
  const actual = await vi.importActual<typeof import('../shared/footprint-store')>('../shared/footprint-store')
  return {
    ...actual,
    getPlaceItems: mocks.getPlaceItems,
    getVisitItems: mocks.getVisitItems,
    createPlaceWithVisit: mocks.createPlaceWithVisit,
    saveVisitItem: mocks.saveVisitItem,
    savePlaceItem: mocks.savePlaceItem,
    deletePlaceWithVisits: mocks.deletePlaceWithVisits,
    deleteVisitItem: mocks.deleteVisitItem,
    mergePlaces: mocks.mergePlaces,
  }
})

vi.mock('../shared/settings', async () => {
  const actual = await vi.importActual<typeof import('../shared/settings')>('../shared/settings')
  return {
    ...actual,
    getPlanTags: mocks.getPlanTags,
    getPlanItems: vi.fn().mockResolvedValue([]),
  }
})

vi.mock('../shared/local-record-store', async () => {
  const actual = await vi.importActual<typeof import('../shared/local-record-store')>('../shared/local-record-store')
  return {
    ...actual,
    getRecordConflicts: mocks.getRecordConflicts,
  }
})

const now = '2026-12-05T10:00:00Z'
const sampleTags: PlanTag[] = [
  { id: 't-book', name: '书店', hue: 215 },
  { id: 't-coffee', name: '咖啡', hue: 36 },
  { id: 't-plan-only', name: '未用标签', hue: 150 },
]
const samplePlaces: PlaceItem[] = [
  {
    id: 'p-eslite',
    name: '诚品书店',
    tagIds: ['t-book'],
    city: 'suzhou',
    area: '工业园区',
    lat: 31.3204,
    lng: 120.7135,
    source: 'gps',
    note: '大步梯很好逛',
    createdAt: now,
    updatedAt: now,
  },
  {
    id: 'p-gusu',
    name: '平江路咖啡',
    tagIds: ['t-coffee'],
    city: 'suzhou',
    area: '姑苏区',
    lat: 31.3145,
    lng: 120.6345,
    source: 'gps',
    createdAt: now,
    updatedAt: now,
  },
  {
    id: 'p-outside',
    name: '昆山周庄',
    tagIds: [],
    city: 'other',
    area: '昆山',
    lat: 31.116,
    lng: 120.848,
    source: 'manual',
    createdAt: now,
    updatedAt: now,
  },
]
const sampleVisits: VisitItem[] = [
  {
    id: 'v-1',
    placeId: 'p-eslite',
    date: '2026-11-29',
    text: '挑了两本设计书',
    photoIds: [],
    companion: 'together',
    createdAt: '2026-11-29T10:00:00Z',
    updatedAt: '2026-11-29T10:00:00Z',
  },
  {
    id: 'v-2',
    placeId: 'p-gusu',
    date: '2026-12-05',
    text: '河边晒太阳',
    photoIds: [],
    companion: 'solo',
    createdAt: '2026-12-05T10:00:00Z',
    updatedAt: '2026-12-05T10:00:00Z',
  },
]

let container: HTMLDivElement
let root: Root

async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 25))
  })
}

async function waitUntil(predicate: () => boolean, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) break
    await flush()
  }
}

async function clickButton(label: string) {
  const button = [...container.querySelectorAll('button')].find(
    (el) => el.getAttribute('aria-label') === label || el.textContent?.trim() === label,
  )
  expect(button, `button "${label}"`).toBeTruthy()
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

describe('FootprintInterface (desktop)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
    mocks.getPlaceItems.mockResolvedValue(samplePlaces)
    mocks.getVisitItems.mockResolvedValue(sampleVisits)
    mocks.getPlanTags.mockResolvedValue(sampleTags)
    mocks.getRecordConflicts.mockResolvedValue([])
    mocks.createPlaceWithVisit.mockResolvedValue({ place: samplePlaces[0], visit: sampleVisits[0] })
    mocks.saveVisitItem.mockResolvedValue(sampleVisits[0])
    mocks.savePlaceItem.mockResolvedValue(samplePlaces[0])
    mocks.deletePlaceWithVisits.mockResolvedValue(undefined)
    mocks.mergePlaces.mockResolvedValue(undefined)
    container = document.createElement('div')
    document.body.append(container)
    root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
  })

  it('renders Suzhou map controls, scoped tags, and outside-Suzhou note', async () => {
    await act(async () => {
      root.render(<FootprintInterface query="" onMessage={vi.fn()} />)
    })
    await waitUntil(() => Boolean(container.querySelector('canvas.footprint-map-canvas')))

    expect(container.textContent).toContain('核心区')
    expect(container.textContent).toContain('全市区')
    expect(container.textContent).toContain('另有 1 处外地足迹不上图')
    const buttonTexts = [...container.querySelectorAll('button')].map((b) => b.textContent?.trim())
    expect(buttonTexts).toContain('书店')
    expect(buttonTexts).toContain('咖啡')
    expect(buttonTexts).not.toContain('未用标签')
  })

  it('switches to Places tab, filters by area, and opens full-page Place detail', async () => {
    await act(async () => {
      root.render(<FootprintInterface query="" onMessage={vi.fn()} />)
    })
    await flush()

    const placesTab = [...container.querySelectorAll<HTMLButtonElement>('button[role="tab"]')].find((b) => b.textContent?.includes('地点'))
    expect(placesTab).toBeTruthy()
    await act(async () => placesTab!.click())
    await flush()

    await clickButton('工业园区')
    expect(container.textContent).toContain('诚品书店')
    expect(container.textContent).not.toContain('平江路咖啡')

    const card = container.querySelector('.fp-place-card') as HTMLElement | null
    expect(card).toBeTruthy()
    await act(async () => card!.click())
    await flush()

    expect(container.textContent).toContain('← 返回足迹')
    expect(container.textContent).toContain('大步梯很好逛')
    expect(container.textContent).toContain('挑了两本设计书')
    expect(container.textContent).toContain('结伴')
  })

  it('opens right-click context menu on map and creates a new place + visit atomically', async () => {
    const onMessage = vi.fn()
    await act(async () => {
      root.render(<FootprintInterface query="" onMessage={onMessage} />)
    })
    await waitUntil(() => Boolean(container.querySelector('canvas.footprint-map-canvas')))

    const canvas = container.querySelector('canvas.footprint-map-canvas') as HTMLCanvasElement | null
    expect(canvas).toBeTruthy()
    await act(async () => {
      canvas!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 200, clientY: 160 }))
    })
    await flush()

    expect(container.textContent).toContain('+ 在这里新增地点')
    expect(container.textContent).toContain('⊙ 在这里补一次打卡')
    expect(container.textContent).toContain('复制坐标')

    await clickButton('+ 在这里新增地点')
    await setInputValue('.fp-field input[required]', '双塔市集')
    await setInputValue('.fp-modal textarea', '买了蛋饼和咖啡')

    const form = container.querySelector('.fp-modal') as HTMLFormElement | null
    expect(form).toBeTruthy()
    await act(async () => {
      form!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    })
    await flush()

    expect(mocks.createPlaceWithVisit).toHaveBeenCalledTimes(1)
    expect(mocks.createPlaceWithVisit.mock.calls[0][0]).toMatchObject({
      name: '双塔市集',
      source: 'manual',
    })
    expect(mocks.createPlaceWithVisit.mock.calls[0][1]).toMatchObject({
      text: '买了蛋饼和咖啡',
    })
    expect(onMessage).toHaveBeenCalledWith('已新增地点「双塔市集」并打卡')
  })

  it('prefills new place and visit from a Plan item when bridged via 去过了，打个卡', async () => {
    const onConsume = vi.fn()
    const plan = {
      id: 'plan-suzhou-1',
      title: '逛拙政园',
      note: '早起避开旅行团',
      reflection: '荷花池边坐了很久',
      companion: 'together' as const,
      completed: true,
      completedDate: '2026-11-20',
      photoIds: [],
      tagIds: ['t-book'],
      createdAt: now,
      updatedAt: now,
    }
    await act(async () => {
      root.render(
        <FootprintInterface
          query=""
          onMessage={vi.fn()}
          initialPlanToCheckin={plan}
          onConsumePlanCheckin={onConsume}
        />,
      )
    })
    await waitUntil(() => Boolean(container.querySelector('.fp-modal')))

    expect(onConsume).toHaveBeenCalledTimes(1)
    expect((container.querySelector('.fp-field input[required]') as HTMLInputElement | null)?.value).toBe('逛拙政园')
    expect((container.querySelector('.fp-modal textarea') as HTMLTextAreaElement | null)?.value).toBe('荷花池边坐了很久')

    const form = container.querySelector('.fp-modal') as HTMLFormElement
    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    })
    await flush()

    expect(mocks.createPlaceWithVisit).toHaveBeenCalledTimes(1)
    expect(mocks.createPlaceWithVisit.mock.calls[0][0]).toMatchObject({
      name: '逛拙政园',
      tagIds: ['t-book'],
      note: '早起避开旅行团',
    })
    expect(mocks.createPlaceWithVisit.mock.calls[0][1]).toMatchObject({
      date: '2026-11-20',
      companion: 'together',
      text: '荷花池边坐了很久',
      planId: 'plan-suzhou-1',
    })
  })
})
