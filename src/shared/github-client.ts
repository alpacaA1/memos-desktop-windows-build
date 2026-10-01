import { GITHUB_API_BASE } from './config'

/**
 * GitHub 认证错误（token 无效或过期）
 */
export class GitHubAuthError extends Error {
  constructor(message = 'GitHub 认证失败，请检查 Token 是否有效。') {
    super(message)
    this.name = 'GitHubAuthError'
  }
}

/**
 * 精简版 GitHub 客户端
 *
 * 从 admin-app 的 github-client.ts 提取核心模式：
 * - Bearer token 认证
 * - UTF-8 安全的 base64 编码
 * - Contents API PUT 创建文件
 */
export class GitHubClient {
  private token: string
  private owner: string
  private repo: string
  private branch: string

  constructor(token: string, owner: string, repo: string, branch: string) {
    this.token = token
    this.owner = owner
    this.repo = repo
    this.branch = branch
  }

  private createHeaders(): Record<string, string> {
    return {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${this.token}`,
      'Content-Type': 'application/json',
      'X-GitHub-Api-Version': '2022-11-28',
    }
  }

  private async request<T>(path: string, init?: RequestInit): Promise<T> {
    const response = await fetch(`${GITHUB_API_BASE}${path}`, {
      ...init,
      headers: { ...this.createHeaders(), ...(init?.headers as Record<string, string> || {}) },
    })

    if (response.status === 401) {
      throw new GitHubAuthError()
    }

    if (!response.ok) {
      const text = await response.text()
      let message: string
      try {
        const data = JSON.parse(text)
        message = data.message || `GitHub API 错误: ${response.status}`
      } catch {
        message = `GitHub API 错误: ${response.status}`
      }
      throw new Error(message)
    }

    return response.json() as Promise<T>
  }

  /**
   * 创建新文件（PUT，不传 SHA = 新建）
   *
   * 使用 TextEncoder 做 UTF-8 安全的 base64 编码，
   * 和 admin-app 的 encodeBase64 模式一致。
   */
  async createFile(
    path: string,
    content: string,
    commitMessage: string,
  ): Promise<{ path: string; sha: string }> {
    const apiPath = `/repos/${this.owner}/${this.repo}/contents/${path}`
    const base64Content = encodeBase64(content)

    const data = await this.request<{ content: { path: string; sha: string } }>(apiPath, {
      method: 'PUT',
      body: JSON.stringify({
        message: commitMessage,
        content: base64Content,
        branch: this.branch,
      }),
    })

    return { path: data.content.path, sha: data.content.sha }
  }

  /**
   * 读取文件元信息（含 sha）与内容
   * Contents API 返回 base64 编码的 content 字段
   */
  async getFile(
    path: string,
  ): Promise<{ path: string; sha: string; content: string }> {
    const apiPath = `/repos/${this.owner}/${this.repo}/contents/${path}`
    const data = await this.request<{
      path: string
      sha: string
      content: string | null
      encoding: string
    }>(apiPath, {
      method: 'GET',
    })

    const raw = data.content ? data.content.replace(/\n/g, '') : ''
    const decoded = data.encoding === 'base64' && raw ? decodeBase64(raw) : ''
    return { path: data.path, sha: data.sha, content: decoded }
  }

  /**
   * 更新已存在的文件（PUT with sha）
   */
  async updateFile(
    path: string,
    sha: string,
    content: string,
    commitMessage: string,
  ): Promise<{ path: string; sha: string }> {
    const apiPath = `/repos/${this.owner}/${this.repo}/contents/${path}`
    const base64Content = encodeBase64(content)

    const data = await this.request<{ content: { path: string; sha: string } }>(apiPath, {
      method: 'PUT',
      body: JSON.stringify({
        message: commitMessage,
        content: base64Content,
        sha,
        branch: this.branch,
      }),
    })

    return { path: data.content.path, sha: data.content.sha }
  }

  /**
   * 删除文件（DELETE with sha）
   */
  async deleteFile(path: string, sha: string, commitMessage: string): Promise<void> {
    const apiPath = `/repos/${this.owner}/${this.repo}/contents/${path}`
    await this.request<{ content: unknown }>(apiPath, {
      method: 'DELETE',
      body: JSON.stringify({
        message: commitMessage,
        sha,
        branch: this.branch,
      }),
    })
  }

  /**
   * 验证 token 是否有效（调用 GET /user）
   */
  async verifyToken(): Promise<{ login: string }> {
    return this.request<{ login: string }>('/user')
  }
}

/**
 * UTF-8 安全的 base64 编码
 * 从 admin-app 的 github-client.ts 提取
 */
function encodeBase64(value: string): string {
  const bytes = new TextEncoder().encode(value)
  let binary = ''
  bytes.forEach((byte) => {
    binary += String.fromCharCode(byte)
  })
  return btoa(binary)
}

/**
 * UTF-8 安全的 base64 解码
 */
function decodeBase64(value: string): string {
  const binary = atob(value)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i)
  }
  return new TextDecoder().decode(bytes)
}
