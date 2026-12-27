// Run from the repo root: npm i --no-save fake-indexeddb linkedom && EXT_DIR="$PWD" node --test tests/job.test.mjs
import 'fake-indexeddb/auto';
import { DOMParser } from 'linkedom';
globalThis.DOMParser = DOMParser;
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';

const EXT = process.env.EXT_DIR || path.resolve(import.meta.dirname, '../ext');
const { JobRunner } = await import(`${EXT}/src/lib/job.js`);
const { putJob, putChapters, getJob, listChapters, deleteJob } = await import(`${EXT}/src/lib/db.js`);
const { classifyError, FATAL_KINDS } = await import(`${EXT}/src/lib/gemini.js`);

const settings = { apiKey: 'k', model: 'm', fallbackModels: [], rpm: 1000, concurrency: 3, chunkChars: 400, thinking: '', autoGlossary: false, fetchDelayMs: 0 };

// Fake Gemini: echoes every numbered line as "EN:<text>" after `delay` ms.
function fakeGemini({ delay = 30, fail } = {}) {
  let calls = 0;
  globalThis.fetch = async (url, init) => {
    calls++;
    await new Promise((r) => setTimeout(r, delay));
    if (fail) return new Response(JSON.stringify(fail.body), { status: fail.status });
    const body = JSON.parse(init.body);
    const text = inputLines(init).map((l) => l.replace(/^(\[(?:T|\d+)\] ).*$/, '$1EN:translated line')).join('\n');
    return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text }] }, finishReason: 'STOP' }] }), { status: 200 });
  };
  return () => calls;
}

// The lines of a request (<p n="3">…</p>) as numbered lines ("[3] …").
function inputLines(init) {
  const text = JSON.parse(init.body).contents[0].parts[0].text.split('<source_text>')[1].split('</source_text>')[0];
  return [...text.matchAll(/^<(?:p|title) n="(\d+)">(.*)<\/(?:p|title)>$/gm)].map((m) => `[${m[1]}] ${m[2]}`);
}

let n = 0;
async function makeJob(chapters = 12) {
  const id = `job${++n}`;
  await putJob({ id, mode: 'toc', title: 'T', targetLang: 'en', glossary: [], status: 'idle', translatedTitle: 'x' });
  await putChapters(Array.from({ length: chapters }, (_, i) => ({
    jobId: id, index: i, url: `https://example.com/${i}`, title: `第${i + 1}章`, status: 'fetched',
    paragraphs: Array.from({ length: 4 }, (_, k) => `段落${i}-${k}`.repeat(10)),
  })));
  return id;
}

test('translation finishes promptly: idle workers are woken, not left on 5 s fallback timers', async () => {
  const calls = fakeGemini();
  const id = await makeJob(12);
  const r = new JobRunner(id);
  const t0 = Date.now();
  await r.start(settings);
  const ms = Date.now() - t0;
  const chs = await listChapters(id);
  assert.equal((await getJob(id)).status, 'done');
  assert.ok(chs.every((c) => c.status === 'translated'), 'all translated');
  assert.ok(chs[0].tParagraphs[0].startsWith('EN:'));
  assert.ok(ms < 4000, `took ${ms} ms`);
  assert.ok(calls() >= 2);
});

test('start() is idempotent and an immediate pause() takes effect', async () => {
  fakeGemini({ delay: 200 });
  const id = await makeJob(6);
  const r = new JobRunner(id);
  const p1 = r.start(settings);
  const p2 = r.start(settings);
  assert.equal(p1, p2, 'second start returns the same run');
  r.pause();
  await p1;
  assert.equal(r.running, false);
  assert.equal((await getJob(id)).status, 'paused');
});

test('stop() waits for the final save, so deleting afterwards leaves no ghost job', async () => {
  fakeGemini({ delay: 100 });
  const id = await makeJob(6);
  const r = new JobRunner(id);
  r.start(settings);
  await new Promise((res) => setTimeout(res, 50));
  await r.stop();
  await deleteJob(id);
  await new Promise((res) => setTimeout(res, 300));
  assert.equal(await getJob(id), undefined);
  assert.equal((await listChapters(id)).length, 0);
});

