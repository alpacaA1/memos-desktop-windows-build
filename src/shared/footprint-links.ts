import { invoke } from '@tauri-apps/api/core'
import {
  bd09ToWgs84,
  gcj02ToWgs84,
  isInChinaMainland,
  isValidLatLng,
  roundCoord,
} from './footprint-geo'
import { usesNativeRecordStore } from './storage-adapter'

export type MapLinkProvider = 'amap' | 'baidu' | 'tencent' | 'apple' | 'google' | 'coords'

export interface ParsedMapLocation {
  lat: number
  lng: number
  provider: MapLinkProvider
  suggestedName?: string
  sourceUrl?: string
  /** 是否经历了国内坐标系转换（GCJ-02 / BD-09 -> WGS-84） */
  convertedFrom?: 'GCJ-02' | 'BD-09'
}

export interface AmapPoiResult {
  id: string
  name: string
  address: string
  district: string
  lat: number
  lng: number
}

const SHORT_LINK_HOSTS = new Set([
  'surl.amap.com',
  'wb.amap.com',
  'maps.app.goo.gl',
  'goo.gl',
  'j.map.baidu.com',
])

const ALLOWED_EXPAND_HOSTS = new Set([
  ...SHORT_LINK_HOSTS,
  'uri.amap.com',
  'ditu.amap.com',
  'm.amap.com',
  'www.amap.com',
  'amap.com',
  'maps.apple.com',
  'map.baidu.com',
  'map.qq.com',
  'apis.map.qq.com',
])

export function extractUrlFromShareText(raw: string): string | null {
  const match = /https?:\/\/[^\s"'<>]+/i.exec(raw)
  if (!match) return null
  return match[0].replace(/[),.;!?，。；！？）】]+$/, '')
}

function extractBracketedName(raw: string): string | undefined {
  const match = /[【\[]([^【】\[\]]{1,40})[】\]]/.exec(raw)
  const text = match?.[1]?.trim()
  if (!text || /高德地图|百度地图|腾讯地图|分享/.test(text)) return undefined
  return text
}

function parseLatLngPair(first: string, second: string, lngFirst = false): { lat: number; lng: number } | null {
  const a = Number(first)
  const b = Number(second)
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null
  const lat = lngFirst ? b : a
  const lng = lngFirst ? a : b
  if (!isValidLatLng(lat, lng)) return null
  return { lat, lng }
}

function decodeCleanName(raw?: string | null): string | undefined {
  if (!raw) return undefined
  let value = raw.trim()
  try {
    value = decodeURIComponent(value.replace(/\+/g, ' ')).trim()
  } catch {
    // keep raw
  }
  if (!value || /^-?\d+(?:\.\d+)?\s*,\s*-?\d+(?:\.\d+)?$/.test(value)) return undefined
  return value.slice(0, 80)
}

/**
 * 纯本地解析直接坐标或已展开的地图链接（高德/腾讯/百度/Apple Maps/Google Maps）。
 * 统一输出 WGS-84（保留 6 位小数）。
 */
