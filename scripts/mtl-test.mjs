#!/usr/bin/env node
// Offline tests for the machine-translation pipeline: syosetu parsing, gap detection, part planning,
// reply parsing and repair, chapter assembly, the API flow (mock model, no network) and the comparison
// used by `scripts/mtl.mjs eval`. All text here is made up for the tests.
//
//   node scripts/mtl-test.mjs

import test from 'node:test';
import assert from 'node:assert/strict';
import { kanjiNumber, episodeInfo, parseIndexPage, parseEpisode, mergeMissing, mtlId } from '../shared/syosetu.js';
import { planParts, parseReply, problems, translatePart, assemble, costOf, settings, labelChapter, loadJpIndex } from '../shared/mtl.js';
import { speechLines, parseLabels, applyLabels, labelOpenedSpeech, labelPrompt, knownLabels, countLabels, LABEL_SYSTEM, GUIDE_BLOCK } from '../shared/labels.js';
import { deeplPart, polish, wordless, speechText, repairSpeech, dropAddedQuotes, DEEPL_INSTRUCTIONS, DEEPL_DEFAULTS } from '../shared/deepl.js';
import { handleApi } from '../shared/api.js';
import { ownerId } from '../shared/audio.js';
import { align, chrF, compare } from './mtl-compare.mjs';
import { parseFixes, applyFixes } from '../shared/checks.js';
import { otherPart, translateLines, misaligned, ENGINES } from '../shared/mt-others.js';

test('kanji and full-width numbers', () => {
  assert.equal(kanjiNumber('一'), 1);
  assert.equal(kanjiNumber('十'), 10);
  assert.equal(kanjiNumber('十一'), 11);
  assert.equal(kanjiNumber('二十三'), 23);
  assert.equal(kanjiNumber('３'), 3);
  assert.equal(kanjiNumber('章'), null);
});

test('episode titles', () => {
  assert.deepEqual(episodeInfo('第十章２７　『試しの題』'), { arc: 10, num: 27, sub: '試しの題' });
  assert.deepEqual(episodeInfo('第三章８０　『試し』 ★'), { arc: 3, num: 80, sub: '試し' });
  assert.equal(episodeInfo('第三章幕間　『試し』').kind, 'interlude');
  assert.equal(episodeInfo('第三章断章　『試し』').kind, 'fragment');
  assert.equal(episodeInfo('第三章番外編　『試し』').kind, 'extra');
  assert.equal(episodeInfo('第八章終幕　『試し』').kind, 'curtain');
  assert.equal(episodeInfo('第四章蛇足　『試し』').kind, 'appendix');
  assert.deepEqual(episodeInfo('プロローグ　『始まり』', '第一章　『一日目』'), { arc: 1, kind: 'prologue', sub: '始まり' });
  assert.equal(episodeInfo('リゼロＥＸ　『番外』'), null);
  assert.equal(episodeInfo('番外編１上　『番外』'), null);
});

test('index page', () => {
  const html = `<a href="/n2267be/?p=2">2</a><a href="/n2267be/?p=8">最後</a>
    <div class="p-eplist__chapter-title">第一章　『一日目』</div>
    <div class="p-eplist__sublist"><a href="/n2267be/1/" class="p-eplist__subtitle">
      プロローグ　『始まり』
    </a><div class="p-eplist__update">2012/04/20</div></div>
    <div class="p-eplist__sublist"><a href="/n2267be/2/" class="p-eplist__subtitle">第一章１　『朝』</a></div>`;
  const { episodes, lastPage } = parseIndexPage(html);
  assert.equal(lastPage, 8);
  assert.deepEqual(episodes.map(e => [e.n, e.heading, e.title]), [[1, '第一章　『一日目』', 'プロローグ　『始まり』'], [2, '第一章　『一日目』', '第一章１　『朝』']]);
});

test('episode page: main text only, ruby, emphasis dots', () => {
  const html = `<h1 class="p-novel__title p-novel__title--rensai">第十章１　『朝』</h1>
    <div class="js-novel-text p-novel__text p-novel__text--preface"><p id="Lp1">前書き</p></div>
    <div class="js-novel-text p-novel__text"><p id="L1"><br /></p><p id="L2">　今日は<ruby>晴<rp>(</rp><rt>は</rt><rp>)</rp></ruby>れだった。</p>
    <p id="L3"><br /></p><p id="L4">「<ruby>本<rt>・</rt></ruby><ruby>当<rt>・</rt></ruby>に？」</p><p id="L5">A &amp; B</p></div>
    <div class="js-novel-text p-novel__text p-novel__text--afterword"><p id="La1">後書き</p></div>`;
  const ep = parseEpisode(html);
  assert.equal(ep.title, '第十章１　『朝』');
  assert.deepEqual(ep.lines, ['今日は晴《は》れだった。', '', '「本当《・・》に？」', 'A & B']);
});

// A small reading list: arc 3 has English chapters 1–2 and three interludes after ch. 2 (because 3–4
// are missing in English); arc 4 starts after.
const en = (id, arc, title) => ({ id, arc, title, url: `https://example.com/${id}`, host: 'example.com', kind: 'html' });
const TOC = [en('a3c1', 3, 'Chapter 1: One'), en('a3c2', 3, 'Chapter 2: Two'), en('a3i1', 3, 'Interlude I – Carriage'), en('a3i2', 3, 'Interlude II – Meal'), en('a4c1', 4, 'Chapter 1: Home')];
const EPS = [
  { n: 10, heading: '第三章　『王都』', title: '第三章１　『一』' }, { n: 11, heading: null, title: '第三章２　『二』' },
  { n: 12, heading: null, title: '第三章３　『三』' }, { n: 13, heading: null, title: '第三章４　『四』' },
  { n: 14, heading: null, title: '第三章幕間　『竜車』' }, { n: 15, heading: null, title: '第三章断章　『欠片』' },
  { n: 16, heading: null, title: '第三章幕間　『食事』' }, { n: 17, heading: null, title: 'リゼロＥＸ　『番外』' },
  { n: 18, heading: '第四章　『契約』', title: '第四章１　『家』' }, { n: 19, heading: null, title: '第四章２　『庭』' },
];

test('missing episodes become machine-translation entries in reading order', () => {
  const { chapters, replaced } = mergeMissing(TOC, EPS, { 'mtl--a3-c3': 'Three' });
  assert.deepEqual(chapters.map(c => c.id), ['a3c1', 'a3c2', 'mtl--a3-c3', 'mtl--a3-c4', 'a3i1', chapters[5].id, 'a3i2', 'a4c1', 'mtl--a4-c2']);
  assert.match(chapters[5].id, /^mtl--a3-fragment-/);
  const c3 = chapters[2];
  assert.equal(c3.title, 'Chapter 3: Three');           // translated title from the store
  assert.equal(chapters[3].title, 'Chapter 4: 四');      // not translated yet: the Japanese title
  assert.equal(c3.kind, 'mtl');
  assert.equal(c3.url, 'https://ncode.syosetu.com/n2267be/12/');
  assert.deepEqual(c3.jp, { episode: 12, title: '第三章３　『三』', num: 3 });
  assert.equal(chapters[5].title, 'Fragment: 欠片');
  assert.deepEqual(chapters.map(c => c.order), [...chapters.keys()]);
  assert.equal(replaced['mtl--a3-c1'], 'a3c1');
  assert.equal(replaced[mtlId({ arc: 3, kind: 'interlude' }, '第三章幕間　『竜車』')], 'a3i1');
  // Once the English list has chapter 3, its machine translation drops out and is redirected.
  const later = mergeMissing([...TOC.slice(0, 2), en('a3c3', 3, 'Chapter 3: Three'), ...TOC.slice(2)], EPS);
  assert.ok(!later.chapters.some(c => c.id === 'mtl--a3-c3'));
  assert.equal(later.replaced['mtl--a3-c3'], 'a3c3');
});

test('parts are about the target size and prefer to start at a scene break', () => {
  const lines = [];
  for (let i = 0; i < 120; i++) lines.push(i === 58 ? '△▼△▼△▼△' : 'あ'.repeat(80));
  const parts = planParts(lines, 4500);
  assert.equal(parts.length, 2);
  assert.equal(parts[0].from, 0);
  assert.equal(parts[1].to, 120);
  assert.equal(parts[1].from, 58);                       // starts at the scene break
  assert.deepEqual(planParts(['短い'], 4500), [{ from: 0, to: 1 }]);
});

test('reply parsing', () => {
  const r = parseReply(`<title>“The Morning”</title>
<translation>
[1] It was sunny today.
[2] Emilia: [Really?
Truly?]
[3] ※ ※ ※
</translation>
<new_terms>
試し村 => Tameshi Village
- 晴れ剣 → Fair Sword
nonsense line
</new_terms>`);
  assert.equal(r.title, 'The Morning');
  assert.deepEqual(r.lines, { 1: 'It was sunny today.', 2: 'Emilia: [Really? Truly?]', 3: '※ ※ ※' });
  assert.deepEqual(r.terms, { 試し村: 'Tameshi Village', 晴れ剣: 'Fair Sword' });
});

const SRC = { title: '第十章１　『朝』', lines: ['今日は晴れだった。', '「本当に？」', '△▼△▼△▼△', '彼女は笑った。'] };