test('unsupported-location 400 stops the job instead of failing every chapter', async () => {
  const calls = fakeGemini({ fail: { status: 400, body: { error: { code: 400, status: 'FAILED_PRECONDITION', message: 'User location is not supported for the API use.' } } } });
  const id = await makeJob(12);
  const r = new JobRunner(id);
  await r.start(settings);
  const job = await getJob(id);
  assert.equal(job.status, 'error');
  assert.match(job.error, /location/);
  assert.ok((await listChapters(id)).every((c) => c.status === 'fetched'), 'no chapter marked failed');
  assert.ok(calls() <= settings.concurrency + 1, `made ${calls()} calls`);
});

test('classifyError kinds', () => {
  assert.equal(classifyError(400, { error: { status: 'FAILED_PRECONDITION', message: 'x' } }).kind, 'account');
  assert.equal(classifyError(400, { error: { message: 'API key not valid. Please pass a valid API key.' } }).kind, 'auth');
  assert.equal(classifyError(400, { error: { message: 'Invalid JSON payload' } }).kind, 'bad-request');
  const daily = classifyError(429, { error: { message: 'quota', details: [{ '@type': 'type.googleapis.com/google.rpc.QuotaFailure', violations: [{ quotaId: 'GenerateRequestsPerDayPerProjectPerModel-FreeTier' }] }] } });
  assert.equal(daily.kind, 'daily-quota');
  const rate = classifyError(429, { error: { message: 'quota', details: [{ '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '7s' }] } });
  assert.equal(rate.kind, 'rate');
  assert.equal(rate.retryAfterMs, 7000);
  assert.ok(FATAL_KINDS.includes('account'));
});

// ---------- untranslated (echoed) answers ----------
const { countEchoed } = await import(`${EXT}/src/lib/gemini.js`);
const { isMostlyUntranslated } = await import(`${EXT}/src/lib/job.js`);

// Fake Gemini that repeats the input unchanged for the first `echoCalls` requests.
function echoingGemini(echoCalls) {
  let calls = 0;
  globalThis.fetch = async (url, init) => {
    calls++;
    const body = JSON.parse(init.body);
    const echo = calls <= echoCalls;
    const text = inputLines(init).map((l) => (echo ? l : l.replace(/^(\[(?:T|\d+)\] ).*$/, '$1EN:translated line'))).join('\n');
    return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text }] }, finishReason: 'STOP' }] }), { status: 200 });
  };
  return () => calls;
}

test('countEchoed ignores short lines and spots copied sentences', () => {
  const src = ['第一章', '他走进了房间，看见了她。', '“你好吗？”她问道，声音很轻。'];
  assert.deepEqual(countEchoed(src, ['Chapter 1', 'He walked in and saw her.', '"How are you?" she asked softly.']), { considered: 2, echoed: 0 });
  assert.deepEqual(countEchoed(src, ['第一章', '他走进了房间，看见了她。', '“你好吗？” 她问道，声音很轻。']), { considered: 2, echoed: 2 });
  assert.equal(isMostlyUntranslated(src, src), true);
  assert.equal(isMostlyUntranslated(src, ['x', 'He walked in.', 'Hi.']), false);
});

test('an answer that repeats the original text is retried, not saved as translated', async () => {
  const calls = echoingGemini(1);
  const id = await makeJob(1);
  const r = new JobRunner(id);
  await r.start({ ...settings, concurrency: 1 });
  const [ch] = await listChapters(id);
  assert.equal(ch.status, 'translated');
  assert.ok(ch.tParagraphs.every((p) => p.startsWith('EN:')), 'translated on retry');
  assert.equal(calls(), 2);
});

test('chapters saved in the original language by an older version are translated again on Resume', async () => {
  echoingGemini(0);
  const id = await makeJob(3);
  const chs = await listChapters(id);
  chs[1].status = 'translated'; chs[1].tParagraphs = chs[1].paragraphs.slice(); chs[1].tTitle = chs[1].title;
  chs[2].status = 'translated'; chs[2].tParagraphs = chs[2].paragraphs.map(() => 'EN:done'); chs[2].tTitle = 'x';
  await putChapters(chs);
  const r = new JobRunner(id);
  await r.start(settings);
  const after = await listChapters(id);
  assert.ok(after.every((c) => c.status === 'translated'));
  assert.ok(after[1].tParagraphs.every((p) => p.startsWith('EN:')), 'echoed chapter redone');
});

