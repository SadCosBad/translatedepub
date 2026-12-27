// Content extraction heuristics. Pure DOM functions: they take a Document
// (from DOMParser or the live page) and the page URL, so they work both in the
// extension pages and in an injected content script, and can be unit-tested.

const KNOWN_CONTENT_SELECTORS = [
  '#chaptercontent', '#chapterContent', '#chapter-content', '#chapter_content',
  '#htmlContent', '#txtContent', '#TextContent', '#BookText', '#booktxt',
  '#content', '#nr1', '#nr', '#acontent', '#novelcontent', '#chr-content',
  '.read-content', '.readcontent', '.chapter-content', '.chapter_content',
  '.reading-content', '.txtnav', '.chr-c', '.text-content', '.novel-content',
  '.entry-content', '.post-content', '.article-content', 'article', 'main',
];

const REMOVE_SELECTORS = [
  'script', 'style', 'noscript', 'iframe', 'object', 'embed', 'form', 'button',
  'input', 'select', 'textarea', 'nav', 'header', 'footer', 'aside', 'ins',
  'svg', 'canvas', 'template', '[hidden]', '[aria-hidden="true"]',
  '.ads', '.ad', '.adsbygoogle', '.advert', '.advertisement', '.share', '.social',
  '.comments', '#comments', '.breadcrumb', '.pagination', '.pager',
];

// Short lines that are typical site watermarks / navigation on novel sites.
const JUNK_LINE = new RegExp([
  '请记住', '记住本站', '一秒记住', '天才一秒', '最新网址', '最新章节', '笔趣阁', '手机版',
  '手机阅读', '手机用户', '本站', '域名', '收藏本站', '加入书签', '投推荐票', '章节错误',
  '点此举报', '请收藏', '本章未完', '点击下一页', '继续阅读', '上一章', '下一章', '返回目录',
  '章节目录', '推荐阅读', '无弹窗', '全文阅读', '更新最快', 'https?://', 'www\\.',
  '\\.(com|net|org|cc|la|info|xyz|co)\\b', 'previous chapter', 'next chapter',
  'table of contents', 'report chapter',
].join('|'), 'i');

const BLOCK_TAGS = new Set(['P', 'DIV', 'BR', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'LI', 'BLOCKQUOTE',
  'SECTION', 'ARTICLE', 'TR', 'DD', 'DT', 'PRE', 'HR', 'TABLE', 'UL', 'OL']);

export function absUrl(href, base) {
  try { return new URL(href, base).href; } catch { return null; }
}

function textLen(s) { return (s || '').replace(/\s+/g, '').length; }

function linkTextLen(el) {
  let n = 0;
  for (const a of el.querySelectorAll('a')) n += textLen(a.textContent);
  return n;
}

// Score elements by how much "direct" prose they contain.
function scoreBest(doc) {
  const body = doc.body;
  if (!body) return null;
  let best = null, bestScore = 0;
  const candidates = body.querySelectorAll('div, article, section, main, td, dd');
  for (const el of candidates) {
    let direct = 0, brs = 0, ps = 0;
    for (const n of el.childNodes) {
      if (n.nodeType === 3) direct += textLen(n.nodeValue);
      else if (n.nodeType === 1) {
        const t = n.tagName;
        if (t === 'P') { direct += textLen(n.textContent); ps++; }
        else if (t === 'BR') brs++;
        else if (t === 'SPAN' || t === 'FONT' || t === 'EM' || t === 'STRONG' || t === 'B' || t === 'I') direct += textLen(n.textContent);
      }
    }
    if (direct < 50) continue;
    const total = textLen(el.textContent) || 1;
    const linkDensity = linkTextLen(el) / total;
    const score = direct * (1 - linkDensity) * (1 + Math.min(brs + ps, 50) / 100);
    if (score > bestScore) { bestScore = score; best = el; }
  }
  return best;
}

