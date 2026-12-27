// Run from the repo root: EXT_DIR="$PWD" node --test tests/gemini.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';

const EXT = process.env.EXT_DIR || path.resolve(import.meta.dirname, '..');
const { GeminiTranslator, RateLimiter, parseNumbered, looksShifted, cleanTitle, fixTitleNumber, isMessyTitle, hasResidue, detectSourceLang, systemPrompt } = await import(`${EXT}/src/lib/gemini.js`);

const reply = (text, finishReason = 'STOP') => new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text }] }, finishReason }] }));
const error = (status, message) => new Response(JSON.stringify({ error: { message } }), { status });
// Fake Gemini: handler(lines, request) gets the input lines and returns a Response.
function fake(handler) {
  const reqs = [];
  globalThis.fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    const user = body.contents[0].parts[0].text;
    const lines = [...user.matchAll(/^<(p|title) n="(\d+)">(.*)<\/\1>$/gm)].map((m) => ({ tag: m[1], n: +m[2], text: m[3] }));
    const req = { model: /models\/([^:]+):/.exec(url)[1], user, system: body.systemInstruction.parts[0].text, thinking: body.generationConfig.thinkingConfig?.thinkingLevel, lines };
    reqs.push(req);
    return handler(lines, req, reqs.length);
  };
  return reqs;
}
const logs = [];
const make = (o) => new GeminiTranslator({ apiKey: 'k', models: ['main', 'backup'], targetLang: 'English', targetCode: 'en', limiter: new RateLimiter(1000), log: (m) => logs.push(m), ...o });
const paras = (n) => Array.from({ length: n }, (_, i) => `他走进了第${i}个房间，看见了她站在窗前。`);
const en = (l) => `[${l.n}] English ${/第(\d+)个/.exec(l.text)?.[1] ?? l.text.length}`;

test('request layout: template sections, instruction last, titles marked', async () => {
  const reqs = fake((lines) => reply(lines.map(en).join('\n')));
  await make({ extraInstructions: 'Use British spelling.' }).translateChunk({
    paragraphs: ['第5章 开始', ...paras(2)], titleLines: new Set([0]),
    glossary: [{ source: '房间', target: 'chamber' }, { source: '没有', target: 'unused' }],
    about: 'A Book', context: ['前文。'],
  });
  const { user, system, lines, thinking } = reqs[0];
  assert.equal(reqs.length, 1);
  assert.equal(lines[0].tag, 'title');
  assert.match(user, /<glossary>\n房间 = chamber\n<\/glossary>/);
  assert.match(user, /<previous_context>\n前文。\n<\/previous_context>/);
  assert.ok(user.trimEnd().endsWith('Translate the 3 lines in <source_text> above into English. Answer with all lines from [1] to [3], written in English.'));
  assert.match(system, /from Chinese into English/);
  assert.match(system, /Use British spelling/);
  assert.match(system, /<example>/);
  assert.equal(thinking, 'minimal');
  assert.ok(!systemPrompt({ sourceLang: 'Korean', targetLang: 'French' }).includes('<example>'));
});

test('only the untranslated lines are asked for again, with a different request', async () => {
  // The log's "264 of 277 lines untranslated".
  const reqs = fake((lines, r, k) => reply(lines.map((l) => (k === 1 && l.n > 13 ? `[${l.n}] ${l.text}` : en(l))).join('\n')));
  const r = await make().translateChunk({ paragraphs: paras(277) });
  assert.equal(reqs.length, 2);
  assert.equal(reqs[1].lines.length, 264);
  assert.equal(reqs[1].thinking, 'low');
  assert.match(reqs[1].user, /left them in Chinese/);
  assert.equal(r.kept.size, 0);
  r.paragraphs.forEach((p, i) => assert.equal(p, `English ${i}`));
});

test('an answer that stops early keeps what it has and continues from there', async () => {
  const reqs = fake((lines, r, k) => (k === 1 ? reply(lines.slice(0, 210).map(en).join('\n'), 'MAX_TOKENS') : reply(lines.map(en).join('\n'))));
  const r = await make().translateChunk({ paragraphs: paras(306) });
  assert.deepEqual(reqs.map((q) => q.lines.length), [306, 97]); // line 210 may be cut off: redone
  r.paragraphs.forEach((p, i) => assert.equal(p, `English ${i}`));
});

test('text Gemini never translates costs 4 requests, the last on the fallback model', async () => {
  const reqs = fake((lines) => reply(lines.map((l) => `[${l.n}] ${l.text}`).join('\n')));
  const r = await make().translateChunk({ paragraphs: paras(36) });
  assert.deepEqual(reqs.map((q) => q.model), ['main', 'main', 'backup', 'backup']);
  assert.equal(r.kept.size, 36);
  assert.deepEqual(r.paragraphs, paras(36));
});

