// Fetch a page and return a parsed Document. Two modes:
//  - "fetch": plain HTTP request from the extension (fast; handles GBK/Big5).
//  - "tab":   load the page in a background tab and read the rendered DOM
//             (slower; for sites that build the text with JavaScript or need
//             a browser challenge to pass first).
import { api, sleep } from './util.js';

const MAX_PAGE_BYTES = 15 * 1024 * 1024; // a chapter page is never this big

function sniffCharset(bytes, contentType) {
  const fromHeader = /charset=["']?([\w-]+)/i.exec(contentType || '');
  if (fromHeader) return fromHeader[1].toLowerCase();
  const head = new TextDecoder('latin1').decode(bytes.slice(0, 4096));
  const m = /<meta[^>]+charset=["']?\s*([\w-]+)/i.exec(head);
  if (m) return m[1].toLowerCase();
  return 'utf-8';
}

export function decodeHtml(buffer, contentType) {
  const bytes = new Uint8Array(buffer);
  let charset = sniffCharset(bytes, contentType);
  if (charset === 'gb2312' || charset === 'gbk') charset = 'gb18030';
  let text;
  try { text = new TextDecoder(charset).decode(bytes); } catch { text = new TextDecoder('utf-8').decode(bytes); }
  // Mis-labelled Chinese pages: lots of replacement characters → retry as GB18030.
  const bad = (text.match(/\uFFFD/g) || []).length;
  if (charset === 'utf-8' && bad > 20) {
    const alt = new TextDecoder('gb18030').decode(bytes);
    if ((alt.match(/\uFFFD/g) || []).length < bad / 4) text = alt;
  }
  return text;
}

// DOMParser documents never run scripts or load resources. Links are always
// resolved explicitly against the page URL (see absUrl in extract.js).
export function parseHtml(html) {
  return new DOMParser().parseFromString(html, 'text/html');
}

export class HttpError extends Error {
  constructor(status, url) { super(`HTTP ${status} for ${url}`); this.status = status; }
}

export async function fetchDoc(url, { signal } = {}) {
  const res = await fetch(url, { credentials: 'include', redirect: 'follow', signal, cache: 'no-cache' });
  if (!res.ok) throw new HttpError(res.status, url);
  const type = res.headers.get('content-type') || '';
  if (type && !/html|xml|text\/plain/i.test(type)) throw new Error(`Not a web page (${type.split(';')[0]})`);
  if (Number(res.headers.get('content-length')) > MAX_PAGE_BYTES) throw new Error('Page is too large');
  const buf = await res.arrayBuffer();
  if (buf.byteLength > MAX_PAGE_BYTES) throw new Error('Page is too large');
  const html = decodeHtml(buf, res.headers.get('content-type'));
  return { doc: parseHtml(html, res.url || url), finalUrl: res.url || url };
}

// ---- Background tab rendering ----
export class TabRenderer {
  constructor() { this.tabId = null; }

  async ensureTab(url) {
    if (this.tabId != null) {
      try { await api.tabs.update(this.tabId, { url }); return; } catch { this.tabId = null; }
    }
    const tab = await api.tabs.create({ url, active: false });
    this.tabId = tab.id;
  }

  // Listen before navigating (a cached page can finish loading before
  // tabs.update/create resolves), and give up early when the job is paused.
  waitComplete(signal, timeoutMs = 45000) {
    let listener, t, onAbort;
    const promise = new Promise((resolve, reject) => {
      const cleanup = () => { api.tabs.onUpdated.removeListener(listener); clearTimeout(t); signal?.removeEventListener('abort', onAbort); };
      listener = (id, info) => { if (id === this.tabId && info.status === 'complete') { cleanup(); resolve(); } };
      onAbort = () => { cleanup(); reject(new DOMException('Aborted', 'AbortError')); };
      t = setTimeout(() => { cleanup(); resolve(); }, timeoutMs);
      api.tabs.onUpdated.addListener(listener);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
    return promise;
  }

  async render(url, { signal, settleMs = 1500 } = {}) {
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    const loaded = this.waitComplete(signal);
    try {
      await this.ensureTab(url);
    } catch (e) {
      loaded.catch(() => {});
      throw e;
    }
    await loaded;
    await sleep(settleMs, signal);
    const [res] = await api.scripting.executeScript({
      target: { tabId: this.tabId },
      func: () => ({ html: document.documentElement.outerHTML, url: location.href }),
    });
    const { html, url: finalUrl } = res.result;
    return { doc: parseHtml(html, finalUrl), finalUrl };
  }

  async close() {
    if (this.tabId != null) { try { await api.tabs.remove(this.tabId); } catch { /* already closed */ } }
    this.tabId = null;
  }
}

// Read the DOM of an already-open tab (used for the page the user is on).
export async function readTabDoc(tabId) {
  const [res] = await api.scripting.executeScript({
    target: { tabId },
    func: () => ({ html: document.documentElement.outerHTML, url: location.href, title: document.title }),
  });
  const { html, url } = res.result;
  return { doc: parseHtml(html, url), finalUrl: url };
}
