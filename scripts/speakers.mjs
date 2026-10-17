#!/usr/bin/env node
// Pre-gathers the data behind the speaker casting page (public/casting.html): every speaker label in every
// chapter of the reading list, how much each one says per chapter, and a few of their lines.
//
// Reads the deployed reader's own API (READER_URL, default https://rezero-reader-aew.pages.dev) with the sync
// code in REZERO_SYNC_CODE (machine-translated chapters are owner-only), so labels are exactly what the reader
// sees. Chapters are kept in .routine/speakers/chapters/ (gitignored: chapter text) so a rerun only downloads
// new ones. The result is stored next to the generated audio in R2 (speakers/<version>/…) and served by
// /api/speakers (shared/speakers.js) to the owner only; nothing with chapter text goes into the repository.
//
//   node scripts/speakers.mjs                 gather + build + upload (the usual run)
//   node scripts/speakers.mjs gather [--refresh]   download chapters not kept yet (--refresh: all of them)
//   node scripts/speakers.mjs build           write the index and line shards to .routine/speakers/out/
//   node scripts/speakers.mjs upload [--r2]   upload them through the app (owner-only PUT /api/speakers/data),
//                                             or with --r2 straight to the bucket through the Cloudflare API
//                                             (CLOUDFLARE_API_TOKEN + CLOUDFLARE_ACCOUNT_ID)
//   node scripts/speakers.mjs stats           counts only (no chapter text is printed)
//
// The sync code is never printed.

import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
if (process.env.HTTPS_PROXY || process.env.https_proxy) {
  try { const { EnvHttpProxyAgent, setGlobalDispatcher } = await import('undici'); setGlobalDispatcher(new EnvHttpProxyAgent()); } catch { /* direct */ }
}
const BASE = (process.env.READER_URL || 'https://rezero-reader-aew.pages.dev').replace(/\/+$/, '');
const DIR = path.join(root, '.routine/speakers');
const CH_DIR = path.join(DIR, 'chapters'), OUT = path.join(DIR, 'out');
const BUCKET = 'rezero-audio';
// Same rules as the reader (public/js/app.js): these labels use the "???" role, so they're never cast.
const UNKNOWN = /^(\?+|voice|someone|unknown)$/i;
export const SHARD = 40;           // speakers per line shard
const SAMPLES = 5;                 // lines kept per speaker
const LINE_MAX = 280, CTX_MAX = 170;

const fail = msg => { console.error('ERROR: ' + msg); process.exit(1); };
const has = (args, name) => { const k = args.indexOf(name); if (k === -1) return false; args.splice(k, 1); return true; };
const code = () => process.env.REZERO_SYNC_CODE?.toUpperCase().replace(/[^A-Z0-9]/g, '').replace(/(.{4})(?=.)/g, '$1-') || fail('REZERO_SYNC_CODE is not set.');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const chFile = id => path.join(CH_DIR, encodeURIComponent(id) + '.json');
const readJson = async f => JSON.parse(await fs.readFile(f, 'utf8'));

async function get(p) {
  for (let k = 0; ; k++) {
    let r, j;
    try {
      r = await fetch(BASE + '/api' + p, { headers: { 'x-sync-code': code() } });
      j = await r.json().catch(() => ({ error: r.statusText }));
    } catch (e) { j = { error: e.cause?.code ?? e.message }; }
    if (r?.ok && !j.error) return { status: r.status, body: j };
    // 202: a machine-translated chapter that isn't translated yet. 4xx: no point retrying.
    if (r && (r.status === 202 || (r.status >= 400 && r.status < 500))) return { status: r.status, body: j };
    if (k >= 3) return { status: r?.status ?? 0, body: j };
    await sleep(2000 * 2 ** k);
  }
}

// ---------- gather ----------
async function gather({ refresh = false } = {}) {
  await fs.mkdir(CH_DIR, { recursive: true });
  const { body: toc, status } = await get('/toc');
  if (status !== 200) fail(`table of contents: ${toc.error ?? status}`);
  await fs.writeFile(path.join(DIR, 'toc.json'), JSON.stringify(toc));
  const want = [];
  for (const c of toc.chapters) {
    if (refresh) { want.push(c); continue; }
    try { const kept = await readJson(chFile(c.id)); if (kept.segments) continue; } catch { /* not kept yet */ }
    want.push(c);
  }
  console.log(`${toc.chapters.length} chapters in the reading list, ${want.length} to download.`);
  const pending = [], failed = [];
  let done = 0, next = 0;
  const worker = async () => {
    while (next < want.length) {
      const c = want[next++];
      const { status: s, body } = await get('/chapter/' + encodeURIComponent(c.id));
      if (s === 200 && body.segments) await fs.writeFile(chFile(c.id), JSON.stringify(body));
      else if (s === 202 || (s === 409 && c.kind === 'mtl')) pending.push(c.id);
      else failed.push(`${c.id} (${s}: ${body.error ?? '?'})`);
      if (++done % 25 === 0 || done === want.length) process.stdout.write(`  ${done}/${want.length}\r`);
    }
  };
  await Promise.all(Array.from({ length: 4 }, worker));
  console.log(`\nDownloaded ${want.length - pending.length - failed.length}. Not translated yet: ${pending.length}. Failed: ${failed.length}.`);
  if (failed.length) console.log('  ' + failed.join('\n  '));
  return { failed };
}

