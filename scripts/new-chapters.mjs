#!/usr/bin/env node
// New chapters since a given time, for the morning check (a scheduled Claude Code task):
//   - Witch Cult Translations posts (WordPress REST API, by publication time)
//   - Japanese web novel episodes on syosetu n2267be (last index page, by publication time, JST)
// Japanese episodes the reading list carries as machine-translation chapters are matched to their
// mtl--… ids. Prints titles and links only, never chapter text.
//
//   node scripts/new-chapters.mjs [--hours 24]               report what appeared in the last N hours
//   node scripts/new-chapters.mjs [--hours 24] --translate   also translate the new MTL chapters on the
//                                                            server (scripts/mtl.mjs translate; needs
//                                                            REZERO_SYNC_CODE and `npm install`)
//                                                            (with REZERO_SYNC_CODE set, a main-story episode the
//                                                            reading list lacks makes it hand the server the
//                                                            episode list first: scripts/mtl.mjs episodes)
//   node scripts/new-chapters.mjs --json                     the same report as JSON
//
// Exit code 0 either way; the first line says whether anything is new.

import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { NAROU_API, PER_PAGE, indexPageUrl, episodeUrl, episodeInfo } from '../shared/syosetu.js';
import { decodeEntities } from '../shared/parse.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
if ((process.env.HTTPS_PROXY || process.env.https_proxy) && !process.env.NODE_USE_ENV_PROXY) {
  try { const { EnvHttpProxyAgent, setGlobalDispatcher } = await import('undici'); setGlobalDispatcher(new EnvHttpProxyAgent()); } catch { /* direct */ }
}
const BASE = (process.env.READER_URL || 'https://rezero-reader-aew.pages.dev').replace(/\/+$/, '');
const UA = 'ReZeroPersonalReader/0.1 (personal TTS reader; caches aggressively)';
const args = process.argv.slice(2);
const k = args.indexOf('--hours');
const hours = k === -1 ? 24 : +args[k + 1];
const since = Date.now() - hours * 3600e3;
const asJson = args.includes('--json'), translate = args.includes('--translate');

async function get(url, as = 'text') {
  for (let t = 0; ; t++) {
    try { const r = await fetch(url, { headers: { 'user-agent': UA } }); if (!r.ok) throw new Error(`${r.status} for ${url}`); return await r[as](); }
    catch (e) { if (t >= 2) throw e; await new Promise(res => setTimeout(res, 2000 * (t + 1))); }
  }
}

const errors = [];

// Witch Cult: every post published since then (chapters and side stories alike).
let wct = [];
try {
  const posts = await get(`https://witchculttranslation.com/wp-json/wp/v2/posts?after=${new Date(since).toISOString().slice(0, 19)}&per_page=50&_fields=date_gmt,link,title`, 'json');
  wct = posts.map(p => ({ title: decodeEntities(p.title.rendered), url: p.link, published: p.date_gmt + 'Z', chapter: /\bArc \d+/i.test(decodeEntities(p.title.rendered)) }))
    .filter(p => Date.parse(p.published) >= since);
} catch (e) { errors.push(`Witch Cult: ${e.message}`); }

// syosetu: the last index page holds the newest episodes; dates there are JST.
let jp = [];
try {
  const total = (await get(NAROU_API, 'json')).find(x => x.general_all_no)?.general_all_no;
  const html = await get(indexPageUrl(Math.max(1, Math.ceil(total / PER_PAGE))));
  const re = /<a href="\/n2267be\/(\d+)\/" class="p-eplist__subtitle">([\s\S]*?)<\/a>\s*<div class="p-eplist__update">\s*(\d{4})\/(\d\d)\/(\d\d) (\d\d):(\d\d)/g;
  for (const m of html.matchAll(re)) {
    const published = Date.UTC(+m[3], +m[4] - 1, +m[5], +m[6] - 9, +m[7]);
    if (published < since) continue;
    const title = decodeEntities(m[2].replace(/<[^>]+>/g, '')).trim();
    jp.push({ episode: +m[1], title, url: episodeUrl(+m[1]), published: new Date(published).toISOString(), mainStory: !!episodeInfo(title) });
  }
} catch (e) { errors.push(`syosetu: ${e.message}`); }

// Match the Japanese episodes to the reading list (mtl--… when no English translation covers them).
async function match(fresh) {
  try {
    const toc = await get(BASE + '/api/toc' + (fresh ? '?refresh=1' : ''), 'json');   // refresh: past the 5-minute edge cache
    for (const e of jp) {
      const c = toc.chapters.find(x => x.jp?.episode === e.episode);
      e.readerId = c?.id ?? null;
      e.englishTitle = c?.title ?? null;
      e.mtl = c?.kind === 'mtl';
    }
  } catch (e) { errors.push(`reading list: ${e.message}`); }
}
if (jp.length) {
  await match();
  // The server sees syosetu hours late (or not at all): hand it the episode list from here, then match again.
  if (jp.some(e => e.mainStory && !e.readerId) && process.env.REZERO_SYNC_CODE) {
    const r = spawnSync(process.execPath, [path.join(root, 'scripts', 'mtl.mjs'), 'episodes'], { encoding: 'utf8' });
    if (r.status) errors.push(`handing the server the episode list: ${(r.stderr || r.stdout).trim().split('\n').at(-1)}`);
    else await match(true);
  }
}

const toTranslate = jp.filter(e => e.mtl).map(e => e.readerId);
const nothing = !wct.length && !jp.length;
if (asJson && !translate) { console.log(JSON.stringify({ hours, wct, jp, errors }, null, 2)); process.exit(0); }

console.log(nothing ? `Nothing new in the last ${hours} hours.` : `New in the last ${hours} hours: ${wct.length} Witch Cult post(s), ${jp.length} Japanese episode(s).`);
for (const p of wct) console.log(`  WCT  ${p.published.slice(0, 16).replace('T', ' ')} UTC  ${p.title}${p.chapter ? '' : '  (not a chapter)'}\n       ${p.url}`);
for (const e of jp) console.log(`  JP   ${e.published.slice(0, 16).replace('T', ' ')} UTC  ${e.title}${e.mainStory ? '' : '  (side story, not in the reading list)'}${e.readerId ? `  → ${e.readerId}${e.mtl ? ' (machine translation)' : ''}` : e.mainStory ? '  (no machine-translation entry: English exists, or the list hasn\'t picked it up yet)' : ''}\n       ${e.url}`);
for (const e of errors) console.log(`  ERROR ${e}`);

if (translate) {
  if (!toTranslate.length) console.log('No new chapters to translate.');
  else {
    console.log(`Translating ${toTranslate.join(', ')}:`);
    const r = spawnSync(process.execPath, [path.join(root, 'scripts', 'mtl.mjs'), 'translate', ...toTranslate], { stdio: 'inherit' });
    if (r.status) console.log(`Translation stopped (exit ${r.status}).`);
  }
}
