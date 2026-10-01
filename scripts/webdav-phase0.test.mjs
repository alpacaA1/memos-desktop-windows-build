// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'
import { runProbe, validateFolder } from './webdav-phase0.mjs'

function fakeDav({ corrupt = false, omitFile = false } = {}) {
  const files = new Map()
  const fetchImpl = vi.fn(async (url, options) => {
    const path = new URL(url).pathname
    if (options.method === 'MKCOL') return new Response(null, { status: path.split('/').filter(Boolean).at(-1).length > 32 ? 400 : 201 })
    if (options.method === 'PUT') {
      files.set(path, Buffer.from(options.body))
      return new Response(null, { status: 201 })
    }
    if (options.method === 'PROPFIND') {
      const paths = [...files.keys()].filter((name) => name.startsWith(path))
      const listed = omitFile ? paths.slice(0, 1) : paths
      return new Response(`<d:multistatus xmlns:d="DAV:">${listed.map((name) => `<d:response><d:href>${name}</d:href></d:response>`).join('')}</d:multistatus>`, { status: 207 })
    }
    const body = corrupt && path.endsWith('.bin') ? Buffer.from('corrupt') : files.get(path)
    return new Response(body, { status: body ? 200 : 404 })
  })
  return fetchImpl
}

const credentials = { username: 'test@example.invalid', password: 'fake-secret' }

describe('WebDAV phase 0 probe', () => {
  it('uploads isolated samples and verifies the same files from a second device without writes', async () => {
    const fetchImpl = fakeDav()
    const log = vi.fn()
    const result = await runProbe({ ...credentials, fetchImpl, log })
    expect(result.folder.length).toBeLessThan(32)
    expect(result.bytes).toBe(700 * 1024)
    const before = fetchImpl.mock.calls.length
    const restored = await runProbe({ ...credentials, fetchImpl, log, verifyFolder: result.folder })
    expect(restored.sha256).toBe(result.sha256)
    expect(fetchImpl.mock.calls.slice(before).every(([, options]) => ['GET', 'PROPFIND'].includes(options.method))).toBe(true)
    expect(fetchImpl.mock.calls.every(([url, options]) => url.startsWith('https://dav.jianguoyun.com/dav/') && options.redirect === 'manual')).toBe(true)
    expect(JSON.stringify(log.mock.calls)).not.toContain(credentials.password)
  })

  it('rejects corrupted downloads and incomplete listings', async () => {
    await expect(runProbe({ ...credentials, fetchImpl: fakeDav({ corrupt: true }), log: vi.fn() })).rejects.toThrow('校验不一致')
    await expect(runProbe({ ...credentials, fetchImpl: fakeDav({ omitFile: true }), log: vi.fn() })).rejects.toThrow('目录列表没有返回')
  })

  it('stops at rate limits without uploading or leaking response bodies', async () => {
    const fetchImpl = vi.fn(async () => new Response('private server detail', { status: 429, headers: { 'retry-after': '60' } }))
    await expect(runProbe({ ...credentials, fetchImpl, log: vi.fn() })).rejects.toThrow('60 秒后重试')
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })

  it('rejects directory traversal before requesting remote data', async () => {
    expect(() => validateFolder('../real-data')).toThrow('测试目录名称无效')
    const fetchImpl = vi.fn()
    await expect(runProbe({ ...credentials, verifyFolder: '../real-data', fetchImpl })).rejects.toThrow()
    expect(fetchImpl).not.toHaveBeenCalled()
  })
})