export function parseMapLocationSync(rawInput: string): ParsedMapLocation | null {
  const text = rawInput.trim()
  if (!text) return null

  // 1. 直接粘贴纯坐标（如 31.3204, 120.7135 或 120.7135, 31.3204）
  const coordOnly = /^(-?\d{1,3}\.\d+)\s*[,，\s]\s*(-?\d{1,3}\.\d+)$/.exec(text)
  if (coordOnly) {
    const a = Number(coordOnly[1])
    const b = Number(coordOnly[2])
    const lngFirst = Math.abs(a) > 90 && Math.abs(b) <= 90
    const pair = parseLatLngPair(coordOnly[1], coordOnly[2], lngFirst)
    if (pair) {
      return {
        lat: roundCoord(pair.lat),
        lng: roundCoord(pair.lng),
        provider: 'coords',
      }
    }
  }

  const urlStr = extractUrlFromShareText(text)
  if (!urlStr) return null

  let parsed: URL
  try {
    parsed = new URL(urlStr)
  } catch {
    return null
  }
  const host = parsed.hostname.toLowerCase()
  const full = decodeURIComponent(urlStr).replace(/\+/g, ' ')
  const fallbackName = extractBracketedName(text)

  // 2. 高德地图（GCJ-02 -> WGS-84）
  if (host.includes('amap.com')) {
    let pair: { lat: number; lng: number } | null = null
    let name = decodeCleanName(parsed.searchParams.get('name'))
      || decodeCleanName(parsed.searchParams.get('poiname'))
      || decodeCleanName(parsed.searchParams.get('q'))

    const posParam = parsed.searchParams.get('position') || parsed.searchParams.get('location')
    if (posParam) {
      const m = /(-?\d+\.\d+)\s*,\s*(-?\d+\.\d+)/.exec(posParam)
      if (m) pair = parseLatLngPair(m[1], m[2], true) // 高德 position/location 为 lng,lat
    }
    if (!pair) {
      const pParam = parsed.searchParams.get('p')
      if (pParam) {
        const parts = pParam.split(',')
        if (parts.length >= 3) {
          pair = parseLatLngPair(parts[1], parts[2], true)
          if (!name && parts[3]) name = decodeCleanName(parts[3])
        }
      }
    }
    if (!pair) {
      const lng = parsed.searchParams.get('lng') || parsed.searchParams.get('lon')
      const lat = parsed.searchParams.get('lat')
      if (lng && lat) pair = parseLatLngPair(lat, lng, false)
    }
    if (!pair) {
      const m = /[/,?&#](?:location|position)=?(-?\d+\.\d+),(-?\d+\.\d+)/i.exec(full)
      if (m) pair = parseLatLngPair(m[1], m[2], true)
    }
    if (pair) {
      const wgs = gcj02ToWgs84(pair.lat, pair.lng)
      return {
        lat: wgs.lat,
        lng: wgs.lng,
        provider: 'amap',
        suggestedName: name || fallbackName,
        sourceUrl: urlStr,
        convertedFrom: 'GCJ-02',
      }
    }
    return null
  }

  // 3. 百度地图（BD-09 -> WGS-84）
  if (host.includes('baidu.com')) {
    let pair: { lat: number; lng: number } | null = null
    const name = decodeCleanName(parsed.searchParams.get('title'))
      || decodeCleanName(parsed.searchParams.get('name'))
      || decodeCleanName(parsed.searchParams.get('content'))

    const loc = parsed.searchParams.get('location') || parsed.searchParams.get('latlng')
    if (loc) {
      const m = /(-?\d+\.\d+)\s*,\s*(-?\d+\.\d+)/.exec(loc)
      if (m) {
        // 百度 location=lat,lng；若第一位 > 90 则为 lng,lat
        const lngFirst = Math.abs(Number(m[1])) > 90
        pair = parseLatLngPair(m[1], m[2], lngFirst)
      }
    }
    if (!pair) {
      const m = /latlng=(-?\d+\.\d+),(-?\d+\.\d+)/i.exec(full)
      if (m) pair = parseLatLngPair(m[1], m[2], false)
    }
    if (pair) {
      const wgs = bd09ToWgs84(pair.lat, pair.lng)
      return {
        lat: wgs.lat,
        lng: wgs.lng,
        provider: 'baidu',
        suggestedName: name || fallbackName,
        sourceUrl: urlStr,
        convertedFrom: 'BD-09',
      }
    }
    return null
  }

  // 4. 腾讯地图（GCJ-02 -> WGS-84）
  if (host.includes('map.qq.com')) {
    let pair: { lat: number; lng: number } | null = null
    let name = decodeCleanName(parsed.searchParams.get('title'))
      || decodeCleanName(parsed.searchParams.get('name'))
      || decodeCleanName(parsed.searchParams.get('word'))

    const marker = parsed.searchParams.get('marker')
    if (marker) {
      const cm = /coord:(-?\d+\.\d+),(-?\d+\.\d+)/i.exec(marker)
      if (cm) pair = parseLatLngPair(cm[1], cm[2], false)
      const tm = /title:([^;]+)/i.exec(marker)
      if (!name && tm) name = decodeCleanName(tm[1])
    }
    if (!pair) {
      const coord = parsed.searchParams.get('coord')
      if (coord) {
        const m = /(-?\d+\.\d+)\s*,\s*(-?\d+\.\d+)/.exec(coord)
        if (m) pair = parseLatLngPair(m[1], m[2], false)
      }
    }
    if (!pair) {
      const px = parsed.searchParams.get('pointx')
      const py = parsed.searchParams.get('pointy')
      if (px && py) pair = parseLatLngPair(py, px, false)
    }
    if (pair) {
      const wgs = gcj02ToWgs84(pair.lat, pair.lng)
      return {
        lat: wgs.lat,
        lng: wgs.lng,
        provider: 'tencent',
        suggestedName: name || fallbackName,
        sourceUrl: urlStr,
        convertedFrom: 'GCJ-02',
      }
    }
    return null
  }

  // 5. Apple Maps（中国大陆为 GCJ-02 -> WGS-84；海外保持 WGS-84）
  if (host === 'maps.apple.com') {
    const ll = parsed.searchParams.get('ll') || parsed.searchParams.get('sll') || parsed.searchParams.get('coordinate')
    const name = decodeCleanName(parsed.searchParams.get('q')) || decodeCleanName(parsed.searchParams.get('name'))
    if (ll) {
      const m = /(-?\d+\.\d+)\s*,\s*(-?\d+\.\d+)/.exec(ll)
      if (m) {
        const pair = parseLatLngPair(m[1], m[2], false)
        if (pair) {
          if (isInChinaMainland(pair.lat, pair.lng)) {
            const wgs = gcj02ToWgs84(pair.lat, pair.lng)
            return {
              lat: wgs.lat,
              lng: wgs.lng,
              provider: 'apple',
              suggestedName: name || fallbackName,
              sourceUrl: urlStr,
              convertedFrom: 'GCJ-02',
            }
          }
          return {
            lat: roundCoord(pair.lat),
            lng: roundCoord(pair.lng),
            provider: 'apple',
            suggestedName: name || fallbackName,
            sourceUrl: urlStr,
          }
        }
      }
    }
    return null
  }

  // 6. Google Maps（WGS-84）
  if (host.includes('google.com') || host.includes('google.cn')) {
    let pair: { lat: number; lng: number } | null = null
    const placeMatch = /\/maps\/place\/([^/@]+)/i.exec(parsed.pathname)
    const name = decodeCleanName(placeMatch?.[1]) || decodeCleanName(parsed.searchParams.get('q'))

    // !3dlat!4dlng 更接近真实 POI 坐标，优先于视口中心 @lat,lng
    const pinMatch = /!3d(-?\d+\.\d+)!4d(-?\d+\.\d+)/.exec(full)
    if (pinMatch) {
      pair = parseLatLngPair(pinMatch[1], pinMatch[2], false)
    }
    if (!pair) {
      const atMatch = /@(-?\d+\.\d+),(-?\d+\.\d+)/.exec(full)
      if (atMatch) pair = parseLatLngPair(atMatch[1], atMatch[2], false)
    }
    if (!pair) {
      const q = parsed.searchParams.get('q') || parsed.searchParams.get('query') || parsed.searchParams.get('ll')
      if (q) {
        const m = /(-?\d+\.\d+)\s*,\s*(-?\d+\.\d+)/.exec(q)
        if (m) pair = parseLatLngPair(m[1], m[2], false)
      }
    }
    if (pair) {
      return {
        lat: roundCoord(pair.lat),
        lng: roundCoord(pair.lng),
        provider: 'google',
        suggestedName: name || fallbackName,
        sourceUrl: urlStr,
      }
    }
  }

  return null
}

export function isExpandableMapUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl)
    const host = parsed.hostname.toLowerCase()
    return (parsed.protocol === 'https:' || parsed.protocol === 'http:') && ALLOWED_EXPAND_HOSTS.has(host)
  } catch {
    return false
  }
}

