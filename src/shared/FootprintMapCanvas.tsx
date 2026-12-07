import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  projectCoord,
  resolveDistrictArea,
  unprojectCoord,
  visitTier,
  type CityMapDataset,
  type GeoPoint,
  type MapCoord,
} from './footprint-geo'
import type { PlaceItem } from './types'

export interface MapPlacePin {
  place: PlaceItem
  visitCount: number
}

export interface GpsFix {
  lat: number
  lng: number
  accuracyM?: number
}

export interface FootprintMapCanvasProps {
  dataset: CityMapDataset
  mode: 'preview' | 'interactive' | 'picker'
  places: MapPlacePin[]
  selectedPlaceId?: string | null
  scope?: 'core' | 'full'
  gpsFix?: GpsFix | null
  focusCoord?: GeoPoint | null
  /** 每次递增触发相机平滑跳转到 focusCoord */
  focusTrigger?: number
  /** picker 模式下的默认缩放倍率（越大越近街道） */
  pickerZoomDeg?: number
  className?: string
  ariaLabel?: string
  /** 桌面大地图总览时是否显示防重叠地点名标注 */
  showPlaceLabels?: boolean
  /** 显示复位到当前视野（核心区/全市区）的按钮 */
  showResetButton?: boolean
  onSelectPlace?: (place: PlaceItem, screenPos?: { x: number; y: number }) => void
  onBackgroundClick?: () => void
  onContextMenuAt?: (info: { lat: number; lng: number; area?: string; x: number; y: number }) => void
  onCenterChange?: (center: { lat: number; lng: number; area?: string }) => void
  onTapPreview?: () => void
  onRequestLocate?: () => void
  locating?: boolean
}

interface ProjectedWaterPolygon {
  name?: string
  rings: Array<Array<[number, number]>>
  labelPos?: [number, number]
  spanX: number
  spanY: number
}

interface ProjectedDataset {
  districts: Array<{
    id: string
    name: string
    label: [number, number]
    coreLabel: [number, number]
    polygons: Array<Array<[number, number]>>
  }>
  waterPolygons: ProjectedWaterPolygon[]
  waterLines: Array<{ coords: Array<[number, number]> }>
  parks: Array<{ rings: Array<Array<[number, number]>> }>
  roads: Array<{ tier: 1 | 2; name?: string; coords: Array<[number, number]>; mid: [number, number] }>
  bounds: {
    full: { minX: number; minY: number; maxX: number; maxY: number }
    core: { minX: number; minY: number; maxX: number; maxY: number }
  }
}

const SUZHOU_CORE_DISTRICT_LABELS: Record<string, [number, number]> = {
  huqiu: [120.548, 31.325],
  gusu: [120.619, 31.304],
  sip: [120.748, 31.296],
  wuzhong: [120.635, 31.250],
}

const SUZHOU_WATER_LABEL_OVERRIDES: Record<string, [number, number]> = {
  太湖: [120.355, 31.145],
  金鸡湖: [120.6955, 31.312],
  独墅湖: [120.696, 31.2755],
  石湖: [120.5965, 31.242],
  青剑湖: [120.719, 31.3675],
  东沙湖: [120.7685, 31.34],
  阳澄湖: [120.77, 31.39],
}

function projectBounds(
  bbox: [number, number, number, number],
  dataset: CityMapDataset,
): { minX: number; minY: number; maxX: number; maxY: number } {
  const [minLng, minLat, maxLng, maxLat] = bbox
  const [x1, y1] = projectCoord(minLng, maxLat, dataset)
  const [x2, y2] = projectCoord(maxLng, minLat, dataset)
  return {
    minX: Math.min(x1, x2),
    maxX: Math.max(x1, x2),
    minY: Math.min(y1, y2),
    maxY: Math.max(y1, y2),
  }
}

function projectRing(ring: MapCoord[], dataset: CityMapDataset): Array<[number, number]> {
  return ring.map(([lng, lat]) => projectCoord(lng, lat, dataset))
}

function buildProjectedDataset(dataset: CityMapDataset): ProjectedDataset {
  return {
    districts: dataset.districts.map((d) => {
      const coreCoord = dataset.id === 'suzhou' ? SUZHOU_CORE_DISTRICT_LABELS[d.id] : undefined
      return {
        id: d.id,
        name: d.name,
        label: projectCoord(d.labelPos[0], d.labelPos[1], dataset),
        coreLabel: coreCoord ? projectCoord(coreCoord[0], coreCoord[1], dataset) : projectCoord(d.labelPos[0], d.labelPos[1], dataset),
        polygons: d.polygons.map((ring) => projectRing(ring, dataset)),
      }
    }),
    waterPolygons: dataset.waterPolygons.map((w) => {
      const rings = w.rings.map((ring) => projectRing(ring, dataset))
      let minX = Infinity
      let maxX = -Infinity
      let minY = Infinity
      let maxY = -Infinity
      const outer = rings[0] || []
      for (const [x, y] of outer) {
        if (x < minX) minX = x
        if (x > maxX) maxX = x
        if (y < minY) minY = y
        if (y > maxY) maxY = y
      }
      const override = w.name && dataset.id === 'suzhou' ? SUZHOU_WATER_LABEL_OVERRIDES[w.name] : undefined
      const labelPos: [number, number] | undefined = override
        ? projectCoord(override[0], override[1], dataset)
        : Number.isFinite(minX)
          ? [(minX + maxX) / 2, (minY + maxY) / 2]
          : undefined
      return {
        name: w.name,
        rings,
        labelPos,
        spanX: Number.isFinite(minX) ? maxX - minX : 0,
        spanY: Number.isFinite(minY) ? maxY - minY : 0,
      }
    }),
    waterLines: dataset.waterLines.map((w) => ({
      coords: projectRing(w.coords, dataset),
    })),
    parks: dataset.parks.map((p) => ({
      rings: p.rings.map((ring) => projectRing(ring, dataset)),
    })),
    roads: dataset.roads.map((r) => {
      const coords = projectRing(r.coords, dataset)
      const mid = coords[Math.floor(coords.length / 2)] || coords[0]
      return { tier: r.tier, name: r.name, coords, mid }
    }),
    bounds: {
      full: projectBounds(dataset.bounds.full, dataset),
      core: projectBounds(dataset.bounds.core, dataset),
    },
  }
}

