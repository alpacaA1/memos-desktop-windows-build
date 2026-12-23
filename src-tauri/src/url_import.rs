#[cfg(not(target_os = "android"))]
use std::io::{Read, Write};
#[cfg(not(target_os = "android"))]
use std::net::TcpListener;
#[cfg(not(target_os = "android"))]
use std::sync::{Arc, Mutex};
#[cfg(not(target_os = "android"))]
use std::time::{Duration, Instant};
#[cfg(not(target_os = "android"))]
use tauri::{AppHandle, WebviewUrl, WebviewWindowBuilder};

#[derive(serde::Serialize, serde::Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ImportedImage {
    pub key: String,
    pub alt: String,
    pub mime_type: String,
    pub base64_data: String,
    #[serde(default, skip_serializing)]
    pub remote_url: Option<String>,
}

#[derive(serde::Serialize, serde::Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct UrlImportResult {
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub author: Option<String>,
    pub markdown: String,
    pub images: Vec<ImportedImage>,
    pub source_url: String,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct JsImportPayload {
    ok: bool,
    error: Option<String>,
    title: Option<String>,
    author: Option<String>,
    markdown: Option<String>,
    images: Option<Vec<ImportedImage>>,
    source_url: Option<String>,
}

#[cfg(not(target_os = "android"))]
fn build_extractor_script(port: u16, include_images: bool) -> String {
    let script = r#"
(function() {
  if (window !== window.top) return;
  if (window.__MEMOS_URL_IMPORT_STARTED__) return;
  window.__MEMOS_URL_IMPORT_STARTED__ = true;

  const CALLBACK_PORT = __MEMOS_PORT__;
  const INCLUDE_IMAGES = __MEMOS_INCLUDE_IMAGES__;
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  async function sendPayload(payload) {
    const json = JSON.stringify(payload);
    try {
      const resp = await fetch(`http://127.0.0.1:${CALLBACK_PORT}/import`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: json,
      });
      if (resp.ok) return;
    } catch (_) {}
    try {
      window.location.href = 'http://memos-import.localhost/done?payload=' + encodeURIComponent(json);
    } catch (_) {}
  }

  function decodeHref(rawHref) {
    if (!rawHref) return '';
    let h = rawHref.trim();
    try {
      if (/^https?%3A%2F%2F/i.test(h)) {
        h = decodeURIComponent(h);
      } else if (h.includes('feishu.cn/link/safety?target=')) {
        const u = new URL(h, location.href);
        const target = u.searchParams.get('target');
        if (target) h = decodeURIComponent(target);
      }
    } catch (_) {}
    return h;
  }

  function cleanInlineHtml(raw) {
    if (!raw) return '';
    return raw
      .replace(/[\u200B-\u200D\uFEFF]/g, '')
      .replace(/<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi, (_, href, text) => {
        const cleanText = text.replace(/<[^>]+>/g, '').trim();
        const cleanUrl = decodeHref(href);
        return cleanText && cleanUrl ? `[${cleanText}](${cleanUrl})` : cleanText;
      })
      .replace(/<(?:span[^>]*style="[^"]*font-weight:\s*(?:bold|600|700)[^"]*"|b|strong)[^>]*>([\s\S]*?)<\/(?:span|b|strong)>/gi, (_, inner) => {
        const t = inner.replace(/<[^>]+>/g, '').trim();
        return t ? `**${t}**` : '';
      })
      .replace(/<(?:span[^>]*style="[^"]*font-style:\s*italic[^"]*"|i|em)[^>]*>([\s\S]*?)<\/(?:span|i|em)>/gi, (_, inner) => {
        const t = inner.replace(/<[^>]+>/g, '').trim();
        return t ? `*${t}*` : '';
      })
      .replace(/<code[^>]*>([\s\S]*?)<\/code>/gi, (_, inner) => {
        const t = inner.replace(/<[^>]+>/g, '').trim();
        return t ? '`' + t + '`' : '';
      })
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<[^>]+>/g, '')
      .replace(/&amp;/g, '&')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .replace(/&nbsp;/g, ' ')
      .replace(/\*\*\*\*/g, '')
      .trim();
  }

  function isPlaceholderImageSrc(raw) {
    if (!raw) return true;
    const lower = raw.trim().toLowerCase();
    return (
      !lower ||
      lower === 'about:blank' ||
      lower.startsWith('data:image/gif') ||
      lower.startsWith('data:image/svg+xml') ||
      lower.includes('iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB'.toLowerCase())
    );
  }

  function resolveRealImageUrl(img) {
    if (!img) return '';
    const candidates = [
      img.getAttribute('data-src'),
      img.getAttribute('data-original'),
      img.getAttribute('data-actualsrc'),
      img.getAttribute('data-lazy-src'),
      img.getAttribute('data-croporisrc'),
      img.currentSrc,
      img.getAttribute('src'),
      img.src,
    ];
    for (const raw of candidates) {
      if (!raw) continue;
      const trimmed = String(raw).trim();
      if (!trimmed || isPlaceholderImageSrc(trimmed)) continue;
      try {
        return new URL(trimmed, location.href).href;
      } catch (_) {
        return trimmed;
      }
    }
    return '';
  }

  function isDecorativeArticleImg(img) {
    if (!img) return true;
    const cls = (img.className && typeof img.className === 'string' ? img.className : '').toLowerCase();
    const id = (img.id || '').toLowerCase();
    if (
      cls.includes('we-emoji') ||
      cls.includes('qr_code') ||
      cls.includes('wx_qrcode') ||
      cls.includes('reward_qrcode') ||
      cls.includes('avatar') ||
      id.includes('qr_code') ||
      id.includes('weapp_code')
    ) {
      return true;
    }
    const url = resolveRealImageUrl(img).toLowerCase();
    if (!url) return false;
    return (
      url.includes('/we-emoji/') ||
      url.includes('/emoji/') ||
      url.includes('twemoji') ||
      url.includes('/mp/qrcode')
    );
  }

  function drawDrawableToJpegBase64(drawable) {
    const natW = drawable.naturalWidth || drawable.width || 0;
    const natH = drawable.naturalHeight || drawable.height || 0;
    if (natW <= 32 || natH <= 32) return null;
    const maxDim = 1440;
    let w = natW;
    let h = natH;
    if (w > maxDim || h > maxDim) {
      const scale = Math.min(maxDim / w, maxDim / h);
      w = Math.max(1, Math.round(w * scale));
      h = Math.max(1, Math.round(h * scale));
    }
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, w, h);
    ctx.drawImage(drawable, 0, 0, w, h);
    const dataUrl = canvas.toDataURL('image/jpeg', 0.86);
    const prefix = 'data:image/jpeg;base64,';
    return dataUrl && dataUrl.startsWith(prefix) ? dataUrl.slice(prefix.length) : null;
  }

  function loadImageWithTimeout(src, withCors, timeoutMs) {
    return new Promise((resolve) => {
      let settled = false;
      const done = (val) => {
        if (settled) return;
        settled = true;
        resolve(val);
      };
      const timer = setTimeout(() => done(null), timeoutMs || 10000);
      const probe = new Image();
      if (withCors) probe.crossOrigin = 'anonymous';
      probe.onload = () => {
        clearTimeout(timer);
        done(probe);
      };
      probe.onerror = () => {
        clearTimeout(timer);
        done(null);
      };
      probe.src = src;
    });
  }

  async function captureImageElement(img, key, index) {
    if (!INCLUDE_IMAGES) return null;
    if (!img || isDecorativeArticleImg(img)) return null;

    let realSrc = resolveRealImageUrl(img);
    if (!realSrc || realSrc.startsWith('blob:')) {
      for (let wait = 0; wait < 22; wait++) {
        realSrc = resolveRealImageUrl(img);
        const cur = img.currentSrc || img.src || '';
        if (realSrc && !realSrc.startsWith('blob:')) break;
        if (realSrc && !isPlaceholderImageSrc(cur) && img.complete && img.naturalWidth > 32 && img.naturalHeight > 32) {
          break;
        }
        await sleep(150);
      }
    }

    realSrc = resolveRealImageUrl(img);
    if (!realSrc || isDecorativeArticleImg(img)) return null;

    const declaredW = Number(img.getAttribute('data-w') || img.getAttribute('width') || 0);
    const declaredH = Number(img.getAttribute('height') || 0);
    if ((declaredW > 0 && declaredW <= 32) || (declaredH > 0 && declaredH <= 32)) {
      return null;
    }

    const rawAlt = (img.getAttribute('alt') || '').replace(/[\[\]\r\n]+/g, ' ').trim();
    const alt = (!rawAlt || rawAlt === '飞书文档 - 图片' || rawAlt === 'image' || rawAlt === '图片')
      ? `配图 ${index}`
      : rawAlt;

    const currentLoadedSrc = img.currentSrc || img.src || '';
    if (!isPlaceholderImageSrc(currentLoadedSrc) && img.complete) {
      if (img.naturalWidth > 0 && img.naturalHeight > 0 && (img.naturalWidth <= 32 || img.naturalHeight <= 32)) {
        return null;
      }
      if (img.naturalWidth > 32 && img.naturalHeight > 32) {
        try {
          const b64 = drawDrawableToJpegBase64(img);
          if (b64) {
            return { key, alt, mimeType: 'image/jpeg', base64Data: b64 };
          }
        } catch (_) {}
      }
    }

    if (realSrc.startsWith('http://') || realSrc.startsWith('https://') || realSrc.startsWith('blob:')) {
      try {
        const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
        const timer = controller ? setTimeout(() => controller.abort(), 12000) : null;
        const resp = await fetch(realSrc, {
          credentials: realSrc.startsWith('blob:') ? 'include' : 'omit',
          ...(controller ? { signal: controller.signal } : {}),
        });
        if (timer) clearTimeout(timer);
        if (resp.ok) {
          const blob = await resp.blob();
          if (blob && blob.size > 64) {
            const blobUrl = URL.createObjectURL(blob);
            try {
              const decoded = await loadImageWithTimeout(blobUrl, false, 8000);
              if (decoded) {
                if (decoded.naturalWidth <= 32 || decoded.naturalHeight <= 32) {
                  return null;
                }
                const b64 = drawDrawableToJpegBase64(decoded);
                if (b64) {
                  return { key, alt, mimeType: 'image/jpeg', base64Data: b64 };
                }
              }
            } finally {
              URL.revokeObjectURL(blobUrl);
            }
          }
        }
      } catch (_) {}
    }

    try {
      const corsImg = await loadImageWithTimeout(realSrc, true, 10000);
      if (corsImg) {
        if (corsImg.naturalWidth <= 32 || corsImg.naturalHeight <= 32) {
          return null;
        }
        const b64 = drawDrawableToJpegBase64(corsImg);
        if (b64) {
          return { key, alt, mimeType: 'image/jpeg', base64Data: b64 };
        }
      }
    } catch (_) {}

    if (/^https?:\/\//i.test(realSrc)) {
      return {
        key,
        alt,
        mimeType: '',
        base64Data: '',
        remoteUrl: realSrc,
      };
    }

    return null;
  }

  async function captureImageFromBlock(blockEl, key, index) {
    if (!INCLUDE_IMAGES) return null;
    if (!blockEl) return null;
    let img = blockEl.tagName && blockEl.tagName.toLowerCase() === 'img'
      ? blockEl
      : blockEl.querySelector('img');
    if (!img) {
      for (let wait = 0; wait < 22; wait++) {
        img = blockEl.querySelector('img');
        if (img) break;
        await sleep(150);
      }
    }
    if (!img) return null;
    return captureImageElement(img, key, index);
  }

  function findScrollContainer() {
    const firstBlock = document.querySelector('[data-block-id="1"]') || document.querySelector('[data-block-id]');
    let el = firstBlock ? firstBlock.parentElement : null;
    while (el && el !== document.body && el !== document.documentElement) {
      const style = window.getComputedStyle(el);
      if (
        (style.overflowY === 'auto' || style.overflowY === 'scroll' || style.overflow === 'auto' || style.overflow === 'scroll') &&
        el.scrollHeight > el.clientHeight + 20
      ) {
        return el;
      }
      el = el.parentElement;
    }
    let best = document.scrollingElement || document.documentElement;
    let maxScroll = best ? (best.scrollHeight - best.clientHeight) : 0;
    for (const div of document.querySelectorAll('div')) {
      const diff = div.scrollHeight - div.clientHeight;
      if (diff > maxScroll && diff > 80) {
        const st = window.getComputedStyle(div);
        if (st.overflowY === 'auto' || st.overflowY === 'scroll') {
          best = div;
          maxScroll = diff;
        }
      }
    }
    return best;
  }

  function extractBlockContent(el) {
    const aceLines = el.querySelectorAll('.ace-line');
    if (aceLines && aceLines.length > 0) {
      const lines = [];
      for (const line of aceLines) {
        const cleaned = cleanInlineHtml(line.innerHTML);
        if (cleaned) lines.push(cleaned);
      }
      if (lines.length > 0) return lines.join('\n');
    }
    return cleanInlineHtml(el.innerHTML) || (el.innerText || '').trim();
  }

  async function extractFeishuDocx() {
    const scroller = findScrollContainer();
    if (scroller) {
      scroller.scrollTop = 0;
      await sleep(500);
    }

    let docTitle = (document.title || '')
      .replace(/\s*[-|]\s*飞书云文档.*$/i, '')
      .replace(/\s*[-|]\s*Feishu.*$/i, '')
      .replace(/\s*[-|]\s*Lark.*$/i, '')
      .trim();
    const titleEl = document.querySelector('.page-block-header .ace-line, .doc-title, h1');
    if (titleEl && titleEl.innerText && titleEl.innerText.trim()) {
      docTitle = titleEl.innerText.trim();
    }

    const blockMap = new Map();
    const images = [];
    const capturedImgBlocks = new Set();

    let stagnantSteps = 0;
    let lastScrollTop = -1;

    for (let step = 0; step < 95; step++) {
      const savedScrollTop = scroller ? scroller.scrollTop : 0;
      const blockEls = Array.from(document.querySelectorAll('[data-block-id]'));
      for (const el of blockEls) {
        const rawId = el.getAttribute('data-block-id');
        const numId = Number(rawId);
        if (!Number.isFinite(numId) || numId <= 1) continue;

        const type = (el.getAttribute('data-block-type') || '').toLowerCase();
        const cls = (el.className || '').toLowerCase();
        const isImage = type === 'image' || cls.includes('docx-image-block');

        if (isImage) {
          if (!capturedImgBlocks.has(numId)) {
            const rect = el.getBoundingClientRect();
            if (rect.bottom > -100 && rect.top < window.innerHeight + 200) {
              const key = `img_${numId}`;
              const captured = await captureImageFromBlock(el, key, images.length + 1);
              if (captured) {
                capturedImgBlocks.add(numId);
                images.push(captured);
                blockMap.set(numId, {
                  id: numId,
                  type: 'image',
                  content: `![${captured.alt}](__MEMOS_IMG_${key}__)`,
                });
              }
            }
          }
          continue;
        }

        if (blockMap.has(numId)) continue;

        if (type === 'divider' || cls.includes('divider-block')) {
          blockMap.set(numId, { id: numId, type: 'divider', content: '---' });
          continue;
        }

        if (type === 'table' || cls.includes('table-block')) {
          const rows = Array.from(el.querySelectorAll('tr'));
          if (rows.length > 0) {
            const mdRows = rows.map((tr) => {
              const cells = Array.from(tr.querySelectorAll('th, td')).map((td) =>
                (td.innerText || '').replace(/[\u200B-\u200D\uFEFF]/g, '').replace(/\r?\n+/g, ' ').replace(/\|/g, '\\|').trim()
              );
              return `| ${cells.join(' | ')} |`;
            });
            if (mdRows.length >= 1) {
              const colCount = Math.max(1, rows[0].querySelectorAll('th, td').length);
              const sep = `| ${Array(colCount).fill('---').join(' | ')} |`;
              mdRows.splice(1, 0, sep);
              blockMap.set(numId, { id: numId, type: 'table', content: mdRows.join('\n') });
            }
          }
          continue;
        }

        const content = extractBlockContent(el);
        if (!content) continue;

        let resolvedType = type;
        if (!resolvedType) {
          if (cls.includes('heading1')) resolvedType = 'heading1';
          else if (cls.includes('heading2')) resolvedType = 'heading2';
          else if (cls.includes('heading3')) resolvedType = 'heading3';
          else if (cls.includes('heading4')) resolvedType = 'heading4';
          else if (cls.includes('quote')) resolvedType = 'quote';
          else if (cls.includes('bullet')) resolvedType = 'bullet';
          else if (cls.includes('ordered')) resolvedType = 'ordered';
          else if (cls.includes('code')) resolvedType = 'code';
          else resolvedType = 'text';
        }

        blockMap.set(numId, { id: numId, type: resolvedType, content });
      }

      if (!scroller) break;
      if (Math.abs(scroller.scrollTop - savedScrollTop) > 5) {
        scroller.scrollTop = savedScrollTop;
      }
      const maxScroll = scroller.scrollHeight - scroller.clientHeight;
      if (scroller.scrollTop >= maxScroll - 10) {
        await sleep(500);
        const newMax = scroller.scrollHeight - scroller.clientHeight;
        if (scroller.scrollTop >= newMax - 10) break;
      }

      const delta = Math.max(320, Math.floor(scroller.clientHeight * 0.58));
      scroller.scrollTop = Math.min(scroller.scrollHeight, scroller.scrollTop + delta);
      scroller.dispatchEvent(new Event('scroll', { bubbles: true }));
      await sleep(260);

      if (Math.abs(scroller.scrollTop - lastScrollTop) < 2) {
        stagnantSteps++;
        if (stagnantSteps >= 5) break;
      } else {
        stagnantSteps = 0;
      }
      lastScrollTop = scroller.scrollTop;
    }

    const sorted = Array.from(blockMap.values()).sort((a, b) => a.id - b.id);
    const lines = [];
    let orderedCounter = 0;

    for (const item of sorted) {
      if (item.type === 'ordered') {
        orderedCounter++;
      } else {
        orderedCounter = 0;
      }

      if (item.type === 'image' || item.type === 'divider' || item.type === 'table') {
        lines.push(item.content);
      } else if (item.type === 'heading1') {
        lines.push(`# ${item.content}`);
      } else if (item.type === 'heading2') {
        lines.push(`## ${item.content}`);
      } else if (item.type === 'heading3') {
        lines.push(`### ${item.content}`);
      } else if (item.type === 'heading4') {
        lines.push(`#### ${item.content}`);
      } else if (item.type === 'heading5') {
        lines.push(`##### ${item.content}`);
      } else if (item.type === 'heading6') {
        lines.push(`###### ${item.content}`);
      } else if (item.type === 'quote' || item.type === 'callout') {
        lines.push(item.content.split('\n').map((l) => `> ${l}`).join('\n'));
      } else if (item.type === 'bullet') {
        const stripped = item.content.replace(/^[•\-*]\s*/, '').trim();
        lines.push(`- ${stripped}`);
      } else if (item.type === 'ordered') {
        const stripped = item.content.replace(/^\d+\.\s*/, '').trim();
        lines.push(`${orderedCounter}. ${stripped}`);
      } else if (item.type === 'code') {
        lines.push('```\n' + item.content + '\n```');
      } else {
        lines.push(item.content);
      }
    }

    return {
      ok: true,
      title: docTitle || '导入的飞书文档',
      markdown: lines.join('\n\n'),
      images,
      sourceUrl: location.href,
    };
  }

  function cleanXRichText(el) {
    if (!el) return '';
    const raw = (el.innerHTML || '')
      .replace(/<img[^>]*alt="([^"]*)"[^>]*>/gi, '$1')
      .replace(/href="\//gi, `href="${location.origin}/`);
    return cleanInlineHtml(raw);
  }

  function isXDecorativeImg(img) {
    const src = img.currentSrc || img.src || '';
    return !src || src.includes('/profile_images/') || src.includes('/emoji/') || src.includes('twemoji');
  }

  async function extractXPost() {
    const images = [];
    const lines = [];

    const articleRoot = document.querySelector('[data-testid="twitterArticleReadView"]');
    const articleTitleEl = document.querySelector('[data-testid="twitter-article-title"]');
    if (articleRoot || articleTitleEl) {
      const title = (articleTitleEl?.innerText || document.querySelector('h1')?.innerText || document.title || 'X 长文').trim();
      const seenMedia = new Set();
      const blocks = (articleRoot || document.body).querySelectorAll('h1, h2, h3, h4, blockquote, pre, ul, ol, [data-block="true"], [data-testid="tweetPhoto"], img');
      for (const node of blocks) {
        const tag = node.tagName.toLowerCase();
        const ancestorBlock = node.closest('h1, h2, h3, h4, blockquote, pre, ul, ol, [data-testid="tweetPhoto"]');
        if (ancestorBlock && ancestorBlock !== node) continue;

        if (node.getAttribute('data-testid') === 'tweetPhoto' || tag === 'img') {
          const imgEl = tag === 'img' ? node : node.querySelector('img');
          if (!imgEl || isXDecorativeImg(imgEl)) continue;
          const src = imgEl.currentSrc || imgEl.src || '';
          if (seenMedia.has(src)) continue;
          seenMedia.add(src);
          const key = `img_${images.length + 1}`;
          const captured = await captureImageFromBlock(imgEl.parentElement || node, key, images.length + 1);
          if (captured) {
            images.push(captured);
            lines.push(`![${captured.alt}](__MEMOS_IMG_${key}__)`);
          }
          continue;
        }

        if (tag === 'ul') {
          const items = Array.from(node.querySelectorAll(':scope > li')).map((li) => `- ${cleanXRichText(li)}`).filter((s) => s !== '- ');
          if (items.length) lines.push(items.join('\n'));
          continue;
        }
        if (tag === 'ol') {
          const items = Array.from(node.querySelectorAll(':scope > li')).map((li, idx) => `${idx + 1}. ${cleanXRichText(li)}`).filter((s) => !/^\d+\.\s*$/.test(s));
          if (items.length) lines.push(items.join('\n'));
          continue;
        }

        const text = tag === 'pre' ? (node.innerText || '').trim() : cleanXRichText(node);
        if (!text) continue;
        if (tag === 'h1') lines.push(`# ${text}`);
        else if (tag === 'h2') lines.push(`## ${text}`);
        else if (tag === 'h3') lines.push(`### ${text}`);
        else if (tag === 'h4') lines.push(`#### ${text}`);
        else if (tag === 'blockquote') lines.push(text.split('\n').map((l) => `> ${l}`).join('\n'));
        else if (tag === 'pre') lines.push('```\n' + text + '\n```');
        else lines.push(text);
      }

      if (lines.length > 0) {
        return {
          ok: true,
          title,
          markdown: lines.join('\n\n'),
          images,
          sourceUrl: location.href,
        };
      }
    }

    const statusMatch = location.pathname.match(/\/status\/(\d+)/);
    const statusId = statusMatch ? statusMatch[1] : '';
    const articles = Array.from(document.querySelectorAll('article[data-testid="tweet"]'));
    let mainArticle = null;
    if (statusId) {
      mainArticle = articles.find((art) => Boolean(art.querySelector(`a[href*="/status/${statusId}"]`))) || null;
    }
    if (!mainArticle) {
      mainArticle = articles[0] || null;
    }
    if (!mainArticle) {
      return { ok: false, error: '未能加载 X 帖子内容（可能需要登录或页面为空）' };
    }

    const userNameEl = mainArticle.querySelector('[data-testid="User-Name"]');
    const userText = (userNameEl?.innerText || '').replace(/\s+/g, ' ').trim();
    const tweetTextNodes = Array.from(mainArticle.querySelectorAll('[data-testid="tweetText"]'));
    const primaryTextEl = tweetTextNodes[0] || null;
    const primaryText = cleanXRichText(primaryTextEl);
    if (primaryText) {
      lines.push(primaryText);
    }

    const quoteTextEl = tweetTextNodes.length > 1 ? tweetTextNodes[1] : null;
    const quoteText = cleanXRichText(quoteTextEl);
    if (quoteText) {
      lines.push(quoteText.split('\n').map((l) => `> ${l}`).join('\n'));
    }

    const seenPhotos = new Set();
    for (const photo of mainArticle.querySelectorAll('[data-testid="tweetPhoto"]')) {
      const img = photo.querySelector('img');
      if (!img || isXDecorativeImg(img)) continue;
      const src = img.currentSrc || img.src || '';
      if (seenPhotos.has(src)) continue;
      seenPhotos.add(src);
      const key = `img_${images.length + 1}`;
      const captured = await captureImageFromBlock(photo, key, images.length + 1);
      if (captured) {
        images.push(captured);
        lines.push(`![${captured.alt}](__MEMOS_IMG_${key}__)`);
      }
    }

    const firstLine = primaryText.split('\n').map((l) => l.trim()).find(Boolean) || '';
    const title = firstLine
      ? (firstLine.length > 48 ? `${firstLine.slice(0, 48)}…` : firstLine)
      : (userText ? `${userText} 的 X 帖子` : (document.title || 'X 帖子'));

    return {
      ok: true,
      title,
      markdown: lines.join('\n\n'),
      images,
      sourceUrl: location.href,
    };
  }

  const BLOCK_TAG_SET = new Set([
    'p', 'section', 'div', 'article', 'main', 'header', 'figure', 'figcaption',
    'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'blockquote', 'pre', 'ul', 'ol', 'li', 'table', 'hr',
  ]);
  const SKIP_TAG_SET = new Set([
    'script', 'style', 'noscript', 'svg', 'canvas', 'iframe',
    'mp-style-type', 'mp-common-mpaudio', 'mpvoice', 'qqmusic',
    'button', 'nav', 'footer', 'aside', 'form', 'input', 'textarea', 'select',
  ]);

  function shouldSkipArticleElement(el, rootEl) {
    if (!el || el.nodeType !== 1) return false;
    const tag = el.tagName.toLowerCase();
    if (SKIP_TAG_SET.has(tag)) return true;
    if (el === rootEl) return false;
    const id = (el.id || '').toLowerCase();
    const cls = (typeof el.className === 'string' ? el.className : '').toLowerCase();
    if (
      id === 'js_pc_qr_code' ||
      id === 'js_tags' ||
      id === 'js_view_source' ||
      cls.includes('qr_code_pc') ||
      cls.includes('rich_media_tool') ||
      cls.includes('wx_follow_context') ||
      cls.includes('mp_profile_iframe_wrp') ||
      cls.includes('js_audio_frame')
    ) {
      return true;
    }
    const inlineStyle = (el.getAttribute('style') || '').toLowerCase();
    if (/display\s*:\s*none/.test(inlineStyle)) return true;
    return false;
  }

  function resolveChildTextStyle(el, inherited) {
    let bold = Boolean(inherited && inherited.bold);
    let italic = Boolean(inherited && inherited.italic);
    const tag = el.tagName.toLowerCase();
    if (tag === 'b' || tag === 'strong') bold = true;
    if (tag === 'i' || tag === 'em') italic = true;
    const style = (el.getAttribute('style') || '').toLowerCase();
    if (style) {
      const fw = style.match(/font-weight\s*:\s*([^;]+)/);
      if (fw) {
        const v = fw[1].trim();
        if (v === 'bold' || v === 'bolder' || /^(?:600|700|800|900)$/.test(v)) bold = true;
        else if (v === 'normal' || v === 'lighter' || /^(?:100|200|300|400|500)$/.test(v)) bold = false;
      }
      const fs = style.match(/font-style\s*:\s*([^;]+)/);
      if (fs) {
        const v = fs[1].trim();
        if (v === 'italic' || v === 'oblique') italic = true;
        else if (v === 'normal') italic = false;
      }
    }
    return { bold, italic };
  }

  function serializeInlineDomNode(node, state, rootEl) {
    if (!node) return '';
    if (node.nodeType === 3) {
      const raw = (node.nodeValue || '')
        .replace(/[\u200B-\u200D\uFEFF]/g, '')
        .replace(/\u00A0/g, ' ')
        .replace(/[ \t\r\n]+/g, ' ');
      if (!raw) return '';
      const core = raw.trim();
      if (!core) return ' ';
      const lead = /^\s/.test(raw) ? ' ' : '';
      const trail = /\s$/.test(raw) ? ' ' : '';
      if (state.bold && state.italic) return `${lead}***${core}***${trail}`;
      if (state.bold) return `${lead}**${core}**${trail}`;
      if (state.italic) return `${lead}*${core}*${trail}`;
      return `${lead}${core}${trail}`;
    }
    if (node.nodeType !== 1) return '';
    if (shouldSkipArticleElement(node, rootEl)) return '';
    const tag = node.tagName.toLowerCase();
    if (tag === 'img') return '';
    if (tag === 'br') return '\n';
    if (tag === 'code') {
      const t = (node.textContent || '').replace(/[\u200B-\u200D\uFEFF]/g, '').trim();
      return t ? '`' + t.replace(/`/g, "'") + '`' : '';
    }
    if (tag === 'a') {
      const nextState = resolveChildTextStyle(node, state);
      const label = Array.from(node.childNodes)
        .map((c) => serializeInlineDomNode(c, nextState, rootEl))
        .join('')
        .replace(/\*\*\*\*/g, '')
        .replace(/\s+/g, ' ')
        .trim();
      const href = decodeHref(node.getAttribute('href') || '');
      if (label && href && !href.toLowerCase().startsWith('javascript:')) {
        return `[${label}](${href})`;
      }
      return label;
    }
    const nextState = resolveChildTextStyle(node, state);
    return Array.from(node.childNodes)
      .map((c) => serializeInlineDomNode(c, nextState, rootEl))
      .join('');
  }

  function finalizeInlineMarkdown(raw) {
    if (!raw) return '';
    let out = raw;
    let prev = '';
    while (out !== prev) {
      prev = out;
      out = out.replace(/\*\*\*\*/g, '');
    }
    return out
      .split('\n')
      .map((line) => line.replace(/[ \t]+/g, ' ').trim())
      .filter((line, idx, arr) => line.length > 0 || (idx > 0 && idx < arr.length - 1))
      .join('\n')
      .trim();
  }

  function hasChildBlockElement(el, rootEl) {
    for (const child of el.children) {
      if (shouldSkipArticleElement(child, rootEl)) continue;
      const t = child.tagName.toLowerCase();
      if (BLOCK_TAG_SET.has(t)) return true;
      if (hasChildBlockElement(child, rootEl)) return true;
    }
    return false;
  }

  function splitInlineNodesAroundImages(nodes, rootEl) {
    const segments = [];
    let currentInline = [];

    function walk(node, inherited) {
      if (!node) return;
      if (node.nodeType === 3) {
        const piece = serializeInlineDomNode(node, inherited, rootEl);
        if (piece) currentInline.push(piece);
        return;
      }
      if (node.nodeType !== 1) return;
      if (shouldSkipArticleElement(node, rootEl)) return;
      const tag = node.tagName.toLowerCase();
      if (tag === 'img') {
        const flushed = finalizeInlineMarkdown(currentInline.join(''));
        currentInline = [];
        if (flushed) segments.push({ kind: 'text', text: flushed });
        segments.push({ kind: 'img', el: node });
        return;
      }
      if (tag === 'br' || tag === 'code' || tag === 'a') {
        const piece = serializeInlineDomNode(node, inherited, rootEl);
        if (piece) currentInline.push(piece);
        return;
      }
      if (!node.querySelector || !node.querySelector('img')) {
        const piece = serializeInlineDomNode(node, inherited, rootEl);
        if (piece) currentInline.push(piece);
        return;
      }
      const nextState = resolveChildTextStyle(node, inherited);
      for (const child of node.childNodes) {
        walk(child, nextState);
      }
    }

    for (const n of nodes) {
      walk(n, { bold: false, italic: false });
    }
    const tail = finalizeInlineMarkdown(currentInline.join(''));
    if (tail) segments.push({ kind: 'text', text: tail });
    return segments;
  }

  async function extractStructuredArticle(root, docTitle) {
    const images = [];
    const lines = [];
    const seenImgUrls = new Set();

    async function captureImgOnce(imgEl) {
      if (!imgEl || isDecorativeArticleImg(imgEl)) return null;
      const resolvedUrl = resolveRealImageUrl(imgEl);
      if (resolvedUrl && seenImgUrls.has(resolvedUrl)) return null;
      const key = `img_${images.length + 1}`;
      const captured = await captureImageElement(imgEl, key, images.length + 1);
      if (captured) {
        if (resolvedUrl) seenImgUrls.add(resolvedUrl);
        images.push(captured);
        return `![${captured.alt}](__MEMOS_IMG_${key}__)`;
      }
      return null;
    }

    async function emitInlineNodes(nodes, targetLines) {
      const segments = splitInlineNodesAroundImages(nodes, root);
      for (const seg of segments) {
        if (seg.kind === 'img') {
          const mdImg = await captureImgOnce(seg.el);
          if (mdImg) targetLines.push(mdImg);
        } else if (seg.text) {
          targetLines.push(seg.text);
        }
      }
    }

    async function visitNode(el, targetLines) {
      if (!el || el.nodeType !== 1 || shouldSkipArticleElement(el, root)) return;
      const tag = el.tagName.toLowerCase();

      if (tag === 'hr') {
        targetLines.push('---');
        return;
      }

      if (tag === 'img') {
        const mdImg = await captureImgOnce(el);
        if (mdImg) targetLines.push(mdImg);
        return;
      }

      if (tag === 'pre') {
        const codeEls = el.querySelectorAll('code');
        let rawCode = '';
        if (codeEls.length > 1) {
          rawCode = Array.from(codeEls).map((c) => c.textContent || '').join('\n');
        } else {
          rawCode = el.innerText || el.textContent || '';
        }
        const cleanedCode = rawCode.replace(/[\u200B-\u200D\uFEFF]/g, '').replace(/\s+$/, '');
        if (cleanedCode.trim()) {
          targetLines.push('```\n' + cleanedCode + '\n```');
        }
        return;
      }

      if (tag === 'table') {
        const rows = Array.from(el.querySelectorAll('tr'));
        if (rows.length > 0) {
          const mdRows = rows.map((tr) => {
            const cells = Array.from(tr.querySelectorAll('th, td')).map((td) =>
              (td.innerText || td.textContent || '')
                .replace(/[\u200B-\u200D\uFEFF]/g, '')
                .replace(/\r?\n+/g, ' ')
                .replace(/\|/g, '\\|')
                .trim()
            );
            return `| ${cells.join(' | ')} |`;
          });
          const colCount = Math.max(1, rows[0].querySelectorAll('th, td').length);
          const sep = `| ${Array(colCount).fill('---').join(' | ')} |`;
          mdRows.splice(1, 0, sep);
          targetLines.push(mdRows.join('\n'));
        }
        return;
      }

      if (tag === 'ul' || tag === 'ol') {
        const ordered = tag === 'ol';
        const liNodes = Array.from(el.children).filter((c) => c.tagName && c.tagName.toLowerCase() === 'li');
        const listItems = [];
        const trailingMedia = [];
        let itemIdx = 1;
        for (const li of liNodes) {
          const liParts = [];
          await emitInlineNodes(Array.from(li.childNodes), liParts);
          const textParts = [];
          for (const part of liParts) {
            if (part.startsWith('![')) trailingMedia.push(part);
            else textParts.push(part.replace(/\n+/g, ' ').trim());
          }
          const combined = textParts.filter(Boolean).join(' ').trim();
          if (combined) {
            listItems.push(ordered ? `${itemIdx++}. ${combined}` : `- ${combined}`);
          }
        }
        if (listItems.length > 0) targetLines.push(listItems.join('\n'));
        for (const m of trailingMedia) targetLines.push(m);
        return;
      }

      if (tag === 'blockquote') {
        const innerLines = [];
        if (hasChildBlockElement(el, root)) {
          await visitContainerChildren(el, innerLines);
        } else {
          await emitInlineNodes(Array.from(el.childNodes), innerLines);
        }
        const quoteLines = [];
        for (const l of innerLines) {
          if (l.startsWith('![')) {
            if (quoteLines.length) {
              targetLines.push(quoteLines.join('\n'));
              quoteLines.length = 0;
            }
            targetLines.push(l);
          } else {
            for (const sub of l.split('\n')) {
              quoteLines.push(`> ${sub}`);
            }
          }
        }
        if (quoteLines.length) targetLines.push(quoteLines.join('\n'));
        return;
      }

      if (/^h[1-6]$/.test(tag)) {
        const level = Number(tag.slice(1));
        const hParts = [];
        await emitInlineNodes(Array.from(el.childNodes), hParts);
        for (const part of hParts) {
          if (part.startsWith('![')) {
            targetLines.push(part);
          } else {
            const cleanH = part.replace(/^\*\*(.+)\*\*$/, '$1').replace(/\n+/g, ' ').trim();
            if (cleanH && cleanH !== docTitle) {
              targetLines.push(`${'#'.repeat(level)} ${cleanH}`);
            }
          }
        }
        return;
      }

      if (hasChildBlockElement(el, root)) {
        await visitContainerChildren(el, targetLines);
      } else {
        await emitInlineNodes(Array.from(el.childNodes), targetLines);
      }
    }

    async function visitContainerChildren(container, targetLines) {
      let inlineBuf = [];
      for (const child of container.childNodes) {
        if (child.nodeType === 1) {
          if (shouldSkipArticleElement(child, root)) continue;
          const childTag = child.tagName.toLowerCase();
          if (BLOCK_TAG_SET.has(childTag) || hasChildBlockElement(child, root)) {
            if (inlineBuf.length > 0) {
              await emitInlineNodes(inlineBuf, targetLines);
              inlineBuf = [];
            }
            await visitNode(child, targetLines);
            continue;
          }
        }
        inlineBuf.push(child);
      }
      if (inlineBuf.length > 0) {
        await emitInlineNodes(inlineBuf, targetLines);
      }
    }

    await visitContainerChildren(root, lines);

    return {
      ok: true,
      title: docTitle,
      markdown: lines.join('\n\n'),
      images,
      sourceUrl: location.href,
    };
  }

  async function extractWeixinArticle() {
    if (/wappoc_appmsgcaptcha/i.test(location.pathname)) {
      return null;
    }
    for (let i = 0; i < 30; i++) {
      const contentEl = document.querySelector('#js_content');
      if (contentEl && (contentEl.children.length > 0 || (contentEl.textContent || '').trim().length > 0)) {
        break;
      }
      await sleep(200);
    }
    if (/wappoc_appmsgcaptcha/i.test(location.pathname)) {
      return null;
    }
    const root = document.querySelector('#js_content, .rich_media_content');
    if (!root) {
      return extractGenericArticle();
    }
    const titleEl = document.querySelector('#activity-name, .rich_media_title, h1');
    const title = (
      (titleEl && (titleEl.innerText || titleEl.textContent)) ||
      document.title ||
      '导入的公众号文章'
    )
      .replace(/[\u200B-\u200D\uFEFF\r\n]+/g, ' ')
      .trim() || '导入的公众号文章';

    const author = (
      (document.querySelector('#js_name')?.textContent || '').trim() ||
      (document.querySelector('#js_author_name')?.textContent || '').trim()
    )
      .replace(/[\u200B-\u200D\uFEFF\r\n]+/g, ' ')
      .trim();

    const result = await extractStructuredArticle(root, title);
    if (author) {
      result.author = author;
    }
    return result;
  }

  async function extractGenericArticle() {
    const root =
      document.querySelector('#js_content, article, main, .rich_media_content, .post-content, .article-content, .entry-content, .markdown-body') ||
      document.body;
    const title = (
      document.querySelector('#activity-name, h1')?.innerText ||
      document.title ||
      '导入的网页文章'
    )
      .replace(/[\u200B-\u200D\uFEFF\r\n]+/g, ' ')
      .trim() || '导入的网页文章';

    return extractStructuredArticle(root, title);
  }

  async function run() {
    try {
      while (document.readyState !== 'complete') {
        await sleep(200);
      }
      await sleep(1800);

      const isWeixin =
        /(?:^|\.)mp\.weixin\.qq\.com$/i.test(location.hostname) ||
        Boolean(document.querySelector('#js_content'));

      if (isWeixin) {
        const res = await extractWeixinArticle();
        if (res) {
          await sendPayload(res);
        }
        return;
      }

      const isFeishu =
        location.hostname.includes('feishu.cn') ||
        location.hostname.includes('larksuite.com') ||
        Boolean(document.querySelector('[data-block-id]'));

      if (isFeishu) {
        for (let i = 0; i < 45; i++) {
          if (document.querySelectorAll('[data-block-id]').length >= 2) break;
          await sleep(250);
        }
        if (document.querySelectorAll('[data-block-id]').length >= 2) {
          const res = await extractFeishuDocx();
          await sendPayload(res);
          return;
        }
      }

      const isX = /(?:^|\.)(?:x|twitter)\.com$/i.test(location.hostname);
      if (isX) {
        for (let i = 0; i < 40; i++) {
          if (document.querySelector('[data-testid="tweetText"], [data-testid="twitterArticleReadView"], [data-testid="twitter-article-title"], article[data-testid="tweet"]')) {
            break;
          }
          await sleep(250);
        }
        await sleep(600);
        const res = await extractXPost();
        await sendPayload(res);
        return;
      }

      const res = await extractGenericArticle();
      await sendPayload(res);
    } catch (err) {
      await sendPayload({
        ok: false,
        error: err && err.message ? err.message : String(err),
      });
    }
  }

  void run();
})();
"#;
    script
        .replace("__MEMOS_PORT__", &port.to_string())
        .replace("__MEMOS_INCLUDE_IMAGES__", if include_images { "true" } else { "false" })
}