/**
 * 完整解析用户粘贴的链接/分享文本/坐标：
 * - 先本地同步解析；
 * - 若是高德/百度/Google 等地图短链，通过 Tauri Rust 白名单展开重定向后再解析。
 */
export async function resolveMapLinkInput(rawInput: string): Promise<ParsedMapLocation | null> {
  const direct = parseMapLocationSync(rawInput)
  if (direct) return direct

  const urlStr = extractUrlFromShareText(rawInput)
  if (!urlStr || !isExpandableMapUrl(urlStr)) return null

  if (!usesNativeRecordStore()) {
    throw new Error('当前浏览器预览无法展开地图短链接，请粘贴完整链接或直接粘贴坐标')
  }

  const expanded = await invoke<string>('expand_map_short_url', { url: urlStr })
  const parsed = parseMapLocationSync(expanded)
  if (!parsed) return null
  return {
    ...parsed,
    suggestedName: parsed.suggestedName || extractBracketedName(rawInput),
    sourceUrl: urlStr,
  }
}

export interface AmapConnectionTestResult {
  sampleName: string
  count: number
  elapsedMs: number
}

function formatAmapError(info?: string, infocode?: string): string {
  const code = (info || '').trim().toUpperCase()
  const num = (infocode || '').trim()
  if (code === 'INVALID_USER_KEY' || num === '10001') {
    return 'Key 无效，请检查是否复制完整'
  }
  if (code === 'USERKEY_PLAT_NOMATCH' || num === '10009') {
    return 'Key 平台类型不匹配，请在高德控制台选择「Web服务」类型 Key（非 Web端 JS API）'
  }
  if (code === 'INVALID_USER_SCODE' || num === '10008') {
    return '安全密钥校验失败，请使用未开启数字签名的 Web 服务 Key'
  }
  if (code === 'DAILY_QUERY_OVER_LIMIT' || num === '10003') {
    return '该 Key 今日调用额度已用完'
  }
  if (code === 'ACCESS_TOO_FREQUENT' || num === '10004') {
    return '请求过于频繁，请稍后再试'
  }
  if (code === 'INVALID_USER_IP' || code === 'INSUFFICIENT_PRIVILEGES' || num === '10005' || num === '10012') {
    return '权限不足或 IP 白名单受限，请检查高德控制台配置'
  }
  return info ? `高德接口返回错误：${info}` : '高德搜索失败，请检查个人 Key 是否有效'
}