test('problems: missing lines and leftover Japanese; scene breaks are exempt', () => {
  assert.deepEqual(problems(SRC, 0, 4, { 1: 'It was sunny.', 2: 'Emilia: [本当?]' }), [2, 4]);
  assert.deepEqual(problems(SRC, 0, 4, { 1: 'a', 2: 'b', 4: 'c' }), []);
});

// A stand-in for the Anthropic client that replays canned replies.
function fakeClient(replies) {
  const calls = [];
  const create = async req => {
    calls.push(req);
    const r = replies.shift();
    return { content: [{ type: 'text', text: r.text ?? '' }], usage: { input_tokens: 1000, output_tokens: 200, cache_read_input_tokens: 5000 }, model: req.model, stop_reason: r.stop ?? 'end_turn', stop_details: r.details ?? null };
  };
  return { calls, beta: { messages: { create } }, messages: { create } };
}
const CFG = settings({});
const PLAN = { parts: [{ from: 0, to: 4 }] };

test('a part with a missing line is repaired with a second call', async () => {
  const client = fakeClient([
    { text: '<title>Morning</title>\n<translation>\n[1] It was sunny today.\n[3] △▼△▼△▼△\n[4] She laughed.\n</translation>\n<new_terms>\n</new_terms>' },
    { text: '<translation>\n[2] Emilia: [Really?]\n</translation>' },
  ]);
  const part = await translatePart({ client, cfg: CFG, arc: 10, src: SRC, plan: PLAN, k: 0, done: {}, terms: {}, prevChapterTail: ['Subaru: [Morning.]'] });
  assert.equal(client.calls.length, 2);
  assert.deepEqual(part.lines, { 1: 'It was sunny today.', 2: 'Emilia: [Really?]', 3: '△▼△▼△▼△', 4: 'She laughed.' });
  assert.equal(part.title, 'Morning');
  assert.equal(part.usage.calls, 2);
  // The request: the requested model only (no fallback model on a decline), cached system prompt, effort,
  // the source lines and the context.
  const req = client.calls[0];
  assert.equal(req.model, 'claude-sonnet-5-5');
  assert.deepEqual(req.output_config, { effort: 'medium' });
  assert.equal(req.fallbacks, undefined);
  assert.equal(req.betas, undefined);
  assert.deepEqual(req.system[0].cache_control, { type: 'ephemeral' });
  assert.match(req.messages[0].content, /\[2\] 「本当に？」/);
  assert.match(req.messages[0].content, /<previous_chapter_end>[\s\S]*Subaru: \[Morning\.\]/);
  assert.match(client.calls[1].messages[0].content, /<source>\n\[2\] 「本当に？」\n<\/source>/);
  assert.ok(Math.abs(part.usage.usd - 2 * costOf({ input_tokens: 1000, output_tokens: 200, cache_read_input_tokens: 5000 })) < 1e-9);
});

test('a reply that renumbers a later part from 1 is mapped back by order', async () => {
  const src = { title: SRC.title, lines: ['一行目。', '二行目。', '三行目。', '四行目。'] };
  const client = fakeClient([{ text: '```\n<translation>\n[1] Three.\n[2] Four.\n</translation>\n```' }]);
  const part = await translatePart({ client, cfg: CFG, arc: 10, src, plan: { parts: [{ from: 0, to: 2 }, { from: 2, to: 4 }] }, k: 1, done: { 1: 'One.', 2: 'Two.' }, terms: {} });
  assert.deepEqual(part.lines, { 3: 'Three.', 4: 'Four.' });
  assert.match(client.calls[0].messages[0].content, /<chapter_so_far>[\s\S]*\[1\] One\.\n\[2\] Two\./);
});

test('a part that still has gaps after the repair is not saved', async () => {
  const client = fakeClient([{ text: '<translation>\n[1] It was sunny.\n</translation>' }, { text: '<translation>\n[2] Emilia: [本当?]\n</translation>' }]);
  await assert.rejects(translatePart({ client, cfg: CFG, arc: 10, src: SRC, plan: PLAN, k: 0, done: {}, terms: {} }), e => /could not be translated/.test(e.message) && e.calls.length === 2);
});

test('a decline stops the part: no other model, no repair request', async () => {
  const refusal = fakeClient([{ stop: 'refusal', details: { category: 'general_harms' } }]);
  await assert.rejects(translatePart({ client: refusal, cfg: CFG, arc: 10, src: SRC, plan: PLAN, k: 0, done: {}, terms: {} }), e => e.declined && e.status === 422 && e.calls.length === 1);
  assert.equal(refusal.calls.length, 1);
  const explains = fakeClient([{ text: 'I can’t translate this whole chapter.' }]);
  await assert.rejects(translatePart({ client: explains, cfg: CFG, arc: 10, src: SRC, plan: PLAN, k: 0, done: {}, terms: {} }), e => e.declined && /declined.*whole chapter/.test(e.message));
  assert.equal(explains.calls.length, 1);
});

test('a cut-off reply asks for the part to be split', async () => {
  await assert.rejects(translatePart({ client: fakeClient([{ text: '<translation>\n[1] a', stop: 'max_tokens' }]), cfg: CFG, arc: 10, src: SRC, plan: PLAN, k: 0, done: {}, terms: {} }), e => e.tooLong);
});

test('assembled chapter', async () => {
  const entry = { id: 'mtl--a10-c1', arc: 10, order: 7, url: 'https://ncode.syosetu.com/n2267be/1/', host: 'ncode.syosetu.com', jp: { num: 1 } };
  const ch = await assemble(entry, SRC, [{ k: 0, title: 'Morning', lines: { 1: 'It was sunny.', 2: 'Emilia: [Really?]', 3: '△▼△▼△▼△', 4: 'She laughed.' }, usage: { usd: 0.2, input: 1, output: 2, cacheRead: 3, cacheWrite: 0, calls: 1 }, model: 'claude-sonnet-5-5' }]);
  assert.equal(ch.title, 'Arc 10, Chapter 1 – “Morning”');
  assert.equal(ch.tocTitle, 'Chapter 1: Morning');
  assert.deepEqual(ch.segments, [
    { type: 'narration', text: 'It was sunny.', i: 0 }, { type: 'dialogue', speaker: 'Emilia', text: 'Really?', i: 1 },
    { type: 'break', text: '', i: 2 }, { type: 'narration', text: 'She laughed.', i: 3 }]);
  assert.equal(ch.kind, 'mtl');
  assert.equal(ch.mtl.model, 'claude-sonnet-5-5');
  assert.equal(ch.stats.speakers.Emilia, 1);
});

// ---------- the API flow, offline: a cached reading list, stored source, mock model ----------
function memoryEnv(extra = {}) {
  const kv = new Map(), r2 = new Map();
  const CACHE = { get: async k => kv.get(k) ?? null, put: async (k, v) => kv.set(k, v), delete: async k => kv.delete(k) };
  const AUDIO = { put: async (k, v) => r2.set(k, String(v)), get: async k => r2.has(k) ? { text: async () => r2.get(k) } : null, head: async k => r2.has(k) ? {} : null, list: async () => ({ objects: [] }) };
  const prev = { id: 'wct--prev', arc: 10, title: 'Chapter 1: Before', url: 'https://witchculttranslation.com/prev/', host: 'witchculttranslation.com', kind: 'wp-wct', order: 0 };
  const mtl = { id: 'mtl--a10-c2', arc: 10, title: 'Chapter 2: 朝', url: 'https://ncode.syosetu.com/n2267be/2/', host: 'ncode.syosetu.com', kind: 'mtl', order: 1, jp: { episode: 2, title: SRC.title, num: 2 } };
  kv.set('toc:v7:p6', JSON.stringify({ count: 2, chapters: [prev, mtl], replaced: { 'mtl--a10-c1': 'wct--prev' } }));
  kv.set('ch:v7:wct--prev', JSON.stringify({ ...prev, segments: [{ i: 0, type: 'dialogue', speaker: 'Subaru', text: 'See you.' }] }));
  r2.set('mtl/mtl--a10-c2/src.json', JSON.stringify({ episode: 2, url: mtl.url, title: SRC.title, lines: SRC.lines }));
  return { env: { CACHE, AUDIO, MTL_PROVIDER: 'mock', ...extra }, kv, r2 };
}
const call = async (env, p, { body, code } = {}) => {
  const r = await handleApi(new Request('http://local' + p, { method: body ? 'POST' : 'GET', body: body && JSON.stringify(body), headers: { 'content-type': 'application/json', ...(code ? { 'x-sync-code': code } : {}) } }), env);
  return { status: r.status, body: await r.json(), cc: r.headers.get('cache-control') };
};