test('one blocked paragraph is isolated; a fully blocked chunk stays bounded', async () => {
  const blocked = () => new Response(JSON.stringify({ promptFeedback: { blockReason: 'PROHIBITED_CONTENT' } }));
  let reqs = fake((lines) => (lines.some((l) => l.text.includes('第5个')) ? blocked() : reply(lines.map(en).join('\n'))));
  let r = await make().translateChunk({ paragraphs: paras(40) });
  assert.deepEqual([...r.kept], [5]);
  reqs = fake(blocked);
  r = await make().translateChunk({ paragraphs: paras(250) });
  assert.equal(r.kept.size, 250);
  assert.ok(reqs.length <= 15, `${reqs.length} requests`);
});

test('an overloaded model hands the request to the fallback', async () => {
  const reqs = fake((lines, q) => (q.model === 'main' ? error(503, 'high demand') : reply(lines.map(en).join('\n'))));
  const t = make();
  const r = await t.translateChunk({ paragraphs: paras(3) });
  assert.deepEqual(reqs.map((q) => q.model), ['main', 'main', 'backup']);
  assert.equal(r.kept.size, 0);
  assert.equal(t.model, 'main', 'the next request goes to the main model again');
});

test('parallel requests hitting the same daily quota do not burn the fallback', async () => {
  fake((lines, q) => (q.model === 'main' ? error(429, 'per day quota') : reply(lines.map(en).join('\n'))));
  const t = make();
  await Promise.all([1, 2, 3].map(() => t.translateChunk({ paragraphs: paras(3) })));
  assert.equal(t.model, 'backup');
  assert.deepEqual([...t.dailyExhausted], ['main']);
});

test('merged lines that shift the answer are detected', () => {
  const src = Array.from({ length: 60 }, (_, i) => '字'.repeat(5 + ((i * 37) % 60)));
  const good = src.map((s, i) => 'x'.repeat(s.length * 3 + (i % 7)));
  assert.equal(looksShifted(src, good), false);
  assert.equal(looksShifted(src, [...good.slice(0, 8), ...good.slice(9), null]), true);
  assert.equal(looksShifted(paras(60), paras(60).map(() => 'same')), false, 'uniform text: cannot tell');
});

test('parseNumbered: terms after ---, mirrored tags, wrapped lines, [T] title', () => {
  assert.deepEqual(parseNumbered('[1] One\nmore\n<p n="2">Two</p>\n---\n林浩 = Lin Hao\n- 青云门 = Azure Cloud Sect', 2),
    { lines: ['One more', 'Two'], terms: [{ source: '林浩', target: 'Lin Hao' }, { source: '青云门', target: 'Azure Cloud Sect' }] });
  assert.deepEqual(parseNumbered('[T] Title\n---\n[2] After a scene break', 2).lines, ['Title', 'After a scene break']);
});

test('chapter titles from the log', () => {
  assert.equal(cleanTitle('500.第496章 四百九十八章：让那家公司的新'), '第496章 让那家公司的新');
  assert.equal(cleanTitle('第494章 四百九十六章：燕赵哥的办法'), '第494章 燕赵哥的办法');
  assert.equal(cleanTitle('第12章 三百万的生意'), '第12章 三百万的生意');
  assert.equal(cleanTitle('楔子'), '楔子');
  assert.equal(fixTitleNumber('540.第540章 五百四十二章：两种交易方式', 'Chapter 542: Two Trading Methods'), 'Chapter 540: Two Trading Methods');
  assert.equal(fixTitleNumber('第54章 X', 'Chapter 54: X'), 'Chapter 54: X');
  const src = '483.第479章 四百八十一章：机器人';
  assert.ok(isMessyTitle(src, '483.Chapter 479: An Alternative Use for Robots'));
  assert.ok(isMessyTitle(src, 'Chapter 479: Chapter 481: Robots'));
  assert.ok(!isMessyTitle(src, 'Chapter 479: Robots'));
});

test('leftover words and source language', () => {
  assert.ok(hasResidue('是母亲遗物', "It's my mother's遗物", ['Latin']));
  assert.ok(!hasResidue('张三来了', 'Zhang San (张三) came', ['Latin']));
  assert.equal(detectSourceLang(paras(1)), 'Chinese');
  assert.equal(detectSourceLang(['彼は部屋に入った。']), 'Japanese');
  assert.equal(detectSourceLang(['그는 방에 들어갔다.']), 'Korean');
  assert.equal(detectSourceLang(['Bonjour']), '');
});
