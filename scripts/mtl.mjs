#!/usr/bin/env node
// Machine-translation tools for the reader (see shared/mtl.js).
//
// On the deployed reader (READER_URL, default https://rezero-reader-aew.pages.dev; the sync code in
// REZERO_SYNC_CODE must belong to the owner, like scripts/reader-api.mjs):
//   status                            chapters that need a machine translation, their state, this month's spend
//   translate <id…>                   translate those chapters on the server; waits until each is done
//   translate --ahead N               the next N untranslated chapters after the account's reading position
//   translate --all [--yes]           every untranslated chapter (asks first unless --yes)
//   translate <id…> --restart         translate those chapters again (like Translate again in the reader)
//   relabel <id…>                     DeepL chapters left without speaker labels (skipped or failed): ask Claude again
//   reassemble <id…>                  rebuild finished chapters from their stored parts (after a fix to assembly)
//   repair <id…> [--model m]          translate again the stretches a service sent back slid against the Japanese
//                                     (Google, Azure, Amazon chapters), then run the name and pronoun check again
//   recheck <id…> | --all [--model m] [--effort e]
//                                     run Claude's name and pronoun check again on finished DeepL chapters
//                                     (default model: the server's MTL_CHECK_MODEL)
//   episodes                          hand the server syosetu's episode list, so a new Japanese episode joins the
//                                     reading list at once (the server sees syosetu hours late or not at all)
//   sources [<id…>]                   hand the server the Japanese text of machine-translation chapters (all by
//                                     default; syosetu turns the server away, this machine can still reach it)
//
// Checking the translator against a chapter a translator has already done, through the deployed server
// (its DEEPL_API_KEY and ANTHROPIC_API_KEY, via POST /api/mtl/eval; results cached in .routine/mtl-eval/):
//   eval <arc> <chapter> [--variant doc|lines|doc-q|doc-qi | --opts '{json}'] [--parts N] [--labels]
//                                     DeepL translation (and Claude's speaker labels with --labels), compared
//                                     with the English: chrF, coverage, names, speaker-label agreement
//   eval … --engine google|azure|aws  the same with another translation service instead of DeepL
//   eval … --check                    with Claude's name and pronoun check on the result
//   eval-set [same flags] [--chapters 4:10,6:40]
//                                     the same over the evaluation set (Arc 3, 4, 7, 8, 9, 10) or the chapters given
//
// Locally with the Claude engine (calls Claude from this process; needs ANTHROPIC_API_KEY, or --mock):
//   eval <arc> <chapter> --claude [--parts N] [--mock] [--out dir]
//                                     translate a chapter a translator has already done (from the Japanese
//                                     original) and compare: speaker labels, names, omissions, style, chrF.
//                                     Writes mtl.json, report.md and metrics.json to .routine/mtl-eval/a<arc>-c<ch>/.
//   compare <mtl.json> <arc> <chapter> re-run the comparison on a saved translation
//   prompt <arc> <chapter> [--part k]  write the exact prompt for one part to .routine/ (for inspection)
//
// Model settings come from the same variables as the server: MTL_MODEL, MTL_EFFORT, MTL_PART_CHARS.
// The sync code is never printed. Evaluation output contains chapter text: it stays in .routine/ (gitignored).

import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { parseIndexPage, parseEpisode, storyEpisodes, episodeUrl, indexPageUrl, NAROU_API, PER_PAGE } from '../shared/syosetu.js';
import { otherPart } from '../shared/mt-others.js';
import { CHECK_SYSTEM, CHECK_SYSTEM_FIX, checkPrompt, parseFixes, applyFixes } from '../shared/checks.js';
import { planParts, translatePart, assemble, assembleLines, makeClient, settings, partPrompt, SYSTEM_PROMPT } from '../shared/mtl.js';
import { deeplPart, DEEPL_INSTRUCTIONS, ENGINE_VERSION, glossaryEntries } from '../shared/deepl.js';
import { LABEL_SYSTEM, labelPrompt, parseLabels, parseCast, pronounInstructions, speechLines } from '../shared/labels.js';
import { classifyBlock, isSeparator } from '../shared/parse.js';
import { PRESET_CAST } from '../public/js/presets.js';
import { STYLE_GUIDE } from '../shared/mtl-guide.js';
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
// /toc?refresh=1: past the 5-minute edge cache, so a chapter just added (mtl.mjs episodes) is there.
const publicJson = async p => { const r = await fetch(BASE + '/api' + p); const j = await r.json(); if (!r.ok || j.error) throw new Error(j.error ?? r.statusText); return j; };

