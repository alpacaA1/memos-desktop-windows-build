import { getRecordList, mutateRecordList, mutateRecordLists } from './local-record-store'
import { roundCoord } from './footprint-geo'
import type { PlaceItem, VisitItem } from './types'

export async function getPlaceItems(): Promise<PlaceItem[]> {
  return getRecordList('place')
}

export async function getVisitItems(): Promise<VisitItem[]> {
  return getRecordList('visit')
}

function normalizePlace(place: PlaceItem): PlaceItem {
  const next: PlaceItem = {
    ...place,
    name: place.name.trim(),
    city: place.city.trim(),
    tagIds: [...new Set(place.tagIds || [])],
    lat: roundCoord(place.lat),
    lng: roundCoord(place.lng),
    updatedAt: new Date().toISOString(),
  }
  if (!next.area?.trim()) delete next.area
  else next.area = next.area.trim()
  if (!next.note?.trim()) delete next.note
  else next.note = next.note.trim()
  if (!next.sourceUrl?.trim()) delete next.sourceUrl
  else next.sourceUrl = next.sourceUrl.trim()
  if (next.accuracyM === undefined || !Number.isFinite(next.accuracyM) || next.accuracyM < 0) {
    delete next.accuracyM
  } else {
    next.accuracyM = Math.round(next.accuracyM)
  }
  if (!next.mergedInto) delete next.mergedInto
  return next
}

function normalizeVisit(visit: VisitItem): VisitItem {
  const next: VisitItem = {
    ...visit,
    photoIds: [...new Set(visit.photoIds || [])],
    updatedAt: new Date().toISOString(),
  }
  if (!next.text?.trim()) delete next.text
  else next.text = next.text.trim()
  if (!next.planId) delete next.planId
  return next
}

export async function savePlaceItem(place: PlaceItem): Promise<PlaceItem> {
  const normalized = normalizePlace(place)
  return mutateRecordList('place', (list) => {
    const exists = list.some((item) => item.id === normalized.id)
    return {
      list: exists ? list.map((item) => (item.id === normalized.id ? normalized : item)) : [normalized, ...list],
      result: normalized,
    }
  })
}

export async function saveVisitItem(visit: VisitItem): Promise<VisitItem> {
  const normalized = normalizeVisit(visit)
  return mutateRecordList('visit', (list) => {
    const exists = list.some((item) => item.id === normalized.id)
    return {
      list: exists ? list.map((item) => (item.id === normalized.id ? normalized : item)) : [normalized, ...list],
      result: normalized,
    }
  })
}

/** 原子提交：新建地点与首次打卡写入同一原生日志事务 */
export async function createPlaceWithVisit(
  place: PlaceItem,
  visit: VisitItem,
): Promise<{ place: PlaceItem; visit: VisitItem }> {
  const nextPlace = normalizePlace(place)
  const nextVisit = normalizeVisit({ ...visit, placeId: nextPlace.id })
  return mutateRecordLists(['place', 'visit'], (lists) => {
    const placeExists = lists.place.some((item) => item.id === nextPlace.id)
    const visitExists = lists.visit.some((item) => item.id === nextVisit.id)
    return {
      lists: {
        place: placeExists
          ? lists.place.map((item) => (item.id === nextPlace.id ? nextPlace : item))
          : [nextPlace, ...lists.place],
        visit: visitExists
          ? lists.visit.map((item) => (item.id === nextVisit.id ? nextVisit : item))
          : [nextVisit, ...lists.visit],
      },
      result: { place: nextPlace, visit: nextVisit },
    }
  })
}

export async function deleteVisitItem(visitId: string): Promise<void> {
  await mutateRecordList('visit', (list) => ({
    list: list.filter((item) => item.id !== visitId),
    result: undefined,
  }))
}

/** 原子删除地点及其下属全部打卡（含已归并重定向到该地点的打卡） */
export async function deletePlaceWithVisits(placeId: string): Promise<void> {
  await mutateRecordLists(['place', 'visit'], (lists) => {
    const redirectIds = new Set<string>([placeId])
    let expanded = true
    while (expanded) {
      expanded = false
      for (const place of lists.place) {
        if (place.mergedInto && redirectIds.has(place.mergedInto) && !redirectIds.has(place.id)) {
          redirectIds.add(place.id)
          expanded = true
        }
      }
    }
    return {
      lists: {
        place: lists.place.filter((item) => !redirectIds.has(item.id)),
        visit: lists.visit.filter((item) => !redirectIds.has(item.placeId)),
      },
      result: undefined,
    }
  })
}