/**
 * 可选高德 POI 搜索（仅在用户本机设置了个人高德 Web 服务 Key 时调用）。
 * 请求仅发送关键词与城市名，不发送任何用户足迹与定位数据；返回结果自动由 GCJ-02 转为 WGS-84。
 */
export async function searchAmapPlaces(
  apiKey: string,
  keywords: string,
  city = '苏州',
): Promise<AmapPoiResult[]> {
  const key = apiKey.trim()
  const kw = keywords.trim()
  if (!key || !kw) return []

  let payload: { status?: string; info?: string; infocode?: string; pois?: Array<Record<string, unknown>> }

  const runDirectFetch = async () => {
    const query = new URLSearchParams({
      key,
      keywords: kw,
      city,
      citylimit: 'true',
      offset: '8',
      page: '1',
      extensions: 'base',
    })
    const res = await fetch(`https://restapi.amap.com/v3/place/text?${query.toString()}`)
    if (!res.ok) throw new Error(`高德搜索失败（HTTP ${res.status}）`)
    return (await res.json()) as typeof payload
  }

  if (usesNativeRecordStore()) {
    try {
      payload = await invoke<typeof payload>('search_amap_poi', {
        key,
        keywords: kw,
        city,
      })
    } catch (err) {
      if (String(err).includes('ANDROID_FETCH_FALLBACK')) {
        payload = await runDirectFetch()
      } else {
        throw err
      }
    }
  } else {
    payload = await runDirectFetch()
  }

  if (payload.status !== '1') {
    throw new Error(formatAmapError(payload.info, payload.infocode))
  }

  const results: AmapPoiResult[] = []
  for (const poi of payload.pois || []) {
    const loc = typeof poi.location === 'string' ? poi.location : ''
    const m = /^(-?\d+\.\d+),(-?\d+\.\d+)$/.exec(loc.trim())
    if (!m) continue
    const lng = Number(m[1])
    const lat = Number(m[2])
    if (!isValidLatLng(lat, lng)) continue
    const wgs = gcj02ToWgs84(lat, lng)
    const name = typeof poi.name === 'string' ? poi.name.trim() : ''
    if (!name) continue
    const address = typeof poi.address === 'string' ? poi.address.trim() : ''
    const district = typeof poi.adname === 'string' ? poi.adname.trim() : ''
    results.push({
      id: typeof poi.id === 'string' && poi.id ? poi.id : `${wgs.lat},${wgs.lng}`,
      name,
      address: address || district,
      district,
      lat: wgs.lat,
      lng: wgs.lng,
    })
  }
  return results
}

/**
 * 测试高德 Web 服务 Key 连通性与平台权限（仅发一次苏州地标检索，不发送任何用户数据）。
 */
export async function testAmapApiKey(apiKey: string): Promise<AmapConnectionTestResult> {
  const key = apiKey.trim()
  if (!key) {
    throw new Error('请先输入高德 Web 服务 Key')
  }
  const start = Date.now()
  const results = await searchAmapPlaces(key, '苏州博物馆', '苏州')
  const elapsedMs = Math.max(1, Date.now() - start)
  if (!results.length) {
    throw new Error('已连通高德接口，但未返回苏州测试地点，请稍后重试')
  }
  return {
    sampleName: results[0].name,
    count: results.length,
    elapsedMs,
  }
}
