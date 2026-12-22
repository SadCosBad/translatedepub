import { api, LANGUAGES, DEFAULT_MODELS, getSettings, saveSettings, langName, uid, fmtDuration, sanitizeFilename } from '../lib/util.js';
import { listJobs, getJob, putJob, putChapters, listChapters, deleteJob } from '../lib/db.js';
import { readTabDoc, fetchDoc, TabRenderer } from '../lib/fetchpage.js';
import { extractChapter, findChapterLinks, extractBookMeta, absUrl } from '../lib/extract.js';
import { listModels } from '../lib/gemini.js';
import { hasAccess, requestAccess, hasAllSites, requestAllSites, removeAllSites } from '../lib/perms.js';
import { JobRunner, jobProgress, exportEpub, resetChapters } from '../lib/job.js';

const app = document.getElementById('app');
const $ = (id) => document.getElementById(id);
const runners = new Map(); // jobId -> JobRunner (only in this tab)
let cleanupView = () => {};

function mount(tplId) {
  cleanupView();
  cleanupView = () => {};
  app.replaceChildren($(tplId).content.cloneNode(true));
}

function fillLangSelect(sel, value) {
  sel.replaceChildren(...LANGUAGES.map(([code, name]) => new Option(name, code)));
  sel.value = value;
}

function bindCustomLang(sel, wrap) {
  const upd = () => { wrap.hidden = sel.value !== 'custom'; };
  sel.addEventListener('change', upd);
  upd();
}

function el(tag, attrs = {}, ...children) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') e.className = v;
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else e.setAttribute(k, v);
  }
  e.append(...children);
  return e;
}

// ---------- Settings ----------
async function showSettings() {
  mount('tpl-settings');
  const s = await getSettings();
  const fields = ['apiKey', 'model', 'customLang', 'rpm', 'concurrency', 'chunkChars', 'thinking', 'extraInstructions', 'fetchDelayMs', 'fetchMode'];
  fillLangSelect($('s-targetLang'), s.targetLang);
  bindCustomLang($('s-targetLang'), $('s-customLang-wrap'));
  for (const f of fields) $(`s-${f}`).value = s[f] ?? '';
  $('s-fallbackModels').value = (s.fallbackModels || []).join(', ');
  $('s-autoGlossary').checked = !!s.autoGlossary;
  const dl = $('model-list');
  dl.replaceChildren(...DEFAULT_MODELS.map((m) => new Option(m, m)));

  $('s-show').onclick = () => {
    const i = $('s-apiKey');
    i.type = i.type === 'password' ? 'text' : 'password';
    $('s-show').textContent = i.type === 'password' ? 'Show' : 'Hide';
  };
  $('s-test').onclick = async () => {
    const out = $('s-test-result');
    out.textContent = 'Checking…';
    try {
      const models = await listModels($('s-apiKey').value.trim());
      const flash = models.filter((m) => /gemini/i.test(m.id) && !/(tts|image|embedding|live|audio|transcribe|robotics|computer)/i.test(m.id));
      dl.replaceChildren(...flash.map((m) => new Option(m.name, m.id)));
      out.textContent = `✅ Key works. ${flash.length} text models available (click the Model field to pick one). Flash / Flash-Lite models have free quota.`;
    } catch (e) {
      out.textContent = `❌ ${e.message}`;
    }
  };
  const showAccess = async () => {
    const all = await hasAllSites();
    $('s-access-status').textContent = all
      ? 'Chapterbound can read every website (it still only reads the pages of books you create).'
      : 'Chapterbound asks once per site (e.g. qidian.com and all its subdomains).';
    $('s-access-btn').textContent = all ? 'Go back to asking per site' : 'Allow on all sites (never ask again)';
    $('s-access-btn').onclick = () => {
      (all ? removeAllSites() : requestAllSites()).then(showAccess, (e) => { $('s-access-status').textContent = e.message; });
    };
  };
  showAccess();
  $('s-save').onclick = async () => {
    const patch = {
      targetLang: $('s-targetLang').value,
      fallbackModels: $('s-fallbackModels').value.split(',').map((x) => x.trim()).filter(Boolean),
      autoGlossary: $('s-autoGlossary').checked,
    };
    for (const f of fields) patch[f] = $(`s-${f}`).value.trim();
    for (const f of ['rpm', 'concurrency', 'chunkChars', 'fetchDelayMs']) patch[f] = Number(patch[f]);
    await saveSettings(patch);
    for (const r of runners.values()) if (r.running) r.limiter?.setRpm(patch.rpm);
    $('s-saved').textContent = 'Saved ✓ (running books pick up most changes after Pause → Start)';
    setTimeout(() => { if ($('s-saved')) $('s-saved').textContent = ''; }, 4000);
  };
}