const { lineUntranslated } = await import(`${EXT}/src/lib/gemini.js`);

test('lines still in the original writing system count as untranslated', () => {
  const s = '他走进了房间，看见了她站在窗前。';
  const en = ['Latin'];
  assert.equal(lineUntranslated(s, 'He walked into the room and saw her by the window.', en), false);
  assert.equal(lineUntranslated(s, 'He walked in, 看见了她站在窗前。', en), true, 'half Chinese');
  assert.equal(lineUntranslated(s, '他走进了房间，看见了她站在窗前', en), true, 'copied');
  assert.equal(lineUntranslated(s, 'Zhang San (张三) walked into the room and saw her.', en), false, 'a name in brackets is fine');
  assert.equal(lineUntranslated('嗯。', '嗯。', en), null, 'too short to judge');
  assert.equal(lineUntranslated(s, 'He walked in, 看见了她站在窗前。', null), false, 'unknown target: only exact copies count');
});

test('one chapter left untranslated inside an otherwise good batch is queued again', async () => {
  // Every first answer leaves chapter "第3章" in Chinese; the request as a whole passes.
  let calls = 0;
  const seen = new Set();
  globalThis.fetch = async (url, init) => {
    calls++;
    const lines = inputLines(init);
    let inCh3 = false;
    const text = lines.map((l) => {
      if (/^\[\d+\] 第\d+章$/.test(l)) inCh3 = /第3章$/.test(l);
      const echo = inCh3 && !seen.has('3');
      return echo ? l : l.replace(/^(\[(?:T|\d+)\] ).*$/, '$1EN:translated line');
    }).join('\n');
    if (lines.some((l) => /第3章$/.test(l))) seen.add('3');
    return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text }] }, finishReason: 'STOP' }] }), { status: 200 });
  };
  const id = await makeJob(6);
  const r = new JobRunner(id);
  await r.start({ ...settings, chunkChars: 100000, concurrency: 1 });
  const chs = await listChapters(id);
  assert.equal((await getJob(id)).status, 'done');
  assert.ok(chs.every((c) => c.status === 'translated'), chs.map((c) => c.status).join());
  assert.ok(chs[2].tParagraphs.every((p) => p.startsWith('EN:')), 'chapter 3 redone');
  assert.equal(calls, 2);
});

test('Resume also redoes chapters that were saved half in the original language', async () => {
  globalThis.fetch = async (url, init) => {
    const text = inputLines(init).map((l) => l.replace(/^(\[(?:T|\d+)\] ).*$/, '$1EN:translated line')).join('\n');
    return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text }] }, finishReason: 'STOP' }] }), { status: 200 });
  };
  const id = await makeJob(2);
  const chs = await listChapters(id);
  chs[0].status = 'translated'; chs[0].tTitle = 'x';
  chs[0].tParagraphs = chs[0].paragraphs.map((p, k) => (k < 2 ? 'EN:ok' : 'Some words ' + p));
  await putChapters(chs);
  await new JobRunner(id).start(settings);
  const after = await listChapters(id);
  assert.ok(after[0].tParagraphs.every((p) => p.startsWith('EN:translated')), after[0].tParagraphs.join('|'));
});

// ---------- final check ----------
const { translationReport } = await import(`${EXT}/src/lib/job.js`);
const okLine = (l) => l.replace(/^(\[\d+\] ).*$/, '$1EN:translated line');
const reply = (text) => new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text }] }, finishReason: 'STOP' }] }), { status: 200 });

test('final check gives failed chapters one more try before finishing', async () => {
  let failedOnce = false;
  globalThis.fetch = async (url, init) => {
    const lines = inputLines(init);
    if (!failedOnce && lines.some((l) => l.includes('段落1-0'))) {
      failedOnce = true;
      return new Response(JSON.stringify({ error: { message: 'Invalid argument' } }), { status: 400 });
    }
    return reply(lines.map(okLine).join('\n'));
  };
  const id = await makeJob(3);
  await new JobRunner(id).start({ ...settings, chunkChars: 100, concurrency: 1 });
  const chs = await listChapters(id);
  assert.ok(failedOnce);
  assert.ok(chs.every((c) => c.status === 'translated'), chs.map((c) => c.status).join());
  assert.equal((await getJob(id)).status, 'done');
});

