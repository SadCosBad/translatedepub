// Run from the repo root: npm i --no-save fake-indexeddb && EXT_DIR="$PWD" node --test tests/job.test.mjs
import 'fake-indexeddb/auto';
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
    const text = body.contents[0].parts[0].text.split('\n').slice(1)
      .filter((l) => /^\[(T|\d+)\] /.test(l)).map((l) => l.replace(/^(\[(?:T|\d+)\] )/, '$1EN:')).join('\n');
    return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text }] }, finishReason: 'STOP' }] }), { status: 200 });
  };
  return () => calls;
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
    const text = body.contents[0].parts[0].text.split('\n').slice(1)
      .filter((l) => /^\[(T|\d+)\] /.test(l)).map((l) => (echo ? l : l.replace(/^(\[(?:T|\d+)\] )/, '$1EN:'))).join('\n');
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
  chs[2].status = 'translated'; chs[2].tParagraphs = chs[2].paragraphs.map((p) => 'EN:' + p); chs[2].tTitle = 'x';
  await putChapters(chs);
  const r = new JobRunner(id);
  await r.start(settings);
  const after = await listChapters(id);
  assert.ok(after.every((c) => c.status === 'translated'));
  assert.ok(after[1].tParagraphs.every((p) => p.startsWith('EN:')), 'echoed chapter redone');
});