// ---------- build ----------
// The narration just before a line (same scene, at most 3 segments back), trimmed to its last sentences.
function contextBefore(segs, k) {
  for (let j = k - 1; j >= Math.max(0, k - 3); j--) {
    const s = segs[j];
    if (s.type === 'break' || s.type === 'heading') return null;
    if (s.type !== 'narration' || !s.text) continue;
    let t = s.text.trim();
    if (t.length > CTX_MAX) {
      const tail = t.slice(-CTX_MAX);
      const at = tail.search(/[.!?」』”’]\s+\S/);
      t = at !== -1 && at < CTX_MAX - 40 ? tail.slice(at + 1).trim() : '…' + tail.replace(/^\S*\s/, '');
    }
    return t;
  }
  return null;
}
const clip = t => t.length > LINE_MAX ? t.slice(0, LINE_MAX).replace(/\s+\S*$/, '') + '…' : t;

// A few lines that show how someone talks: their first real line, then lines spread over the chapters where
// they say the most, preferring lines long enough to hear a voice in.
function pickSamples(refs) {
  if (refs.length <= SAMPLES) return refs;
  const good = r => r.len >= 30 && r.len <= 240;
  const picked = [refs.find(good) ?? refs[0]];
  const byChapter = new Map();
  for (const r of refs) { if (!byChapter.has(r.c)) byChapter.set(r.c, []); byChapter.get(r.c).push(r); }
  const chapters = [...byChapter.entries()].sort((a, b) => b[1].length - a[1].length);
  for (let round = 0; picked.length < SAMPLES && round < 4; round++) {
    for (const [, rs] of chapters) {
      if (picked.length >= SAMPLES) break;
      const pool = rs.filter(r => !picked.includes(r));
      const r = pool.filter(good)[Math.floor(pool.filter(good).length * (round + 1) / 5)] ?? (round >= 2 ? pool[0] : null);
      if (r) picked.push(r);
    }
  }
  return picked.sort((a, b) => a.c - b.c || a.i - b.i);
}

async function build() {
  const toc = await readJson(path.join(DIR, 'toc.json')).catch(() => fail('run `gather` first'));
  const chapters = [], pending = [];
  const bySpeaker = new Map(), roleLabels = {};
  for (const [c, entry] of toc.chapters.entries()) {
    chapters.push([entry.id, entry.arc, entry.title]);
    let ch;
    try { ch = await readJson(chFile(entry.id)); } catch { pending.push(c); continue; }
    const segs = ch.segments;
    for (const s of segs) {
      if (s.type !== 'dialogue' || !s.speaker) continue;
      const name = s.speaker;
      if (UNKNOWN.test(name.trim())) { roleLabels[name] = (roleLabels[name] ?? 0) + 1; continue; }
      if (!bySpeaker.has(name)) bySpeaker.set(name, { name, lines: 0, chars: 0, apps: new Map(), refs: [] });
      const sp = bySpeaker.get(name);
      sp.lines++; sp.chars += s.text.length;
      if (!sp.apps.has(c)) sp.apps.set(c, [c, 0, 0, s.i]);
      const a = sp.apps.get(c); a[1]++; a[2] += s.text.length;
      sp.refs.push({ c, i: s.i, len: s.text.length });
    }
  }
  const speakers = [...bySpeaker.values()].sort((a, b) => b.chars - a.chars || b.lines - a.lines || a.name.localeCompare(b.name));

  // Lines for each speaker, grouped into shards by position in the index.
  const shards = [];
  const cache = new Map();
  const segsOf = async c => { if (!cache.has(c)) cache.set(c, (await readJson(chFile(chapters[c][0]))).segments); return cache.get(c); };
  for (const [id, sp] of speakers.entries()) {
    const out = [];
    for (const r of pickSamples(sp.refs)) {
      const segs = await segsOf(r.c);
      const seg = segs.find(s => s.i === r.i);
      const ctx = contextBefore(segs, segs.indexOf(seg));
      out.push(ctx ? [r.c, r.i, clip(seg.text), ctx] : [r.c, r.i, clip(seg.text)]);
    }
    (shards[Math.floor(id / SHARD)] ??= []).push(out);
  }

  // Appearances as one flat list per speaker: chapter (as a step from the previous one), lines, characters,
  // and the first line's index in that chapter (for the chronological order).
  const flat = sp => [...sp.apps.values()].sort((a, b) => a[0] - b[0]).flatMap((a, k, arr) => [k ? a[0] - arr[k - 1][0] : a[0], a[1], a[2], a[3]]);
  const body = {
    generatedAt: new Date().toISOString(),
    shard: SHARD,
    chapters,
    pending,
    roleLabels,
    speakers: speakers.map(sp => [sp.name, sp.lines, sp.chars, flat(sp)]),
  };
  const v = crypto.createHash('sha1').update(JSON.stringify(body)).update(JSON.stringify(shards)).digest('hex').slice(0, 10);
  const index = { v, ...body };
  await fs.rm(OUT, { recursive: true, force: true });
  await fs.mkdir(path.join(OUT, 'lines'), { recursive: true });
  await fs.writeFile(path.join(OUT, 'index.json'), JSON.stringify(index));
  for (const [k, s] of shards.entries()) await fs.writeFile(path.join(OUT, 'lines', `${k}.json`), JSON.stringify(s));
  console.log(`Built version ${v}: ${speakers.length} speaker labels (${Object.keys(roleLabels).length} more use the "???" role), ${chapters.length} chapters (${pending.length} without text yet), ${shards.length} line shards.`);
  return index;
}