interface MapPalette {
  bg: string
  districtFill: string
  districtStroke: string
  districtDash: number[]
  districtLabel: string
  districtLabelHalo: string
  waterFill: string
  waterStroke: string
  waterLineStroke: string
  waterLabel: string
  waterLabelHalo: string
  parkFill: string
  parkStroke: string
  roadTier1Casing: string
  roadTier1Fill: string
  roadTier2Casing: string
  roadTier2Fill: string
  roadLabel: string
  roadLabelHalo: string
  pinFill: string
  pinHalo: string
  pinRing: string
  pinHighRing: string
  pinShadow: string
  pinLabel: string
  pinLabelHalo: string
  gpsFill: string
  gpsRing: string
}

/**
 * 方案 C · 清爽苹果风（Crisp Daylight）与配套深色模式（Dark Graphite）
 */
function getPalette(dark: boolean): MapPalette {
  if (dark) {
    return {
      bg: '#161513',
      districtFill: '#201F1C',
      districtStroke: '#383631',
      districtDash: [4, 4],
      districtLabel: 'rgba(181, 177, 167, 0.54)',
      districtLabelHalo: 'rgba(32, 31, 28, 0.88)',
      waterFill: '#1D2B32',
      waterStroke: '#2B404A',
      waterLineStroke: '#2C434E',
      waterLabel: 'rgba(130, 170, 186, 0.78)',
      waterLabelHalo: 'rgba(29, 43, 50, 0.88)',
      parkFill: '#222E24',
      parkStroke: '#2C3C2F',
      roadTier1Casing: '#181715',
      roadTier1Fill: 'rgba(88, 85, 78, 0.86)',
      roadTier2Casing: 'rgba(24, 23, 21, 0.45)',
      roadTier2Fill: 'rgba(64, 62, 56, 0.65)',
      roadLabel: 'rgba(195, 191, 182, 0.72)',
      roadLabelHalo: 'rgba(28, 27, 24, 0.92)',
      pinFill: '#E4DFD3',
      pinHalo: '#1E1D1B',
      pinRing: 'rgba(228, 223, 211, 0.24)',
      pinHighRing: 'rgba(228, 223, 211, 0.34)',
      pinShadow: 'rgba(0, 0, 0, 0.38)',
      pinLabel: '#EAE6DC',
      pinLabelHalo: 'rgba(26, 25, 22, 0.92)',
      gpsFill: '#5EA0F2',
      gpsRing: 'rgba(94, 160, 242, 0.18)',
    }
  }
  return {
    bg: '#ECECE6',
    districtFill: '#F8F8F4',
    districtStroke: '#CBCAC2',
    districtDash: [5, 4],
    districtLabel: 'rgba(92, 92, 88, 0.68)',
    districtLabelHalo: 'rgba(248, 248, 244, 0.92)',
    waterFill: '#C7E0EE',
    waterStroke: '#A6CBE0',
    waterLineStroke: '#A2C9DF',
    waterLabel: 'rgba(54, 104, 134, 0.85)',
    waterLabelHalo: 'rgba(199, 224, 238, 0.88)',
    parkFill: '#D4E7CE',
    parkStroke: '#C1DAB9',
    roadTier1Casing: '#D4CEBC',
    roadTier1Fill: '#FFFDF5',
    roadTier2Casing: 'rgba(210, 208, 200, 0.55)',
    roadTier2Fill: 'rgba(255, 255, 255, 0.88)',
    roadLabel: 'rgba(84, 83, 78, 0.78)',
    roadLabelHalo: 'rgba(248, 248, 244, 0.92)',
    pinFill: '#33312D',
    pinHalo: '#FFFFFF',
    pinRing: 'rgba(51, 49, 45, 0.18)',
    pinHighRing: 'rgba(51, 49, 45, 0.26)',
    pinShadow: 'rgba(29, 29, 27, 0.20)',
    pinLabel: '#1D1D1B',
    pinLabelHalo: 'rgba(255, 255, 255, 0.95)',
    gpsFill: '#2E74D0',
    gpsRing: 'rgba(46, 116, 208, 0.14)',
  }
}

interface Camera {
  /** 地图平面中心坐标 */
  cx: number
  cy: number
  /** 每单位地图平面坐标对应的 CSS 像素数 */
  scale: number
}

const MIN_SCALE = 360
const MAX_SCALE = 110_000
const SCALE_STEPS_M = [20, 50, 100, 200, 500, 1000, 2000, 5000, 10000, 20000]

function computeScaleBar(scale: number): { widthPx: number; label: string } {
  const metersPerPx = 111_320 / Math.max(1, scale)
  const targetMeters = metersPerPx * 64
  let chosen = SCALE_STEPS_M[SCALE_STEPS_M.length - 1]
  for (const step of SCALE_STEPS_M) {
    if (step >= targetMeters * 0.65) {
      chosen = step
      break
    }
  }
  const widthPx = Math.max(36, Math.min(96, Math.round(chosen / metersPerPx)))
  const label = chosen >= 1000 ? `${chosen / 1000} km` : `${chosen} m`
  return { widthPx, label }
}