test('final check re-translates single paragraphs left in the original language', async () => {
  let leftOnce = false;
  globalThis.fetch = async (url, init) => {
    const lines = inputLines(init);
    return reply(lines.map((l) => {
      if (!leftOnce && l.includes('段落0-7')) { leftOnce = true; return l; }
      return okLine(l);
    }).join('\n'));
  };
  const id = await makeJob(1);
  const chs = await listChapters(id);
  chs[0].paragraphs = Array.from({ length: 30 }, (_, k) => `段落0-${k}`.repeat(10));
  await putChapters(chs);
  await new JobRunner(id).start({ ...settings, chunkChars: 100000 });
  const [ch] = await listChapters(id);
  assert.ok(leftOnce, 'one paragraph was left untranslated by the first answer');
  assert.equal(ch.status, 'translated');
  assert.ok(ch.tParagraphs.every((p) => p.startsWith('EN:')), 'leftover paragraph fixed');
  assert.equal((await getJob(id)).status, 'done');
});

test('a paragraph that never translates is reported and the job is not marked done', async () => {
  globalThis.fetch = async (url, init) => reply(inputLines(init).map((l) => (l.includes('段落0-7') ? l : okLine(l))).join('\n'));
  const id = await makeJob(1);
  const chs = await listChapters(id);
  chs[0].paragraphs = Array.from({ length: 30 }, (_, k) => `段落0-${k}`.repeat(10));
  await putChapters(chs);
  const r = new JobRunner(id);
  await r.start({ ...settings, chunkChars: 100000 });
  const job = await getJob(id);
  assert.equal(job.status, 'partial');
  const rep = translationReport(job, await listChapters(id));
  assert.deepEqual(rep.leftover, [{ chapter: 1, count: 1 }]);
  assert.ok(r.logs.some((l) => /Final check: 1 paragraph\(s\) still in the original language/.test(l.msg)));
});

// ---------- titles ----------
const { GeminiTranslator, RateLimiter } = await import(`${EXT}/src/lib/gemini.js`);
const { isMetaLine } = await import(`${EXT}/src/lib/extract.js`);

test('a batch whose first title comes back as "[T] …" keeps that title', async () => {
  globalThis.fetch = async (url, init) => reply(inputLines(init).map((l, i) => (i === 0 ? '[T] Chapter 300: Idle Anyway' : okLine(l))).join('\n'));
  const t = new GeminiTranslator({ apiKey: 'k', models: ['m'], targetLang: 'English', targetCode: 'en', limiter: new RateLimiter(1000), thinking: '' });
  const r = await t.translateChunk({ paragraphs: ['302.第300章 三百零二章：闲着也是闲着', '他走进了房间，看见了她站在窗前。'], glossary: [] });
  assert.equal(r.paragraphs[0], 'Chapter 300: Idle Anyway');
  assert.equal(r.kept.size, 0);
});

test('date/author lines are recognised', () => {
  assert.ok(isMetaLine('2019-07-20 作者： 匣中藏剑'));
  assert.ok(isMetaLine('作者：匣中藏剑'));
  assert.ok(!isMetaLine('302.第300章 三百零二章：闲着也是闲着'));
  assert.ok(!isMetaLine('他说：“作者是谁？”'));
});