/**
 * 原子合并地点：将 sourcePlaceId 合并进 targetPlaceId。
 * - 将 source 及其已有重定向链下的打卡改挂到 target
 * - 将 source.mergedInto 设为 target（保留重定向记录，兜底离线并发打卡不孤儿）
 * - 合并 source 的标签到 target
 */
export async function mergePlaces(sourcePlaceId: string, targetPlaceId: string): Promise<void> {
  if (sourcePlaceId === targetPlaceId) throw new Error('不能将地点合并到自身')
  await mutateRecordLists(['place', 'visit'], (lists) => {
    const source = lists.place.find((item) => item.id === sourcePlaceId)
    const target = lists.place.find((item) => item.id === targetPlaceId && !item.mergedInto)
    if (!source || !target) throw new Error('待合并的地点不存在或已合并')
    const now = new Date().toISOString()
    const mergedTags = [...new Set([...target.tagIds, ...source.tagIds])]
    const nextPlaces = lists.place.map((item) => {
      if (item.id === targetPlaceId) {
        return { ...item, tagIds: mergedTags, updatedAt: now }
      }
      if (item.id === sourcePlaceId || item.mergedInto === sourcePlaceId) {
        return { ...item, mergedInto: targetPlaceId, updatedAt: now }
      }
      return item
    })
    const redirectedIds = new Set(
      nextPlaces.filter((item) => item.id === sourcePlaceId || item.mergedInto === targetPlaceId).map((item) => item.id),
    )
    const nextVisits = lists.visit.map((visit) => (
      redirectedIds.has(visit.placeId)
        ? { ...visit, placeId: targetPlaceId, updatedAt: now }
        : visit
    ))
    return {
      lists: { place: nextPlaces, visit: nextVisits },
      result: undefined,
    }
  })
}

export interface PlaceSummary {
  place: PlaceItem
  visits: VisitItem[]
  visitCount: number
  firstVisitDate?: string
  lastVisitDate?: string
}

export interface FootprintProjection {
  /** 过滤掉已合并重定向（mergedInto）的有效地点 */
  activePlaces: PlaceItem[]
  summaries: PlaceSummary[]
  summaryByPlaceId: Map<string, PlaceSummary>
  /** 全部打卡按日期降序、同日按 createdAt 降序排列，附带归并后的最终地点 */
  recentVisits: Array<{ visit: VisitItem; place: PlaceItem | null; resolvedPlaceId: string }>
  resolvePlaceId: (placeId: string) => string
}

/**
 * 投影足迹派生数据（不落库，现算）：
 * - 自动沿着 mergedInto 链归并离线并发打卡，带防环保护
 * - 计算每个地点的来过次数、首次与最近日期
 */
export function projectFootprintData(places: PlaceItem[], visits: VisitItem[]): FootprintProjection {
  const byId = new Map(places.map((place) => [place.id, place]))

  const resolvePlaceId = (startId: string): string => {
    let current = startId
    const seen = new Set<string>([current])
    while (true) {
      const next = byId.get(current)?.mergedInto
      if (!next || seen.has(next) || !byId.has(next)) return current
      seen.add(next)
      current = next
    }
  }

  const activePlaces = places.filter((place) => !place.mergedInto)
  const visitsMap = new Map<string, VisitItem[]>()
  for (const place of activePlaces) visitsMap.set(place.id, [])

  const sortedVisits = [...visits].sort(
    (a, b) => b.date.localeCompare(a.date) || b.createdAt.localeCompare(a.createdAt),
  )

  const recentVisits = sortedVisits.map((visit) => {
    const resolvedPlaceId = resolvePlaceId(visit.placeId)
    const targetList = visitsMap.get(resolvedPlaceId)
    if (targetList) targetList.push(visit)
    const place = byId.get(resolvedPlaceId)
    return {
      visit,
      place: place && !place.mergedInto ? place : null,
      resolvedPlaceId,
    }
  })

  const summaries: PlaceSummary[] = activePlaces.map((place) => {
    const placeVisits = visitsMap.get(place.id) || []
    return {
      place,
      visits: placeVisits,
      visitCount: placeVisits.length,
      lastVisitDate: placeVisits[0]?.date,
      firstVisitDate: placeVisits[placeVisits.length - 1]?.date,
    }
  }).sort((a, b) => (
    b.visitCount - a.visitCount
    || (b.lastVisitDate || '').localeCompare(a.lastVisitDate || '')
    || b.place.updatedAt.localeCompare(a.place.updatedAt)
  ))

  const summaryByPlaceId = new Map(summaries.map((summary) => [summary.place.id, summary]))

  return {
    activePlaces,
    summaries,
    summaryByPlaceId,
    recentVisits,
    resolvePlaceId,
  }
}