// ---------- Book list ----------
// A job saved as "running" that no tab holds the lock for was interrupted
// (tab closed, browser crash). Show that instead of a stuck "Working…".
async function runningElsewhere(id) {
  if (!navigator.locks?.query) return false;
  const { held = [] } = await navigator.locks.query();
  return held.some((l) => l.name === `chapterbound-job-${id}`);
}

async function statusLabel(j) {
  if (runners.get(j.id)?.running) return 'Working…';
  if (j.status === 'running') return (await runningElsewhere(j.id)) ? 'Working in another tab…' : 'Interrupted (open it and press Resume)';
  return STATUS_LABEL[j.status] || j.status;
}

const STATUS_LABEL = {
  idle: 'Not started', running: 'Working…', paused: 'Paused', done: 'Done', partial: 'Done with errors',
  error: 'Stopped (error)', 'waiting-quota': 'Waiting for daily quota',
};

async function showBooks() {
  mount('tpl-books');
  const jobs = await listJobs();
  const list = $('book-list');
  if (!jobs.length) { list.append(el('div', { class: 'card' }, 'No books yet.')); return; }
  for (const j of jobs) {
    const { progress: p } = await jobProgress(j.id);
    const tr = j.targetLang && j.targetLang !== 'none';
    list.append(el('div', { class: 'card book' },
      el('div', {},
        el('a', { href: `#job=${j.id}` }, j.translatedTitle || j.title),
        el('div', { class: 'hint' }, `${j.translatedTitle ? j.title + ' · ' : ''}${p.total} chapters · downloaded ${p.fetched + p.translated} · ${tr ? `translated ${p.translated} → ${langName(j.targetLang, j.customLang)}` : 'no translation'}`)),
      el('div', { class: 'hint' }, await statusLabel(j))));
  }
}

