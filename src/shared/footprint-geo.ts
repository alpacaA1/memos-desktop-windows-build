/**
 * 足迹地理与离线矢量地图通用工具：
 * - 统一 WGS-84 坐标与国内 GCJ-02 / BD-09 本地精确互转
 * - 距离计算与 30m 吸附 / 60m 候选 / 100m 同名去重
 * - 等距圆柱投影（按城市中心纬度 cos 修正）与离线区划命中判定
 */

export interface GeoPoint {
  lat: number
  lng: number
}

export type MapCoord = [lng: number, lat: number]

export interface MapDistrict {
  id: string
  name: string
  labelPos: MapCoord
  polygons: MapCoord[][]
}

export interface MapPolygonFeature {
  name?: string
  rings: MapCoord[][]
}

export interface MapLineFeature {
  name?: string
  coords: MapCoord[]
}

export interface MapRoadFeature {
  /** 1 = 主干道/快速路/一级路，2 = 次干道/支路 */
  tier: 1 | 2
  name?: string
  coords: MapCoord[]
}

export interface CityMapDataset {
  id: string
  name: string
  attribution: string
  center: MapCoord
  cosLat: number
  bounds: {
    /** 全市区 [minLng, minLat, maxLng, maxLat] */
    full: [number, number, number, number]
    /** 默认核心区视野 [minLng, minLat, maxLng, maxLat] */
    core: [number, number, number, number]
  }
  districts: MapDistrict[]
  waterPolygons: MapPolygonFeature[]
  waterLines: MapLineFeature[]
  parks: MapPolygonFeature[]
  roads: MapRoadFeature[]
}

export const AUTO_SNAP_RADIUS_M = 30
export const CANDIDATE_RADIUS_M = 60
export const SAME_NAME_HINT_RADIUS_M = 100
export const POOR_GPS_ACCURACY_M = 50

const EARTH_RADIUS_M = 6_371_000
const PI = Math.PI
const KRASOVSKY_A = 6_378_245.0
const KRASOVSKY_EE = 0.00669342162296594323
const X_PI = (PI * 3000.0) / 180.0

export function roundCoord(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000
}

export function isValidLatLng(lat: number, lng: number): boolean {
  return Number.isFinite(lat) && Number.isFinite(lng) && lat >= -90 && lat <= 90 && lng >= -180 && lng <= 180
}

/** 粗略判断坐标是否位于中国大陆（不含港澳台偏移边界以外区域） */
export function isInChinaMainland(lat: number, lng: number): boolean {
  return lng >= 72.004 && lng <= 137.8347 && lat >= 0.8293 && lat <= 55.8271
}

function transformLat(x: number, y: number): number {
  let ret = -100.0 + 2.0 * x + 3.0 * y + 0.2 * y * y + 0.1 * x * y + 0.2 * Math.sqrt(Math.abs(x))
  ret += ((20.0 * Math.sin(6.0 * x * PI) + 20.0 * Math.sin(2.0 * x * PI)) * 2.0) / 3.0
  ret += ((20.0 * Math.sin(y * PI) + 40.0 * Math.sin((y / 3.0) * PI)) * 2.0) / 3.0
  ret += ((160.0 * Math.sin((y / 12.0) * PI) + 320.0 * Math.sin((y * PI) / 30.0)) * 2.0) / 3.0
  return ret
}

function transformLng(x: number, y: number): number {
  let ret = 300.0 + x + 2.0 * y + 0.1 * x * x + 0.1 * x * y + 0.1 * Math.sqrt(Math.abs(x))
  ret += ((20.0 * Math.sin(6.0 * x * PI) + 20.0 * Math.sin(2.0 * x * PI)) * 2.0) / 3.0
  ret += ((20.0 * Math.sin(x * PI) + 40.0 * Math.sin((x / 3.0) * PI)) * 2.0) / 3.0
  ret += ((150.0 * Math.sin((x / 12.0) * PI) + 300.0 * Math.sin((x / 30.0) * PI)) * 2.0) / 3.0
  return ret
}