#[cfg(not(target_os = "android"))]
fn parse_payload(raw: &str) -> Result<UrlImportResult, String> {
    let parsed: JsImportPayload =
        serde_json::from_str(raw).map_err(|e| format!("解析导入数据失败: {e}"))?;
    if !parsed.ok {
        return Err(parsed.error.unwrap_or_else(|| "网页内容提取失败".into()));
    }
    let markdown = parsed.markdown.unwrap_or_default().trim().to_string();
    if markdown.is_empty() {
        return Err("未能从该链接提取到正文内容（可能需要登录或页面为空）".into());
    }
    let author = parsed
        .author
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    Ok(UrlImportResult {
        title: parsed.title.unwrap_or_else(|| "导入文档".into()),
        author,
        markdown,
        images: parsed.images.unwrap_or_default(),
        source_url: parsed.source_url.unwrap_or_default(),
    })
}

#[cfg(not(target_os = "android"))]
fn read_http_post_body(mut stream: std::net::TcpStream) -> Option<String> {
    let _ = stream.set_nonblocking(false);
    let _ = stream.set_read_timeout(Some(Duration::from_secs(10)));
    let mut buf = Vec::new();
    let mut temp = [0u8; 16384];
    let mut header_end = None;
    let mut content_length = 0usize;

    loop {
        match stream.read(&mut temp) {
            Ok(0) => break,
            Ok(n) => {
                buf.extend_from_slice(&temp[..n]);
                if header_end.is_none() {
                    if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                        let end = pos + 4;
                        header_end = Some(end);
                        let headers = String::from_utf8_lossy(&buf[..end]);
                        if headers.starts_with("OPTIONS ") {
                            let resp = "HTTP/1.1 204 No Content\r\nAccess-Control-Allow-Origin: *\r\nAccess-Control-Allow-Methods: POST, OPTIONS\r\nAccess-Control-Allow-Headers: Content-Type\r\nAccess-Control-Allow-Private-Network: true\r\nContent-Length: 0\r\n\r\n";
                            let _ = stream.write_all(resp.as_bytes());
                            return None;
                        }
                        for line in headers.lines() {
                            if let Some((k, v)) = line.split_once(':') {
                                if k.trim().eq_ignore_ascii_case("content-length") {
                                    content_length = v.trim().parse::<usize>().unwrap_or(0);
                                }
                            }
                        }
                    }
                }
                if let Some(end) = header_end {
                    if buf.len() >= end + content_length {
                        break;
                    }
                }
            }
            Err(ref e)
                if e.kind() == std::io::ErrorKind::WouldBlock
                    || e.kind() == std::io::ErrorKind::Interrupted =>
            {
                std::thread::sleep(Duration::from_millis(10));
            }
            Err(_) => break,
        }
    }

    let end = header_end?;
    if buf.len() < end {
        return None;
    }
    let body = String::from_utf8_lossy(&buf[end..]).to_string();
    let resp = "HTTP/1.1 200 OK\r\nAccess-Control-Allow-Origin: *\r\nContent-Length: 2\r\n\r\nOK";
    let _ = stream.write_all(resp.as_bytes());
    if body.trim().is_empty() {
        None
    } else {
        Some(body)
    }
}

