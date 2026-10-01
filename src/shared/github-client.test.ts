import { describe, it, expect, vi, beforeEach } from 'vitest'
import { GitHubClient, GitHubAuthError } from './github-client'

// Mock global fetch
const mockFetch = vi.fn()
vi.stubGlobal('fetch', mockFetch)

describe('GitHubClient', () => {
  let client: GitHubClient

  beforeEach(() => {
    vi.clearAllMocks()
    client = new GitHubClient('test-token', 'testowner', 'testrepo', 'main')
  })

  describe('createFile', () => {
    it('should send PUT request with correct headers and base64 content', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          content: { path: 'source/_memos/2026-06-30-142000.md', sha: 'abc123' },
        }),
      })

      const result = await client.createFile(
        'source/_memos/2026-06-30-142000.md',
        '---\ndate: 2026-06-30\n---\n\nHello',
        'memo: Hello',
      )

      expect(mockFetch).toHaveBeenCalledOnce()
      const [url, init] = mockFetch.mock.calls[0]
      expect(url).toBe(
        'https://api.github.com/repos/testowner/testrepo/contents/source/_memos/2026-06-30-142000.md',
      )
      expect(init.method).toBe('PUT')

      const body = JSON.parse(init.body)
      expect(body.message).toBe('memo: Hello')
      expect(body.branch).toBe('main')
      // content 应该是 base64 编码
      expect(typeof body.content).toBe('string')
      // 不应传 sha（新文件）
      expect(body.sha).toBeUndefined()

      expect(result.path).toBe('source/_memos/2026-06-30-142000.md')
      expect(result.sha).toBe('abc123')
    })

    it('should correctly encode UTF-8 content to base64', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          content: { path: 'test.md', sha: 'sha1' },
        }),
      })

      await client.createFile('test.md', '中文内容测试', 'test')

      const body = JSON.parse(mockFetch.mock.calls[0][1].body)
      // 验证 base64 能正确解码回原始 UTF-8
      const decoded = new TextDecoder().decode(
        Uint8Array.from(atob(body.content), (c) => c.charCodeAt(0)),
      )
      expect(decoded).toBe('中文内容测试')
    })

    it('should throw GitHubAuthError on 401', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: false,
        status: 401,
      })

      await expect(client.createFile('test.md', 'content', 'msg')).rejects.toThrow(
        GitHubAuthError,
      )
    })

    it('should throw Error with message on other failures', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: false,
        status: 422,
        text: async () => JSON.stringify({ message: 'Validation Failed' }),
      })

      await expect(client.createFile('test.md', 'content', 'msg')).rejects.toThrow(
        'Validation Failed',
      )
    })
  })

  describe('verifyToken', () => {
    it('should return user login on success', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ login: 'alpacaA1' }),
      })

      const result = await client.verifyToken()
      expect(result.login).toBe('alpacaA1')

      const [url] = mockFetch.mock.calls[0]
      expect(url).toBe('https://api.github.com/user')
    })
  })
})