export function wgs84ToGcj02(lat: number, lng: number): GeoPoint {
  if (!isInChinaMainland(lat, lng)) {
    return { lat: roundCoord(lat), lng: roundCoord(lng) }
  }
  let dLat = transformLat(lng - 105.0, lat - 35.0)
  let dLng = transformLng(lng - 105.0, lat - 35.0)
  const radLat = (lat / 180.0) * PI
  let magic = Math.sin(radLat)
  magic = 1 - KRASOVSKY_EE * magic * magic
  const sqrtMagic = Math.sqrt(magic)
  dLat = (dLat * 180.0) / (((KRASOVSKY_A * (1 - KRASOVSKY_EE)) / (magic * sqrtMagic)) * PI)
  dLng = (dLng * 180.0) / ((KRASOVSKY_A / sqrtMagic) * Math.cos(radLat) * PI)
  return {
    lat: roundCoord(lat + dLat),
    lng: roundCoord(lng + dLng),
  }
}

/** 迭代反解 GCJ-02 -> WGS-84，精度可达亚米级 */
export function gcj02ToWgs84(lat: number, lng: number): GeoPoint {
  if (!isInChinaMainland(lat, lng)) {
    return { lat: roundCoord(lat), lng: roundCoord(lng) }
  }
  let wLat = lat
  let wLng = lng
  for (let i = 0; i < 6; i += 1) {
    const projected = wgs84ToGcj02(wLat, wLng)
    const dLat = projected.lat - lat
    const dLng = projected.lng - lng
    wLat -= dLat
    wLng -= dLng
    if (Math.abs(dLat) < 1e-7 && Math.abs(dLng) < 1e-7) break
  }
  return { lat: roundCoord(wLat), lng: roundCoord(wLng) }
}

/** BD-09（百度） -> WGS-84 */
export function bd09ToWgs84(lat: number, lng: number): GeoPoint {
  const x = lng - 0.0065
  const y = lat - 0.006
  const z = Math.sqrt(x * x + y * y) - 0.00002 * Math.sin(y * X_PI)
  const theta = Math.atan2(y, x) - 0.000003 * Math.cos(x * X_PI)
  const gcjLng = z * Math.cos(theta)
  const gcjLat = z * Math.sin(theta)
  return gcj02ToWgs84(gcjLat, gcjLng)
}

/** 计算两个 WGS-84 坐标点之间的球面距离（米） */
export function haversineMeters(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const toRad = (deg: number) => (deg * PI) / 180
  const dLat = toRad(lat2 - lat1)
  const dLng = toRad(lng2 - lng1)
  const a = Math.sin(dLat / 2) ** 2
    + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2
  return 2 * EARTH_RADIUS_M * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a))
}

export interface NearbyPlaceMatch<T extends { id: string; name: string; lat: number; lng: number; city: string }> {
  place: T
  distanceM: number
}

export interface NearbyLookupResult<T extends { id: string; name: string; lat: number; lng: number; city: string }> {
  /** 仅当定位精度 <= 50m 且最近地点在 30m 内时自动吸附 */
  autoSnap: NearbyPlaceMatch<T> | null
  /** 60m 内（或指定半径内）的全部候选地点，按距离升序 */
  candidates: NearbyPlaceMatch<T>[]
  /** 100m 内同名地点提示（新建时用） */
  sameNameHint: NearbyPlaceMatch<T> | null
}