// ---------- New book ----------
async function showNew(tabId, mode, tabUrl) {
  mount('tpl-new');
  if (tabUrl && !(await hasAccess([tabUrl]))) {
    const host = new URL(tabUrl).hostname;
    const msg = el('p', { class: 'warn' });
    const after = (ok) => {
      if (ok) showNew(tabId, mode, tabUrl);
      else msg.textContent = 'Access was not granted. Click a button again and choose “Allow” in the browser’s dialog.';
    };
    const fail = (e) => { msg.textContent = `${e.message}`; };
    const btn = el('button', { class: 'primary' }, `Allow on ${host.replace(/^www\./, '')}`);
    btn.onclick = () => { requestAccess([tabUrl]).then(after, fail); };
    const all = el('button', {}, 'Allow on all sites (never ask again)');
    all.onclick = () => { requestAllSites().then(after, fail); };
    $('new-loading').replaceChildren(
      el('p', {}, `Chapterbound only reads the sites you allow. Allow it to read ${host} and its subdomains? This is asked once per site.`),
      el('div', { class: 'row' }, btn, all),
      el('p', { class: 'hint' }, 'Your browser will show a small dialog asking to confirm. You can change this later in Settings → Website access, or in the browser’s extension details.'),
      msg);
    return;
  }
  const s = await getSettings();
  let doc, pageUrl, chapters = [];
  try {
    ({ doc, finalUrl: pageUrl } = await readTabDoc(tabId));
  } catch (e) {
    $('new-loading').textContent = `Could not read that tab: ${e.message}. Make sure the page is still open and the extension has access to the site.`;
    return;
  }
  const meta = extractBookMeta(doc);
  $('n-title').value = meta.title;
  $('n-author').value = meta.author;
  $('n-description').value = meta.description;
  fillLangSelect($('n-targetLang'), s.targetLang);
  $('n-customLang').value = s.customLang || '';
  bindCustomLang($('n-targetLang'), $('n-customLang-wrap'));
  $('n-fetchMode').value = s.fetchMode;
  const selectors = () => ({
    contentSelector: $('n-contentSelector').value.trim(),
    titleSelector: $('n-titleSelector').value.trim(),
    nextSelector: $('n-nextSelector').value.trim(),
    junkRegex: $('n-junkRegex').value.trim(),
  });

  let createAccessOk = false;
  const refreshAccess = () => hasAccess([pageUrl, ...chapters.map((c) => c.url)]).then((ok) => { createAccessOk = ok; });
  const renderChapterList = () => {
    refreshAccess();
    $('n-count').textContent = `(${chapters.length} found)`;
    $('n-from').value = 1;
    $('n-to').value = chapters.length;
    const box = $('n-chapters');
    box.replaceChildren(...chapters.slice(0, 3000).map((c, i) => el('div', {},
      el('span', { class: 'idx' }, String(i + 1)), el('span', { class: 't', title: c.url }, c.title))));
    if (chapters.length > 3000) box.append(el('div', { class: 'hint' }, `…and ${chapters.length - 3000} more`));
  };

  let firstChapter = null; // extracted data for preview / reuse
  const preview = async () => {
    const box = $('n-preview');
    box.textContent = 'Loading…';
    try {
      let d = doc, u = pageUrl;
      if (mode === 'toc') {
        if (!chapters.length) { box.textContent = 'No chapters to preview.'; return; }
        const url = chapters[0].url;
        if ($('n-fetchMode').value === 'tab') {
          const r = new TabRenderer();
          try { ({ doc: d, finalUrl: u } = await r.render(url)); } finally { r.close(); }
        } else {
          ({ doc: d, finalUrl: u } = await fetchDoc(url));
        }
      }
      firstChapter = extractChapter(d, u, selectors());
      const ps = firstChapter.paragraphs;
      box.replaceChildren(
        el('p', {}, el('strong', {}, firstChapter.title)),
        ...ps.slice(0, 12).map((p) => el('p', {}, p)),
        el('p', { class: 'hint' }, `${ps.length} paragraphs, ${ps.join('').length} characters.` +
          (mode !== 'toc' ? ` Next chapter link: ${firstChapter.next ? firstChapter.next.url : 'not found'}` : '')));
      if (!ps.length) box.prepend(el('p', { class: 'warn' }, 'No text found. Try “Render in background tab”, or set the chapter text selector under Advanced.'));
    } catch (e) {
      box.textContent = `Preview failed: ${e.message}`;
    }
  };

  if (mode === 'toc') {
    $('n-toc-card').hidden = false;
    chapters = findChapterLinks(doc, pageUrl);
    renderChapterList();
    $('n-reverse').onclick = () => { chapters.reverse(); renderChapterList(); };
    $('n-sort').onclick = () => {
      const num = (u) => { const m = u.match(/(\d+)(?!.*\d)/); return m ? Number(m[1]) : 0; };
      chapters.sort((a, b) => num(a.url) - num(b.url));
      renderChapterList();
    };
    $('n-use-paste').onclick = () => {
      chapters = $('n-paste').value.split(/\s+/).map((x) => absUrl(x.trim(), pageUrl)).filter((u) => u && /^https?:/.test(u))
        .map((url, i) => ({ url, title: `Chapter ${i + 1}` }));
      renderChapterList();
      preview();
    };
  } else if (mode === 'follow') {
    $('n-follow-card').hidden = false;
  }
  $('n-repreview').onclick = preview;
  await refreshAccess();
  $('new-loading').hidden = true;
  $('new-form').hidden = false;
  await preview();

  $('n-create').onclick = async () => {
    // Ask only if some chapter link is on a site that isn't allowed yet
    // (checked ahead of time because the request must happen in the click).
    const access = createAccessOk ? Promise.resolve(true) : requestAccess([pageUrl, ...chapters.map((c) => c.url)]);
    $('n-create').disabled = true;
    if (!(await access.catch((e) => { alert(e.message); return false; }))) {
      alert('Chapterbound needs permission to read the chapter pages of this site.');
      $('n-create').disabled = false;
      return;
    }
    const id = uid();
    const job = {
      id, mode, title: $('n-title').value.trim() || 'Untitled', author: $('n-author').value.trim(),
      description: $('n-description').value.trim(), sourceUrl: pageUrl, sourceLang: meta.lang || '',
      targetLang: $('n-targetLang').value, customLang: $('n-customLang').value.trim(),
      fetchMode: $('n-fetchMode').value, selectors: selectors(),
      maxChapters: Number($('n-max').value) || 3000,
      glossary: [], status: 'idle', createdAt: Date.now(), updatedAt: Date.now(),
    };
    let rows;
    if (mode === 'toc') {
      const from = Math.max(1, Number($('n-from').value) || 1);
      const to = Math.min(chapters.length, Number($('n-to').value) || chapters.length);
      rows = chapters.slice(from - 1, to).map((c, i) => ({ jobId: id, index: i, url: c.url, titleHint: c.title, status: 'pending' }));
      if (!rows.length) { alert('No chapters selected.'); $('n-create').disabled = false; return; }
    } else {
      // The current page is chapter 1; reuse what we already extracted.
      const fc = firstChapter || extractChapter(doc, pageUrl, selectors());
      rows = [{
        jobId: id, index: 0, url: pageUrl, title: fc.title, paragraphs: fc.paragraphs,
        nextUrl: mode === 'follow' ? fc.next?.url || null : null,
        status: fc.paragraphs.length ? 'fetched' : 'pending',
      }];
    }
    await putJob(job);
    await putChapters(rows);
    history.replaceState(null, '', location.pathname + `#job=${id}`);
    await showJob(id, true);
  };
}

