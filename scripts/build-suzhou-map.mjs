#!/usr/bin/env node
/**
 * 构建苏州市区离线极简矢量底图（WGS-84，数据源：OpenStreetMap Overpass API）
 *
 * 输出：src/assets/maps/suzhou.json
 * 包含：
 * - 6 大市区板块（工业园区单列、姑苏区、虎丘区、吴中区、相城区、吴江区）
 * - 分级过滤后的主水系（金鸡湖、独墅湖、阳澄湖、石湖、太湖东岸、护城河、大运河等）
 * - 主要公园与古典园林绿地
 * - 核心区（姑苏古城 + 工业园区 + 虎丘狮山 + 近郊）精简主次干道
 */

import fs from 'node:fs/promises'
import path from 'node:path'
import zlib from 'node:zlib'

const OVERPASS_ENDPOINTS = [
  'https://overpass-api.de/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
]

const DISTRICTS = [
  { id: 'sip', name: '工业园区', relId: 7363894, labelPos: [120.735, 31.322] },
  { id: 'gusu', name: '姑苏区', relId: 4591876, labelPos: [120.619, 31.312] },
  { id: 'huqiu', name: '虎丘区', relId: 7598901, labelPos: [120.510, 31.320] },
  { id: 'xiangcheng', name: '相城区', relId: 4591881, labelPos: [120.642, 31.435] },
  { id: 'wuzhong', name: '吴中区', relId: 4591880, labelPos: [120.535, 31.215] },
  { id: 'wujiang', name: '吴江区', relId: 4591879, labelPos: [120.655, 31.055] },
]

// 核心区视野：姑苏古城 + 工业园区（金鸡湖/独墅湖）+ 虎丘狮山 + 吴中/相城近郊
const CORE_BBOX = [120.525, 31.235, 120.775, 31.375] // [minLng, minLat, maxLng, maxLat]
// 市区水系裁剪范围（避免太湖向西延伸到无锡湖州）
const URBAN_CLIP_BBOX = [120.22, 30.76, 120.92, 31.56]

function round(value, digits = 5) {
  const factor = 10 ** digits
  return Math.round(value * factor) / factor
}

function sqSegDist(p, a, b) {
  let x = a[0]
  let y = a[1]
  let dx = b[0] - x
  let dy = b[1] - y
  if (dx !== 0 || dy !== 0) {
    const t = ((p[0] - x) * dx + (p[1] - y) * dy) / (dx * dx + dy * dy)
    if (t > 1) {
      x = b[0]
      y = b[1]
    } else if (t > 0) {
      x += dx * t
      y += dy * t
    }
  }
  dx = p[0] - x
  dy = p[1] - y
  return dx * dx + dy * dy
}

function simplifyDP(points, tolerance) {
  if (points.length <= 2) return points
  const sqTol = tolerance * tolerance
  const keep = new Uint8Array(points.length)
  keep[0] = 1
  keep[points.length - 1] = 1
  const stack = [[0, points.length - 1]]
  while (stack.length) {
    const [first, last] = stack.pop()
    let maxDist = 0
    let index = -1
    for (let i = first + 1; i < last; i += 1) {
      const dist = sqSegDist(points[i], points[first], points[last])
      if (dist > maxDist) {
        maxDist = dist
        index = i
      }
    }
    if (maxDist > sqTol && index !== -1) {
      keep[index] = 1
      stack.push([first, index], [index, last])
    }
  }
  const out = []
  for (let i = 0; i < points.length; i += 1) {
    if (keep[i]) out.push(points[i])
  }
  return out
}

function ringAreaDeg2(ring) {
  let area = 0
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i, i += 1) {
    area += (ring[j][0] + ring[i][0]) * (ring[j][1] - ring[i][1])
  }
  return Math.abs(area) * 0.5
}

function coordKey(pt) {
  return `${Math.round(pt[0] * 1e5)},${Math.round(pt[1] * 1e5)}`
}