test('Resume fixes chapters titled with the date/author line, and the final check translates Chinese titles', async () => {
  let calls = 0;
  globalThis.fetch = async (url, init) => { calls++; return reply(inputLines(init).map(okLine).join('\n')); };
  const id = await makeJob(2);
  const chs = await listChapters(id);
  // Chapter 1: title is the author line, real heading is the first paragraph.
  chs[0].title = '2019-07-20 作者： 匣中藏剑';
  chs[0].paragraphs = ['302.第300章 三百零二章：闲着也是闲着', '2019-07-20 作者： 匣中藏剑', ...chs[0].paragraphs];
  chs[0].status = 'translated'; chs[0].tTitle = '2019-07-20 Author: Xiazhong Cangjian';
  chs[0].tParagraphs = ['Chapter 300: Idle Anyway', '2019-07-20 Author: X', ...chs[0].paragraphs.slice(2).map(() => 'EN:ok')];
  // Chapter 2: translated, but the title was left in Chinese.
  chs[1].title = '303.第301章 三百零三章：猜测的乐趣';
  chs[1].status = 'translated'; chs[1].tTitle = chs[1].title; chs[1].tParagraphs = chs[1].paragraphs.map(() => 'EN:ok');
  await putChapters(chs);
  await new JobRunner(id).start(settings);
  const [a, b] = await listChapters(id);
  assert.equal(a.title, '302.第300章 三百零二章：闲着也是闲着');
  assert.equal(a.tTitle, 'Chapter 300: Idle Anyway');
  assert.equal(a.paragraphs.length, a.tParagraphs.length);
  assert.ok(!a.paragraphs.some((p) => p.includes('作者')));
  assert.equal(b.tTitle, 'EN:translated line');
  assert.equal(calls, 1, 'one request for the leftover title');
  assert.equal((await getJob(id)).status, 'done');
});

// ---------- text Gemini will not translate ----------
test('a chapter Gemini never translates costs a bounded number of requests and ends as failed', async () => {
  let calls = 0;
  globalThis.fetch = async (url, init) => {
    if (String(url).startsWith('https://example.com/')) { // the chapter page, downloaded again
      return new Response(`<html><body><h1>第2章</h1><div id="content">${Array.from({ length: 36 }, (_, k) => `<p>${`段落1-${k}`.repeat(10)}</p>`).join('')}</div></body></html>`, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } });
    }
    calls++;
    return reply(inputLines(init).map((l) => (l.includes('段落1-') ? l : okLine(l))).join('\n'));
  };
  const id = await makeJob(3);
  const chs = await listChapters(id);
  chs[1].paragraphs = Array.from({ length: 36 }, (_, k) => `段落1-${k}`.repeat(10));
  await putChapters(chs);
  const r = new JobRunner(id);
  await r.start({ ...settings, chunkChars: 100000, concurrency: 1 });
  const after = await listChapters(id);
  assert.equal(after[0].status, 'translated');
  assert.equal(after[2].status, 'translated');
  assert.equal(after[1].status, 'error');
  assert.match(after[1].error, /original text/);
  assert.equal((await getJob(id)).status, 'partial');
  assert.ok(calls <= 30, `made ${calls} requests`);
  assert.ok(r.logs.some((l) => /e\.g\. "段落1-/.test(l.msg)), 'log shows a sample of the text');
});

test('chapters saved with identical text are downloaded again, and auto tab mode is turned off', async () => {
  const pages = new Map();
  globalThis.fetch = async (url, init) => {
    if (String(url).startsWith('https://example.com/')) {
      const i = Number(String(url).split('/').pop());
      pages.set(i, (pages.get(i) || 0) + 1);
      return new Response(`<html><body><h1>第${i + 1}章</h1><div id="content">${Array.from({ length: 6 }, (_, k) => `<p>${`真正的段落${i}-${k}`.repeat(8)}</p>`).join('')}</div></body></html>`, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } });
    }
    return reply(inputLines(init).map(okLine).join('\n'));
  };
  const id = await makeJob(4);
  const job = await getJob(id); job.fetchMode = 'tab'; job.autoTab = true; await putJob(job);
  const chs = await listChapters(id);
  const junk = ['推荐 阅读 列表 一', '推荐 阅读 列表 二'];
  for (const k of [1, 2, 3]) { chs[k].paragraphs = junk.slice(); chs[k].status = 'translated'; chs[k].tParagraphs = ['EN:a', 'EN:b']; }
  await putChapters(chs);
  const r = new JobRunner(id);
  await r.start(settings);
  const after = await listChapters(id);
  assert.deepEqual([...pages.keys()].sort(), [1, 2, 3], 'only the duplicates were downloaded again');
  assert.ok(after.slice(1).every((c) => c.status === 'translated' && c.paragraphs[0].startsWith('真正的段落')), after.map((c) => c.status + ':' + c.error).join(' | '));
  assert.equal((await getJob(id)).fetchMode, 'fetch');
});