// ---------- the Japanese source ----------
async function jpEpisodes() {
  const eps = await jpIndex();
  return storyEpisodes(eps);
}
// Every syosetu episode ({n, heading, title}), in order. The Narou API's count can lag behind the index
// pages, so the pager's last page counts too.
async function jpIndex() {
  let total;
  try { total = JSON.parse(await getText(NAROU_API)).find(x => x.general_all_no)?.general_all_no; } catch {}
  const first = parseIndexPage(await getText(indexPageUrl(1)));
  const pages = Math.max(total ? Math.ceil(total / PER_PAGE) : 1, first.lastPage);
  const eps = [...first.episodes];
  for (let p = 2; p <= pages; p++) { await new Promise(res => setTimeout(res, 500)); eps.push(...parseIndexPage(await getText(indexPageUrl(p))).episodes); }
  return eps;
}
async function jpChapter(arc, num) {
  const idx = path.join(root, '.routine', 'mtl-eval', 'jp-episodes.json');
  let eps;
  try { const c = JSON.parse(await fs.readFile(idx, 'utf8')); if (Date.now() - c.at < 7 * 864e5) eps = c.eps; } catch {}
  if (!eps) { eps = await jpEpisodes(); await fs.mkdir(path.dirname(idx), { recursive: true }); await fs.writeFile(idx, JSON.stringify({ at: Date.now(), eps })); }
  const ep = eps.find(e => e.info.arc === arc && e.info.num === num) ?? fail(`no Japanese episode for arc ${arc} chapter ${num}`);
  const page = parseEpisode(await getText(episodeUrl(ep.n)));
  return { episode: ep.n, url: episodeUrl(ep.n), title: page.title, lines: page.lines.filter(Boolean) };
}