/** 将 relation 的多条 outer way 拼接成闭合环 */
function stitchWays(segments) {
  const remaining = segments
    .filter((seg) => seg.length >= 2)
    .map((seg) => seg.slice())
  const rings = []

  while (remaining.length) {
    let current = remaining.shift()
    let changed = true
    while (changed) {
      changed = false
      const head = coordKey(current[0])
      const tail = coordKey(current[current.length - 1])
      if (current.length >= 4 && head === tail) break

      for (let i = 0; i < remaining.length; i += 1) {
        const seg = remaining[i]
        const sHead = coordKey(seg[0])
        const sTail = coordKey(seg[seg.length - 1])
        if (tail === sHead) {
          current = current.concat(seg.slice(1))
          remaining.splice(i, 1)
          changed = true
          break
        }
        if (tail === sTail) {
          current = current.concat(seg.slice(0, -1).reverse())
          remaining.splice(i, 1)
          changed = true
          break
        }
        if (head === sTail) {
          current = seg.slice(0, -1).concat(current)
          remaining.splice(i, 1)
          changed = true
          break
        }
        if (head === sHead) {
          current = seg.slice(1).reverse().concat(current)
          remaining.splice(i, 1)
          changed = true
          break
        }
      }
    }
    if (current.length >= 4) {
      if (coordKey(current[0]) !== coordKey(current[current.length - 1])) {
        current.push(current[0])
      }
      rings.push(current)
    }
  }
  return rings
}

function clipRingToBBox(ring, bbox) {
  const [minX, minY, maxX, maxY] = bbox
  const clipEdge = (pts, inside, intersect) => {
    if (!pts.length) return []
    const out = []
    let prev = pts[pts.length - 1]
    let prevIn = inside(prev)
    for (const curr of pts) {
      const currIn = inside(curr)
      if (currIn) {
        if (!prevIn) out.push(intersect(prev, curr))
        out.push(curr)
      } else if (prevIn) {
        out.push(intersect(prev, curr))
      }
      prev = curr
      prevIn = currIn
    }
    return out
  }
  let pts = ring.slice(0, -1)
  pts = clipEdge(pts, (p) => p[0] >= minX, (a, b) => [minX, a[1] + ((b[1] - a[1]) * (minX - a[0])) / (b[0] - a[0])])
  pts = clipEdge(pts, (p) => p[0] <= maxX, (a, b) => [maxX, a[1] + ((b[1] - a[1]) * (maxX - a[0])) / (b[0] - a[0])])
  pts = clipEdge(pts, (p) => p[1] >= minY, (a, b) => [a[0] + ((b[0] - a[0]) * (minY - a[1])) / (b[1] - a[1]), minY])
  pts = clipEdge(pts, (p) => p[1] <= maxY, (a, b) => [a[0] + ((b[0] - a[0]) * (maxY - a[1])) / (b[1] - a[1]), maxY])
  if (pts.length < 3) return null
  pts.push(pts[0])
  return pts
}

async function queryOverpass(query, label) {
  let lastError = null
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const endpoint = OVERPASS_ENDPOINTS[attempt % OVERPASS_ENDPOINTS.length]
    try {
      console.log(`[overpass] fetching ${label} (attempt ${attempt + 1})...`)
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'User-Agent': 'memos-footprint-map-builder/1.0',
        },
        body: 'data=' + encodeURIComponent(query),
      })
      if (!res.ok) {
        throw new Error(`HTTP ${res.status} ${res.statusText}`)
      }
      const text = await res.text()
      const data = JSON.parse(text)
      console.log(`[overpass] ${label}: ${data.elements?.length ?? 0} elements`)
      return data.elements || []
    } catch (err) {
      lastError = err
      console.warn(`[overpass] ${label} failed:`, err.message)
      await new Promise((r) => setTimeout(r, 2500 * (attempt + 1)))
    }
  }
  throw lastError
}

function extractRelationOuterRings(el) {
  const outerWays = (el.members || [])
    .filter((m) => m.type === 'way' && m.geometry && (m.role === 'outer' || m.role === ''))
    .map((m) => m.geometry.map((pt) => [pt.lon, pt.lat]))
  return stitchWays(outerWays)
}

function finalizeRing(ring, tolerance, digits = 5) {
  const simplified = simplifyDP(ring, tolerance).map(([lon, lat]) => [round(lon, digits), round(lat, digits)])
  if (simplified.length < 4) return null
  const first = simplified[0]
  const last = simplified[simplified.length - 1]
  if (first[0] !== last[0] || first[1] !== last[1]) {
    simplified.push([first[0], first[1]])
  }
  return simplified
}