// ---------- hard time limit and diagnosis ----------
test('a piece that hangs is skipped after the time limit, the run moves on, and it is retried at the end', async () => {
  let hung = false;
  globalThis.fetch = async (url, init) => {
    const lines = inputLines(init);
    if (!hung && lines.some((l) => l.includes('段落1-0'))) {
      hung = true;
      return new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError'))));
    }
    return reply(lines.map(okLine).join('\n'));
  };
  const id = await makeJob(3);
  const r = new JobRunner(id);
  const t0 = Date.now();
  await r.start({ ...settings, chunkChars: 100, concurrency: 2, unitTimeoutMin: 0.01 });
  const chs = await listChapters(id);
  assert.ok(hung);
  assert.ok(r.logs.some((l) => /Chapter 2: Skipped/.test(l.msg)), 'skipped and logged');
  assert.ok(chs.every((c) => c.status === 'translated'), chs.map((c) => c.status).join());
  assert.equal((await getJob(id)).status, 'done');
  assert.ok(Date.now() - t0 < 5000);
});

test('chapters still failing at the end get a diagnosis', async () => {
  globalThis.fetch = async (url, init) => {
    if (String(url).startsWith('https://example.com/')) {
      return new Response('<html><body><div id="content"><p>更新要晚点了。不好意思各位，事情今天就能处理完。</p></div></body></html>', { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } });
    }
    return reply(inputLines(init).map((l) => (l.includes('更新') ? l : okLine(l))).join('\n'));
  };
  const id = await makeJob(6);
  const chs = await listChapters(id);
  chs[2].paragraphs = ['更新要晚点了。不好意思各位，事情今天就能处理完。'];
  await putChapters(chs);
  const r = new JobRunner(id);
  await r.start({ ...settings, chunkChars: 100 });
  const c = (await listChapters(id))[2];
  assert.match(c.diagnosis || '', /Very short/, r.logs.map((l) => l.msg).slice(-6).join(' | '));
  assert.ok(r.logs.some((l) => /^Diagnosis, chapter 3: Very short/.test(l.msg)));
});

// ---------- backup translator (Chrome's built-in Translator API) ----------
test("paragraphs Gemini won't translate fall back to Chrome's built-in translator, with glossary names", async () => {
  globalThis.fetch = async (url, init) => reply(inputLines(init).map((l) => (l.includes('段落0-7') ? l : okLine(l))).join('\n'));
  const created = [];
  globalThis.Translator = {
    create: async (opts) => {
      created.push(`${opts.sourceLanguage}>${opts.targetLanguage}`);
      return { inputQuota: 1000, measureInputUsage: async (t) => t.length, translate: async (t) => `FB(${t.replace(/[\p{Script=Han}\d-]+/gu, 'x')})` };
    },
  };
  try {
    const id = await makeJob(1);
    const job = await getJob(id); job.glossary = [{ source: '段落', target: 'Paragraph' }]; await putJob(job);
    const chs = await listChapters(id);
    chs[0].paragraphs = Array.from({ length: 30 }, (_, k) => `段落0-${k}`.repeat(10));
    await putChapters(chs);
    const r = new JobRunner(id);
    await r.start({ ...settings, chunkChars: 100000 });
    const [ch] = await listChapters(id);
    assert.deepEqual(created, ['zh>en']);
    assert.match(ch.tParagraphs[7], /^FB\(.*Paragraph/, ch.tParagraphs[7]);
    assert.equal(ch.fallbackLines, 1);
    assert.equal((await getJob(id)).status, 'done');
    assert.ok(r.logs.some((l) => /Chrome's built-in translator/.test(l.msg)));
  } finally {
    delete globalThis.Translator;
  }
});

test('without a backup translator the leftover is reported as before', async () => {
  globalThis.fetch = async (url, init) => reply(inputLines(init).map((l) => (l.includes('段落0-7') ? l : okLine(l))).join('\n'));
  const id = await makeJob(1);
  const chs = await listChapters(id);
  chs[0].paragraphs = Array.from({ length: 30 }, (_, k) => `段落0-${k}`.repeat(10));
  await putChapters(chs);
  const r = new JobRunner(id);
  await r.start({ ...settings, chunkChars: 100000 });
  assert.equal((await getJob(id)).status, 'partial');
  assert.ok(r.logs.some((l) => /No backup translator in this browser/.test(l.msg)));
});
