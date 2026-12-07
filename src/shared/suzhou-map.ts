import type { CityMapDataset } from './footprint-geo'

export const SUZHOU_CITY_ID = 'suzhou'

export interface SupportedCityMeta {
  id: string
  name: string
  /** 仅列市区板块顺序 */
  areas: string[]
}

export const SUPPORTED_CITIES: SupportedCityMeta[] = [
  {
    id: SUZHOU_CITY_ID,
    name: '苏州',
    areas: ['姑苏区', '工业园区', '虎丘区', '吴中区', '相城区', '吴江区'],
  },
]

const mapCache = new Map<string, Promise<CityMapDataset | null>>()

export function loadCityMap(cityId: string): Promise<CityMapDataset | null> {
  if (cityId !== SUZHOU_CITY_ID) return Promise.resolve(null)
  const existing = mapCache.get(cityId)
  if (existing) return existing
  const promise = import('../assets/maps/suzhou.json').then(
    (mod) => (mod.default ?? mod) as CityMapDataset,
  )
  mapCache.set(cityId, promise)
  return promise
}
