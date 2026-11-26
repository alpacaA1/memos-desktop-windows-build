export function normalizeSourceUrl(input: string): string | undefined {
  const value = input.trim()
  if (!value) return undefined
  let url: URL
  try { url = new URL(value) } catch { throw new Error('来源链接需要是完整的 http 或 https 地址') }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || !url.hostname) {
    throw new Error('来源链接需要是完整的 http 或 https 地址')
  }
  return url.href
}

export function sourceUrlHost(input?: string): string {
  if (!input) return ''
  try {
    return new URL(input).hostname.replace(/^www\./i, '')
  } catch {
    return ''
  }
}

export function extractFirstSourceUrl(text: string): { rawUrl: string; normalizedUrl: string } | undefined {
  const rawUrl = text.match(/https?:\/\/[^\s<>"“”]+/i)?.[0]?.replace(/[，。！？、；：）》】」』.,!?;:]+$/u, '')
  if (!rawUrl) return undefined
  try {
    const normalizedUrl = normalizeSourceUrl(rawUrl)
    return normalizedUrl ? { rawUrl, normalizedUrl } : undefined
  } catch {
    return undefined
  }
}
