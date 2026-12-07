import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent, type CSSProperties, type FormEvent } from 'react'
import { FootprintMapCanvas } from '../shared/FootprintMapCanvas'
import {
  findNearbyPlaces,
  formatDistanceLabel,
  isPointInCityBounds,
  resolveDistrictArea,
  roundCoord,
  type CityMapDataset,
} from '../shared/footprint-geo'
import {
  createPlaceWithVisit,
  deletePlaceWithVisits,
  deleteVisitItem,
  getPlaceItems,
  getVisitItems,
  mergePlaces,
  projectFootprintData,
  savePlaceItem,
  saveVisitItem,
} from '../shared/footprint-store'
import { SUZHOU_CITY_ID, SUPPORTED_CITIES, loadCityMap } from '../shared/suzhou-map'
import { getPlanPhotoForDisplay, prepareImageFile, savePlanPhoto } from '../shared/plan-photos'
import { addPlanTag, getAmapApiKey, getPlanItems, getPlanTags } from '../shared/settings'
import { getRecordConflicts } from '../shared/local-record-store'
import {
  extractUrlFromShareText,
  resolveMapLinkInput,
  searchAmapPlaces,
  type AmapPoiResult,
} from '../shared/footprint-links'
import { parseJpegExif, type PhotoExifInfo } from '../shared/photo-exif'
import type { PlaceItem, PlaceSource, PlanItem, PlanTag, VisitItem } from '../shared/types'
import { ChoicePicker } from './ChoicePicker'
import { DatePicker } from './DatePicker'
import { DeleteConfirmation } from './DeleteConfirmation'
import { renderSearchHighlight } from './search-highlight'

interface FootprintInterfaceProps {
  query: string
  onMessage: (message: string) => void
  onBusyChange?: (busy: boolean) => void
  initialPlanToCheckin?: PlanItem | null
  onConsumePlanCheckin?: () => void
  onOpenPlan?: (planId: string) => void
}

const SUZHOU_DEFAULT_CENTER = { lat: 31.3125, lng: 120.6305 }
const companionLabels: Record<PlanItem['companion'], string> = {
  undecided: '未定',
  solo: '独自',
  together: '结伴',
}
const companionOptions = Object.entries(companionLabels).map(([value, label]) => ({
  value: value as PlanItem['companion'],
  label,
}))
const cityOptions = SUPPORTED_CITIES.map((city) => ({ value: city.id, label: city.name }))
const areaOptions = ['all', '姑苏区', '工业园区', '虎丘区', '吴中区', '相城区', '吴江区'] as const
const tagHues = [348, 36, 215, 270, 150, 185, 18, 300, 90, 245, 45, 330]

function tagStyle(tag: PlanTag): CSSProperties {
  return { '--plan-tag-hue': `${tag.hue}deg` } as CSSProperties
}

function nextTagHue(tags: PlanTag[]): number {
  const used = new Set(tags.map((tag) => tag.hue))
  const available = tagHues.find((hue) => !used.has(hue))
  return available ?? Number(((tags.length * 137.508) % 360).toFixed(3))
}

function todayKey(): string {
  const d = new Date()
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

function formatDateCn(key?: string): string {
  if (!key) return ''
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(key)
  if (!match) return key
  return `${match[1]}年${Number(match[2])}月${Number(match[3])}日`
}

function formatShortDate(key?: string): string {
  if (!key) return ''
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(key)
  if (!match) return key
  const nowYear = String(new Date().getFullYear())
  return match[1] === nowYear ? `${Number(match[2])}月${Number(match[3])}日` : `${match[1]}年${Number(match[2])}月${Number(match[3])}日`
}

function createId(): string {
  return crypto.randomUUID()
}

function FootprintPhoto({
  id,
  preview = true,
  className = '',
  onOpen,
  onRemove,
}: {
  id: string
  preview?: boolean
  className?: string
  onOpen?: (url: string) => void
  onRemove?: () => void
}) {
  const [url, setUrl] = useState<string | null>(null)
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    let active = true
    let objectUrl: string | null = null
    setUrl(null)
    setFailed(false)
    void getPlanPhotoForDisplay(id, preview)
      .then((blob) => {
        if (!active) return
        if (!blob || typeof URL.createObjectURL !== 'function') {
          setFailed(true)
          return
        }
        objectUrl = URL.createObjectURL(blob)
        setUrl(objectUrl)
      })
      .catch(() => {
        if (active) setFailed(true)
      })
    return () => {
      active = false
      if (objectUrl) URL.revokeObjectURL(objectUrl)
    }
  }, [id, preview])

  return (
    <div className={`fp-photo-tile ${className}`.trim()}>
      {url && !failed ? (
        <img
          src={url}
          alt="打卡照片"
          decoding="async"
          onClick={onOpen ? () => onOpen(url) : undefined}
          onError={() => setFailed(true)}
        />
      ) : (
        <span className="fp-photo-placeholder">{failed ? '读取失败' : '…'}</span>
      )}
      {onRemove && (
        <button type="button" className="fp-photo-remove" aria-label="移除照片" onClick={onRemove}>
          ×
        </button>
      )}
    </div>
  )
}

type ModalState =
  | null
  | {
    mode: 'new-place'
    lat: number
    lng: number
    area?: string
    showPicker: boolean
  }
  | {
    mode: 'checkin-existing'
    placeId: string
  }
  | {
    mode: 'edit-visit'
    placeId: string
    visit: VisitItem
  }
  | {
    mode: 'relocate'
    placeId: string
    lat: number
    lng: number
    area?: string
  }

