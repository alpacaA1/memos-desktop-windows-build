import { createHash } from 'node:crypto'
import { execFileSync, spawnSync } from 'node:child_process'

const releaseRepository = 'alpacaA1/memos-desktop-windows-build'
const pagesRepository = 'alpacaA1/alpacaA1.github.io'
const versionPath = `repos/${pagesRepository}/contents/memos-desktop/windows.json`
const latestReleasePath = `repos/${releaseRepository}/releases/latest`

function github(...args) {
  return execFileSync('gh', ['api', ...args], { timeout: 90_000, maxBuffer: 32 * 1024 * 1024 })
}

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

function readPublishedVersion() {
  const result = spawnSync('gh', ['api', versionPath], { encoding: 'utf8', timeout: 15_000 })
  if (result.error) throw result.error
  if (result.status === 0) return JSON.parse(result.stdout)
  if (result.stderr.includes('(HTTP 404)')) return null
  throw new Error(result.stderr.trim() || '读取公开版本文件失败')
}

const release = JSON.parse(github(latestReleasePath))
if (!/^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/.test(release.tag_name) || release.draft || release.prerelease) {
  throw new Error('未找到 Windows 正式版')
}
const version = release.tag_name.slice(1)
const installerName = `memos-desktop_${version}_x64-setup.exe`
const installer = release.assets.find((asset) => asset.name === installerName && asset.state === 'uploaded')
const checksum = release.assets.find((asset) => asset.name === `${installerName}.sha256` && asset.state === 'uploaded')
if (!installer || !checksum) throw new Error(`正式版 ${release.tag_name} 缺少安装包或校验文件`)

const download = (asset) => github('-H', 'Accept: application/octet-stream', `repos/${releaseRepository}/releases/assets/${asset.id}`)
const installerBytes = download(installer)
const checksumBytes = download(checksum)
const digest = sha256(installerBytes)
const expected = checksumBytes.toString('utf8').trim().split(/\s+/, 1)[0]
if (digest !== expected || installer.digest !== `sha256:${digest}` || checksum.digest !== `sha256:${sha256(checksumBytes)}`) {
  throw new Error(`正式版 ${release.tag_name} 安装包校验失败`)
}

const current = readPublishedVersion()
const notes = typeof release.body === 'string' ? release.body.trim() : ''
const payload = {
  version,
  sha256: digest,
  size: installerBytes.length,
  ...(notes ? { notes } : {}),
}
const content = Buffer.from(`${JSON.stringify(payload, null, 2)}\n`)
if (current && Buffer.from(current.content, 'base64').equals(content)) {
  console.log(`已验证安装包，公开版本信息已是 ${version}`)
} else {
  if (JSON.parse(github(latestReleasePath)).id !== release.id) throw new Error('校验期间正式版已变化，请重新执行')
  execFileSync('gh', ['api', '--method', 'PUT', versionPath, '--input', '-'], {
    input: JSON.stringify({
      message: `Publish Memos Desktop Windows version ${version}`,
      content: content.toString('base64'),
      ...(current ? { sha: current.sha } : {}),
    }),
    timeout: 30_000,
  })
  console.log(`已发布 Windows 版本号 ${version}`)
}
