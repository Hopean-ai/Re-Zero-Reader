#!/usr/bin/env node
// What would a parser change change? Re-parses every chapter offline with a base revision's parser and with the
// working tree's, and reports the differences as counts (no chapter text is printed).
//
//   node scripts/parse-check.mjs pull           copy the server's kept chapter pages (R2 pages/) into .routine/pages/
//                                               through the Cloudflare API (CLOUDFLARE_API_TOKEN + CLOUDFLARE_ACCOUNT_ID)
//   node scripts/parse-check.mjs [--base REF]   compare the parse at REF (default HEAD) with the working tree
//   node scripts/parse-check.mjs clear          after deploying the change: delete the changed chapters' cached
//                                               parses (KV ch:v<PARSER_VERSION>:<id>), so readers get the new parse
//
// Pages not kept yet are downloaded once from the translator's site and kept in .routine/pages/ (gitignored: chapter
// text). The reading list comes from .routine/speakers/toc.json (scripts/speakers.mjs) or the deployed reader.
// Every chapter must keep exactly the same letters (speaker labels included): a parser change may move text between
// a label and its line, never lose or invent it. Only a repeated speaker name (a line picked up again after another
// speaker cut in) may add letters; those chapters are listed separately. Changed chapter ids go to .routine/parse-check.json, for clearing
// their cached parses after the change is deployed.

import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
if (process.env.HTTPS_PROXY || process.env.https_proxy) {
  try { const { EnvHttpProxyAgent, setGlobalDispatcher } = await import('undici'); setGlobalDispatcher(new EnvHttpProxyAgent()); } catch { /* direct */ }
}
const PAGES = path.join(root, '.routine/pages');
const BASE = (process.env.READER_URL || 'https://rezero-reader-aew.pages.dev').replace(/\/+$/, '');
const fail = msg => { console.error('ERROR: ' + msg); process.exit(1); };
const flag = (args, name, def) => { const k = args.indexOf(name); if (k === -1) return def; const v = args[k + 1]; args.splice(k, 2); return v; };

async function pull() {
  const acct = process.env.CLOUDFLARE_ACCOUNT_ID || fail('CLOUDFLARE_ACCOUNT_ID is not set.');
  const api = `https://api.cloudflare.com/client/v4/accounts/${acct}/r2/buckets/rezero-audio/objects`;
  const headers = process.env.CLOUDFLARE_API_TOKEN ? { authorization: `Bearer ${process.env.CLOUDFLARE_API_TOKEN}` } : {};
  const keys = [];
  let cursor = '';
  do {
    const r = await (await fetch(`${api}?prefix=pages/&per_page=1000${cursor ? '&cursor=' + cursor : ''}`, { headers })).json();
    if (!r.success) fail(`listing pages: ${JSON.stringify(r.errors)}`);
    keys.push(...r.result.map(o => o.key));
    cursor = r.result_info?.is_truncated ? r.result_info.cursor : '';
  } while (cursor);
  await fs.mkdir(PAGES, { recursive: true });
  let next = 0, got = 0;
  await Promise.all(Array.from({ length: 6 }, async () => {
    while (next < keys.length) {
      const k = keys[next++], out = path.join(PAGES, path.basename(k));
      const r = await fetch(`${api}/${k.split('/').map(encodeURIComponent).join('/')}`, { headers });
      if (r.ok) { await fs.writeFile(out, Buffer.from(await r.arrayBuffer())); got++; }
    }
  }));
  console.log(`Copied ${got} of ${keys.length} kept pages to .routine/pages/.`);
}

// The parser at a git revision, from a copy of its shared/ and public/js/ (api.js imports text.js from there).
// Older revisions don't export buildChapter, so the copy does.
async function parserAt(ref) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'parse-'));
  const tar = execFileSync('git', ['archive', ref, 'shared', 'public/js'], { cwd: root, maxBuffer: 1 << 28 });
  execFileSync('tar', ['-x', '-C', dir], { input: tar });
  await fs.symlink(path.join(root, 'node_modules'), path.join(dir, 'node_modules'));
  const api = path.join(dir, 'shared/api.js');
  await fs.writeFile(api, (await fs.readFile(api, 'utf8')).replace(/^async function buildChapter/m, 'export async function buildChapter'));
  return (await import(pathToFileURL(api).href)).buildChapter;
}

// Kept pages count as current (nothing is downloaded again); missing ones are downloaded and kept.
const env = {
  AUDIO: {
    async get(k) {
      try { const v = JSON.parse(await fs.readFile(path.join(PAGES, path.basename(k)), 'utf8')); v.fetchedAt = new Date().toISOString(); const s = JSON.stringify(v); return { text: async () => s }; }
      catch { return null; }
    },
    async put(k, v) { await fs.mkdir(PAGES, { recursive: true }); await fs.writeFile(path.join(PAGES, path.basename(k)), typeof v === 'string' ? v : JSON.stringify(v)); },
  },
  ASSETS: { async fetch(req) { try { return new Response(await fs.readFile(path.join(root, 'public', new URL(req.url).pathname))); } catch { return new Response('', { status: 404 }); } } },
};
const letters = segs => segs.map(s => (s.speaker ?? '') + s.text).join('').replace(/[^\p{L}\p{N}]/gu, '');
// A line cut into by another speaker and picked up again repeats its speaker's name: letters added, but no text. Same
// letters once every speaker name is taken out means only names were repeated (reported, not a failure).
const namesOnly = (a, b) => {
  const names = [...new Set([...a, ...b].map(s => (s.speaker ?? '').replace(/[^\p{L}\p{N}]/gu, '')))].filter(Boolean).sort((x, y) => y.length - x.length);
  const strip = segs => names.reduce((t, n) => t.split(n).join(''), letters(segs));
  return strip(a) === strip(b);
};
const speakers = segs => { const m = {}; for (const s of segs) { const k = s.type === 'dialogue' ? s.speaker ?? '(unlabeled)' : `(${s.type})`; m[k] = (m[k] ?? 0) + 1; } return m; };