export function FootprintInterface({
  query,
  onMessage,
  onBusyChange,
  initialPlanToCheckin = null,
  onConsumePlanCheckin,
  onOpenPlan,
}: FootprintInterfaceProps) {
  const [mapData, setMapData] = useState<CityMapDataset | null>(null)
  const [places, setPlaces] = useState<PlaceItem[]>([])
  const [visits, setVisits] = useState<VisitItem[]>([])
  const [tags, setTags] = useState<PlanTag[]>([])
  const [plans, setPlans] = useState<PlanItem[]>([])
  const [loaded, setLoaded] = useState(false)
  const [loadError, setLoadError] = useState('')

  const [subTab, setSubTab] = useState<'map' | 'places'>('map')
  const [cityId, setCityId] = useState(SUZHOU_CITY_ID)
  const [mapScope, setMapScope] = useState<'core' | 'full'>('core')
  const [selectedTagId, setSelectedTagId] = useState<string>('all')
  const [selectedArea, setSelectedArea] = useState<string>('all')

  // 地图浮层与右键菜单
  const [popover, setPopover] = useState<{ placeId: string; x: number; y: number } | null>(null)
  const [contextMenu, setContextMenu] = useState<{ lat: number; lng: number; area?: string; x: number; y: number } | null>(null)
  const mapStageRef = useRef<HTMLDivElement>(null)

  // 详情页状态
  const [detailPlaceId, setDetailPlaceId] = useState<string | null>(null)
  const [editingDetail, setEditingDetail] = useState(false)
  const [editName, setEditName] = useState('')
  const [editArea, setEditArea] = useState('')
  const [editNote, setEditNote] = useState('')
  const [editTagIds, setEditTagIds] = useState<string[]>([])
  const [mergeOpen, setMergeOpen] = useState(false)
  const [deleteTargetPlace, setDeleteTargetPlace] = useState<PlaceItem | null>(null)
  const [confirmDeleteVisitId, setConfirmDeleteVisitId] = useState<string | null>(null)

  // 弹窗表单状态（新增地点 / 打卡 / 调整坐标）
  const [modal, setModal] = useState<ModalState>(null)
  const [draftName, setDraftName] = useState('')
  const [draftNote, setDraftNote] = useState('')
  const [draftTagIds, setDraftTagIds] = useState<string[]>([])
  const [draftSource, setDraftSource] = useState<PlaceSource>('manual')
  const [draftSourceUrl, setDraftSourceUrl] = useState<string | undefined>(undefined)
  const [draftPlanId, setDraftPlanId] = useState<string | undefined>(undefined)
  const [draftDate, setDraftDate] = useState<string>(todayKey)
  const [draftCompanion, setDraftCompanion] = useState<PlanItem['companion']>('undecided')
  const [draftVisitText, setDraftVisitText] = useState('')
  const [draftPhotoIds, setDraftPhotoIds] = useState<string[]>([])
  const [exifHint, setExifHint] = useState<(PhotoExifInfo & { area?: string }) | null>(null)
  const [newTagInput, setNewTagInput] = useState('')
  const [lookupInput, setLookupInput] = useState('')
  const [lookupBusy, setLookupBusy] = useState(false)
  const [lookupHint, setLookupHint] = useState('')
  const [lookupPois, setLookupPois] = useState<AmapPoiResult[]>([])
  const [modalFocusTrigger, setModalFocusTrigger] = useState(0)
  const [amapKey, setAmapKey] = useState('')
  const [saving, setSaving] = useState(false)
  const [photoUploading, setPhotoUploading] = useState(false)
  const [lightboxUrl, setLightboxUrl] = useState<string | null>(null)
  const photoInputRef = useRef<HTMLInputElement>(null)

  const refresh = useCallback(async () => {
    try {
      const [nextPlaces, nextVisits, nextTags, nextPlans, conflicts] = await Promise.all([
        getPlaceItems(),
        getVisitItems(),
        getPlanTags(),
        getPlanItems().catch(() => [] as PlanItem[]),
        getRecordConflicts().catch(() => []),
      ])
      const placeCopies = new Set(conflicts.filter((c) => c.kind === 'place').flatMap((c) => c.versions.map((v) => `conflict-${v.changeId}`)))
      const visitCopies = new Set(conflicts.filter((c) => c.kind === 'visit').flatMap((c) => c.versions.map((v) => `conflict-${v.changeId}`)))
      const tagCopies = new Set(conflicts.filter((c) => c.kind === 'tag').flatMap((c) => c.versions.map((v) => `conflict-${v.changeId}`)))
      setPlaces(nextPlaces.filter((p) => !placeCopies.has(p.id)))
      setVisits(nextVisits.filter((v) => !visitCopies.has(v.id)))
      setTags(nextTags.filter((t) => !tagCopies.has(t.id)))
      setPlans(nextPlans)
      setLoadError('')
      setLoaded(true)
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : '足迹数据读取失败')
      setLoaded(true)
    }
  }, [])

  useEffect(() => {
    void refresh()
    void getAmapApiKey().then(setAmapKey)
    const onChanged = () => { void refresh() }
    const onKeyChanged = () => { void getAmapApiKey().then(setAmapKey) }
    window.addEventListener('memos_local_record_changed', onChanged)
    window.addEventListener('storage', onChanged)
    window.addEventListener('memos_amap_key_changed', onKeyChanged)
    return () => {
      window.removeEventListener('memos_local_record_changed', onChanged)
      window.removeEventListener('storage', onChanged)
      window.removeEventListener('memos_amap_key_changed', onKeyChanged)
    }
  }, [refresh])

  useEffect(() => {
    let active = true
    void loadCityMap(cityId).then((dataset) => {
      if (active) setMapData(dataset)
    })
    return () => { active = false }
  }, [cityId])

  useEffect(() => {
    onBusyChange?.(saving || photoUploading)
  }, [saving, photoUploading, onBusyChange])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        if (lightboxUrl) setLightboxUrl(null)
        else if (contextMenu) setContextMenu(null)
        else if (popover) setPopover(null)
        else if (modal && !saving) setModal(null)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [lightboxUrl, contextMenu, popover, modal, saving])

  const projection = useMemo(() => projectFootprintData(places, visits), [places, visits])
  const tagById = useMemo(() => new Map(tags.map((t) => [t.id, t])), [tags])
  const planById = useMemo(() => new Map(plans.map((p) => [p.id, p])), [plans])
  const usedTags = useMemo(() => {
    const usedIds = new Set(projection.activePlaces.flatMap((p) => p.tagIds))
    return tags.filter((t) => usedIds.has(t.id))
  }, [projection.activePlaces, tags])

  const needles = useMemo(
    () => query.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean),
    [query],
  )

  const filteredSummaries = useMemo(() => {
    return projection.summaries.filter((summary) => {
      if (selectedTagId !== 'all' && !summary.place.tagIds.includes(selectedTagId)) return false
      if (subTab === 'places' && selectedArea !== 'all' && (summary.place.area || '外地') !== selectedArea) return false
      if (needles.length) {
        const haystack = [
          summary.place.name,
          summary.place.area,
          summary.place.note,
          ...summary.place.tagIds.map((id) => tagById.get(id)?.name || ''),
          ...summary.visits.map((v) => v.text || ''),
        ].join('\n').toLocaleLowerCase()
        if (!needles.every((needle) => haystack.includes(needle))) return false
      }
      return true
    })
  }, [projection.summaries, selectedTagId, selectedArea, subTab, needles, tagById])

  const cityPins = useMemo(() => {
    if (!mapData) return []
    return filteredSummaries
      .filter((s) => s.place.city === cityId && isPointInCityBounds(s.place.lat, s.place.lng, mapData))
      .map((s) => ({ place: s.place, visitCount: s.visitCount }))
  }, [filteredSummaries, mapData, cityId])

  const outsideCount = useMemo(() => {
    if (!mapData) return 0
    return projection.activePlaces.filter(
      (p) => p.city !== cityId || !isPointInCityBounds(p.lat, p.lng, mapData),
    ).length
  }, [projection.activePlaces, mapData, cityId])

  const resetModalForm = () => {
    setDraftName('')
    setDraftNote('')
    setDraftTagIds([])
    setDraftSource('manual')
    setDraftSourceUrl(undefined)
    setDraftPlanId(undefined)
    setDraftDate(todayKey())
    setDraftCompanion('undecided')
    setDraftVisitText('')
    setDraftPhotoIds([])
    setExifHint(null)
    setNewTagInput('')
    setLookupInput('')
    setLookupHint('')
    setLookupPois([])
  }

  // 从 Plan「去过了，打个卡」跳转进入时自动预填（每条 Plan 只消费一次）
  const consumedPlanRef = useRef<PlanItem | null>(null)
  useEffect(() => {
    if (!initialPlanToCheckin || consumedPlanRef.current === initialPlanToCheckin) return
    consumedPlanRef.current = initialPlanToCheckin
    const plan = initialPlanToCheckin
    resetModalForm()
    setDetailPlaceId(null)
    setPopover(null)
    setContextMenu(null)
    setDraftName(plan.title)
    setDraftNote(plan.note)
    setDraftTagIds(plan.tagIds)
    setDraftDate(plan.completedDate || plan.plannedDate || plan.eventDate || todayKey())
    setDraftCompanion(plan.companion)
    setDraftVisitText(plan.reflection)
    setDraftPhotoIds(plan.photoIds)
    setDraftPlanId(plan.id)
    setDraftSourceUrl(plan.sourceUrl)
    const defaultArea = mapData ? resolveDistrictArea(SUZHOU_DEFAULT_CENTER.lat, SUZHOU_DEFAULT_CENTER.lng, mapData) : '姑苏区'
    setModal({
      mode: 'new-place',
      lat: SUZHOU_DEFAULT_CENTER.lat,
      lng: SUZHOU_DEFAULT_CENTER.lng,
      area: defaultArea,
      showPicker: true,
    })
    if (plan.sourceUrl) {
      setLookupInput(plan.sourceUrl)
      void resolveMapLinkInput(plan.sourceUrl)
        .then((parsed) => {
          if (!parsed) return
          const area = mapData ? resolveDistrictArea(parsed.lat, parsed.lng, mapData) : undefined
          setModal((prev) => (prev && prev.mode === 'new-place'
            ? { ...prev, lat: parsed.lat, lng: parsed.lng, area, showPicker: true }
            : prev))
          setModalFocusTrigger((t) => t + 1)
          setDraftSource('link')
          setLookupHint(`已从心动来源链接自动定位${area ? ` · ${area}` : ''}`)
        })
        .catch(() => { /* 非地图链接静默忽略 */ })
    }
    onConsumePlanCheckin?.()
  }, [initialPlanToCheckin, mapData, onConsumePlanCheckin])

  const handleModalLookup = async (rawText?: string) => {
    const input = (rawText ?? lookupInput).trim()
    if (!input || !modal || modal.mode !== 'new-place') return
    setLookupBusy(true)
    setLookupHint('')
    setLookupPois([])
    try {
      const parsed = await resolveMapLinkInput(input)
      if (parsed) {
        const area = mapData ? resolveDistrictArea(parsed.lat, parsed.lng, mapData) : undefined
        setModal({
          ...modal,
          lat: parsed.lat,
          lng: parsed.lng,
          area,
          showPicker: true,
        })
        setModalFocusTrigger((t) => t + 1)
        setDraftSource('link')
        setDraftSourceUrl(parsed.sourceUrl)
        if (!draftName.trim() && parsed.suggestedName) setDraftName(parsed.suggestedName)
        setLookupHint(
          `已解析定位${parsed.convertedFrom ? `（${parsed.convertedFrom} → WGS-84）` : ''}${area ? ` · ${area}` : ''}`,
        )
        return
      }
      if (extractUrlFromShareText(input)) {
        setLookupHint('未能从该链接提取坐标，请确认链接包含位置或在地图上拖动准星')
        return
      }
      if (!amapKey) {
        setLookupHint('粘贴高德/百度/苹果/Google 链接可直接定位；在「设置 → 常规」填入个人高德 Key 后支持直接搜苏州店名。')
        return
      }
      const pois = await searchAmapPlaces(amapKey, input, '苏州')
      if (!pois.length) {
        setLookupHint('未搜到匹配地点，可换个关键词或直接粘贴地图链接')
      } else {
        setLookupPois(pois)
      }
    } catch (err) {
      setLookupHint(err instanceof Error ? err.message : '解析或搜索失败')
    } finally {
      setLookupBusy(false)
    }
  }

  const openNewPlaceModal = (coord?: { lat: number; lng: number; area?: string }, showPicker = false) => {
    resetModalForm()
    setContextMenu(null)
    setPopover(null)
    const target = coord ?? {
      ...SUZHOU_DEFAULT_CENTER,
      area: mapData ? resolveDistrictArea(SUZHOU_DEFAULT_CENTER.lat, SUZHOU_DEFAULT_CENTER.lng, mapData) : '姑苏区',
    }
    setModal({
      mode: 'new-place',
      lat: roundCoord(target.lat),
      lng: roundCoord(target.lng),
      area: target.area,
      showPicker,
    })
  }

  const openCheckinExistingModal = (placeId: string) => {
    resetModalForm()
    setContextMenu(null)
    setPopover(null)
    setModal({ mode: 'checkin-existing', placeId })
  }

  const openDetail = (placeId: string) => {
    const resolved = projection.resolvePlaceId(placeId)
    setPopover(null)
    setContextMenu(null)
    setEditingDetail(false)
    setMergeOpen(false)
    setDetailPlaceId(resolved)
  }

  const formatError = (err: unknown, fallback: string): string => {
    if (typeof err === 'string' && err.trim()) return err.trim()
    if (err instanceof Error && err.message.trim()) return err.message.trim()
    return fallback
  }

  const handleAddPhotos = async (event: ChangeEvent<HTMLInputElement>) => {
    const input = event.target
    const files = Array.from(input.files || [])
    if (!files.length) return
    setPhotoUploading(true)
    try {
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
        added.push(id)
      }
      setDraftPhotoIds((prev) => [...prev, ...added])
      if (foundExif) setExifHint(foundExif)
    } catch (err) {
      onMessage(formatError(err, '添加照片失败'))
    } finally {
      input.value = ''
      setPhotoUploading(false)
    }
  }

  const handleQuickCreateTag = async (target: 'modal' | 'edit') => {
    const clean = newTagInput.trim()
    if (!clean) return
    try {
      const existing = tags.find((t) => t.name.toLocaleLowerCase() === clean.toLocaleLowerCase())
      const tag: PlanTag = existing ?? { id: createId(), name: clean, hue: nextTagHue(tags) }
      if (!existing) {
        await addPlanTag(tag)
        await refresh()
      }
      if (target === 'modal') {
        setDraftTagIds((prev) => [...new Set([...prev, tag.id])])
      } else {
        setEditTagIds((prev) => [...new Set([...prev, tag.id])])
      }
      setNewTagInput('')
    } catch (err) {
      onMessage(err instanceof Error ? err.message : '创建标签失败')
    }
  }

  const modalNearby = useMemo(() => {
    if (!modal || modal.mode !== 'new-place') return null
    return findNearbyPlaces(modal.lat, modal.lng, projection.activePlaces, {
      candidateName: draftName,
    })
  }, [modal, projection.activePlaces, draftName])

  const handleModalSubmit = async (event: FormEvent) => {
    event.preventDefault()
    if (!modal || saving || photoUploading) return
    setSaving(true)
    const now = new Date().toISOString()
    try {
      if (modal.mode === 'relocate') {
        const place = projection.activePlaces.find((p) => p.id === modal.placeId)
        if (place) {
          const inCity = mapData ? isPointInCityBounds(modal.lat, modal.lng, mapData) : place.city === cityId
          await savePlaceItem({
            ...place,
            lat: roundCoord(modal.lat),
            lng: roundCoord(modal.lng),
            area: modal.area,
            city: inCity ? cityId : place.city,
            source: 'manual',
          })
          await refresh()
          onMessage('地点位置已更新')
        }
        setModal(null)
        return
      }

      if (modal.mode === 'edit-visit') {
        const updatedVisit: VisitItem = {
          ...modal.visit,
          date: draftDate || modal.visit.date || todayKey(),
          ...(draftVisitText.trim() ? { text: draftVisitText.trim() } : { text: undefined }),
          photoIds: draftPhotoIds,
          companion: draftCompanion,
          updatedAt: now,
        }
        await saveVisitItem(updatedVisit)
        await refresh()
        setModal(null)
        onMessage('打卡记录已更新')
        return
      }

      if (modal.mode === 'checkin-existing') {
        const visit: VisitItem = {
          id: createId(),
          placeId: modal.placeId,
          date: draftDate || todayKey(),
          ...(draftVisitText.trim() ? { text: draftVisitText.trim() } : {}),
          photoIds: draftPhotoIds,
          companion: draftCompanion,
          ...(draftPlanId ? { planId: draftPlanId } : {}),
          createdAt: now,
          updatedAt: now,
        }
        await saveVisitItem(visit)
        await refresh()
        setModal(null)
        onMessage('已记录一次打卡')
        return
      }

      const cleanName = draftName.trim()
      if (!cleanName) {
        onMessage('请填写地点名称')
        setSaving(false)
        return
      }
      const placeId = createId()
      const inCity = mapData ? isPointInCityBounds(modal.lat, modal.lng, mapData) : true
      const place: PlaceItem = {
        id: placeId,
        name: cleanName,
        tagIds: draftTagIds,
        city: inCity ? cityId : 'other',
        ...(modal.area ? { area: modal.area } : {}),
        lat: roundCoord(modal.lat),
        lng: roundCoord(modal.lng),
        source: draftSource,
        ...(draftSourceUrl ? { sourceUrl: draftSourceUrl } : {}),
        ...(draftNote.trim() ? { note: draftNote.trim() } : {}),
        createdAt: now,
        updatedAt: now,
      }
      const visit: VisitItem = {
        id: createId(),
        placeId,
        date: draftDate || todayKey(),
        ...(draftVisitText.trim() ? { text: draftVisitText.trim() } : {}),
        photoIds: draftPhotoIds,
        companion: draftCompanion,
        ...(draftPlanId ? { planId: draftPlanId } : {}),
        createdAt: now,
        updatedAt: now,
      }
      await createPlaceWithVisit(place, visit)
      await refresh()
      setModal(null)
      onMessage(`已新增地点「${cleanName}」并打卡`)
    } catch (err) {
      onMessage(formatError(err, '保存失败'))
    } finally {
      setSaving(false)
    }
  }

  const handleSaveDetailEdit = async (place: PlaceItem) => {
    if (!editName.trim() || saving) {
      onMessage('地点名称不能为空')
      return
    }
    setSaving(true)
    try {
      await savePlaceItem({
        ...place,
        name: editName.trim(),
        area: editArea.trim() || undefined,
        note: editNote.trim() || undefined,
        tagIds: editTagIds,
      })
      await refresh()
      setEditingDetail(false)
      onMessage('地点信息已更新')
    } catch (err) {
      onMessage(err instanceof Error ? err.message : '更新失败')
    } finally {
      setSaving(false)
    }
  }

  const handleConfirmDeletePlace = async () => {
    if (!deleteTargetPlace || saving) return
    setSaving(true)
    try {
      await deletePlaceWithVisits(deleteTargetPlace.id)
      await refresh()
      setDeleteTargetPlace(null)
      setDetailPlaceId(null)
      onMessage('已删除地点及下属打卡记录')
    } catch (err) {
      onMessage(err instanceof Error ? err.message : '删除失败')
    } finally {
      setSaving(false)
    }
  }

  const handleMergePlace = async (sourceId: string, targetId: string) => {
    if (saving) return
    setSaving(true)
    try {
      await mergePlaces(sourceId, targetId)
      await refresh()
      setMergeOpen(false)
      setEditingDetail(false)
      setDetailPlaceId(targetId)
      onMessage('已合并地点和全部打卡记录')
    } catch (err) {
      onMessage(err instanceof Error ? err.message : '合并失败')
    } finally {
      setSaving(false)
    }
  }

  const handleDeleteVisit = async (visitId: string) => {
    if (saving) return
    setSaving(true)
    try {
      await deleteVisitItem(visitId)
      await refresh()
      setConfirmDeleteVisitId(null)
      onMessage('已删除该次打卡')
    } catch (err) {
      onMessage(err instanceof Error ? err.message : '删除打卡失败')
    } finally {
      setSaving(false)
    }
  }

  // ─── 1. 整页地点详情（顶部「← 返回足迹」） ───
  if (detailPlaceId) {
    const summary = projection.summaryByPlaceId.get(detailPlaceId)
    if (!summary) {
      return (
        <section className="fp-page">
          <div className="fp-detail-shell">
            <button type="button" className="fp-back-btn" onClick={() => setDetailPlaceId(null)}>
              ← 返回足迹
            </button>
            <div className="fp-empty">该地点已被删除或合并。</div>
          </div>
        </section>
      )
    }
    const { place, visits: placeVisits, visitCount, firstVisitDate, lastVisitDate } = summary
    const otherPlaces = projection.activePlaces.filter((p) => p.id !== place.id)

    return (
      <section className="fp-page">
        <div className="fp-detail-shell">
          <div className="fp-detail-nav">
            <button type="button" className="fp-back-btn" onClick={() => setDetailPlaceId(null)}>
              ← 返回足迹
            </button>
          </div>

          <header className="fp-detail-header">
            <div className="fp-detail-title-group">
              <h1>{place.name}</h1>
              <p className="fp-detail-stats">
                <span>区域：{place.area || (place.city === cityId ? '苏州' : '外地')}</span>
                <span>来过 {visitCount} 次</span>
                {firstVisitDate && <span>第一次：{formatDateCn(firstVisitDate)}</span>}
                {lastVisitDate && <span>最近：{formatDateCn(lastVisitDate)}</span>}
              </p>
              {(() => {
                const originPlanId = [...placeVisits].reverse().find((v) => v.planId)?.planId
                const originPlan = originPlanId ? planById.get(originPlanId) : undefined
                if (!originPlan) return null
                return (
                  <p className="fp-origin-plan">
                    最早来自心动「
                    {onOpenPlan ? (
                      <button type="button" className="fp-link-inline" onClick={() => onOpenPlan(originPlan.id)}>
                        {originPlan.title} ↗
                      </button>
                    ) : originPlan.title}
                    」
                  </p>
                )
              })()}
              {place.tagIds.length > 0 && (
                <div className="fp-tag-row">
                  {place.tagIds.map((id) => {
                    const tag = tagById.get(id)
                    return tag ? (
                      <span key={id} className="fp-tag-chip" style={tagStyle(tag)}>
                        {tag.name}
                      </span>
                    ) : null
                  })}
                </div>
              )}
            </div>
            <div className="fp-detail-actions">
              <button
                type="button"
                className="fp-secondary-btn"
                onClick={() => {
                  if (editingDetail) {
                    setEditingDetail(false)
                    setMergeOpen(false)
                  } else {
                    setEditName(place.name)
                    setEditArea(place.area || '')
                    setEditNote(place.note || '')
                    setEditTagIds(place.tagIds)
                    setEditingDetail(true)
                  }
                }}
              >
                {editingDetail ? '取消编辑' : '编辑'}
              </button>
              <button
                type="button"
                className="fp-primary-btn"
                onClick={() => openCheckinExistingModal(place.id)}
              >
                在这里打卡
              </button>
            </div>
          </header>

          {mapData && place.city === cityId && isPointInCityBounds(place.lat, place.lng, mapData) && (
            <div className="fp-detail-minimap">
              <FootprintMapCanvas
                dataset={mapData}
                mode="preview"
                places={cityPins}
                selectedPlaceId={place.id}
                focusCoord={{ lat: place.lat, lng: place.lng }}
                onTapPreview={() =>
                  setModal({
                    mode: 'relocate',
                    placeId: place.id,
                    lat: place.lat,
                    lng: place.lng,
                    area: place.area,
                  })
                }
              />
            </div>
          )}

          {editingDetail ? (
            <div className="fp-edit-panel">
              <div className="fp-edit-grid">
                <label className="fp-field">
                  <span>地点名称</span>
                  <input type="text" value={editName} onChange={(e) => setEditName(e.target.value)} />
                </label>
                <label className="fp-field">
                  <span>区域</span>
                  <input type="text" value={editArea} placeholder="姑苏区 / 工业园区" onChange={(e) => setEditArea(e.target.value)} />
                </label>
              </div>
              <label className="fp-field">
                <span>常驻备注</span>
                <input type="text" value={editNote} placeholder="例如：工作日早上人少" onChange={(e) => setEditNote(e.target.value)} />
              </label>
              <div className="fp-field">
                <span>标签（与 Plan 共用）</span>
                <div className="fp-tag-picker">
                  {tags.map((tag) => {
                    const active = editTagIds.includes(tag.id)
                    return (
                      <button
                        key={tag.id}
                        type="button"
                        className={`fp-tag-chip is-interactive ${active ? 'is-selected' : ''}`}
                        style={tagStyle(tag)}
                        onClick={() =>
                          setEditTagIds((prev) => (active ? prev.filter((id) => id !== tag.id) : [...prev, tag.id]))
                        }
                      >
                        {tag.name}
                      </button>
                    )
                  })}
                  <div className="fp-tag-create">
                    <input
                      type="text"
                      placeholder="+ 新标签"
                      value={newTagInput}
                      onChange={(e) => setNewTagInput(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          e.preventDefault()
                          void handleQuickCreateTag('edit')
                        }
                      }}
                    />
                    {newTagInput.trim() && (
                      <button type="button" onClick={() => void handleQuickCreateTag('edit')}>添加</button>
                    )}
                  </div>
                </div>
              </div>
              <div className="fp-edit-footer">
                <div className="fp-edit-footer-left">
                  <button
                    type="button"
                    className="fp-secondary-btn"
                    onClick={() =>
                      setModal({
                        mode: 'relocate',
                        placeId: place.id,
                        lat: place.lat,
                        lng: place.lng,
                        area: place.area,
                      })
                    }
                  >
                    在地图上调整位置
                  </button>
                  {otherPlaces.length > 0 && (
                    <button type="button" className="fp-secondary-btn" onClick={() => setMergeOpen((v) => !v)}>
                      合并到…
                    </button>
                  )}
                  <button type="button" className="fp-danger-link" onClick={() => setDeleteTargetPlace(place)}>
                    删除地点
                  </button>
                </div>
                <button
                  type="button"
                  className="fp-primary-btn"
                  disabled={saving}
                  onClick={() => void handleSaveDetailEdit(place)}
                >
                  {saving ? '保存中…' : '保存修改'}
                </button>
              </div>
              {mergeOpen && (
                <div className="fp-merge-panel">
                  <p>将「{place.name}」的 {visitCount} 次打卡全部归并到：</p>
                  <div className="fp-merge-list">
                    {otherPlaces.map((candidate) => (
                      <button
                        key={candidate.id}
                        type="button"
                        disabled={saving}
                        onClick={() => void handleMergePlace(place.id, candidate.id)}
                      >
                        <span>{candidate.name}</span>
                        <small>{candidate.area || candidate.city}</small>
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </div>
          ) : (
            place.note && (
              <section className="fp-detail-section">
                <h2>常驻备注</h2>
                <p className="fp-detail-note">{place.note}</p>
              </section>
            )
          )}

          <section className="fp-detail-section">
            <h2>
              打卡记录 <span className="fp-count-badge">{visitCount}</span>
            </h2>
            {placeVisits.length === 0 ? (
              <p className="fp-empty-inline">暂无打卡记录。</p>
            ) : (
              <div className="fp-timeline">
                {placeVisits.map((visit) => (
                  <article key={visit.id} className="fp-timeline-item">
                    <div className="fp-timeline-head">
                      <span className="fp-timeline-dot" aria-hidden="true" />
                      <time>{formatDateCn(visit.date)}</time>
                      {visit.companion !== 'undecided' && (
                        <span className="fp-companion-pill">{companionLabels[visit.companion]}</span>
                      )}
                      <div className="fp-timeline-actions">
                        {confirmDeleteVisitId === visit.id ? (
                          <>
                            <button
                              type="button"
                              className="fp-visit-delete is-danger"
                              disabled={saving}
                              onClick={() => void handleDeleteVisit(visit.id)}
                            >
                              确认删除
                            </button>
                            <button
                              type="button"
                              className="fp-visit-delete"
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
                              className="fp-visit-edit"
                              disabled={saving}
                              onClick={() => {
                                resetModalForm()
                                setDraftVisitText(visit.text || '')
                                setDraftDate(visit.date || todayKey())
                                setDraftCompanion(visit.companion)
                                setDraftPhotoIds([...visit.photoIds])
                                setDraftPlanId(visit.planId)
                                setConfirmDeleteVisitId(null)
                                setModal({ mode: 'edit-visit', placeId: place.id, visit })
                              }}
                            >
                              编辑
                            </button>
                            <button
                              type="button"
                              className="fp-visit-delete"
                              disabled={saving}
                              onClick={() => setConfirmDeleteVisitId(visit.id)}
                            >
                              删除
                            </button>
                          </>
                        )}
                      </div>
                    </div>
                    {visit.text && <p className="fp-timeline-text">{visit.text}</p>}
                    {visit.photoIds.length > 0 && (
                      <div className="fp-photo-strip">
                        {visit.photoIds.map((pid) => (
                          <FootprintPhoto key={pid} id={pid} onOpen={setLightboxUrl} />
                        ))}
                      </div>
                    )}
                  </article>
                ))}
              </div>
            )}
          </section>
        </div>

        {deleteTargetPlace && (
          <DeleteConfirmation
            message={`删除「${deleteTargetPlace.name}」？`}
            detail={`将同时标记删除该地点和下属 ${visitCount} 条打卡记录（可在记录中心的回收站恢复）。`}
            busy={saving}
            onCancel={() => setDeleteTargetPlace(null)}
            onConfirm={() => { void handleConfirmDeletePlace() }}
          />
        )}
        {renderModal()}
        {renderLightbox()}
      </section>
    )
  }

  function renderLightbox() {
    if (!lightboxUrl) return null
    return (
      <div className="fp-lightbox" role="dialog" aria-modal="true" aria-label="照片大图" onClick={() => setLightboxUrl(null)}>
        <img src={lightboxUrl} alt="打卡照片大图" onClick={(e) => e.stopPropagation()} />
        <button type="button" className="fp-lightbox-close" onClick={() => setLightboxUrl(null)}>
          关闭
        </button>
      </div>
    )
  }

  function renderModal() {
    if (!modal) return null
    const existingPlace = (modal.mode === 'checkin-existing' || modal.mode === 'edit-visit' || modal.mode === 'relocate')
      ? projection.activePlaces.find((p) => p.id === modal.placeId)
      : null

    return (
      <div className="fp-modal-backdrop" role="dialog" aria-modal="true" onClick={() => !saving && setModal(null)}>
        <form className="fp-modal" onClick={(e) => e.stopPropagation()} onSubmit={(e) => void handleModalSubmit(e)}>
          <header className="fp-modal-header">
            <h3>
              {modal.mode === 'relocate'
                ? `调整「${existingPlace?.name || ''}」位置`
                : modal.mode === 'edit-visit'
                  ? `编辑「${existingPlace?.name || ''}」打卡`
                  : modal.mode === 'checkin-existing'
                    ? `在「${existingPlace?.name || ''}」打卡`
                    : '新增足迹并打卡'}
            </h3>
            <button type="button" className="fp-modal-close" aria-label="关闭" onClick={() => !saving && setModal(null)}>
              ×
            </button>
          </header>

          <div className="fp-modal-body">
            {modal.mode === 'new-place' && (
              <div className="fp-lookup-box">
                <div className="fp-lookup-row">
                  <input
                    type="text"
                    placeholder={amapKey ? '搜苏州店名，或粘贴高德/百度/苹果/Google 链接、坐标…' : '粘贴高德/百度/苹果/Google 链接或坐标…'}
                    value={lookupInput}
                    onChange={(e) => setLookupInput(e.target.value)}
                    onPaste={(e) => {
                      const pasted = e.clipboardData.getData('text')
                      if (pasted && (extractUrlFromShareText(pasted) || /^-?\d+\.\d+\s*[,，\s]\s*-?\d+\.\d+$/.test(pasted.trim()))) {
                        setTimeout(() => void handleModalLookup(pasted), 0)
                      }
                    }}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault()
                        void handleModalLookup()
                      }
                    }}
                  />
                  <button
                    type="button"
                    className="fp-secondary-btn"
                    disabled={lookupBusy || !lookupInput.trim()}
                    onClick={() => void handleModalLookup()}
                  >
                    {lookupBusy ? '解析中…' : (extractUrlFromShareText(lookupInput) ? '解析链接' : amapKey ? '搜索' : '解析')}
                  </button>
                </div>
                {lookupHint && <p className="fp-lookup-hint">{lookupHint}</p>}
                {lookupPois.length > 0 && (
                  <div className="fp-lookup-results" role="listbox" aria-label="地点搜索结果">
                    {lookupPois.map((poi) => (
                      <button
                        key={poi.id}
                        type="button"
                        role="option"
                        aria-selected={false}
                        onClick={() => {
                          const area = mapData ? resolveDistrictArea(poi.lat, poi.lng, mapData) : poi.district
                          setModal({
                            ...modal,
                            lat: poi.lat,
                            lng: poi.lng,
                            area: area || poi.district || undefined,
                            showPicker: true,
                          })
                          setModalFocusTrigger((t) => t + 1)
                          setDraftName(poi.name)
                          setDraftSource('search')
                          setDraftSourceUrl(undefined)
                          setLookupPois([])
                          setLookupHint(`已选中「${poi.name}」· ${area || poi.district || '苏州'}`)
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

            {(modal.mode === 'relocate' || (modal.mode === 'new-place' && modal.showPicker)) && mapData && (
              <div className="fp-modal-picker-wrap">
                <div className="fp-modal-picker-map">
                  <FootprintMapCanvas
                    dataset={mapData}
                    mode="picker"
                    places={cityPins}
                    focusCoord={{ lat: modal.lat, lng: modal.lng }}
                    focusTrigger={modalFocusTrigger}
                    pickerZoomDeg={0.016}
                    onCenterChange={(next) =>
                      setModal((prev) => (prev && (prev.mode === 'new-place' || prev.mode === 'relocate') ? { ...prev, ...next } : prev))
                    }
                  />
                </div>
                <div className="fp-modal-coord">
                  拖动地图对准位置 · {modal.lat.toFixed(5)}, {modal.lng.toFixed(5)}
                  {modal.area ? ` · ${modal.area}` : ' · 苏州市区外'}
                </div>
              </div>
            )}

            {modal.mode === 'new-place' && !modal.showPicker && (
              <div className="fp-modal-coord-banner">
                <span>
                  坐标：{modal.lat.toFixed(5)}, {modal.lng.toFixed(5)}
                  {modal.area ? ` · ${modal.area}` : ' · 苏州市区外'}
                </span>
                <button
                  type="button"
                  className="fp-link-inline"
                  onClick={() => setModal({ ...modal, showPicker: true })}
                >
                  微调位置
                </button>
              </div>
            )}

            {modal.mode === 'new-place' && (
              <>
                <label className="fp-field">
                  <span>地点名称</span>
                  <input
                    type="text"
                    required
                    autoFocus
                    placeholder="例如：平江路咖啡馆 / 诚品书店"
                    value={draftName}
                    onChange={(e) => setDraftName(e.target.value)}
                  />
                </label>

                {modalNearby?.sameNameHint && (
                  <div className="fp-dedupe-banner">
                    <span>
                      附近 {formatDistanceLabel(modalNearby.sameNameHint.distanceM)} 已有同名地点「{modalNearby.sameNameHint.place.name}」
                    </span>
                    <button
                      type="button"
                      onClick={() => openCheckinExistingModal(modalNearby.sameNameHint!.place.id)}
                    >
                      改到该地点打卡
                    </button>
                  </div>
                )}

                {modalNearby && modalNearby.candidates.length > 0 && !modalNearby.sameNameHint && (
                  <div className="fp-nearby-strip">
                    <span>附近已有地点：</span>
                    {modalNearby.candidates.slice(0, 3).map(({ place, distanceM }) => (
                      <button
                        key={place.id}
                        type="button"
                        onClick={() => openCheckinExistingModal(place.id)}
                      >
                        {place.name} · {formatDistanceLabel(distanceM)}
                      </button>
                    ))}
                  </div>
                )}
              </>
            )}

            {modal.mode !== 'relocate' && (
              <>
                <label className="fp-field">
                  <span>打卡随记（可选）</span>
                  <textarea
                    rows={3}
                    placeholder="记一句此刻的感受或细节…"
                    value={draftVisitText}
                    onChange={(e) => setDraftVisitText(e.target.value)}
                  />
                </label>

                <div className="fp-modal-meta-row">
                  <div className="fp-field is-inline">
                    <span>打卡日期</span>
                    <DatePicker
                      value={draftDate}
                      onChange={(next) => setDraftDate(next || todayKey())}
                      label="选择打卡日期"
                      clearable={false}
                      format="full"
                    />
                  </div>
                  <div className="fp-field is-inline">
                    <span>同行</span>
                    <ChoicePicker
                      value={draftCompanion}
                      onChange={setDraftCompanion}
                      options={companionOptions}
                      label="同行方式"
                    />
                  </div>
                </div>

                <div className="fp-field">
                  <span>照片</span>
                  <div className="fp-photo-strip">
                    {draftPhotoIds.map((pid) => (
                      <FootprintPhoto
                        key={pid}
                        id={pid}
                        onOpen={setLightboxUrl}
                        onRemove={() => setDraftPhotoIds((prev) => prev.filter((id) => id !== pid))}
                      />
                    ))}
                    <button
                      type="button"
                      className="fp-photo-add"
                      disabled={photoUploading}
                      onClick={() => photoInputRef.current?.click()}
                    >
                      {photoUploading ? '上传中…' : '+ 添加照片'}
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
                    <div className="fp-exif-hint">
                      <span>
                        这张照片拍于
                        {exifHint.lat !== undefined && exifHint.lng !== undefined
                          ? ` ${exifHint.area || `${exifHint.lat.toFixed(4)}, ${exifHint.lng.toFixed(4)}`}`
                          : ''}
                        {exifHint.date ? ` · ${exifHint.date}` : ''}
                      </span>
                      <div className="fp-exif-actions">
                        {exifHint.lat !== undefined && exifHint.lng !== undefined && modal.mode === 'new-place' && (
                          <button
                            type="button"
                            onClick={() => {
                              setModal({
                                ...modal,
                                lat: exifHint.lat!,
                                lng: exifHint.lng!,
                                area: exifHint.area,
                                showPicker: true,
                              })
                              setModalFocusTrigger((t) => t + 1)
                              setLookupHint(`已采用照片拍摄位置${exifHint.area ? ` · ${exifHint.area}` : ''}`)
                            }}
                          >
                            采用位置
                          </button>
                        )}
                        {exifHint.date && (
                          <button
                            type="button"
                            onClick={() => {
                              setDraftDate(exifHint.date!)
                              onMessage(`已采用照片日期 ${exifHint.date}`)
                            }}
                          >
                            采用日期
                          </button>
                        )}
                      </div>
                    </div>
                  )}
                </div>

                {modal.mode === 'new-place' && (
                  <>
                    <div className="fp-field">
                      <span>标签（与 Plan 共用）</span>
                      <div className="fp-tag-picker">
                        {tags.map((tag) => {
                          const active = draftTagIds.includes(tag.id)
                          return (
                            <button
                              key={tag.id}
                              type="button"
                              className={`fp-tag-chip is-interactive ${active ? 'is-selected' : ''}`}
                              style={tagStyle(tag)}
                              onClick={() =>
                                setDraftTagIds((prev) => (active ? prev.filter((id) => id !== tag.id) : [...prev, tag.id]))
                              }
                            >
                              {tag.name}
                            </button>
                          )
                        })}
                        <div className="fp-tag-create">
                          <input
                            type="text"
                            placeholder="+ 新标签"
                            value={newTagInput}
                            onChange={(e) => setNewTagInput(e.target.value)}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter') {
                                e.preventDefault()
                                void handleQuickCreateTag('modal')
                              }
                            }}
                          />
                          {newTagInput.trim() && (
                            <button type="button" onClick={() => void handleQuickCreateTag('modal')}>添加</button>
                          )}
                        </div>
                      </div>
                    </div>

                    <label className="fp-field">
                      <span>常驻备注（可选）</span>
                      <input
                        type="text"
                        placeholder="留一句下次来时的提醒"
                        value={draftNote}
                        onChange={(e) => setDraftNote(e.target.value)}
                      />
                    </label>
                  </>
                )}
              </>
            )}
          </div>

          <footer className="fp-modal-footer">
            <button type="button" className="fp-secondary-btn" disabled={saving} onClick={() => setModal(null)}>
              取消
            </button>
            <button type="submit" className="fp-primary-btn" disabled={saving || photoUploading}>
              {saving ? '保存中…' : modal.mode === 'relocate' ? '保存位置' : modal.mode === 'edit-visit' ? '保存修改' : '保存打卡'}
            </button>
          </footer>
        </form>
      </div>
    )
  }

  // ─── 2. 足迹主界面（1120px 宽画布：地图 / 地点） ───
  const popoverSummary = popover ? projection.summaryByPlaceId.get(popover.placeId) ?? null : null
  const stageWidth = mapStageRef.current?.clientWidth ?? 1060
  const stageHeight = mapStageRef.current?.clientHeight ?? 540
  const popoverStyle: CSSProperties | undefined = popover
    ? {
      left: `${Math.max(16, Math.min(stageWidth - 296, popover.x + 14))}px`,
      top: `${Math.max(16, Math.min(stageHeight - 178, popover.y - 24))}px`,
    }
    : undefined
  const contextMenuStyle: CSSProperties | undefined = contextMenu
    ? {
      left: `${Math.max(12, Math.min(stageWidth - 224, contextMenu.x))}px`,
      top: `${Math.max(12, Math.min(stageHeight - 168, contextMenu.y))}px`,
    }
    : undefined

  return (
    <section className="fp-page" aria-label="足迹">
      <div className="fp-shell">
        <header className="fp-toolbar">
          <div className="fp-subtabs" role="tablist" aria-label="足迹视图">
            <button
              type="button"
              role="tab"
              aria-selected={subTab === 'map'}
              onClick={() => setSubTab('map')}
            >
              地图
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={subTab === 'places'}
              onClick={() => setSubTab('places')}
            >
              地点 <small>{projection.activePlaces.length}</small>
            </button>
          </div>

          <div className="fp-toolbar-right">
            <div className="fp-city-picker">
              <span className="fp-city-label">城市</span>
              <ChoicePicker
                value={cityId}
                onChange={setCityId}
                options={cityOptions}
                label="选择城市"
              />
            </div>
            <button
              type="button"
              className="fp-primary-btn"
              onClick={() => openNewPlaceModal(undefined, true)}
            >
              + 打卡
            </button>
          </div>
        </header>

        {(usedTags.length > 0 || subTab === 'places') && (
          <div className="fp-filters">
            {usedTags.length > 0 && (
              <div className="fp-filter-row" role="group" aria-label="按标签筛选">
                <button
                  type="button"
                  className={`fp-filter-chip ${selectedTagId === 'all' ? 'is-active' : ''}`}
                  onClick={() => setSelectedTagId('all')}
                >
                  全部
                </button>
                {usedTags.map((tag) => (
                  <button
                    key={tag.id}
                    type="button"
                    className={`fp-filter-chip is-colored ${selectedTagId === tag.id ? 'is-active' : ''}`}
                    style={tagStyle(tag)}
                    onClick={() => setSelectedTagId((prev) => (prev === tag.id ? 'all' : tag.id))}
                  >
                    {tag.name}
                  </button>
                ))}
              </div>
            )}

            {subTab === 'places' && (
              <div className="fp-filter-row" role="group" aria-label="按区域筛选">
                {areaOptions.map((area) => (
                  <button
                    key={area}
                    type="button"
                    className={`fp-area-chip ${selectedArea === area ? 'is-active' : ''}`}
                    onClick={() => setSelectedArea(area)}
                  >
                    {area === 'all' ? '全部区域' : area}
                  </button>
                ))}
              </div>
            )}
          </div>
        )}

        {loadError ? (
          <div className="fp-empty" role="alert">
            <p>{loadError}</p>
            <button type="button" className="fp-secondary-btn" onClick={() => void refresh()}>重试</button>
          </div>
        ) : !loaded ? (
          <div className="fp-empty">正在读取足迹…</div>
        ) : subTab === 'map' ? (
          <div className="fp-map-workspace">
            <div ref={mapStageRef} className="fp-map-card">
              {mapData ? (
                <FootprintMapCanvas
                  dataset={mapData}
                  mode="interactive"
                  scope={mapScope}
                  places={cityPins}
                  selectedPlaceId={popover?.placeId ?? null}
                  showPlaceLabels
                  showResetButton
                  onSelectPlace={(place, pos) => {
                    setContextMenu(null)
                    setPopover({ placeId: place.id, x: pos?.x ?? 200, y: pos?.y ?? 200 })
                  }}
                  onBackgroundClick={() => {
                    setPopover(null)
                    setContextMenu(null)
                  }}
                  onContextMenuAt={(info) => {
                    setPopover(null)
                    setContextMenu(info)
                  }}
                />
              ) : (
                <div className="fp-map-loading">正在加载苏州离线底图…</div>
              )}

              <div className="fp-scope-switch" role="group" aria-label="视野范围">
                <button
                  type="button"
                  className={mapScope === 'core' ? 'is-active' : ''}
                  onClick={() => { setMapScope('core'); setPopover(null) }}
                >
                  核心区
                </button>
                <button
                  type="button"
                  className={mapScope === 'full' ? 'is-active' : ''}
                  onClick={() => { setMapScope('full'); setPopover(null) }}
                >
                  全市区
                </button>
              </div>

              <div className="fp-map-hint" aria-hidden="true">
                右键地图任意位置新增或补卡 · 滚轮缩放
              </div>

              <div className="fp-map-legend" aria-label="点位图例">
                <span><i className="is-t1" />1 次</span>
                <span><i className="is-t2" />2–4 次</span>
                <span><i className="is-t3" />5 次+</span>
              </div>

              {popoverSummary && popoverStyle && (
                <div className="fp-pin-popover" style={popoverStyle} role="dialog" aria-label={popoverSummary.place.name}>
                  <div className="fp-popover-head">
                    <strong>{popoverSummary.place.name}</strong>
                    <button type="button" className="fp-popover-close" aria-label="关闭浮层" onClick={() => setPopover(null)}>
                      ×
                    </button>
                  </div>
                  <div className="fp-popover-meta">
                    {popoverSummary.place.tagIds.slice(0, 2).map((id) => {
                      const tag = tagById.get(id)
                      return tag ? (
                        <span key={id} className="fp-tag-chip" style={tagStyle(tag)}>
                          {tag.name}
                        </span>
                      ) : null
                    })}
                    <span>
                      来过 {popoverSummary.visitCount} 次
                      {popoverSummary.lastVisitDate ? ` · 最近 ${formatShortDate(popoverSummary.lastVisitDate)}` : ''}
                    </span>
                  </div>
                  {popoverSummary.firstVisitDate && (
                    <div className="fp-popover-first">首次 {formatDateCn(popoverSummary.firstVisitDate)}</div>
                  )}
                  <div className="fp-popover-body">
                    {popoverSummary.visits[0]?.text && (
                      <p className="fp-popover-quote">“{popoverSummary.visits[0].text}”</p>
                    )}
                    {popoverSummary.visits[0]?.photoIds[0] && (
                      <FootprintPhoto
                        id={popoverSummary.visits[0].photoIds[0]}
                        className="is-mini"
                        onOpen={setLightboxUrl}
                      />
                    )}
                  </div>
                  <div className="fp-popover-actions">
                    <button
                      type="button"
                      className="fp-popover-detail-btn"
                      onClick={() => openDetail(popoverSummary.place.id)}
                    >
                      查看详情 ›
                    </button>
                    <button
                      type="button"
                      className="fp-popover-checkin-btn"
                      onClick={() => openCheckinExistingModal(popoverSummary.place.id)}
                    >
                      打卡
                    </button>
                  </div>
                </div>
              )}

              {contextMenu && contextMenuStyle && (
                <div className="fp-context-menu" style={contextMenuStyle} role="menu" aria-label="地图位置菜单">
                  <div className="fp-context-coord">
                    {contextMenu.lat.toFixed(5)}, {contextMenu.lng.toFixed(5)}
                    {contextMenu.area ? ` · ${contextMenu.area}` : ''}
                  </div>
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => openNewPlaceModal({ lat: contextMenu.lat, lng: contextMenu.lng, area: contextMenu.area }, false)}
                  >
                    + 在这里新增地点
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      const nearby = findNearbyPlaces(contextMenu.lat, contextMenu.lng, projection.activePlaces)
                      if (nearby.candidates[0]) {
                        openCheckinExistingModal(nearby.candidates[0].place.id)
                      } else {
                        openNewPlaceModal({ lat: contextMenu.lat, lng: contextMenu.lng, area: contextMenu.area }, false)
                      }
                    }}
                  >
                    ⊙ 在这里补一次打卡
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      const text = `${contextMenu.lat.toFixed(6)}, ${contextMenu.lng.toFixed(6)}`
                      setContextMenu(null)
                      if (navigator.clipboard?.writeText) {
                        void navigator.clipboard.writeText(text).then(() => onMessage(`已复制坐标 ${text}`)).catch(() => onMessage(text))
                      } else {
                        onMessage(`坐标：${text}`)
                      }
                    }}
                  >
                    复制坐标
                  </button>
                </div>
              )}
            </div>

            {outsideCount > 0 && (
              <p className="fp-outside-hint">
                另有 {outsideCount} 处外地足迹不上图，
                <button type="button" className="fp-link-inline" onClick={() => setSubTab('places')}>
                  在「地点」里查看
                </button>
              </p>
            )}
          </div>
        ) : (
          <div className="fp-places-grid">
            {filteredSummaries.length === 0 ? (
              <div className="fp-empty">
                <p>{projection.activePlaces.length === 0 ? '还没有记录足迹地点' : '当前筛选下没有匹配的地点'}</p>
                {projection.activePlaces.length === 0 && (
                  <button type="button" className="fp-primary-btn" onClick={() => openNewPlaceModal(undefined, true)}>
                    记录第一个苏州地点
                  </button>
                )}
              </div>
            ) : (
              filteredSummaries.map((summary) => (
                <article
                  key={summary.place.id}
                  className="fp-place-card"
                  onClick={() => openDetail(summary.place.id)}
                >
                  <div className="fp-place-card-head">
                    <h3>{renderSearchHighlight(summary.place.name, query)}</h3>
                    <span className="fp-place-count">{summary.visitCount} 次</span>
                  </div>
                  <p className="fp-place-card-dates">
                    {summary.firstVisitDate ? `首次 ${formatShortDate(summary.firstVisitDate)}` : '尚未打卡'}
                    {summary.lastVisitDate && summary.visitCount > 1 ? ` · 最近 ${formatShortDate(summary.lastVisitDate)}` : ''}
                  </p>
                  {(summary.visits[0]?.text || summary.place.note) && (
                    <p className="fp-place-card-excerpt">
                      {renderSearchHighlight(summary.visits[0]?.text || summary.place.note || '', query)}
                    </p>
                  )}
                  <div className="fp-place-card-foot">
                    <div className="fp-tag-row">
                      {summary.place.tagIds.map((id) => {
                        const tag = tagById.get(id)
                        return tag ? (
                          <span key={id} className="fp-tag-chip" style={tagStyle(tag)}>
                            {tag.name}
                          </span>
                        ) : null
                      })}
                      <span className="fp-area-pill">
                        {summary.place.area || (summary.place.city === cityId ? '苏州' : '外地')}
                      </span>
                    </div>
                    <button
                      type="button"
                      className="fp-card-checkin-btn"
                      onClick={(e) => {
                        e.stopPropagation()
                        openCheckinExistingModal(summary.place.id)
                      }}
                    >
                      打卡
                    </button>
                  </div>
                </article>
              ))
            )}
          </div>
        )}
      </div>

      {renderModal()}
      {renderLightbox()}
    </section>
  )
}
