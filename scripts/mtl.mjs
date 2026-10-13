#!/usr/bin/env node
// Machine-translation tools for the reader (see shared/mtl.js).
//
// On the deployed reader (READER_URL, default https://rezero-reader-aew.pages.dev; the sync code in
// REZERO_SYNC_CODE must belong to the owner, like scripts/reader-api.mjs):
//   status                            chapters that need a machine translation, their state, this month's spend
//   translate <id…>                   translate those chapters on the server; waits until each is done
//   translate --ahead N               the next N untranslated chapters after the account's reading position
//   translate --all [--yes]           every untranslated chapter (asks first unless --yes)
//
// Locally (calls Claude from this process; needs ANTHROPIC_API_KEY, or --mock for a dry run):
//   eval <arc> <chapter> [--parts N] [--mock] [--out dir] [--replies dir]
//                                     translate a chapter a translator has already done (from the Japanese
//                                     original) and compare: speaker labels, names, omissions, style, chrF.
//                                     Writes mtl.json, report.md and metrics.json to .routine/mtl-eval/a<arc>-c<ch>/.
//                                     --replies: no API calls; each request is written to <dir>/req-<hash>.txt
//                                     (system prompt in <dir>/system.txt) and answered by <dir>/reply-<hash>.txt
//                                     from elsewhere (e.g. another Claude session). Exits with code 3 while a
//                                     reply is missing; run it again once the reply is there.
//   compare <mtl.json> <arc> <chapter> re-run the comparison on a saved translation
//   prompt <arc> <chapter> [--part k]  write the exact prompt for one part to .routine/ (for inspection)
//
// Model settings come from the same variables as the server: MTL_MODEL, MTL_EFFORT, MTL_PART_CHARS.
// The sync code is never printed. Evaluation output contains chapter text: it stays in .routine/ (gitignored).

import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { parseIndexPage, parseEpisode, storyEpisodes, episodeUrl, indexPageUrl, NAROU_API, PER_PAGE } from '../shared/syosetu.js';
import { planParts, translatePart, assemble, makeClient, settings, partPrompt, SYSTEM_PROMPT } from '../shared/mtl.js';
import { PRESET_CAST } from '../public/js/presets.js';
import { compare, reportMarkdown } from './mtl-compare.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
if (process.env.HTTPS_PROXY || process.env.https_proxy) {
  try { const { EnvHttpProxyAgent, setGlobalDispatcher } = await import('undici'); setGlobalDispatcher(new EnvHttpProxyAgent()); } catch { /* direct */ }
}
const BASE = (process.env.READER_URL || 'https://rezero-reader-aew.pages.dev').replace(/\/+$/, '');
const UA = 'ReZeroPersonalReader/0.1 (personal TTS reader; caches aggressively)';
const fail = msg => { console.error('ERROR: ' + msg); process.exit(1); };
const flag = (args, name, def) => { const k = args.indexOf(name); if (k === -1) return def; const v = args[k + 1]; args.splice(k, 2); return v; };
const has = (args, name) => { const k = args.indexOf(name); if (k === -1) return false; args.splice(k, 1); return true; };
const code = () => process.env.REZERO_SYNC_CODE?.toUpperCase().replace(/[^A-Z0-9]/g, '').replace(/(.{4})(?=.)/g, '$1-') || fail('REZERO_SYNC_CODE is not set.');