async function main() {
  // 1. 6 大市区板块边界
  const relIds = DISTRICTS.map((d) => d.relId).join(',')
  const districtElements = await queryOverpass(
    `[out:json][timeout:60];relation(id:${relIds});out geom;`,
    'districts',
  )
  const byId = new Map(districtElements.map((e) => [e.id, e]))
  const districts = []
  let minLng = Infinity
  let minLat = Infinity
  let maxLng = -Infinity
  let maxLat = -Infinity

  for (const spec of DISTRICTS) {
    const el = byId.get(spec.relId)
    if (!el) throw new Error(`Missing district relation ${spec.name} (${spec.relId})`)
    const rawRings = extractRelationOuterRings(el)
    const polygons = rawRings
      .filter((ring) => ringAreaDeg2(ring) > 0.0001)
      .map((ring) => finalizeRing(ring, 0.0007, 4))
      .filter(Boolean)
    for (const poly of polygons) {
      for (const [lon, lat] of poly) {
        if (lon < minLng) minLng = lon
        if (lat < minLat) minLat = lat
        if (lon > maxLng) maxLng = lon
        if (lat > maxLat) maxLat = lat
      }
    }
    districts.push({
      id: spec.id,
      name: spec.name,
      labelPos: spec.labelPos,
      polygons,
    })
  }

  // 2. 主水系（湖泊 + 护城河 + 运河/主要河道）
  const [uMinLng, uMinLat, uMaxLng, uMaxLat] = URBAN_CLIP_BBOX
  const waterElements = await queryOverpass(
    `[out:json][timeout:60];
    (
      relation["natural"="water"]["name"~"太湖|金鸡湖|独墅湖|阳澄湖|石湖|青剑湖|东沙湖|沙湖|漕湖|盛泽湖|尹山湖|元荡|汾湖|同里湖|白蚬湖|澄湖|东太湖|护城河"](${uMinLat},${uMinLng},${uMaxLat},${uMaxLng});
      way["natural"="water"]["name"~"金鸡湖|独墅湖|阳澄湖|石湖|青剑湖|东沙湖|沙湖|漕湖|盛泽湖|尹山湖|同里湖|护城河"](${uMinLat},${uMinLng},${uMaxLat},${uMaxLng});
      way["waterway"~"^(river|canal)$"]["name"~"护城河|运河|娄江|胥江|元和塘|吴淞江|太浦河|斜塘河|外城河|山塘河|上塘河|平江河"](${uMinLat},${uMinLng},${uMaxLat},${uMaxLng});
    );
    out geom;`,
    'waterways',
  )

  const waterPolygons = []
  const waterLines = []
  for (const el of waterElements) {
    const name = el.tags?.name
    if (el.type === 'relation') {
      const rings = extractRelationOuterRings(el)
        .map((ring) => clipRingToBBox(ring, URBAN_CLIP_BBOX))
        .filter(Boolean)
        .filter((ring) => ringAreaDeg2(ring) > 0.000015)
        .map((ring) => finalizeRing(ring, 0.0005, 4))
        .filter(Boolean)
      if (rings.length) waterPolygons.push({ ...(name ? { name } : {}), rings })
    } else if (el.type === 'way' && el.geometry?.length >= 2) {
      const coords = el.geometry.map((pt) => [pt.lon, pt.lat])
      if (el.tags?.natural === 'water' && coords.length >= 4 && coordKey(coords[0]) === coordKey(coords[coords.length - 1])) {
        const clipped = clipRingToBBox(coords, URBAN_CLIP_BBOX)
        if (clipped && ringAreaDeg2(clipped) > 0.00001) {
          const ring = finalizeRing(clipped, 0.00035, 4)
          if (ring) waterPolygons.push({ ...(name ? { name } : {}), rings: [ring] })
        }
      } else {
        const line = simplifyDP(coords, 0.00025).map(([lon, lat]) => [round(lon, 4), round(lat, 4)])
        if (line.length >= 2) waterLines.push({ ...(name ? { name } : {}), coords: line })
      }
    }
  }

  // 3. 主要公园与古典园林绿地（核心区）
  const [cMinLng, cMinLat, cMaxLng, cMaxLat] = CORE_BBOX
  const parkElements = await queryOverpass(
    `[out:json][timeout:60];
    (
      way["leisure"~"^(park|garden)$"](${cMinLat},${cMinLng},${cMaxLat},${cMaxLng});
      relation["leisure"~"^(park|garden)$"](${cMinLat},${cMinLng},${cMaxLat},${cMaxLng});
    );
    out geom;`,
    'parks',
  )

  const famousGardenPattern = /拙政园|留园|狮子林|网师园|沧浪亭|耦园|艺圃|环秀山庄|虎丘|桂花公园|桐泾公园|东园|白鹭园|中央公园|上方山|石湖|沙湖|东沙湖|阳澄湖半岛|桃花岛/
  const parks = []
  for (const el of parkElements) {
    const name = el.tags?.name
    const isFamous = Boolean(name && famousGardenPattern.test(name))
    const minArea = isFamous ? 0.0000008 : 0.000006 // 普通公园 > ~6万㎡，名园放宽保留
    let rings = []
    if (el.type === 'relation') {
      rings = extractRelationOuterRings(el)
    } else if (el.type === 'way' && el.geometry?.length >= 4) {
      const coords = el.geometry.map((pt) => [pt.lon, pt.lat])
      if (coordKey(coords[0]) === coordKey(coords[coords.length - 1])) {
        rings = [coords]
      }
    }
    const kept = rings
      .filter((ring) => ringAreaDeg2(ring) >= minArea)
      .map((ring) => finalizeRing(ring, 0.00022, 4))
      .filter(Boolean)
    if (kept.length) {
      parks.push({ ...(name ? { name } : {}), rings: kept })
    }
  }

  // 4. 核心区精简主次干道（只留主路和次路，控制包体）
  const roadElements = await queryOverpass(
    `[out:json][timeout:60];
    (
      way["highway"~"^(motorway|trunk|primary|secondary)$"](${cMinLat},${cMinLng},${cMaxLat},${cMaxLng});
    );
    out geom;`,
    'core-roads',
  )

  const roads = []
  for (const el of roadElements) {
    if (el.type !== 'way' || !el.geometry || el.geometry.length < 2) continue
    const hw = el.tags?.highway
    const tier = hw === 'secondary' ? 2 : 1
    const coords = simplifyDP(
      el.geometry.map((pt) => [pt.lon, pt.lat]),
      tier === 1 ? 0.00022 : 0.00028,
    ).map(([lon, lat]) => [round(lon, 4), round(lat, 4)])
    if (coords.length < 2) continue
    const name = el.tags?.name
    roads.push({
      tier,
      ...(name ? { name } : {}),
      coords,
    })
  }

  const centerLat = round((minLat + maxLat) / 2, 4)
  const centerLng = round((minLng + maxLng) / 2, 4)
  const dataset = {
    id: 'suzhou',
    name: '苏州',
    attribution: '© OpenStreetMap',
    center: [centerLng, centerLat],
    cosLat: round(Math.cos((centerLat * Math.PI) / 180), 6),
    bounds: {
      full: [round(minLng, 4), round(minLat, 4), round(maxLng, 4), round(maxLat, 4)],
      core: CORE_BBOX,
    },
    districts,
    waterPolygons,
    waterLines,
    parks,
    roads,
  }

  const outPath = path.resolve(process.cwd(), 'src/assets/maps/suzhou.json')
  await fs.mkdir(path.dirname(outPath), { recursive: true })
  const jsonText = JSON.stringify(dataset)
  await fs.writeFile(outPath, jsonText, 'utf8')
  const gzipped = zlib.gzipSync(jsonText)

  console.log('\n=== Suzhou Offline Map Built ===')
  console.log(`Output: ${outPath}`)
  console.log(`Districts: ${districts.length} (${districts.map((d) => `${d.name}:${d.polygons.length}`).join(', ')})`)
  console.log(`Water polygons: ${waterPolygons.length}, Water lines: ${waterLines.length}`)
  console.log(`Parks/Gardens: ${parks.length}`)
  console.log(`Core roads: ${roads.length} (tier1=${roads.filter((r) => r.tier === 1).length}, tier2=${roads.filter((r) => r.tier === 2).length})`)
  console.log(`Raw JSON size: ${(jsonText.length / 1024).toFixed(1)} KB`)
  console.log(`Gzipped size:  ${(gzipped.length / 1024).toFixed(1)} KB`)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
