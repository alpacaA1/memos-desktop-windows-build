import { describe, expect, it } from 'vitest'
import {
  applyMemoMentionReplacement,
  buildMemoReferenceUri,
  detectMemoMentionTrigger,
  extractMemoReferences,
  filterMentionCandidates,
  findMemoBacklinks,
  findMemoReferenceAtOffset,
  formatMemoReferenceMarkdown,
  parseMemoLinkUri,
  resolveMemoReference,
} from './memo-references'
import { markdownToRichHtml } from './markdown-render'
import type { SavedMemoEntry } from './types'

const SAMPLE_MEMOS: SavedMemoEntry[] = [
  {
    id: 'memo-alpha',
    path: 'memos/alpha.md',
    body: '后 AI 时代最重要的问题\n\n探讨创造力与工具的关系。',
    tags: ['AI', '思考'],
    folder: '阅读/收藏',
    savedAt: '2026-11-28T09:00:00.000Z',
    updatedAt: '2026-11-29T10:00:00.000Z',
  },
  {
    id: 'memo-beta',
    path: 'memos/beta.md',
    body: '# 周末读书笔记\n\n强烈推荐参考 [后 AI 时代最重要的问题](memo://memo-alpha) 中的观点。\n以及 `代码里的 [假链接](memo://memo-alpha)` 不应计入。',
    tags: ['读书'],
    folder: '日常',
    savedAt: '2026-11-29T12:00:00.000Z',
    updatedAt: '2026-11-30T08:00:00.000Z',
  },
  {
    path: 'memos/legacy-no-id.md',
    body: '无 ID 历史笔记\n\n这是早期迁移前的一条记录。',
    tags: [],
    savedAt: '2026-11-20T08:00:00.000Z',
  },
]

