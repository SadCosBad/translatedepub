// Gemini translation client with rate limiting, retry/backoff, model fallback
// and chunking. Uses the public Generative Language REST API with the user's
// own API key (free tier works).
import { sleep } from './util.js';

const API_BASE = 'https://generativelanguage.googleapis.com/v1beta';

// Errors that will not go away by retrying another chunk: stop the whole job
// instead of marking every remaining chapter as failed (and spending quota).
export const FATAL_KINDS = ['auth', 'daily-quota', 'model', 'account'];

export class GeminiError extends Error {
  constructor(message, { status, kind, retryAfterMs } = {}) {
    super(message);
    this.status = status;
    this.kind = kind; // 'auth' | 'daily-quota' | 'rate' | 'server' | 'blocked' | 'bad-request' | 'parse' | 'echo' | 'truncated'
    this.retryAfterMs = retryAfterMs;
  }
}

// Sliding-window limiter shared by all workers. Also supports a global
// cool-down after a 429 so parallel workers back off together.
export class RateLimiter {
  constructor(rpm) { this.setRpm(rpm); this.stamps = []; this.coolUntil = 0; }
  setRpm(rpm) { this.rpm = Math.max(1, Number(rpm) || 10); }
  coolDown(ms) { this.coolUntil = Math.max(this.coolUntil, Date.now() + ms); }
  async acquire(signal, onWait) {
    for (;;) {
      const now = Date.now();
      if (now < this.coolUntil) {
        onWait?.(this.coolUntil - now);
        await sleep(this.coolUntil - now, signal);
        continue;
      }
      this.stamps = this.stamps.filter((t) => now - t < 60000);
      if (this.stamps.length < this.rpm) { this.stamps.push(now); return; }
      const wait = 60000 - (now - this.stamps[0]) + 50;
      onWait?.(wait);
      await sleep(wait, signal);
    }
  }
}

function parseDuration(s) {
  const m = /^([\d.]+)s$/.exec(s || '');
  return m ? Math.ceil(parseFloat(m[1]) * 1000) : null;
}

export function classifyError(status, body) {
  const err = body?.error || {};
  const msg = err.message || `HTTP ${status}`;
  const details = err.details || [];
  const retryInfo = details.find((d) => String(d['@type']).endsWith('RetryInfo'));
  const retryAfterMs = parseDuration(retryInfo?.retryDelay);
  if (status === 429) {
    const quota = details.find((d) => String(d['@type']).endsWith('QuotaFailure'));
    const ids = (quota?.violations || []).map((v) => `${v.quotaId || ''} ${v.quotaMetric || ''}`).join(' ');
    const daily = /PerDay|per_day|requests_per_day/i.test(ids) || /per day|daily/i.test(msg);
    return new GeminiError(msg, { status, kind: daily ? 'daily-quota' : 'rate', retryAfterMs });
  }
  if (status === 400 && /api key|API_KEY_INVALID/i.test(msg)) return new GeminiError(msg, { status, kind: 'auth' });
  // e.g. "User location is not supported for the API use", or free tier not
  // available for this project: every request would fail the same way.
  if (status === 400 && (err.status === 'FAILED_PRECONDITION' || /location is not supported|billing/i.test(msg))) {
    return new GeminiError(msg, { status, kind: 'account' });
  }
  if (status === 401 || status === 403) return new GeminiError(msg, { status, kind: 'auth' });
  if (status === 404) return new GeminiError(msg, { status, kind: 'model' });
  if (status >= 500 || status === 408) return new GeminiError(msg, { status, kind: 'server', retryAfterMs });
  return new GeminiError(msg, { status, kind: 'bad-request' });
}