export function findNearbyPlaces<T extends { id: string; name: string; lat: number; lng: number; city: string }>(
  lat: number,
  lng: number,
  places: T[],
  options: {
    city?: string
    accuracyM?: number
    candidateName?: string
    autoSnapRadiusM?: number
    candidateRadiusM?: number
    sameNameRadiusM?: number
  } = {},
): NearbyLookupResult<T> {
  const autoSnapRadius = options.autoSnapRadiusM ?? AUTO_SNAP_RADIUS_M
  const candidateRadius = options.candidateRadiusM ?? CANDIDATE_RADIUS_M
  const sameNameRadius = options.sameNameRadiusM ?? SAME_NAME_HINT_RADIUS_M
  const normalizedName = options.candidateName?.trim().toLocaleLowerCase() || ''

  const withDistance = places
    .filter((place) => !options.city || place.city === options.city)
    .map((place) => ({
      place,
      distanceM: Math.round(haversineMeters(lat, lng, place.lat, place.lng)),
    }))
    .sort((a, b) => a.distanceM - b.distanceM)

  const candidates = withDistance.filter((entry) => entry.distanceM <= candidateRadius)
  const accuracyOk = options.accuracyM === undefined || options.accuracyM <= POOR_GPS_ACCURACY_M
  const autoSnap = accuracyOk && candidates[0] && candidates[0].distanceM <= autoSnapRadius
    ? candidates[0]
    : null

  const sameNameHint = normalizedName
    ? withDistance.find(
      (entry) => entry.distanceM <= sameNameRadius
        && entry.place.name.trim().toLocaleLowerCase() === normalizedName,
    ) ?? null
    : null

  return { autoSnap, candidates, sameNameHint }
}

/** 射线法判断点是否在多边形环内 */
export function pointInRing(lng: number, lat: number, ring: MapCoord[]): boolean {
  let inside = false
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i, i += 1) {
    const [xi, yi] = ring[i]
    const [xj, yj] = ring[j]
    const intersects = ((yi > lat) !== (yj > lat))
      && (lng < ((xj - xi) * (lat - yi)) / (yj - yi) + xi)
    if (intersects) inside = !inside
  }
  return inside
}

/** 根据离线城市区划多边形判定所属板块（例如：工业园区 / 姑苏区） */
export function resolveDistrictArea(lat: number, lng: number, dataset: CityMapDataset): string | undefined {
  for (const district of dataset.districts) {
    for (const ring of district.polygons) {
      if (pointInRing(lng, lat, ring)) {
        return district.name
      }
    }
  }
  return undefined
}

/** 判断点位是否落在该城市可上图的区域范围内 */
export function isPointInCityBounds(lat: number, lng: number, dataset: CityMapDataset): boolean {
  const [minLng, minLat, maxLng, maxLat] = dataset.bounds.full
  if (lng < minLng || lng > maxLng || lat < minLat || lat > maxLat) {
    return false
  }
  return resolveDistrictArea(lat, lng, dataset) !== undefined
}

/** 等距圆柱投影：把 (lng, lat) 映射到城市平面坐标（单位：度等价，Y 轴向下以便 SVG/Canvas 渲染） */
export function projectCoord(lng: number, lat: number, dataset: CityMapDataset): [number, number] {
  const [centerLng, centerLat] = dataset.center
  return [
    (lng - centerLng) * dataset.cosLat,
    -(lat - centerLat),
  ]
}

/** 反投影：从城市平面坐标反算 (lng, lat) */
export function unprojectCoord(x: number, y: number, dataset: CityMapDataset): GeoPoint {
  const [centerLng, centerLat] = dataset.center
  return {
    lng: roundCoord(x / dataset.cosLat + centerLng),
    lat: roundCoord(-y + centerLat),
  }
}

/** 根据打卡次数分 3 档点位尺寸（1 次 / 2–4 次 / 5 次+） */
export function visitTier(visitCount: number): 1 | 2 | 3 {
  if (visitCount >= 5) return 3
  if (visitCount >= 2) return 2
  return 1
}

export function formatDistanceLabel(meters: number): string {
  if (meters < 1000) return `${Math.max(1, Math.round(meters))} 米`
  return `${(meters / 1000).toFixed(1)} 公里`
}