#[cfg(not(target_os = "android"))]
#[tauri::command]
pub async fn import_url_markdown(app: AppHandle, url: String) -> Result<UrlImportResult, String> {
    import_url_with_options(app, url, true).await
}

#[cfg(not(target_os = "android"))]
pub(crate) async fn import_url_with_options(
    app: AppHandle,
    url: String,
    include_images: bool,
) -> Result<UrlImportResult, String> {
    let trimmed = url.trim();
    let parsed_url = tauri::Url::parse(trimmed).map_err(|_| "请输入有效的 http:// 或 https:// 链接")?;
    if !matches!(parsed_url.scheme(), "http" | "https") || parsed_url.host_str().is_none() {
        return Err("仅支持 http:// 或 https:// 链接".into());
    }

    let listener = TcpListener::bind("127.0.0.1:0").map_err(|e| format!("启动本地导入通道失败: {e}"))?;
    let port = listener.local_addr().map_err(|e| e.to_string())?.port();
    let _ = listener.set_nonblocking(true);

    let result_slot: Arc<Mutex<Option<Result<UrlImportResult, String>>>> = Arc::new(Mutex::new(None));
    let nav_slot = Arc::clone(&result_slot);

    let label = format!("url-importer-{}", std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0));

    let script = build_extractor_script(port, include_images);
    let window = WebviewWindowBuilder::new(&app, &label, WebviewUrl::External(parsed_url))
        .title("正在导入文档与图片（完成后自动关闭）…")
        .inner_size(920.0, 680.0)
        .center()
        .focused(false)
        .initialization_script(&script)
        .on_navigation(move |nav_url| {
            if nav_url.host_str() == Some("memos-import.localhost") {
                if let Some((_, val)) = nav_url.query_pairs().find(|(k, _)| k == "payload") {
                    if let Ok(mut guard) = nav_slot.lock() {
                        *guard = Some(parse_payload(&val));
                    }
                }
                return false;
            }
            true
        })
        .build()
        .map_err(|e| format!("创建导入窗口失败: {e}"))?;

    let deadline = Instant::now() + Duration::from_secs(75);
    let poll_result = tauri::async_runtime::spawn_blocking(move || {
        while Instant::now() < deadline {
            if let Ok((stream, _)) = listener.accept() {
                if let Some(body) = read_http_post_body(stream) {
                    if let Ok(mut guard) = result_slot.lock() {
                        *guard = Some(parse_payload(&body));
                    }
                    break;
                }
            }
            if let Ok(guard) = result_slot.lock() {
                if guard.is_some() {
                    break;
                }
            }
            std::thread::sleep(Duration::from_millis(80));
        }
        result_slot
            .lock()
            .ok()
            .and_then(|mut g| g.take())
            .unwrap_or_else(|| Err("导入超时，请检查网络连接或链接是否可访问".into()))
    })
    .await
    .map_err(|e| format!("等待导入结果失败: {e}"))?;

    let _ = window.close();
    match poll_result {
        Ok(mut result) => {
            if !include_images {
                for img in result.images.drain(..) {
                    result.markdown =
                        strip_unresolved_image_placeholder(&result.markdown, &img.alt, &img.key);
                }
            } else if result.images.iter().any(|img| img.base64_data.is_empty()) {
                result = tauri::async_runtime::spawn_blocking(move || {
                    fill_missing_remote_images(&mut result);
                    result
                })
                .await
                .map_err(|e| format!("下载文章配图失败: {e}"))?;
            }
            Ok(result)
        }
        Err(err) => Err(err),
    }
}

