#!/usr/bin/env node
// Command-line access to the live Reader's synced settings, for Claude Code routines.
//
// Talks to the deployed app's own /api/sync endpoint, which hashes the sync code exactly like the
// app does (SHA-256 of "rzr-sync:<code>") and reads/writes the D1 `sync` table. Going through the
// API keeps the hashing, last-write-wins timestamps and field limits identical to the app, and needs
// no Cloudflare token: only REZERO_SYNC_CODE and network access to the site.
//
// Environment:
//   REZERO_SYNC_CODE   the sync code, as shown in Settings → Sync (dashes and case don't matter)
//   READER_URL         site origin, default https://rezero-reader-aew.pages.dev
//
// Commands (all write nothing unless stated):
//   check                         confirm the code works; list synced fields and their timestamps
//   get <field> [--out file]      print or save one synced field (progress | rules | prefs | cloud)
//   candidates [--dir d]          current chapter's speakers that need casting (see below); saves
//                                 chapter.txt, cloud.json and candidates.json into the directory
//   voices [--out file]           cloud voice catalog (WaveNet with a Neural2 twin marked)
//   put-cloud <file> --expect <updatedAt>
//                                 WRITE the cloud cast {roles, cast} for this sync code. Refuses if
//                                 the server's copy changed since <updatedAt> (someone edited it).
//   write-preset [--bump-version] WRITE public/js/presets.js from this account's cloud cast.
//
// The sync code is never printed.

import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// Cloud sessions reach the internet through HTTPS_PROXY, which Node's fetch ignores by default.
const proxied = process.env.HTTPS_PROXY || process.env.https_proxy;
if (proxied && !process.env.NODE_USE_ENV_PROXY) {
  let ok = false;
  try {
    const { EnvHttpProxyAgent, setGlobalDispatcher } = await import('undici');
    setGlobalDispatcher(new EnvHttpProxyAgent()); ok = true;
  } catch { /* undici not installed: fall back to Node's built-in proxy support */ }
  if (!ok) {
    const r = spawnSync(process.execPath, ['--no-warnings', ...process.argv.slice(1)], { stdio: 'inherit', env: { ...process.env, NODE_USE_ENV_PROXY: '1' } });
    process.exit(r.status ?? 1);
  }
}

const BASE = (process.env.READER_URL || 'https://rezero-reader-aew.pages.dev').replace(/\/+$/, '');
const API = BASE + '/api';
// Same rules as the app (public/js/sync.js normalizeCode, public/js/app.js UNKNOWN).
export const normalizeCode = c => c.toUpperCase().replace(/[^A-Z0-9]/g, '').replace(/(.{4})(?=.)/g, '$1-');
export const UNKNOWN = /^(\?+|voice|someone|unknown)$/i;

function code() {
  const raw = process.env.REZERO_SYNC_CODE;
  if (!raw) fail('REZERO_SYNC_CODE is not set in this environment.');
  const c = normalizeCode(raw);
  if (!/^[A-Z0-9-]{12,64}$/.test(c)) fail('REZERO_SYNC_CODE does not look like a sync code.');
  return c;
}
function fail(msg) { console.error('ERROR: ' + msg); process.exit(1); }

