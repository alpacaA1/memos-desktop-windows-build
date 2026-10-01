#!/usr/bin/env node
import { createHash, randomBytes } from 'node:crypto'
import { createInterface } from 'node:readline/promises'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const BASE = 'https://dav.jianguoyun.com/dav/'
const RECORD = 'record-probe.json'
const BINARY = 'photo-probe.bin'
const SAMPLE_SIZE = 700 * 1024
const PROPFIND = '<?xml version="1.0"?><d:propfind xmlns:d="DAV:"><d:prop><d:resourcetype/><d:getetag/></d:prop></d:propfind>'
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex')

export function validateFolder(folder) {
  if (!/^memos-test-[0-9a-f]{12}$/.test(folder)) {
    throw new Error('测试目录名称无效，请使用此前输出的 memos-test-… 名称')
  }
  return folder
}

function httpError(response) {
  const messages = {
    401: '账号或应用密码不正确',
    403: '账号没有访问权限，或服务拒绝了请求',
    429: '请求过于频繁，稍后再试',
    507: '云端空间或流量不足，请查看坚果云账户信息',
  }
  const retry = response.headers.get('retry-after')
  return new Error(`WebDAV HTTP ${response.status}：${messages[response.status] || '接口验证失败'}${retry && /^\d+$/.test(retry) ? `，建议 ${retry} 秒后重试` : ''}`)
}

function listedPaths(xml) {
  return [...xml.matchAll(/<(?:[\w.-]+:)?href\b[^>]*>([\s\S]*?)<\/(?:[\w.-]+:)?href>/g)].map((match) => {
    const href = match[1].trim().replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    return new URL(href, BASE).pathname
  })
}

/** Only generated test data is uploaded. Credentials and remote response bodies are never logged. */
export async function runProbe({ username, password, verifyFolder, fetchImpl = fetch, log = console.log }) {
  if (!username?.trim() || username.includes(':') || !password) throw new Error('请输入账号和应用密码')
  // Nutstore limits the name of a top-level WebDAV sync folder.
  const folder = validateFolder(verifyFolder || `memos-test-${randomBytes(6).toString('hex')}`)
  const authorization = `Basic ${Buffer.from(`${username.trim()}:${password}`).toString('base64')}`
  const request = async (path, method, statuses, body, headers = {}) => {
    const response = await fetchImpl(new URL(path, BASE).href, {
      method,
      headers: { Authorization: authorization, ...headers },
      body,
      redirect: 'manual',
      signal: AbortSignal.timeout(30000),
    })
    if (!statuses.includes(response.status)) throw httpError(response)
    return response
  }
  const list = async (path, depth) => (await request(path, 'PROPFIND', [207], PROPFIND, {
    Depth: String(depth), 'Content-Type': 'application/xml; charset=utf-8',
  })).text()

  await list('', 0)
  log('✓ 账号认证通过')

  if (!verifyFolder) {
    try {
      await request(`${folder}/`, 'MKCOL', [201])
    } catch (error) {
      if (error.message.includes('HTTP 400')) {
        throw new Error('创建测试目录返回 HTTP 400；已使用短目录名，可能需要先在坚果云网页建立顶层同步文件夹')
      }
      throw error
    }
    log(`✓ 测试目录：${folder}`)
    const binary = randomBytes(SAMPLE_SIZE)
    await request(`${folder}/${BINARY}`, 'PUT', [201, 204], binary, { 'Content-Type': 'application/octet-stream' })
    const record = {
      format: 'memos-webdav-probe-v1', folder,
      createdAt: new Date().toISOString(), platform: process.platform,
      sample: { name: BINARY, size: binary.length, sha256: digest(binary) },
    }
    await request(`${folder}/${RECORD}`, 'PUT', [201, 204], JSON.stringify(record), { 'Content-Type': 'application/json' })
    log('✓ 已上传测试记录和 700 KiB 二进制样本')
  }

  const paths = listedPaths(await list(`${folder}/`, 1))
  for (const name of [RECORD, BINARY]) {
    if (!paths.includes(new URL(`${folder}/${name}`, BASE).pathname)) throw new Error(`目录列表没有返回测试文件 ${name}`)
  }
  log('✓ 目录列表完整返回两个测试文件')

  const record = await (await request(`${folder}/${RECORD}`, 'GET', [200])).json()
  if (record.format !== 'memos-webdav-probe-v1' || record.folder !== folder ||
      record.sample?.name !== BINARY || record.sample.size !== SAMPLE_SIZE ||
      !/^[0-9a-f]{64}$/.test(record.sample.sha256)) {
    throw new Error('测试记录的格式或校验信息不正确')
  }
  const bytes = Buffer.from(await (await request(`${folder}/${BINARY}`, 'GET', [200])).arrayBuffer())
  if (bytes.length !== SAMPLE_SIZE || digest(bytes) !== record.sample.sha256) {
    throw new Error('下载内容的大小或 SHA-256 校验不一致')
  }
  log('✓ 下载记录可解析，二进制样本 SHA-256 一致')
  log(`当前设备基础验证通过。另一台电脑可运行：node scripts/webdav-phase0.mjs --verify ${folder}`)
  log('测试目录已保留；尚未验证正式同步、离线冲突或现有照片迁移。')
  return { folder, sourcePlatform: record.platform, bytes: bytes.length, sha256: record.sample.sha256 }
}

function readPassword() {
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error('请在本机交互式终端运行，以隐藏密码输入')
  process.stdout.write('坚果云应用密码（输入不显示）：')
  return new Promise((resolvePassword, reject) => {
    let password = ''
    const wasRaw = process.stdin.isRaw
    const finish = (error) => {
      process.stdin.off('data', onData)
      process.stdin.setRawMode(Boolean(wasRaw))
      process.stdin.pause()
      process.stdout.write('\n')
      if (error) reject(error)
      else resolvePassword(password)
      password = ''
    }
    const onData = (data) => {
      for (const char of data.toString('utf8')) {
        if (char === '\r' || char === '\n') { finish(); return }
        if (char === '\u0003' || char === '\u0004') { finish(new Error('输入已取消')); return }
        if (char === '\u007f' || char === '\b') password = password.slice(0, -1)
        else if (char >= ' ') password += char
      }
    }
    process.stdin.setRawMode(true)
    process.stdin.on('data', onData)
    process.stdin.resume()
  })
}

async function main() {
  const args = process.argv.slice(2)
  if (args.includes('--help') || args.includes('-h')) {
    console.log('用法：node scripts/webdav-phase0.mjs [--verify <此前生成的测试目录名>]')
    console.log('需要 Node.js 18+。在本机终端输入账号及应用密码，密码不会显示或保存。')
    console.log('默认创建独立测试目录；--verify 只下载校验该目录。测试数据约 700 KiB。')
    return
  }
  if (args.length && (args.length !== 2 || args[0] !== '--verify')) throw new Error('参数无效，使用 --help 查看用法')
  const verifyFolder = args.length ? validateFolder(args[1]) : undefined
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error('请在本机交互式终端运行')
  const reader = createInterface({ input: process.stdin, output: process.stdout })
  let username
  try { username = await reader.question('坚果云账号（邮箱）：') } finally { reader.close() }
  let password = await readPassword()
  try { await runProbe({ username, password, verifyFolder }) } finally { password = '' }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(`验证未完成：${error.message}`)
    process.exitCode = 1
  })
}