#[cfg(not(target_os = "android"))]
const MAX_IMPORT_IMAGE_BYTES: usize = 10 * 1024 * 1024;

#[cfg(not(target_os = "android"))]
fn detect_image_mime(bytes: &[u8]) -> Option<&'static str> {
    if bytes.len() < 12 || bytes.len() > MAX_IMPORT_IMAGE_BYTES {
        return None;
    }
    if bytes.starts_with(&[0xFF, 0xD8, 0xFF]) {
        return Some("image/jpeg");
    }
    if bytes.starts_with(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]) {
        return Some("image/png");
    }
    if bytes.starts_with(b"RIFF") && &bytes[8..12] == b"WEBP" {
        return Some("image/webp");
    }
    if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        return Some("image/gif");
    }
    None
}

#[cfg(not(target_os = "android"))]
fn encode_base64(bytes: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(((bytes.len() + 2) / 3) * 4);
    for chunk in bytes.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = if chunk.len() > 1 { chunk[1] as u32 } else { 0 };
        let b2 = if chunk.len() > 2 { chunk[2] as u32 } else { 0 };
        let triple = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((triple >> 18) & 0x3F) as usize] as char);
        out.push(TABLE[((triple >> 12) & 0x3F) as usize] as char);
        if chunk.len() > 1 {
            out.push(TABLE[((triple >> 6) & 0x3F) as usize] as char);
        } else {
            out.push('=');
        }
        if chunk.len() > 2 {
            out.push(TABLE[(triple & 0x3F) as usize] as char);
        } else {
            out.push('=');
        }
    }
    out
}

