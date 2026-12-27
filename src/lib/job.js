// Job runner: crawls chapters, translates them, and keeps everything in
// IndexedDB so work can be paused and resumed at any time.
import { getJob, putJob, listChapters, putChapter, putChapters, deleteChapter } from './db.js';
import { fetchDoc, TabRenderer } from './fetchpage.js';
import { extractChapter, isContinuation, isMetaLine } from './extract.js';
import { GeminiTranslator, RateLimiter, GeminiError, FATAL_KINDS, chunkParagraphs, countEchoed, detectSourceLang, lineUntranslated, targetScripts, mergeGlossary, cleanTitle, fixTitleNumber, isMessyTitle, hasResidue, msUntilPacificMidnight } from './gemini.js';
import { buildEpub } from './epub.js';
import { langName, langCode, sleep, getSettings } from './util.js';

const getSettingsSafe = () => (globalThis.chrome?.storage || globalThis.browser?.storage ? getSettings() : Promise.resolve({}));
import { hasAccess } from './perms.js';
import { createFallback, fallbackSource, fallbackTarget, applyGlossary, fallbackTranslate } from './fallback.js';

const MAX_PAGES_PER_CHAPTER = 30;
// Long lists of short lines are where Gemini skips or repeats lines most.
const MAX_LINES_PER_REQUEST = 200;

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
    if (/high demand|overloaded|Rate limited|UNAVAILABLE|HTTP 5\d\d/i.test(msg)) this.busyCount = (this.busyCount || 0) + 1;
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
      if (ch.status === 'error') { Object.assign(ch, retryPatch(ch)); await putChapter(ch); }
      // Paid chapters get another try (the user may have logged in / subscribed since).
      if (ch.status === 'locked') { ch.status = 'pending'; ch.error = ''; }
      if (ch.paragraphs?.length) await this.repairMetaLines(ch);
      // Chapters saved as "translated" although Gemini only repeated the
      // original text (older versions did not check): translate them again.
      if (ch.status === 'translated' && isMostlyUntranslated(ch.paragraphs, ch.tParagraphs, langCode(this.job.targetLang, this.job.customLang))) {
        Object.assign(ch, { status: 'fetched', tParts: null, chunks: null, tParagraphs: null, tTitle: null, error: '' });
        await putChapter(ch);
        this.log(`Chapter ${ch.index + 1} was saved in the original language; it will be translated again`, 'warn');
      }
    }
    await this.redownloadDuplicates();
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
        targetCode: langCode(this.job.targetLang, this.job.customLang),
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

    if (doTranslate) {
      // Adaptive concurrency: start at the maximum, halve on "too many
      // requests", and creep back up after a run of successes. The RPM limiter
      // still caps the overall request rate.
      this.maxParallel = Math.max(1, Math.min(8, Number(settings.concurrency) || 4));
      this.parallel = this.maxParallel;
      this.active = 0;
      this.okStreak = 0;
    }
    let fatal = await this.runLoops(doTranslate, true);
    if (!fatal && !this.abort.signal.aborted && doTranslate) {
      try {
        await this.finalCheck();
      } catch (e) {
        if (e.name !== 'AbortError') fatal = { reason: e };
      }
    }
    this.running = false;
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
      const rep = doTranslate ? translationReport(this.job, chs) : null;
      const left = rep && (rep.notTranslated.length || rep.leftover.length || rep.titles.length);
      this.job.status = failed || left ? 'partial' : 'done';
      if (rep) this.log(`Final check: ${describeReport(rep)}`, left ? 'warn' : 'info');
      this.log(failed ? `Finished with ${failed} failed chapter(s). Press Resume to retry them.`
        : left ? 'Finished, but some text is still untranslated. Press Resume to try it again.' : 'All chapters done. Build the EPUB!');
    }
    await this.saveJob();
    this.setStatus('');
  }

  // Older versions kept "2019-07-20 作者： …" lines in the text and sometimes
  // used one as the chapter title. Remove them, take the real chapter heading
  // from the first lines when there is one, and keep the translation aligned.
  async repairMetaLines(ch) {
    const aligned = ch.tParagraphs?.length === ch.paragraphs.length;
    let changed = false;
    const keep = ch.paragraphs.map((p) => !isMetaLine(p));
    if (isMetaLine(ch.title || '')) {
      const k = ch.paragraphs.slice(0, 4).findIndex((p, i) => keep[i] && p.length < 120 && /第[\d零〇一二三四五六七八九十百千万两]+[章节回卷话]|chapter\s*\d+|^\d+[.:、]/i.test(p));
      const hint = ch.titleHint && !isMetaLine(ch.titleHint) ? ch.titleHint : '';
      if (k >= 0) {
        ch.title = ch.paragraphs[k];
        ch.tTitle = aligned ? ch.tParagraphs[k] : null;
        keep[k] = false;
      } else if (hint) {
        ch.title = hint;
        ch.tTitle = null;
      }
      changed = !isMetaLine(ch.title);
    }
    if (keep.includes(false)) {
      if (aligned) ch.tParagraphs = ch.tParagraphs.filter((_, i) => keep[i]);
      ch.paragraphs = ch.paragraphs.filter((_, i) => keep[i]);
      changed = true;
    }
    if (!changed) return;
    if (ch.status === 'translated' && !aligned) {
      Object.assign(ch, { status: 'fetched', tParagraphs: null, tTitle: null });
    }
    if (ch.status !== 'translated') { ch.tParts = null; ch.chunks = null; }
    await putChapter(ch);
  }

  // Several chapters saved with exactly the same text were not captured
  // properly (seen when background-tab mode read the wrong part of a page).
  // Download them again, and go back to direct download if tab mode was only
  // switched on automatically.
  async redownloadDuplicates() {
    const groups = new Map();
    for (const c of this.chapters) {
      if (c.skip || !c.paragraphs?.length) continue;
      const key = c.paragraphs.join('\n');
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(c);
    }
    // Three or more identical chapters, downloaded in tab mode: not real text.
    const tabMode = (this.job.fetchMode || this.settings.fetchMode) === 'tab';
    const dups = tabMode ? [...groups.values()].filter((g) => g.length >= 3).flat() : [];
    this.textIndex = new Map();
    for (const [key, g] of groups) if (!dups.includes(g[0])) this.textIndex.set(key, g.map((c) => c.index));
    if (!dups.length) return;
    this.log(`${dups.length} chapters were saved with identical text (${dups.slice(0, 10).map((c) => c.index + 1).join(', ')}${dups.length > 10 ? '…' : ''}); downloading them again`, 'warn');
    for (const c of dups) {
      Object.assign(c, { status: 'pending', error: '', paragraphs: null, tParts: null, chunks: null, tParagraphs: null, tTitle: null, untranslatedTries: 0 });
      await putChapter(c);
    }
    if (this.job.autoTab && this.job.fetchMode === 'tab') {
      this.job.fetchMode = 'fetch';
      this.job.autoTab = false;
      await this.saveJob();
      this.log('Going back to direct download for this book (background-tab mode picked up the wrong text)', 'warn');
    }
  }

  // Start creating the backup translator. Call it from a click handler when
  // possible: a first-time model download needs a user click.
  prepareFallback(job = this.job) {
    if (this.fallback || !job || !job.targetLang || job.targetLang === 'none') return this.fallback;
    const src = fallbackSource(detectSourceLang([job.title || '', job.description || '']));
    if (!src) return null; // decided later from the chapter text
    this.fallback = this.newFallback(src);
    return this.fallback;
  }

  // A failed attempt (e.g. no click yet for the model download) is not kept,
  // so the next Start/Resume click tries again.
  newFallback(src) {
    const p = createFallback(src, fallbackTarget(langCode(this.job.targetLang, this.job.customLang)), (m, l) => this.log(m, l))
      .then((t) => { if (!t && this.fallback === p) this.fallback = null; return t; });
    return p;
  }

  // Last resort for single paragraphs and titles Gemini still would not
  // translate: Chrome's built-in translator, with the glossary names put in.
  async fallbackLeftovers() {
    const scripts = this.translator?.scripts;
    const items = [];
    for (const ch of this.chapters) {
      if (ch.skip || ch.status !== 'translated' || !ch.tParagraphs) continue;
      ch.paragraphs.forEach((p, k) => { if (lineUntranslated(p, ch.tParagraphs[k], scripts)) items.push({ ch, k, src: p }); });
      if (ch.title && lineUntranslated(ch.title, ch.tTitle || ch.title, scripts)) items.push({ ch, k: 'title', src: ch.title });
    }
    if (!items.length) return;
    if (!this.fallback) {
      const src = fallbackSource(detectSourceLang(items.map((i) => i.src)));
      this.fallback = this.newFallback(src);
    }
    const tr = await this.fallback;
    if (!tr) {
      this.log(`No backup translator in this browser (Chrome's built-in translator needs desktop Chrome 138 or newer); ${items.length} line(s) stay untranslated.`, 'warn');
      return;
    }
    this.setStatus(`Final check: ${items.length} line(s) with Chrome's built-in translator…`);
    const done = new Map();
    for (const it of items) {
      if (this.abort.signal.aborted) throw new DOMException('Aborted', 'AbortError');
      let out = '';
      try {
        out = String(await fallbackTranslate(tr, applyGlossary(it.src, this.job.glossary)) || '').trim();
      } catch (e) {
        this.log(`Chrome's built-in translator failed on chapter ${it.ch.index + 1}: ${e.message || e.name}`, 'warn');
        continue;
      }
      if (!out || lineUntranslated(it.src, out, scripts)) continue;
      if (it.k === 'title') it.ch.tTitle = out;
      else it.ch.tParagraphs[it.k] = out;
      it.ch.fallbackLines = (it.ch.fallbackLines || 0) + 1;
      done.set(it.ch, (done.get(it.ch) || 0) + 1);
    }
    for (const [ch, n] of done) {
      await putChapter(ch);
      this.log(`Chapter ${ch.index + 1}: ${n} line(s) Gemini would not translate were translated with Chrome's built-in translator`, 'warn');
    }
    this.emit();
  }

  // At the very end: for every chapter that is still failed or partly
  // untranslated, work out the most likely reason and what to do about it.
  // Saved on the chapter (shown when hovering it in the list) and logged.
  async diagnose() {
    const scripts = this.translator?.scripts;
    const median = this.medianLength(null);
    const texts = new Map();
    for (const c of this.chapters) if (c.paragraphs?.length && !c.skip) {
      const k = c.paragraphs.join('\n');
      texts.set(k, [...(texts.get(k) || []), c.index + 1]);
    }
    const byCause = new Map();
    for (const ch of this.chapters) {
      if (ch.skip || ch.status === 'locked') continue;
      const left = ch.status === 'translated' && ch.tParagraphs
        ? ch.paragraphs.filter((p, k) => lineUntranslated(p, ch.tParagraphs[k], scripts)) : [];
      if (ch.status === 'translated' && !left.length) { if (ch.diagnosis) { ch.diagnosis = ''; await putChapter(ch); } continue; }
      const len = (ch.paragraphs || []).join('').length;
      const twins = ch.paragraphs?.length ? (texts.get(ch.paragraphs.join('\n')) || []).filter((n) => n !== ch.index + 1) : [];
      const err = ch.error || '';
      let cause, advice;
      if (/^Download failed/.test(err) || !ch.paragraphs?.length) {
        cause = 'download'; advice = 'The page could not be downloaded. Check that it opens in this browser, then Retry failed chapters.';
      } else if (twins.length) {
        cause = 'duplicate'; advice = `Same saved text as chapter ${twins.slice(0, 3).join(', ')}, so probably not the real chapter. Retry failed chapters downloads it again.`;
      } else if (len < 300 || (median && len < median * 0.25)) {
        cause = 'short'; advice = `Very short (${len} characters), probably an author's note or announcement. Safe to leave out or keep as is.`;
      } else if (/original text|untranslated/.test(err) || left.length) {
        const sample = (left[0] || ch.paragraphs.find((p) => p.length > 8) || '').slice(0, 40);
        cause = 'refused'; advice = `Gemini kept sending the text back untranslated${sample ? ` (e.g. "${sample}…")` : ''}. Check the chapter on the site; if it looks normal, try another model in Settings.`;
      } else if (/^Skipped/.test(err) || /high demand|overloaded|server|5\d\d/i.test(err)) {
        cause = 'busy';
        advice = (this.busyCount || 0) >= 5
          ? 'Gemini was overloaded ("high demand") during this run. Press Resume later, or pick another model in Settings.'
          : 'Gemini kept failing on this piece. Press Resume to try again.';
      } else {
        cause = 'other'; advice = err || 'Not translated.';
      }
      ch.diagnosis = advice;
      await putChapter(ch);
      if (!byCause.has(cause)) byCause.set(cause, { advice, chapters: [] });
      byCause.get(cause).chapters.push(ch.index + 1);
    }
    for (const { advice, chapters } of byCause.values()) {
      const list = chapters.length > 12 ? `${chapters.slice(0, 12).join(', ')} and ${chapters.length - 12} more` : chapters.join(', ');
      this.log(`Diagnosis, chapter${chapters.length > 1 ? 's' : ''} ${list}: ${advice}`, 'warn');
    }
  }

  // Typical chapter length (characters) of the other downloaded chapters.
  medianLength(except) {
    const lens = this.chapters.filter((c) => c !== except && c.paragraphs?.length && !c.skip)
      .map((c) => c.paragraphs.join('').length).sort((a, b) => a - b);
    return lens.length >= 5 ? lens[Math.floor(lens.length / 2)] : 0;
  }

  // Run the download loop and the translation workers until they all stop.
  // Returns the first real error (not a pause), if any.
  async runLoops(doTranslate, first) {
    this.crawlDone = false;
    const loops = [this.crawlLoop().finally(() => { this.crawlDone = true; this.kick(); this.renderer?.close(); })];
    if (doTranslate) {
      if (first) loops.push(this.translateBookTitle());
      for (let i = 0; i < this.maxParallel; i++) loops.push(this.translateLoop(i));
    }
    const results = await Promise.allSettled(loops);
    return results.find((r) => r.status === 'rejected' && r.reason?.name !== 'AbortError') || null;
  }

  // Once everything has been through the normal pipeline, look at the whole
  // book again: give failed chapters one more round, then re-translate any
  // paragraphs that are still in the original language inside chapters that
  // are otherwise translated. Whatever is still left is reported at the end.
  async finalCheck() {
    const retry = this.chapters.filter((c) => !c.skip && c.status === 'error');
    if (retry.length) {
      this.log(`Final check: trying ${retry.length} failed chapter(s) once more`);
      for (const ch of retry) {
        Object.assign(ch, retryPatch(ch));
        await putChapter(ch);
      }
      const fatal = await this.runLoops(true, false);
      if (fatal) throw fatal.reason;
      if (this.abort.signal.aborted) throw new DOMException('Aborted', 'AbortError');
    }
    await this.patchLeftovers();
    await this.fallbackLeftovers();
    await this.diagnose();
  }

  async patchLeftovers() {
    const scripts = this.translator.scripts;
    const items = [], touched = [];
    for (const ch of this.chapters) {
      if (ch.skip || ch.status !== 'translated' || !ch.tParagraphs) continue;
      // Single leftover words ("his mother's 遗物") get one try, ever.
      const residue = (src, out) => !ch.residueTried && hasResidue(src, out, scripts);
      const before = items.length;
      ch.paragraphs.forEach((p, k) => { if (lineUntranslated(p, ch.tParagraphs[k], scripts) || residue(p, ch.tParagraphs[k])) items.push({ ch, k }); });
      if (ch.title && (lineUntranslated(ch.title, ch.tTitle || ch.title, scripts) || residue(ch.title, ch.tTitle)
        || (!ch.titleTried && isMessyTitle(ch.title, ch.tTitle)))) items.push({ ch, k: 'title' });
      if (items.length > before) touched.push(ch);
    }
    if (!items.length) return;
    this.log(`Final check: ${items.length} title(s)/paragraph(s) are untranslated or need tidying; translating them again`);
    const budget = Number(this.settings.chunkChars) || 8000;
    const textOf = ({ ch, k }) => (k === 'title' ? cleanTitle(ch.title) : ch.paragraphs[k]);
    const groups = [];
    let cur = [], len = 0;
    for (const it of items) {
      const n = textOf(it).length;
      if (cur.length && (len + n > budget || cur.length >= MAX_LINES_PER_REQUEST)) { groups.push(cur); cur = []; len = 0; }
      cur.push(it); len += n;
    }
    if (cur.length) groups.push(cur);
    let fixed = 0;
    for (const [g, group] of groups.entries()) {
      let r;
      try {
        r = await this.translator.translateChunk({
          paragraphs: group.map(textOf),
          titleLines: new Set(group.flatMap(({ k }, j) => (k === 'title' ? [j] : []))),
          glossary: this.job.glossary || [],
          about: this.aboutBook(),
        }, this.abort.signal, (st) => this.setStatus(`Final check${groups.length > 1 ? ` (${g + 1}/${groups.length})` : ''}: ${st}`));
      } catch (e) {
        if (e.name === 'AbortError' || (e instanceof GeminiError && FATAL_KINDS.includes(e.kind))) throw e;
        this.log(`Final check: could not translate ${group.length} leftover paragraph(s): ${e.message}`, 'warn');
        continue;
      }
      group.forEach(({ ch, k }, j) => {
        if (r.kept.has(j) || !r.paragraphs[j]) return;
        if (k === 'title') ch.tTitle = fixTitleNumber(ch.title, r.paragraphs[j]);
        else ch.tParagraphs[k] = r.paragraphs[j];
        fixed++;
      });
      for (const ch of new Set(group.map((it) => it.ch))) await putChapter(ch);
      this.emit();
    }
    for (const ch of touched) { ch.residueTried = true; ch.titleTried = true; await putChapter(ch); }
    this.log(`Final check: translated ${fixed} of ${items.length} leftover title(s)/paragraph(s)`);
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
    const directLen = ex.paragraphs.join('').length;
    if (!this.renderer && directLen < 100 && !ex.locked) {
      // Probably a JavaScript-built page or an anti-bot check. But it can also
      // be a genuinely short chapter (an author's note), so only switch the
      // book to tab rendering if the rendered page really has more text.
      this.renderer = new TabRenderer();
      let tab = null;
      try {
        const r = await this.loadDoc(ch.url);
        tab = { ...r, ex: extractChapter(r.doc, r.finalUrl, opts) };
      } catch (e) {
        if (e.name === 'AbortError') throw e;
      }
      const tabLen = tab ? tab.ex.paragraphs.join('').length : 0;
      if (tab && tabLen >= 100 && tabLen > directLen * 2) {
        this.log('Direct download found no text; switching to “Render in background tab” mode', 'warn');
        this.job.fetchMode = 'tab';
        this.job.autoTab = true;
        await this.saveJob();
        ({ doc, finalUrl, ex } = tab);
      } else {
        this.renderer.close?.();
        this.renderer = null;
        if (directLen) this.log(`Chapter ${ch.index + 1} is very short (${directLen} characters); keeping it as it is`, 'warn');
      }
    }
    const paragraphs = [...ex.paragraphs];
    const hint = ch.titleHint && !isMetaLine(ch.titleHint) ? ch.titleHint : '';
    const title = hint && hint.length > ex.title.length ? hint : ex.title;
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
    return { title: hint || title, paragraphs, nextUrl: nextCh?.url || null, locked: ex.locked };
  }

  // The book is being continued: the last chapter had no "next" link when it
  // was downloaded, but newer chapters may have been published since.
  async recheckNext(last, urls) {
    if (!last.nextUrl) {
      this.setStatus('Looking for newer chapters…');
      try {
        const { nextUrl } = await this.fetchChapter(last);
        last.nextUrl = nextUrl && !urls.has(nextUrl) ? nextUrl : null;
        await putChapter(last);
        if (!last.nextUrl) this.log('No newer chapter is linked from the last one yet.', 'warn');
      } catch (e) {
        if (e.name === 'AbortError') throw e;
        this.log(`Could not look for newer chapters: ${e.message}`, 'error');
        return; // keep the flag so the next Resume tries again
      }
    }
    this.job.recheckNext = false;
    await this.saveJob();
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
        if (this.job.mode === 'follow' && last && this.job.recheckNext) await this.recheckNext(last, urls);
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
        let r = await this.fetchChapter(ch);
        // Much shorter than the chapters around it: often a page that had not
        // finished loading. Try once more before keeping it.
        const median = this.medianLength(ch);
        const len = r.paragraphs.join('').length;
        if (median && len < median * 0.3 && !r.locked) {
          await sleep(3000, signal);
          const again = await this.fetchChapter(ch);
          if (again.paragraphs.join('').length > len) r = again;
          if (r.paragraphs.join('').length < median * 0.3) {
            this.log(`Chapter ${i + 1} is much shorter than the others (${r.paragraphs.join('').length} vs about ${median} characters). Check it on the site; if text is missing, use “Download again” on failed chapters.`, 'warn');
          }
        }
        if (!r.paragraphs.length) throw new Error('No text found on page (try "Render in tab" mode or set a content selector)');
        // The same text as another chapter: the page did not load properly
        // (a placeholder, a sidebar or a block page), not the chapter.
        // Only checked in background-tab mode, where it was seen; a site can
        // legitimately post the same short notice twice.
        const key = r.paragraphs.join('\n');
        const twins = (this.textIndex?.get(key) || []).filter((x) => x !== ch.index);
        if (this.renderer && twins.length >= 2 && !r.locked) {
          throw new Error(`Same text as chapters ${twins.slice(0, 3).map((x) => x + 1).join(', ')}; the page probably did not load properly. Press Resume to download it again.`);
        }
        this.textIndex?.set(key, [...twins, ch.index]);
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
    const plan = chunkParagraphs(ch.paragraphs, Number(this.settings.chunkChars) || 8000, MAX_LINES_PER_REQUEST);
    let start = 0;
    ch.chunks = plan.map((c) => { const r = [start, start + c.length]; start += c.length; return r; });
    ch.tParts = [];
  }

  // Next unit of work: the earliest untranslated chunk of any downloaded
  // chapter, so parallel workers can share one long chapter. Short chapters
  // are batched together into one request (free quotas count requests, not
  // characters), up to the "characters per request" budget.
  nextUnit() {
    const budget = Number(this.settings.chunkChars) || 8000;
    const segs = [];
    let chars = 0, lines = 0;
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
          lines = b - a + 1;
          if (!whole) return { segs, chars, full: true };
        } else if (whole && chars + size <= budget && lines + b - a + 1 <= MAX_LINES_PER_REQUEST && segs.length < 12) {
          segs.push({ ch, i, key });
          chars += size;
          lines += b - a + 1;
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
      if (!unit.full && !this.crawlDone && unit.chars < (Number(this.settings.chunkChars) || 8000) * 0.6) {
        this.smallSince = this.smallSince || Date.now();
        if (Date.now() - this.smallSince < 30000) { await this.waitForWork(30000 - (Date.now() - this.smallSince), signal); continue; }
      }
      this.smallSince = 0;
      for (const sg of unit.segs) this.claimed.add(sg.key);
      this.active++;
      // Hard limit per request group: if Gemini keeps failing on one piece,
      // skip it (marked failed, retried and diagnosed at the end) instead of
      // holding up the rest of the book.
      const limitMs = (Number(this.settings.unitTimeoutMin) || 5) * 60000;
      const timer = new AbortController();
      const t = setTimeout(() => timer.abort(), limitMs);
      try {
        await this.translateUnit(unit, AbortSignal.any([signal, timer.signal]));
      } catch (e) {
        if (e.name === 'AbortError' && !signal.aborted && timer.signal.aborted) {
          for (const { ch } of unit.segs) {
            Object.assign(ch, { status: 'error', tParts: null, chunks: null, error: `Skipped: still not translated after ${Math.round(limitMs / 60000)} minutes. It will be tried again at the end.` });
            await putChapter(ch);
            this.log(`Chapter ${ch.index + 1}: ${ch.error}`, 'warn');
          }
          continue;
        }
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
        clearTimeout(t);
        this.active--;
        for (const sg of unit.segs) this.claimed.delete(sg.key);
        this.emit();
        this.kick();
      }
    }
  }

  // Background sent with every request, so names, pronouns and tone fit.
  aboutBook() {
    const { title, translatedTitle, description } = this.job;
    const name = [title, translatedTitle].filter((t, i, a) => t && a.indexOf(t) === i).join(' / ');
    return [name, (description || '').replace(/\s+/g, ' ').slice(0, 400)].filter(Boolean).join('\n');
  }

  // The few paragraphs just before a chunk. Chapters are translated in
  // parallel, so the previous one may not be translated yet; its original
  // text is always there and tells Gemini the same things.
  leadIn(ch, start) {
    const prev = start > 0 ? ch : this.chapters[ch.index - 1];
    if (!prev?.paragraphs?.length) return [];
    const done = start === 0 && prev.status === 'translated' && prev.tParagraphs?.length;
    const src = done ? prev.tParagraphs : prev.paragraphs;
    const end = start > 0 ? start : src.length;
    return src.slice(Math.max(0, end - 4), end).map((p) => p.slice(-300));
  }

  async translateUnit({ segs }, signal = this.abort.signal) {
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
        title: i === 0 ? cleanTitle(ch.title) : undefined,
        paragraphs: ch.paragraphs.slice(a, b),
        glossary: this.job.glossary || [],
        about: this.aboutBook(),
        context: this.leadIn(ch, a),
      }, signal, onStatus);
      results.push({ seg: first, title: r.title, paragraphs: r.paragraphs, aligned: r.aligned, kept: r.kept.size });
      this.addTerms(r.newTerms);
    } else {
      // Several short chapters in one request: each chapter's title becomes
      // its first line, and the answer is split back by line counts.
      const lines = [];
      const spans = segs.map(({ ch }) => {
        const start = lines.length;
        lines.push(cleanTitle(ch.title) || `Chapter ${ch.index + 1}`, ...ch.paragraphs);
        return [start, lines.length];
      });
      const r = await this.translator.translateChunk({
        paragraphs: lines,
        titleLines: new Set(spans.map(([a]) => a)),
        glossary: this.job.glossary || [],
        about: this.aboutBook(),
        context: this.leadIn(first.ch, 0),
      }, signal, onStatus);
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
      if (i === 0 && title) ch.tTitle = fixTitleNumber(ch.title, title);
      if (ch.chunks.every((_, k) => ch.tParts[k])) {
        const tParagraphs = ch.tParts.flatMap((p) => p.paragraphs);
        const kept = ch.tParts.reduce((n, p) => n + (p.kept || 0), 0);
        if (isMostlyUntranslated(ch.paragraphs, tParagraphs, this.translator.targetCode)) {
          // Never mark a chapter done when it is still in the original language.
          // Queue it again right away (it may have been one bad chapter in a
          // batch that was otherwise fine); after 2 tries show it as failed.
          ch.tParts = null; ch.chunks = null;
          ch.untranslatedTries = (ch.untranslatedTries || 0) + 1;
          if (ch.untranslatedTries < 2) {
            this.log(`Chapter ${ch.index + 1} came back in the original language; translating it again`, 'warn');
          } else {
            Object.assign(ch, { status: 'error', untranslatedTries: 0, error: 'Translation failed: Gemini kept returning the original text. Open the chapter to check what was downloaded (it may be a block page or scrambled text).' });
            this.log(`Chapter ${ch.index + 1}: ${ch.error}`, 'error');
          }
        } else {
          ch.untranslatedTries = 0;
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

// How a failed chapter is retried. If Gemini would not translate it, the
// saved text is probably not the real chapter (a half-loaded page, a notice
// or scrambled text), so download it again instead of re-sending it.
export function retryPatch(ch) {
  const redownload = !ch.paragraphs?.length || /original text|Same text/.test(ch.error || '') || /Same saved text/.test(ch.diagnosis || '');
  return redownload
    ? { status: 'pending', error: '', paragraphs: null, tParts: null, chunks: null, tParagraphs: null, tTitle: null, untranslatedTries: 0 }
    : { status: 'fetched', error: '', tParts: null, chunks: null, untranslatedTries: 0 };
}

// True when most real sentences of a chapter are identical to the original.
export function isMostlyUntranslated(paragraphs, tParagraphs, targetCode) {
  if (!paragraphs?.length || !tParagraphs?.length) return false;
  const { considered, echoed } = countEchoed(paragraphs, tParagraphs, targetScripts(targetCode));
  // Half the chapter, or a large block of it (e.g. the second half was left untranslated).
  return considered >= 2 && (echoed / considered >= 0.5 || (echoed >= 5 && echoed / considered >= 0.2));
}

// What is still not translated: chapters that are not translated at all,
// and translated chapters with paragraphs still in the original language.
export function translationReport(job, chapters, { range } = {}) {
  const scripts = targetScripts(langCode(job.targetLang, job.customLang));
  const rep = { notTranslated: [], leftover: [], paragraphs: 0, titles: [] };
  for (const c of chapters) {
    if (c.skip || c.status === 'locked' || !c.paragraphs?.length) continue;
    if (range && (c.index + 1 < range[0] || c.index + 1 > range[1])) continue;
    if (c.status !== 'translated') { rep.notTranslated.push(c.index + 1); continue; }
    if (c.title && lineUntranslated(c.title, c.tTitle || c.title, scripts)) rep.titles.push(c.index + 1);
    const n = c.paragraphs.filter((p, k) => lineUntranslated(p, c.tParagraphs?.[k], scripts)).length;
    if (n) { rep.leftover.push({ chapter: c.index + 1, count: n }); rep.paragraphs += n; }
  }
  return rep;
}

const listNums = (a) => (a.length > 12 ? `${a.slice(0, 12).join(', ')} and ${a.length - 12} more` : a.join(', '));

export function describeReport(rep) {
  const parts = [];
  if (rep.notTranslated.length) parts.push(`${rep.notTranslated.length} chapter(s) not translated (${listNums(rep.notTranslated)})`);
  if (rep.titles.length) parts.push(`${rep.titles.length} chapter title(s) not translated (${listNums(rep.titles)})`);
  if (rep.leftover.length) parts.push(`${rep.paragraphs} paragraph(s) still in the original language in ${rep.leftover.length} chapter(s) (${listNums(rep.leftover.map((l) => l.chapter))})`);
  return parts.length ? parts.join('; ') : 'everything is translated';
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
  p.chunksLeft = Math.ceil(charsLeft / ((await getSettingsSafe()).chunkChars || 8000));
  return { progress: p, chapters: chs };
}

export async function exportEpub(job, { includeUntranslated = true, bilingual = false, range, titleSuffix = '' } = {}) {
  let chs = (await listChapters(job.id)).filter((c) => !c.skip && c.status !== 'locked' && c.paragraphs?.length);
  if (range) chs = chs.filter((c) => c.index + 1 >= range[0] && c.index + 1 <= range[1]);
  const translating = job.targetLang && job.targetLang !== 'none';
  const chapters = [];
  let untranslated = 0;
  for (const c of chs) {
    if (translating && c.status === 'translated') {
      chapters.push({ title: c.tTitle || c.title || `Chapter ${c.index + 1}`, paragraphs: c.tParagraphs, original: bilingual ? c.paragraphs : null });
    } else if (!translating || includeUntranslated) {
      if (translating) untranslated++;
      chapters.push({ title: c.title || `Chapter ${c.index + 1}`, paragraphs: c.paragraphs });
    }
  }
  if (!chapters.length) throw new Error('No downloaded chapters yet.');
  const lang = translating ? langCode(job.targetLang, job.customLang) : (job.sourceLang || 'und');
  const blob = await buildEpub({
    title: ((translating && job.translatedTitle) || job.title) + titleSuffix,
    originalTitle: translating && job.translatedTitle ? job.title : '',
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