export function findContentElement(doc, contentSelector) {
  if (contentSelector) {
    try {
      const el = doc.querySelector(contentSelector);
      if (el) return el;
    } catch { /* invalid selector: fall through to heuristics */ }
  }
  for (const sel of KNOWN_CONTENT_SELECTORS) {
    const el = doc.querySelector(sel);
    if (!el) continue;
    const total = textLen(el.textContent);
    if (total > 200 && linkTextLen(el) / total < 0.3) {
      // Prefer the scored best if it is a descendant (more precise container).
      const scored = scoreBest(doc);
      if (scored && el.contains(scored) && textLen(scored.textContent) > total * 0.6) return scored;
      return el;
    }
  }
  return scoreBest(doc) || doc.body;
}

// Turn an element into clean paragraphs (array of strings).
// Remove inline badges whose whole text is a number, e.g. the paragraph
// comment counters ("段评") that Qidian and similar sites append to each line.
function stripCounters(root) {
  for (const n of root.querySelectorAll('span, i, em, sup, sub, a, b, small, button')) {
    const t = (n.textContent || '').trim();
    if (/^\d{1,6}\+?$/.test(t) && n.parentElement && n.parentElement.textContent.trim().length > t.length) n.remove();
  }
  return root;
}

export function cleanHeadingText(h) {
  const c = stripCounters(h.cloneNode(true));
  return c.textContent.replace(/\s+/g, ' ').trim();
}

export function elementToParagraphs(el, { junkRegex } = {}) {
  if (!el) return [];
  const clone = el.cloneNode(true);
  for (const sel of REMOVE_SELECTORS) {
    for (const n of clone.querySelectorAll(sel)) n.remove();
  }
  stripCounters(clone);
  const parts = [];
  const walk = (node) => {
    for (const n of node.childNodes) {
      if (n.nodeType === 3) parts.push(n.nodeValue);
      else if (n.nodeType === 1) {
        const block = BLOCK_TAGS.has(n.tagName);
        if (block) parts.push('\n');
        if (n.tagName !== 'BR' && n.tagName !== 'HR') walk(n);
        if (block) parts.push('\n');
      }
    }
  };
  walk(clone);
  let userJunk = null;
  if (junkRegex) { try { userJunk = new RegExp(junkRegex, 'i'); } catch { /* ignore */ } }
  return parts.join('')
    .split(/\n+/)
    .map((s) => s.replace(/[\s\u3000\u00A0]+/g, ' ').trim())
    .filter((s) => s && !/^[\s\p{P}\p{S}]*$/u.test(s))
    .filter((s) => !(s.length < 80 && JUNK_LINE.test(s)))
    .filter((s) => !(userJunk && userJunk.test(s)));
}

// A short "posted on / by" line, e.g. "2019-07-20 作者： 匣中藏剑". Never a
// chapter title, and not part of the story either.
export const META_LINE = /^\s*\d{4}[-/.年]\d{1,2}[-/.月]\d{1,2}日?(\s|$)|^\s*(作者|author|字数|更新时间|发布时间)\s*[:：]|\s(作者|字数|更新时间)\s*[:：]/i;
export const isMetaLine = (t) => String(t).length < 80 && META_LINE.test(String(t));
const CHAPTER_HEADING = /第[\d零〇一二三四五六七八九十百千万两]+[章节回卷话]|chapter\s*\d+|^\d+[.:、]/i;

export function extractTitle(doc, contentEl, titleSelector, paragraphs = []) {
  if (titleSelector) {
    try {
      const t = doc.querySelector(titleSelector)?.textContent?.trim();
      if (t) return t.replace(/\s+/g, ' ');
    } catch { /* ignore */ }
  }
  const hs = [...doc.querySelectorAll('h1, h2, .bookname h1, .title, .chapter-title')]
    .map(cleanHeadingText)
    .filter((t) => t && t.length < 120 && !isMetaLine(t));
  // A heading that looks like a chapter heading wins, then a chapter-like
  // page title or first line of the text, then any other heading.
  const chap = hs.find((t) => CHAPTER_HEADING.test(t));
  if (chap) return chap;
  const docTitle = (doc.title || '').split(/\s*[_|–—-]\s*/)[0].trim();
  if (docTitle && !isMetaLine(docTitle) && CHAPTER_HEADING.test(docTitle)) return docTitle;
  const line = paragraphs.slice(0, 3).find((p) => p.length < 120 && CHAPTER_HEADING.test(p));
  if (line) return line;
  if (hs[0]) return hs[0];
  return (docTitle && !isMetaLine(docTitle) ? docTitle : '') || 'Untitled';
}