#[cfg(not(target_os = "android"))]
fn is_allowed_public_image_url(url: &tauri::Url) -> bool {
    if !matches!(url.scheme(), "http" | "https") {
        return false;
    }
    let Some(host) = url.host_str() else {
        return false;
    };
    let lower = host.trim_matches(['[', ']']).to_ascii_lowercase();
    if lower.is_empty() || lower == "localhost" || lower.ends_with(".localhost") || lower.ends_with(".local") {
        return false;
    }
    if let Ok(ip) = lower.parse::<std::net::IpAddr>() {
        return match ip {
            std::net::IpAddr::V4(v4) => {
                !(v4.is_private()
                    || v4.is_loopback()
                    || v4.is_link_local()
                    || v4.is_broadcast()
                    || v4.is_unspecified())
            }
            std::net::IpAddr::V6(v6) => !(v6.is_loopback() || v6.is_unspecified()),
        };
    }
    true
}

#[cfg(not(target_os = "android"))]
fn curl_fetch_image_bytes(url: &tauri::Url, referer: Option<&str>) -> Option<Vec<u8>> {
    let host = url.host_str()?;
    let mut cmd = std::process::Command::new("curl");
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000);
    }
    cmd.args([
        "-q",
        "-fsSL",
        "--proto",
        "=http,https",
        "--proto-redir",
        "=http,https",
        "--max-redirs",
        "4",
        "--connect-timeout",
        "8",
        "--max-time",
        "18",
        "--max-filesize",
        &MAX_IMPORT_IMAGE_BYTES.to_string(),
        "-A",
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15",
    ]);
    if let Ok(Some(proxy)) = crate::webdav_proxy::system_proxy_for(host) {
        cmd.args(["--proxy", &proxy]);
    }
    if let Some(r) = referer {
        if !r.is_empty() {
            cmd.args(["-e", r]);
        }
    }
    cmd.arg(url.as_str());
    let output = cmd.output().ok()?;
    if !output.status.success() {
        return None;
    }
    Some(output.stdout)
}