async function call(method, p, body) {
  let r;
  try {
    r = await fetch(API + p, {
      method,
      headers: { 'x-sync-code': code(), ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch (e) {
    fail(`could not reach ${BASE} (${e.cause?.code ?? e.message}). Allow this domain in the environment's network access.`);
  }
  const text = await r.text();
  let j; try { j = JSON.parse(text); } catch { j = { error: text.slice(0, 200) }; }
  if (!r.ok || j.error) {
    if (r.status === 403 && /CONNECT|proxy|policy/i.test(text)) fail(`network access to ${BASE} is blocked. Allow this domain in the environment's network access.`);
    fail(`${method} ${p} → ${r.status}: ${j.error ?? text.slice(0, 200)}`);
  }
  return j;
}

export async function readFields() { return (await call('GET', '/sync')).fields ?? {}; }

const loadPreset = async () => (await import(pathToFileURL(path.join(root, 'public/js/presets.js')).href + '?t=' + Date.now())).PRESET_CAST;

// name → owning profile, for a cast map (profile names and their aliases).
function owners(cast = {}) {
  const m = new Map();
  for (const [n, p] of Object.entries(cast)) { m.set(n, n); for (const a of p?.aliases ?? []) if (!m.has(a)) m.set(a, n); }
  return m;
}

function validateCloud(v) {
  const errs = [];
  if (!v || typeof v !== 'object' || !v.cast || typeof v.cast !== 'object') return ['value must be {roles, cast}'];
  const seen = new Map();
  for (const [n, p] of Object.entries(v.cast)) {
    if (!p || typeof p.voice !== 'string' || !p.voice) errs.push(`${n}: missing voice`);
    if (typeof p?.pitch !== 'number' || p.pitch < -20 || p.pitch > 20) errs.push(`${n}: pitch must be a number from -20 to 20 (semitones)`);
    if (typeof p?.rate !== 'number' || p.rate < 0.25 || p.rate > 4) errs.push(`${n}: rate must be a number from 0.25 to 4`);
    if (p?.aliases !== undefined && !(Array.isArray(p.aliases) && p.aliases.every(a => typeof a === 'string' && a.trim()))) errs.push(`${n}: aliases must be a list of names`);
    for (const a of p?.aliases ?? []) {
      if (a === n) errs.push(`${n}: lists itself as an alias`);
      if (a in v.cast) errs.push(`${n}: alias "${a}" also has its own profile`);
      if (seen.has(a)) errs.push(`alias "${a}" is on both ${seen.get(a)} and ${n}`);
      seen.set(a, n);
    }
  }
  if (JSON.stringify(v).length > 128 * 1024) errs.push('cloud cast is over the 128 KB sync limit');
  return errs;
}

function chapterText(ch) {
  return ch.segments.map(s => s.type === 'break' ? '' : s.type === 'dialogue' ? `[${s.i}] ${s.speaker ?? '(unlabeled)'}: ${s.text}` : `[${s.i}] ${s.text}`).join('\n');
}

async function out(data, file) {
  const s = typeof data === 'string' ? data : JSON.stringify(data, null, 1);
  if (file) { await fs.mkdir(path.dirname(path.resolve(file)), { recursive: true }); await fs.writeFile(file, s + '\n'); console.log(`saved ${file}`); }
  else console.log(s);
}

function flag(args, name) { const k = args.indexOf(name); if (k === -1) return undefined; const v = args[k + 1]; args.splice(k, 2); return v; }

const [cmd, ...args] = process.argv.slice(2);

if (cmd === 'check') {
  const f = await readFields();
  console.log(`Sync code accepted by ${BASE}.`);
  for (const k of ['progress', 'rules', 'prefs', 'cloud']) console.log(`  ${k}: ${f[k] ? `updated ${new Date(f[k].updatedAt).toISOString()}` : 'not stored'}`);
  if (f.cloud) console.log(`  cloud cast: ${Object.keys(f.cloud.value?.cast ?? {}).length} profiles`);
  if (f.progress?.value) console.log(`  reading: ${f.progress.value.chapterId} (${f.progress.value.title ?? ''}) line ${f.progress.value.i}`);

} else if (cmd === 'get') {
  const file = flag(args, '--out');
  const f = await readFields();
  if (!f[args[0]]) fail(`field "${args[0]}" is not stored for this sync code`);
  await out(f[args[0]], file);

} else if (cmd === 'voices') {
  const file = flag(args, '--out');
  const { voices } = await call('GET', '/audio/voices');
  const names = new Set(voices.map(v => v.name));
  const list = voices
    .filter(v => v.type === 'wavenet' && /^en-(US|GB|AU)$/.test(v.lang))
    .map(v => ({ name: v.name, gender: v.gender, lang: v.lang, neural2Twin: names.has(v.name.replace('-Wavenet-', '-Neural2-')) }))
    .filter(v => v.neural2Twin && v.name !== 'en-US-Wavenet-B');
  await out(list, file);

} else if (cmd === 'candidates') {
  const dir = flag(args, '--dir') ?? '.routine';
  const f = await readFields();
  const prog = f.progress?.value;
  if (!prog?.chapterId) fail('no reading position is stored for this sync code (progress.chapterId)');
  const cloud = f.cloud?.value ?? { roles: {}, cast: {} };
  const ch = await (await fetch(`${API}/chapter/${encodeURIComponent(prog.chapterId)}`)).json();
  if (ch.error) fail(`chapter ${prog.chapterId}: ${ch.error}`);
  const preset = await loadPreset();
  const inPreset = owners(preset.cast), inCloud = owners(cloud.cast);
  const speakers = ch.stats?.speakers ?? {};
  const skipped = [], todo = [];
  for (const [name, lines] of Object.entries(speakers).sort((a, b) => b[1] - a[1])) {
    if (name === '(unlabeled)' || UNKNOWN.test(name)) continue;                     // handled by the "unknown" role
    const owner = inCloud.get(name);
    if (inPreset.has(name)) {
      const differs = owner !== inPreset.get(name);
      skipped.push({ name, lines, why: `preset cast (${inPreset.get(name)})${differs ? `; this account's cloud cast has it ${owner ? `under ${owner}` : 'missing'}` : ''}` });
      continue;
    }
    if (owner && owner !== name) { skipped.push({ name, lines, why: `already an alias of ${owner}` }); continue; }
    if (owner && !cloud.cast[name].auto) { skipped.push({ name, lines, why: 'already has its own (non-automatic) profile' }); continue; }
    todo.push({ name, lines, autoProfile: owner ? cloud.cast[name] : null });
  }
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, 'chapter.txt'), `${ch.title} (arc ${ch.arc}, id ${ch.id})\n\n${chapterText(ch)}\n`);
  await fs.writeFile(path.join(dir, 'cloud.json'), JSON.stringify({ updatedAt: f.cloud?.updatedAt ?? 0, value: cloud }, null, 1) + '\n');
  await fs.writeFile(path.join(dir, 'candidates.json'), JSON.stringify({ chapterId: ch.id, title: ch.title, arc: ch.arc, todo, skipped }, null, 1) + '\n');
  console.log(`Chapter: ${ch.title} (arc ${ch.arc}, id ${ch.id})`);
  console.log(`Cloud cast last updated: ${f.cloud ? new Date(f.cloud.updatedAt).toISOString() : 'never'} (updatedAt ${f.cloud?.updatedAt ?? 0})`);
  console.log(`To cast (${todo.length}): ${todo.map(t => `${t.name} ×${t.lines}${t.autoProfile ? ' [auto]' : ''}`).join(', ') || 'none'}`);
  console.log(`Skipped (${skipped.length}): ${skipped.map(s => `${s.name} – ${s.why}`).join('; ') || 'none'}`);
  console.log(`Saved ${dir}/chapter.txt, ${dir}/cloud.json, ${dir}/candidates.json`);

} else if (cmd === 'put-cloud') {
  const expect = flag(args, '--expect');
  if (!args[0] || expect === undefined) fail('usage: put-cloud <file> --expect <updatedAt from cloud.json>');
  let value = JSON.parse(await fs.readFile(args[0], 'utf8'));
  if (value.value && value.updatedAt !== undefined) value = value.value; // accept the cloud.json wrapper too
  const errs = validateCloud(value);
  if (errs.length) fail('cloud cast is invalid:\n  ' + errs.join('\n  '));
  const now = await readFields();
  if ((now.cloud?.updatedAt ?? 0) !== Number(expect)) fail(`the cloud cast changed since it was read (now ${now.cloud?.updatedAt}, expected ${expect}). Re-read it and redo the changes on the new copy.`);
  const updatedAt = Date.now();
  const res = await call('PUT', '/sync', { fields: { cloud: { value, updatedAt } } });
  const back = res.fields?.cloud;
  if (back?.updatedAt !== updatedAt || JSON.stringify(back.value) !== JSON.stringify(value)) fail('the server kept a different copy (a newer write won). Re-read and retry.');
  console.log(`Cloud cast saved: ${Object.keys(value.cast).length} profiles, updatedAt ${updatedAt}. Devices pick it up within a minute or on next launch.`);

} else if (cmd === 'write-preset') {
  const bump = args.includes('--bump-version');
  const f = await readFields();
  const cloud = f.cloud?.value;
  if (!cloud?.cast || !Object.keys(cloud.cast).length) fail('this sync code has no cloud cast stored');
  const errs = validateCloud(cloud);
  if (errs.length) fail('the cloud cast has problems, not copying it:\n  ' + errs.join('\n  '));
  const file = path.join(root, 'public/js/presets.js');
  const src = await fs.readFile(file, 'utf8');
  const at = src.indexOf('export const PRESET_CAST');
  if (at === -1) fail('public/js/presets.js has no PRESET_CAST export');
  const old = await loadPreset();
  // A role the account never set (null) keeps the preset's current one.
  const roles = Object.fromEntries(Object.entries(old.roles).map(([k, v]) => [k, cloud.roles?.[k] ?? v]));
  for (const [k, v] of Object.entries(cloud.roles ?? {})) if (v && !(k in roles)) roles[k] = v;
  const next = { version: old.version ?? 1, roles, cast: cloud.cast };
  const body = src.slice(0, at) + 'export const PRESET_CAST = ' + JSON.stringify(next, null, 1) + ';\n';
  if (body === src) { console.log('Preset already matches the cloud cast. Nothing to change.'); process.exit(0); }
  await fs.writeFile(file, body);
  const a = old.cast, b = cloud.cast, same = (x, y) => JSON.stringify(x) === JSON.stringify(y);
  const added = Object.keys(b).filter(n => !(n in a)), removed = Object.keys(a).filter(n => !(n in b));
  const changed = Object.keys(b).filter(n => n in a && !same(a[n], b[n]));
  const roleChanges = Object.keys(roles).filter(k => !same(old.roles[k], roles[k]));
  console.log(`Wrote public/js/presets.js: ${Object.keys(b).length} profiles.`);
  console.log(`  added (${added.length}): ${added.join(', ') || '-'}`);
  console.log(`  removed (${removed.length}): ${removed.join(', ') || '-'}`);
  console.log(`  changed (${changed.length}): ${changed.join(', ') || '-'}`);
  console.log(`  roles changed: ${roleChanges.join(', ') || '-'}`);
  if (bump) {
    const appFile = path.join(root, 'public/js/app.js');
    const app = await fs.readFile(appFile, 'utf8');
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(new Date());
    const m = app.match(/export const APP_VERSION = '(\d{4}-\d{2}-\d{2})\.(\d+)';/);
    if (!m) fail('could not find APP_VERSION in public/js/app.js');
    const v = `${today}.${m[1] === today ? +m[2] + 1 : 1}`;
    await fs.writeFile(appFile, app.replace(m[0], `export const APP_VERSION = '${v}';`));
    console.log(`  APP_VERSION → ${v}`);
  }

} else {
  console.log(await fs.readFile(fileURLToPath(import.meta.url), 'utf8').then(s => s.split('\n').slice(1, 26).join('\n')));
  process.exit(cmd ? 1 : 0);
}