test('API: pending → translate → finished chapter; owner only; replaced chapters redirect', async () => {
  const { env, kv, r2 } = memoryEnv({ ALLOW_OPEN_AUDIO: '1' });
  const toc = kv.get('toc:v7:p6');
  let r = await call(env, '/api/chapter/mtl--a10-c2', { code: 'AAAA-BBBB-CCCC' });
  assert.equal(r.status, 202);
  assert.equal(r.body.mtl.status, 'new');
  assert.match(r.cc, /private/);
  for (let i = 0; i < 5 && r.body.status !== 'done'; i++) r = await call(env, '/api/mtl/translate', { body: { id: 'mtl--a10-c2' }, code: 'AAAA-BBBB-CCCC' });
  assert.equal(r.body.status, 'done');
  assert.equal(kv.has('toc:v7:p6'), false);              // the reading list is rebuilt to pick up the English title
  kv.set('toc:v7:p6', toc);                              // (stand in for the rebuild: these tests stay offline)
  r = await call(env, '/api/chapter/mtl--a10-c2', { code: 'AAAA-BBBB-CCCC' });
  assert.equal(r.status, 200);
  assert.equal(r.body.tocTitle, 'Chapter 2: Mock Title');
  assert.equal(r.body.prevId, 'wct--prev');
  assert.equal(r.body.segments.length, 4);
  assert.ok(r2.has('mtl/terms.json'));
  r = await call(env, '/api/chapter/mtl--a10-c1');
  assert.equal(r.status, 404);
  assert.equal(r.body.replacedBy, 'wct--prev');
  r = await call(env, '/api/mtl/status', { code: 'AAAA-BBBB-CCCC' });
  assert.equal(r.body.chapters[0].status, 'done');
  assert.ok(r.body.usage.usd > 0);
});

test('API: the owner can hand over the Japanese text when syosetu blocks the server', async () => {
  const { env, r2 } = memoryEnv({ ALLOW_OPEN_AUDIO: '1' });
  r2.delete('mtl/mtl--a10-c2/src.json');
  let r = await call(env, '/api/mtl/source', { body: { id: 'mtl--a10-c2', title: '第十章９　『別』', lines: ['あ'] } });
  assert.equal(r.status, 409);                                   // wrong episode: refused
  r = await call(env, '/api/mtl/source', { body: { id: 'mtl--a10-c2', title: SRC.title, lines: SRC.lines } });
  assert.equal(r.status, 200);
  assert.deepEqual(JSON.parse(r2.get('mtl/mtl--a10-c2/src.json')).lines, SRC.lines);
  r = await call(env, '/api/mtl/translate', { body: { id: 'mtl--a10-c2' } });
  assert.notEqual(r.body.status, 'error');
});

test('API: the owner can hand over the episode list; the reading list uses it while it is longer', async () => {
  const { env, kv } = memoryEnv({ ALLOW_OPEN_AUDIO: '1' });
  const ep = (n, title, heading = null) => ({ n, heading, title });
  const known = [ep(1, '第十章１　『朝』', '第十章　『獅子王の国』'), ep(2, '第十章２　『昼』')];
  kv.set('jpidx:v1:last', JSON.stringify(known));
  let r = await call(env, '/api/mtl/episodes', { body: { episodes: known.slice(0, 1) } });
  assert.equal(r.status, 409);                                                    // shorter than what the server knows
  r = await call(env, '/api/mtl/episodes', { body: { episodes: [known[0], ep(2, '第十章２　『夜』'), ep(3, '第十章３　『夜』')] } });
  assert.equal(r.status, 409);                                                    // an episode changed title
  r = await call(env, '/api/mtl/episodes', { body: { episodes: [known[0], ep(3, 'x')] } });
  assert.equal(r.status, 400);                                                    // not numbered 1..N
  const more = [...known, ep(3, '第十章３　『夜』')];
  r = await call(env, '/api/mtl/episodes', { body: { episodes: more } });
  assert.equal(r.status, 200);
  assert.equal(r.body.added, 1);
  assert.equal(kv.has('toc:v7:p6'), false);                                       // the reading list is rebuilt
  // The server's own fetch: the handed list wins while it is longer, and fills in when syosetu turns it away.
  const fetchOld = async () => { throw new Error('upstream 403'); };
  assert.equal((await loadJpIndex(env, fetchOld)).length, 3);
  kv.set('jpidx:v1:last', JSON.stringify(known));
  assert.equal((await loadJpIndex(env, fetchOld)).length, 3);
  const page = eps => eps.map(e => `<a href="/n2267be/${e.n}/" class="p-eplist__subtitle">${e.title}</a>`).join('');
  const fetchPages = eps => async url => url.includes('api.syosetu.com') ? JSON.stringify([{ allcount: 1 }, { general_all_no: eps.length }]) : page(eps);
  assert.equal((await loadJpIndex(env, fetchPages(known))).length, 3);
  assert.equal((await loadJpIndex(env, fetchPages([...more, ep(4, '第十章４　『朝』')]))).length, 4);
  assert.equal((await call({ ...env, ALLOW_OPEN_AUDIO: undefined, OWNER_NS: 'someone-else' }, '/api/mtl/episodes', { body: { episodes: more }, code: 'AAAA-BBBB-CCCC' })).status, 403);
});

test('API: Translate again runs a new job to the end while the old translation keeps being served', async () => {
  const { env, kv, r2 } = memoryEnv({ ALLOW_OPEN_AUDIO: '1', MTL_PART_CHARS: '1500' });
  const toc = kv.get('toc:v7:p6');
  r2.set('mtl/mtl--a10-c2/src.json', JSON.stringify({ title: SRC.title, lines: Array.from({ length: 60 }, (_, i) => `行${i}。`.repeat(20)) }));
  const run = async restart => { let r = await call(env, '/api/mtl/translate', { body: { id: 'mtl--a10-c2', restart } }); for (let i = 0; i < 10 && r.body.status !== 'done'; i++) r = await call(env, '/api/mtl/translate', { body: { id: 'mtl--a10-c2' } }); kv.set('toc:v7:p6', toc); return r; };
  assert.equal((await run(false)).body.status, 'done');
  const first = JSON.parse(r2.get('mtl/mtl--a10-c2/chapter.json')).mtl.job;
  let r = await call(env, '/api/mtl/translate', { body: { id: 'mtl--a10-c2', restart: true } });
  assert.equal(r.body.status, 'running');
  assert.equal(r.body.done, 1);
  assert.ok(r.body.total > 1);
  assert.equal(JSON.parse(r2.get('mtl/mtl--a10-c2/chapter.json')).mtl.job, first);    // still served meanwhile
  r = await call(env, '/api/mtl/translate', { body: { id: 'mtl--a10-c2' } });
  assert.notEqual(r.body.status, 'done');                                             // not fooled by the old chapter
  r = await run(false);
  assert.equal(r.body.status, 'done');
  assert.notEqual(JSON.parse(r2.get('mtl/mtl--a10-c2/chapter.json')).mtl.job, first);
});

test('API: locked behind cloud voice access; budget cap refuses before calling the model', async () => {
  const owner = await ownerId('OWNR-CODE-1234');
  const { env: locked } = memoryEnv({ OWNER_NS: owner });
  assert.equal((await call(locked, '/api/chapter/mtl--a10-c2')).body.code, 'nosync');
  assert.equal((await call(locked, '/api/mtl/translate', { body: { id: 'mtl--a10-c2' }, code: 'AAAA-BBBB-CCCC' })).body.code, 'forbidden');
  assert.equal((await call(memoryEnv().env, '/api/chapter/mtl--a10-c2', { code: 'OWNR-CODE-1234' })).body.code, 'locked');
  // The same codes are let in or kept out as for cloud audio.
  for (const code of ['OWNR-CODE-1234', 'AAAA-BBBB-CCCC']) {
    const audio = await call(locked, '/api/audio/whoami', { code }).then(() => call(locked, '/api/audio/usage', { code }));
    const mtl = await call(locked, '/api/mtl/status', { code });
    assert.equal(audio.status === 403, mtl.status === 403, code);
  }
  assert.equal((await call(locked, '/api/chapter/mtl--a10-c2', { code: 'OWNR-CODE-1234' })).status, 202);
  const broke = memoryEnv({ ALLOW_OPEN_AUDIO: '1', MTL_MONTHLY_USD: '0.01' }).env;
  const r = await call(broke, '/api/mtl/translate', { body: { id: 'mtl--a10-c2' } });
  assert.equal(r.status, 429);
  assert.equal(r.body.status, 'quota');
  const off = memoryEnv({ ALLOW_OPEN_AUDIO: '1', MTL_PROVIDER: '' }).env;
  assert.equal((await call(off, '/api/mtl/translate', { body: { id: 'mtl--a10-c2' } })).status, 501);
});

test('comparison: alignment, speaker agreement, chrF', () => {
  const ref = [
    { type: 'narration', text: 'The morning sun rose over the capital as the carriage rolled in.' },
    { type: 'dialogue', speaker: 'Emilia', text: 'Subaru, are you awake? We are almost at the gate.' },
    { type: 'dialogue', speaker: 'Subaru', text: 'Yeah, yeah, I am awake. Just five more minutes, Emilia-tan.' },
    { type: 'narration', text: 'He yawned and stretched, cracking his back loudly.' }];
  const same = compare(ref, ref);
  assert.equal(same.metrics.chrF, 100);
  assert.equal(same.metrics.speakerAgreement.exact, 1);
  assert.equal(same.metrics.coverage, 1);
  const mtl = [ref[0], { ...ref[1], speaker: 'Rem' }, ref[2]];   // a wrong label and a dropped paragraph
  const res = compare(mtl, ref);
  assert.equal(res.metrics.speakerAgreement.exact, 0.5);
  assert.deepEqual(res.metrics.speakerConfusion, ['Emilia → Rem ×1']);
  assert.equal(res.review.refWithoutMatch.length, 1);
  assert.ok(align([{ text: 'alpha beta gamma delta' }], [{ text: 'alpha beta' }, { text: 'gamma delta' }])[0].b.length === 2);
  // Adjacent leftovers on both sides pair up as a paraphrase (same speaker counted, no false omission).
  const para = compare([ref[0], { type: 'dialogue', speaker: 'Emilia', text: 'Wake up already, we have nearly reached the entrance.' }, ref[2]], ref.slice(0, 3));
  assert.equal(para.metrics.coverage, 1);
  assert.equal(para.metrics.speakerAgreement.comparedLines, 2);
  assert.ok(chrF('completely different words here', 'the morning sun rose') < 40);
});

