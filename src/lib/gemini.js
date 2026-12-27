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
    this.kind = kind; // 'auth' | 'daily-quota' | 'rate' | 'server' | 'blocked' | 'bad-request'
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

// Languages we can name from the writing system alone. Naming the source
// language makes the task unambiguous; anything else is left unnamed.
export function detectSourceLang(texts) {
  const t = texts.join('\n').slice(0, 20000);
  const count = (re) => (t.match(re) || []).length;
  const kana = count(/[\p{Script=Hiragana}\p{Script=Katakana}]/gu);
  const hangul = count(/\p{Script=Hangul}/gu);
  const han = count(/\p{Script=Han}/gu);
  const letters = count(/\p{L}/gu);
  if (!letters) return '';
  if (hangul > letters * 0.3) return 'Korean';
  if (kana > letters * 0.1) return 'Japanese';
  if (han > letters * 0.3) return 'Chinese';
  return '';
}

// One short worked example. It is only used for the language pair it shows:
// an example in another language can confuse the model.
const EXAMPLE_ZH_EN = `<example>
Input:
<title n="1">第12章 识货的贼</title>
<p n="2">“你是谁？”林浩皱眉问道。</p>
<p n="3">……</p>
<p n="4">那是他母亲的遗物。</p>
Output:
[1] Chapter 12: A Thief with a Good Eye
[2] "Who are you?" Lin Hao asked with a frown.
[3] ...
[4] It was a keepsake his mother had left him.
</example>`;

// The input is tagged (<p n="12">) while the answer is numbered lines
// ("[12] …"). The two formats differ on purpose, so that repeating the input
// is never a valid-looking answer. Plain lines instead of JSON: fewer output
// tokens, no escaping, and an incomplete answer is still usable line by line.
export function systemPrompt({ sourceLang, targetLang, extra, autoGlossary }) {
  const from = sourceLang ? `from ${sourceLang} ` : '';
  return [
    `You are an expert literary translator translating web novels ${from}into ${targetLang}.`,
    `<style_guide>
- Prioritize natural, native-sounding ${targetLang} over literal word-for-word translation.
- Preserve the original pacing, emotional weight, humor and character voices.
- Keep genre terms (for example cultivation ranks or game terms) consistent and readable for web-novel readers.
</style_guide>`,
    `<rules>
1. Translate every numbered line of <source_text> completely. Never summarize, censor, merge, split or skip lines.
2. Write every line in ${targetLang}. Translate or romanize names and terms instead of leaving them in the original writing system, and do not add the original in brackets.
3. Use the <glossary> translations exactly.
4. <about_book> and <previous_context> are background for names, pronouns and tone. Do not translate them.
5. Keep chapter numbers in titles as they are.
</rules>`,
    `<output_format>
Output only the translation: one line of output per input line, in the same order, each starting with its number in square brackets, like "[1] ". No introductions, notes, tags or code fences.${autoGlossary ? `
After the last line, write a line containing only "---", then up to 15 lines "original = translation" for recurring proper nouns (characters, places, organizations, techniques, items) that are in this text but not in the glossary. Write nothing after "---" if there are none.` : ''}
</output_format>`,
    sourceLang === 'Chinese' && /^English/i.test(targetLang) ? EXAMPLE_ZH_EN : '',
    extra ? `<user_instructions>\n${extra}\n</user_instructions>` : '',
  ].filter(Boolean).join('\n\n');
}

// Background first, then the text, and the actual request last: Google's
// guidance for long inputs is to put the instruction after the data.
export function buildUserText({ lines, glossary, about, context, sourceLang, targetLang, strict }) {
  const out = [];
  if (glossary?.length) out.push('<glossary>', ...glossary.map((g) => `${g.source} = ${g.target}`), '</glossary>', '');
  if (about) out.push('<about_book>', about, '</about_book>', '');
  if (context?.length) out.push('<previous_context>', ...context, '</previous_context>', '');
  out.push('<source_text>');
  lines.forEach((l, i) => {
    const tag = l.title ? 'title' : 'p';
    out.push(`<${tag} n="${i + 1}">${l.text.replace(/\s*\n\s*/g, ' ')}</${tag}>`);
  });
  out.push('</source_text>', '');
  const n = lines.length;
  if (strict) out.push(`An earlier attempt skipped these lines or left them in ${sourceLang || 'the original language'}.`);
  out.push(`Translate the ${n === 1 ? 'line' : `${n} lines`} in <source_text> above into ${targetLang}. Answer with ${n === 1 ? 'line [1]' : `all lines from [1] to [${n}]`}, written in ${targetLang}.`);
  return out.join('\n');
}

