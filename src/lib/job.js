// Job runner: crawls chapters, translates them, and keeps everything in
// IndexedDB so work can be paused and resumed at any time.
import { getJob, putJob, listChapters, putChapter, putChapters, deleteChapter } from './db.js';
import { fetchDoc, TabRenderer } from './fetchpage.js';
import { extractChapter, isContinuation } from './extract.js';
import { GeminiTranslator, RateLimiter, GeminiError, FATAL_KINDS, chunkParagraphs, countEchoed, mergeGlossary, msUntilPacificMidnight } from './gemini.js';
import { buildEpub } from './epub.js';
import { langName, langCode, sleep, getSettings } from './util.js';

const getSettingsSafe = () => (globalThis.chrome?.storage || globalThis.browser?.storage ? getSettings() : Promise.resolve({}));
import { hasAccess } from './perms.js';

const MAX_PAGES_PER_CHAPTER = 30;

export class JobRunner extends EventTarget {
  constructor(jobId) {
    super();
    this.jobId = jobId;
    this.running = false;
    this.status = '';
    this.logs = [];
    this.claimed = new Set();
    this.crawlDone = false;
    this.waiters = new Set();
    this.runPromise = null;
  }

  // Wait until something changes (a chapter was downloaded, a request
  // finished, a slot opened) or `ms` passes. Workers are woken from network
  // callbacks instead of polling with chained timers: Chrome's "intensive
  // throttling" runs chained timers in a tab hidden for 5+ minutes only once
  // a minute, which would stall idle workers for up to a minute each time.
  waitForWork(ms, signal) {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(new DOMException('Aborted', 'AbortError'));
      const done = () => { clearTimeout(t); this.waiters.delete(done); signal?.removeEventListener('abort', onAbort); resolve(); };
      const onAbort = () => { clearTimeout(t); this.waiters.delete(done); reject(new DOMException('Aborted', 'AbortError')); };
      const t = setTimeout(done, ms);
      this.waiters.add(done);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  kick() { for (const w of [...this.waiters]) w(); }

  // Resolves when the current run (if any) has fully stopped and saved.
  async stop() {
    this.pause();
    await this.runPromise?.catch(() => {});
  }

  log(msg, level = 'info') {
    const entry = { t: Date.now(), msg, level };
    this.logs.push(entry);
    if (this.logs.length > 500) this.logs.shift();
    this.dispatchEvent(new CustomEvent('log', { detail: entry }));
  }

  setStatus(s) { this.status = s; this.emit(); }

  emit() {
    if (this._emitPending) return;
    this._emitPending = true;
    setTimeout(() => { this._emitPending = false; this.dispatchEvent(new Event('update')); }, 250);
  }

  async saveJob() {
    this.job.updatedAt = Date.now();
    await putJob(this.job);
  }

  start(settings) {
    if (this.running) return this.runPromise;
    // Mark as running synchronously so a double click or an immediate Pause
    // sees the run (the first await below would otherwise leave a gap).
    this.running = true;
    this.abort = new AbortController();
    this.runPromise = this.run(settings).finally(() => { this.running = false; });
    return this.runPromise;
  }

  async run(settings) {
    this.job = await getJob(this.jobId);
    if (!this.job) throw new Error('Job not found');
    this.settings = settings;
    this.crawlDone = false;
    this.claimed.clear();
    clearTimeout(this.resumeTimer);
    this.job.status = 'running';
    this.job.error = '';
    await this.saveJob();
    this.chapters = await listChapters(this.jobId);
    // Chapters left in an error state get another try on resume.
    for (const ch of this.chapters) {
      if (ch.status === 'error') { ch.status = ch.paragraphs?.length ? 'fetched' : 'pending'; ch.error = ''; }
      // Paid chapters get another try (the user may have logged in / subscribed since).
      if (ch.status === 'locked') { ch.status = 'pending'; ch.error = ''; }
      // Chapters saved as "translated" although Gemini only repeated the
      // original text (older versions did not check): translate them again.
      if (ch.status === 'translated' && isMostlyUntranslated(ch.paragraphs, ch.tParagraphs)) {
        Object.assign(ch, { status: 'fetched', tParts: null, chunks: null, tParagraphs: null, tTitle: null, error: '' });
        await putChapter(ch);
        this.log(`Chapter ${ch.index + 1} was saved in the original language; it will be translated again`, 'warn');
      }
    }
    this.log(`Started (${this.chapters.length} chapters known)`);
    const doTranslate = this.job.targetLang && this.job.targetLang !== 'none';
    if (doTranslate) {
      if (!settings.apiKey) {
        this.running = false;
        this.job.status = 'error';
        this.job.error = 'No Gemini API key set. Open Settings and paste your key.';
        await this.saveJob();
        this.log(this.job.error, 'error');
        this.setStatus(this.job.error);
        return;
      }
      this.limiter = new RateLimiter(settings.rpm);
      this.translator = new GeminiTranslator({
        apiKey: settings.apiKey,
        models: [settings.model, ...(settings.fallbackModels || [])].filter((m, i, a) => m && a.indexOf(m) === i),
        targetLang: langName(this.job.targetLang, this.job.customLang),
        limiter: this.limiter,
        thinking: settings.thinking,
        extraInstructions: settings.extraInstructions,
        autoGlossary: settings.autoGlossary,
        log: (m, l) => this.log(m, l),
        onRateLimit: () => this.onRateLimit(),
        onSuccess: () => this.onRequestOk(),
      });
    }
    this.renderer = (this.job.fetchMode || settings.fetchMode) === 'tab' ? new TabRenderer() : null;
    this.emit();

    const loops = [this.crawlLoop().finally(() => { this.crawlDone = true; this.kick(); this.renderer?.close(); })];
    if (doTranslate) {
      loops.push(this.translateBookTitle());
      // Adaptive concurrency: start at the maximum, halve on "too many
      // requests", and creep back up after a run of successes. The RPM limiter
      // still caps the overall request rate.
      this.maxParallel = Math.max(1, Math.min(8, Number(settings.concurrency) || 4));
      this.parallel = this.maxParallel;
      this.active = 0;
      this.okStreak = 0;
      for (let i = 0; i < this.maxParallel; i++) loops.push(this.translateLoop(i));
    }
    const results = await Promise.allSettled(loops);
    this.running = false;
    const fatal = results.find((r) => r.status === 'rejected' && r.reason?.name !== 'AbortError');
    if (fatal) {
      const e = fatal.reason;
      if (e instanceof GeminiError && e.kind === 'daily-quota') {
        const wait = msUntilPacificMidnight();
        this.job.status = 'waiting-quota';
        this.job.error = 'Gemini daily free quota used up for all selected models. Will resume automatically after the quota resets (midnight Pacific time) if this page stays open.';
        this.resumeTimer = setTimeout(() => { this.translator?.resetDailyQuota(); this.start(this.settings); }, wait);
        this.job.resumeAt = Date.now() + wait;
      } else {
        this.job.status = 'error';
        this.job.error = e?.message || String(e);
      }
      this.log(this.job.error, 'error');
    } else if (this.abort.signal.aborted) {
      this.job.status = 'paused';
      this.log('Paused');
    } else {
      const chs = await listChapters(this.jobId);
      const failed = chs.filter((c) => c.status === 'error').length;
      const locked = chs.filter((c) => c.status === 'locked').length;
      if (locked) this.log(`${locked} paid/locked chapter(s) were skipped. Log in and subscribe on the site, then press Resume to fetch them.`, 'warn');
      this.job.status = failed ? 'partial' : 'done';
      this.log(failed ? `Finished with ${failed} failed chapter(s). Press Resume to retry them.` : 'All chapters done. Build the EPUB!');
    }
    await this.saveJob();
    this.setStatus('');
  }

  pause() {
    clearTimeout(this.resumeTimer);
    if (this.running) this.abort.abort();
    else if (this.job?.status === 'waiting-quota') { this.job.status = 'paused'; this.saveJob().then(() => this.emit()); }
  }

  // ---------- crawling ----------
  async loadDoc(url) {
    const signal = this.abort.signal;
    let lastErr;
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        if (this.renderer) return await this.renderer.render(url, { signal });
        return await fetchDoc(url, { signal });
      } catch (e) {
        if (e.name === 'AbortError') throw e;
        lastErr = e;
        if (e.status === 404 || e.status === 410) break;
        await sleep(2000 * 2 ** attempt, signal);
      }
    }
    throw lastErr;
  }

  async fetchChapter(ch) {
    const opts = this.job.selectors || {};
    let { doc, finalUrl } = await this.loadDoc(ch.url);
    let ex = extractChapter(doc, finalUrl, opts);
    if (!this.renderer && (!ex.paragraphs.length || ex.paragraphs.join('').length < 100) && !ex.locked) {
      // Probably a JavaScript-built page or an anti-bot check: switch this book to tab rendering.
      this.log('Direct download found no text; switching to “Render in background tab” mode', 'warn');
      this.renderer = new TabRenderer();
      this.job.fetchMode = 'tab';
      await this.saveJob();
      ({ doc, finalUrl } = await this.loadDoc(ch.url));
      ex = extractChapter(doc, finalUrl, opts);
    }
    const paragraphs = [...ex.paragraphs];
    const title = ch.titleHint && ch.titleHint.length > ex.title.length ? ch.titleHint : ex.title;
    const seen = new Set([ch.url, finalUrl]);
    // Split "next" links into "next page of this chapter" and "next chapter".
    const pick = (e) => {
      const cont = e.nexts.find((n) => !seen.has(n.url) && isContinuation(ch.url, n.url, n.text));
      const nextCh = e.nexts.find((n) => !isContinuation(ch.url, n.url, n.text));
      return { cont, nextCh };
    };
    let { cont, nextCh } = pick(ex);
    let pages = 1;
    while (cont && pages < MAX_PAGES_PER_CHAPTER) {
      seen.add(cont.url);
      await sleep(this.settings.fetchDelayMs || 0, this.abort.signal);
      ({ doc, finalUrl } = await this.loadDoc(cont.url));
      seen.add(finalUrl);
      ex = extractChapter(doc, finalUrl, opts);
      // Continuation pages often repeat the chapter title as first line.
      const key = title.replace(/\s/g, '').slice(0, 20);
      const body = ex.paragraphs.filter((p, i) => !(i === 0 && key && p.replace(/\s/g, '').includes(key)));
      paragraphs.push(...body);
      pages++;
      ({ cont, nextCh } = pick(ex));
    }
    return { title: ch.titleHint || title, paragraphs, nextUrl: nextCh?.url || null, locked: ex.locked };
  }

  async crawlLoop() {
    const signal = this.abort.signal;
    const urls = new Set(this.chapters.map((c) => c.url));
    for (let i = 0; ; i++) {
      if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
      let ch = this.chapters[i];
      if (!ch) {
        // Follow-the-next-link mode: discover the next chapter.
        const last = this.chapters[this.chapters.length - 1];
        if (this.job.mode !== 'follow' || !last?.nextUrl || urls.has(last.nextUrl)) break;
        if (this.chapters.length >= (this.job.maxChapters || 5000)) { this.log('Reached the chapter limit'); break; }
        ch = { jobId: this.jobId, index: this.chapters.length, url: last.nextUrl, status: 'pending', discovered: true };
        this.chapters.push(ch);
        urls.add(ch.url);
        await putChapter(ch);
      }
      if (ch.status !== 'pending' || ch.skip) continue;
      this.setStatus(`Downloading chapter ${i + 1}…`);
      try {
        if (!/^https?:/i.test(ch.url)) throw new Error('Not a web (http/https) address');
        if (!(await hasAccess([ch.url]))) {
          throw new Error(`Chapterbound has no permission to read ${new URL(ch.url).hostname}. Press Resume and click “Allow” when asked.`);
        }
        const r = await this.fetchChapter(ch);
        if (!r.paragraphs.length) throw new Error('No text found on page (try "Render in tab" mode or set a content selector)');
        Object.assign(ch, { title: r.title, paragraphs: r.paragraphs, nextUrl: r.nextUrl, status: r.locked ? 'locked' : 'fetched', error: '' });
        if (r.locked) {
          ch.error = 'Paid / locked chapter: only a preview is visible. Log in (and subscribe) on the site in this browser, then press Resume.';
          this.log(`Chapter ${i + 1}: ${ch.error}`, 'warn');
        }
        if (this.job.mode === 'follow' && r.nextUrl && urls.has(r.nextUrl)) ch.nextUrl = null;
      } catch (e) {
        if (e.name === 'AbortError') throw e;
        // In follow mode, a "next" link that leads nowhere usually means the end of the book.
        if (ch.discovered && i === this.chapters.length - 1 && (e.status === 404 || e.status === 410 || /No text found/.test(e.message))) {
          this.log(`Stopped following at ${ch.url} (${e.message}). Looks like the last chapter.`);
          this.chapters.pop();
          await deleteChapter(this.jobId, ch.index);
          this.chapters[this.chapters.length - 1].nextUrl = null;
          await putChapter(this.chapters[this.chapters.length - 1]);
          break;
        }
        Object.assign(ch, { status: 'error', error: `Download failed: ${e.message}` });
        this.log(`Chapter ${i + 1}: ${ch.error}`, 'error');
      }
      await putChapter(ch);
      this.emit();
      this.kick();
      await sleep(this.settings.fetchDelayMs || 0, signal);
    }
    this.log('Download finished');
  }

  // ---------- translation ----------
  async translateBookTitle() {
    if (this.job.translatedTitle) return;
    const src = [this.job.title, this.job.description].filter(Boolean);
    try {
      const r = await this.translator.translateChunk({ paragraphs: src, glossary: this.job.glossary || [] }, this.abort.signal);
      if (r.paragraphs[0]) this.job.translatedTitle = r.paragraphs[0];
      if (this.job.description && r.paragraphs[1]) this.job.translatedDescription = r.paragraphs[1];
      await this.saveJob();
      this.emit();
    } catch (e) {
      if (e.name === 'AbortError' || (e instanceof GeminiError && FATAL_KINDS.includes(e.kind))) throw e;
      this.log(`Could not translate book title: ${e.message}`, 'warn');
    }
  }

  onRateLimit() {
    const before = this.parallel;
    this.parallel = Math.max(1, Math.floor(this.parallel / 2));
    this.okStreak = 0;
    if (this.parallel !== before) this.log(`Lowering parallel requests to ${this.parallel}`, 'warn');
  }

  onRequestOk() {
    if (this.parallel >= this.maxParallel) return;
    if (++this.okStreak >= 5) { this.parallel++; this.okStreak = 0; this.kick(); }
  }

  // Split a chapter into request-sized pieces once, and remember the split so
  // resuming works even if the chunk size setting changes later.
  planChunks(ch) {
    if (ch.chunks) { ch.tParts = ch.tParts || []; return; }
    const plan = chunkParagraphs(ch.paragraphs, Number(this.settings.chunkChars) || 12000);
    let start = 0;
    ch.chunks = plan.map((c) => { const r = [start, start + c.length]; start += c.length; return r; });
    ch.tParts = [];
  }

  // Next unit of work: the earliest untranslated chunk of any downloaded
  // chapter, so parallel workers can share one long chapter. Short chapters
  // are batched together into one request (free quotas count requests, not
  // characters), up to the "characters per request" budget.
  nextUnit() {
    const budget = Number(this.settings.chunkChars) || 12000;
    const segs = [];
    let chars = 0;
    for (const ch of this.chapters) {
      if (ch.status !== 'fetched' || ch.skip) continue;
      this.planChunks(ch);
      for (let i = 0; i < ch.chunks.length; i++) {
        const key = `${ch.index}:${i}`;
        if (ch.tParts[i] || this.claimed.has(key)) continue;
        const [a, b] = ch.chunks[i];
        const size = ch.paragraphs.slice(a, b).reduce((n, p) => n + p.length, 0) + (ch.title || '').length;
        const whole = ch.chunks.length === 1;
        if (!segs.length) {
          segs.push({ ch, i, key });
          chars = size;
          if (!whole) return { segs, chars, full: true };
        } else if (whole && chars + size <= budget && segs.length < 12) {
          segs.push({ ch, i, key });
          chars += size;
        } else {
          return { segs, chars, full: true };
        }
        break; // a whole chapter has only one chunk
      }
    }
    return segs.length ? { segs, chars, full: false } : null;
  }

  async translateLoop(worker) {
    const signal = this.abort.signal;
    for (;;) {
      if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
      // Wait for a free slot under the current (adaptive) parallel limit.
      if (this.active >= this.parallel) { await this.waitForWork(5000, signal); continue; }
      const unit = this.nextUnit();
      if (!unit) {
        if (this.crawlDone && this.claimed.size === 0) return;
        await this.waitForWork(5000, signal);
        continue;
      }
      // While chapters are still downloading, wait a little (max 30 s) for
      // more short chapters so they can share one request.
      if (!unit.full && !this.crawlDone && unit.chars < (Number(this.settings.chunkChars) || 12000) * 0.6) {
        this.smallSince = this.smallSince || Date.now();
        if (Date.now() - this.smallSince < 30000) { await this.waitForWork(30000 - (Date.now() - this.smallSince), signal); continue; }
      }
      this.smallSince = 0;
      for (const sg of unit.segs) this.claimed.add(sg.key);
      this.active++;
      try {
        await this.translateUnit(unit);
      } catch (e) {
        if (e.name === 'AbortError') throw e;
        if (e instanceof GeminiError && FATAL_KINDS.includes(e.kind)) {
          this.abort.abort(); // stop the other loops too
          throw e;
        }
        for (const { ch } of unit.segs) {
          Object.assign(ch, { status: 'error', error: `Translation failed: ${e.message}` });
          await putChapter(ch);
          this.log(`Chapter ${ch.index + 1}: ${ch.error}`, 'error');
        }
      } finally {
        this.active--;
        for (const sg of unit.segs) this.claimed.delete(sg.key);
        this.emit();
        this.kick();
      }
    }
  }

  async translateUnit({ segs }) {
    const first = segs[0];
    const label = segs.length > 1
      ? `Chapters ${first.ch.index + 1}–${segs[segs.length - 1].ch.index + 1}`
      : `Chapter ${first.ch.index + 1}${first.ch.chunks.length > 1 ? ` (part ${first.i + 1}/${first.ch.chunks.length})` : ''}`;
    const onStatus = (s) => this.setStatus(`${label}: ${s}`);
    const results = [];
    if (segs.length === 1) {
      const { ch, i } = first;
      const [a, b] = ch.chunks[i];
      const r = await this.translator.translateChunk({
        title: i === 0 ? ch.title : undefined,
        paragraphs: ch.paragraphs.slice(a, b),
        glossary: this.job.glossary || [],
      }, this.abort.signal, onStatus);
      results.push({ seg: first, title: r.title, paragraphs: r.paragraphs, aligned: r.aligned, kept: r.kept.size });
      this.addTerms(r.newTerms);
    } else {
      // Several short chapters in one request: each chapter's title becomes
      // its first line, and the answer is split back by line counts.
      const lines = [];
      const spans = segs.map(({ ch }) => {
        const start = lines.length;
        lines.push(ch.title || `Chapter ${ch.index + 1}`, ...ch.paragraphs);
        return [start, lines.length];
      });
      const r = await this.translator.translateChunk({ paragraphs: lines, glossary: this.job.glossary || [] }, this.abort.signal, onStatus);
      segs.forEach((seg, k) => {
        const [a, b] = spans[k];
        const part = r.paragraphs.slice(a, b);
        const kept = [...r.kept].filter((x) => x > a && x < b).length; // title line not counted
        results.push({ seg, title: part[0], paragraphs: part.slice(1), aligned: r.aligned, kept });
      });
      this.addTerms(r.newTerms);
    }
    this.job.stats = this.job.stats || { requests: 0 };
    this.job.stats.requests++;
    await this.saveJob();
    for (const { seg: { ch, i }, title, paragraphs, aligned, kept } of results) {
      if (ch.status !== 'fetched') continue; // chapter failed meanwhile
      ch.tParts[i] = { paragraphs, aligned, kept };
      if (i === 0 && title) ch.tTitle = title;
      if (ch.chunks.every((_, k) => ch.tParts[k])) {
        const tParagraphs = ch.tParts.flatMap((p) => p.paragraphs);
        const kept = ch.tParts.reduce((n, p) => n + (p.kept || 0), 0);
        if (isMostlyUntranslated(ch.paragraphs, tParagraphs)) {
          // Never mark a chapter done when it is still in the original language:
          // show it as failed so Resume / "Retry failed" translates it again.
          Object.assign(ch, { status: 'error', tParts: null, chunks: null, error: 'Translation failed: Gemini kept returning the original text' });
          this.log(`Chapter ${ch.index + 1}: ${ch.error}`, 'error');
        } else {
          ch.tParagraphs = tParagraphs;
          ch.aligned = ch.tParts.every((p) => p.aligned);
          ch.tTitle = ch.tTitle || ch.title;
          ch.status = 'translated';
          ch.error = '';
          ch.untranslatedParas = kept;
          this.log(`Translated chapter ${ch.index + 1}: ${ch.tTitle}`);
          if (kept) this.log(`Chapter ${ch.index + 1}: ${kept} paragraph(s) left in the original language`, 'warn');
        }
      }
      await putChapter(ch);
    }
  }

  addTerms(terms) {
    if (terms?.length && this.settings.autoGlossary) {
      this.job.glossary = mergeGlossary(this.job.glossary || [], terms);
    }
  }
}