// ---------- DeepL engine (stubbed DeepL; the text is made up) ----------
// `claude(body)` answers Anthropic Messages requests sent to https://claude.test: {text, stop} or {status}.
// DeepL's answer in the stubs: plain texts, or an XML document with one <l> per line (speaker tags kept).
const fakeEn = t => (t === '本当に？' || t === '「本当に？」' ? '“Really?”' : `EN(${t})`);
const fakeTranslate = body => (body.tag_handling === 'xml'
  ? body.text.map(t => ({ text: t.replace(/<l i="(\d+)">(<sp>[\s\S]*?<\/sp>)?([\s\S]*?)<\/l>/g, (_, n, sp = '', x) => `<l i="${n}">${sp ? `${sp}: ` : ''}${fakeEn(x)}</l>`) }))
  : body.text.map(t => ({ text: fakeEn(t) })));
function stubDeepL(log, claude = null) {
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const u = String(url), body = init?.body ? JSON.parse(init.body) : {};
    if (claude && u.startsWith('https://claude.test/')) {
      log.push({ url: u, body });
      const r = claude(body), headers = { 'content-type': 'application/json' };
      if (r.status) return new Response(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: r.message ?? 'stub failure' } }), { status: r.status, headers });
      return new Response(JSON.stringify({ id: 'msg_test', type: 'message', role: 'assistant', model: body.model, content: [{ type: 'text', text: r.text ?? '' }],
        stop_reason: r.stop ?? 'end_turn', stop_sequence: null, stop_details: null, usage: { input_tokens: 20000, output_tokens: 3000, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } }), { headers });
    }
    log.push({ url: u, body, auth: init.headers.authorization });
    if (u.endsWith('/v2/usage')) return new Response(JSON.stringify({ character_count: 1234, character_limit: 500000 }));
    if (u.endsWith('/v2/glossaries')) return new Response(JSON.stringify({ glossary_id: 'g-1' }));
    return new Response(JSON.stringify({ translations: fakeTranslate(body) }));
  };
  return () => { globalThis.fetch = real; };
}

test('DeepL engine: document and line modes, speech as [text], glossary, title, free key costs nothing', async () => {
  const log = [], restore = stubDeepL(log);
  try {
    const cfg = settings({ DEEPL_API_KEY: 'k:fx' });
    assert.equal(cfg.engine, 'deepl');
    const kv = new Map(), store = { get: async k => kv.get(k) ?? null, put: async (k, v) => kv.set(k, v) };
    const src = { title: '第十章１　『朝』', lines: ['今日は晴《は》れだった。', '「本当に？」', '△▼△▼△▼△', '彼女は笑った。'] };
    const want = { 1: 'EN(今日は晴れだった。)', 2: '[Really?]', 3: '△▼△▼△▼△', 4: 'EN(彼女は笑った。)' };
    // The default: the part as one XML document, quality-optimized model, custom instructions.
    let part = await translatePart({ client: { deepl: { key: 'k:fx', base: 'https://api-free.deepl.com', kv: store } }, cfg, arc: 10, src, plan: PLAN, k: 0, done: {}, terms: {} });
    assert.deepEqual(part.lines, want);
    assert.equal(part.title, 'EN(朝)');
    assert.equal(part.usage.usd, 0);
    assert.equal(log[0].url, 'https://api-free.deepl.com/v2/glossaries');
    assert.equal(log[0].auth, 'DeepL-Auth-Key k:fx');
    assert.match(log[0].body.entries, /^.+\t.+$/m);
    const doc = log[1].body;
    assert.deepEqual(doc.text, ['<l i="1">今日は晴れだった。</l>\n<l i="2">「本当に？」</l>\n<l i="4">彼女は笑った。</l>']);
    assert.equal(doc.tag_handling, 'xml');
    assert.equal(doc.model_type, 'quality_optimized');
    assert.deepEqual(doc.custom_instructions, DEEPL_INSTRUCTIONS);
    assert.equal(doc.glossary_id, 'g-1');
    // With Claude's reading: each character's pronouns and name spelling, as instructions; no speaker tags in
    // the text (DeepL turned tagged lines into "Name: “…”" or "Name said, “…”").
    part = await translatePart({ client: { deepl: { key: 'k:fx', base: 'https://api-free.deepl.com', kv: store, opts: DEEPL_DEFAULTS } }, cfg, arc: 10, src, plan: PLAN, k: 0, done: {}, terms: {},
      hints: { cast: [{ name: 'Emilia', jp: 'エミリア', pronoun: 'she' }] } });
    assert.deepEqual(part.lines, want);
    const hinted = log.at(-2).body;
    assert.doesNotMatch(hinted.text[0], /<sp>/);
    assert.equal(hinted.ignore_tags, undefined);
    assert.ok(hinted.custom_instructions.some(x => /Emilia she\/her/.test(x)));
    assert.ok(hinted.custom_instructions.some(x => /エミリア → Emilia/.test(x)));
    // Line mode: one text per line, the lines before as context.
    part = await translatePart({ client: { deepl: { key: 'k:fx', base: 'https://api-free.deepl.com', kv: store, opts: { mode: 'lines', model: null, instructions: [] } } }, cfg, arc: 10, src, plan: PLAN, k: 0, done: {}, terms: {} });
    assert.deepEqual(part.lines, want);
    assert.deepEqual(log.at(-2).body.text, ['今日は晴れだった。', '本当に？', '彼女は笑った。']);
    assert.equal(log.filter(x => x.url.endsWith('/v2/glossaries')).length, 1);   // glossary made once
    const ch = await assemble({ id: 'mtl--a10-c1', arc: 10, jp: { num: 1 } }, src, [part]);
    assert.deepEqual(ch.segments.map(x => x.type), ['narration', 'dialogue', 'break', 'narration']);
    assert.equal(ch.segments[1].speaker, null);
    assert.equal(ch.mtl.model, 'deepl');
  } finally { restore(); }
});

test('API with only DEEPL_API_KEY: translates, and a chapter Claude declined becomes translatable', async () => {
  const log = [], restore = stubDeepL(log);
  try {
    const { env, kv } = memoryEnv({ ALLOW_OPEN_AUDIO: '1', MTL_PROVIDER: '', DEEPL_API_KEY: 'k:fx' });
    const toc = kv.get('toc:v7:p6');
    await call(env, '/api/mtl/status');                                     // creates the tables
    const { stateStore } = await import('../shared/mtl.js');
    await stateStore(env).update('mtl--a10-c2', { job: 'p1-old', status: 'declined', error: 'declined' });
    let r = await call(env, '/api/chapter/mtl--a10-c2');
    assert.equal(r.body.mtl.status, 'new');
    assert.equal(r.body.mtl.engine, 'deepl');
    for (let i = 0; i < 5 && r.body.status !== 'done'; i++) r = await call(env, '/api/mtl/translate', { body: { id: 'mtl--a10-c2' } });
    assert.equal(r.body.status, 'done');
    assert.equal(r.body.labels, undefined);                                 // no Anthropic key: no label step
    kv.set('toc:v7:p6', toc);
    r = await call(env, '/api/chapter/mtl--a10-c2');
    assert.equal(r.status, 200);
    assert.equal(r.body.mtl.model, 'deepl');
    assert.equal((await call(env, '/api/mtl/status')).body.engine, 'deepl');
  } finally { restore(); }
});

// ---------- speaker labels for DeepL chapters (Claude stubbed; the text is made up) ----------
const LSRC = { title: '第十章３　『試し』', lines: ['朝だった。', '「おはよう」', '「おはよう、今日も早いね」', '△▼△▼△▼△', '『立入禁止』', '彼は笑った。'] };
const LINES = { 1: 'Morning.', 2: '[Good morning.]', 3: '[Morning. Early again today.]', 4: '△▼△▼△▼△', 5: '[No Entry]', 6: 'He laughed.' };

