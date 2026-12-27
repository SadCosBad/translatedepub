// Run from the repo root: npm i --no-save fake-indexeddb linkedom && EXT_DIR="$PWD" node --test tests/continue.test.mjs
import 'fake-indexeddb/auto';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { DOMParser } from 'linkedom';

globalThis.DOMParser = DOMParser;
const EXT = process.env.EXT_DIR || path.resolve(import.meta.dirname, '../ext');
const { planContinuation, appendChapters, extendFollow, bookParts } = await import(`${EXT}/src/lib/continue.js`);
const { JobRunner } = await import(`${EXT}/src/lib/job.js`);
const { putJob, putChapters, getJob, listChapters } = await import(`${EXT}/src/lib/db.js`);

const settings = { apiKey: 'k', model: 'm', fallbackModels: [], rpm: 1000, concurrency: 2, chunkChars: 4000, thinking: '', autoGlossary: false, fetchDelayMs: 0 };
const site = (n) => Array.from({ length: n }, (_, i) => ({ url: `https://www.example.com/b/${i + 1}.html`, title: `第${i + 1}章` }));
const book = (from, to) => site(to).slice(from - 1).map((c) => ({ url: c.url }));

test('suggests the chapter after the last one in the book', () => {
  const p = planContinuation(book(1, 300), site(500));
  assert.equal(p.nextFrom, 301);
  assert.equal(p.matched, 300);
  assert.equal(p.list[300].inBook, false);
});

test('uses site positions when the book did not start at chapter 1', () => {
  assert.equal(planContinuation(book(101, 200), site(500)).nextFrom, 201);
});

test('handles newest-first lists, changed URL forms, no news and no match', () => {
  const p = planContinuation(book(1, 300), site(500).reverse());
  assert.equal(p.nextFrom, 301);
  assert.equal(p.list[300].title, '第301章');
  const http = site(500).map((c) => ({ ...c, url: c.url.replace('https://www.', 'http://') }));
  assert.equal(planContinuation(book(1, 300), http).nextFrom, 301);
  assert.equal(planContinuation(book(1, 300), site(300)).nextFrom, 301);
  const other = site(500).map((c) => ({ ...c, url: c.url.replace('/b/', '/new/') }));
  const q = planContinuation(book(1, 300), other);
  assert.equal(q.matched, 0);
  assert.equal(q.nextFrom, 301);
});

test('added chapters keep the title and glossary, and only they are downloaded and translated', async () => {
  const glossary = [{ source: '林动', target: 'Lin Dong' }];
  await putJob({ id: 'toc', mode: 'toc', title: 'T', translatedTitle: 'My Book', targetLang: 'en', glossary, status: 'done', sourceUrl: 'https://www.example.com/b/' });
  await putChapters(book(1, 3).map((c, i) => ({ jobId: 'toc', index: i, url: c.url, title: `第${i + 1}章`, tTitle: 'Old', status: 'translated', paragraphs: ['林动走进了房间，看见了她。'], tParagraphs: ['Lin Dong walked in.'] })));
  assert.equal(await appendChapters('toc', site(5).slice(1)), 2, 'chapters 2-3 are already there');
  assert.equal(await appendChapters('toc', site(5)), 0);
  const pages = [], prompts = [];
  globalThis.fetch = async (url, init) => {
    if (String(url).includes('googleapis')) {
      prompts.push(init.body);
      const text = JSON.parse(init.body).contents[0].parts[0].text.split('\n').slice(1)
        .filter((l) => /^\[(T|\d+)\] /.test(l)).map((l) => l.replace(/^(\[(?:T|\d+)\] ).*$/, '$1EN:new')).join('\n');
      return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text }] }, finishReason: 'STOP' }] }));
    }
    pages.push(String(url));
    return new Response(`<html><body><h1>第x章</h1><div id="content">${'<p>林动走进了房间，看见了她站在窗前，一句话也没有说。</p>'.repeat(12)}</div></body></html>`, { headers: { 'content-type': 'text/html; charset=utf-8' } });
  };
  await new JobRunner('toc').start(settings);
  const job = await getJob('toc');
  const chs = await listChapters('toc');
  assert.deepEqual(pages, site(5).slice(3).map((c) => c.url));
  assert.ok(prompts.length && prompts.every((p) => p.includes('Lin Dong')), 'old glossary is sent');
  assert.equal(job.status, 'done');
  assert.equal(job.translatedTitle, 'My Book');
  assert.deepEqual(job.glossary, glossary);
  assert.deepEqual(chs.map((c) => c.index), [0, 1, 2, 3, 4]);
  assert.deepEqual(chs.map((c) => c.tParagraphs[0]).slice(0, 4), ['Lin Dong walked in.', 'Lin Dong walked in.', 'Lin Dong walked in.', 'EN:new']);
  assert.deepEqual(bookParts(job, 5), [[1, 3], [4, 5]]);
});

test('follow books look at the last chapter again and stop at the new limit', async () => {
  const last = 6;
  globalThis.fetch = async (url) => {
    const n = Number(/(\d+)\.html/.exec(url)[1]);
    return new Response(`<html><body><h1>第${n}章</h1><div id="content">${`<p>这是第${n}章的正文内容，他走进了房间，看见了她。</p>`.repeat(12)}</div>${n < last ? `<a href="/b/${n + 1}.html">下一章</a>` : ''}</body></html>`, { headers: { 'content-type': 'text/html; charset=utf-8' } });
  };
  await putJob({ id: 'f', mode: 'follow', title: 'T', targetLang: 'none', glossary: [], status: 'done', maxChapters: 3000, sourceUrl: site(1)[0].url });
  await putChapters(book(1, 2).map((c, i) => ({ jobId: 'f', index: i, url: c.url, title: 'x', status: 'fetched', paragraphs: ['a'], nextUrl: i ? null : site(2)[1].url })));
  await extendFollow('f', 3);
  await new JobRunner('f').start(settings);
  assert.equal((await listChapters('f')).length, 5, 'stops at the limit');
  await extendFollow('f', 100);
  await new JobRunner('f').start(settings);
  assert.equal((await listChapters('f')).length, 6, 'stops at the end of the site');
  await extendFollow('f', 100);
  await new JobRunner('f').start(settings);
  assert.equal((await listChapters('f')).length, 6, 'nothing new is fine');
  assert.equal((await getJob('f')).recheckNext, false);
  assert.deepEqual(bookParts(await getJob('f'), 6), [[1, 2], [3, 5], [6, 6]]);
});