#[cfg(not(target_os = "android"))]
fn download_remote_image(raw_url: &str, source_url: &str) -> Option<(&'static str, String)> {
    let parsed = tauri::Url::parse(raw_url.trim()).ok()?;
    if !is_allowed_public_image_url(&parsed) {
        return None;
    }
    let host = parsed.host_str().unwrap_or_default().to_ascii_lowercase();
    let is_weixin_cdn = host.ends_with("qpic.cn") || host.ends_with("qq.com");
    let valid_source_ref = tauri::Url::parse(source_url.trim())
        .ok()
        .filter(|u| matches!(u.scheme(), "http" | "https"))
        .map(|u| u.to_string());

    let attempts: [Option<&str>; 2] = if is_weixin_cdn {
        [None, valid_source_ref.as_deref()]
    } else {
        [valid_source_ref.as_deref(), None]
    };

    for referer in attempts {
        if let Some(bytes) = curl_fetch_image_bytes(&parsed, referer) {
            if let Some(mime) = detect_image_mime(&bytes) {
                if bytes.len() > 64 {
                    return Some((mime, encode_base64(&bytes)));
                }
            }
        }
    }
    None
}

#[cfg(not(target_os = "android"))]
fn strip_unresolved_image_placeholder(markdown: &str, alt: &str, key: &str) -> String {
    let exact = format!("![{alt}](__MEMOS_IMG_{key}__)");
    let mut cleaned = markdown.replace(&exact, "");
    let token = format!("(__MEMOS_IMG_{key}__)");
    while let Some(pos) = cleaned.find(&token) {
        if let Some(bang) = cleaned[..pos].rfind("![") {
            if !cleaned[bang..pos].contains('\n') {
                cleaned.replace_range(bang..pos + token.len(), "");
                continue;
            }
        }
        break;
    }
    while cleaned.contains("\n\n\n") {
        cleaned = cleaned.replace("\n\n\n", "\n\n");
    }
    cleaned.trim().to_string()
}

