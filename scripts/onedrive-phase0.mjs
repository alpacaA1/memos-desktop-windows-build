#!/usr/bin/env node
// OneDrive AppFolder compatibility probe. Only creates uniquely named test files.
import { createHash, randomBytes } from 'node:crypto'
import { createServer } from 'node:http'

const GRAPH = 'https://graph.microsoft.com/v1.0'
const AUTHORITY = 'https://login.microsoftonline.com/consumers/oauth2/v2.0'
const SCOPE = 'Files.ReadWrite.AppFolder'
const CALLBACK_PATH = '/onedrive-phase0'
const CHUNK_SIZE = 320 * 1024

function usage() {
  console.log('用法: node scripts/onedrive-phase0.mjs --client-id <Microsoft 应用 ID>')
  console.log('先在应用注册的“移动和桌面应用程序”中添加 http://localhost/onedrive-phase0。')
  console.log('本工具只申请 Files.ReadWrite.AppFolder，令牌仅保存在本进程内。')
}

const clientIdIndex = process.argv.indexOf('--client-id')
const clientId = clientIdIndex >= 0 ? process.argv[clientIdIndex + 1] : undefined
if (process.argv.includes('--help') || process.argv.includes('-h')) {
  usage()
  process.exit(0)
}
if (!clientId || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(clientId)) {
  usage()
  process.exit(2)
}

function base64url(bytes) {
  return Buffer.from(bytes).toString('base64url')
}

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

function assertGraphUrl(url) {
  const parsed = new URL(url, GRAPH)
  if (parsed.origin !== 'https://graph.microsoft.com' || !parsed.pathname.startsWith('/v1.0/')) {
    throw new Error('Graph 返回了非预期的分页地址')
  }
  return parsed.href
}

async function request(url, token, options = {}) {
  const response = await fetch(assertGraphUrl(url), {
    ...options,
    headers: { Authorization: `Bearer ${token}`, ...options.headers },
    signal: AbortSignal.timeout(30000),
  })
  if (!response.ok) {
    let errorCode = 'unknown'
    try { errorCode = (await response.json()).error?.code || errorCode } catch { /* ignore */ }
    throw new Error(`Graph HTTP ${response.status}: ${errorCode}`)
  }
  return response
}

async function graphJson(url, token, options) {
  return (await request(url, token, options)).json()
}

