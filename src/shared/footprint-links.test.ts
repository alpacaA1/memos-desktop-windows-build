// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest'
import { gcj02ToWgs84, haversineMeters, wgs84ToGcj02 } from './footprint-geo'
import { isExpandableMapUrl, parseMapLocationSync, testAmapApiKey } from './footprint-links'
import { getAmapApiKey, saveAmapApiKey } from './settings'

describe('footprint map link parser & coordinate conversion', () => {
  it('parses Amap marker links (lng,lat) and converts GCJ-02 to WGS-84', () => {
    const wgs = { lat: 31.3204, lng: 120.7135 }
    const gcj = wgs84ToGcj02(wgs.lat, wgs.lng)
    const parsed = parseMapLocationSync(
      `【诚品书店】https://uri.amap.com/marker?position=${gcj.lng},${gcj.lat}&name=%E8%AF%9A%E5%93%81%E4%B9%A6%E5%BA%97`,
    )
    expect(parsed).not.toBeNull()
    expect(parsed!.provider).toBe('amap')
    expect(parsed!.convertedFrom).toBe('GCJ-02')
    expect(parsed!.suggestedName).toBe('诚品书店')
    expect(haversineMeters(wgs.lat, wgs.lng, parsed!.lat, parsed!.lng)).toBeLessThan(2)
  })

  it('parses Tencent and Baidu map links into WGS-84', () => {
    const wgs = { lat: 31.3145, lng: 120.6345 }
    const gcj = wgs84ToGcj02(wgs.lat, wgs.lng)
    const tencent = parseMapLocationSync(
      `https://apis.map.qq.com/uri/v1/marker?marker=coord:${gcj.lat},${gcj.lng};title:%E5%B9%B3%E6%B1%9F%E8%B7%AF`,
    )
    expect(tencent?.provider).toBe('tencent')
    expect(tencent?.suggestedName).toBe('平江路')
    expect(haversineMeters(wgs.lat, wgs.lng, tencent!.lat, tencent!.lng)).toBeLessThan(2)

    const baidu = parseMapLocationSync(
      'https://api.map.baidu.com/marker?location=31.3215,120.6915&title=%E4%B8%9C%E6%96%B9%E4%B9%8B%E9%97%A8',
    )
    expect(baidu?.provider).toBe('baidu')
    expect(baidu?.convertedFrom).toBe('BD-09')
    expect(baidu?.suggestedName).toBe('东方之门')
    expect(baidu!.lat).toBeGreaterThan(31.25)
    expect(baidu!.lng).toBeGreaterThan(120.6)
  })

  it('converts Apple Maps links inside China mainland from GCJ-02 but keeps overseas links as WGS-84', () => {
    const szGcj = wgs84ToGcj02(31.3231, 120.6279)
    const appleChina = parseMapLocationSync(
      `https://maps.apple.com/?ll=${szGcj.lat},${szGcj.lng}&q=%E8%8B%8F%E5%B7%9E%E5%8D%9A%E7%89%A9%E9%A6%86`,
    )
    expect(appleChina?.provider).toBe('apple')
    expect(appleChina?.convertedFrom).toBe('GCJ-02')
    expect(appleChina?.suggestedName).toBe('苏州博物馆')
    const expectedWgs = gcj02ToWgs84(szGcj.lat, szGcj.lng)
    expect(haversineMeters(expectedWgs.lat, expectedWgs.lng, appleChina!.lat, appleChina!.lng)).toBeLessThan(1)

    const appleLondon = parseMapLocationSync('https://maps.apple.com/?ll=51.5055,-0.0910&q=Monmouth+Coffee')
    expect(appleLondon?.provider).toBe('apple')
    expect(appleLondon?.convertedFrom).toBeUndefined()
    expect(appleLondon?.lat).toBeCloseTo(51.5055, 4)
    expect(appleLondon?.lng).toBeCloseTo(-0.091, 4)
    expect(appleLondon?.suggestedName).toBe('Monmouth Coffee')
  })

  it('parses Google Maps !3d/!4d pins, @lat,lng URLs, and raw coordinate pairs', () => {
    const gmaps = parseMapLocationSync(
      'https://www.google.com/maps/place/Monmouth+Coffee/@51.5050,-0.0900,17z/data=!3m1!4b1!4m6!3m5!1s0x0!8m2!3d51.50545!4d-0.09112',
    )
    expect(gmaps).toMatchObject({
      provider: 'google',
      lat: 51.50545,
      lng: -0.09112,
      suggestedName: 'Monmouth Coffee',
    })

    const rawLatLng = parseMapLocationSync('31.3204, 120.7135')
    expect(rawLatLng).toMatchObject({ provider: 'coords', lat: 31.3204, lng: 120.7135 })

    const rawLngLat = parseMapLocationSync('120.7135, 31.3204')
    expect(rawLngLat).toMatchObject({ provider: 'coords', lat: 31.3204, lng: 120.7135 })
  })

  it('enforces strict host allowlist for short-link expansion and validates local Amap key', async () => {
    expect(isExpandableMapUrl('https://surl.amap.com/abc123')).toBe(true)
    expect(isExpandableMapUrl('https://maps.app.goo.gl/xyz')).toBe(true)
    expect(isExpandableMapUrl('https://j.map.baidu.com/99/abc')).toBe(true)
    expect(isExpandableMapUrl('http://127.0.0.1:8080/internal')).toBe(false)
    expect(isExpandableMapUrl('https://example.com/phish')).toBe(false)

    await saveAmapApiKey('abc123DEF456')
    expect(await getAmapApiKey()).toBe('abc123DEF456')
    await expect(saveAmapApiKey('bad key!')).rejects.toThrow('英文字母和数字')
    await saveAmapApiKey('')
    expect(await getAmapApiKey()).toBe('')
  })

  it('tests Amap API key connectivity and translates platform mismatch errors', async () => {
    await expect(testAmapApiKey('   ')).rejects.toThrow('请先输入高德 Web 服务 Key')

    const originalFetch = globalThis.fetch
    try {
      globalThis.fetch = vi.fn(async () => ({
        ok: true,
        json: async () => ({
          status: '1',
          pois: [
            { id: 'B01', name: '苏州博物馆', address: '东北街204号', adname: '姑苏区', location: '120.6323,31.3210' },
          ],
        }),
      })) as unknown as typeof fetch

      const ok = await testAmapApiKey('validKey123')
      expect(ok.sampleName).toBe('苏州博物馆')
      expect(ok.count).toBe(1)
      expect(ok.elapsedMs).toBeGreaterThanOrEqual(1)

      globalThis.fetch = vi.fn(async () => ({
        ok: true,
        json: async () => ({ status: '0', info: 'USERKEY_PLAT_NOMATCH', infocode: '10009' }),
      })) as unknown as typeof fetch

      await expect(testAmapApiKey('wrongPlatKey123')).rejects.toThrow('Web服务')
    } finally {
      globalThis.fetch = originalFetch
    }
  })
})
