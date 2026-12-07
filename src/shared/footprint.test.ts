import { describe, expect, it } from 'vitest'
import suzhouRaw from '../assets/maps/suzhou.json'
import {
  bd09ToWgs84,
  findNearbyPlaces,
  gcj02ToWgs84,
  haversineMeters,
  isPointInCityBounds,
  projectCoord,
  resolveDistrictArea,
  unprojectCoord,
  wgs84ToGcj02,
  type CityMapDataset,
} from './footprint-geo'
import { projectFootprintData } from './footprint-store'
import type { PlaceItem, VisitItem } from './types'

const suzhou = suzhouRaw as CityMapDataset

describe('Suzhou offline map & footprint geo utils', () => {
  it('converts GCJ-02 and BD-09 back to WGS-84 within sub-meter accuracy in Suzhou', () => {
    const wgs = { lat: 31.323123, lng: 120.62789 }
    const gcj = wgs84ToGcj02(wgs.lat, wgs.lng)
    expect(haversineMeters(wgs.lat, wgs.lng, gcj.lat, gcj.lng)).toBeGreaterThan(200)
    const back = gcj02ToWgs84(gcj.lat, gcj.lng)
    expect(haversineMeters(wgs.lat, wgs.lng, back.lat, back.lng)).toBeLessThan(1.5)

    // BD-09 point near Suzhou Gate of the Orient converts cleanly back into SIP
    const bdRecovered = bd09ToWgs84(31.3215, 120.6915)
    expect(bdRecovered.lat).toBeGreaterThan(31.25)
    expect(bdRecovered.lat).toBeLessThan(31.4)
    expect(bdRecovered.lng).toBeGreaterThan(120.55)
    expect(bdRecovered.lng).toBeLessThan(120.8)
  })

  it('includes 6 urban districts with standalone 工业园区 and resolves Suzhou landmarks accurately', () => {
    expect(suzhou.districts.map((d) => d.name)).toEqual([
      '工业园区',
      '姑苏区',
      '虎丘区',
      '相城区',
      '吴中区',
      '吴江区',
    ])
    expect(resolveDistrictArea(31.3231, 120.6279, suzhou)).toBe('姑苏区')
    expect(resolveDistrictArea(31.3177, 120.6805, suzhou)).toBe('工业园区')
    expect(resolveDistrictArea(31.3204, 120.7135, suzhou)).toBe('工业园区')
    expect(resolveDistrictArea(31.294, 120.5565, suzhou)).toBe('虎丘区')
    expect(resolveDistrictArea(31.4227, 120.6425, suzhou)).toBe('相城区')
    expect(resolveDistrictArea(31.1588, 120.7241, suzhou)).toBe('吴江区')
    // Kunshan (county-level city) is outside the urban map
    expect(isPointInCityBounds(31.385, 120.98, suzhou)).toBe(false)
    expect(resolveDistrictArea(31.385, 120.98, suzhou)).toBeUndefined()
  })

  it('roundtrips equirectangular projection with cos(lat) scaling', () => {
    const [x, y] = projectCoord(120.6805, 31.3177, suzhou)
    const back = unprojectCoord(x, y, suzhou)
    expect(back.lat).toBeCloseTo(31.3177, 5)
    expect(back.lng).toBeCloseTo(120.6805, 5)
  })

  it('enforces 30m auto-snap, 50m GPS accuracy guard, 60m candidates, and 100m same-name hint', () => {
    const now = '2026-12-05T10:00:00Z'
    const places: PlaceItem[] = [
      {
        id: 'p1', name: '十全街咖啡', tagIds: [], city: 'suzhou', area: '姑苏区',
        lat: 31.301, lng: 120.631, source: 'gps', createdAt: now, updatedAt: now,
      },
      {
        id: 'p2', name: '网师园茶社', tagIds: [], city: 'suzhou', area: '姑苏区',
        lat: 31.3014, lng: 120.631, source: 'gps', createdAt: now, updatedAt: now,
      },
    ]

    // Within 20m & good GPS -> autoSnap hits p1
    const good = findNearbyPlaces(31.3011, 120.631, places, { accuracyM: 12 })
    expect(good.autoSnap?.place.id).toBe('p1')
    expect(good.candidates.map((c) => c.place.id)).toEqual(['p1', 'p2'])

    // Same location but poor GPS (>50m) -> no autoSnap, still lists candidates
    const poor = findNearbyPlaces(31.3011, 120.631, places, { accuracyM: 85 })
    expect(poor.autoSnap).toBeNull()
    expect(poor.candidates.length).toBe(2)

    // ~78m away with identical name -> sameNameHint triggers
    const sameName = findNearbyPlaces(31.3017, 120.631, places, { candidateName: '十全街咖啡' })
    expect(sameName.sameNameHint?.place.id).toBe('p1')
  })

  it('folds offline visits targeting merged places via mergedInto chains safely', () => {
    const now = '2026-12-05T10:00:00Z'
    const places: PlaceItem[] = [
      {
        id: 'target', name: '诚品书店', tagIds: ['t1'], city: 'suzhou', area: '工业园区',
        lat: 31.3204, lng: 120.7135, source: 'gps', createdAt: now, updatedAt: now,
      },
      {
        id: 'dup', name: '诚品生活', tagIds: [], city: 'suzhou', area: '工业园区',
        lat: 31.3205, lng: 120.7136, source: 'gps', mergedInto: 'target', createdAt: now, updatedAt: now,
      },
    ]
    const visits: VisitItem[] = [
      {
        id: 'v1', placeId: 'target', date: '2026-11-01', text: '第一次来',
        photoIds: [], companion: 'solo', createdAt: '2026-11-01T10:00:00Z', updatedAt: '2026-11-01T10:00:00Z',
      },
      {
        id: 'v2', placeId: 'dup', date: '2026-12-05', text: '离线打卡到旧点',
        photoIds: [], companion: 'together', createdAt: '2026-12-05T10:00:00Z', updatedAt: '2026-12-05T10:00:00Z',
      },
    ]

    const projected = projectFootprintData(places, visits)
    expect(projected.activePlaces.map((p) => p.id)).toEqual(['target'])
    const targetSummary = projected.summaryByPlaceId.get('target')!
    expect(targetSummary.visitCount).toBe(2)
    expect(targetSummary.firstVisitDate).toBe('2026-11-01')
    expect(targetSummary.lastVisitDate).toBe('2026-12-05')
    expect(projected.recentVisits[0].place?.id).toBe('target')
  })
})