function clamp01(value: number): number {
  return Math.max(0, Math.min(1, value))
}

function drawTrackedText(
  ctx: CanvasRenderingContext2D,
  text: string,
  x: number,
  y: number,
  tracking: number,
) {
  if (tracking <= 0) {
    ctx.textAlign = 'center'
    ctx.strokeText(text, x, y)
    ctx.fillText(text, x, y)
    return
  }
  const chars = [...text]
  const widths = chars.map((ch) => ctx.measureText(ch).width)
  const total = widths.reduce((sum, w) => sum + w, 0) + tracking * Math.max(0, chars.length - 1)
  let cur = x - total / 2
  ctx.textAlign = 'left'
  for (let i = 0; i < chars.length; i += 1) {
    ctx.strokeText(chars[i], cur, y)
    ctx.fillText(chars[i], cur, y)
    cur += widths[i] + tracking
  }
}

export function FootprintMapCanvas({
  dataset,
  mode,
  places,
  selectedPlaceId = null,
  scope = 'core',
  gpsFix = null,
  focusCoord = null,
  focusTrigger = 0,
  pickerZoomDeg = 0.014,
  className = '',
  ariaLabel,
  showPlaceLabels = false,
  showResetButton = false,
  onSelectPlace,
  onBackgroundClick,
  onContextMenuAt,
  onCenterChange,
  onTapPreview,
  onRequestLocate,
  locating = false,
}: FootprintMapCanvasProps) {
  const projected = useMemo(() => buildProjectedDataset(dataset), [dataset])
  const containerRef = useRef<HTMLDivElement>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const [size, setSize] = useState({ width: 320, height: 220 })
  const [isDark, setIsDark] = useState(() => (
    typeof document !== 'undefined' && document.documentElement.getAttribute('data-theme') === 'dark'
  ))

  const computeBoundsCamera = useCallback(
    (targetScope: 'core' | 'full', width: number, height: number): Camera => {
      const box = targetScope === 'full' ? projected.bounds.full : projected.bounds.core
      const spanX = Math.max(0.001, box.maxX - box.minX)
      const spanY = Math.max(0.001, box.maxY - box.minY)
      const pad = mode === 'preview' ? 0.90 : 0.88
      const scale = Math.min((width * pad) / spanX, (height * pad) / spanY)
      return {
        cx: (box.minX + box.maxX) / 2,
        cy: (box.minY + box.maxY) / 2,
        scale: Math.max(MIN_SCALE, Math.min(MAX_SCALE, scale)),
      }
    },
    [projected, mode],
  )

  const computeFocusCamera = useCallback(
    (coord: GeoPoint, width: number, height: number, spanDeg: number): Camera => {
      const [cx, cy] = projectCoord(coord.lng, coord.lat, dataset)
      const scale = Math.min(width, height) / Math.max(0.002, spanDeg)
      return { cx, cy, scale: Math.max(MIN_SCALE, Math.min(MAX_SCALE, scale)) }
    },
    [dataset],
  )

  const cameraRef = useRef<Camera>({ cx: 0, cy: 0, scale: 2000 })
  const initializedRef = useRef(false)
  const animRafRef = useRef<number | null>(null)
  const onCenterChangeRef = useRef(onCenterChange)
  onCenterChangeRef.current = onCenterChange
  const [renderTick, setRenderTick] = useState(0)
  const [hoveredPlaceId, setHoveredPlaceId] = useState<string | null>(null)

  const cancelAnimation = useCallback(() => {
    if (animRafRef.current !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(animRafRef.current)
    }
    animRafRef.current = null
  }, [])

  const notifyCenter = useCallback(() => {
    if (mode !== 'picker' || !onCenterChangeRef.current) return
    const { cx, cy } = cameraRef.current
    const geo = unprojectCoord(cx, cy, dataset)
    const area = resolveDistrictArea(geo.lat, geo.lng, dataset)
    onCenterChangeRef.current({ lat: geo.lat, lng: geo.lng, area })
  }, [dataset, mode])

  const animateCameraTo = useCallback((target: Camera) => {
    cancelAnimation()
    const reduced = typeof window !== 'undefined'
      && typeof window.matchMedia === 'function'
      && window.matchMedia('(prefers-reduced-motion: reduce)').matches
    if (reduced || typeof requestAnimationFrame !== 'function' || typeof performance === 'undefined') {
      cameraRef.current = target
      setRenderTick((t) => t + 1)
      notifyCenter()
      return
    }
    const start = { ...cameraRef.current }
    const startTime = performance.now()
    const duration = 180
    const step = (now: number) => {
      const progress = clamp01((now - startTime) / duration)
      const eased = 1 - (1 - progress) ** 3
      cameraRef.current = {
        cx: start.cx + (target.cx - start.cx) * eased,
        cy: start.cy + (target.cy - start.cy) * eased,
        scale: start.scale + (target.scale - start.scale) * eased,
      }
      setRenderTick((t) => t + 1)
      if (progress < 1) {
        animRafRef.current = requestAnimationFrame(step)
      } else {
        animRafRef.current = null
        notifyCenter()
      }
    }
    animRafRef.current = requestAnimationFrame(step)
  }, [cancelAnimation, notifyCenter])

  useEffect(() => cancelAnimation, [cancelAnimation])

  // 监听主题切换
  useEffect(() => {
    if (typeof document === 'undefined' || typeof MutationObserver === 'undefined') return
    const observer = new MutationObserver(() => {
      setIsDark(document.documentElement.getAttribute('data-theme') === 'dark')
    })
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] })
    return () => observer.disconnect()
  }, [])

  // 监听容器尺寸
  useEffect(() => {
    const el = containerRef.current
    if (!el) return
    const update = () => {
      const rect = el.getBoundingClientRect()
      const w = Math.max(120, Math.round(rect.width))
      const h = Math.max(100, Math.round(rect.height))
      setSize((prev) => (prev.width === w && prev.height === h ? prev : { width: w, height: h }))
    }
    update()
    if (typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(update)
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  // 初始化视角 / 切换 scope
  const prevScopeRef = useRef(scope)
  useEffect(() => {
    if (mode === 'picker') {
      if (!initializedRef.current) {
        const start = focusCoord ?? { lat: 31.312, lng: 120.628 }
        cameraRef.current = computeFocusCamera(start, size.width, size.height, pickerZoomDeg)
        initializedRef.current = true
        setRenderTick((t) => t + 1)
        notifyCenter()
      }
      return
    }
    if (mode === 'preview' && focusCoord) {
      cameraRef.current = computeFocusCamera(focusCoord, size.width, size.height, 0.032)
      initializedRef.current = true
      setRenderTick((t) => t + 1)
      return
    }
    const target = computeBoundsCamera(scope, size.width, size.height)
    const scopeChanged = initializedRef.current && prevScopeRef.current !== scope
    prevScopeRef.current = scope
    if (scopeChanged && mode === 'interactive') {
      animateCameraTo(target)
      return
    }
    cancelAnimation()
    cameraRef.current = target
    initializedRef.current = true
    setRenderTick((t) => t + 1)
  }, [scope, size.width, size.height, mode, focusCoord, pickerZoomDeg, computeBoundsCamera, computeFocusCamera, notifyCenter, animateCameraTo, cancelAnimation])

  // 响应显式聚焦（例如点击「回到定位」或选中某个候选）
  const lastFocusTriggerRef = useRef(focusTrigger)
  useEffect(() => {
    if (!focusTrigger || focusTrigger === lastFocusTriggerRef.current || !focusCoord) return
    lastFocusTriggerRef.current = focusTrigger
    const targetSpan = mode === 'picker' ? pickerZoomDeg : 0.028
    animateCameraTo(computeFocusCamera(focusCoord, size.width, size.height, targetSpan))
  }, [focusTrigger, focusCoord, mode, pickerZoomDeg, size.width, size.height, computeFocusCamera, animateCameraTo])

  // 预计算点位平面坐标
  const projectedPins = useMemo(
    () =>
      places.map((item) => {
        const [x, y] = projectCoord(item.place.lng, item.place.lat, dataset)
        return { ...item, x, y }
      }),
    [places, dataset],
  )

  // 绘制 Canvas
  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    const ctx = canvas.getContext('2d')
    if (!ctx) return

    const dpr = typeof window !== 'undefined' ? Math.min(window.devicePixelRatio || 1, 2.5) : 1
    const { width, height } = size
    if (canvas.width !== Math.round(width * dpr) || canvas.height !== Math.round(height * dpr)) {
      canvas.width = Math.round(width * dpr)
      canvas.height = Math.round(height * dpr)
    }

    const palette = getPalette(isDark)
    const { cx, cy, scale } = cameraRef.current
    const halfW = width / 2
    const halfH = height / 2
    const toScreenX = (x: number) => (x - cx) * scale + halfW
    const toScreenY = (y: number) => (y - cy) * scale + halfH

    // 视口世界裁剪盒（含留边）
    const viewMinX = cx - (halfW + 48) / scale
    const viewMaxX = cx + (halfW + 48) / scale
    const viewMinY = cy - (halfH + 48) / scale
    const viewMaxY = cy + (halfH + 48) / scale

    ctx.save()
    ctx.scale(dpr, dpr)
    ctx.fillStyle = palette.bg
    ctx.fillRect(0, 0, width, height)

    const tracePath = (pts: Array<[number, number]>, close: boolean) => {
      if (pts.length < 2) return
      ctx.moveTo(toScreenX(pts[0][0]), toScreenY(pts[0][1]))
      for (let i = 1; i < pts.length; i += 1) {
        ctx.lineTo(toScreenX(pts[i][0]), toScreenY(pts[i][1]))
      }
      if (close) ctx.closePath()
    }

    // 1. 六大市区面（先填充，虚线边界稍后压在路网之上）
    ctx.fillStyle = palette.districtFill
    for (let i = projected.districts.length - 1; i >= 0; i -= 1) {
      const district = projected.districts[i]
      ctx.beginPath()
      for (const ring of district.polygons) {
        tracePath(ring, true)
      }
      ctx.fill()
    }

    // 2. 公园与古典园林绿地
    if (scale >= 900) {
      ctx.save()
      ctx.globalAlpha = clamp01((scale - 850) / 700)
      ctx.fillStyle = palette.parkFill
      ctx.strokeStyle = palette.parkStroke
      ctx.lineWidth = 0.7
      ctx.beginPath()
      for (const park of projected.parks) {
        for (const ring of park.rings) {
          tracePath(ring, true)
        }
      }
      ctx.fill()
      ctx.stroke()
      ctx.restore()
    }

    // 3. 水系（清澈浅天蓝湖泊面 + 运河/护城河线）
    ctx.fillStyle = palette.waterFill
    ctx.strokeStyle = palette.waterStroke
    ctx.lineWidth = 0.9
    ctx.lineJoin = 'round'
    ctx.beginPath()
    for (const water of projected.waterPolygons) {
      for (const ring of water.rings) {
        tracePath(ring, true)
      }
    }
    ctx.fill()
    ctx.stroke()

    ctx.strokeStyle = palette.waterLineStroke
    ctx.lineWidth = Math.max(1.25, Math.min(3.6, scale / 2400))
    ctx.lineCap = 'round'
    ctx.lineJoin = 'round'
    ctx.beginPath()
    for (const line of projected.waterLines) {
      tracePath(line.coords, false)
    }
    ctx.stroke()

    // 4. 核心区路网（清爽苹果风：暖白高光主干道 + 次干道白芯，随缩放平滑渐显）
    const tier1Alpha = mode === 'preview'
      ? clamp01((scale - 1700) / 1400) * 0.65
      : clamp01((scale - 1800) / 1400)
    const tier2Alpha = mode === 'preview'
      ? 0
      : clamp01((scale - 2600) / 2400)

    ctx.lineCap = 'round'
    ctx.lineJoin = 'round'

    if (tier2Alpha > 0.02) {
      const t2Width = Math.max(0.95, Math.min(2.6, scale / 4200))
      ctx.save()
      ctx.globalAlpha = tier2Alpha
      ctx.beginPath()
      for (const road of projected.roads) {
        if (road.tier !== 2) continue
        const [mx, my] = road.mid
        if (mx < viewMinX || mx > viewMaxX || my < viewMinY || my > viewMaxY) continue
        tracePath(road.coords, false)
      }
      ctx.strokeStyle = palette.roadTier2Casing
      ctx.lineWidth = t2Width + 0.95
      ctx.stroke()
      ctx.strokeStyle = palette.roadTier2Fill
      ctx.lineWidth = t2Width
      ctx.stroke()
      ctx.restore()
    }

    if (tier1Alpha > 0.02) {
      const t1Width = Math.max(1.75, Math.min(4.2, scale / 1850))
      ctx.save()
      ctx.globalAlpha = tier1Alpha
      ctx.beginPath()
      for (const road of projected.roads) {
        if (road.tier !== 1) continue
        const [mx, my] = road.mid
        if (mx < viewMinX || mx > viewMaxX || my < viewMinY || my > viewMaxY) continue
        tracePath(road.coords, false)
      }
      ctx.strokeStyle = palette.roadTier1Casing
      ctx.lineWidth = t1Width + 1.25
      ctx.stroke()
      ctx.strokeStyle = palette.roadTier1Fill
      ctx.lineWidth = t1Width
      ctx.stroke()
      ctx.restore()
    }

    // 5. 行政区划虚线边界（与实线道路明确区分）
    ctx.save()
    ctx.setLineDash(palette.districtDash)
    ctx.strokeStyle = palette.districtStroke
    ctx.lineWidth = mode === 'preview' ? 0.85 : 1.0
    ctx.lineJoin = 'round'
    for (let i = projected.districts.length - 1; i >= 0; i -= 1) {
      const district = projected.districts[i]
      ctx.beginPath()
      for (const ring of district.polygons) {
        tracePath(ring, true)
      }
      ctx.stroke()
    }
    ctx.restore()

    // 6. 湖泊水系标注（斜体蓝灰 + 柔和光晕，按屏幕跨度自动过滤小湖避免拥挤）
    if (mode !== 'preview') {
      ctx.save()
      ctx.font = 'italic 500 10.5px "PingFang SC", -apple-system, BlinkMacSystemFont, sans-serif'
      ctx.textAlign = 'center'
      ctx.textBaseline = 'middle'
      ctx.lineWidth = 2.8
      ctx.strokeStyle = palette.waterLabelHalo
      ctx.fillStyle = palette.waterLabel
      const placedLakes: Array<[number, number]> = []
      for (const water of projected.waterPolygons) {
        if (!water.name || !water.labelPos) continue
        const screenSpan = Math.max(water.spanX * scale, water.spanY * scale)
        if (screenSpan < 26) continue
        const sx = toScreenX(water.labelPos[0])
        const sy = toScreenY(water.labelPos[1])
        if (sx < 34 || sx > width - 34 || sy < 22 || sy > height - 22) continue
        if (placedLakes.some(([lx, ly]) => Math.hypot(lx - sx, ly - sy) < 58)) continue
        placedLakes.push([sx, sy])
        ctx.strokeText(water.name, sx, sy)
        ctx.fillText(water.name, sx, sy)
      }
      ctx.restore()
    }

    // 7. 行政区划标注（带纸色光晕，放大到街道级时平滑退隐）
    if (mode !== 'preview' && scale < 16000) {
      const districtAlpha = scale > 10500 ? clamp01((16000 - scale) / 5500) : 1
      ctx.save()
      ctx.globalAlpha = districtAlpha
      ctx.font = '500 11.5px "PingFang SC", -apple-system, BlinkMacSystemFont, sans-serif'
      ctx.textBaseline = 'middle'
      ctx.lineWidth = 3.2
      ctx.strokeStyle = palette.districtLabelHalo
      ctx.fillStyle = palette.districtLabel
      const useCoreAnchors = scope === 'core' && scale >= 2200
      for (const district of projected.districts) {
        const anchor = useCoreAnchors ? district.coreLabel : district.label
        const sx = toScreenX(anchor[0])
        const sy = toScreenY(anchor[1])
        if (sx < 32 || sx > width - 32 || sy < 22 || sy > height - 22) continue
        drawTrackedText(ctx, district.name, sx, sy, 1)
      }
      ctx.restore()
    }

    // 8. 街道名称标注（选点/高倍缩放时稀疏绘制防重叠 + 纸色描边保可读性）
    if (scale >= 13500) {
      ctx.save()
      ctx.font = '500 10px "PingFang SC", -apple-system, BlinkMacSystemFont, sans-serif'
      ctx.textAlign = 'center'
      ctx.textBaseline = 'middle'
      ctx.lineWidth = 2.8
      ctx.strokeStyle = palette.roadLabelHalo
      ctx.fillStyle = palette.roadLabel
      const placedLabels: Array<[number, number]> = []
      const seenRoadNames = new Set<string>()
      for (const road of projected.roads) {
        if (!road.name || seenRoadNames.has(road.name)) continue
        if (road.tier === 2 && scale < 22000) continue
        const sx = toScreenX(road.mid[0])
        const sy = toScreenY(road.mid[1])
        if (sx < 40 || sx > width - 40 || sy < 24 || sy > height - 24) continue
        if (placedLabels.some(([px, py]) => Math.hypot(px - sx, py - sy) < 92)) continue
        seenRoadNames.add(road.name)
        placedLabels.push([sx, sy])
        ctx.strokeText(road.name, sx, sy)
        ctx.fillText(road.name, sx, sy)
        if (placedLabels.length >= 16) break
      }
      ctx.restore()
    }

    // 9. GPS 蓝点与精度圈
    if (gpsFix) {
      const [gx, gy] = projectCoord(gpsFix.lng, gpsFix.lat, dataset)
      const sx = toScreenX(gx)
      const sy = toScreenY(gy)
      if (gpsFix.accuracyM && gpsFix.accuracyM > 0) {
        const radiusPx = Math.max(8, Math.min(180, (gpsFix.accuracyM / 111_320) * scale))
        ctx.beginPath()
        ctx.arc(sx, sy, radiusPx, 0, Math.PI * 2)
        ctx.fillStyle = palette.gpsRing
        ctx.fill()
      }
      ctx.beginPath()
      ctx.arc(sx, sy, 5.5, 0, Math.PI * 2)
      ctx.fillStyle = palette.pinHalo
      ctx.fill()
      ctx.beginPath()
      ctx.arc(sx, sy, 3.8, 0, Math.PI * 2)
      ctx.fillStyle = palette.gpsFill
      ctx.fill()
    }

    // 10. 地点点位（石墨主色，带轻投影、高频细环与防重叠标注）
    const pinLabelBoxes: Array<[number, number]> = []
    for (const item of projectedPins) {
      const sx = toScreenX(item.x)
      const sy = toScreenY(item.y)
      if (sx < -20 || sx > width + 20 || sy < -20 || sy > height + 20) continue
      const isSelected = item.place.id === selectedPlaceId
      const isHovered = item.place.id === hoveredPlaceId
      const tier = visitTier(item.visitCount)
      const baseRadius = mode === 'preview'
        ? (tier === 3 ? 5.2 : tier === 2 ? 4.2 : 3.2)
        : (tier === 3 ? 6.8 : tier === 2 ? 5.2 : 3.9)
      const drawRadius = isHovered && !isSelected ? baseRadius + 0.8 : baseRadius

      // 5次+高频地点同心微环
      if (tier === 3 && !isSelected && mode !== 'preview') {
        ctx.beginPath()
        ctx.arc(sx, sy, drawRadius + 4.4, 0, Math.PI * 2)
        ctx.strokeStyle = palette.pinHighRing
        ctx.lineWidth = 1.1
        ctx.stroke()
      }

      if (isSelected || isHovered) {
        ctx.beginPath()
        ctx.arc(sx, sy, drawRadius + (isSelected ? 6.5 : 4.5), 0, Math.PI * 2)
        ctx.fillStyle = palette.pinRing
        ctx.fill()
      }

      ctx.save()
      ctx.shadowColor = palette.pinShadow
      ctx.shadowBlur = mode === 'preview' ? 2.5 : 5
      ctx.shadowOffsetY = mode === 'preview' ? 1 : 1.5
      ctx.beginPath()
      ctx.arc(sx, sy, drawRadius + 1.8, 0, Math.PI * 2)
      ctx.fillStyle = palette.pinHalo
      ctx.fill()
      ctx.restore()

      ctx.beginPath()
      ctx.arc(sx, sy, drawRadius, 0, Math.PI * 2)
      ctx.fillStyle = palette.pinFill
      ctx.fill()

      // 选点模式、高缩放、或桌面大地图总览时显示防重叠地点名
      const wantLabel = (mode === 'picker' && scale >= 8000)
        || isSelected
        || isHovered
        || (mode === 'interactive' && (showPlaceLabels || (scale >= 6500 && tier >= 2)))
      if (wantLabel) {
        const shouldDraw = isSelected || isHovered || !pinLabelBoxes.some(([px, py]) => Math.abs(px - sx) < 92 && Math.abs(py - sy) < 22)
        if (shouldDraw) {
          pinLabelBoxes.push([sx, sy])
          ctx.font = isSelected || isHovered
            ? '600 12px "PingFang SC", -apple-system, BlinkMacSystemFont, sans-serif'
            : '500 11px "PingFang SC", -apple-system, BlinkMacSystemFont, sans-serif'
          ctx.textAlign = 'left'
          ctx.textBaseline = 'middle'
          ctx.lineWidth = 3.5
          ctx.strokeStyle = palette.pinLabelHalo
          const labelText = tier === 3 && mode === 'interactive' ? `${item.place.name} · ${item.visitCount}` : item.place.name
          ctx.strokeText(labelText, sx + drawRadius + 6, sy)
          ctx.fillStyle = palette.pinLabel
          ctx.fillText(labelText, sx + drawRadius + 6, sy)
        }
      }
    }

    ctx.restore()
  }, [projected, projectedPins, size, isDark, mode, scope, selectedPlaceId, hoveredPlaceId, gpsFix, dataset, showPlaceLabels, renderTick])

  // 手势交互：单指拖动 + 双指缩放 + 滚轮缩放 + 点击命中地点
  const pointersRef = useRef<Map<number, { x: number; y: number }>>(new Map())
  const dragStartRef = useRef<{
    x: number
    y: number
    cx: number
    cy: number
    moved: boolean
  } | null>(null)
  const pinchStartRef = useRef<{
    dist: number
    midX: number
    midY: number
    cx: number
    cy: number
    scale: number
  } | null>(null)

  const longPressTimerRef = useRef<number | null>(null)

  const clearLongPress = () => {
    if (longPressTimerRef.current !== null) {
      window.clearTimeout(longPressTimerRef.current)
      longPressTimerRef.current = null
    }
  }

  const screenToGeo = (x: number, y: number) => {
    const { cx, cy, scale } = cameraRef.current
    const worldX = cx + (x - size.width / 2) / scale
    const worldY = cy + (y - size.height / 2) / scale
    const geo = unprojectCoord(worldX, worldY, dataset)
    return {
      lat: geo.lat,
      lng: geo.lng,
      area: resolveDistrictArea(geo.lat, geo.lng, dataset),
    }
  }

  const handlePointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (mode === 'preview') {
      onTapPreview?.()
      return
    }
    if (e.button === 2) return
    cancelAnimation()
    e.currentTarget.setPointerCapture(e.pointerId)
    pointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY })
    if (pointersRef.current.size === 1) {
      dragStartRef.current = {
        x: e.clientX,
        y: e.clientY,
        cx: cameraRef.current.cx,
        cy: cameraRef.current.cy,
        moved: false,
      }
      pinchStartRef.current = null
      clearLongPress()
      if (onContextMenuAt && e.pointerType === 'touch') {
        const rect = e.currentTarget.getBoundingClientRect()
        const relX = e.clientX - rect.left
        const relY = e.clientY - rect.top
        longPressTimerRef.current = window.setTimeout(() => {
          if (dragStartRef.current && !dragStartRef.current.moved) {
            dragStartRef.current.moved = true
            const geo = screenToGeo(relX, relY)
            onContextMenuAt({ ...geo, x: relX, y: relY })
          }
        }, 520)
      }
    } else if (pointersRef.current.size === 2) {
      clearLongPress()
      const [p1, p2] = [...pointersRef.current.values()]
      pinchStartRef.current = {
        dist: Math.max(10, Math.hypot(p2.x - p1.x, p2.y - p1.y)),
        midX: (p1.x + p2.x) / 2,
        midY: (p1.y + p2.y) / 2,
        cx: cameraRef.current.cx,
        cy: cameraRef.current.cy,
        scale: cameraRef.current.scale,
      }
      dragStartRef.current = null
    }
  }

  const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (mode === 'preview') return
    if (!pointersRef.current.has(e.pointerId)) {
      if (e.pointerType === 'mouse' && mode === 'interactive' && onSelectPlace) {
        const rect = e.currentTarget.getBoundingClientRect()
        const mx = e.clientX - rect.left
        const my = e.clientY - rect.top
        const { cx, cy, scale } = cameraRef.current
        let hitId: string | null = null
        let bestDist = 18
        for (const item of projectedPins) {
          const sx = (item.x - cx) * scale + size.width / 2
          const sy = (item.y - cy) * scale + size.height / 2
          const dist = Math.hypot(sx - mx, sy - my)
          if (dist <= bestDist) {
            bestDist = dist
            hitId = item.place.id
          }
        }
        setHoveredPlaceId((prev) => (prev === hitId ? prev : hitId))
      }
      return
    }
    pointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY })

    if (pointersRef.current.size === 2 && pinchStartRef.current) {
      clearLongPress()
      const [p1, p2] = [...pointersRef.current.values()]
      const dist = Math.max(10, Math.hypot(p2.x - p1.x, p2.y - p1.y))
      const factor = dist / pinchStartRef.current.dist
      const nextScale = Math.max(MIN_SCALE, Math.min(MAX_SCALE, pinchStartRef.current.scale * factor))
      const rect = e.currentTarget.getBoundingClientRect()
      const midX = (p1.x + p2.x) / 2 - rect.left
      const midY = (p1.y + p2.y) / 2 - rect.top
      const startMidX = pinchStartRef.current.midX - rect.left
      const startMidY = pinchStartRef.current.midY - rect.top
      const worldX = pinchStartRef.current.cx + (startMidX - size.width / 2) / pinchStartRef.current.scale
      const worldY = pinchStartRef.current.cy + (startMidY - size.height / 2) / pinchStartRef.current.scale
      cameraRef.current = {
        cx: worldX - (midX - size.width / 2) / nextScale,
        cy: worldY - (midY - size.height / 2) / nextScale,
        scale: nextScale,
      }
      setRenderTick((t) => t + 1)
      notifyCenter()
      return
    }

    if (pointersRef.current.size === 1 && dragStartRef.current) {
      const dx = e.clientX - dragStartRef.current.x
      const dy = e.clientY - dragStartRef.current.y
      if (Math.hypot(dx, dy) > 5) {
        dragStartRef.current.moved = true
        clearLongPress()
      }
      cameraRef.current = {
        ...cameraRef.current,
        cx: dragStartRef.current.cx - dx / cameraRef.current.scale,
        cy: dragStartRef.current.cy - dy / cameraRef.current.scale,
      }
      setRenderTick((t) => t + 1)
      notifyCenter()
    }
  }

  const handlePointerLeave = () => {
    if (hoveredPlaceId !== null) setHoveredPlaceId(null)
  }

  const handlePointerUp = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (mode === 'preview') return
    clearLongPress()
    const wasTap = dragStartRef.current && !dragStartRef.current.moved && pointersRef.current.size === 1
    pointersRef.current.delete(e.pointerId)
    if (pointersRef.current.size === 0) {
      dragStartRef.current = null
      pinchStartRef.current = null
    }
    if (wasTap) {
      const rect = e.currentTarget.getBoundingClientRect()
      const tapX = e.clientX - rect.left
      const tapY = e.clientY - rect.top
      const { cx, cy, scale } = cameraRef.current
      let closest: { place: PlaceItem; dist: number; sx: number; sy: number } | null = null
      for (const item of projectedPins) {
        const sx = (item.x - cx) * scale + size.width / 2
        const sy = (item.y - cy) * scale + size.height / 2
        const dist = Math.hypot(sx - tapX, sy - tapY)
        if (dist <= 24 && (!closest || dist < closest.dist)) {
          closest = { place: item.place, dist, sx, sy }
        }
      }
      if (closest && onSelectPlace) {
        onSelectPlace(closest.place, { x: closest.sx, y: closest.sy })
      } else {
        onBackgroundClick?.()
      }
    }
  }

  const handleContextMenu = (e: React.MouseEvent<HTMLCanvasElement>) => {
    if (!onContextMenuAt || mode === 'preview') return
    e.preventDefault()
    const rect = e.currentTarget.getBoundingClientRect()
    const x = e.clientX - rect.left
    const y = e.clientY - rect.top
    const geo = screenToGeo(x, y)
    onContextMenuAt({ ...geo, x, y })
  }

  const handleWheel = (e: React.WheelEvent<HTMLCanvasElement>) => {
    if (mode === 'preview') return
    e.preventDefault()
    cancelAnimation()
    const rect = e.currentTarget.getBoundingClientRect()
    const mouseX = e.clientX - rect.left
    const mouseY = e.clientY - rect.top
    const { cx, cy, scale } = cameraRef.current
    const factor = e.deltaY < 0 ? 1.2 : 1 / 1.2
    const nextScale = Math.max(MIN_SCALE, Math.min(MAX_SCALE, scale * factor))
    if (mode === 'interactive') {
      const worldX = cx + (mouseX - size.width / 2) / scale
      const worldY = cy + (mouseY - size.height / 2) / scale
      cameraRef.current = {
        cx: worldX - (mouseX - size.width / 2) / nextScale,
        cy: worldY - (mouseY - size.height / 2) / nextScale,
        scale: nextScale,
      }
    } else {
      cameraRef.current = { ...cameraRef.current, scale: nextScale }
    }
    setRenderTick((t) => t + 1)
    notifyCenter()
  }

  const zoomBy = (factor: number) => {
    const nextScale = Math.max(MIN_SCALE, Math.min(MAX_SCALE, cameraRef.current.scale * factor))
    animateCameraTo({ ...cameraRef.current, scale: nextScale })
  }

  const resetCamera = () => {
    animateCameraTo(computeBoundsCamera(scope, size.width, size.height))
  }

  const scaleBar = mode !== 'preview' ? computeScaleBar(cameraRef.current.scale) : null

  return (
    <div
      ref={containerRef}
      className={`footprint-map-host is-${mode} ${hoveredPlaceId ? 'is-hovering-pin' : ''} ${className}`.trim()}
      aria-label={ariaLabel || `${dataset.name}离线足迹地图`}
    >
      <canvas
        ref={canvasRef}
        className="footprint-map-canvas"
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerLeave={handlePointerLeave}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerUp}
        onContextMenu={handleContextMenu}
        onWheel={handleWheel}
      />

      {mode === 'picker' && (
        <div className="footprint-map-crosshair" aria-hidden="true">
          <span className="footprint-map-crosshair-pin" />
          <span className="footprint-map-crosshair-stem" />
          <span className="footprint-map-crosshair-dot" />
        </div>
      )}

      {mode !== 'preview' && (
        <div className="footprint-map-controls">
          {onRequestLocate && (
            <button
              type="button"
              className={`footprint-map-ctrl-btn ${locating ? 'is-locating' : ''}`}
              aria-label="回到当前位置"
              onClick={onRequestLocate}
            >
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
                <circle cx="12" cy="12" r="3" />
                <path d="M12 2v4M12 18v4M2 12h4M18 12h4" />
              </svg>
            </button>
          )}
          <button type="button" className="footprint-map-ctrl-btn" aria-label="放大地图" onClick={() => zoomBy(1.45)}>
            +
          </button>
          <button type="button" className="footprint-map-ctrl-btn" aria-label="缩小地图" onClick={() => zoomBy(1 / 1.45)}>
            −
          </button>
          {showResetButton && (
            <button type="button" className="footprint-map-ctrl-btn" aria-label="重置地图视野" title="重置视野" onClick={resetCamera}>
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
                <path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5" />
              </svg>
            </button>
          )}
        </div>
      )}

      <div className="footprint-map-bottom-left">
        {scaleBar && (
          <div className="footprint-map-scale" aria-hidden="true">
            <span className="footprint-map-scale-line" style={{ width: `${scaleBar.widthPx}px` }} />
            <span>{scaleBar.label}</span>
          </div>
        )}
        <span className="footprint-map-attribution">{dataset.attribution}</span>
      </div>
    </div>
  )
}