// ---------- the reference translation ----------
async function reference(arc, num) {
  const toc = await publicJson('/toc?refresh=1');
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

// Speaker label → voice profile, via the preset cast's aliases.
const owner = new Map();
for (const [n, p] of Object.entries(PRESET_CAST.cast)) { owner.set(n, n); for (const a of p.aliases ?? []) owner.set(a, n); }
const canon = l => owner.get(l) ?? l;
// Known character names: the preset cast with its aliases, and the style guide's character index (full names
// and each part), so a label can be told apart from ??? and descriptions ("Young Man").
const KNOWN = new Set(owner.keys());
for (const m of STYLE_GUIDE.matchAll(/^#### (.+)$/gm)) { const n = m[1].replace(/\(.*?\)/g, '').trim(); KNOWN.add(n); for (const p of n.split(' ')) if (/^[A-Z]/.test(p) && p.length > 2) KNOWN.add(p); }
const named = l => l !== '???' && KNOWN.has(canon(l.trim()));

// ---------- evaluation through the reader's server (its DeepL and Anthropic keys) ----------
// DeepL requests go through POST /api/mtl/eval unchanged; Claude requests carry the local LABEL_SYSTEM, so
// prompt changes can be checked before they are deployed. Everything is cached under .routine/mtl-eval/.
const INSTRUCTIONS = [
  'This is a chapter of a Japanese fantasy web novel. Write natural, fluent English prose as a skilled literary translator would.',
  'Narration is third person and past tense, often slipping into the point-of-view character\'s thoughts; keep that.',
  'Keep Japanese name suffixes with a hyphen as fan translations do: -san, -sama, -kun, -chan, -dono.',
  'Translate every sentence completely; do not add, merge or leave out anything.',
];
const VARIANTS = {
  lines: { mode: 'lines' },
  doc: { mode: 'doc' },
  'doc-q': { mode: 'doc', model: 'quality_optimized' },
  'doc-qi': { mode: 'doc', model: 'quality_optimized', instructions: INSTRUCTIONS },
  'doc-qb': { mode: 'doc', model: 'quality_optimized', instructions: DEEPL_INSTRUCTIONS },
};
// The judge for --judge: rates each machine-translated line against the Japanese (a second opinion on
// accuracy that chrF, which only measures overlap with the reference's wording, can't give).
const JUDGE_SYSTEM = `You check a machine translation of a chapter of the Japanese web novel Re:Zero against the Japanese original. For each numbered item you get the Japanese line (JP), the machine translation (MT) and, for reference, how a human fan translation rendered the same passage (REF; it may also cover neighbouring lines, or be missing).

Rate how accurately MT renders JP, using REF only to understand the meaning (different wording, sentence order or style is fine):
0 = accurate: the same meaning, whatever the wording.
1 = minor: the meaning comes through, but it is clumsy or a small nuance is off (tone, a softened or slightly wrong word that doesn't mislead).
2 = major: a reader would be misled: wrong meaning, wrong subject or object (who did what to whom), a wrong name or term, content missing or added, or text left untranslated.

Reply with one line per item, in order: [n] score, and after a 2 one tag from: meaning, who, name, missing, added, untranslated. Nothing else: don't quote, translate or rewrite any text.`;
export const EVAL_SET = [[3, 13], [4, 5], [7, 48], [8, 30], [9, 50], [10, 24], [10, 25], [10, 26]];
const relayFetch = (p, body) => fetch(BASE + '/api/mtl/eval', { method: 'POST', headers: { 'x-sync-code': code(), 'content-type': 'application/json' }, body: JSON.stringify({ deepl: { path: p, body } }) });
const hash = s => crypto.createHash('sha256').update(s).digest('hex').slice(0, 12);
async function cached(file, make) {
  try { return JSON.parse(await fs.readFile(file, 'utf8')); }
  catch { const v = await make(); await fs.writeFile(file, JSON.stringify(v, null, 1)); return v; }
}

// Each translated line with its Japanese and the reference passage it was aligned with, rated by Claude
// (through the server). Returns counts only; the per-line scores are kept in the eval folder.
async function judgeChapter(dir, src, parts, chapter, refSegs, res) {
  const lines = {};
  for (const p of parts) Object.assign(lines, p.lines);
  const lineOf = [];                                   // segment (without breaks) → source line, as assemble builds them
  for (let n = 1; n <= src.lines.length; n++) {
    if (lines[n] == null || isSeparator(src.lines[n - 1])) continue;
    const s = classifyBlock(lines[n]);
    if (s.type === 'break' || !s.text || (s.type === 'narration' && !/[\p{L}\p{N}]/u.test(s.text))) continue;
    lineOf.push(n);
  }
  const B = refSegs.filter(s => s.type !== 'break'), refFor = {};
  for (const p of res.pairs) if (p.a.length && p.b.length) for (const i of p.a) refFor[lineOf[i]] = p.b.map(j => B[j].text).join(' ');
  const items = lineOf.filter(n => !/^[\[]?[―…!?.\sHk]*[\]]?$/.test(lines[n]))
    .map(n => `[${n}]\nJP: ${src.lines[n - 1]}\nMT: ${lines[n]}\nREF: ${refFor[n] ?? '(no match)'}`);
  const user = `${items.join("\n\n")}\n\nRate each of the ${items.length} items.${process.env.JUDGE_SALT ? `\n(Run ${process.env.JUDGE_SALT}.)` : ""}`;
  const got = await cached(path.join(dir, `judge-${hash(JUDGE_SYSTEM + user)}.json`), async () => {
    const r = await api('POST', '/mtl/eval', { claude: { system: JUDGE_SYSTEM, user } });
    if (!r.ok) throw new Error(r.body.error ?? `HTTP ${r.status}`);
    return { text: r.body.text, usage: r.body.usage };
  });
  const scores = {}, tags = {};
  for (const l of got.text.split('\n')) { const m = l.trim().match(/^\[(\d+)\]\s*([012])\b[\s,:;.()\-–—]*([a-z]+)?/i); if (m) { scores[m[1]] = +m[2]; if (m[2] === '2') tags[m[3] ?? '?'] = (tags[m[3] ?? '?'] ?? 0) + 1; } }
  const v = Object.values(scores), major = v.filter(x => x === 2).length, minor = v.filter(x => x === 1).length;
  return { lines: v.length, items: items.length, major, minor, majorRate: +(major / Math.max(1, v.length)).toFixed(3), minorRate: +(minor / Math.max(1, v.length)).toFixed(3), tags, usd: got.usage?.usd ?? 0, scores };
}

async function serverEval(arc, num, { variant = 'doc', opts = null, parts: partsWanted = null, labels: withLabels = false, pronouns: withPronouns = false, labelEffort = null, judge = false, quiet = false, engine = 'deepl', check = false } = {}) {
  const dir = path.join(root, '.routine', 'mtl-eval', `a${arc}-c${num}`);
  await fs.mkdir(dir, { recursive: true });
  const { entry, ref } = await reference(arc, num);
  const src = await cached(path.join(dir, 'src.json'), async () => { const jp = await jpChapter(arc, num); return { title: jp.title, lines: jp.lines, url: jp.url, episode: jp.episode }; });
  let o = opts ?? VARIANTS[variant] ?? fail(`unknown variant ${variant}`);
  // Claude's reading of the Japanese (labels and pronouns) comes first, so the pronouns can go to DeepL.
  let lab = null;
  const want = speechLines(src);
  if (withLabels || withPronouns) {
    const user = labelPrompt({ arc, src, want, known: [] });
    lab = await cached(path.join(dir, `labels-${hash(LABEL_SYSTEM.join('') + user + (labelEffort ?? ''))}.json`), async () => {
      const r = await api('POST', '/mtl/eval', { claude: { system: LABEL_SYSTEM, user, ...(labelEffort ? { effort: labelEffort } : {}) } });
      if (r.ok) return { text: r.body.text, stop: r.body.stop, model: r.body.model, usage: r.body.usage };
      if (r.body.declined) return { declined: true, error: r.body.error, usage: r.body.usage };
      throw new Error(r.body.error ?? `HTTP ${r.status}`);
    });
  }
  const pronouns = withPronouns && lab && !lab.declined ? parseCast(lab.text) : null;
  if (pronouns) o = { ...o, instructions: [...(o.instructions ?? []), ...pronounInstructions(pronouns, 10 - (o.instructions?.length ?? 0))] };
  const plan = { parts: planParts(src.lines, settings({}).partChars) };
  const upto = partsWanted ? Math.min(+partsWanted, plan.parts.length) : plan.parts.length;
  let parts = [], tag;
  if (engine === 'deepl') {
    const st = await api('GET', '/mtl/status');
    if (!st.ok) fail(st.body.error);
    const d = { key: st.body.deepl?.free ? 'relay:fx' : 'relay', fetch: relayFetch, opts: o };
    // Cached per variant, engine version and glossary.
    tag = `${opts ? 'custom' : variant}-${hash(JSON.stringify(o) + ENGINE_VERSION + glossaryEntries())}`;
    for (let k = 0; k < upto; k++) parts.push(await cached(path.join(dir, `deepl-${tag}-p${k}.json`), () => deeplPart({ d, src, plan, k })));
  } else {
    // Google, Azure or Amazon, through the server's keys (shared/mt-others.js).
    tag = engine;
    const translate = async lines => { const r = await api('POST', '/mtl/eval', { mt: { engine, lines } }); if (!r.ok) throw new Error(r.body.error ?? `HTTP ${r.status}`); return r.body.lines; };
    for (let k = 0; k < upto; k++) parts.push(await cached(path.join(dir, `${tag}-p${k}.json`), () => otherPart({ translate, src, plan, k, engine })));
  }
  let labeled = null;
  if (withLabels) labeled = { status: lab.declined ? 'declined' : 'done', labels: lab.declined ? {} : parseLabels(lab.text, want), cast: lab.declined ? [] : parseCast(lab.text), usage: lab.usage, model: lab.model ?? null, want: want.length };
  const partial = { ...src, lines: src.lines.slice(0, plan.parts[upto - 1].to) };
  // --check: Claude's name and pronoun check on the finished lines, as the server runs it (shared/checks.js).
  if (check) {
    const user = checkPrompt({ src: partial, lines: assembleLines(partial, parts, labeled), cast: labeled?.cast ?? [] });
    const sys = check === 'fix' ? CHECK_SYSTEM_FIX : CHECK_SYSTEM;
    const got = await cached(path.join(dir, `check-${hash(sys.join('') + user)}.json`), async () => {
      const r = await api('POST', '/mtl/eval', { claude: { system: sys, user, model: 'claude-sonnet-5-5', effort: 'high' } });
      if (!r.ok) throw new Error(r.body.error ?? `HTTP ${r.status}`);
      return { text: r.body.text, usage: r.body.usage };
    });
    const merged = Object.assign({}, ...parts.map(p => p.lines));
    const { lines: fixed, applied } = applyFixes(merged, parseFixes(got.text) ?? []);
    if (!quiet) console.log(`  check: ${applied} fixes, $${(got.usage?.usd ?? 0).toFixed(3)}`);
    parts = [{ ...parts[0], lines: fixed, usage: parts.reduce((u, p) => ({ ...u, input: u.input + (p.usage?.input ?? 0) }), { ...parts[0].usage, input: 0 }) }];
    tag += check === 'fix' ? '-checkfix' : '-checked';
  }
  const chapter = await assemble({ id: `eval--a${arc}-c${num}`, arc, url: src.url, host: 'ncode.syosetu.com', jp: { num } }, partial, parts, {}, labeled);
  // With --parts, compare against the matching share of the reference only.
  const share = partial.lines.join('').length / src.lines.join('').length;
  let refSegs = ref.segments;
  if (share < 0.999) {
    const total = refSegs.reduce((s, x) => s + x.text.length, 0);
    let acc = 0; const cut = refSegs.findIndex(x => (acc += x.text.length) > total * Math.min(1, share * 1.08));
    refSegs = cut === -1 ? refSegs : refSegs.slice(0, cut + 1);
  }
  const res = compare(chapter.segments, refSegs, { canon, named });
  // How the speech will look in the reader: a leading colon or quote, or quotes that don't pair up, is a bug.
  const malformed = chapter.segments.filter(x => x.type === 'dialogue' && (/^[:：“”"「」『』]/.test(x.text) || (x.text.match(/“/g) ?? []).length !== (x.text.match(/”/g) ?? []).length)).length;
  if (malformed) console.log(`  WARNING: ${malformed} speech lines look malformed (a leading colon or quote, or quotes that don't pair up)`);
  if (parts.some(p => p.glossary === false)) console.log(`  WARNING: a part was translated without the glossary`);
  let verdict = null;
  if (judge) verdict = await judgeChapter(dir, src, parts, chapter, refSegs, res);
  const out = `${tag}${upto < plan.parts.length ? `-p${upto}` : ''}${withLabels ? '-labels' : ''}`;
  if (pronouns && !quiet) console.log(`  cast: ${pronouns.length} characters, ${pronouns.filter(c => c.jp).length} with a Japanese name`);
  await fs.writeFile(path.join(dir, `mtl-${out}.json`), JSON.stringify(chapter, null, 1));
  await fs.writeFile(path.join(dir, `report-${out}.md`), reportMarkdown(`Arc ${arc} chapter ${num} (DeepL ${tag}) vs ${ref.title}`, res, { reference: entry.id, episode: src.url, parts: `${upto}/${plan.parts.length}`, deepl: o }));
  const m = res.metrics;
  const row = { arc, num, parts: `${upto}/${plan.parts.length}`, chars: parts.reduce((s, p) => s + (p.usage?.input ?? 0), 0), chrF: m.chrF, coverage: m.coverage, lengthRatio: m.lengthRatio,
    modelType: parts.map(p => p.modelType).find(Boolean) ?? null, malformed, labels: m.speakerAgreement, labelUsd: labeled?.usage?.usd ?? 0, labeledLines: labeled ? `${Object.keys(labeled.labels).length}/${labeled.want}` : null, judge: verdict };
  await fs.writeFile(path.join(dir, `metrics-${out}.json`), JSON.stringify({ ...row, metrics: m }, null, 1));
  if (!quiet) {
    console.log(`Arc ${arc} ch. ${num}: ${row.parts} parts, ${row.chars} DeepL chars${row.modelType ? ` (${row.modelType})` : ''} · chrF ${m.chrF} · coverage ${m.coverage} · length ${m.lengthRatio}`);
    if (verdict) console.log(`  judge: ${verdict.lines} lines · major ${verdict.major} (${verdict.majorRate}) · minor ${verdict.minor} (${verdict.minorRate}) · ${JSON.stringify(verdict.tags)}`);
    if (m.speakerAgreement) console.log(`  speaker labels on ${m.speakerAgreement.comparedLines} matched speech lines: exact ${m.speakerAgreement.exact}, same voice ${m.speakerAgreement.sameVoice}, loose ${m.speakerAgreement.loose}${labeled ? ` (labelled ${row.labeledLines}, $${(row.labelUsd ?? 0).toFixed(3)})` : ''}`);
    if (labeled && m.speakerConfusion.length) console.log(`  confusions (reference → ours): ${m.speakerConfusion.slice(0, 8).join(', ')}`);
    console.log(`  names only in the reference: ${m.namesOnlyInRef.slice(0, 10).join(', ') || '-'}`);
    console.log(`  report: ${path.relative(root, path.join(dir, `report-${out}.md`))}`);
  }
  return row;
}

const [cmd, ...args] = process.argv.slice(2);

if (cmd === 'status') {
  const toc = await publicJson('/toc?refresh=1');
  const st = await api('GET', '/mtl/status');
  if (!st.ok) fail(st.body.error);
  const rows = new Map(st.body.chapters.map(c => [c.id, c]));
  const mtl = toc.chapters.filter(c => c.kind === 'mtl');
  console.log(`${mtl.length} chapters have no English translation. Engine ${st.body.engine === 'deepl' ? `DeepL, ${st.body.labels ? `speaker labels by ${st.body.labelModel}` : 'no speaker labels'}` : `${st.body.model} (effort ${st.body.effort})`}; ${st.body.configured ? 'server is set up' : `server has NO ${st.body.engine === 'deepl' ? 'DEEPL_API_KEY' : 'ANTHROPIC_API_KEY'}`}.`);
  console.log(`This month (${st.body.month}): $${st.body.usage.usd.toFixed(2)} of $${st.body.capUsd}, ${st.body.usage.calls} model calls.`);
  for (const c of mtl) {
    const r = rows.get(c.id);
    console.log(`  ${c.id.padEnd(30)} ${(r?.status ?? 'new').padEnd(8)} ${r?.parts ? `${r.done}/${r.parts}`.padEnd(6) : ''.padEnd(6)} ${r?.cost ? `$${r.cost.toFixed(2)}`.padEnd(7) : ''.padEnd(7)} ${c.title}${r?.error ? `  (${r.error})` : ''}`);
  }

} else if (cmd === 'episodes') {
  const eps = await jpIndex();
  const before = new Set((await publicJson('/toc?refresh=1')).chapters.filter(c => c.kind === 'mtl').map(c => c.id));
  const r = await api('POST', '/mtl/episodes', { episodes: eps });
  if (!r.ok) fail(r.body.error ?? `HTTP ${r.status}`);
  const added = (await publicJson('/toc?refresh=1')).chapters.filter(c => c.kind === 'mtl' && !before.has(c.id));
  console.log(`${r.body.episodes} episodes handed over (${r.body.added} the server didn't have).${added.length ? ' New in the reading list:' : ' No new chapters in the reading list.'}`);
  for (const c of added) console.log(`  ${c.id.padEnd(30)} ${c.jp?.title ?? c.title}`);

} else if (cmd === 'sources') {
  const toc = await publicJson('/toc?refresh=1');
  const ids = args.length ? args : toc.chapters.filter(c => c.kind === 'mtl').map(c => c.id);
  for (const id of ids) {
    const c = toc.chapters.find(x => x.id === id && x.kind === 'mtl') ?? fail(`${id} is not a machine-translation chapter`);
    try {
      const jp = parseEpisode(await getText(c.url));
      const up = await api('POST', '/mtl/source', { id, title: jp.title, lines: jp.lines });
      console.log(`${id}: ${up.ok ? 'stored' : up.body.error ?? `HTTP ${up.status}`}`);
    } catch (e) { console.log(`${id}: ${e.message}`); }
    await new Promise(res => setTimeout(res, 1000));                       // one page a second
  }

} else if (cmd === 'reassemble') {
  if (!args.length) fail('usage: reassemble <id…>');
  for (const id of args) {
    const r = await api('POST', '/mtl/translate', { id, reassemble: true });
    console.log(`${id}: ${r.ok ? `rebuilt (${r.body.title})` : `${r.body.error ?? `HTTP ${r.status}`}`}`);
  }

} else if (cmd === 'repair') {
  // Chapters whose translation service sent lines back slid against the Japanese: only those stretches are
  // translated again (by the same service while it has free characters), then names and pronouns are checked again.
  const model = flag(args, '--model');
  if (!args.length) fail('usage: repair <id…> [--model m]');
  for (const id of args) {
    const r = await api('POST', '/mtl/translate', { id, repair: true, ...(model ? { checkModel: model } : {}) });
    const p = r.body.repaired, c = r.body.check;
    console.log(`${id}: ${!r.ok ? r.body.error ?? `HTTP ${r.status}` : !p?.chunks ? 'nothing slid' : `${p.lines} lines translated again (${p.chars} characters), check ${c?.status}${c?.status === 'done' ? `, ${c.fixes} fixes` : ''}`}`);
  }

} else if (cmd === 'recheck') {
  const model = flag(args, '--model'), effort = flag(args, '--effort'), all = has(args, '--all');
  const ids = all ? (await api('GET', '/mtl/status')).body.chapters.filter(c => c.status === 'done').map(c => c.id) : args;
  if (!ids.length) fail('usage: recheck <id…> | --all [--model claude-haiku-5-5]');
  for (const id of ids) {
    const r = await api('POST', '/mtl/translate', { id, recheck: true, ...(model ? { checkModel: model } : {}), ...(effort ? { checkEffort: effort } : {}) });
    const c = r.body.check;
    console.log(`${id}: ${r.ok ? `${c.status}${c.status === 'done' ? `, ${c.fixes} fixes` : ''} (${c.model ?? '-'})${c.reason ? ` ${c.reason}` : ''}` : r.body.error ?? `HTTP ${r.status}`}`);
  }

} else if (cmd === 'translate' || cmd === 'relabel') {
  const relabel = cmd === 'relabel';
  const ahead = !relabel && flag(args, '--ahead'), all = !relabel && has(args, '--all'), yes = has(args, '--yes'), restart = !relabel && has(args, '--restart');
  const toc = await publicJson('/toc?refresh=1');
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
    if (all && !yes) { console.log(`${ids.length} chapters to translate (${st.body.engine === 'deepl' ? 'DeepL characters, plus roughly $0.10–0.25 each for speaker labels' : 'roughly $0.3–0.6 each'}). Re-run with --yes to start.`); process.exit(0); }
  }
  if (!ids.length) { console.log('Nothing to translate.'); process.exit(0); }
  for (const id of ids) {
    if (!toc.chapters.some(c => c.id === id && c.kind === 'mtl')) fail(`${id} is not a machine-translation chapter`);
    process.stdout.write(`${id}: `);
    let uploaded = false, again = restart;
    for (let tries = 0; ;) {
      const r = await api('POST', '/mtl/translate', { id, ...(relabel ? { relabel: true } : {}), ...(again ? { restart: true } : {}) });
      if (r.body.status !== 'busy') again = false;
      const b = r.body;
      if (b.status === 'done') { console.log(`done${b.title ? ` (${b.title})` : ''}${b.labels ? `, speaker labels ${b.labels.status}${b.labels.reason ? `: ${b.labels.reason}` : ''}` : ''}${b.error ? ` (${b.error})` : ''}`); break; }
      if (b.status === 'busy') { process.stdout.write('(busy) '); await new Promise(res => setTimeout(res, (b.retryAfter ?? 15) * 1000)); continue; }
      if (!r.ok && b.code === 'source-blocked' && !uploaded) {
        // syosetu turned the server away: fetch the Japanese page from here and hand it over.
        const jp = parseEpisode(await getText(toc.chapters.find(c => c.id === id).url));
        const up = await api('POST', '/mtl/source', { id, title: jp.title, lines: jp.lines });
        if (!up.ok) { console.log(''); fail(up.body.error ?? `HTTP ${up.status}`); }
        uploaded = true; process.stdout.write('(source sent) '); continue;
      }
      if (!r.ok) {
        if (r.status >= 500 && r.status !== 501 && ++tries <= 2) { process.stdout.write('(retrying) '); await new Promise(res => setTimeout(res, 8000 * tries)); continue; }
        console.log(''); fail(b.error === 'quota' ? `monthly budget reached ($${b.usedUsd} of $${b.capUsd})` : b.error ?? `HTTP ${r.status}`);
      }
      tries = 0;
      process.stdout.write(`${b.done}/${b.total} `);
    }
  }

} else if (cmd === 'eval-set' || (cmd === 'eval' && !args.includes('--claude'))) {
  const engine = flag(args, '--engine', 'deepl'), checkFix = has(args, '--check-fix'), check = has(args, '--check') ? true : checkFix ? 'fix' : false;
  const opts = flag(args, '--opts'), variant = flag(args, '--variant', 'doc'), parts = flag(args, '--parts'), labels = has(args, '--labels'), judge = has(args, '--judge'), pronouns = has(args, '--pronouns'), labelEffort = flag(args, '--label-effort'), chapters = flag(args, '--chapters');
  const o = { variant, opts: opts ? JSON.parse(opts) : null, parts, labels, judge, pronouns, labelEffort, engine, check };
  if (cmd === 'eval') { const arc = +args[0], num = +args[1]; if (!arc || !num) fail('usage: eval <arc> <chapter> [flags]'); await serverEval(arc, num, o); process.exit(0); }
  const rows = [];
  // --chapters 4:10,6:40 runs those instead of the evaluation set (e.g. chapters kept out of the tuning).
  const set = chapters ? chapters.split(',').map(x => x.split(':').map(Number)) : EVAL_SET;
  for (const [arc, num] of set) {
    try { rows.push(await serverEval(arc, num, { ...o, quiet: true })); }
    catch (e) { console.log(`Arc ${arc} ch. ${num}: ${e.message}`); continue; }
    const r = rows.at(-1);
    console.log(`a${arc}-c${num}`.padEnd(9), `chrF ${r.chrF}`.padEnd(11), `cov ${r.coverage}`.padEnd(11), `len ${r.lengthRatio}`.padEnd(10), `${r.chars} ch`.padEnd(9),
      r.judge ? `major ${r.judge.majorRate} minor ${r.judge.minorRate}`.padEnd(26) : '', r.labels ? `labels ${r.labels.exact}/${r.labels.sameVoice}/${r.labels.loose} of ${r.labels.comparedLines}` : '');
  }
  const avg = k => +(rows.reduce((s, r) => s + r[k], 0) / Math.max(1, rows.length)).toFixed(3);
  const lab = rows.filter(r => r.labels), n = lab.reduce((s, r) => s + r.labels.comparedLines, 0);
  const wavg = k => n ? +(lab.reduce((s, r) => s + r.labels[k] * r.labels.comparedLines, 0) / n).toFixed(3) : null;
  const J = rows.filter(r => r.judge), jl = J.reduce((s, r) => s + r.judge.lines, 0);
  const jt = {}; for (const r of J) for (const [k, v] of Object.entries(r.judge.tags)) jt[k] = (jt[k] ?? 0) + v;
  console.log(`mean: chrF ${avg('chrF')} · coverage ${avg('coverage')} · length ${avg('lengthRatio')} · DeepL chars ${rows.reduce((s, r) => s + r.chars, 0)}${n ? ` · labels exact ${wavg('exact')}, same voice ${wavg('sameVoice')}, loose ${wavg('loose')} over ${n} lines` : ''}`);
  if (n) console.log(`label disagreements: wrong character ${wavg('wrongCharacter')} · reveal timing ${wavg('revealTiming')} · unnamed wording ${wavg('unnamedWording')}`);
  if (jl) console.log(`judge over ${jl} lines: major ${(J.reduce((s, r) => s + r.judge.major, 0) / jl).toFixed(3)}, minor ${(J.reduce((s, r) => s + r.judge.minor, 0) / jl).toFixed(3)} · ${JSON.stringify(jt)} · $${J.reduce((s, r) => s + r.judge.usd, 0).toFixed(2)}`);
  process.exit(0);

} else if (cmd === 'eval' || cmd === 'prompt' || cmd === 'compare') {
  has(args, '--claude');
  const outDir = flag(args, '--out');
  const partsWanted = flag(args, '--parts');
  const partK = +(flag(args, '--part', 0));
  const mock = has(args, '--mock');
  const file = cmd === 'compare' ? args.shift() : null;
  const arc = +args[0], num = +args[1];
  if (!arc || !num) fail(`usage: ${cmd} ${file ? '<mtl.json> ' : ''}<arc> <chapter>`);
  const dir = outDir ?? path.join(root, '.routine', 'mtl-eval', `a${arc}-c${num}`);
  await fs.mkdir(dir, { recursive: true });
  const { entry, ref, prevTail } = await reference(arc, num);
  const env = { ...process.env, ...(mock ? { MTL_PROVIDER: 'mock' } : {}) };
  const cfg = settings(env);

  if (cmd === 'compare') {
    const saved = JSON.parse(await fs.readFile(file, 'utf8'));
    const res = compare(saved.segments ?? saved, ref.segments, { canon });
    await fs.writeFile(path.join(dir, 'report.md'), reportMarkdown(`Arc ${arc} chapter ${num}: ${ref.title}`, res, { reference: entry.id, translation: file }));
    console.log(JSON.stringify(res.metrics, null, 1));
    process.exit(0);
  }

  const jp = await jpChapter(arc, num);
  const src = { title: jp.title, lines: jp.lines };
  const plan = { parts: planParts(src.lines, cfg.partChars) };
  if (cmd === 'prompt') {
    const user = partPrompt({ arc, src, plan, k: partK, done: {}, terms: {}, prevChapterTail: prevTail });
    await fs.writeFile(path.join(dir, 'system.txt'), SYSTEM_PROMPT.join('\n'));
    await fs.writeFile(path.join(dir, `user-p${partK}.txt`), user);
    console.log(`Wrote ${path.relative(root, dir)}/system.txt (${SYSTEM_PROMPT.join('').length} chars) and user-p${partK}.txt (${user.length} chars); ${plan.parts.length} parts.`);
    process.exit(0);
  }

  const client = makeClient(env);
  const upto = partsWanted ? Math.min(+partsWanted, plan.parts.length) : plan.parts.length;
  console.log(`Arc ${arc} ch. ${num} (episode ${jp.episode}): ${src.lines.length} lines, ${plan.parts.length} parts; translating ${upto} with ${mock ? 'the mock model' : `${cfg.model} (effort ${cfg.effort})`}…`);
  const parts = [], done = {};
  let terms = {};
  for (let k = 0; k < upto; k++) {
    const t0 = Date.now();
    let part;
    try { part = await translatePart({ client, cfg, arc, src, plan, k, done, terms, prevChapterTail: prevTail }); }
    catch (e) { if (e.declined) fail(e.message); throw e; }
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