#[cfg(not(target_os = "android"))]
fn fill_missing_remote_images(result: &mut UrlImportResult) {
    let source_url = result.source_url.clone();
    let mut retained = Vec::with_capacity(result.images.len());
    for mut img in result.images.drain(..) {
        if !img.base64_data.is_empty() {
            retained.push(img);
            continue;
        }
        let fetched = img
            .remote_url
            .as_deref()
            .and_then(|u| download_remote_image(u, &source_url));
        if let Some((mime, b64)) = fetched {
            img.mime_type = mime.to_string();
            img.base64_data = b64;
            retained.push(img);
        } else {
            result.markdown =
                strip_unresolved_image_placeholder(&result.markdown, &img.alt, &img.key);
        }
    }
    result.images = retained;
}

#[cfg(all(test, not(target_os = "android")))]
mod tests {
    use super::*;

    #[test]
    fn encodes_base64_and_detects_image_magic_bytes() {
        assert_eq!(encode_base64(b"Man"), "TWFu");
        assert_eq!(encode_base64(b"Ma"), "TWE=");
        assert_eq!(encode_base64(b"M"), "TQ==");

        let mut jpeg = vec![0xFF, 0xD8, 0xFF, 0xE0];
        jpeg.resize(80, 0);
        assert_eq!(detect_image_mime(&jpeg), Some("image/jpeg"));

        let mut png = vec![0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A];
        png.resize(80, 0);
        assert_eq!(detect_image_mime(&png), Some("image/png"));

        let mut webp = b"RIFF\x00\x00\x00\x00WEBP".to_vec();
        webp.resize(80, 0);
        assert_eq!(detect_image_mime(&webp), Some("image/webp"));
    }

    #[test]
    fn blocks_local_image_urls_and_strips_unresolved_placeholders() {
        let public_wx = tauri::Url::parse("https://mmbiz.qpic.cn/mmbiz_jpg/abc/640?wx_fmt=jpeg").unwrap();
        assert!(is_allowed_public_image_url(&public_wx));

        let loopback = tauri::Url::parse("http://127.0.0.1:8080/a.jpg").unwrap();
        assert!(!is_allowed_public_image_url(&loopback));

        let md = "第一段\n\n![配图 1](__MEMOS_IMG_img_1__)\n\n第二段";
        assert_eq!(
            strip_unresolved_image_placeholder(md, "配图 1", "img_1"),
            "第一段\n\n第二段"
        );
    }
}
