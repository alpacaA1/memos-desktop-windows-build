import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent, type CSSProperties } from 'react'
import { FootprintMapCanvas, type GpsFix } from '../shared/FootprintMapCanvas'
import {
  POOR_GPS_ACCURACY_M,
  findNearbyPlaces,
  formatDistanceLabel,
  haversineMeters,
  isPointInCityBounds,
  resolveDistrictArea,
  roundCoord,
  type CityMapDataset,
} from '../shared/footprint-geo'
import {
  createPlaceWithVisit,
  deletePlaceWithVisits,
  deleteVisitItem,
  mergePlaces,
  projectFootprintData,
  savePlaceItem,
  saveVisitItem,
} from '../shared/footprint-store'
import { SUZHOU_CITY_ID, loadCityMap } from '../shared/suzhou-map'
import {
  cachePlanPhotoDisplayUrl,
  evictPlanPhotoDisplayUrl,
  getPlanPhotoForDisplay,
  peekPlanPhotoDisplayUrl,
  prepareImageFile,
  savePlanPhoto,
} from '../shared/plan-photos'
import { addPlanTag, getAmapApiKey } from '../shared/settings'
import {
  extractUrlFromShareText,
  resolveMapLinkInput,
  searchAmapPlaces,
  type AmapPoiResult,
} from '../shared/footprint-links'
import { parseJpegExif, type PhotoExifInfo } from '../shared/photo-exif'
import { pickAndroidPhotos } from './platform'
import type { PlaceItem, PlaceSource, PlanItem, PlanTag, VisitItem } from '../shared/types'

const SUZHOU_DEFAULT_CENTER = { lat: 31.3125, lng: 120.6305 }
const companionLabels: Record<PlanItem['companion'], string> = {
  undecided: '同行未定',
  solo: '独自',
  together: '结伴',
}
const tagHues = [348, 36, 215, 270, 150, 185, 18, 300, 90, 245, 45, 330]

function tagStyle(tag: PlanTag): CSSProperties {
  return { '--plan-tag-hue': `${tag.hue}deg` } as CSSProperties
}

function nextTagHue(tags: PlanTag[]): number {
  const used = new Set(tags.map((t) => t.hue))
  const available = tagHues.find((h) => !used.has(h))
  return available ?? Number(((tags.length * 137.508) % 360).toFixed(3))
}

