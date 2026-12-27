#!/usr/bin/env node
// Pre-generate cloud audio for every chapter through the live Reader's own audio API, so it's ready
// before you listen (README "Pre-generating audio").
//
// It builds each chapter's voice plan exactly like the app (public/js/app.js cloudPlanFor: synced roles,
// the synced cast with aliases resolved, synced pronunciation rules, Opus for Chirp lines), so the server
// stores the audio under the same profile hash the app will ask for. Parts already in R2 are skipped, so
// it can be stopped and rerun at any time.
//
// Chapters with a speaker who isn't in the synced cast are skipped: the app gives those an automatic voice
// that lives only on the device, so audio made here wouldn't match.
//
// Environment: REZERO_SYNC_CODE (never printed), READER_URL (default https://rezero-reader-aew.pages.dev)
//
//   node scripts/pregen.mjs plan [--from <chapterId>] [--out file]
//        Plans every chapter (writes only the small job.json the app would write) and prints what's
//        missing per voice type, with the cost after this month's free tiers.
//   node scripts/pregen.mjs run [--from <chapterId>] [--only <id,id>] [--parallel 6] [--max-cost 120]
//        Generates the missing parts. Stops before this month's billable cost (characters past the free
//        tiers × Google's prices) passes --max-cost dollars. Above the free caps the server refuses
//        unless this month's override is on (Settings → Cloud voices, or POST /api/audio/override).
//   Order: --from (default: the synced reading position) to the end, then the start up to it.
//   --local: run the server's audio code (shared/audio.js) here instead of on Cloudflare, against the live R2
//        bucket and D1 meter through the Cloudflare API (scripts/cf-bindings.mjs). Avoids the Workers free
//        plan's 10 ms CPU limit, which cuts off parts after Google has billed them. Needs
//        CLOUDFLARE_ACCOUNT_ID (+ CLOUDFLARE_API_TOKEN unless a proxy injects it) and the Google TTS key in
//        GOOGLE_TTS_KEY, or injected by a proxy into requests to texttospeech.googleapis.com.

import fs from 'node:fs/promises';
import { spawnSync } from 'node:child_process';

const proxied = process.env.HTTPS_PROXY || process.env.https_proxy;
if (proxied && !process.env.NODE_USE_ENV_PROXY) {
  let ok = false;
  try { const { EnvHttpProxyAgent, setGlobalDispatcher } = await import('undici'); setGlobalDispatcher(new EnvHttpProxyAgent()); ok = true; } catch { }
  if (!ok) { const r = spawnSync(process.execPath, ['--no-warnings', ...process.argv.slice(1)], { stdio: 'inherit', env: { ...process.env, NODE_USE_ENV_PROXY: '1' } }); process.exit(r.status ?? 1); }
}

const API = (process.env.READER_URL || 'https://rezero-reader-aew.pages.dev').replace(/\/+$/, '') + '/api';
const UNKNOWN = /^(\?+|voice|someone|unknown)$/i;                 // same as public/js/app.js
const FREE = { wavenet: 4e6, neural2: 1e6, chirp3hd: 1e6 };       // Google's monthly free characters
const PRICE = { wavenet: 4, neural2: 16, chirp3hd: 30 };           // US$ per 1M characters past the free tier
const fail = m => { console.error('ERROR: ' + m); process.exit(1); };
const raw = process.env.REZERO_SYNC_CODE ?? fail('REZERO_SYNC_CODE is not set.');
const CODE = raw.toUpperCase().replace(/[^A-Z0-9]/g, '').replace(/(.{4})(?=.)/g, '$1-');