const NEXT_TEXT = /^(下一章|下一頁|下一页|下一節|下一节|下章|下页|下一话|下一話|next|next\s*chapter|next\s*page|next\s*[»>→]|[»>→]+|下一章\s*[»>→]?|继续阅读)$/i;
const NEXT_PAGE_TEXT = /^(下一页|下一頁|下页|next\s*page)/i;

// All plausible "next" links on the page, best first.
export function findNextLinks(doc, pageUrl, nextSelector) {
  const out = [];
  const seen = new Set();
  const add = (href, text) => {
    const u = absUrl(href, pageUrl);
    if (!u || !/^https?:/.test(u) || u.split('#')[0] === pageUrl.split('#')[0] || seen.has(u)) return;
    seen.add(u);
    out.push({ url: u, text: (text || '').replace(/\s+/g, ' ').trim() });
  };
  if (nextSelector) {
    try { for (const a of doc.querySelectorAll(nextSelector)) add(a.getAttribute('href'), a.textContent); } catch { /* ignore */ }
    if (out.length) return out;
  }
  for (const a of doc.querySelectorAll('a[rel~="next"], link[rel~="next"]')) add(a.getAttribute('href'), a.textContent || 'next');
  for (const a of doc.querySelectorAll('a[href]')) {
    const text = a.textContent.replace(/\s+/g, ' ').trim();
    if (NEXT_TEXT.test(text) || /^next/i.test(a.id) || /\bnext(_?chapter|_?page)?\b/i.test(typeof a.className === 'string' ? a.className : '')) {
      const u = absUrl(a.getAttribute('href'), pageUrl);
      if (!u) continue;
      // Skip links that go back to the index page (e.g. last chapter's "next" → TOC).
      const path = new URL(u).pathname;
      const last = path.split('/').filter(Boolean).pop() || '';
      if (!/\d/.test(last) && /^(|index|list|catalog|mulu|toc|contents?)(\.\w+)?$/i.test(last)) continue;
      // A parent directory of the current page is the book index, not the next chapter.
      if (path.endsWith('/') && new URL(pageUrl).pathname.startsWith(path)) continue;
      add(a.getAttribute('href'), text);
    }
  }
  return out;
}

export function findNextLink(doc, pageUrl, nextSelector) {
  return findNextLinks(doc, pageUrl, nextSelector)[0] || null;
}