// ---------- Job view ----------
function getRunner(id) {
  if (!runners.has(id)) runners.set(id, new JobRunner(id));
  return runners.get(id);
}

// Chrome's Memory Saver (and Firefox under memory pressure) may discard a
// background tab, which silently kills a running job. Opt out while working.
async function setDiscardable(discardable) {
  try {
    const tab = await api.tabs.getCurrent();
    if (tab?.id != null) await api.tabs.update(tab.id, { autoDiscardable: discardable });
  } catch { /* not supported in this browser */ }
}

async function startJob(id) {
  const runner = getRunner(id);
  if (runner.running) return;
  setDiscardable(false);
  // Stay non-discardable while waiting for the daily quota reset too, or the
  // automatic restart after midnight Pacific never happens.
  const done = () => { if (![...runners.values()].some((r) => r.running || r.job?.status === 'waiting-quota')) setDiscardable(true); };
  // Prevent the same book from running in two tabs at once.
  if (navigator.locks) {
    navigator.locks.request(`chapterbound-job-${id}`, { ifAvailable: true }, async (lock) => {
      if (!lock) { runner.log('This book is already running in another Chapterbound tab.', 'error'); runner.emit(); done(); return; }
      try { await runner.start(await getSettings()); } finally { done(); }
    });
  } else {
    runner.start(await getSettings()).finally(done);
  }
}