const LOCAL = process.argv.includes('--local');
let localAudio = null;
if (LOCAL) {
  process.argv.splice(process.argv.indexOf('--local'), 1);
  const { handleAudio, ownerId } = await import('../shared/audio.js');
  const { r2, d1 } = await import('./cf-bindings.mjs');
  if (!process.env.CLOUDFLARE_ACCOUNT_ID) fail('--local needs CLOUDFLARE_ACCOUNT_ID.');
  const env = { AUDIO: r2('rezero-audio'), DB: d1('e250e7aa-57fe-4d10-ba6c-0788c60dd791'), TTS_PROVIDER: 'google',
    GOOGLE_TTS_KEY: process.env.GOOGLE_TTS_KEY || 'proxy-injected', OWNER_NS: await ownerId(CODE), BATCH_SIZE: '12', CAP_MARGIN: '0.9' };
  const memo = new Map(), chapters = new Map();
  const cached = async (_env, key, _ttl, producer) => { if (!memo.has(key)) memo.set(key, producer()); return { value: await memo.get(key), cache: 'memo' }; };
  const loadChapter = async id => { if (!chapters.has(id)) chapters.set(id, call('GET', '/chapter/' + encodeURIComponent(id), null, 8)); return chapters.get(id); };
  localAudio = async (method, p, body) => {
    const url = new URL('https://local/api' + p);
    const res = await handleAudio(new Request(url, { method, headers: { 'x-sync-code': CODE, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined }), env, url, { loadChapter, cached });
    return res;
  };
}

async function call(method, p, body, tries = 4) {
  for (let a = 0; ; a++) {
    try {
      const r = localAudio && p.startsWith('/audio/') ? await localAudio(method, p, body)
        : await fetch(API + p, { method, headers: { 'x-sync-code': CODE, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
      const text = await r.text();
      let j; try { j = JSON.parse(text); } catch { j = { error: `${r.status} ${text.slice(0, 120)}` }; }
      if (r.status === 429 && j.error === 'quota') return { quota: j };
      if (r.ok && !j.error) return j;
      if (a + 1 >= tries || (r.status < 500 && r.status !== 429)) throw new Error(`${method} ${p} → ${r.status}: ${j.error}`);
    } catch (e) { if (a + 1 >= tries || /→ 4\d\d/.test(e.message) && !/→ 429/.test(e.message)) throw e; }
    await new Promise(res => setTimeout(res, 1500 * 2 ** a));
  }
}

const flag = (args, name, dflt) => { const k = args.indexOf(name); if (k === -1) return dflt; const v = args[k + 1]; args.splice(k, 2); return v; };
const [cmd, ...args] = process.argv.slice(2);
if (!['plan', 'run'].includes(cmd)) { console.log((await fs.readFile(new URL(import.meta.url), 'utf8')).split('\n').slice(1, 22).join('\n')); process.exit(cmd ? 1 : 0); }

const fields = (await call('GET', '/sync')).fields ?? {};
const cloud = fields.cloud?.value ?? fail('no synced cloud cast');
const rules = fields.rules?.value ?? fail('no synced pronunciation rules');
const toc = await call('GET', '/toc');
const alias = new Map();
for (const [n, p] of Object.entries(cloud.cast)) for (const a of p?.aliases ?? []) if (a !== n && !alias.has(a)) alias.set(a, n);
const pick = p => ({ voice: p.voice, pitch: p.pitch ?? 0, rate: p.rate ?? 1 });

const ids = toc.chapters.map(c => c.id);
const only = flag(args, '--only')?.split(',');
const from = flag(args, '--from') ?? fields.progress?.value?.chapterId;
const at = Math.max(0, ids.indexOf(from));
const order = only ?? [...ids.slice(at), ...ids.slice(0, at)];
const parallel = Math.max(1, +flag(args, '--parallel', 6));
const maxCost = +flag(args, '--max-cost', 0);
const outFile = flag(args, '--out');

// The plan the app sends for this chapter, or why it can't be made here.
async function planFor(id) {
  const ch = await call('GET', '/chapter/' + encodeURIComponent(id));
  if (ch.mtl && !ch.segments?.length) return { skip: 'not translated yet' };
  const names = Object.keys(ch.stats?.speakers ?? {}).filter(n => n !== '(unlabeled)' && !UNKNOWN.test(n));
  const uncast = names.filter(n => !cloud.cast[alias.get(n) ?? n]);
  if (uncast.length) return { skip: 'not in the cast: ' + uncast.join(', ') };
  const plan = { narrator: pick(cloud.roles.narrator), dialogue: pick(cloud.roles.dialogue), unknown: pick(cloud.roles.unknown),
    cast: Object.fromEntries(names.map(n => [n, pick(cloud.cast[alias.get(n) ?? n])])) };
  const r = await call('POST', '/audio/plan', { chapterId: id, plan, rules, fmt: 2 });
  const missing = { ...r.chars };
  for (const p of r.ready) for (const [t, n] of Object.entries(p.chars ?? {})) missing[t] = (missing[t] ?? 0) - n;
  return { job: r.job, parts: r.parts, ready: new Set(r.ready.map(p => p.k)), chars: r.chars, missing, usage: r.usage };
}

const cost = used => Object.entries(PRICE).reduce((s, [t, p]) => s + Math.max(0, (used[t] ?? 0) - FREE[t]) * p / 1e6, 0);
const fmtM = n => (n / 1e6).toFixed(2) + 'M';

if (cmd === 'plan') {
  const sum = {}, rows = [], skipped = [];
  let k = 0, done = 0, usage;
  await Promise.all(Array.from({ length: parallel }, async () => {
    while (k < order.length) {
      const id = order[k++];
      try {
        const p = await planFor(id);
        if (p.skip) { skipped.push([id, p.skip]); continue; }
        usage = p.usage;
        const left = p.parts - p.ready.size;
        if (left) for (const [t, n] of Object.entries(p.missing)) sum[t] = (sum[t] ?? 0) + n;
        rows.push({ id, parts: p.parts, ready: p.ready.size, missing: p.missing });
      } catch (e) { skipped.push([id, e.message]); }
      if (++done % 50 === 0) console.error(`${done}/${order.length} planned`);
    }
  }));
  const complete = rows.filter(r => r.ready === r.parts).length;
  console.log(`${rows.length} chapters planned: ${complete} complete, ${rows.length - complete} missing ${rows.reduce((s, r) => s + r.parts - r.ready, 0)} parts.`);
  for (const [t, n] of Object.entries(sum)) console.log(`  ${t}: ${fmtM(n)} characters missing`);
  if (usage) {
    const after = Object.fromEntries(Object.keys(PRICE).map(t => [t, (usage.used[t] ?? 0) + (sum[t] ?? 0)]));
    console.log(`This month so far: ${Object.entries(usage.used).map(([t, n]) => `${t} ${fmtM(n)}`).join(', ')} ($${cost(usage.used).toFixed(2)} billable).`);
    console.log(`Generating everything this month: about $${cost(after).toFixed(2)} billable (before WaveNet→Neural2 twin overflow).`);
  }
  if (skipped.length) { console.log(`Skipped ${skipped.length}:`); for (const [id, why] of skipped) console.log(`  ${id}: ${why}`); }
  if (outFile) await fs.writeFile(outFile, JSON.stringify({ rows, skipped, sum }, null, 1));
  process.exit(0);
}

// run
let stop = null, k = 0, partsDone = 0, chaptersDone = 0, used = (await call('GET', '/audio/usage')).used;
const t0 = Date.now(), skipped = [];
const log = m => console.log(`[${new Date().toISOString().slice(11, 19)}] ${m}`);
async function refreshUsage() {
  used = (await call('GET', '/audio/usage')).used;
  if (maxCost && cost(used) >= maxCost) stop ??= `billable cost this month reached $${cost(used).toFixed(2)} (--max-cost ${maxCost})`;
}
log(`start: ${order.length} chapters, ${parallel} at a time; billable so far $${cost(used).toFixed(2)}${maxCost ? `, stopping at $${maxCost}` : ''}`);
await Promise.all(Array.from({ length: parallel }, async () => {
  while (!stop && k < order.length) {
    const id = order[k++];
    let p;
    try { p = await planFor(id); } catch (e) { skipped.push([id, e.message]); continue; }
    if (p.skip) { skipped.push([id, p.skip]); continue; }
    for (let part = 0; part < p.parts && !stop; part++) {
      if (p.ready.has(part)) continue;
      try {
        const r = await call('POST', '/audio/batch', { job: p.job, part }, 5);
        if (r.quota) { stop = `free cap reached for ${r.quota.type} (${r.quota.used}/${r.quota.cap}); turn on this month's override to go past it`; break; }
        partsDone++;
        if (partsDone % 25 === 0) await refreshUsage();
      } catch (e) { skipped.push([`${id} part ${part}`, e.message]); }
    }
    chaptersDone++;
    if (chaptersDone % 10 === 0) log(`${k}/${order.length} chapters, ${partsDone} parts made, ${((Date.now() - t0) / 60000).toFixed(0)} min, billable $${cost(used).toFixed(2)}`);
  }
}));
await refreshUsage();
log(`${stop ? 'stopped: ' + stop : 'done'}. ${partsDone} parts made in ${((Date.now() - t0) / 60000).toFixed(0)} min. This month: ${Object.entries(used).map(([t, n]) => `${t} ${fmtM(n)}`).join(', ')}, billable $${cost(used).toFixed(2)}.`);
if (skipped.length) { log(`skipped ${skipped.length}:`); for (const [id, why] of skipped) console.log(`  ${id}: ${why}`); }