// Is `nextUrl` a continuation page of the same chapter (e.g. 123.html → 123_2.html)?
// `chapterUrl` must be the URL of the chapter's FIRST page.
export function isContinuation(chapterUrl, nextUrl, linkText) {
  const clean = (u) => u.replace(/#.*$/, '').replace(/\?.*$/, '').replace(/\.(html?|php|aspx?)$/i, '');
  const base = clean(chapterUrl);
  const n = clean(nextUrl);
  const m = n.match(/^(.*)[_-](\d{1,3})$/);
  if (m && m[1] === base) return true;
  // Same path, different query string (e.g. ?page=2) and the link says "next page".
  if (n === base && NEXT_PAGE_TEXT.test(linkText || '')) return true;
  return false;
}

// Turn a URL path into a "shape" so that chapter links group together:
// /book/123/4567.html → /book/123/#.html
function urlShape(u) {
  try {
    const url = new URL(u);
    const segs = url.pathname.replace(/\/+$/, '').split('/');
    const last = segs.pop().replace(/\d+/g, '#');
    return url.host + segs.join('/') + '/' + last + (url.search ? '?' + [...url.searchParams.keys()].sort().join('&') : '');
  } catch { return ''; }
}

// Detect a list of chapter links on a table-of-contents page.
export function findChapterLinks(doc, pageUrl) {
  const anchors = [...doc.querySelectorAll('a[href]')];
  const groups = new Map();
  anchors.forEach((a, pos) => {
    const href = a.getAttribute('href');
    if (!href || href.startsWith('#') || /^(javascript|mailto):/i.test(href)) return;
    const url = absUrl(href, pageUrl);
    if (!url || !/^https?:/i.test(url) || url.split('#')[0] === pageUrl.split('#')[0]) return;
    const title = a.textContent.replace(/\s+/g, ' ').trim();
    if (!title) return;
    const shape = urlShape(url);
    if (!groups.has(shape)) groups.set(shape, []);
    groups.get(shape).push({ url: url.split('#')[0], title, pos });
  });
  // Rank groups: many links, chapter-like titles, and digits in the URL.
  let best = null, bestScore = 0;
  for (const [shape, items] of groups) {
    const uniq = new Set(items.map((i) => i.url)).size;
    if (uniq < 3) continue;
    const chapterish = items.filter((i) => /第[\d零〇一二三四五六七八九十百千万两]+[章节回卷话]|chapter|ch\.?\s*\d|^\d+/i.test(i.title)).length;
    const score = uniq * (1 + chapterish / items.length) * (shape.includes('#') ? 1.5 : 1);
    if (score > bestScore) { bestScore = score; best = items; }
  }
  if (!best) return [];
  // Deduplicate keeping the LAST occurrence: many sites show a "latest
  // chapters" block before the full list, so the last occurrence is the
  // one in reading order.
  const lastPos = new Map();
  for (const i of best) lastPos.set(i.url, i);
  return [...lastPos.values()].sort((a, b) => a.pos - b.pos).map(({ url, title }) => ({ url, title }));
}

export function extractBookMeta(doc) {
  const meta = (p) => doc.querySelector(`meta[property="${p}"], meta[name="${p}"]`)?.getAttribute('content')?.trim();
  const title = meta('og:novel:book_name') || meta('og:title') || doc.querySelector('h1')?.textContent?.trim()
    || (doc.title || '').split(/\s*[_|–—-]\s*/)[0].trim() || 'Untitled';
  const author = meta('og:novel:author') || meta('author') || meta('book:author') || '';
  const description = meta('og:description') || meta('description') || '';
  const lang = doc.documentElement?.getAttribute('lang') || '';
  return { title: title.replace(/\s+/g, ' '), author, description, lang };
}

// Text that sites show instead of a paid / locked chapter.
const PAYWALL = /需要订阅后才能阅读|订阅本章|本章为VIP章节|VIP章节[^\n]{0,12}订阅|请(先)?登录后(继续)?阅读|购买本章|解锁本章|This chapter is locked|unlock (this|the) chapter|purchase this chapter|subscribe to (read|continue)/i;

export function detectPaywall(doc) {
  const text = doc.body?.textContent || '';
  return PAYWALL.test(text);
}

// Extract a single chapter page.
export function extractChapter(doc, pageUrl, opts = {}) {
  const el = findContentElement(doc, opts.contentSelector);
  const paragraphs = elementToParagraphs(el, { junkRegex: opts.junkRegex }).filter((p) => !isMetaLine(p));
  const title = extractTitle(doc, el, opts.titleSelector, paragraphs);
  // Drop a leading paragraph that just repeats the title (or is the title line).
  const key = title.replace(/\s/g, '');
  const at = paragraphs.slice(0, 3).findIndex((p) => p.replace(/\s/g, '') === key);
  if (at >= 0) paragraphs.splice(at, 1);
  const nexts = findNextLinks(doc, pageUrl, opts.nextSelector);
  // Only call it locked when the visible text is short (a teaser), so a stray
  // "subscribe" button on a full free chapter does not trigger it.
  const locked = paragraphs.join('').length < 1500 && detectPaywall(doc);
  return { title, paragraphs, next: nexts[0] || null, nexts, locked };
}