async function showJob(id, autoStart = false) {
  mount('tpl-job');
  let job = await getJob(id);
  if (!job) { app.textContent = 'Book not found.'; return; }
  const runner = getRunner(id);
  const translating = () => job.targetLang && job.targetLang !== 'none';

  fillLangSelect($('j-targetLang'), job.targetLang);
  $('j-customLang').value = job.customLang || '';
  bindCustomLang($('j-targetLang'), $('j-customLang-wrap'));
  const saveLang = async () => {
    if (runner.running) {
      alert('Pause first, then change the language.');
      $('j-targetLang').value = job.targetLang;
      $('j-customLang').value = job.customLang || '';
      $('j-customLang-wrap').hidden = job.targetLang !== 'custom';
      return;
    }
    job = await getJob(id);
    job.targetLang = $('j-targetLang').value;
    job.customLang = $('j-customLang').value.trim();
    job.translatedTitle = '';
    await putJob(job);
    runner.log('Language changed. Use “Re-translate all” to translate already-translated chapters again.', 'warn');
    render();
  };
  $('j-targetLang').addEventListener('change', saveLang);
  $('j-customLang').addEventListener('change', saveLang);

  const glossaryText = (g) => (g || []).map((t) => `${t.source} = ${t.target}`).join('\n');
  $('j-glossary').value = glossaryText(job.glossary);
  $('j-gcount').textContent = (job.glossary || []).length;
  let glossaryDirty = false;
  $('j-glossary').addEventListener('input', () => { glossaryDirty = true; });
  $('j-gsave').onclick = async () => {
    const fresh = await getJob(id);
    fresh.glossary = $('j-glossary').value.split('\n').map((l) => l.split(/\s*=\s*/))
      .filter((p) => p.length >= 2 && p[0].trim() && p[1].trim())
      .map(([source, ...rest]) => ({ source: source.trim(), target: rest.join('=').trim() }));
    await putJob(fresh);
    if (runner.job) runner.job.glossary = fresh.glossary;
    glossaryDirty = false;
    $('j-gsaved').textContent = 'Saved ✓';
    setTimeout(() => { if ($('j-gsaved')) $('j-gsaved').textContent = ''; }, 3000);
  };

  const logBox = $('j-log');
  const addLog = (e) => {
    const line = el('div', { class: e.level }, `${new Date(e.t).toLocaleTimeString()}  ${e.msg}`);
    logBox.append(line);
    logBox.scrollTop = logBox.scrollHeight;
  };
  runner.logs.forEach(addLog);
  const onLog = (ev) => addLog(ev.detail);

  let rendering = false, renderAgain = false;
  let accessUrls = [job.sourceUrl];
  let startAccessOk = false;
  const render = async () => {
    // An update that arrives while a render is in flight is not dropped (the
    // final "done" state would otherwise never show): it schedules one more.
    if (rendering) { renderAgain = true; return; }
    rendering = true;
    try {
      job = runner.job && runner.running ? runner.job : await getJob(id);
      if (!job || !$('j-title')) return;
      const { progress: p, chapters } = await jobProgress(id);
      accessUrls = [job.sourceUrl, ...new Set(chapters.map((c) => c.url))].filter(Boolean).slice(0, 5000);
      startAccessOk = await hasAccess(accessUrls);
      $('j-title').textContent = job.translatedTitle ? `${job.translatedTitle} (${job.title})` : job.title;
      const done = p.fetched + p.translated;
      const total = Math.max(1, p.total - p.skipped);
      $('j-bar-dl').style.width = `${(100 * done) / total}%`;
      $('j-pb-dl').setAttribute('aria-valuenow', String(Math.round((100 * done) / total)));
      $('j-dl-text').textContent = `Downloaded ${done} / ${p.total - p.skipped} chapters${p.error ? ` · ${p.error} failed` : ''}${p.locked ? ` · ${p.locked} paid/locked (skipped)` : ''}${job.mode === 'follow' ? ' (more are found as it goes)' : ''}`;
      if (translating()) {
        $('j-bar-tr').parentElement.hidden = false;
        $('j-bar-tr').style.width = `${(100 * p.translated) / total}%`;
        $('j-pb-tr').setAttribute('aria-valuenow', String(Math.round((100 * p.translated) / total)));
        const s = await getSettings();
        const eta = (p.chunksLeft / Math.max(1, Number(s.rpm) || 10)) * 60000;
        $('j-tr-text').textContent = `Translated ${p.translated} / ${p.total - p.skipped} into ${langName(job.targetLang, job.customLang)}` +
          (p.chunksLeft ? ` · ~${p.chunksLeft} requests left, roughly ${fmtDuration(eta)} at ${s.rpm} requests/min (daily quota permitting)` : '') +
          (job.stats?.requests ? ` · ${job.stats.requests} requests so far` : '');
      } else {
        $('j-bar-tr').parentElement.hidden = true;
        $('j-tr-text').textContent = 'No translation for this book.';
      }
      let status = runner.running ? (runner.status || 'Working…') : await statusLabel(job);
      if (!runner.running && job.error) status += ` — ${job.error}`;
      if (job.status === 'waiting-quota' && job.resumeAt && runner.resumeTimer) status += ` (resumes around ${new Date(job.resumeAt).toLocaleString()})`;
      $('j-status').textContent = status;
      $('j-start').disabled = runner.running;
      $('j-pause').disabled = !runner.running && job.status !== 'waiting-quota';
      $('j-start').textContent = job.status === 'idle' ? 'Start' : 'Resume';
      if (!$('j-from').value) $('j-from').value = 1;
      $('j-to').max = $('j-from').max = p.total;
      if (!$('j-to').value || $('j-to').dataset.auto !== 'no') $('j-to').value = p.total;
      if (!glossaryDirty) {
        $('j-glossary').value = glossaryText(job.glossary);
        $('j-gcount').textContent = (job.glossary || []).length;
      }
      const box = $('j-chapters');
      if (box.closest('details').open) {
        box.replaceChildren(...chapters.map((c) => el('div', {},
          el('span', { class: 'idx' }, String(c.index + 1)),
          el('span', { class: 't', title: c.error || c.url }, (c.tTitle && c.status === 'translated' ? c.tTitle : c.title || c.titleHint || c.url)),
          el('span', { class: `st ${c.status}` }, c.status === 'error' ? 'failed' : c.status === 'locked' ? '🔒 locked' : c.status === 'fetched' && translating() ? 'downloaded' : c.status),
          (/^https?:/i.test(c.url) ? el('a', { href: c.url, target: '_blank', rel: 'noopener noreferrer' }, '↗') : ''))));
      }
    } finally {
      rendering = false;
      if (renderAgain) { renderAgain = false; setTimeout(render, 500); }
    }
  };
  $('j-to').addEventListener('input', () => { $('j-to').dataset.auto = 'no'; });
  $('j-chapters').closest('details').addEventListener('toggle', render);

  runner.addEventListener('update', render);
  runner.addEventListener('log', onLog);
  cleanupView = () => { runner.removeEventListener('update', render); runner.removeEventListener('log', onLog); };

  $('j-start').onclick = () => {
    (startAccessOk ? Promise.resolve(true) : requestAccess(accessUrls))
      .then((ok) => { if (!ok) runner.log('Website access was not granted; chapters from that site cannot be downloaded.', 'warn'); return startJob(id); })
      .catch((e) => runner.log(e.message, 'error'))
      .then(render);
  };
  $('j-pause').onclick = () => { runner.pause(); render(); };
  $('j-delete').onclick = async () => {
    if (!confirm('Delete this book and all downloaded/translated chapters? This cannot be undone.')) return;
    // Wait for the run to finish its last save, or it would write the job back
    // after the delete and leave a "ghost" book with no chapters.
    await runner.stop();
    runners.delete(id);
    await deleteJob(id);
    location.hash = '';
  };
  const whenStopped = (fn) => async () => {
    if (runner.running) { alert('Pause first.'); return; }
    await fn();
    render();
  };
  $('j-retry').onclick = whenStopped(async () => {
    const n = await resetChapters(id, (c) => c.status === 'error', (c) => ({ status: c.paragraphs?.length ? 'fetched' : 'pending', error: '' }));
    runner.log(`${n} failed chapter(s) queued again. Press Resume.`);
  });
  $('j-retranslate').onclick = whenStopped(async () => {
    if (!confirm('Translate every chapter again? This uses your Gemini quota again.')) return;
    const n = await resetChapters(id, (c) => c.status === 'translated' || c.tParts,
      () => ({ status: 'fetched', tParts: null, chunks: null, tParagraphs: null, tTitle: null }));
    const j = await getJob(id); j.translatedTitle = ''; await putJob(j);
    runner.log(`${n} chapter(s) will be translated again. Press Resume.`);
  });
  $('j-redownload').onclick = whenStopped(async () => {
    if (!confirm('Download every chapter again? Translations of those chapters are discarded.')) return;
    const n = await resetChapters(id, () => true,
      () => ({ status: 'pending', paragraphs: null, tParts: null, chunks: null, tParagraphs: null, tTitle: null }));
    runner.log(`${n} chapter(s) will be downloaded again. Press Resume.`);
  });
  $('j-build').onclick = async () => {
    const out = $('j-build-result');
    out.textContent = 'Building…';
    try {
      const fresh = await getJob(id);
      const range = [Number($('j-from').value) || 1, Number($('j-to').value) || Infinity];
      const { blob, count, untranslated } = await exportEpub(fresh, {
        bilingual: $('j-bilingual').checked, includeUntranslated: $('j-untranslated').checked, range,
      });
      const { progress: tot } = await jobProgress(id);
      const partial = range[0] > 1 || range[1] < tot.total;
      const name = sanitizeFilename(fresh.translatedTitle || fresh.title) + (partial ? ` (${range[0]}-${Math.min(range[1], tot.total)})` : '') + '.epub';
      const url = URL.createObjectURL(blob);
      // Some systems reject non-ASCII file names: fall back to simpler names.
      const ascii = name.replace(/[^\x20-\x7E]+/g, '').replace(/\s+/g, ' ').replace(/^[\s.]+/, '').trim();
      const asciiOk = /[A-Za-z0-9]{3}/.test(ascii.replace(/\.epub$/, ''));
      const candidates = [name, asciiOk ? ascii : '', `chapterbound-${id}.epub`].filter(Boolean);
      let ok = false;
      for (const filename of candidates) {
        try { await api.downloads.download({ url, filename, saveAs: false }); ok = true; break; } catch { /* try next */ }
      }
      if (!ok) {
        // Fallback: plain link download.
        const a = el('a', { href: url, download: name });
        document.body.append(a);
        a.click();
        a.remove();
      }
      setTimeout(() => URL.revokeObjectURL(url), 120000);
      out.textContent = `Saved “${name}”: ${count} chapters, ${(blob.size / 1048576).toFixed(1)} MB${untranslated ? `, ${untranslated} not translated yet` : ''}.`;
    } catch (e) {
      out.textContent = `❌ ${e.message}`;
    }
  };

  await render();
  if (autoStart) await startJob(id);
}

// ---------- routing ----------
async function route() {
  const params = new URLSearchParams(location.search);
  const hash = location.hash.slice(1);
  if (params.get('tab') && !hash) {
    const tabId = Number(params.get('tab'));
    const mode = params.get('mode') || 'toc';
    const tabUrl = params.get('url') || '';
    // Forget the query so a reload does not create the book twice.
    history.replaceState(null, '', location.pathname);
    return showNew(tabId, mode, tabUrl);
  }
  if (hash === 'settings') return showSettings();
  if (hash.startsWith('job=')) return showJob(hash.slice(4));
  return showBooks();
}

$('nav-books').onclick = (e) => {
  e.preventDefault();
  if (location.hash) location.hash = ''; else route();
};
window.addEventListener('hashchange', route);
window.addEventListener('beforeunload', (e) => {
  if ([...runners.values()].some((r) => r.running)) { e.preventDefault(); e.returnValue = ''; }
});
route();