// ---------- upload ----------
async function files() {
  const index = await readJson(path.join(OUT, 'index.json')).catch(() => fail('run `build` first'));
  const names = (await fs.readdir(path.join(OUT, 'lines'))).sort((a, b) => parseInt(a) - parseInt(b));
  return { index, list: [...names.map(n => `lines/${n}`), 'index.json'] };   // the index last: it switches readers over
}

async function upload({ r2 = false } = {}) {
  const { index, list } = await files();
  let sent = 0;
  for (const f of list) {
    const body = await fs.readFile(path.join(OUT, f));
    let r;
    if (r2) {
      const acct = process.env.CLOUDFLARE_ACCOUNT_ID || fail('CLOUDFLARE_ACCOUNT_ID is not set.');
      const key = f === 'index.json' ? 'speakers/index.json' : `speakers/${index.v}/${f}`;
      const headers = { 'content-type': 'application/json' };
      if (process.env.CLOUDFLARE_API_TOKEN) headers.authorization = `Bearer ${process.env.CLOUDFLARE_API_TOKEN}`;
      r = await fetch(`https://api.cloudflare.com/client/v4/accounts/${acct}/r2/buckets/${BUCKET}/objects/${key}`, { method: 'PUT', headers, body });
    } else {
      r = await fetch(`${BASE}/api/speakers/data/${index.v}/${f}`, { method: 'PUT', headers: { 'x-sync-code': code(), 'content-type': 'application/json' }, body });
    }
    if (!r.ok) fail(`upload ${f}: ${r.status} ${(await r.text()).slice(0, 200)}`);
    if (++sent % 10 === 0 || sent === list.length) process.stdout.write(`  ${sent}/${list.length}\r`);
  }
  console.log(`\nUploaded version ${index.v} (${list.length} files)${r2 ? ' straight to R2' : ''}.`);
  if (r2) console.log('Older versions stay in the bucket until the next upload through the app (which removes them).');
}

// ---------- stats ----------
async function stats() {
  const index = await readJson(path.join(OUT, 'index.json')).catch(() => fail('run `build` first'));
  const sp = index.speakers;
  const kb = async f => ((await fs.stat(path.join(OUT, f))).size / 1024).toFixed(0) + ' KB';
  const lines = (await fs.readdir(path.join(OUT, 'lines')));
  let total = 0; for (const f of lines) total += (await fs.stat(path.join(OUT, 'lines', f))).size;
  console.log(`version ${index.v}, generated ${index.generatedAt}`);
  console.log(`${sp.length} speaker labels; index ${await kb('index.json')}, lines ${(total / 1024).toFixed(0)} KB in ${lines.length} shards`);
  const bands = [[1, 1], [2, 4], [5, 19], [20, 99], [100, 999], [1000, Infinity]];
  console.log('lines per label: ' + bands.map(([a, b]) => `${a}${b === Infinity ? '+' : b === a ? '' : '–' + b}: ${sp.filter(s => s[1] >= a && s[1] <= b).length}`).join(', '));
  console.log(`chapters without text yet: ${index.pending.length}; "???"-role labels: ${Object.entries(index.roleLabels).map(([n, k]) => `${n} ×${k}`).join(', ')}`);
  console.log('most dialogue: ' + sp.slice(0, 25).map(s => `${s[0]} (${s[1]})`).join(', '));
}

const [cmd = 'all', ...args] = process.argv.slice(2);
if (cmd === 'gather') { const r = await gather({ refresh: has(args, '--refresh') }); if (r.failed.length) process.exitCode = 1; }
else if (cmd === 'build') await build();
else if (cmd === 'upload') await upload({ r2: has(args, '--r2') });
else if (cmd === 'stats') await stats();
else if (cmd === 'all') {
  const r = await gather({ refresh: has(args, '--refresh') });
  if (r.failed.length) fail(`${r.failed.length} chapters failed to download; run again (kept chapters aren't downloaded twice).`);
  await build(); await upload({ r2: has(args, '--r2') }); await stats();
} else {
  console.log((await fs.readFile(fileURLToPath(import.meta.url), 'utf8')).split('\n').slice(1, 20).join('\n'));
  process.exit(1);
}