test('speaker labels: which lines, reading the reply, putting them on the lines', () => {
  const want = speechLines(LSRC);
  assert.deepEqual(want, [2, 3, 5]);
  assert.deepEqual(parseLabels('<labels>\n[2] Emilia\n[3] ???\n[5] -\n[6] Subaru\n</labels>', want), { 2: 'Emilia', 3: '???', 5: '-' });   // 6 wasn't asked for
  assert.deepEqual(parseLabels('2. Bearded Man\n3: Subaru & Emilia:\n5) “Young Soldier”', want), { 2: 'Bearded Man', 3: 'Subaru & Emilia', 5: 'Young Soldier' });
  // Anything but a plain name is dropped: Japanese, text, notes.
  assert.deepEqual(parseLabels('[2] エミリア\n[3] Emilia: [Good morning.]\n[5] Subaru (from the context)', want), {});
  assert.deepEqual(parseLabels('I would rather not label this chapter.', want), {});
  assert.deepEqual(applyLabels(LINES, { 2: 'Emilia', 3: '???', 5: '-', 6: 'Subaru' }), { ...LINES, 2: 'Emilia: [Good morning.]', 3: '???: [Morning. Early again today.]', 5: 'No Entry' });
  const prompt = labelPrompt({ arc: 10, src: LSRC, want, known: ['Bearded Man'] });
  assert.match(prompt, /<chapter>\n\[1\] 朝だった。\n\[2\] 「おはよう」/);
  assert.match(prompt, /<label_lines>\n2, 3, 5\n<\/label_lines>/);
  assert.match(prompt, /<earlier_labels>[\s\S]*Bearded Man/);
  const counts = countLabels({ 'Young Soldier': 1 }, { 2: 'Emilia', 3: '???', 5: '-', 7: 'Young Soldier', 8: 'Bearded Man' });
  assert.deepEqual(counts, { 'Young Soldier': 2, Emilia: 1, 'Bearded Man': 1 });
  assert.deepEqual(knownLabels(counts), ['Young Soldier', 'Bearded Man']);     // speaker-list names aren't repeated
  assert.match(LABEL_SYSTEM[1], /only line numbers, speaker labels and pronouns/);
});

test('settings: labels only for DeepL with an Anthropic key', () => {
  assert.equal(settings({ DEEPL_API_KEY: 'k:fx', ANTHROPIC_API_KEY: 'a' }).labels, true);
  assert.equal(settings({ DEEPL_API_KEY: 'k:fx' }).labels, false);
  assert.equal(settings({ ANTHROPIC_API_KEY: 'a' }).labels, false);          // Claude's translation labels speakers itself
  assert.equal(settings({ DEEPL_API_KEY: 'k:fx', ANTHROPIC_API_KEY: 'a', MTL_LABELS: 'off' }).labels, false);
});

test('labelChapter: one request on the Japanese; a decline stands', async () => {
  const cfg = settings({ DEEPL_API_KEY: 'k:fx', ANTHROPIC_API_KEY: 'a' });
  const client = fakeClient([{ text: '<labels>\n[2] Emilia\n[3] Subaru\n[5] -\n</labels>' }]);
  const r = await labelChapter({ client, cfg, arc: 10, src: LSRC });
  assert.equal(r.status, 'done');
  assert.deepEqual(r.labels, { 2: 'Emilia', 3: 'Subaru', 5: '-' });
  assert.equal(r.usage.calls, 1);
  const req = client.calls[0];
  assert.equal(req.model, 'claude-sonnet-5-5');
  assert.equal(req.fallbacks, undefined);
  assert.deepEqual(req.system.map(b => b.text), LABEL_SYSTEM);
  assert.equal(req.system[0].text, GUIDE_BLOCK);                           // the shared style guide first, cached
  assert.deepEqual(req.system[0].cache_control, { type: 'ephemeral' });
  assert.equal(req.system[1].cache_control, undefined);
  // A refusal, or a reply with no labels: declined, after one request.
  const refusal = fakeClient([{ stop: 'refusal', details: { category: 'general_harms' } }]);
  const d1 = await labelChapter({ client: refusal, cfg, arc: 10, src: LSRC });
  assert.deepEqual([d1.status, d1.labels, refusal.calls.length], ['declined', {}, 1]);
  assert.ok(d1.usage.usd > 0);
  const explains = fakeClient([{ text: 'I would rather not label this chapter.' }]);
  const d2 = await labelChapter({ client: explains, cfg, arc: 10, src: LSRC });
  assert.equal(d2.status, 'declined');
  assert.match(d2.reason, /declined to label the speakers/);
  // A cut-off reply is a failure to try again, not a decline.
  const cut = fakeClient([{ text: '<labels>\n', stop: 'max_tokens' }]);
  await assert.rejects(labelChapter({ client: cut, cfg, arc: 10, src: LSRC }), e => !e.declined && e.calls.length === 1);
  // Nothing to label: no request.
  const none = fakeClient([]);
  assert.equal((await labelChapter({ client: none, cfg, arc: 10, src: { title: LSRC.title, lines: ['朝だった。'] } })).status, 'done');
  assert.equal(none.calls.length, 0);
});

test('assembled DeepL chapter with speaker labels', async () => {
  const part = { k: 0, lines: LINES, title: 'Trial', usage: { input: 100, output: 0, cacheRead: 0, cacheWrite: 0, usd: 0, calls: 2 }, model: 'deepl' };
  const labeled = { status: 'done', labels: { 2: 'Emilia', 3: '???', 5: '-' }, usage: { input: 20000, output: 3000, cacheRead: 0, cacheWrite: 0, usd: 0.07, calls: 1 }, model: 'claude-sonnet-5-5' };
  const ch = await assemble({ id: 'mtl--a10-c3', arc: 10, jp: { num: 3 } }, LSRC, [part], {}, labeled);
  assert.deepEqual(ch.segments.map(x => [x.type, x.speaker ?? null]), [['narration', null], ['dialogue', 'Emilia'], ['dialogue', '???'], ['break', null], ['narration', null], ['narration', null]]);
  assert.deepEqual(ch.mtl.labels, { status: 'done', model: 'claude-sonnet-5-5', count: 2 });
  assert.equal(ch.mtl.model, 'deepl');
  assert.deepEqual([ch.mtl.usage.usd, ch.mtl.usage.calls], [0.07, 3]);
});

const CHECK_ENV = { ALLOW_OPEN_AUDIO: '1', MTL_PROVIDER: '', DEEPL_API_KEY: 'k:fx', ANTHROPIC_API_KEY: 'test-key', ANTHROPIC_BASE_URL: 'https://claude.test' };
const LABEL_ENV = { ...CHECK_ENV, MTL_CHECK: 'off' };   // these tests are about the labels; the check has its own
const asked = log => log.filter(x => x.url.startsWith('https://claude.test/'));

const deeplDocs = log => log.filter(x => x.url.endsWith('/v2/translate') && x.body.tag_handling === 'xml');

test('API, DeepL + Anthropic key: Claude reads the chapter first; DeepL gets the pronouns and name spellings', async () => {
  const log = [], restore = stubDeepL(log, () => ({ text: '<labels>\n[2] Emilia\n</labels>\n<pronouns>\nEmilia (エミリア): she\n</pronouns>' }));
  try {
    const { env, kv, r2 } = memoryEnv(LABEL_ENV);
    const toc = kv.get('toc:v7:p6');
    let r = await call(env, '/api/mtl/translate', { body: { id: 'mtl--a10-c2' } });            // step 1: Claude's reading
    assert.deepEqual([r.body.stage, r.body.done, r.body.total, r.body.partsDone, r.body.partsTotal], ['translate', 1, 2, 0, 1]);
    assert.equal(asked(log).length, 1);
    assert.equal(deeplDocs(log).length, 0);
    const req = asked(log)[0].body;
    assert.equal(req.model, 'claude-sonnet-5-5');
    assert.equal(req.fallbacks, undefined);
    assert.match(req.messages[0].content, /\[2\] 「本当に？」[\s\S]*<label_lines>\n2\n<\/label_lines>/);
    assert.deepEqual([(await call(env, '/api/chapter/mtl--a10-c2')).body.mtl.stage, (await call(env, '/api/chapter/mtl--a10-c2')).body.mtl.partsDone], ['translate', 0]);
    r = await call(env, '/api/mtl/translate', { body: { id: 'mtl--a10-c2' } });                  // the DeepL part, then the chapter
    assert.equal(r.body.status, 'done');
    assert.equal(r.body.labels.status, 'done');
    const doc = deeplDocs(log)[0].body;
    assert.match(doc.text[0], /<l i="2">「本当に？」<\/l>/);
    assert.ok(doc.custom_instructions.some(x => /Emilia she\/her/.test(x)));
    assert.ok(doc.custom_instructions.some(x => /エミリア → Emilia/.test(x)));
    kv.set('toc:v7:p6', toc);
    r = await call(env, '/api/chapter/mtl--a10-c2');
    const said = r.body.segments.find(x => x.type === 'dialogue');
    assert.deepEqual([said.speaker, said.text], ['Emilia', 'Really?']);
    assert.deepEqual([r.body.mtl.model, r.body.mtl.labels.status], ['deepl', 'done']);
    assert.ok(r.body.mtl.usage.usd > 0);                                    // DeepL Free costs nothing; Claude's reading does
    assert.deepEqual(JSON.parse(r2.get('mtl/speakers.json')), { Emilia: 1 });
    const st = (await call(env, '/api/mtl/status')).body;
    assert.equal(st.labels, true);
    assert.deepEqual(st.deepl, { free: true, used: 1234, limit: 500000 });
    assert.ok(st.usage.usd > 0);
    assert.deepEqual([st.chapters[0].status, st.chapters[0].done, st.chapters[0].parts], ['done', 2, 2]);
  } finally { restore(); }
});