async function api(method, p, body) {
  const r = await fetch(BASE + '/api' + p, { method, headers: { 'x-sync-code': code(), ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const text = await r.text();
  let j; try { j = JSON.parse(text); } catch { j = { error: text.slice(0, 200) }; }
  return { status: r.status, ok: r.ok, body: j };
}
async function getText(url) {
  for (let k = 0; ; k++) {
    try { const r = await fetch(url, { headers: { 'user-agent': UA } }); if (!r.ok) throw new Error(`${r.status} for ${url}`); return await r.text(); }
    catch (e) { if (k >= 2) throw e; await new Promise(r => setTimeout(r, 2000 * (k + 1))); }
  }
}
const publicJson = async p => { const r = await fetch(BASE + '/api' + p); const j = await r.json(); if (!r.ok || j.error) throw new Error(j.error ?? r.statusText); return j; };

// ---------- the Japanese source ----------
async function jpEpisodes() {
  let total;
  try { total = JSON.parse(await getText(NAROU_API)).find(x => x.general_all_no)?.general_all_no; } catch {}
  const first = parseIndexPage(await getText(indexPageUrl(1)));
  const pages = total ? Math.ceil(total / PER_PAGE) : first.lastPage;
  const eps = [...first.episodes];
  for (let p = 2; p <= pages; p++) eps.push(...parseIndexPage(await getText(indexPageUrl(p))).episodes);
  return storyEpisodes(eps);
}
async function jpChapter(arc, num) {
  const eps = await jpEpisodes();
  const ep = eps.find(e => e.info.arc === arc && e.info.num === num) ?? fail(`no Japanese episode for arc ${arc} chapter ${num}`);
  const page = parseEpisode(await getText(episodeUrl(ep.n)));
  return { episode: ep.n, url: episodeUrl(ep.n), title: page.title, lines: page.lines.filter(Boolean) };
}

// ---------- the reference translation ----------
async function reference(arc, num) {
  const toc = await publicJson('/toc');
  const idx = toc.chapters.findIndex(c => c.arc === arc && new RegExp(`^chapter\\s+${num}\\b`, 'i').test(c.title) && c.kind !== 'mtl');
  if (idx === -1) fail(`the reading list has no English translation of arc ${arc} chapter ${num}`);
  const ref = await publicJson('/chapter/' + encodeURIComponent(toc.chapters[idx].id));
  let prevTail = [];
  const prev = toc.chapters[idx - 1];
  if (prev && prev.kind !== 'mtl') {
    try { prevTail = (await publicJson('/chapter/' + encodeURIComponent(prev.id))).segments.filter(s => s.type !== 'break').slice(-30).map(s => s.type === 'dialogue' ? `${s.speaker ?? '(unnamed)'}: [${s.text}]` : s.text); } catch {}
  }
  return { entry: toc.chapters[idx], ref, prevTail };
}

// --replies: a stand-in for the API that reads each reply from a file named after the request.
function fileClient(dir) {
  const create = async req => {
    const user = req.messages[0].content;
    const h = createHash('sha256').update(`${req.model}\n${user}`).digest('hex').slice(0, 12);
    const reply = path.join(dir, `reply-${h}.txt`);
    let text;
    try { text = await fs.readFile(reply, 'utf8'); }
    catch {
      await fs.writeFile(path.join(dir, 'system.txt'), req.system[0].text);
      await fs.writeFile(path.join(dir, `req-${h}.txt`), user);
      throw Object.assign(new Error(`waiting for ${path.relative(root, reply)}`), { waiting: reply, request: path.join(dir, `req-${h}.txt`) });
    }
    return { content: [{ type: 'text', text }], usage: { input_tokens: Math.round((req.system[0].text.length + user.length) / 3), output_tokens: Math.round(text.length / 4) }, model: req.model, stop_reason: 'end_turn' };
  };
  return { beta: { messages: { create } }, messages: { create } };
}
// Fetch once, then reuse (re-running an eval in --replies mode shouldn't hit the sites again).
async function memo(file, make) {
  try { return JSON.parse(await fs.readFile(file, 'utf8')); }
  catch { const v = await make(); await fs.mkdir(path.dirname(file), { recursive: true }); await fs.writeFile(file, JSON.stringify(v)); return v; }
}

// Speaker label → voice profile, via the preset cast's aliases.
const owner = new Map();
for (const [n, p] of Object.entries(PRESET_CAST.cast)) { owner.set(n, n); for (const a of p.aliases ?? []) owner.set(a, n); }
const canon = l => owner.get(l) ?? l;

const [cmd, ...args] = process.argv.slice(2);

if (cmd === 'status') {
  const toc = await publicJson('/toc');
  const st = await api('GET', '/mtl/status');
  if (!st.ok) fail(st.body.error);
  const rows = new Map(st.body.chapters.map(c => [c.id, c]));
  const mtl = toc.chapters.filter(c => c.kind === 'mtl');
  console.log(`${mtl.length} chapters have no English translation. Model ${st.body.model} (effort ${st.body.effort}); ${st.body.configured ? 'server is set up' : 'server has NO ANTHROPIC_API_KEY'}.`);
  console.log(`This month (${st.body.month}): $${st.body.usage.usd.toFixed(2)} of $${st.body.capUsd}, ${st.body.usage.calls} model calls.`);
  for (const c of mtl) {
    const r = rows.get(c.id);
    console.log(`  ${c.id.padEnd(30)} ${(r?.status ?? 'new').padEnd(8)} ${r?.parts ? `${r.done}/${r.parts}`.padEnd(6) : ''.padEnd(6)} ${r?.cost ? `$${r.cost.toFixed(2)}`.padEnd(7) : ''.padEnd(7)} ${c.title}${r?.error ? `  (${r.error})` : ''}`);
  }

} else if (cmd === 'translate') {
  const ahead = flag(args, '--ahead'), all = has(args, '--all'), yes = has(args, '--yes');
  const toc = await publicJson('/toc');
  let ids = args;
  if (ahead || all) {
    const st = await api('GET', '/mtl/status'); if (!st.ok) fail(st.body.error);
    const done = new Set(st.body.chapters.filter(c => c.status === 'done').map(c => c.id));
    let from = 0;
    if (ahead) {
      const sync = await api('GET', '/sync');
      const at = toc.chapters.findIndex(c => c.id === sync.body.fields?.progress?.value?.chapterId);
      from = Math.max(0, at);
    }
    ids = toc.chapters.slice(from).filter(c => c.kind === 'mtl' && !done.has(c.id)).map(c => c.id);
    if (ahead) ids = ids.slice(0, +ahead);
    if (all && !yes) { console.log(`${ids.length} chapters to translate (roughly $0.3–0.6 each). Re-run with --yes to start.`); process.exit(0); }
  }
  if (!ids.length) { console.log('Nothing to translate.'); process.exit(0); }
  for (const id of ids) {
    if (!toc.chapters.some(c => c.id === id && c.kind === 'mtl')) fail(`${id} is not a machine-translation chapter`);
    process.stdout.write(`${id}: `);
    for (let tries = 0; ;) {
      const r = await api('POST', '/mtl/translate', { id });
      const b = r.body;
      if (b.status === 'done') { console.log(`done${b.title ? ` (${b.title})` : ''}`); break; }
      if (b.status === 'busy') { process.stdout.write('(busy) '); await new Promise(res => setTimeout(res, (b.retryAfter ?? 15) * 1000)); continue; }
      if (!r.ok) {
        if (r.status >= 500 && r.status !== 501 && ++tries <= 2) { process.stdout.write('(retrying) '); await new Promise(res => setTimeout(res, 8000 * tries)); continue; }
        console.log(''); fail(b.error === 'quota' ? `monthly budget reached ($${b.usedUsd} of $${b.capUsd})` : b.error ?? `HTTP ${r.status}`);
      }
      tries = 0;
      process.stdout.write(`${b.done}/${b.total} `);
    }
  }

} else if (cmd === 'eval' || cmd === 'prompt' || cmd === 'compare') {
  const outDir = flag(args, '--out');
  const partsWanted = flag(args, '--parts');
  const partK = +(flag(args, '--part', 0));
  const mock = has(args, '--mock');
  const repliesDir = flag(args, '--replies');
  const file = cmd === 'compare' ? args.shift() : null;
  const arc = +args[0], num = +args[1];
  if (!arc || !num) fail(`usage: ${cmd} ${file ? '<mtl.json> ' : ''}<arc> <chapter>`);
  const dir = outDir ?? path.join(root, '.routine', 'mtl-eval', `a${arc}-c${num}`);
  await fs.mkdir(dir, { recursive: true });
  const cache = path.join(dir, 'cache');
  const { entry, ref, prevTail } = await memo(path.join(cache, 'reference.json'), () => reference(arc, num));
  const env = { ...process.env, ...(mock ? { MTL_PROVIDER: 'mock' } : {}) };
  const cfg = settings(env);

  if (cmd === 'compare') {
    const saved = JSON.parse(await fs.readFile(file, 'utf8'));
    const res = compare(saved.segments ?? saved, ref.segments, { canon });
    await fs.writeFile(path.join(dir, 'report.md'), reportMarkdown(`Arc ${arc} chapter ${num}: ${ref.title}`, res, { reference: entry.id, translation: file }));
    console.log(JSON.stringify(res.metrics, null, 1));
    process.exit(0);
  }

  const jp = await memo(path.join(cache, 'japanese.json'), () => jpChapter(arc, num));
  const src = { title: jp.title, lines: jp.lines };
  const plan = { parts: planParts(src.lines, cfg.partChars) };
  if (cmd === 'prompt') {
    const user = partPrompt({ arc, src, plan, k: partK, done: {}, terms: {}, prevChapterTail: prevTail });
    await fs.writeFile(path.join(dir, 'system.txt'), SYSTEM_PROMPT);
    await fs.writeFile(path.join(dir, `user-p${partK}.txt`), user);
    console.log(`Wrote ${path.relative(root, dir)}/system.txt (${SYSTEM_PROMPT.length} chars) and user-p${partK}.txt (${user.length} chars); ${plan.parts.length} parts.`);
    process.exit(0);
  }

  if (repliesDir) await fs.mkdir(repliesDir, { recursive: true });
  const client = repliesDir ? fileClient(path.resolve(repliesDir)) : makeClient(env);
  const upto = partsWanted ? Math.min(+partsWanted, plan.parts.length) : plan.parts.length;
  console.log(`Arc ${arc} ch. ${num} (episode ${jp.episode}): ${src.lines.length} lines, ${plan.parts.length} parts; translating ${upto} with ${mock ? 'the mock model' : `${cfg.model} (effort ${cfg.effort})`}…`);
  const parts = [], done = {};
  let terms = {};
  for (let k = 0; k < upto; k++) {
    const t0 = Date.now();
    let part;
    try { part = await translatePart({ client, cfg, arc, src, plan, k, done, terms, prevChapterTail: prevTail }); }
    catch (e) {
      if (!e.waiting) throw e;
      console.log(`WAITING part ${k + 1}: request ${path.relative(root, e.request)} → reply ${path.relative(root, e.waiting)}`);
      process.exit(3);
    }
    Object.assign(done, part.lines);
    terms = { ...terms, ...part.terms };
    parts.push(part);
    console.log(`  part ${k + 1}: lines ${plan.parts[k].from + 1}–${plan.parts[k].to}, ${((Date.now() - t0) / 1000).toFixed(0)} s, ${part.usage.calls} call(s), in ${part.usage.input}+${part.usage.cacheRead} cached, out ${part.usage.output}, $${part.usage.usd.toFixed(3)}`);
  }
  const partial = { ...src, lines: src.lines.slice(0, plan.parts[upto - 1].to) };
  const chapter = await assemble({ id: `eval--a${arc}-c${num}`, arc, url: jp.url, host: 'ncode.syosetu.com', jp: { num } }, partial, parts);
  // With --parts, compare against the matching share of the reference only.
  const share = partial.lines.join('').length / src.lines.join('').length;
  let refSegs = ref.segments;
  if (share < 0.999) {
    const total = refSegs.reduce((s, x) => s + x.text.length, 0);
    let acc = 0; const cut = refSegs.findIndex(x => (acc += x.text.length) > total * Math.min(1, share * 1.08));
    refSegs = cut === -1 ? refSegs : refSegs.slice(0, cut + 1);
  }
  const res = compare(chapter.segments, refSegs, { canon });
  await fs.writeFile(path.join(dir, 'mtl.json'), JSON.stringify({ ...chapter, terms }, null, 1));
  await fs.writeFile(path.join(dir, 'metrics.json'), JSON.stringify({ arc, num, model: cfg.model, effort: cfg.effort, partsTranslated: upto, share: +share.toFixed(3), usage: chapter.mtl.usage, metrics: res.metrics }, null, 1));
  await fs.writeFile(path.join(dir, 'report.md'), reportMarkdown(`Arc ${arc} chapter ${num}: ${chapter.title} vs ${ref.title}`, res,
    { reference: entry.id, episode: jp.url, model: cfg.model, effort: cfg.effort, parts: `${upto}/${plan.parts.length}`, costUsd: chapter.mtl.usage.usd, newTerms: terms }));
  const m = res.metrics;
  console.log(`English title: ${chapter.mtl.enTitle}   (reference: ${ref.title})`);
  console.log(`Segments ${m.segments.mtl} vs ${m.segments.ref} · length ratio ${m.lengthRatio} · reference coverage ${m.coverage} · chrF ${m.chrF}`);
  if (m.speakerAgreement) console.log(`Speaker labels on ${m.speakerAgreement.comparedLines} matched speech lines: exact ${m.speakerAgreement.exact}, same voice ${m.speakerAgreement.sameVoice}`);
  console.log(`Names only in the reference: ${m.namesOnlyInRef.slice(0, 12).join(', ') || '-'}`);
  console.log(`Names only in the translation: ${m.namesOnlyInMtl.slice(0, 12).join(', ') || '-'}`);
  console.log(`Style (mtl): ${JSON.stringify(m.style.mtl)}`);
  console.log(`Cost: $${chapter.mtl.usage.usd.toFixed(3)} for ${upto} part(s). Report: ${path.relative(root, dir)}/report.md`);

} else {
  console.log((await fs.readFile(fileURLToPath(import.meta.url), 'utf8')).split('\n').slice(1, 22).join('\n'));
  process.exit(cmd ? 1 : 0);
}
