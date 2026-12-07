import { describe, expect, it } from 'vitest'
import {
  buildExportFilename,
  buildExportHtml,
  buildExportMarkdown,
  collectMemoExportPhotoIds,
  DEFAULT_MEMO_EXPORT_OPTIONS,
} from './memo-export'
import type { SavedMemoEntry } from './types'

const sampleMemo: SavedMemoEntry = {
  id: 'memo-export-1',
  path: '2026-11-30-094927-sample.md',
  body: [
    '积极浪漫化我们的生活',
    '',
    '## 一、认真感知日常',
    '把平凡的日子过成==发光的瞬间==，哪怕只是一杯热茶。',
    '',
    '> 真正打动人的，从来都是微小的诚意。',
    '',
    '## 二、把热爱留下来',
    '查看关联笔记 [年度复盘](memo://memo-ref-2) 与配图：',
    '![书桌](memo-photo://photo-desk-1)',
    '![外链图](https://mmbiz.qpic.cn/sample.jpg)',
    '',
    '```ts',
    'const mood = "warm"',
    '```',
  ].join('\n'),
  tags: ['生活', '随笔'],
  folder: 'Daily/11月',
  savedAt: '2026-11-30T09:49:27.000Z',
  updatedAt: '2026-11-30T10:15:00.000Z',
}

describe('memo-export', () => {
  it('builds sanitized export filenames for all four formats', () => {
    const trickyMemo: SavedMemoEntry = {
      ...sampleMemo,
      body: 'A/B:C?* "测试" 标题\n正文',
    }
    expect(buildExportFilename(trickyMemo, 'html')).toBe('A-B-C- -测试- 标题.html')
    expect(buildExportFilename(trickyMemo, 'pdf')).toBe('A-B-C- -测试- 标题.pdf')
    expect(buildExportFilename(trickyMemo, 'png')).toBe('A-B-C- -测试- 标题.png')
    expect(buildExportFilename(trickyMemo, 'markdown')).toBe('A-B-C- -测试- 标题.md')
  })

  it('collects embedded photo ids from both markdown body and photoIds field', () => {
    const memo: SavedMemoEntry = {
      ...sampleMemo,
      photoIds: ['photo-extra-2', 'photo-desk-1'],
    }
    expect(collectMemoExportPhotoIds(memo)).toEqual(['photo-desk-1', 'photo-extra-2'])
  })

  it('renders parchment default template with TOC, highlights, photos, no-referrer images and resolved memo refs', () => {
    const html = buildExportHtml({
      memo: sampleMemo,
      options: DEFAULT_MEMO_EXPORT_OPTIONS,
      renderMode: 'html',
      photoDataUrls: { 'photo-desk-1': 'data:image/png;base64,AAAA' },
      resolveMemoTitle: (href) => (href === 'memo://memo-ref-2' ? '2026 年度复盘' : null),
    })

    expect(html).toContain('--page-bg: #f5f4ed;')
    expect(html).toContain('Microsoft YaHei')
    expect(html).toContain('<h1 class="essay-title">积极浪漫化我们的生活</h1>')
    expect(html).toContain('class="reading-bar"')
    expect(html).toContain('目录速览')
    expect(html).toContain('href="#sec-1"')
    expect(html).toContain('href="#sec-2"')
    expect(html).toContain('<mark>发光的瞬间</mark>')
    expect(html).toContain('src="data:image/png;base64,AAAA"')
    expect(html).toContain('referrerpolicy="no-referrer"')
    expect(html).toContain('<span class="memo-ref-pill">2026 年度复盘</span>')
    expect(html).toContain('#生活')
    expect(html).toContain('#随笔')
  })

  it('switches templates cleanly and honors layout toggles', () => {
    const minimalHtml = buildExportHtml({
      memo: sampleMemo,
      options: {
        template: 'minimal',
        includeMeta: false,
        includeToc: false,
        includeFooter: false,
      },
      renderMode: 'pdf',
    })
    expect(minimalHtml).toContain('--page-bg: #ffffff;')
    expect(minimalHtml).not.toContain('class="reading-bar"')
    expect(minimalHtml).not.toContain('目录速览')
    expect(minimalHtml).not.toContain('class="essay-meta"')
    expect(minimalHtml).not.toContain('class="essay-footer"')

    const cardPngHtml = buildExportHtml({
      memo: sampleMemo,
      options: {
        template: 'card',
        includeMeta: true,
        includeToc: true,
        includeFooter: true,
      },
      renderMode: 'png',
    })
    expect(cardPngHtml).toContain('--page-bg: #eceae2;')
    expect(cardPngHtml).toContain('data-render-height')
    expect(cardPngHtml).not.toContain('class="reading-bar"')
  })

  it('produces formatted markdown with frontmatter', () => {
    const md = buildExportMarkdown(sampleMemo)
    expect(md).toContain('folder: "Daily/11月"')
    expect(md).toContain('tags: [生活, 随笔]')
    expect(md).toContain('积极浪漫化我们的生活')
  })

  it('exports <mark>, nested formatting, <del>, and <br> cleanly and strips tags from TOC', () => {
    const prdMemo: SavedMemoEntry = {
      ...sampleMemo,
      body: [
        '纯水浸泡 PRD',
        '',
        '## <mark>一、参数与**联调**基准</mark>',
        '1. <mark>固定时长 **90 秒**，字段 `soak_sec`</mark><del>原稿 600 秒</del>',
        '',
        '## 二、<del>旧</del>字段说明',
        '| 字段 | 说明 |',
        '| :--- | :--- |',
        '| soak_sec | <mark>默认 90</mark><br>待确认 |',
      ].join('\n'),
    }

    const html = buildExportHtml({
      memo: prdMemo,
      options: DEFAULT_MEMO_EXPORT_OPTIONS,
      renderMode: 'html',
    })

    expect(html).toContain('<span>一、参数与联调基准</span></a>')
    expect(html).toContain('<span>二、旧字段说明</span></a>')
    expect(html).not.toContain('&lt;mark&gt;')
    expect(html).toContain('<mark>固定时长 <strong>90 秒</strong>，字段 <code class="inline-code">soak_sec</code></mark><del>原稿 600 秒</del>')
    expect(html).toContain('<mark>默认 90</mark><br />待确认')
  })
})