async function check(ref) {
  let toc;
  try { toc = JSON.parse(await fs.readFile(path.join(root, '.routine/speakers/toc.json'), 'utf8')); }
  catch { toc = await (await fetch(BASE + '/api/toc')).json(); }
  const before = await parserAt(ref);
  const now = (await import(pathToFileURL(path.join(root, 'shared/api.js')).href)).buildChapter;
  const entries = toc.chapters.filter(c => c.kind !== 'mtl');
  const changed = [], delta = {}, lost = [], repeated = [], failed = [];
  let done = 0;
  for (const entry of entries) {
    let a, b;
    try { a = await before(entry, env, 'http://local'); b = await now(entry, env, 'http://local'); }
    catch (e) { failed.push(`${entry.id}: ${e.message}`); continue; }
    if (++done % 50 === 0) process.stdout.write(`  ${done}/${entries.length}\r`);
    const strip = segs => JSON.stringify(segs.map(({ i, ...s }) => s));
    if (strip(a.segments) === strip(b.segments)) continue;
    if (letters(a.segments) !== letters(b.segments)) (namesOnly(a.segments, b.segments) ? repeated : lost).push(entry.id);
    const sa = speakers(a.segments), sb = speakers(b.segments);
    for (const k of new Set([...Object.keys(sa), ...Object.keys(sb)])) { const d = (sb[k] ?? 0) - (sa[k] ?? 0); if (d) delta[k] = (delta[k] ?? 0) + d; }
    // Lines that differ, matched as a multiset so a merged line doesn't count everything after it.
    const left = new Map();
    for (const s of a.segments) { const k = strip([s]); left.set(k, (left.get(k) ?? 0) + 1); }
    let lines = 0;
    for (const s of b.segments) { const k = strip([s]); if (left.get(k)) left.set(k, left.get(k) - 1); else lines++; }
    changed.push({ id: entry.id, segments: b.segments.length - a.segments.length, lines });
  }
  console.log(`\nRe-parsed ${done} chapters (${failed.length} failed). Changed: ${changed.length}.`);
  if (failed.length) console.log('  failed: ' + failed.join('\n          '));
  console.log('Line counts per speaker, after − before:');
  for (const [k, d] of Object.entries(delta).sort((x, y) => Math.abs(y[1]) - Math.abs(x[1]))) console.log(`  ${d > 0 ? '+' : ''}${d}\t${JSON.stringify(k)}`);
  console.log(`Chapters whose letters differ (text lost or invented): ${lost.length ? lost.join(', ') : 'none'}`);
  if (repeated.length) console.log(`Chapters that only repeat speaker names (a line picked up again after another cut in): ${repeated.join(', ')}`);
  console.log('Changed chapters:\n  ' + changed.map(c => `${c.id}: ${c.lines} line${c.lines === 1 ? '' : 's'}${c.segments ? ` (${c.segments > 0 ? '+' : ''}${c.segments} segments)` : ''}`).join('\n  '));
  await fs.writeFile(path.join(root, '.routine/parse-check.json'), JSON.stringify({ ref, changed: changed.map(c => c.id) }, null, 1));
  if (lost.length) process.exitCode = 1;
}

// Instead of bumping PARSER_VERSION, which would re-parse all ~730 chapters, only the changed ones are cleared.
async function clear() {
  const { changed = [] } = JSON.parse(await fs.readFile(path.join(root, '.routine/parse-check.json'), 'utf8').catch(() => fail('run the check first')));
  const toml = await fs.readFile(path.join(root, 'wrangler.toml'), 'utf8');
  const ns = toml.match(/binding = "CACHE"\s*\nid = "([0-9a-f]+)"/)?.[1] || fail('no CACHE namespace id in wrangler.toml');
  const v = toml.match(/PARSER_VERSION = "(\w+)"/)?.[1] || fail('no PARSER_VERSION in wrangler.toml');
  const acct = process.env.CLOUDFLARE_ACCOUNT_ID || fail('CLOUDFLARE_ACCOUNT_ID is not set.');
  const headers = { 'content-type': 'application/json', ...(process.env.CLOUDFLARE_API_TOKEN ? { authorization: `Bearer ${process.env.CLOUDFLARE_API_TOKEN}` } : {}) };
  const r = await (await fetch(`https://api.cloudflare.com/client/v4/accounts/${acct}/storage/kv/namespaces/${ns}/bulk/delete`, { method: 'POST', headers, body: JSON.stringify(changed.map(id => `ch:v${v}:${id}`)) })).json();
  if (!r.success) fail(`KV delete: ${JSON.stringify(r.errors)}`);
  console.log(`Cleared ${changed.length} cached chapter parses; each is parsed again (from its kept page) when next opened.`);
}

const [cmd, ...args] = process.argv.slice(2);
if (cmd === 'pull') await pull();
else if (cmd === 'clear') await clear();
else if (!cmd || cmd.startsWith('--')) await check(flag(process.argv.slice(2), '--base', 'HEAD'));
else { console.log((await fs.readFile(fileURLToPath(import.meta.url), 'utf8')).split('\n').slice(1, 14).join('\n')); process.exit(1); }