test('API: a labeling decline stands; the chapter is finished without labels', async () => {
  const log = [], restore = stubDeepL(log, () => ({ text: 'I would rather not label this chapter.' }));
  try {
    const { env, kv } = memoryEnv(LABEL_ENV);
    const toc = kv.get('toc:v7:p6');
    let r;
    for (let i = 0; i < 4 && r?.body.status !== 'done'; i++) r = await call(env, '/api/mtl/translate', { body: { id: 'mtl--a10-c2' } });
    assert.equal(r.body.status, 'done');
    assert.equal(r.body.labels.status, 'declined');
    assert.equal(asked(log).length, 1);
    kv.set('toc:v7:p6', toc);
    r = await call(env, '/api/chapter/mtl--a10-c2');
    assert.equal(r.body.segments.find(x => x.type === 'dialogue').speaker, null);
    assert.match(r.body.mtl.labels.reason, /declined to label the speakers/);
    r = await call(env, '/api/mtl/translate', { body: { id: 'mtl--a10-c2', relabel: true } });
    assert.equal(r.status, 409);                                            // not asked again
    assert.equal(asked(log).length, 1);
  } finally { restore(); }
});

test('API: failed labeling is tried three times, then DeepL goes on without; Add speaker labels redoes only the labels', async () => {
  let failing = true;
  const log = [], restore = stubDeepL(log, () => (failing ? { status: 400 } : { text: '<labels>\n[2] Emilia\n</labels>' }));
  try {
    const { env, kv } = memoryEnv(LABEL_ENV);
    const toc = kv.get('toc:v7:p6');
    const translate = body => call(env, '/api/mtl/translate', { body: { id: 'mtl--a10-c2', ...body } });
    let r = await translate();
    assert.deepEqual([r.status, r.body.status, r.body.stage], [502, 'error', 'labels']);
    assert.match(r.body.error, /speaker labels/);
    assert.equal((await translate()).status, 502);
    r = await translate();                                                  // third failure: on without labels
    assert.deepEqual([r.status, r.body.stage, r.body.done], [200, 'translate', 1]);
    r = await translate();
    assert.deepEqual([r.body.status, r.body.labels.status], ['done', 'error']);
    assert.equal(deeplDocs(log)[0].body.ignore_tags, undefined);           // no speaker hints to give
    kv.set('toc:v7:p6', toc);
    assert.equal((await translate({ relabel: true })).status, 502);          // a failed relabel keeps the chapter as it was
    assert.equal((await call(env, '/api/mtl/status')).body.chapters[0].status, 'done');
    assert.equal((await call(env, '/api/chapter/mtl--a10-c2')).status, 200);
    failing = false;
    r = await translate({ relabel: true });
    assert.deepEqual([r.body.status, r.body.labels.status], ['done', 'done']);
    kv.set('toc:v7:p6', toc);
    r = await call(env, '/api/chapter/mtl--a10-c2');
    assert.equal(r.body.segments.find(x => x.type === 'dialogue').speaker, 'Emilia');
    assert.equal(log.filter(x => x.url.endsWith('/v2/translate')).length, 2);   // DeepL translated it once (lines + title)
    assert.equal(asked(log).length, 5);
  } finally { restore(); }
});

test('API: an Anthropic account out of credit skips the labels at once', async () => {
  const log = [], restore = stubDeepL(log, () => ({ status: 400, message: 'Your credit balance is too low to access the Anthropic API.' }));
  try {
    const { env } = memoryEnv(LABEL_ENV);
    let r = await call(env, '/api/mtl/translate', { body: { id: 'mtl--a10-c2' } });
    assert.deepEqual([r.status, r.body.stage], [200, 'translate']);
    r = await call(env, '/api/mtl/translate', { body: { id: 'mtl--a10-c2' } });
    assert.deepEqual([r.body.status, r.body.labels.status], ['done', 'skipped']);
    assert.match(r.body.labels.reason, /credit balance/);
    assert.equal(asked(log).length, 1);
  } finally { restore(); }
});

test('API: the eval relay uses the server keys, only for the owner, and counts Claude cost', async () => {
  const log = [], restore = stubDeepL(log, () => ({ text: '<labels>\n[2] Emilia\n</labels>' }));
  try {
    const { env } = memoryEnv(LABEL_ENV);
    const relay = body => call(env, '/api/mtl/eval', { body });
    let r = await relay({ deepl: { path: '/v2/translate', body: { text: ['本当に？'], source_lang: 'JA', target_lang: 'EN-US' } } });
    assert.equal(r.body.translations[0].text, '“Really?”');
    assert.equal(log.at(-1).auth, 'DeepL-Auth-Key k:fx');
    assert.equal((await relay({ deepl: { path: '/v2/glossaries' } })).body.glossary_id, 'g-1');   // the server's glossary
    assert.equal((await relay({ deepl: { path: '/v2/glossaries/g-1' } })).status, 400);
    r = await relay({ claude: { system: 'Label the speakers.', user: '[1] 「本当に？」' } });
    assert.match(r.body.text, /Emilia/);
    assert.equal(asked(log)[0].body.system[0].text, 'Label the speakers.');
    assert.ok((await call(env, '/api/mtl/status')).body.usage.usd > 0);
    const locked = memoryEnv({ MTL_PROVIDER: '', DEEPL_API_KEY: 'k:fx', ANTHROPIC_API_KEY: 'test-key' }).env;
    assert.equal((await call(locked, '/api/mtl/eval', { body: { claude: { system: 's', user: 'u' } } })).status, 403);
  } finally { restore(); }
});

test('DeepL glossaries: room is made under the account limit, a vanished one is made again, 456 on translate is the allowance', async () => {
  const real = globalThis.fetch;
  let glossaries = [{ glossary_id: 'old-1', name: 'deepl-glossary:0000000000000000' }, { glossary_id: 'mine', name: 'personal list' }], next = 1, allowanceLeft = true;
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url), method = init.method ?? 'GET';
    if (u.endsWith('/v2/glossaries') && method === 'GET') return new Response(JSON.stringify({ glossaries }));
    if (u.endsWith('/v2/glossaries') && method === 'POST') {
      if (glossaries.length >= 2) return new Response('{"message":"Too many glossaries"}', { status: 456 });
      const g = { glossary_id: `g-${next++}`, name: JSON.parse(init.body).name };
      glossaries.push(g);
      return new Response(JSON.stringify(g));
    }
    const del = u.match(/\/v2\/glossaries\/([\w-]+)$/);
    if (del && method === 'DELETE') { glossaries = glossaries.filter(g => g.glossary_id !== del[1]); return new Response(null, { status: 204 }); }
    const body = JSON.parse(init.body);
    if (!allowanceLeft) return new Response('{"message":"Quota exceeded"}', { status: 456 });
    if (body.glossary_id && !glossaries.some(g => g.glossary_id === body.glossary_id)) return new Response('{"message":"Glossary not found"}', { status: 404 });
    return new Response(JSON.stringify({ translations: fakeTranslate(body) }));
  };
  try {
    const kv = new Map(), d = { key: 'k:fx', base: 'https://api-free.deepl.com', kv: { get: async k => kv.get(k) ?? null, put: async (k, v) => kv.set(k, v), delete: async k => kv.delete(k) } };
    const src = { title: '第十章１　『朝』', lines: ['今日は晴れだった。', '「本当に？」', '「――っ」'] }, plan = { parts: [{ from: 0, to: 3 }] };
    let part = await deeplPart({ d, src, plan, k: 0 });
    assert.equal(part.glossary, true);
    assert.deepEqual(glossaries.map(g => g.glossary_id), ['mine', 'g-1']);          // the app's old glossary made room; the owner's own stays
    assert.equal(part.lines[3], '[――Hk.]');                                         // wordless speech, no DeepL
    glossaries = glossaries.filter(g => g.glossary_id === 'mine');                   // deleted elsewhere (the eval made its own)
    part = await deeplPart({ d, src, plan, k: 0 });
    assert.equal(part.glossary, true);
    assert.deepEqual(glossaries.map(g => g.glossary_id), ['mine', 'g-2']);
    assert.equal(part.lines[1], 'EN(今日は晴れだった。)');
    allowanceLeft = false;
    await assert.rejects(deeplPart({ d, src, plan, k: 0 }), e => e.code === 'quota' && e.status === 429);
  } finally { globalThis.fetch = real; }
});

test('WCT punctuation and wordless speech', () => {
  assert.equal(polish('Wait—don’t do that...'), 'Wait―― don’t do that…');
  assert.equal(polish('Blah blah ― blah'), 'Blah blah―― blah');
  assert.equal(polish('Stuff. ――Stuff'), 'Stuff. ――Stuff');
  assert.equal(polish('Really！？ It said 『Mock』'), 'Really!? It said “Mock”');
  assert.deepEqual(['――――', '――っ', '――っ！', '……', '本当に'].map(wordless), ['――――', '――Hk.', '――Hk!', '…', null]);
});