export function parseNumbered(text, n) {
  const out = new Array(n).fill(null);
  const terms = [];
  let cur = null, inTerms = false;
  for (const raw of String(text).replace(/```\w*/g, '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    // "[12] text"; also accept the input's own tags in case the model mirrors them.
    const m = line.match(/^\[(T|\d+)\]\s*(.*)$/i) || line.match(/^<(?:p|title) n="(\d+)">(.*?)(?:<\/(?:p|title)>)?$/);
    if (m) {
      inTerms = false;
      const i = m[1].toUpperCase() === 'T' ? 0 : Number(m[1]) - 1;
      const value = m[2].replace(/<\/(?:p|title)>$/, '').trim();
      if (i >= 0 && i < n && out[i] == null && value) { out[i] = value; cur = i; } else cur = null;
      continue;
    }
    if (/^-{3,}$/.test(line) || /^(#+\s*)?\**NEW[ _]TERMS\**:?\**$/i.test(line)) { inTerms = true; cur = null; continue; }
    if (inTerms) {
      const t = line.match(/^[-*•]?\s*(.+?)\s*[=＝]\s*(.+)$/);
      if (t) terms.push({ source: t[1].trim(), target: t[2].trim() });
      continue;
    }
    if (cur != null) out[cur] += ' ' + line; // a wrapped continuation line
  }
  return { lines: out, terms };
}

// If the model merges two lines and keeps counting, every later line lands on
// the wrong paragraph although the numbers look fine. Long paragraphs have
// long translations, so in a correct answer the lengths rise and fall
// together; in a shifted one they do not.
export function looksShifted(src, out) {
  const pairs = src.flatMap((s, i) => (out[i] == null ? [] : [[s.length, out[i].length]])).slice(-40);
  if (pairs.length < 15) return false;
  const stat = (k) => {
    const mean = pairs.reduce((x, p) => x + p[k], 0) / pairs.length;
    return { mean, sd: Math.sqrt(pairs.reduce((x, p) => x + (p[k] - mean) ** 2, 0) / pairs.length) };
  };
  const a = stat(0), b = stat(1);
  if (a.sd < a.mean * 0.3 || b.sd < b.mean * 0.3) return false; // too uniform to tell
  const cov = pairs.reduce((x, p) => x + (p[0] - a.mean) * (p[1] - b.mean), 0) / pairs.length;
  return cov / (a.sd * b.sd) < 0.3;
}

// ---------- chapter titles ----------
const CN_NUM = '[\\d零〇一二三四五六七八九十百千两]+';
const TITLE_RE = new RegExp(`^\\s*(?:\\d+\\s*[.、．]\\s*)?第\\s*(${CN_NUM})\\s*([章回节话])\\s*[:：]?\\s*(?:第?\\s*${CN_NUM}\\s*[章回节话]\\s*[:：、]?\\s*)?(.*)$`);
// "483.第479章 四百八十一章：机器人的另类用法" has three numbers. Keep the
// site's own chapter number and drop the list index and the author's count.
export function cleanTitle(title) {
  const m = TITLE_RE.exec(title || '');
  return m ? `第${m[1]}${m[2]} ${m[3]}`.trim() : (title || '');
}
// Make sure the translated title carries the source title's chapter number.
export function fixTitleNumber(src, out) {
  const n = /^第(\d+)[章回节话]/.exec(cleanTitle(src))?.[1];
  if (!n || !out || new RegExp(`(?<!\\d)${n}(?!\\d)`).test(out)) return out;
  return out.replace(/\d+/, n);
}
// Titles saved by older versions: "483.Chapter 479: Chapter 481: …".
export const isMessyTitle = (src, out) => cleanTitle(src) !== src
  && (/^\s*\d+\s*[.、．]/.test(out || '') || (String(out).match(/chapter/gi) || []).length > 1);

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

// A few source-language characters left inside a translated line, such as
// "his mother's 遗物". (A name in brackets, "Zhang San (张三)", is fine.)
export function hasResidue(s, o, scripts) {
  if (!o || !scripts || scripts.includes('Han') || !isCJK(s)) return false;
  return isCJK(String(o).replace(/[(（\[【][^)）\]】]*[)）\]】]/g, ''));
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

// Split paragraphs into chunks of at most `maxChars` characters and `maxLines` lines.
export function chunkParagraphs(paragraphs, maxChars, maxLines = Infinity) {
  const chunks = [];
  let cur = [], len = 0;
  for (const p of paragraphs) {
    if (cur.length && (len + p.length > maxChars || cur.length >= maxLines)) { chunks.push(cur); cur = []; len = 0; }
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

  // Called when `model`'s daily quota is exhausted. Returns false if no model
  // is left. Parallel requests can all report the same model, so only the
  // model that actually failed is ruled out.
  switchModel(model = this.model) {
    this.dailyExhausted.add(model);
    if (model !== this.model) return true; // another request already switched
    const next = this.models.findIndex((m) => !this.dailyExhausted.has(m));
    if (next < 0) return false;
    this.modelIndex = next;
    this.log(`Switching to fallback model ${this.model}`, 'warn');
    return true;
  }

  // Another usable model, for a single request the main model can't handle.
  altModel() { return this.models.find((m) => m !== this.model && !this.dailyExhausted.has(m)); }

  resetDailyQuota() { this.dailyExhausted.clear(); this.modelIndex = 0; }

  // One HTTP request. `input.lines` is [{ text, title }]; resolves to
  // { lines, terms } where lines Gemini did not answer are null.
  async callOnce(input, signal, model = this.model) {
    const generationConfig = {};
    const thinking = input.strict && ['', 'minimal'].includes(this.thinking || '') ? 'low' : this.thinking;
    if (thinking && !this.noThinkingConfig.has(model)) {
      generationConfig.thinkingConfig = { thinkingLevel: thinking };
    }
    const body = {
      systemInstruction: { parts: [{ text: systemPrompt({
        sourceLang: input.sourceLang, targetLang: this.targetLang, extra: this.extraInstructions, autoGlossary: this.autoGlossary,
      }) }] },
      contents: [{ role: 'user', parts: [{ text: buildUserText({ ...input, targetLang: this.targetLang }) }] }],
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
        return this.callOnce(input, signal, model);
      }
      throw err;
    }
    if (json.promptFeedback?.blockReason) {
      throw new GeminiError(`Blocked by Gemini (${json.promptFeedback.blockReason})`, { kind: 'blocked' });
    }
    const cand = json.candidates?.[0];
    if (!cand) throw new GeminiError('Empty response from Gemini', { kind: 'server' });
    const text = (cand.content?.parts || []).filter((p) => !p.thought && p.text).map((p) => p.text).join('');
    const cutOff = cand.finishReason && cand.finishReason !== 'STOP';
    if (['SAFETY', 'PROHIBITED_CONTENT', 'BLOCKLIST', 'SPII', 'RECITATION'].includes(cand.finishReason) && !text) {
      throw new GeminiError(`Blocked by Gemini (${cand.finishReason})`, { kind: 'blocked' });
    }
    const parsed = parseNumbered(text, input.lines.length);
    if (cutOff) {
      // The last line of an answer that was cut off is probably incomplete.
      const last = parsed.lines.findLastIndex((l) => l != null);
      if (last >= 0) parsed.lines[last] = null;
    }
    if (looksShifted(input.lines.map((l) => l.text), parsed.lines)) {
      this.log('Gemini merged some lines, so its answer no longer lines up; asking again', 'warn');
      parsed.lines.fill(null);
    }
    return parsed;
  }

  // Call with rate limiting and retries for temporary errors. Throws
  // GeminiError of kind 'auth' | 'account' | 'daily-quota' | 'model' (no
  // fallback left) | 'blocked' | 'bad-request' | 'server'.
  async call(input, signal, onStatus, override) {
    let attempt = 0;
    for (;;) {
      await this.limiter.acquire(signal, (ms) => onStatus?.(`Waiting ${Math.ceil(ms / 1000)}s for rate limit…`));
      if (override && this.dailyExhausted.has(override)) override = undefined;
      const model = override || this.model;
      try {
        onStatus?.(`Translating with ${model}…`);
        const out = await this.callOnce(input, signal, model);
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
          this.log(e.kind === 'model' ? `Model ${model} not found: ${e.message}` : `Daily quota exhausted for ${model}.`, 'warn');
          if (this.switchModel(model)) { attempt = 0; override = undefined; continue; }
          throw e;
        }
        if (e.kind === 'rate') {
          const wait = e.retryAfterMs ?? Math.min(60000, 5000 * 2 ** Math.min(attempt, 4));
          this.log(`Rate limited by Gemini, waiting ${Math.ceil(wait / 1000)}s`, 'warn');
          this.onRateLimit?.();
          this.limiter.coolDown(wait + 500);
          if (attempt > 30) throw e;
          continue;
        }
        if (e.kind === 'server') {
          if (attempt > 8) throw e;
          // "High demand" is per model: after two tries, let another model
          // take this one request instead of waiting longer and longer.
          const alt = e.status === 503 && attempt >= 2 && !override && this.altModel();
          if (alt) {
            this.log(`${model} is overloaded; using ${alt} for this request`, 'warn');
            override = alt;
            continue;
          }
          const wait = e.retryAfterMs ?? Math.min(300000, 2000 * 2 ** attempt) + Math.random() * 1000;
          this.log(`Gemini error (${e.message}); retry ${attempt} in ${Math.ceil(wait / 1000)}s`, 'warn');
          await sleep(wait, signal);
          continue;
        }
        throw e;
      }
    }
  }

  // Like call(), but a request Gemini blocks is halved to isolate the
  // paragraph it objects to. `budget` caps the extra requests per chunk.
  async ask(lines, opts, signal, onStatus, budget) {
    try {
      return await this.call({ ...opts, lines }, signal, onStatus, opts.model);
    } catch (e) {
      if (!(e instanceof GeminiError) || e.kind !== 'blocked') throw e;
      if (lines.length <= 1 || budget.left < 2) {
        this.log(`${e.message}: ${lines.length} paragraph(s) kept in the original language`, 'warn');
        return { lines: lines.map(() => null), terms: [], blocked: true };
      }
      budget.left -= 2;
      this.log(`${e.message}; splitting ${lines.length} paragraphs`, 'warn');
      const mid = Math.ceil(lines.length / 2);
      const a = await this.ask(lines.slice(0, mid), opts, signal, onStatus, budget);
      const b = await this.ask(lines.slice(mid), opts, signal, onStatus, budget);
      return { lines: [...a.lines, ...b.lines], terms: [...a.terms, ...b.terms], blocked: a.blocked || b.blocked };
    }
  }

  /**
   * Translate one chunk. Good lines are always kept; only lines that are
   * missing or still in the original language are asked for again, each time
   * with a different request (repeating the same one tends to fail the same
   * way): first with a reminder and more thinking, then in two halves on a
   * fallback model. A chunk Gemini refuses entirely costs 4 requests.
   *
   * @param {object} o
   * @param {string} [o.title]  chapter title, translated along with the text
   * @param {string[]} o.paragraphs
   * @param {Set<number>} [o.titleLines]  indexes in `paragraphs` that are chapter titles
   * @param {string} [o.about]  what the book is about
   * @param {string[]} [o.context]  the paragraphs just before this chunk
   */
  async translateChunk({ title, paragraphs, glossary, titleLines, about, context }, signal, onStatus) {
    const offset = title ? 1 : 0;
    const lines = paragraphs.map((text, i) => ({ text, title: !!titleLines?.has(i) }));
    if (title) lines.unshift({ text: title, title: true });
    const texts = lines.map((l) => l.text);
    const base = { glossary: relevantGlossary(glossary, texts), about, context, sourceLang: detectSourceLang(texts) };
    const out = new Array(lines.length).fill(null);
    const terms = [];
    const budget = { left: 14 };
    let todo = lines.map((_, i) => i);
    for (let round = 0; round < 3 && todo.length; round++) {
      const mid = Math.ceil(todo.length / 2);
      const groups = round === 2 && todo.length > 1 ? [todo.slice(0, mid), todo.slice(mid)] : [todo];
      const failed = [];
      let retryable = false;
      for (const group of groups) {
        const opts = { ...base, strict: round > 0, model: round === 2 ? this.altModel() : undefined };
        const r = await this.ask(group.map((i) => lines[i]), opts, signal, onStatus, budget);
        terms.push(...r.terms);
        group.forEach((i, k) => {
          const bad = r.lines[k] == null || lineUntranslated(texts[i], r.lines[k], this.scripts);
          if (r.lines[k] != null && (!bad || out[i] == null)) out[i] = r.lines[k];
          if (bad) failed.push(i);
        });
        if (!r.blocked) retryable = true;
      }
      todo = failed;
      if (!todo.length) break;
      const missing = todo.filter((i) => out[i] == null).length;
      const sample = texts[todo.find((i) => out[i] != null) ?? todo[0]];
      const what = `Gemini left ${todo.length} of ${lines.length} line(s) ${missing === todo.length ? 'out' : 'untranslated'} (e.g. "${sample.slice(0, 40)}${sample.length > 40 ? '…' : ''}")`;
      // A stray line or two is not worth a request of its own: the final
      // check collects them from the whole book and sends them together.
      const few = todo.length <= Math.floor(lines.length * 0.05);
      if (few || round === 2 || !retryable) {
        this.log(`${what}; keeping the original for now`, 'warn');
        break;
      }
      this.log(`${what}; asking again for ${todo.length === lines.length ? 'them' : 'only those lines'}`, 'warn');
      // Since a request is needed anyway, include lines with a leftover word
      // or a short copied line (too short to count as untranslated above).
      const again = new Set(todo);
      todo = lines.map((_, i) => i).filter((i) => again.has(i) || hasResidue(texts[i], out[i], this.scripts));
    }
    const result = out.map((l, i) => l ?? texts[i]);
    const tp = result.slice(offset);
    // Lines still in the original language.
    const kept = new Set(tp.flatMap((p, i) => (lineUntranslated(paragraphs[i], p, this.scripts) ? [i] : [])));
    return { title: title ? result[0] : '', paragraphs: tp, newTerms: terms, aligned: true, kept };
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