// True when most real sentences of a chapter are identical to the original.
export function isMostlyUntranslated(paragraphs, tParagraphs) {
  if (!paragraphs?.length || !tParagraphs?.length) return false;
  const { considered, echoed } = countEchoed(paragraphs, tParagraphs);
  return considered >= 2 && echoed / considered >= 0.5;
}

// ---------- helpers used by the UI ----------
export async function jobProgress(jobId) {
  const chs = await listChapters(jobId);
  const p = { total: chs.length, pending: 0, fetched: 0, translated: 0, error: 0, locked: 0, skipped: 0, chunksLeft: 0 };
  let charsLeft = 0;
  for (const c of chs) {
    if (c.skip) { p.skipped++; continue; }
    p[c.status] = (p[c.status] || 0) + 1;
    if (c.status === 'fetched' || c.status === 'pending') {
      // Rough estimate: chars left / chars per request (short chapters are batched).
      if (c.status === 'pending') charsLeft += 3000;
      else if (c.chunks) c.chunks.forEach(([a, b], i) => { if (!c.tParts?.[i]) charsLeft += c.paragraphs.slice(a, b).join('').length; });
      else charsLeft += (c.paragraphs || []).join('').length;
    }
  }
  p.chunksLeft = Math.ceil(charsLeft / ((await getSettingsSafe()).chunkChars || 12000));
  return { progress: p, chapters: chs };
}