test('DeepL: the title gets a title instruction; a line DeepL pads out is redone without the instructions', async () => {
  const real = globalThis.fetch, log = [];
  globalThis.fetch = async (url, init = {}) => {
    const body = JSON.parse(init.body ?? '{}'); log.push(body);
    if (String(url).endsWith('/v2/glossaries')) return new Response(JSON.stringify({ glossary_id: 'g-1' }));
    // With the prose instructions, the stub "elaborates" the one-word line; without them it doesn't.
    const pad = t => (body.custom_instructions?.length && !/title/.test(body.custom_instructions[0]) && /短い/.test(t) ? 'It was short, and the morning light spilled across a hundred quiet rooftops as the bells began to ring.' : `EN(${t})`);
    const translations = body.tag_handling === 'xml'
      ? body.text.map(t => ({ text: t.replace(/<l i="(\d+)">([\s\S]*?)<\/l>/g, (_, n, x) => `<l i="${n}">${pad(x)}</l>`) }))
      : body.text.map(t => ({ text: pad(t) }));
    return new Response(JSON.stringify({ translations }));
  };
  try {
    const kv = new Map(), d = { key: 'k:fx', base: 'https://api-free.deepl.com', kv: { get: async k => kv.get(k) ?? null, put: async (k, v) => kv.set(k, v) } };
    const src = { title: '第三章５５　『前哨』', lines: ['今日は晴れだった。', '短い。'] };
    const part = await deeplPart({ d, src, plan: { parts: [{ from: 0, to: 2 }] }, k: 0 });
    assert.equal(part.lines[2], 'EN(短い。)');                                    // the padded line, done again plainly
    assert.equal(log.at(-2).custom_instructions, undefined);
    assert.match(log.at(-1).custom_instructions[0], /title of a chapter/);
    assert.equal(part.title, 'EN(前哨)');
  } finally { globalThis.fetch = real; }
});

test('quotes DeepL put around a ―― thought with no quote marks in the Japanese go; the line stays narration', () => {
  assert.equal(dropAddedQuotes('“It hurts, this is bad!”', '――痛い、ヤバい！'), 'It hurts, this is bad!');
  assert.equal(dropAddedQuotes('“Can’t do it?” “What’s the reason?”', 'できない？　その理由は？'), 'Can’t do it? What’s the reason?');
  assert.equal(dropAddedQuotes('[Rem-san!?]', '「レムさん！？」'), '[Rem-san!?]');                         // speech
  assert.equal(dropAddedQuotes('“Rem-san!?”', '『レムさん！？』'), '“Rem-san!?”');                          // quoted in the Japanese
  assert.equal(dropAddedQuotes('The official reason was “protection.” He sat.', '保護が建前の状況だ。'), 'The official reason was “protection.” He sat.');
});

test('speech the Japanese runs over two paragraphs gets the label of its second half', () => {
  const src = { lines: ['「死ににくい……そうだ！', '『白羊』ちゃんも一芸持ちなんじゃ」', '「違う」'] };
  const lines = { 1: '“Hard to kill… That’s it!', 2: 'Subaru: [If White Sheep has a talent too]', 3: 'Kiri: [No]' };
  assert.deepEqual(labelOpenedSpeech(lines, src, { 2: 'Subaru', 3: 'Kiri' }),
    { ...lines, 1: 'Subaru: [Hard to kill… That’s it!]' });
  assert.deepEqual(labelOpenedSpeech(lines, src, {}), lines);
});

test('speech lines: DeepL\'s script-style "<sp>Name</sp>: “…”" comes down to the words; stored "[: “…]" lines are repaired', () => {
  assert.equal(speechText('<sp>Mimi</sp>: “The leader charges in.”'), 'The leader charges in.');
  assert.equal(speechText('<sp>Subaru</sp>：「Hey」'), 'Hey');
  assert.equal(speechText('“Plain.”'), 'Plain.');
  assert.equal(repairSpeech('[: “The leader charges in.]'), '[The leader charges in.]');
  assert.equal(repairSpeech('[: “He said “go” and left.]'), '[He said “go” and left.]');
  assert.equal(repairSpeech('[Fine.]'), '[Fine.]');
  assert.equal(repairSpeech('Mimi: [Fine.]'), 'Mimi: [Fine.]');
  // A narration frame DeepL wrote around a tagged speech line: only the words inside the quote are speech.
  assert.equal(repairSpeech('[said, “I will――]'), '[I will――]');
  assert.equal(repairSpeech('[looked up and replied, “Yes, of course.]'), '[Yes, of course.]');
  assert.equal(repairSpeech('[Mira: “Was it you?]'), '[Was it you?]');
  assert.equal(repairSpeech('[Well, “that is it”, he thought.]'), '[Well, “that is it”, he thought.]');   // quotes that pair up stay
});

test('API: reassemble rebuilds a finished chapter from its stored parts, without DeepL or Claude', async () => {
  const log = [], restore = stubDeepL(log, () => ({ text: '<labels>\n[2] Emilia\n</labels>\n<pronouns>\nEmilia (エミリア): she\n</pronouns>' }));
  try {
    const { env, kv, r2 } = memoryEnv(LABEL_ENV);
    const toc = kv.get('toc:v7:p6');
    const translate = body => call(env, '/api/mtl/translate', { body: { id: 'mtl--a10-c2', ...body } });
    await translate();
    let r = await translate();
    assert.equal(r.body.status, 'done');
    kv.set('toc:v7:p6', toc);
    assert.deepEqual((await call(env, '/api/chapter/mtl--a10-c2')).body.segments.find(x => x.type === 'dialogue').text, 'Really?');
    // A part stored in the broken form (before the fix), as the first live chapters were.
    const job = JSON.parse(r2.get('mtl/mtl--a10-c2/chapter.json')).mtl.job;
    const key = `mtl/mtl--a10-c2/${job}/p0.json`, p0 = JSON.parse(r2.get(key));
    r2.set(key, JSON.stringify({ ...p0, lines: { ...p0.lines, 2: '[: “Really?]' } }));
    const calls = log.length;
    r = await translate({ reassemble: true });
    assert.deepEqual([r.body.status, r.body.reassembled], ['done', true]);
    assert.equal(log.length, calls);                                        // nothing asked of DeepL or Claude
    kv.set('toc:v7:p6', toc);
    const said = (await call(env, '/api/chapter/mtl--a10-c2')).body.segments.find(x => x.type === 'dialogue');
    assert.deepEqual([said.speaker, said.text], ['Emilia', 'Really?']);
    assert.equal((await call(env, '/api/mtl/translate', { body: { id: 'mtl--a10-c1', reassemble: true } })).status, 404);
  } finally { restore(); }
});

// ---------- the name and pronoun check ----------
test('check: fixes parsed and applied only where they match once, never to the speaker label', () => {
  assert.equal(parseFixes('I would rather not.'), null);
  assert.deepEqual(parseFixes('<fixes></fixes>'), []);
  const fixes = parseFixes("<fixes>\n[1] I was taken aback → he was taken aback\n[2] Emilia → Ram\n[3] she's → he's\n[4] her → him\n[5] same → same\n</fixes>");
  assert.equal(fixes.length, 4);
  const lines = { 1: 'Honestly, I was taken aback.', 2: 'Emilia: [Emilia is here.]', 3: 'Subaru: [I think she’s fine.]', 4: 'She saw her and her friend.' };
  const { lines: out, applied } = applyFixes(lines, fixes);
  assert.equal(applied, 3);
  assert.equal(out[1], 'Honestly, he was taken aback.');
  assert.equal(out[2], 'Emilia: [Ram is here.]');                       // the label stays
  assert.equal(out[3], 'Subaru: [I think he’s fine.]');                  // straight apostrophe matched the curly one
  assert.equal(out[4], lines[4]);                                        // "her" occurs twice: skipped
});

test('API, DeepL + Anthropic key: after the last part Claude checks names and pronouns; recheck can use another model', async () => {
  const log = [], restore = stubDeepL(log, body => /proofread the names/.test(body.system.at(-1).text)
    ? { text: '<fixes>\n[4] EN(彼女は笑った。) → She laughed.\n</fixes>' }
    : { text: '<labels>\n[2] Emilia\n</labels>\n<pronouns>\nEmilia (エミリア): she\n</pronouns>' });
  try {
    const { env, kv } = memoryEnv(CHECK_ENV);
    const toc = kv.get('toc:v7:p6');
    const translate = body => call(env, '/api/mtl/translate', { body: { id: 'mtl--a10-c2', ...body } });
    let r = await translate();                                              // labels
    r = await translate();                                                  // the DeepL part
    assert.deepEqual([r.body.status, r.body.stage, r.body.done, r.body.total], ['running', 'check', 2, 3]);
    r = await translate();                                                  // the check, then the chapter
    assert.equal(r.body.status, 'done');
    const checks = asked(log).filter(x => /proofread the names/.test(x.body.system.at(-1).text));
    assert.equal(checks.length, 1);
    assert.equal(checks[0].body.model, 'claude-sonnet-5-5');
    const label = asked(log).find(x => /work out who speaks/.test(x.body.system.at(-1).text));
    assert.deepEqual(checks[0].body.system[0], label.body.system[0]);    // same cached prefix as the label request
    assert.match(checks[0].body.messages[0].content, /Emilia \(エミリア\): she[\s\S]*\[4\]\nJP: 彼女は笑った。\nEN: EN\(彼女は笑った。\)/);
    kv.set('toc:v7:p6', toc);
    r = await call(env, '/api/chapter/mtl--a10-c2');
    assert.equal(r.body.segments.at(-1).text, 'She laughed.');
    assert.deepEqual([r.body.mtl.check.status, r.body.mtl.check.fixes], ['done', 1]);
    r = await translate({ recheck: true, checkModel: 'claude-haiku-5-5' });
    assert.deepEqual([r.body.status, r.body.check.status], ['done', 'done']);
    assert.equal(asked(log).at(-1).body.model, 'claude-haiku-5-5');
    kv.set('toc:v7:p6', toc);
    assert.equal((await call(env, '/api/chapter/mtl--a10-c2')).body.segments.at(-1).text, 'She laughed.');
  } finally { restore(); }
});