async function authorize() {
  const verifier = base64url(randomBytes(32))
  const challenge = base64url(createHash('sha256').update(verifier).digest())
  const state = base64url(randomBytes(24))
  let resolveCode
  let rejectCode
  const codePromise = new Promise((resolve, reject) => {
    resolveCode = resolve
    rejectCode = reject
  })
  const server = createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://localhost')
    if (url.pathname !== CALLBACK_PATH || url.searchParams.get('state') !== state) {
      res.writeHead(400).end('Invalid callback')
      return
    }
    const error = url.searchParams.get('error')
    const code = url.searchParams.get('code')
    res.writeHead(error || !code ? 400 : 200, { 'Content-Type': 'text/plain; charset=utf-8' })
      .end(error || !code ? '授权失败，请查看终端。' : '授权完成，可以关闭此页面。')
    if (error || !code) rejectCode(new Error(`授权失败: ${error || '缺少授权码'}`))
    else resolveCode(code)
  })

  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, 'localhost', resolve)
  })
  const redirectUri = `http://localhost:${server.address().port}${CALLBACK_PATH}`
  const authUrl = new URL(`${AUTHORITY}/authorize`)
  authUrl.search = new URLSearchParams({
    client_id: clientId,
    response_type: 'code',
    redirect_uri: redirectUri,
    response_mode: 'query',
    scope: SCOPE,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    state,
  }).toString()
  console.log('\n请在浏览器打开以下地址并登录个人微软账号：\n' + authUrl.href + '\n')

  let timeout
  try {
    const code = await Promise.race([
      codePromise,
      new Promise((_, reject) => {
        timeout = setTimeout(() => reject(new Error('等待授权超时（5 分钟）')), 300000)
      }),
    ])
    const response = await fetch(`${AUTHORITY}/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: clientId,
        grant_type: 'authorization_code',
        code,
        redirect_uri: redirectUri,
        code_verifier: verifier,
        scope: SCOPE,
      }),
      signal: AbortSignal.timeout(30000),
    })
    if (!response.ok) throw new Error(`令牌交换失败（HTTP ${response.status}）`)
    const token = (await response.json()).access_token
    if (!token) throw new Error('授权响应中没有访问令牌')
    return token
  } finally {
    clearTimeout(timeout)
    server.close()
  }
}

async function readDelta(url, token) {
  const items = []
  let next = url
  for (let page = 0; page < 100; page++) {
    const result = await graphJson(next, token)
    items.push(...(result.value || []))
    if (result['@odata.deltaLink']) return { items, deltaLink: result['@odata.deltaLink'] }
    if (!result['@odata.nextLink']) throw new Error('增量响应缺少 nextLink / deltaLink')
    next = result['@odata.nextLink']
  }
  throw new Error('增量查询超过 100 页，测试中止')
}

async function createUploadSession(url, token, etag) {
  const response = await request(url, token, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(etag ? { 'If-Match': etag } : {}),
    },
    body: JSON.stringify({ item: { '@microsoft.graph.conflictBehavior': 'replace' } }),
  })
  const uploadUrl = (await response.json()).uploadUrl
  if (!uploadUrl || new URL(uploadUrl).protocol !== 'https:') {
    throw new Error('上传会话地址无效')
  }
  return uploadUrl
}

async function uploadChunks(uploadUrl, bytes) {
  let item
  for (let start = 0; start < bytes.length; start += CHUNK_SIZE) {
    const end = Math.min(start + CHUNK_SIZE, bytes.length)
    const response = await fetch(uploadUrl, {
      method: 'PUT',
      headers: {
        'Content-Length': String(end - start),
        'Content-Range': `bytes ${start}-${end - 1}/${bytes.length}`,
      },
      body: bytes.subarray(start, end),
      signal: AbortSignal.timeout(60000),
    })
    if (![200, 201, 202].includes(response.status)) {
      throw new Error(`分片上传失败（HTTP ${response.status}）`)
    }
    if (response.status !== 202) item = await response.json()
  }
  if (!item?.id) throw new Error('分片上传未返回文件 ID')
  return item
}

async function run() {
  const token = await authorize()
  console.log('✓ 个人账号授权成功')
  const appRoot = await graphJson(`${GRAPH}/me/drive/special/approot`, token)
  if (!appRoot.id || !appRoot.folder) throw new Error('无法取得应用目录')
  console.log('✓ 仅用 AppFolder 权限访问应用目录')

  const folderName = `memos-phase0-${Date.now()}-${randomBytes(3).toString('hex')}`
  const folder = await graphJson(`${GRAPH}/me/drive/items/${encodeURIComponent(appRoot.id)}/children`, token, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: folderName, folder: {}, '@microsoft.graph.conflictBehavior': 'fail' }),
  })
  if (!folder.id) throw new Error('测试目录缺少 ID')
  console.log(`✓ 创建隔离测试目录 Apps/<应用名>/${folderName}`)

  const firstDelta = await readDelta(`${GRAPH}/me/drive/items/${encodeURIComponent(folder.id)}/delta`, token)
  console.log('✓ 应用目录内增量查询可用')

  const filename = 'record-probe.json'
  const text = Buffer.from(JSON.stringify({ probe: 'memos-phase0', at: new Date().toISOString() }))
  const record = await graphJson(`${GRAPH}/me/drive/items/${encodeURIComponent(folder.id)}:/${filename}:/content`, token, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: text,
  })
  if (!record.id || !record.eTag) throw new Error('测试记录缺少 ID 或 ETag')
  const changed = await readDelta(firstDelta.deltaLink, token)
  if (!changed.items.some((item) => item.id === record.id)) throw new Error('增量查询没有返回新建的测试记录')
  console.log('✓ 写入记录后可通过增量游标获取变更')

  const existingSession = `${GRAPH}/me/drive/items/${encodeURIComponent(record.id)}/createUploadSession`
  let rejectedStaleTag = false
  try {
    await createUploadSession(existingSession, token, '"memos-intentionally-stale"')
  } catch (error) {
    if (error.message.includes('HTTP 412')) rejectedStaleTag = true
    else throw error
  }
  if (!rejectedStaleTag) throw new Error('错误 ETag 未被 412 拒绝，不能安全处理冲突')
  console.log('✓ 错误 ETag 被拒绝（HTTP 412）')

  const replacement = Buffer.from(JSON.stringify({ probe: 'memos-phase0-updated' }))
  const updateUrl = await createUploadSession(existingSession, token, record.eTag)
  await uploadChunks(updateUrl, replacement)
  const downloadedRecord = await request(`${GRAPH}/me/drive/items/${encodeURIComponent(record.id)}/content`, token)
  if (sha256(Buffer.from(await downloadedRecord.arrayBuffer())) !== sha256(replacement)) {
    throw new Error('条件更新后的内容校验失败')
  }
  console.log('✓ 正确 ETag 可更新，下载内容一致')

  const binary = randomBytes(700 * 1024)
  const binaryName = 'photo-probe.bin'
  const binarySession = await createUploadSession(
    `${GRAPH}/me/drive/items/${encodeURIComponent(folder.id)}:/${binaryName}:/createUploadSession`,
    token,
  )
  const photo = await uploadChunks(binarySession, binary)
  const downloadedPhoto = await request(`${GRAPH}/me/drive/items/${encodeURIComponent(photo.id)}/content`, token)
  if (sha256(Buffer.from(await downloadedPhoto.arrayBuffer())) !== sha256(binary)) {
    throw new Error('分片上传后的二进制内容校验失败')
  }
  console.log('✓ 二进制分片上传与下载逐字节一致')
  console.log('\n阶段 0 当前设备验证通过。测试目录已保留，未上传真实记录。')
}

run().catch((error) => {
  console.error(`\n阶段 0 验证未通过：${error.message}`)
  process.exitCode = 1
})