export async function listModels(apiKey) {
  const out = [];
  let pageToken = '';
  for (let i = 0; i < 10; i++) {
    const url = `${API_BASE}/models?pageSize=1000${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ''}`;
    const res = await fetch(url, { headers: { 'x-goog-api-key': apiKey } });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw classifyError(res.status, body);
    for (const m of body.models || []) {
      if ((m.supportedGenerationMethods || []).includes('generateContent')) {
        out.push({ id: m.name.replace(/^models\//, ''), name: m.displayName || m.name });
      }
    }
    if (!body.nextPageToken) break;
    pageToken = body.nextPageToken;
  }
  return out;
}

const SAFETY_OFF = ['HARM_CATEGORY_HARASSMENT', 'HARM_CATEGORY_HATE_SPEECH',
  'HARM_CATEGORY_SEXUALLY_EXPLICIT', 'HARM_CATEGORY_DANGEROUS_CONTENT']
  .map((category) => ({ category, threshold: 'BLOCK_NONE' }));

// Plain numbered lines instead of JSON: fewer output tokens (no quoting or
// escaping), faster responses, and easy to realign if the model slips.
function systemPrompt(targetLang, extra, autoGlossary) {
  return [
    `You are a professional literary translator. Translate the user's text into ${targetLang}.`,
    'Input format: an optional GLOSSARY section ("original = translation" per line), then a TEXT section where every paragraph is on its own line, prefixed with its number like "[12] ". A line prefixed "[T] " is the chapter title.',
    'Output format: ONLY the translated lines, one per input line, each starting with the SAME prefix ("[T] ", "[1] ", "[2] ", …), in the same order. Never merge, split, skip, reorder or summarize lines. No code fences, no commentary.',
    autoGlossary
      ? 'After the last translated line, write a line "NEW TERMS:" followed by up to 15 lines "original = translation" for important proper nouns (characters, places, sects, techniques, items) in this text that are not in the glossary. Write "NEW TERMS:" with nothing after it if there are none.'
      : '',
    'Rules: always use the glossary translations so names stay consistent; translate faithfully and naturally, keeping the tone, dialogue style and genre terms (e.g. cultivation terms) readable for web-novel readers; do not add notes; if a line is already in the target language or is only symbols, copy it unchanged.',
    extra ? `Additional instructions from the user: ${extra}` : '',
  ].filter(Boolean).join('\n');
}

export function buildUserText({ title, paragraphs, glossary }) {
  const lines = [];
  if (glossary?.length) {
    lines.push('GLOSSARY:', ...glossary.map((g) => `${g.source} = ${g.target}`), '');
  }
  lines.push('TEXT:');
  if (title) lines.push(`[T] ${title}`);
  paragraphs.forEach((p, i) => lines.push(`[${i + 1}] ${p.replace(/\s*\n\s*/g, ' ')}`));
  return lines.join('\n');
}

export function parseNumbered(text, n) {
  const out = new Array(n).fill(null);
  let title = '';
  const terms = [];
  let cur = null, inTerms = false;
  for (const raw of String(text).replace(/```\w*/g, '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (/^(#+\s*)?\**NEW[ _]TERMS\**:?\**$/i.test(line)) { inTerms = true; cur = null; continue; }
    if (inTerms) {
      const m = line.match(/^[-*•]?\s*(.+?)\s*[=＝]\s*(.+)$/);
      if (m) terms.push({ source: m[1].trim(), target: m[2].trim() });
      continue;
    }
    const m = line.match(/^\[(T|\d+)\]\s?(.*)$/i);
    if (m) {
      if (m[1].toUpperCase() === 'T') { title = m[2].trim(); cur = 'T'; }
      else {
        const i = Number(m[1]) - 1;
        if (i >= 0 && i < n && out[i] == null) { out[i] = m[2].trim(); cur = i; } else cur = null;
      }
      continue;
    }
    // A wrapped continuation line.
    if (cur === 'T') title += ' ' + line;
    else if (cur != null) out[cur] += ' ' + line;
  }
  return { title, paragraphs: out, terms };
}

// ---------- "is this line actually translated?" ----------
const normLine = (t) => String(t ?? '').replace(/[\s\p{P}\p{S}]/gu, '').toLowerCase();

// Writing systems each target language is written in. A translation into
// English should contain (almost) no Chinese characters, and so on.
const SCRIPT_RE = {
  Latin: /\p{Script=Latin}/u, Han: /\p{Script=Han}/u, Kana: /[\p{Script=Hiragana}\p{Script=Katakana}]/u,
  Hangul: /\p{Script=Hangul}/u, Cyrillic: /\p{Script=Cyrillic}/u, Arabic: /\p{Script=Arabic}/u,
  Thai: /\p{Script=Thai}/u, Greek: /\p{Script=Greek}/u, Hebrew: /\p{Script=Hebrew}/u,
  Devanagari: /\p{Script=Devanagari}/u, Bengali: /\p{Script=Bengali}/u,
};
export function targetScripts(code) {
  const c = String(code || '').toLowerCase();
  const base = c.split('-')[0];
  if (base === 'zh') return ['Han'];
  if (base === 'ja') return ['Han', 'Kana'];
  if (base === 'ko') return ['Hangul', 'Han'];
  const map = { ru: 'Cyrillic', uk: 'Cyrillic', ar: 'Arabic', fa: 'Arabic', hi: 'Devanagari', bn: 'Bengali',
    th: 'Thai', el: 'Greek', he: 'Hebrew' };
  if (map[base]) return [map[base]];
  const latin = ['en', 'es', 'fr', 'de', 'pt', 'it', 'nl', 'pl', 'tr', 'id', 'ms', 'vi', 'fil', 'sv', 'no', 'nb', 'nn', 'da', 'fi', 'cs', 'hu', 'ro'];
  return latin.includes(base) ? ['Latin'] : null; // unknown: only the "unchanged" check applies
}

// Letters of a text that are not in the target language's writing systems.
function foreignLetters(text, scripts) {
  let foreign = 0, letters = 0;
  for (const ch of String(text ?? '')) {
    if (!/\p{L}/u.test(ch)) continue;
    letters++;
    if (!scripts.some((sc) => SCRIPT_RE[sc].test(ch))) foreign++;
  }
  return { foreign, letters };
}

const isCJK = (t) => /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(t);

// Is output line `o` still (mostly) the untranslated source line `s`?
// Either Gemini copied it, or most of its letters are still in a writing
// system the target language does not use (e.g. Chinese left in an English
// line). Returns null for lines too short to judge (names, numbers, symbols).
export function lineUntranslated(s, o, scripts) {
  const a = normLine(s);
  if (o == null || a.length < (isCJK(a) ? 4 : 8)) return null;
  if (normLine(o) === a) return true;
  if (!scripts) return false;
  const src = foreignLetters(s, scripts);
  if (src.foreign < 4) return false; // the source line was already in the target script
  const out = foreignLetters(o, scripts);
  return out.foreign >= 4 && out.foreign >= out.letters * 0.3;
}

export function countEchoed(src, out, scripts = null) {
  let considered = 0, echoed = 0;
  src.forEach((s, i) => {
    const u = lineUntranslated(s, out[i], scripts);
    if (u == null) return;
    considered++;
    if (u) echoed++;
  });
  return { considered, echoed };
}

// Split paragraphs into chunks of at most `maxChars` characters.
export function chunkParagraphs(paragraphs, maxChars) {
  const chunks = [];
  let cur = [], len = 0;
  for (const p of paragraphs) {
    if (cur.length && len + p.length > maxChars) { chunks.push(cur); cur = []; len = 0; }
    cur.push(p); len += p.length;
  }
  if (cur.length) chunks.push(cur);
  return chunks;
}

// Pick glossary entries relevant to a chunk (source term appears in the text).
export function relevantGlossary(glossary, texts, limit = 150) {
  const joined = texts.join('\n');
  return (glossary || []).filter((g) => g.source && joined.includes(g.source)).slice(0, limit);
}

export class GeminiTranslator {
  /**
   * @param {object} o
   * @param {string} o.apiKey
   * @param {string[]} o.models  primary model first, then fallbacks
   * @param {string} o.targetLang  language name, e.g. "English"
   * @param {string} [o.targetCode]  language code, e.g. "en" (enables the writing-system check)
   * @param {RateLimiter} o.limiter
   * @param {string} [o.thinking]  '' | 'minimal' | 'low' | 'medium' | 'high'
   * @param {string} [o.extraInstructions]
   * @param {boolean} [o.autoGlossary]
   * @param {(msg:string, level?:string)=>void} [o.log]
   */
  constructor(o) {
    Object.assign(this, { thinking: 'minimal', autoGlossary: true, log: () => {} }, o);
    this.scripts = targetScripts(this.targetCode);
    this.modelIndex = 0;
    this.noThinkingConfig = new Set();
    this.dailyExhausted = new Set();
  }

  get model() { return this.models[this.modelIndex]; }

  // Called when a model's daily quota is exhausted. Returns false if no model is left.
  switchModel() {
    this.dailyExhausted.add(this.model);
    const next = this.models.findIndex((m) => !this.dailyExhausted.has(m));
    if (next < 0) return false;
    this.modelIndex = next;
    this.log(`Switching to fallback model ${this.model}`, 'warn');
    return true;
  }

  resetDailyQuota() { this.dailyExhausted.clear(); this.modelIndex = 0; }

  async callOnce(input, signal) {
    const model = this.model;
    const generationConfig = {};
    if (this.thinking && !this.noThinkingConfig.has(model)) {
      generationConfig.thinkingConfig = { thinkingLevel: this.thinking };
    }
    const body = {
      systemInstruction: { parts: [{ text: systemPrompt(this.targetLang, this.extraInstructions, this.autoGlossary) }] },
      contents: [{ role: 'user', parts: [{ text: buildUserText(input) }] }],
      generationConfig,
      safetySettings: SAFETY_OFF,
    };
    const res = await fetch(`${API_BASE}/models/${encodeURIComponent(model)}:generateContent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': this.apiKey },
      body: JSON.stringify(body),
      signal,
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = classifyError(res.status, json);
      // Some models do not accept a thinking level (or this one): retry without it.
      if (err.kind === 'bad-request' && /thinking/i.test(err.message) && generationConfig.thinkingConfig) {
        this.noThinkingConfig.add(model);
        return this.callOnce(input, signal);
      }
      throw err;
    }
    if (json.promptFeedback?.blockReason) {
      throw new GeminiError(`Blocked by Gemini (${json.promptFeedback.blockReason})`, { kind: 'blocked' });
    }
    const cand = json.candidates?.[0];
    if (!cand) throw new GeminiError('Empty response from Gemini', { kind: 'server' });
    const text = (cand.content?.parts || []).filter((p) => !p.thought && p.text).map((p) => p.text).join('');
    if (cand.finishReason === 'MAX_TOKENS') throw new GeminiError('Response truncated (MAX_TOKENS)', { kind: 'truncated' });
    if (['SAFETY', 'PROHIBITED_CONTENT', 'BLOCKLIST', 'SPII', 'RECITATION'].includes(cand.finishReason) && !text) {
      throw new GeminiError(`Blocked by Gemini (${cand.finishReason})`, { kind: 'blocked' });
    }
    const n = input.paragraphs.length;
    const parsed = parseNumbered(text, n);
    // Batches of short chapters have no [T] line: the first chapter's title is
    // line [1]. Gemini sometimes answers that line as "[T] …" because it looks
    // like a title; it belongs in line 1, not dropped as a missing line.
    if (!input.title && parsed.title && parsed.paragraphs[0] == null) {
      parsed.paragraphs[0] = parsed.title;
      parsed.title = '';
    }
    const missing = parsed.paragraphs.filter((p) => p == null).length;
    // Tolerate a stray missing line or two (kept in the original language);
    // more than that means the answer is unusable, so retry / split.
    if (missing > Math.max(1, Math.floor(n * 0.05))) {
      throw new GeminiError(`Gemini returned ${n - missing} of ${n} lines`, { kind: 'parse' });
    }
    // The format check alone accepts an answer that just repeats the input.
    // If a good share of the real sentences came back unchanged, treat the
    // answer as untranslated so it is retried (and split) instead of saved.
    const { considered, echoed } = countEchoed(input.paragraphs, parsed.paragraphs, this.scripts);
    const result = {
      title: parsed.title,
      paragraphs: parsed.paragraphs.map((p, i) => p ?? input.paragraphs[i]),
      new_terms: parsed.terms,
      usage: json.usageMetadata,
    };
    if (echoed && echoed >= Math.max(1, Math.ceil(considered * 0.3))) {
      const first = input.paragraphs.find((p, i) => lineUntranslated(p, parsed.paragraphs[i], this.scripts));
      const sample = first ? ` (e.g. "${first.slice(0, 40)}${first.length > 40 ? '…' : ''}")` : '';
      const err = new GeminiError(`Gemini returned ${echoed} of ${considered} lines untranslated${sample}`, { kind: 'echo' });
      err.partial = result; // the best answer so far, used if retries don't help
      throw err;
    }
    if (missing) this.log(`${missing} line(s) missing from Gemini's answer; kept them untranslated`, 'warn');
    return result;
  }

  // Call with rate limiting and retries. Throws GeminiError of kind
  // 'auth' | 'daily-quota' (no fallback left) | 'blocked' | 'truncated' | 'parse' | 'bad-request' | 'model'.
  async call(input, signal, onStatus) {
    let attempt = 0;
    for (;;) {
      await this.limiter.acquire(signal, (ms) => onStatus?.(`Waiting ${Math.ceil(ms / 1000)}s for rate limit…`));
      try {
        onStatus?.(`Translating with ${this.model}…`);
        const out = await this.callOnce(input, signal);
        this.onSuccess?.();
        return out;
      } catch (e) {
        if (e.name === 'AbortError') throw e;
        if (!(e instanceof GeminiError)) {
          // Network error.
          e = new GeminiError(e.message || String(e), { kind: 'server' });
        }
        attempt++;
        if (e.kind === 'daily-quota' || e.kind === 'model') {
          this.log(e.kind === 'model' ? `Model ${this.model} not found: ${e.message}` : `Daily quota exhausted for ${this.model}.`, 'warn');
          if (this.switchModel()) { attempt = 0; continue; }
          throw new GeminiError(e.message, { kind: e.kind === 'model' ? 'model' : 'daily-quota' });
        }
        if (e.kind === 'rate') {
          const wait = e.retryAfterMs ?? Math.min(60000, 5000 * 2 ** Math.min(attempt, 4));
          this.log(`Rate limited by Gemini, waiting ${Math.ceil(wait / 1000)}s`, 'warn');
          this.onRateLimit?.();
          this.limiter.coolDown(wait + 500);
          if (attempt > 30) throw e;
          continue;
        }
        // An untranslated answer gets one retry: if Gemini repeats the text
        // twice it usually keeps doing so, and more retries only burn quota.
        if (e.kind === 'server' || (e.kind === 'parse' && attempt < 3) || (e.kind === 'echo' && attempt < 2)) {
          if (attempt > 8) throw e;
          const wait = e.retryAfterMs ?? Math.min(300000, 2000 * 2 ** attempt) + Math.random() * 1000;
          this.log(`Gemini error (${e.message}); retry ${attempt} in ${Math.ceil(wait / 1000)}s`, 'warn');
          await sleep(wait, signal);
          continue;
        }
        throw e;
      }
    }
  }

  // Translate one chunk of paragraphs. If Gemini blocks or truncates the chunk,
  // split it in half and retry; a single blocked paragraph is kept untranslated.
  async translateChunk({ title, paragraphs, glossary }, signal, onStatus, depth = 0) {
    const input = { title, paragraphs, glossary: relevantGlossary(glossary, [title || '', ...paragraphs]) };
    try {
      const out = await this.call(input, signal, onStatus);
      let tp = out.paragraphs.map((p) => String(p ?? ''));
      // Lines left in the original language (a stray missing line or two).
      const kept = new Set(out.paragraphs.flatMap((p, i) => (lineUntranslated(paragraphs[i], p, this.scripts) ? [i] : [])));
      return { title: out.title || '', paragraphs: tp, newTerms: Array.isArray(out.new_terms) ? out.new_terms : [], aligned: tp.length === paragraphs.length, kept };
    } catch (e) {
      if (!(e instanceof GeminiError) || !['blocked', 'truncated', 'parse', 'echo'].includes(e.kind)) throw e;
      // Untranslated text: split once (it may be one bad chapter in a batch),
      // but don't keep halving down to single paragraphs. That cost dozens of
      // requests per chunk for text Gemini will not translate. Keep the best
      // answer instead; the untranslated lines are flagged, retried by the
      // final check, and listed before the EPUB is built.
      if (e.kind === 'echo' && e.partial && (depth >= 1 || paragraphs.length <= 1)) {
        const out = e.partial;
        const tp = out.paragraphs.map((p) => String(p ?? ''));
        const kept = new Set(out.paragraphs.flatMap((p, i) => (lineUntranslated(paragraphs[i], p, this.scripts) ? [i] : [])));
        this.log(`Gemini would not translate ${kept.size} of ${paragraphs.length} paragraph(s); keeping them in the original language for now`, 'warn');
        return { title: out.title || '', paragraphs: tp, newTerms: Array.isArray(out.new_terms) ? out.new_terms : [], aligned: tp.length === paragraphs.length, kept };
      }
      if (paragraphs.length <= 1) {
        this.log(`Could not translate a paragraph (${e.message}); keeping original`, 'warn');
        return { title: '', paragraphs: paragraphs.slice(), newTerms: [], aligned: true, kept: new Set(paragraphs.length ? [0] : []) };
      }
      this.log(`${e.message}; splitting chunk of ${paragraphs.length} paragraphs`, 'warn');
      const mid = Math.ceil(paragraphs.length / 2);
      const a = await this.translateChunk({ title, paragraphs: paragraphs.slice(0, mid), glossary }, signal, onStatus, depth + 1);
      const b = await this.translateChunk({ paragraphs: paragraphs.slice(mid), glossary }, signal, onStatus, depth + 1);
      return {
        title: a.title, paragraphs: [...a.paragraphs, ...b.paragraphs],
        newTerms: [...a.newTerms, ...b.newTerms], aligned: a.aligned && b.aligned,
        kept: new Set([...a.kept, ...[...b.kept].map((i) => i + mid)]),
      };
    }
  }
}

// Merge newly discovered terms into a glossary (no duplicates, user entries win).
export function mergeGlossary(glossary, newTerms, max = 2000) {
  const have = new Set(glossary.map((g) => g.source));
  for (const t of newTerms || []) {
    const source = String(t.source || '').trim(), target = String(t.target || '').trim();
    if (!source || !target || source.length > 40 || have.has(source) || source === target) continue;
    glossary.push({ source, target, auto: true });
    have.add(source);
    if (glossary.length >= max) break;
  }
  return glossary;
}

// Next midnight in America/Los_Angeles (when Gemini daily quotas reset).
export function msUntilPacificMidnight(now = new Date()) {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Los_Angeles', hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit',
  });
  const [h, m, s] = fmt.format(now).split(':').map(Number);
  const elapsed = ((h % 24) * 3600 + m * 60 + s) * 1000;
  return 24 * 3600 * 1000 - elapsed + 60000; // +1 min margin
}