function todayKey(): string {
  const now = new Date()
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`
}

function formatVisitDate(dateStr?: string): string {
  if (!dateStr) return ''
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr)
  if (!match) return dateStr
  const [, y, m, d] = match
  const nowYear = String(new Date().getFullYear())
  return y === nowYear ? `${Number(m)}月${Number(d)}日` : `${y}年${Number(m)}月${Number(d)}日`
}

function formatSlashDate(dateStr?: string): string {
  if (!dateStr) return ''
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr)
  if (!match) return dateStr
  return `${match[1]}/${Number(match[2])}/${Number(match[3])}`
}

function createId(): string {
  return crypto.randomUUID()
}

function formatError(err: unknown, fallback: string): string {
  if (typeof err === 'string' && err.trim()) return err.trim()
  if (err instanceof Error && err.message.trim()) return err.message.trim()
  return fallback
}

function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    if (typeof FileReader === 'undefined') {
      reject(new Error('FileReader unavailable'))
      return
    }
    const reader = new FileReader()
    reader.onload = () => (typeof reader.result === 'string' ? resolve(reader.result) : reject(new Error('Invalid data URL')))
    reader.onerror = () => reject(reader.error || new Error('Failed to read blob'))
    reader.readAsDataURL(blob)
  })
}

function VisitPhoto({
  id,
  preview = true,
  onOpen,
  onRemove,
}: {
  id: string
  preview?: boolean
  onOpen?: (src: string, alt: string) => void
  onRemove?: () => void
}) {
  const [url, setUrl] = useState(() => peekPlanPhotoDisplayUrl(id, preview))
  const [failed, setFailed] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const dataFallbackTriedRef = useRef(false)

  useEffect(() => {
    let active = true
    dataFallbackTriedRef.current = false
    const cached = peekPlanPhotoDisplayUrl(id, preview)
    setFailed(false)
    setUrl(cached)
    if (cached) return () => { active = false }
    void getPlanPhotoForDisplay(id, preview)
      .then((blob) => {
        if (!active) return
        if (!blob) {
          setFailed(true)
          return
        }
        setUrl(cachePlanPhotoDisplayUrl(id, preview, blob))
      })
      .catch(() => {
        if (active) setFailed(true)
      })
    return () => { active = false }
  }, [id, preview, attempt])

  const handleImgError = () => {
    evictPlanPhotoDisplayUrl(id, preview)
    if (dataFallbackTriedRef.current) {
      setFailed(true)
      return
    }
    dataFallbackTriedRef.current = true
    void getPlanPhotoForDisplay(id, false)
      .then((blob) => (blob ? blobToDataUrl(blob) : null))
      .then((dataUrl) => {
        if (dataUrl) setUrl(dataUrl)
        else setFailed(true)
      })
      .catch(() => setFailed(true))
  }

  return (
    <div className="mf-photo-tile">
      {url && !failed ? (
        <img
          src={url}
          alt="打卡照片"
          loading="lazy"
          onClick={onOpen ? () => onOpen(url, '打卡照片') : undefined}
          onError={handleImgError}
        />
      ) : (
        <div className="mf-photo-fallback">
          {failed ? (
            <button type="button" onClick={() => setAttempt((v) => v + 1)}>重试</button>
          ) : '加载中'}
        </div>
      )}
      {onRemove && (
        <button
          type="button"
          className="mf-photo-remove"
          aria-label="移除照片"
          onClick={onRemove}
        >
          ×
        </button>
      )}
    </div>
  )
}

async function requestForegroundLocation(): Promise<GpsFix | null> {
  if (typeof navigator === 'undefined' || !navigator.geolocation) return null
  return new Promise((resolve) => {
    try {
      navigator.geolocation.getCurrentPosition(
        (pos) => {
          resolve({
            lat: roundCoord(pos.coords.latitude),
            lng: roundCoord(pos.coords.longitude),
            accuracyM: Number.isFinite(pos.coords.accuracy) ? Math.round(pos.coords.accuracy) : undefined,
          })
        },
        () => resolve(null),
        { enableHighAccuracy: true, timeout: 8000, maximumAge: 15_000 },
      )
    } catch {
      resolve(null)
    }
  })
}

export interface MobileFootprintViewProps {
  places: PlaceItem[]
  visits: VisitItem[]
  tags: PlanTag[]
  plans?: PlanItem[]
  busy: boolean
  /** 递增此计数可从顶栏按钮直接唤起现场打卡 */
  checkinTrigger: number
  initialPlanToCheckin?: PlanItem | null
  onConsumePlanCheckin?: () => void
  onChanged: () => Promise<void>
  onOpenLightbox: (src: string, alt: string) => void
  onOverlayChange?: (fullscreenOpen: boolean) => void
}

type FootprintOverlay =
  | { kind: 'none' }
  | { kind: 'picker'; returnToDetailId?: string; editingPlaceId?: string }
  | {
    kind: 'checkin'
    existingPlace: PlaceItem | null
    newPlaceDraft: {
      name: string
      lat: number
      lng: number
      area?: string
      city: string
      source: PlaceSource
      sourceUrl?: string
      accuracyM?: number
      tagIds: string[]
      note: string
    } | null
    distanceM?: number
    editingVisit?: VisitItem | null
  }
  | { kind: 'detail'; placeId: string }

export function MobileFootprintView({
  places,
  visits,
  tags,
  plans = [],
  busy,
  checkinTrigger,
  initialPlanToCheckin = null,
  onConsumePlanCheckin,
  onChanged,
  onOpenLightbox,
  onOverlayChange,
}: MobileFootprintViewProps) {
  const [mapData, setMapData] = useState<CityMapDataset | null>(null)
  const [homeSubTab, setHomeSubTab] = useState<'map' | 'places' | 'timeline'>('map')
  const [mapScope, setMapScope] = useState<'core' | 'full'>('core')
  const [selectedTagId, setSelectedTagId] = useState<string>('all')
  const [selectedArea, setSelectedArea] = useState<string>('all')
  const [selectedMapPlaceId, setSelectedMapPlaceId] = useState<string | null>(null)
  const [overlay, setOverlay] = useState<FootprintOverlay>({ kind: 'none' })
  const [saving, setSaving] = useState(false)
  const [notice, setNotice] = useState('')
  const [error, setError] = useState('')

  // 定位 & 选点器状态
  const [locating, setLocating] = useState(false)
  const [gpsFix, setGpsFix] = useState<GpsFix | null>(null)
  const [pickerCenter, setPickerCenter] = useState<{ lat: number; lng: number; area?: string }>({
    ...SUZHOU_DEFAULT_CENTER,
    area: '姑苏区',
  })
  const [pickerFocusTrigger, setPickerFocusTrigger] = useState(0)
  const [pickerFocusCoord, setPickerFocusCoord] = useState<{ lat: number; lng: number } | null>(null)
  const [pickerSelectedExistingId, setPickerSelectedExistingId] = useState<string | null>(null)
  const [pickerCreatingNew, setPickerCreatingNew] = useState(false)
  const [pickerNewName, setPickerNewName] = useState('')
  const [pickerSource, setPickerSource] = useState<PlaceSource | null>(null)
  const [pickerSourceUrl, setPickerSourceUrl] = useState<string | undefined>(undefined)
  const [pickerQuery, setPickerQuery] = useState('')
  const [pickerLookupBusy, setPickerLookupBusy] = useState(false)
  const [pickerLookupHint, setPickerLookupHint] = useState('')
  const [pickerPois, setPickerPois] = useState<AmapPoiResult[]>([])
  const [amapKey, setAmapKey] = useState('')

  // 打卡编辑器状态
  const [visitText, setVisitText] = useState('')
  const [visitDate, setVisitDate] = useState(todayKey)
  const [visitCompanion, setVisitCompanion] = useState<PlanItem['companion']>('undecided')
  const [visitPhotoIds, setVisitPhotoIds] = useState<string[]>([])
  const [visitPlanId, setVisitPlanId] = useState<string | undefined>(undefined)
  const [pendingPlanMeta, setPendingPlanMeta] = useState<PlanItem | null>(null)
  const [exifHint, setExifHint] = useState<(PhotoExifInfo & { area?: string }) | null>(null)
  const [photoUploading, setPhotoUploading] = useState(false)
  const [newTagInput, setNewTagInput] = useState('')
  const photoInputRef = useRef<HTMLInputElement>(null)

  // 详情页编辑/合并/删除状态
  const [editingDetailPlace, setEditingDetailPlace] = useState(false)
  const [editPlaceName, setEditPlaceName] = useState('')
  const [editPlaceNote, setEditPlaceNote] = useState('')
  const [editPlaceArea, setEditPlaceArea] = useState('')
  const [editPlaceTagIds, setEditPlaceTagIds] = useState<string[]>([])
  const [mergingPlaceId, setMergingPlaceId] = useState<string | null>(null)
  const [confirmDeletePlace, setConfirmDeletePlace] = useState(false)
  const [confirmDeleteVisitId, setConfirmDeleteVisitId] = useState<string | null>(null)

  useEffect(() => {
    let active = true
    void loadCityMap(SUZHOU_CITY_ID).then((dataset) => {
      if (active) setMapData(dataset)
    })
    void getAmapApiKey().then((val) => {
      if (active) setAmapKey(val)
    })
    const onKeyChanged = () => { void getAmapApiKey().then((val) => { if (active) setAmapKey(val) }) }
    window.addEventListener('memos_amap_key_changed', onKeyChanged)
    return () => {
      active = false
      window.removeEventListener('memos_amap_key_changed', onKeyChanged)
    }
  }, [])

  useEffect(() => {
    onOverlayChange?.(overlay.kind !== 'none')
  }, [overlay.kind, onOverlayChange])

  const projection = useMemo(() => projectFootprintData(places, visits), [places, visits])
  const tagById = useMemo(() => new Map(tags.map((t) => [t.id, t])), [tags])
  const planById = useMemo(() => new Map(plans.map((p) => [p.id, p])), [plans])

  // 仅展示足迹中实际用到的标签，与 Plan 筛选栏互不串台
  const usedTags = useMemo(() => {
    const usedIds = new Set(projection.activePlaces.flatMap((p) => p.tagIds))
    return tags.filter((tag) => usedIds.has(tag.id))
  }, [projection.activePlaces, tags])

  const filteredSummaries = useMemo(() => {
    return projection.summaries.filter((summary) => {
      if (selectedTagId !== 'all' && !summary.place.tagIds.includes(selectedTagId)) return false
      if (selectedArea !== 'all' && (summary.place.area || '外地') !== selectedArea) return false
      return true
    })
  }, [projection.summaries, selectedTagId, selectedArea])

  const suzhouPins = useMemo(() => {
    if (!mapData) return []
    return filteredSummaries
      .filter((summary) => summary.place.city === SUZHOU_CITY_ID && isPointInCityBounds(summary.place.lat, summary.place.lng, mapData))
      .map((summary) => ({ place: summary.place, visitCount: summary.visitCount }))
  }, [filteredSummaries, mapData])

  const outsideCount = useMemo(() => {
    if (!mapData) return 0
    return projection.activePlaces.filter(
      (place) => place.city !== SUZHOU_CITY_ID || !isPointInCityBounds(place.lat, place.lng, mapData),
    ).length
  }, [projection.activePlaces, mapData])

  const resetCheckinEditor = useCallback(() => {
    setVisitText('')
    setVisitDate(todayKey())
    setVisitCompanion('undecided')
    setVisitPhotoIds([])
    setVisitPlanId(undefined)
    setExifHint(null)
    setNewTagInput('')
    setError('')
  }, [])

  const openPickerAt = useCallback(
    (coord: { lat: number; lng: number }, _fix: GpsFix | null, editingPlaceId?: string) => {
      const area = mapData ? resolveDistrictArea(coord.lat, coord.lng, mapData) : undefined
      setPickerCenter({ lat: coord.lat, lng: coord.lng, area })
      setPickerFocusCoord(coord)
      setPickerFocusTrigger((t) => t + 1)
      // 不默认预选任何地点，由用户主动搜索、粘贴链接、点选附近地点或新建
      setPickerSelectedExistingId(null)
      setPickerCreatingNew(false)
      setPickerNewName('')
      setPickerSource(null)
      setPickerSourceUrl(undefined)
      setPickerQuery('')
      setPickerLookupHint('')
      setPickerPois([])
      setError('')
      setOverlay({ kind: 'picker', editingPlaceId })
    },
    [mapData],
  )

  const handlePickerLookup = async (raw?: string) => {
    const input = (raw ?? pickerQuery).trim()
    if (!input) return
    setPickerLookupBusy(true)
    setPickerLookupHint('')
    setPickerPois([])
    try {
      const parsed = await resolveMapLinkInput(input)
      if (parsed) {
        const area = mapData ? resolveDistrictArea(parsed.lat, parsed.lng, mapData) : undefined
        setPickerCenter({ lat: parsed.lat, lng: parsed.lng, area })
        setPickerFocusCoord({ lat: parsed.lat, lng: parsed.lng })
        setPickerFocusTrigger((t) => t + 1)
        setPickerCreatingNew(true)
        setPickerSelectedExistingId(null)
        setPickerSource('link')
        setPickerSourceUrl(parsed.sourceUrl)
        if (parsed.suggestedName) setPickerNewName(parsed.suggestedName)
        setPickerLookupHint(`已定位${parsed.convertedFrom ? `（${parsed.convertedFrom} → WGS-84）` : ''}${area ? ` · ${area}` : ''}`)
        return
      }
      if (extractUrlFromShareText(input)) {
        setPickerLookupHint('未能从该链接提取坐标，可拖动地图手动对准')
        return
      }
      if (!amapKey) {
        setPickerLookupHint('粘贴地图链接可直接定位；在「设置」中填入个人高德 Key 后可搜苏州店名。')
        return
      }
      const pois = await searchAmapPlaces(amapKey, input, '苏州')
      if (!pois.length) setPickerLookupHint('未搜到匹配地点')
      else setPickerPois(pois)
    } catch (err) {
      setPickerLookupHint(formatError(err, '解析失败'))
    } finally {
      setPickerLookupBusy(false)
    }
  }

  /** 打卡入口：不自动定位也不默认选中地点，直接打开选点页（需要定位时点地图定位按钮） */
  const startFieldCheckin = useCallback(() => {
    setError('')
    setNotice('')
    setGpsFix(null)
    openPickerAt(SUZHOU_DEFAULT_CENTER, null)
  }, [openPickerAt])

  const lastTriggerRef = useRef(checkinTrigger)
  useEffect(() => {
    if (checkinTrigger !== lastTriggerRef.current) {
      lastTriggerRef.current = checkinTrigger
      setPendingPlanMeta(null)
      void startFieldCheckin()
    }
  }, [checkinTrigger, startFieldCheckin])

  // 从 Plan「去过了，打个卡」跳转进入时打开选点页并预填信息（每条 Plan 只消费一次）
  const consumedPlanRef = useRef<PlanItem | null>(null)
  useEffect(() => {
    if (!initialPlanToCheckin || consumedPlanRef.current === initialPlanToCheckin) return
    consumedPlanRef.current = initialPlanToCheckin
    const plan = initialPlanToCheckin
    setPendingPlanMeta(plan)
    openPickerAt(SUZHOU_DEFAULT_CENTER, gpsFix)
    setPickerCreatingNew(true)
    setPickerSelectedExistingId(null)
    setPickerNewName(plan.title)
    if (plan.sourceUrl) {
      setPickerQuery(plan.sourceUrl)
      void resolveMapLinkInput(plan.sourceUrl)
        .then((parsed) => {
          if (!parsed) return
          const area = mapData ? resolveDistrictArea(parsed.lat, parsed.lng, mapData) : undefined
          setPickerCenter({ lat: parsed.lat, lng: parsed.lng, area })
          setPickerFocusCoord({ lat: parsed.lat, lng: parsed.lng })
          setPickerFocusTrigger((t) => t + 1)
          setPickerSource('link')
          setPickerSourceUrl(parsed.sourceUrl)
          setPickerLookupHint(`已从心动链接定位${area ? ` · ${area}` : ''}`)
        })
        .catch(() => { /* 非地图链接静默忽略 */ })
    }
    onConsumePlanCheckin?.()
  }, [initialPlanToCheckin, gpsFix, mapData, openPickerAt, onConsumePlanCheckin])

  const handlePickerRelocate = async () => {
    setLocating(true)
    const fix = await requestForegroundLocation()
    setLocating(false)
    if (!fix) {
      setError('未能获取定位，可拖动地图把准星对准位置')
      return
    }
    setGpsFix(fix)
    setError('')
    const area = mapData ? resolveDistrictArea(fix.lat, fix.lng, mapData) : undefined
    setPickerCenter({ lat: fix.lat, lng: fix.lng, area })
    setPickerFocusCoord({ lat: fix.lat, lng: fix.lng })
    setPickerFocusTrigger((t) => t + 1)
  }

  // 选点器附近的已有地点与同名去重提示
  const pickerNearby = useMemo(
    () =>
      findNearbyPlaces(pickerCenter.lat, pickerCenter.lng, projection.activePlaces, {
        accuracyM: gpsFix?.accuracyM,
        candidateName: pickerNewName,
      }),
    [pickerCenter.lat, pickerCenter.lng, projection.activePlaces, gpsFix?.accuracyM, pickerNewName],
  )

  const distanceFromGps = useMemo(() => {
    if (!gpsFix) return null
    return Math.round(haversineMeters(gpsFix.lat, gpsFix.lng, pickerCenter.lat, pickerCenter.lng))
  }, [gpsFix, pickerCenter.lat, pickerCenter.lng])

  const handlePickerConfirm = async () => {
    if (overlay.kind !== 'picker') return
    // 如果是编辑已有地点的坐标
    if (overlay.editingPlaceId) {
      const target = projection.activePlaces.find((p) => p.id === overlay.editingPlaceId)
      if (!target) {
        setOverlay({ kind: 'none' })
        return
      }
      setSaving(true)
      try {
        const area = mapData ? resolveDistrictArea(pickerCenter.lat, pickerCenter.lng, mapData) : target.area
        const inSuzhou = mapData ? isPointInCityBounds(pickerCenter.lat, pickerCenter.lng, mapData) : target.city === SUZHOU_CITY_ID
        await savePlaceItem({
          ...target,
          lat: roundCoord(pickerCenter.lat),
          lng: roundCoord(pickerCenter.lng),
          area,
          city: inSuzhou ? SUZHOU_CITY_ID : target.city,
          source: 'manual',
        })
        await onChanged()
        setNotice('地点位置已更新')
        setOverlay({ kind: 'detail', placeId: target.id })
      } catch (err) {
        setError(formatError(err, '保存位置失败'))
      } finally {
        setSaving(false)
      }
      return
    }

    // 选了附近已有地点
    if (!pickerCreatingNew && pickerSelectedExistingId) {
      const existing = projection.activePlaces.find((p) => p.id === pickerSelectedExistingId)
      if (existing) {
        const dist = Math.round(haversineMeters(pickerCenter.lat, pickerCenter.lng, existing.lat, existing.lng))
        resetCheckinEditor()
        if (pendingPlanMeta) {
          setVisitText(pendingPlanMeta.reflection)
          setVisitDate(pendingPlanMeta.completedDate || pendingPlanMeta.plannedDate || pendingPlanMeta.eventDate || todayKey())
          setVisitCompanion(pendingPlanMeta.companion)
          setVisitPhotoIds(pendingPlanMeta.photoIds)
          setVisitPlanId(pendingPlanMeta.id)
          setPendingPlanMeta(null)
        }
        setOverlay({
          kind: 'checkin',
          existingPlace: existing,
          newPlaceDraft: null,
          distanceM: dist,
        })
        return
      }
    }

    // 新建地点 -> 进入打卡页
    const cleanName = pickerNewName.trim()
    if (!cleanName) {
      setPickerCreatingNew(true)
      setError('请先填写地点名称')
      return
    }
    const inSuzhou = mapData ? isPointInCityBounds(pickerCenter.lat, pickerCenter.lng, mapData) : true
    const usedGps = gpsFix !== null && distanceFromGps !== null && distanceFromGps <= 20
    const carriedPlan = pendingPlanMeta
    resetCheckinEditor()
    if (carriedPlan) {
      setVisitText(carriedPlan.reflection)
      setVisitDate(carriedPlan.completedDate || carriedPlan.plannedDate || carriedPlan.eventDate || todayKey())
      setVisitCompanion(carriedPlan.companion)
      setVisitPhotoIds(carriedPlan.photoIds)
      setVisitPlanId(carriedPlan.id)
      setPendingPlanMeta(null)
    }
    setOverlay({
      kind: 'checkin',
      existingPlace: null,
      newPlaceDraft: {
        name: cleanName,
        lat: roundCoord(pickerCenter.lat),
        lng: roundCoord(pickerCenter.lng),
        area: pickerCenter.area,
        city: inSuzhou ? SUZHOU_CITY_ID : 'other',
        source: pickerSource ?? (usedGps ? 'gps' : 'manual'),
        sourceUrl: pickerSourceUrl || carriedPlan?.sourceUrl,
        accuracyM: !pickerSource && usedGps ? gpsFix?.accuracyM : undefined,
        tagIds: carriedPlan?.tagIds || [],
        note: carriedPlan?.note || '',
      },
    })
  }

  const handlePickPhotosClick = async () => {
    if (photoUploading) return
    setPhotoUploading(true)
    setError('')
    try {
      const picked = await pickAndroidPhotos({ maxCount: 9, maxBytes: 20 * 1024 * 1024 })
      if (picked === 'unavailable') {
        setPhotoUploading(false)
        photoInputRef.current?.click()
        return
      }
      if (!picked || !picked.length) return
      const added: string[] = []
      let foundExif: (PhotoExifInfo & { area?: string }) | null = null
      for (const item of picked) {
        added.push(item.id)
        if (!foundExif && (item.exifLat !== undefined || item.exifDate)) {
          const area = item.exifLat !== undefined && item.exifLng !== undefined && mapData
            ? resolveDistrictArea(item.exifLat, item.exifLng, mapData)
            : undefined
          foundExif = {
            lat: item.exifLat,
            lng: item.exifLng,
            date: item.exifDate,
            area,
          }
        }
      }
      setVisitPhotoIds((prev) => [...prev, ...added])
      if (foundExif) setExifHint(foundExif)
    } catch (err) {
      setError(formatError(err, '添加照片失败'))
    } finally {
      setPhotoUploading(false)
    }
  }

  const handleAddPhotos = async (event: ChangeEvent<HTMLInputElement>) => {
    const input = event.target
    const files = Array.from(input.files || [])
    if (!files.length) return
    setPhotoUploading(true)
    setError('')
    try {
      // 立即一次性将全部选中文件读入内存，避免 Android WebView 在清空 input 或跨异步 IPC 后释放 content:// 权限
      const prepared = []
      for (const file of files) {
        prepared.push(await prepareImageFile(file))
      }
      input.value = ''
      const added: string[] = []
      let foundExif: (PhotoExifInfo & { area?: string }) | null = null
      for (const item of prepared) {
        if (!foundExif && (item.mimeType.includes('jpeg') || item.mimeType.includes('jpg'))) {
          const head = item.bytes.subarray(0, Math.min(item.bytes.byteLength, 256 * 1024))
          const exif = parseJpegExif(head.slice().buffer)
          if (exif && (exif.lat !== undefined || exif.date)) {
            const area = exif.lat !== undefined && exif.lng !== undefined && mapData
              ? resolveDistrictArea(exif.lat, exif.lng, mapData)
              : undefined
            foundExif = { ...exif, area }
          }
        }
        const id = await savePlanPhoto(item.file, item.bytes)
        if (typeof URL.createObjectURL === 'function') {
          cachePlanPhotoDisplayUrl(id, false, item.file)
        }
        added.push(id)
      }
      setVisitPhotoIds((prev) => [...prev, ...added])
      if (foundExif) setExifHint(foundExif)
    } catch (err) {
      const detail = formatError(err, '添加照片失败')
      if (detail.includes('could not be read') || detail.includes('NotReadableError')) {
        setError('无法读取所选照片，请改选本地相册中的照片重试')
      } else {
        setError(detail)
      }
    } finally {
      input.value = ''
      setPhotoUploading(false)
    }
  }

  const handleCreateQuickTag = async () => {
    const clean = newTagInput.trim()
    if (!clean) return
    try {
      const existing = tags.find((t) => t.name.toLocaleLowerCase() === clean.toLocaleLowerCase())
      const tag: PlanTag = existing ?? { id: createId(), name: clean, hue: nextTagHue(tags) }
      if (!existing) {
        await addPlanTag(tag)
        await onChanged()
      }
      if (overlay.kind === 'checkin' && overlay.newPlaceDraft) {
        setOverlay({
          ...overlay,
          newPlaceDraft: {
            ...overlay.newPlaceDraft,
            tagIds: [...new Set([...overlay.newPlaceDraft.tagIds, tag.id])],
          },
        })
      } else if (editingDetailPlace) {
        setEditPlaceTagIds((prev) => [...new Set([...prev, tag.id])])
      }
      setNewTagInput('')
    } catch (err) {
      setError(formatError(err, '创建标签失败'))
    }
  }

  const handleSaveCheckin = async () => {
    if (overlay.kind !== 'checkin' || saving || photoUploading) return
    setSaving(true)
    setError('')
    const now = new Date().toISOString()
    try {
      let targetPlaceId = ''
      if (overlay.editingVisit && overlay.existingPlace) {
        targetPlaceId = overlay.existingPlace.id
        const updatedVisit: VisitItem = {
          ...overlay.editingVisit,
          date: visitDate || overlay.editingVisit.date || todayKey(),
          ...(visitText.trim() ? { text: visitText.trim() } : { text: undefined }),
          photoIds: visitPhotoIds,
          companion: visitCompanion,
          updatedAt: now,
        }
        await saveVisitItem(updatedVisit)
      } else if (overlay.existingPlace) {
        targetPlaceId = overlay.existingPlace.id
        const visit: VisitItem = {
          id: createId(),
          placeId: targetPlaceId,
          date: visitDate || todayKey(),
          ...(visitText.trim() ? { text: visitText.trim() } : {}),
          photoIds: visitPhotoIds,
          companion: visitCompanion,
          ...(visitPlanId ? { planId: visitPlanId } : {}),
          createdAt: now,
          updatedAt: now,
        }
        await saveVisitItem(visit)
      } else if (overlay.newPlaceDraft) {
        const draft = overlay.newPlaceDraft
        if (!draft.name.trim()) {
          setError('请填写地点名称')
          setSaving(false)
          return
        }
        const placeId = createId()
        targetPlaceId = placeId
        const place: PlaceItem = {
          id: placeId,
          name: draft.name.trim(),
          tagIds: draft.tagIds,
          city: draft.city,
          ...(draft.area ? { area: draft.area } : {}),
          lat: draft.lat,
          lng: draft.lng,
          source: draft.source,
          ...(draft.sourceUrl ? { sourceUrl: draft.sourceUrl } : {}),
          ...(draft.accuracyM !== undefined ? { accuracyM: draft.accuracyM } : {}),
          ...(draft.note.trim() ? { note: draft.note.trim() } : {}),
          createdAt: now,
          updatedAt: now,
        }
        const visit: VisitItem = {
          id: createId(),
          placeId,
          date: visitDate || todayKey(),
          ...(visitText.trim() ? { text: visitText.trim() } : {}),
          photoIds: visitPhotoIds,
          companion: visitCompanion,
          ...(visitPlanId ? { planId: visitPlanId } : {}),
          createdAt: now,
          updatedAt: now,
        }
        await createPlaceWithVisit(place, visit)
      }
      await onChanged()
      setNotice(overlay.editingVisit ? '打卡记录已更新' : '已记录一次打卡')
      setOverlay(targetPlaceId ? { kind: 'detail', placeId: targetPlaceId } : { kind: 'none' })
    } catch (err) {
      setError(formatError(err, '保存打卡失败'))
    } finally {
      setSaving(false)
    }
  }

  const openPlaceDetail = (placeId: string) => {
    const resolved = projection.resolvePlaceId(placeId)
    setEditingDetailPlace(false)
    setMergingPlaceId(null)
    setConfirmDeletePlace(false)
    setConfirmDeleteVisitId(null)
    setError('')
    setOverlay({ kind: 'detail', placeId: resolved })
  }

  const openEditVisit = (place: PlaceItem, visit: VisitItem) => {
    resetCheckinEditor()
    setVisitText(visit.text || '')
    setVisitDate(visit.date || todayKey())
    setVisitCompanion(visit.companion)
    setVisitPhotoIds([...visit.photoIds])
    setVisitPlanId(visit.planId)
    setConfirmDeleteVisitId(null)
    setOverlay({
      kind: 'checkin',
      existingPlace: place,
      newPlaceDraft: null,
      editingVisit: visit,
    })
  }

  const startEditPlaceMeta = (place: PlaceItem) => {
    setEditPlaceName(place.name)
    setEditPlaceNote(place.note || '')
    setEditPlaceArea(place.area || '')
    setEditPlaceTagIds(place.tagIds)
    setEditingDetailPlace(true)
    setMergingPlaceId(null)
    setConfirmDeletePlace(false)
  }

  const handleSavePlaceMeta = async (place: PlaceItem) => {
    if (!editPlaceName.trim()) {
      setError('地点名称不能为空')
      return
    }
    setSaving(true)
    setError('')
    try {
      await savePlaceItem({
        ...place,
        name: editPlaceName.trim(),
        note: editPlaceNote.trim() || undefined,
        area: editPlaceArea.trim() || undefined,
        tagIds: editPlaceTagIds,
      })
      await onChanged()
      setEditingDetailPlace(false)
      setNotice('地点信息已保存')
    } catch (err) {
      setError(formatError(err, '保存地点失败'))
    } finally {
      setSaving(false)
    }
  }

  const handleDeletePlace = async (placeId: string) => {
    setSaving(true)
    setError('')
    try {
      await deletePlaceWithVisits(placeId)
      await onChanged()
      setConfirmDeletePlace(false)
      setOverlay({ kind: 'none' })
      setNotice('已删除地点及其打卡记录')
    } catch (err) {
      setError(formatError(err, '删除失败'))
    } finally {
      setSaving(false)
    }
  }

  const handleMergeInto = async (sourceId: string, targetId: string) => {
    setSaving(true)
    setError('')
    try {
      await mergePlaces(sourceId, targetId)
      await onChanged()
      setMergingPlaceId(null)
      setNotice('已合并地点与全部打卡记录')
      setOverlay({ kind: 'detail', placeId: targetId })
    } catch (err) {
      setError(formatError(err, '合并地点失败'))
    } finally {
      setSaving(false)
    }
  }

  const handleDeleteVisit = async (visitId: string) => {
    setSaving(true)
    setError('')
    try {
      await deleteVisitItem(visitId)
      await onChanged()
      setConfirmDeleteVisitId(null)
      setNotice('已删除该次打卡')
    } catch (err) {
      setError(formatError(err, '删除打卡失败'))
    } finally {
      setSaving(false)
    }
  }

  // ─── 1. 全屏选点器（中心固定准星 + 苏州离线街道图 + 底部紧凑候选面板） ───
  if (overlay.kind === 'picker') {
    const poorAccuracy = gpsFix?.accuracyM !== undefined && gpsFix.accuracyM > POOR_GPS_ACCURACY_M
    const closestCandidate = pickerNearby.candidates[0]
    const floatingStatus = (() => {
      if (closestCandidate && closestCandidate.distanceM <= 30) {
        return `已吸附 · ${closestCandidate.place.name} · ${formatDistanceLabel(closestCandidate.distanceM)}`
      }
      if (distanceFromGps !== null) {
        return distanceFromGps <= 8 ? '在当前位置' : `离定位 ${formatDistanceLabel(distanceFromGps)}`
      }
      return pickerCenter.area ? `${pickerCenter.area} · 拖动地图对准位置` : '拖动地图把准星对准门口'
    })()

    return (
      <div className="mf-fullscreen mf-picker-page" role="dialog" aria-label="选择打卡位置">
        <div className="mf-picker-stage">
          {mapData ? (
            <FootprintMapCanvas
              dataset={mapData}
              mode="picker"
              places={suzhouPins}
              selectedPlaceId={pickerSelectedExistingId}
              gpsFix={gpsFix}
              focusCoord={pickerFocusCoord}
              focusTrigger={pickerFocusTrigger}
              onCenterChange={(next) => setPickerCenter(next)}
              onSelectPlace={(place) => {
                setPickerSelectedExistingId(place.id)
                setPickerCreatingNew(false)
                setPickerFocusCoord({ lat: place.lat, lng: place.lng })
                setPickerFocusTrigger((t) => t + 1)
              }}
              onRequestLocate={() => void handlePickerRelocate()}
              locating={locating}
            />
          ) : (
            <div className="mf-map-loading">正在加载苏州离线底图…</div>
          )}

          <div className="mf-picker-topbar">
            <button
              type="button"
              className="mf-float-back"
              aria-label="返回"
              onClick={() => setOverlay(overlay.editingPlaceId ? { kind: 'detail', placeId: overlay.editingPlaceId } : { kind: 'none' })}
            >
              ‹
            </button>
            <div className={`mf-picker-pill ${poorAccuracy ? 'is-warning' : ''}`}>
              {floatingStatus}
            </div>
          </div>

          {!overlay.editingPlaceId && (
            <div className="mf-picker-search-wrap">
              <div className="mf-picker-search-bar">
                <input
                  type="text"
                  aria-label="搜索地点或粘贴地图链接"
                  placeholder={amapKey ? '搜苏州地点或粘贴地图链接…' : '粘贴高德/百度/苹果链接或坐标…'}
                  value={pickerQuery}
                  onChange={(e) => setPickerQuery(e.target.value)}
                  onPaste={(e) => {
                    const pasted = e.clipboardData.getData('text')
                    if (pasted && (extractUrlFromShareText(pasted) || /^-?\d+\.\d+\s*[,，\s]\s*-?\d+\.\d+$/.test(pasted.trim()))) {
                      setTimeout(() => void handlePickerLookup(pasted), 0)
                    }
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault()
                      void handlePickerLookup()
                    }
                  }}
                />
                {pickerQuery && (
                  <button
                    type="button"
                    className="mf-picker-search-clear"
                    aria-label="清空搜索"
                    onClick={() => {
                      setPickerQuery('')
                      setPickerLookupHint('')
                      setPickerPois([])
                    }}
                  >
                    ×
                  </button>
                )}
                <button
                  type="button"
                  className="mf-picker-search-submit"
                  disabled={pickerLookupBusy || !pickerQuery.trim()}
                  onClick={() => void handlePickerLookup()}
                >
                  {pickerLookupBusy ? '…' : (extractUrlFromShareText(pickerQuery) ? '解析' : amapKey ? '搜' : '解析')}
                </button>
              </div>
              {pickerLookupHint && <div className="mf-picker-search-hint">{pickerLookupHint}</div>}
              {pickerPois.length > 0 && (
                <div className="mf-picker-poi-list">
                  {pickerPois.slice(0, 5).map((poi) => (
                    <button
                      key={poi.id}
                      type="button"
                      onClick={() => {
                        const area = mapData ? resolveDistrictArea(poi.lat, poi.lng, mapData) : poi.district
                        setPickerCenter({ lat: poi.lat, lng: poi.lng, area: area || poi.district || undefined })
                        setPickerFocusCoord({ lat: poi.lat, lng: poi.lng })
                        setPickerFocusTrigger((t) => t + 1)
                        setPickerCreatingNew(true)
                        setPickerSelectedExistingId(null)
                        setPickerNewName(poi.name)
                        setPickerSource('search')
                        setPickerSourceUrl(undefined)
                        setPickerPois([])
                        setPickerLookupHint(`已定位到「${poi.name}」`)
                      }}
                    >
                      <strong>{poi.name}</strong>
                      <small>{poi.address || poi.district}</small>
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>

        <div className="mf-picker-sheet">
          <div className="mf-picker-sheet-head">
            <strong>{overlay.editingPlaceId ? '调整地点位置' : '这是哪里？'}</strong>
            <span className={`mf-gps-badge ${poorAccuracy ? 'is-warning' : ''}`}>
              {locating
                ? '正在定位…'
                : gpsFix?.accuracyM !== undefined
                  ? (poorAccuracy ? `定位偏差 ±${gpsFix.accuracyM} 米` : `GPS ±${gpsFix.accuracyM} 米`)
                  : '手动选点'}
            </span>
          </div>

          {poorAccuracy && (
            <p className="mf-picker-warning">定位不太准，拖动地图把准星对到门口。</p>
          )}
          {error && <p className="mf-error">{error}</p>}

          {overlay.editingPlaceId ? (
            <div className="mf-picker-coord-line">
              {pickerCenter.lat.toFixed(5)}, {pickerCenter.lng.toFixed(5)}
              {pickerCenter.area ? ` · ${pickerCenter.area}` : ' · 苏州市区外'}
            </div>
          ) : (
            <>
              {pickerNearby.candidates.length > 0 && (
                <div className="mf-candidate-list" role="radiogroup" aria-label="附近已有地点">
                  {pickerNearby.candidates.slice(0, 3).map(({ place, distanceM }) => {
                    const summary = projection.summaryByPlaceId.get(place.id)
                    const active = !pickerCreatingNew && pickerSelectedExistingId === place.id
                    return (
                      <button
                        key={place.id}
                        type="button"
                        role="radio"
                        aria-checked={active}
                        className={`mf-candidate-row ${active ? 'is-selected' : ''}`}
                        onClick={() => {
                          setPickerSelectedExistingId(place.id)
                          setPickerCreatingNew(false)
                          setError('')
                        }}
                      >
                        <span className="mf-candidate-main">
                          <strong>{place.name}</strong>
                          <small>
                            {summary ? `来过 ${summary.visitCount} 次 · ` : ''}
                            {formatDistanceLabel(distanceM)}
                          </small>
                        </span>
                        <span className="mf-radio-mark" aria-hidden="true">{active ? '✓' : ''}</span>
                      </button>
                    )
                  })}
                </div>
              )}

              <button
                type="button"
                className={`mf-candidate-row is-create ${pickerCreatingNew ? 'is-selected' : ''}`}
                onClick={() => {
                  setPickerCreatingNew(true)
                  setPickerSelectedExistingId(null)
                  setError('')
                }}
              >
                <span className="mf-candidate-main">
                  <strong>新建地点</strong>
                  <small>
                    就用准星的位置 · {pickerCenter.lat.toFixed(5)}, {pickerCenter.lng.toFixed(5)}
                    {pickerCenter.area ? ` · ${pickerCenter.area}` : ''}
                  </small>
                </span>
                <span className="mf-radio-mark" aria-hidden="true">{pickerCreatingNew ? '✓' : '+'}</span>
              </button>

              {pickerCreatingNew && (
                <div className="mf-new-place-input-wrap">
                  <input
                    type="text"
                    className="mf-text-input"
                    placeholder="输入地点名称（例如：十全街咖啡馆）"
                    value={pickerNewName}
                    onChange={(e) => {
                      setPickerNewName(e.target.value)
                      setError('')
                    }}
                    autoFocus
                  />
                  {pickerNearby.sameNameHint && (
                    <div className="mf-dedupe-hint">
                      <span>
                        附近 {formatDistanceLabel(pickerNearby.sameNameHint.distanceM)} 已有同名地点「{pickerNearby.sameNameHint.place.name}」
                      </span>
                      <button
                        type="button"
                        onClick={() => {
                          setPickerSelectedExistingId(pickerNearby.sameNameHint!.place.id)
                          setPickerCreatingNew(false)
                          setPickerNewName('')
                        }}
                      >
                        归到它
                      </button>
                    </div>
                  )}
                </div>
              )}
            </>
          )}

          <button
            type="button"
            className="mf-primary-btn"
            disabled={saving || (!overlay.editingPlaceId && !pickerCreatingNew && !pickerSelectedExistingId)}
            onClick={() => void handlePickerConfirm()}
          >
            {overlay.editingPlaceId
              ? (saving ? '保存中…' : '保存新位置')
              : pickerCreatingNew
                ? '用这个新地点打卡'
                : pickerSelectedExistingId
                  ? '在这里打卡'
                  : '请先选择或新建地点'}
          </button>
        </div>
      </div>
    )
  }

  // ─── 2. 沉浸式打卡记录页（选定地点 -> 写一句话/加照片/选同行 -> 保存） ───
  if (overlay.kind === 'checkin') {
    const existingSummary = overlay.existingPlace
      ? projection.summaryByPlaceId.get(overlay.existingPlace.id)
      : undefined
    const placeTitle = overlay.existingPlace?.name ?? overlay.newPlaceDraft?.name ?? ''
    const placeArea = overlay.existingPlace?.area ?? overlay.newPlaceDraft?.area

    const isEditingVisit = Boolean(overlay.editingVisit)

    return (
      <div className="mf-fullscreen mf-checkin-page" role="dialog" aria-label={isEditingVisit ? '编辑打卡' : '记录打卡'}>
        <header className="mf-subpage-header">
          <button
            type="button"
            className="mf-header-back"
            disabled={saving}
            onClick={() => setOverlay(isEditingVisit && overlay.existingPlace ? { kind: 'detail', placeId: overlay.existingPlace.id } : { kind: 'none' })}
          >
            {isEditingVisit ? '‹ 返回' : '‹ 打卡'}
          </button>
          <span className="mf-header-meta">
            {isEditingVisit ? '编辑打卡' : gpsFix?.accuracyM !== undefined ? `已定位 ±${gpsFix.accuracyM} 米` : (placeArea || '苏州')}
          </span>
          <button
            type="button"
            className="mf-header-save"
            disabled={saving || photoUploading}
            onClick={() => void handleSaveCheckin()}
          >
            {saving ? '保存中' : '保存'}
          </button>
        </header>

        <div className="mf-subpage-body">
          {error && <p className="mf-error">{error}</p>}

          <div className="mf-checkin-place-card">
            <div className="mf-checkin-place-top">
              <span className="mf-field-kicker">在哪里？</span>
              {!isEditingVisit && (
                <button
                  type="button"
                  className="mf-link-btn"
                  onClick={() => {
                    const coord = overlay.existingPlace
                      ? { lat: overlay.existingPlace.lat, lng: overlay.existingPlace.lng }
                      : overlay.newPlaceDraft
                        ? { lat: overlay.newPlaceDraft.lat, lng: overlay.newPlaceDraft.lng }
                        : SUZHOU_DEFAULT_CENTER
                    openPickerAt(coord, gpsFix)
                  }}
                >
                  换一个
                </button>
              )}
            </div>

            {overlay.newPlaceDraft ? (
              <input
                type="text"
                className="mf-place-title-input"
                value={overlay.newPlaceDraft.name}
                onChange={(e) =>
                  setOverlay({
                    ...overlay,
                    newPlaceDraft: { ...overlay.newPlaceDraft!, name: e.target.value },
                  })
                }
                placeholder="地点名称"
              />
            ) : (
              <h2 className="mf-checkin-place-name">{placeTitle}</h2>
            )}

            <p className="mf-checkin-place-sub">
              {overlay.distanceM !== undefined && `附近 ${formatDistanceLabel(overlay.distanceM)}`}
              {overlay.distanceM !== undefined && existingSummary ? ' · ' : ''}
              {existingSummary
                ? (existingSummary.visitCount > 0 ? `你来过 ${existingSummary.visitCount} 次` : '尚未打卡')
                : '新地点 · 首次打卡'}
              {placeArea ? ` · ${placeArea}` : ''}
            </p>
          </div>

          <textarea
            className="mf-checkin-textarea"
            rows={4}
            placeholder="记一句此刻的感受或细节（可选）…"
            value={visitText}
            onChange={(e) => setVisitText(e.target.value)}
          />

          <div className="mf-photo-strip">
            {visitPhotoIds.map((id) => (
              <VisitPhoto
                key={id}
                id={id}
                preview={false}
                onOpen={onOpenLightbox}
                onRemove={() => setVisitPhotoIds((prev) => prev.filter((item) => item !== id))}
              />
            ))}
            <button
              type="button"
              className="mf-photo-add"
              disabled={photoUploading}
              onClick={() => void handlePickPhotosClick()}
              aria-label="添加照片"
            >
              {photoUploading ? '上传中…' : '+ 照片'}
            </button>
            <input
              ref={photoInputRef}
              type="file"
              accept="image/*"
              multiple
              hidden
              onChange={(e) => void handleAddPhotos(e)}
            />
          </div>

          {exifHint && (
            <div className="mf-dedupe-hint">
              <span>
                照片拍于{exifHint.area ? ` ${exifHint.area}` : ''}
                {exifHint.date ? ` · ${exifHint.date}` : ''}
              </span>
              {exifHint.date && (
                <button type="button" onClick={() => setVisitDate(exifHint.date!)}>
                  采用日期
                </button>
              )}
              {exifHint.lat !== undefined && exifHint.lng !== undefined && overlay.newPlaceDraft && (
                <button
                  type="button"
                  onClick={() =>
                    setOverlay({
                      ...overlay,
                      newPlaceDraft: {
                        ...overlay.newPlaceDraft!,
                        lat: exifHint.lat!,
                        lng: exifHint.lng!,
                        area: exifHint.area || overlay.newPlaceDraft!.area,
                      },
                    })
                  }
                >
                  采用位置
                </button>
              )}
            </div>
          )}

          <div className="mf-meta-section">
            <label className="mf-meta-row">
              <span>打卡日期</span>
              <input
                type="date"
                className="mf-date-input"
                value={visitDate}
                onChange={(e) => setVisitDate(e.target.value)}
              />
            </label>

            <div className="mf-meta-row">
              <span>同行</span>
              <div className="mf-segmented-inline" role="radiogroup" aria-label="同行方式">
                {(['undecided', 'solo', 'together'] as const).map((mode) => (
                  <button
                    key={mode}
                    type="button"
                    role="radio"
                    aria-checked={visitCompanion === mode}
                    className={visitCompanion === mode ? 'is-active' : ''}
                    onClick={() => setVisitCompanion(mode)}
                  >
                    {companionLabels[mode]}
                  </button>
                ))}
              </div>
            </div>

            {overlay.newPlaceDraft && (
              <>
                <div className="mf-meta-block">
                  <span>标签（与 Plan 共用）</span>
                  <div className="mf-tag-picker">
                    {tags.map((tag) => {
                      const active = overlay.newPlaceDraft!.tagIds.includes(tag.id)
                      return (
                        <button
                          key={tag.id}
                          type="button"
                          className={`mf-tag-chip ${active ? 'is-selected' : ''}`}
                          style={tagStyle(tag)}
                          onClick={() => {
                            const current = overlay.newPlaceDraft!.tagIds
                            const next = active ? current.filter((id) => id !== tag.id) : [...current, tag.id]
                            setOverlay({
                              ...overlay,
                              newPlaceDraft: { ...overlay.newPlaceDraft!, tagIds: next },
                            })
                          }}
                        >
                          {tag.name}
                        </button>
                      )
                    })}
                    <div className="mf-tag-create-inline">
                      <input
                        type="text"
                        placeholder="+ 新标签"
                        value={newTagInput}
                        onChange={(e) => setNewTagInput(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') {
                            e.preventDefault()
                            void handleCreateQuickTag()
                          }
                        }}
                      />
                      {newTagInput.trim() && (
                        <button type="button" onClick={() => void handleCreateQuickTag()}>添加</button>
                      )}
                    </div>
                  </div>
                </div>
                <label className="mf-meta-block">
                  <span>常驻备注（可选）</span>
                  <input
                    type="text"
                    className="mf-text-input"
                    placeholder="例如：工作日早上人少、靠窗位很好"
                    value={overlay.newPlaceDraft.note}
                    onChange={(e) =>
                      setOverlay({
                        ...overlay,
                        newPlaceDraft: { ...overlay.newPlaceDraft!, note: e.target.value },
                      })
                    }
                  />
                </label>
              </>
            )}
          </div>
        </div>
      </div>
    )
  }

  // ─── 3. 地点详情页（微缩地图 + 元信息 + 历次打卡时间线 + 编辑/合并/删除） ───
  if (overlay.kind === 'detail') {
    const summary = projection.summaryByPlaceId.get(overlay.placeId)
    if (!summary) {
      return (
        <div className="mf-fullscreen mf-detail-page">
          <header className="mf-subpage-header">
            <button type="button" className="mf-header-back" onClick={() => setOverlay({ kind: 'none' })}>
              ‹ 足迹
            </button>
          </header>
          <div className="mf-empty">找不到这个地点，可能已被删除或合并。</div>
        </div>
      )
    }
    const { place, visits: placeVisits, visitCount, firstVisitDate, lastVisitDate } = summary
    const otherPlaces = projection.activePlaces.filter((p) => p.id !== place.id)

    return (
      <div className="mf-fullscreen mf-detail-page" role="dialog" aria-label={place.name}>
        <header className="mf-subpage-header">
          <button type="button" className="mf-header-back" onClick={() => setOverlay({ kind: 'none' })}>
            ‹ 足迹
          </button>
          <div className="mf-header-actions">
            <button
              type="button"
              className="mf-text-action"
              onClick={() => (editingDetailPlace ? setEditingDetailPlace(false) : startEditPlaceMeta(place))}
            >
              {editingDetailPlace ? '取消' : '编辑'}
            </button>
          </div>
        </header>

        <div className="mf-subpage-body">
          {notice && <p className="mf-notice">{notice}</p>}
          {error && <p className="mf-error">{error}</p>}

          <div className="mf-detail-head">
            <h1>{place.name}</h1>
            <p className="mf-detail-stats">
              {visitCount > 0 ? `来过 ${visitCount} 次` : '尚未打卡'}
              {firstVisitDate && ` · 首次 ${formatSlashDate(firstVisitDate)}`}
              {lastVisitDate && visitCount > 1 && ` · 最近 ${formatVisitDate(lastVisitDate)}`}
            </p>
            {(() => {
              const originPlanId = [...placeVisits].reverse().find((v) => v.planId)?.planId
              const originPlan = originPlanId ? planById.get(originPlanId) : undefined
              return originPlan ? <p className="mf-detail-stats">最早来自心动「{originPlan.title}」</p> : null
            })()}
          </div>

          {mapData && place.city === SUZHOU_CITY_ID && isPointInCityBounds(place.lat, place.lng, mapData) && (
            <div className="mf-detail-mini-map">
              <FootprintMapCanvas
                dataset={mapData}
                mode="preview"
                places={suzhouPins}
                selectedPlaceId={place.id}
                focusCoord={{ lat: place.lat, lng: place.lng }}
                onTapPreview={() => openPickerAt({ lat: place.lat, lng: place.lng }, gpsFix, place.id)}
              />
            </div>
          )}

          {editingDetailPlace ? (
            <div className="mf-edit-box">
              <label className="mf-meta-block">
                <span>地点名称</span>
                <input
                  type="text"
                  className="mf-text-input"
                  value={editPlaceName}
                  onChange={(e) => setEditPlaceName(e.target.value)}
                />
              </label>
              <label className="mf-meta-block">
                <span>区域</span>
                <input
                  type="text"
                  className="mf-text-input"
                  placeholder="例如：工业园区 / 姑苏区"
                  value={editPlaceArea}
                  onChange={(e) => setEditPlaceArea(e.target.value)}
                />
              </label>
              <label className="mf-meta-block">
                <span>常驻备注</span>
                <input
                  type="text"
                  className="mf-text-input"
                  placeholder="留一句以后再来的提示"
                  value={editPlaceNote}
                  onChange={(e) => setEditPlaceNote(e.target.value)}
                />
              </label>
              <div className="mf-meta-block">
                <span>标签</span>
                <div className="mf-tag-picker">
                  {tags.map((tag) => {
                    const active = editPlaceTagIds.includes(tag.id)
                    return (
                      <button
                        key={tag.id}
                        type="button"
                        className={`mf-tag-chip ${active ? 'is-selected' : ''}`}
                        style={tagStyle(tag)}
                        onClick={() =>
                          setEditPlaceTagIds((prev) =>
                            active ? prev.filter((id) => id !== tag.id) : [...prev, tag.id],
                          )
                        }
                      >
                        {tag.name}
                      </button>
                    )
                  })}
                  <div className="mf-tag-create-inline">
                    <input
                      type="text"
                      placeholder="+ 新标签"
                      value={newTagInput}
                      onChange={(e) => setNewTagInput(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          e.preventDefault()
                          void handleCreateQuickTag()
                        }
                      }}
                    />
                    {newTagInput.trim() && (
                      <button type="button" onClick={() => void handleCreateQuickTag()}>添加</button>
                    )}
                  </div>
                </div>
              </div>
              <div className="mf-edit-actions">
                <button
                  type="button"
                  className="mf-secondary-btn"
                  onClick={() => openPickerAt({ lat: place.lat, lng: place.lng }, gpsFix, place.id)}
                >
                  在地图上调整位置
                </button>
                <button
                  type="button"
                  className="mf-primary-btn"
                  disabled={saving}
                  onClick={() => void handleSavePlaceMeta(place)}
                >
                  {saving ? '保存中…' : '保存修改'}
                </button>
              </div>
              <div className="mf-danger-tools">
                {otherPlaces.length > 0 && (
                  <button
                    type="button"
                    className="mf-link-btn"
                    onClick={() => setMergingPlaceId(mergingPlaceId ? null : place.id)}
                  >
                    合并到其他地点…
                  </button>
                )}
                <button
                  type="button"
                  className="mf-link-btn is-danger"
                  onClick={() => setConfirmDeletePlace((v) => !v)}
                >
                  删除地点
                </button>
              </div>

              {mergingPlaceId && (
                <div className="mf-merge-box">
                  <p>把「{place.name}」的全部 {visitCount} 次打卡归并到：</p>
                  <div className="mf-merge-list">
                    {otherPlaces.map((candidate) => (
                      <button
                        key={candidate.id}
                        type="button"
                        disabled={saving}
                        onClick={() => void handleMergeInto(place.id, candidate.id)}
                      >
                        <span>{candidate.name}</span>
                        <small>{candidate.area || candidate.city}</small>
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {confirmDeletePlace && (
                <div className="mf-delete-confirm">
                  <p>将同时删除「{place.name}」和下属 {visitCount} 条打卡记录（可在历史/回收站查看）。</p>
                  <div className="mf-delete-actions">
                    <button type="button" className="mf-secondary-btn" onClick={() => setConfirmDeletePlace(false)}>取消</button>
                    <button
                      type="button"
                      className="mf-danger-btn"
                      disabled={saving}
                      onClick={() => void handleDeletePlace(place.id)}
                    >
                      确认删除
                    </button>
                  </div>
                </div>
              )}
            </div>
          ) : (
            <div className="mf-detail-meta">
              {place.tagIds.length > 0 && (
                <div className="mf-detail-meta-row">
                  <span>标签</span>
                  <div className="mf-tag-list">
                    {place.tagIds.map((id) => {
                      const tag = tagById.get(id)
                      return tag ? (
                        <span key={id} className="mf-tag-chip is-static" style={tagStyle(tag)}>
                          {tag.name}
                        </span>
                      ) : null
                    })}
                  </div>
                </div>
              )}
              <div className="mf-detail-meta-row">
                <span>区域</span>
                <strong>{place.area || (place.city === SUZHOU_CITY_ID ? '苏州' : '外地')}</strong>
              </div>
              {place.note && (
                <div className="mf-detail-meta-row">
                  <span>常驻备注</span>
                  <p>{place.note}</p>
                </div>
              )}
            </div>
          )}

          <section className="mf-timeline-section">
            <h2 className="mf-section-heading">打卡记录 · {visitCount}</h2>
            {placeVisits.length === 0 ? (
              <p className="mf-empty-inline">还没有打卡记录，点下方按钮记一次。</p>
            ) : (
              <div className="mf-visit-timeline">
                {placeVisits.map((visit) => (
                  <article key={visit.id} className="mf-visit-item">
                    <div className="mf-visit-item-head">
                      <span className="mf-visit-dot" aria-hidden="true" />
                      <time>{formatVisitDate(visit.date)}</time>
                      {visit.companion !== 'undecided' && (
                        <span className="mf-companion-pill">{companionLabels[visit.companion]}</span>
                      )}
                      <div className="mf-visit-actions">
                        {confirmDeleteVisitId === visit.id ? (
                          <>
                            <button
                              type="button"
                              className="mf-visit-action is-danger"
                              disabled={saving}
                              onClick={() => void handleDeleteVisit(visit.id)}
                            >
                              确认删除
                            </button>
                            <button
                              type="button"
                              className="mf-visit-action"
                              disabled={saving}
                              onClick={() => setConfirmDeleteVisitId(null)}
                            >
                              取消
                            </button>
                          </>
                        ) : (
                          <>
                            <button
                              type="button"
                              className="mf-visit-action"
                              aria-label="编辑这次打卡"
                              disabled={saving}
                              onClick={() => openEditVisit(place, visit)}
                            >
                              编辑
                            </button>
                            <button
                              type="button"
                              className="mf-visit-action"
                              aria-label="删除这次打卡"
                              disabled={saving}
                              onClick={() => setConfirmDeleteVisitId(visit.id)}
                            >
                              删除
                            </button>
                          </>
                        )}
                      </div>
                    </div>
                    {visit.text && <p className="mf-visit-text">{visit.text}</p>}
                    {visit.photoIds.length > 0 && (
                      <div className="mf-photo-strip is-readonly">
                        {visit.photoIds.map((photoId) => (
                          <VisitPhoto key={photoId} id={photoId} onOpen={onOpenLightbox} />
                        ))}
                      </div>
                    )}
                  </article>
                ))}
              </div>
            )}
          </section>
        </div>

        <footer className="mf-detail-footer">
          <button
            type="button"
            className="mf-primary-btn"
            disabled={busy || saving}
            onClick={() => {
              resetCheckinEditor()
              setOverlay({
                kind: 'checkin',
                existingPlace: place,
                newPlaceDraft: null,
              })
            }}
          >
            在这里打卡
          </button>
        </footer>
      </div>
    )
  }

  // ─── 4. 足迹首页（苏州小地图 / 地点列表 / 最近打卡） ───
  const selectedMapSummary = selectedMapPlaceId
    ? projection.summaryByPlaceId.get(selectedMapPlaceId) ?? null
    : null

  return (
    <div className="mf-home">
      <div className="mf-home-controls">
        <div className="mf-subtabs" role="tablist" aria-label="足迹视图切换">
          <button
            type="button"
            role="tab"
            aria-selected={homeSubTab === 'map'}
            onClick={() => setHomeSubTab('map')}
          >
            地图
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={homeSubTab === 'places'}
            onClick={() => setHomeSubTab('places')}
          >
            地点 {projection.activePlaces.length > 0 && <small>{projection.activePlaces.length}</small>}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={homeSubTab === 'timeline'}
            onClick={() => setHomeSubTab('timeline')}
          >
            最近
          </button>
        </div>

        <div className="mf-city-actions">
          {homeSubTab === 'map' && (
            <button
              type="button"
              className="mf-scope-toggle"
              onClick={() => setMapScope((prev) => (prev === 'core' ? 'full' : 'core'))}
            >
              {mapScope === 'core' ? '苏州 · 核心区' : '苏州 · 全市区'}
            </button>
          )}
          <button
            type="button"
            className="mf-checkin-cta"
            disabled={busy || locating}
            onClick={() => void startFieldCheckin()}
          >
            {locating ? '定位中…' : '+ 打卡'}
          </button>
        </div>
      </div>

      {notice && <p className="mf-notice">{notice}</p>}
      {error && <p className="mf-error">{error}</p>}

      {(usedTags.length > 0 || projection.activePlaces.length > 0) && homeSubTab !== 'timeline' && (
        <div className="mf-filter-strip">
          {usedTags.length > 0 && (
            <div className="mf-chip-scroll">
              <button
                type="button"
                className={`mf-filter-chip ${selectedTagId === 'all' ? 'is-active' : ''}`}
                onClick={() => setSelectedTagId('all')}
              >
                全部
              </button>
              {usedTags.map((tag) => (
                <button
                  key={tag.id}
                  type="button"
                  className={`mf-filter-chip is-colored ${selectedTagId === tag.id ? 'is-active' : ''}`}
                  style={tagStyle(tag)}
                  onClick={() => setSelectedTagId((prev) => (prev === tag.id ? 'all' : tag.id))}
                >
                  {tag.name}
                </button>
              ))}
            </div>
          )}
          {homeSubTab === 'places' && (
            <div className="mf-chip-scroll">
              {['all', '姑苏区', '工业园区', '虎丘区', '吴中区', '相城区', '吴江区'].map((area) => (
                <button
                  key={area}
                  type="button"
                  className={`mf-area-chip ${selectedArea === area ? 'is-active' : ''}`}
                  onClick={() => setSelectedArea(area)}
                >
                  {area === 'all' ? '全部区域' : area}
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      {homeSubTab === 'map' && (
        <div className="mf-map-section">
          <div className="mf-map-card">
            {mapData ? (
              <FootprintMapCanvas
                dataset={mapData}
                mode="interactive"
                scope={mapScope}
                places={suzhouPins}
                selectedPlaceId={selectedMapPlaceId}
                gpsFix={gpsFix}
                onSelectPlace={(place) => setSelectedMapPlaceId(place.id)}
              />
            ) : (
              <div className="mf-map-loading">正在加载苏州地图…</div>
            )}
          </div>

          {selectedMapSummary && (
            <div className="mf-map-popover" role="region" aria-label={selectedMapSummary.place.name}>
              <div className="mf-map-popover-main" onClick={() => openPlaceDetail(selectedMapSummary.place.id)}>
                <strong>{selectedMapSummary.place.name}</strong>
                <small>
                  来过 {selectedMapSummary.visitCount} 次
                  {selectedMapSummary.lastVisitDate ? ` · 最近 ${formatVisitDate(selectedMapSummary.lastVisitDate)}` : ''}
                  {selectedMapSummary.place.area ? ` · ${selectedMapSummary.place.area}` : ''}
                </small>
                {selectedMapSummary.visits[0]?.text && (
                  <p className="mf-map-popover-quote">“{selectedMapSummary.visits[0].text}”</p>
                )}
              </div>
              <div className="mf-map-popover-actions">
                <button
                  type="button"
                  className="mf-link-btn"
                  onClick={() => openPlaceDetail(selectedMapSummary.place.id)}
                >
                  详情 ›
                </button>
                <button
                  type="button"
                  className="mf-mini-primary"
                  onClick={() => {
                    resetCheckinEditor()
                    setOverlay({
                      kind: 'checkin',
                      existingPlace: selectedMapSummary.place,
                      newPlaceDraft: null,
                    })
                  }}
                >
                  打卡
                </button>
              </div>
            </div>
          )}

          {outsideCount > 0 && (
            <p className="mf-outside-note">另有 {outsideCount} 处外地足迹，在「地点」里查看</p>
          )}

          <div className="mf-frequent-block">
            <h2 className="mf-section-heading">常去</h2>
            {filteredSummaries.length === 0 ? (
              <div className="mf-empty">
                <p>还没有苏州足迹</p>
                <small>出门到达想记住的地方时，点右上角「+ 打卡」开始记录。</small>
              </div>
            ) : (
              <div className="mf-place-list">
                {filteredSummaries.slice(0, 8).map((summary) => (
                  <button
                    key={summary.place.id}
                    type="button"
                    className="mf-place-card"
                    onClick={() => openPlaceDetail(summary.place.id)}
                  >
                    <div className="mf-place-card-top">
                      <strong>{summary.place.name}</strong>
                      <span className="mf-visit-count">{summary.visitCount > 0 ? `${summary.visitCount} 次` : '暂无打卡'}</span>
                    </div>
                    <p className="mf-place-card-sub">
                      {summary.lastVisitDate ? `最近 ${formatVisitDate(summary.lastVisitDate)}` : '尚未打卡'}
                    </p>
                    <div className="mf-place-card-tags">
                      {summary.place.tagIds.map((id) => {
                        const tag = tagById.get(id)
                        return tag ? (
                          <span key={id} className="mf-tag-chip is-static" style={tagStyle(tag)}>
                            {tag.name}
                          </span>
                        ) : null
                      })}
                      {summary.place.area && <span className="mf-area-pill">{summary.place.area}</span>}
                    </div>
                  </button>
                ))}
              </div>
            )}
          </div>
        </div>
      )}

      {homeSubTab === 'places' && (
        <div className="mf-place-list">
          {filteredSummaries.length === 0 ? (
            <div className="mf-empty">
              <p>当前筛选下没有地点</p>
            </div>
          ) : (
            filteredSummaries.map((summary) => (
              <button
                key={summary.place.id}
                type="button"
                className="mf-place-card"
                onClick={() => openPlaceDetail(summary.place.id)}
              >
                <div className="mf-place-card-top">
                  <strong>{summary.place.name}</strong>
                  <span className="mf-visit-count">{summary.visitCount} 次</span>
                </div>
                <p className="mf-place-card-sub">
                  {summary.firstVisitDate && `首次 ${formatSlashDate(summary.firstVisitDate)}`}
                  {summary.lastVisitDate && ` · 最近 ${formatVisitDate(summary.lastVisitDate)}`}
                </p>
                <div className="mf-place-card-tags">
                  {summary.place.tagIds.map((id) => {
                    const tag = tagById.get(id)
                    return tag ? (
                      <span key={id} className="mf-tag-chip is-static" style={tagStyle(tag)}>
                        {tag.name}
                      </span>
                    ) : null
                  })}
                  <span className="mf-area-pill">{summary.place.area || (summary.place.city === SUZHOU_CITY_ID ? '苏州' : '外地')}</span>
                </div>
              </button>
            ))
          )}
        </div>
      )}

      {homeSubTab === 'timeline' && (
        <div className="mf-recent-list">
          {projection.recentVisits.length === 0 ? (
            <div className="mf-empty">
              <p>还没有打卡记录</p>
              <small>点击「+ 打卡」记下第一次足迹。</small>
            </div>
          ) : (
            projection.recentVisits.map(({ visit, place }) => (
              <article
                key={visit.id}
                className="mf-recent-card"
                onClick={() => place && openPlaceDetail(place.id)}
              >
                <div className="mf-recent-card-head">
                  <strong>{place?.name || '未知地点'}</strong>
                  <div className="mf-recent-card-head-right">
                    <time>{formatVisitDate(visit.date)}</time>
                    {place && (
                      <button
                        type="button"
                        className="mf-visit-action"
                        onClick={(e) => {
                          e.stopPropagation()
                          openEditVisit(place, visit)
                        }}
                      >
                        编辑
                      </button>
                    )}
                  </div>
                </div>
                {visit.text && <p className="mf-visit-text">{visit.text}</p>}
                <div className="mf-recent-card-meta">
                  {place?.area && <span className="mf-area-pill">{place.area}</span>}
                  {visit.companion !== 'undecided' && (
                    <span className="mf-companion-pill">{companionLabels[visit.companion]}</span>
                  )}
                </div>
                {visit.photoIds.length > 0 && (
                  <div className="mf-photo-strip is-readonly">
                    {visit.photoIds.map((photoId) => (
                      <VisitPhoto key={photoId} id={photoId} onOpen={onOpenLightbox} />
                    ))}
                  </div>
                )}
              </article>
            ))
          )}
        </div>
      )}
    </div>
  )
}