describe('memo-references', () => {
  it('builds and parses memo:// URIs for id and path fallback', () => {
    expect(buildMemoReferenceUri(SAMPLE_MEMOS[0])).toBe('memo://memo-alpha')
    expect(parseMemoLinkUri('memo://memo-alpha')).toEqual({ kind: 'id', id: 'memo-alpha' })

    const legacyUri = buildMemoReferenceUri(SAMPLE_MEMOS[2])
    expect(legacyUri).toBe('memo://path/memos%2Flegacy-no-id.md')
    expect(parseMemoLinkUri(legacyUri)).toEqual({ kind: 'path', path: 'memos/legacy-no-id.md' })

    expect(parseMemoLinkUri('https://example.com')).toBeNull()
    expect(parseMemoLinkUri('memo-photo://abc')).toBeNull()
    expect(parseMemoLinkUri('memo://bad id with space')).toBeNull()
  })

  it('resolves references and formats markdown safely', () => {
    expect(resolveMemoReference('memo://memo-alpha', SAMPLE_MEMOS)?.path).toBe('memos/alpha.md')
    expect(resolveMemoReference('memo://path/memos%2Flegacy-no-id.md', SAMPLE_MEMOS)?.path).toBe('memos/legacy-no-id.md')
    expect(resolveMemoReference('memo://non-existent', SAMPLE_MEMOS)).toBeUndefined()

    expect(formatMemoReferenceMarkdown({
      id: 'm1',
      path: 'memos/m1.md',
      body: '# 标题 [带方括号]\n正文',
    })).toBe('[标题 带方括号](memo://m1)')
  })

  it('detects [[, 【【, and @ triggers while avoiding emails and code blocks', () => {
    expect(detectMemoMentionTrigger('参考 [[后 AI', 9)).toEqual({
      trigger: '[[',
      triggerStart: 3,
      cursor: 9,
      query: '后 AI',
    })

    expect(detectMemoMentionTrigger('见 【【读书', 6)).toEqual({
      trigger: '【【',
      triggerStart: 2,
      cursor: 6,
      query: '读书',
    })

    expect(detectMemoMentionTrigger('参考 @读书', 6)).toEqual({
      trigger: '@',
      triggerStart: 3,
      cursor: 6,
      query: '读书',
    })

    // 中文标点或文字后直接输入 @ 也应触发
    expect(detectMemoMentionTrigger('参考@AI', 5)).toEqual({
      trigger: '@',
      triggerStart: 2,
      cursor: 5,
      query: 'AI',
    })

    // 邮箱与 URL 中的 @ 不应触发
    expect(detectMemoMentionTrigger('联系 foo@bar', 10)).toBeNull()
    expect(detectMemoMentionTrigger('https://x.com/@user', 19)).toBeNull()

    // @ 后有空格自动收起
    expect(detectMemoMentionTrigger('@读书 之后继续写', 9)).toBeNull()

    // 闭合的 [[...]] 不再触发
    expect(detectMemoMentionTrigger('[[已完成]] 继续', 11)).toBeNull()

    // 行内代码和代码块内不触发
    expect(detectMemoMentionTrigger('`[[code`', 7)).toBeNull()
    expect(detectMemoMentionTrigger('```ts\nconst x = @foo', 20)).toBeNull()
  })

  it('applies mention replacement and consumes auto-paired closing brackets', () => {
    const res1 = applyMemoMentionReplacement('参见 [[AI]] 即可', 3, 7, SAMPLE_MEMOS[0])
    expect(res1.nextText).toBe('参见 [后 AI 时代最重要的问题](memo://memo-alpha) 即可')
    expect(res1.nextCursor).toBe('参见 [后 AI 时代最重要的问题](memo://memo-alpha)'.length)

    const res2 = applyMemoMentionReplacement('参见 @AI 后文', 3, 6, SAMPLE_MEMOS[0])
    expect(res2.nextText).toBe('参见 [后 AI 时代最重要的问题](memo://memo-alpha) 后文')
  })

  it('extracts references skipping code spans/fences and computes backlinks', () => {
    const refs = extractMemoReferences(SAMPLE_MEMOS[1].body)
    expect(refs).toHaveLength(1)
    expect(refs[0].label).toBe('后 AI 时代最重要的问题')
    expect(refs[0].target).toEqual({ kind: 'id', id: 'memo-alpha' })

    expect(findMemoReferenceAtOffset(SAMPLE_MEMOS[1].body, refs[0].start + 3)?.href).toBe('memo://memo-alpha')
    expect(findMemoReferenceAtOffset(SAMPLE_MEMOS[1].body, 0)).toBeNull()

    const backlinks = findMemoBacklinks(SAMPLE_MEMOS[0], SAMPLE_MEMOS)
    expect(backlinks).toHaveLength(1)
    expect(backlinks[0].memo.id).toBe('memo-beta')
    expect(backlinks[0].title).toBe('周末读书笔记')
    expect(backlinks[0].snippet).toContain('「后 AI 时代最重要的问题」')
    expect(backlinks[0].matchCount).toBe(1)
  })

  it('filters and ranks mention candidates while excluding current and excluded paths', () => {
    const results = filterMentionCandidates(SAMPLE_MEMOS, 'AI', {
      excludeMemo: SAMPLE_MEMOS[1],
    })
    expect(results.map((r) => r.memo.id)).toEqual(['memo-alpha'])

    const allExceptAlpha = filterMentionCandidates(SAMPLE_MEMOS, '', {
      excludeMemo: SAMPLE_MEMOS[0],
    })
    expect(allExceptAlpha.map((r) => r.memo.path)).toEqual(['memos/beta.md', 'memos/legacy-no-id.md'])
  })

  it('renders memo:// links gracefully in rich HTML export', () => {
    const html = markdownToRichHtml('参见 [后 AI 时代最重要的问题](memo://memo-alpha)。')
    expect(html).toContain('后 AI 时代最重要的问题')
    expect(html).not.toContain('href="memo://')
  })
})