test('other services: a part in DeepL\'s shape (speech as [text], scene breaks kept, wordless speech without the service)', async () => {
  const src = { title: '第十章１　『朝』', lines: ['今日は晴《は》れだった。', '「本当に？」', '△▼△▼△▼△', '「――っ」', '彼女は笑った。'] };
  const sent = [];
  const translate = async lines => { sent.push(lines); return lines.map(l => (l === '朝' ? 'Morning' : l === '本当に？' || l === '「本当に？」' ? '"Really?"' : `EN(${l})`)); };
  const part = await otherPart({ translate, src, plan: { parts: [{ from: 0, to: 5 }] }, k: 0, engine: 'google' });
  assert.deepEqual(part.lines, { 1: 'EN(今日は晴れだった。)', 2: '[Really?]', 3: '△▼△▼△▼△', 4: '[――Hk.]', 5: 'EN(彼女は笑った。)' });
  assert.deepEqual(sent[0], ['今日は晴れだった。', '「本当に？」', '彼女は笑った。']);   // ruby dropped, quotes kept for context
  assert.equal(part.title, 'Morning');
});

test('other services: a chunk that comes back slid against the Japanese is translated again in small groups', async () => {
  const jp = ['彼は言った。', '「仕方ねぇ」', '「やだっ」', '首を振る。', '「はい」', '彼女は笑った。'];
  const en = { '彼は言った。': 'He said.', '「仕方ねぇ」': '"Oh well."', '「やだっ」': '"No!"', '首を振る。': 'She shook her head.', '「はい」': '"Yes."', '彼女は笑った。': 'She laughed.' };
  // Google, Arc 3 Extra "King": a blank line where a line was, the rest one line late, the count unchanged.
  assert.ok(misaligned(jp, ['He said.', '', '"Oh well."', '"No!"', 'She shook her head.', '"Yes." She laughed.']));
  assert.ok(!misaligned(jp, jp.map(l => en[l])));
  assert.ok(!misaligned(['『魔女』という言葉。', '△▼△▼△▼△', '強い子だ、とエミリアは思う。'], ['"Witch" is a word.', '△▼△▼△▼△', '"She\'s strong," Emilia thought.']));
  assert.ok(misaligned(['パックの声に顔を上げる。'], ['"Someone\'s coming――!"']));
  const calls = [];
  ENGINES.fake = { ready: () => true, async translate(env, texts) {
    calls.push(texts.map(t => t.split('\n').length));
    return texts.map(t => { const ls = t.split('\n').map(l => en[l]); return (ls.length > 2 ? ['He said.', '', ...ls.slice(1, -2), `${ls.at(-2)} ${ls.at(-1)}`] : ls).join('\n'); });
  } };
  try {
    const out = await translateLines('fake', {}, jp);
    assert.deepEqual([...out], jp.map(l => en[l]));
    assert.deepEqual(calls, [[6], [6], [1, 1, 1, 1, 1, 1]]);   // the whole chunk, one group of six (still slid), then line by line
    assert.equal(out.sent, jp.join('\n').length * 2 + jp.join('').length);
  } finally { delete ENGINES.fake; }
});

test('API: when DeepL\'s allowance is used up the next service with free characters translates; its characters are counted', async () => {
  const log = [], real = globalThis.fetch;
  let deeplLeft = 0;
  const restore = stubDeepL(log, body => /proofread the names/.test(body.system.at(-1).text) ? { text: '<fixes></fixes>' } : { text: '<labels>\n[2] Emilia\n</labels>\n<pronouns>\nEmilia (エミリア): she\n</pronouns>' });
  const stubbed = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    if (u.endsWith('/v2/usage')) return new Response(JSON.stringify({ character_count: 1_000_000 - deeplLeft, character_limit: 1_000_000 }));
    if (u.startsWith('https://translation.googleapis.com/')) {
      const q = JSON.parse(init.body).q;
      log.push({ url: u, q });
      return new Response(JSON.stringify({ data: { translations: q.map(t => ({ translatedText: t.split('\n').map(l => (l === '「本当に？」' ? '"Really?"' : `G(${l})`)).join('\n') })) } }));
    }
    return stubbed(url, init);
  };
  try {
    const { env, kv, r2 } = memoryEnv({ ...CHECK_ENV, GOOGLE_TRANSLATE_KEY: 'g' });
    const toc = kv.get('toc:v7:p6');
    let r;
    for (let i = 0; i < 5 && r?.body.status !== 'done'; i++) r = await call(env, '/api/mtl/translate', { body: { id: 'mtl--a10-c2' } });
    assert.equal(r.body.status, 'done');
    assert.equal(log.filter(x => x.url.endsWith('/v2/translate')).length, 0);       // DeepL had nothing left: not asked
    kv.set('toc:v7:p6', toc);
    r = await call(env, '/api/chapter/mtl--a10-c2');
    assert.deepEqual([r.body.mtl.model, r.body.mtl.services], ['google', ['google']]);
    const said = r.body.segments.find(x => x.type === 'dialogue');
    assert.deepEqual([said.speaker, said.text], ['Emilia', 'Really?']);
    assert.equal(r.body.mtl.labels.status, 'done');
    const st = (await call(env, '/api/mtl/status')).body;
    const g = st.services.find(x => x.name === 'google');
    assert.ok(g.used > 0 && g.limit === 500000);
    // A part stored slid against the Japanese (a blank line, the next line late): repair translates that chunk
    // again and checks the chapter again; a second repair finds nothing.
    const { job } = JSON.parse(r2.get('mtl/mtl--a10-c2/chapter.json')).mtl;
    const p0 = JSON.parse(r2.get(`mtl/mtl--a10-c2/${job}/p0.json`)), good = { ...p0.lines };
    p0.lines[1] = '';
    r2.set(`mtl/mtl--a10-c2/${job}/p0.json`, JSON.stringify(p0));
    const asked = log.length;
    r = await call(env, '/api/mtl/translate', { body: { id: 'mtl--a10-c2', repair: true } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.ok(r.body.repaired.lines > 0 && r.body.check.status === 'done');
    assert.ok(log.slice(asked).some(x => x.url.startsWith('https://translation.googleapis.com/')));
    assert.deepEqual(JSON.parse(r2.get(`mtl/mtl--a10-c2/${job}/p0.json`)).lines, good);
    assert.ok((await call(env, '/api/mtl/status')).body.services.find(x => x.name === 'google').used > g.used);
    kv.set('toc:v7:p6', toc);
    r = await call(env, '/api/mtl/translate', { body: { id: 'mtl--a10-c2', repair: true } });
    assert.equal(r.body.repaired?.chunks, 0, JSON.stringify(r.body));
    // Every free allowance used up: the chapter stops with a clear error, nothing is sent anywhere.
    const { env: env2 } = memoryEnv({ ...CHECK_ENV, GOOGLE_TRANSLATE_KEY: 'g', MTL_GOOGLE_FREE_CHARS: '0' });
    for (let i = 0; i < 3 && r?.body.status !== 'quota'; i++) r = await call(env2, '/api/mtl/translate', { body: { id: 'mtl--a10-c2' } });
    assert.equal(r.status, 429);
    assert.match(r.body.error, /free allowance is used up/);
  } finally { globalThis.fetch = stubbed; restore(); globalThis.fetch = real; }
});

test('API: DeepL running out partway through a part hands that part to the next service', async () => {
  const log = [];
  const restore = stubDeepL(log, body => /proofread the names/.test(body.system.at(-1).text) ? { text: '<fixes></fixes>' } : { text: '<labels>\n[2] Emilia\n</labels>' });
  const stubbed = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    if (u.endsWith('/v2/translate')) { log.push({ url: u }); return new Response('{"message":"Quota exceeded"}', { status: 456 }); }
    if (u.startsWith('https://api.cognitive.microsofttranslator.com/')) { log.push({ url: u }); return new Response(JSON.stringify(JSON.parse(init.body).map(x => ({ translations: [{ text: x.Text.split('\n').map(l => `A(${l})`).join('\n') }] })))); }
    return stubbed(url, init);
  };
  try {
    const { env, kv } = memoryEnv({ ...CHECK_ENV, AZURE_TRANSLATOR_KEY: 'a', MTL_SERVICES: 'deepl,azure' });
    const toc = kv.get('toc:v7:p6');
    let r;
    for (let i = 0; i < 5 && r?.body.status !== 'done'; i++) r = await call(env, '/api/mtl/translate', { body: { id: 'mtl--a10-c2' } });
    assert.equal(r.body.status, 'done');
    assert.ok(log.some(x => x.url.endsWith('/v2/translate')) && log.some(x => x.url.includes('microsofttranslator')));
    kv.set('toc:v7:p6', toc);
    r = await call(env, '/api/chapter/mtl--a10-c2');
    assert.equal(r.body.mtl.model, 'azure');
    assert.equal(r.body.segments[0].text, 'A(今日は晴れだった。)');
  } finally { globalThis.fetch = stubbed; restore(); }
});