export async function exportEpub(job, { includeUntranslated = true, bilingual = false, range } = {}) {
  let chs = (await listChapters(job.id)).filter((c) => !c.skip && c.status !== 'locked' && c.paragraphs?.length);
  if (range) chs = chs.filter((c) => c.index + 1 >= range[0] && c.index + 1 <= range[1]);
  const translating = job.targetLang && job.targetLang !== 'none';
  const chapters = [];
  let untranslated = 0;
  for (const c of chs) {
    if (translating && c.status === 'translated') {
      chapters.push({ title: c.tTitle || c.title, paragraphs: c.tParagraphs, original: bilingual ? c.paragraphs : null });
    } else if (!translating || includeUntranslated) {
      if (translating) untranslated++;
      chapters.push({ title: c.title, paragraphs: c.paragraphs });
    }
  }
  if (!chapters.length) throw new Error('No downloaded chapters yet.');
  const lang = translating ? langCode(job.targetLang, job.customLang) : (job.sourceLang || 'und');
  const blob = await buildEpub({
    title: (translating && job.translatedTitle) || job.title,
    originalTitle: job.title,
    author: job.author,
    description: (translating && job.translatedDescription) || job.description,
    sourceUrl: job.sourceUrl,
    lang,
    bilingual,
    note: translating ? `Machine-translated with Google Gemini into ${langName(job.targetLang, job.customLang)}.${untranslated ? ` ${untranslated} chapter(s) are not translated yet.` : ''}` : '',
    chapters,
  });
  return { blob, count: chapters.length, untranslated };
}

export async function resetChapters(jobId, filter, patch) {
  const chs = (await listChapters(jobId)).filter(filter);
  for (const c of chs) Object.assign(c, patch(c));
  await putChapters(chs);
  return chs.length;
}
