// Phase 5: generated audio.
//
//   GET  /api/audio/voices                      cloud voice catalog (WaveNet / Neural2 / Chirp 3: HD)
//   GET  /api/audio/usage                       this month's characters per voice type vs. free caps
//   POST /api/audio/override {on}               lift (or restore) the free caps for the rest of this month
//   GET  /api/audio/whoami                      owner id for the current sync code (for OWNER_NS setup)
//   POST /api/audio/plan    {chapterId, plan, rules}   resolve voices per line → job + ready parts
//   POST /api/audio/batch   {job, part}               synthesize one part (≈12 lines) if not done
//   GET  /api/audio/part/<job>/<k>.mp3?o=<owner>      stitched audio for a part
//   POST /api/audio/selftest                    setup test: pitch on Neural2/WaveNet, pitch on Chirp, format
//
// Storage: R2 (env.AUDIO) at audio/<chapterId>/<contentHash>/<profileHash>/p<k>.{mp3,json} + job.json.
// The profile hash covers exactly what's spoken and by which voice, so audio is regenerated only when
// this chapter's text, pronunciations, or the voices of characters *in this chapter* change.

import { compileRules, applyRules, speakable, chunk, leadsWithEllipsis, LEAD_PAUSE } from '../public/js/text.js';
import { cleanFrames, silence, concat, sameFormat, MOCK_FORMAT } from './mp3.js';
import { provider, voiceType, supportsPitch, ALLOWED_TYPES, caps, twinOf, gainFor } from './tts.js';

const UNKNOWN = /^(\?+|voice|someone|unknown)$/i;
const GAP = { line: 0.28, heading: 0.8, break: 1.0, silent: 0.5 };

const json = (data, status = 200, extra = {}) => new Response(JSON.stringify(data), {
  status, headers: { 'content-type': 'application/json; charset=utf-8', 'access-control-allow-origin': '*', 'cache-control': 'no-store', ...extra },
});
const hex = async s => [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)))].map(b => b.toString(16).padStart(2, '0')).join('');
export const ownerId = async code => (await hex('rzr-sync:' + code.trim().toUpperCase())).slice(0, 32);

// Google bills on Pacific time months.
const monthKey = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit' }).format(new Date());

// ---------- auth ----------
// Cloud voice access: sync codes whose owner id is listed in OWNER_NS. Machine-translated chapters
// (shared/mtl.js) use this same check. `why` is 'locked' (OWNER_NS not set), 'nosync' (no sync code)
// or 'forbidden' (a code without access).
export async function cloudAccess(request, env, url) {
  const owners = (env.OWNER_NS ?? '').split(',').map(s => s.trim()).filter(Boolean);
  const code = request.headers.get('x-sync-code');
  const id = code ? await ownerId(code) : url?.searchParams.get('o') ?? null;
  if (!owners.length) return env.ALLOW_OPEN_AUDIO === '1' ? { ok: true, id: id ?? 'open' } : { ok: false, why: 'locked' };
  if (!id) return { ok: false, why: 'nosync' };
  return owners.includes(id) ? { ok: true, id } : { ok: false, why: 'forbidden' };
}
async function owner(request, env, url) {
  const a = await cloudAccess(request, env, url);
  if (a.ok) return a;
  return { ok: false, res: json({ error: a.why === 'locked' ? 'Audio generation is locked. Set OWNER_NS (see Settings → Cloud voices → owner id).' : 'This sync code is not allowed to use cloud audio.' }, 403) };
}

// ---------- usage meter (D1 when bound, else KV-like) ----------
// The monthly cap override is kept as a pseudo-type row, so it resets with the month like the meter.
const OVERRIDE = 'override';
const meterReads = {
  async meter(m) { const { [OVERRIDE]: o, ...used } = await this.all(m); return { used, override: !!o }; },
};
function usageStore(env) {
  if (env.DB) {
    let ready = false;
    const init = async () => { if (!ready) { await env.DB.prepare('CREATE TABLE IF NOT EXISTS tts_usage (month TEXT NOT NULL, type TEXT NOT NULL, chars INTEGER NOT NULL, PRIMARY KEY (month, type))').run(); ready = true; } };
    return {
      async all(m) { await init(); const { results } = await env.DB.prepare('SELECT type, chars FROM tts_usage WHERE month = ?').bind(m).all(); return Object.fromEntries(results.map(r => [r.type, r.chars])); },
      async add(m, type, n) { await init(); await env.DB.prepare('INSERT INTO tts_usage (month, type, chars) VALUES (?, ?, ?) ON CONFLICT (month, type) DO UPDATE SET chars = chars + excluded.chars').bind(m, type, n).run(); },
      async setOverride(m, on) { await init(); await env.DB.prepare('INSERT INTO tts_usage (month, type, chars) VALUES (?, ?, ?) ON CONFLICT (month, type) DO UPDATE SET chars = excluded.chars').bind(m, OVERRIDE, on ? 1 : 0).run(); },
      ...meterReads,
    };
  }
  const kv = env.STATE ?? env.CACHE;
  return {
    async all(m) { const raw = kv && await kv.get('usage:' + m); return raw ? JSON.parse(raw) : {}; },
    async add(m, type, n) { if (!kv) return; const cur = await this.all(m); cur[type] = (cur[type] ?? 0) + n; await kv.put('usage:' + m, JSON.stringify(cur), { expirationTtl: 120 * 24 * 3600 }); },
    async setOverride(m, on) { if (!kv) return; const cur = await this.all(m); cur[OVERRIDE] = on ? 1 : 0; await kv.put('usage:' + m, JSON.stringify(cur), { expirationTtl: 120 * 24 * 3600 }); },
    ...meterReads,
  };
}

// ---------- Ogg Opus helpers (no decoding: duration from the last page's granule position) ----------
export const isOgg = b => b.length > 4 && b[0] === 0x4f && b[1] === 0x67 && b[2] === 0x67 && b[3] === 0x53; // "OggS"
export function oggOpusDuration(b) {
  let preSkip = 0;
  for (let i = 0; i + 12 < b.length && i < 512; i++) // OpusHead: pre-skip is a little-endian u16 at +10
    if (b[i] === 0x4f && b[i + 1] === 0x70 && b[i + 2] === 0x75 && b[i + 3] === 0x73 && b[i + 4] === 0x48) { preSkip = b[i + 10] | (b[i + 11] << 8); break; }
  for (let i = b.length - 27; i >= 0; i--) {
    if (b[i] === 0x4f && b[i + 1] === 0x67 && b[i + 2] === 0x67 && b[i + 3] === 0x53) {
      let g = 0; for (let k = 7; k >= 0; k--) g = g * 256 + b[i + 6 + k];
      return Math.max(0, (g - preSkip) / 48000);
    }
  }
  return 0;
}

// ---------- plan resolution ----------
function profileFor(item, plan) {
  if (item.type !== 'dialogue') return plan.narrator;
  if (!item.speaker) return plan.dialogue;
  if (UNKNOWN.test(item.speaker.trim())) return plan.unknown;
  return plan.cast?.[item.speaker] ?? plan.dialogue;
}

export function resolveLines(chapter, plan, rules, fmt = 1) {
  const compiled = compileRules(rules ?? []);
  const items = [{ type: 'heading', text: chapter.title, i: -1 }, ...chapter.segments];
  const lines = [];
  const chars = {};
  for (const item of items) {
    if (item.type === 'break') { lines.push({ i: item.i, gap: GAP.break }); continue; }
    const text = applyRules(speakable(item.text), compiled);
    if (!text) { lines.push({ i: item.i, gap: GAP.silent }); continue; }
    if (leadsWithEllipsis(item.text) && lines.length) { const prev = lines[lines.length - 1]; if (prev.gap != null) prev.gap += LEAD_PAUSE; else prev.after += LEAD_PAUSE; }
    const p = profileFor(item, plan);
    if (!p?.voice) throw Object.assign(new Error(`No cloud voice set for ${item.speaker ?? item.type}`), { status: 400 });
    const type = voiceType(p.voice);
    if (!ALLOWED_TYPES.includes(type)) throw Object.assign(new Error(`Voice type not allowed: ${p.voice}`), { status: 400 });
    const pitch = supportsPitch(type) ? Math.max(-20, Math.min(20, +(p.pitch ?? 0))) : 0;
    const rate = Math.max(0.5, Math.min(2, +(p.rate ?? 1)));
    const texts = chunk(text, 1500);
    // gain is part of the line (and so of the cache key): changing loudness matching regenerates only affected audio.
    const gain = gainFor(p.voice);
    // fmt 2 (client can decode Ogg Opus): Chirp lines are fetched as Opus for clarity.
    const enc = fmt >= 2 && type === 'chirp3hd' ? { enc: 'opus' } : {};
    lines.push({ i: item.i, voice: p.voice, type, pitch, rate, ...(gain ? { gain } : {}), ...enc, texts, after: item.type === 'heading' ? GAP.heading : GAP.line });
    chars[type] = (chars[type] ?? 0) + texts.reduce((s, t) => s + t.length, 0);
  }
  return { lines, chars };
}

const partChars = lines => lines.reduce((acc, l) => { if (l.texts) acc[l.type] = (acc[l.type] ?? 0) + l.texts.reduce((s, t) => s + t.length, 0); return acc; }, {});

async function readyParts(env, base, n) {
  const listed = await env.AUDIO.list({ prefix: base + '/p' });
  const have = new Set((listed.objects ?? []).map(o => o.key).filter(k => k.endsWith('.json')));
  const out = [];
  for (let k = 0; k < n; k++) {
    if (!have.has(`${base}/p${k}.json`)) continue;
    const o = await env.AUDIO.get(`${base}/p${k}.json`);
    if (o) out.push(JSON.parse(await o.text()));
  }
  return out;
}

// ---------- routes ----------
export async function handleAudio(request, env, url, { loadChapter, cached }) {
  const path = url.pathname.replace(/\/+$/, '');
  if (!env.AUDIO) return json({ error: 'Audio storage (R2 binding AUDIO) is not configured.' }, 501);

  if (path === '/api/audio/whoami') {
    const code = request.headers.get('x-sync-code');
    if (!code) return json({ error: 'send x-sync-code' }, 400);
    return json({ ownerId: await ownerId(code), provider: provider(env).name });
  }

  // Serving audio: owner id in the query (audio elements can't send headers).
  const pm = path.match(/^\/api\/audio\/part\/(.+)\/p(\d+)\.(mp3|bin)$/);
  if (pm) {
    const a = await owner(request, env, url); if (!a.ok) return a.res;
    const obj = await env.AUDIO.get(`audio/${decodeURIComponent(pm[1])}/p${pm[2]}.${pm[3]}`);
    if (!obj) return json({ error: 'not generated yet' }, 404);
    return new Response(obj.body, { headers: { 'content-type': pm[3] === 'bin' ? 'application/octet-stream' : 'audio/mpeg', 'cache-control': 'private, max-age=31536000, immutable', 'access-control-allow-origin': '*' } });
  }

  const a = await owner(request, env, url); if (!a.ok) return a.res;
  const tts = provider(env);
  const usage = usageStore(env);

  if (path === '/api/audio/voices') {
    const { value } = await cached(env, `voices:${tts.name}`, 24 * 3600, () => tts.voices());
    return json({ provider: tts.name, voices: value });
  }

  if (path === '/api/audio/usage') {
    const m = monthKey();
    return json({ month: m, ...await usage.meter(m), caps: caps(env), provider: tts.name });
  }

  if (path === '/api/audio/override' && request.method === 'POST') {
    const { on } = await request.json();
    const m = monthKey();
    await usage.setOverride(m, !!on);
    return json({ month: m, ...await usage.meter(m), caps: caps(env), provider: tts.name });
  }

  if (path === '/api/audio/plan' && request.method === 'POST') {
    const { chapterId, plan, rules, fmt = 1 } = await request.json();
    const chapter = await loadChapter(chapterId);
    const { lines, chars } = resolveLines(chapter, plan, rules, +fmt);
    const profileHash = (await hex(JSON.stringify(lines))).slice(0, 16);
    const job = `${chapterId}/${chapter.contentHash}/${profileHash}`;
    const base = `audio/${job}`;
    const size = Math.max(4, Math.min(20, +(env.BATCH_SIZE ?? 12)));
    const parts = Math.ceil(lines.length / size);
    if (!(await env.AUDIO.head(`${base}/job.json`))) {
      await env.AUDIO.put(`${base}/job.json`, JSON.stringify({ chapterId, contentHash: chapter.contentHash, profileHash, size, parts, lines, chars, createdAt: Date.now() }), { httpMetadata: { contentType: 'application/json' } });
    }
    const m = monthKey();
    // contentHash: the version of the chapter the lines were planned from (the app checks it matches what it shows).
    return json({ job, contentHash: chapter.contentHash, parts, size, chars, ready: await readyParts(env, base, parts), usage: { month: m, ...await usage.meter(m), caps: caps(env) }, provider: tts.name });
  }

  if (path === '/api/audio/batch' && request.method === 'POST') {
    const { job, part } = await request.json();
    const base = `audio/${job}`;
    const done = await env.AUDIO.get(`${base}/p${part}.json`);
    if (done) return json(JSON.parse(await done.text()));
    const jo = await env.AUDIO.get(`${base}/job.json`);
    if (!jo) return json({ error: 'unknown job; call /api/audio/plan first' }, 404);
    const J = JSON.parse(await jo.text());
    const lines = J.lines.slice(part * J.size, (part + 1) * J.size);
    if (!lines.length) return json({ error: 'part out of range' }, 400);

    const m = monthKey(), { used, override } = await usage.meter(m), cap = caps(env);
    // Overflow to the identical twin voice (WaveNet ↔ Neural2) when one type's free allowance is used up.
    const { value: catalog } = await cached(env, `voices:${tts.name}`, 24 * 3600, () => tts.voices());
    const names = new Set(catalog.map(v => v.name));
    const run = {};
    for (const l of lines) {
      if (!l.texts) continue;
      const n = l.texts.reduce((s, t) => s + t.length, 0);
      const room = type => (cap[type] ?? 0) - (used[type] ?? 0) - (run[type] ?? 0);
      const twin = twinOf(l.voice);
      if (room(l.type) < n && twin && names.has(twin) && room(voiceType(twin)) >= n) { l.voice = twin; l.type = voiceType(twin); }
      run[l.type] = (run[l.type] ?? 0) + n;
    }
    // Hard cap: refuse before spending anything that would cross the free allowance (unless overridden this month).
    const need = partChars(lines);
    if (!override) for (const [type, n] of Object.entries(need)) {
      if ((used[type] ?? 0) + n > (cap[type] ?? 0)) return json({ error: 'quota', type, used: used[type] ?? 0, cap: cap[type] ?? 0, need: n }, 429);
    }

    // Byte offsets are recorded per line: Google returns 64 kbps (Neural2/WaveNet) and 32 kbps (Chirp)
    // frames, and browsers can't seek accurately inside mixed-bitrate MP3, so the player starts from
    // a byte slice at the line instead of seeking by time.
    const chunks = [], timings = [];
    let t = 0, b = 0, fmt = null;
    const spent = {};
    const add = (bytes, d) => { chunks.push(bytes); t += d; b += bytes.length; };
    const pushSilence = s => { const z = silence(fmt ?? MOCK_FORMAT, s); add(z.bytes, z.duration); };
    // Synthesize up to 4 clips at once (Workers allow 6 open connections), then assemble in order.
    const tasks = [];
    for (const l of lines) if (l.texts) for (const text of l.texts) tasks.push({ l, text });
    const clips = new Array(tasks.length);
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(4, tasks.length) }, async () => {
      while (next < tasks.length) {
        const k = next++, { l, text } = tasks[k];
        const raw = await tts.synth({ text, voice: l.voice, pitch: l.pitch, rate: l.rate, gain: l.gain ?? 0, enc: l.enc ?? 'mp3' });
        clips[k] = isOgg(raw) ? { opus: true, bytes: raw, duration: oggOpusDuration(raw) } : cleanFrames(raw);
        spent[l.type] = (spent[l.type] ?? 0) + text.length;
      }
    }));
    fmt = clips.find(x => x.format)?.format ?? null; // silence matches the real audio from the start
    if (clips.some(x => x.opus)) {
      // Mixed part (Opus Chirp lines + MP3 others): store the clips back to back with their start times;
      // the player decodes them on the device and plays lossless PCM. Gaps are just silence there.
      const segs = []; let c = 0, tt = 0, bb = 0; const parts = [];
      for (const l of lines) {
        if (l.gap) { timings.push({ i: l.i, start: tt, end: tt + l.gap, byte: 0 }); tt += l.gap; continue; }
        const start = tt;
        for (let n = 0; n < l.texts.length; n++) {
          const clip = clips[c++];
          if (!clip.opus && !clip.format) throw new Error(`no audio frames returned for line ${l.i}`);
          segs.push({ a: bb, b: bb + clip.bytes.length, t: +tt.toFixed(4), enc: clip.opus ? 'opus' : 'mp3' });
          parts.push(clip.bytes); bb += clip.bytes.length; tt += clip.duration;
        }
        timings.push({ i: l.i, start, end: tt, byte: 0 });
        tt += l.after;
      }
      for (const [type, n] of Object.entries(spent)) await usage.add(m, type, n);
      const info = { k: part, kind: 'mix', rate: 24000, duration: +tt.toFixed(3), bytes: bb, segs,
        lines: timings.map(x => ({ i: x.i, start: +x.start.toFixed(3), end: +x.end.toFixed(3), byte: 0 })), chars: spent };
      await env.AUDIO.put(`${base}/p${part}.bin`, concat(parts), { httpMetadata: { contentType: 'application/octet-stream' } });
      await env.AUDIO.put(`${base}/p${part}.json`, JSON.stringify(info), { httpMetadata: { contentType: 'application/json' } });
      return json(info);
    }
    let c = 0;
    for (const l of lines) {
      if (l.gap) { const start = t, byte = b; pushSilence(l.gap); timings.push({ i: l.i, start, end: t, byte }); continue; }
      const start = t, byte = b;
      for (let n = 0; n < l.texts.length; n++) {
        const clip = clips[c++];
        if (!clip.format) throw new Error(`no audio frames returned for line ${l.i}`);
        if (fmt && !sameFormat(fmt, clip.format)) throw new Error(`audio format changed mid-chapter (line ${l.i})`);
        add(clip.bytes, clip.duration);
      }
      timings.push({ i: l.i, start, end: t, byte });
      pushSilence(l.after);
    }
    for (const [type, n] of Object.entries(spent)) await usage.add(m, type, n);
    const info = { k: part, duration: +t.toFixed(3), bytes: b, lines: timings.map(x => ({ i: x.i, start: +x.start.toFixed(3), end: +x.end.toFixed(3), byte: x.byte })), chars: spent };
    await env.AUDIO.put(`${base}/p${part}.mp3`, concat(chunks), { httpMetadata: { contentType: 'audio/mpeg' } });
    await env.AUDIO.put(`${base}/p${part}.json`, JSON.stringify(info), { httpMetadata: { contentType: 'application/json' } });
    return json(info);
  }

  // Short preview for the cast screen's Test button (counts toward the meter like everything else).
  if (path === '/api/audio/sample' && request.method === 'POST') {
    const { voice, pitch = 0, rate = 1, text: raw = '', gain, enc } = await request.json();
    const type = voiceType(voice);
    if (!ALLOWED_TYPES.includes(type)) return json({ error: 'voice type not allowed' }, 400);
    const text = String(raw).slice(0, 200) || 'Testing.';
    const m = monthKey(), { used, override } = await usage.meter(m), cap = caps(env);
    let v = voice, vt = type;
    const over = t => (used[t] ?? 0) + text.length > (cap[t] ?? 0);
    if (over(vt) && twinOf(v) && !over(voiceType(twinOf(v)))) {
      const { value: catalog } = await cached(env, `voices:${tts.name}`, 24 * 3600, () => tts.voices());
      if (catalog.some(x => x.name === twinOf(v))) { v = twinOf(v); vt = voiceType(v); }
    }
    if (over(vt) && !override) return json({ error: 'quota', type: vt, used: used[vt] ?? 0, cap: cap[vt] ?? 0 }, 429);
    const bytes = await tts.synth({ text, voice: v, pitch: supportsPitch(vt) ? +pitch : 0, rate: +rate, enc: enc === 'opus' && vt === 'chirp3hd' ? 'opus' : 'mp3', ...(gain != null ? { gain: Math.max(-6, Math.min(10, +gain)) } : {}) });
    await usage.add(m, vt, text.length);
    return new Response(bytes, { headers: { 'content-type': isOgg(bytes) ? 'audio/ogg' : 'audio/mpeg', 'cache-control': 'no-store', 'access-control-allow-origin': '*' } });
  }

  if (path === '/api/audio/selftest' && request.method === 'POST') {
    const voices = await tts.voices();
    const pick = type => voices.find(v => v.type === type && /^en-US/.test(v.lang))?.name ?? voices.find(v => v.type === type)?.name;
    const text = 'Natsuki Subaru, testing the voice of the Royal Capital.';
    const tests = [
      { label: 'Neural2, pitch −6', voice: pick('neural2'), pitch: -6 },
      { label: 'Neural2, pitch +6', voice: pick('neural2'), pitch: 6 },
      { label: 'WaveNet, pitch +6', voice: pick('wavenet'), pitch: 6 },
      { label: 'Chirp 3: HD, no pitch', voice: pick('chirp3hd'), pitch: 0 },
      { label: 'Chirp 3: HD, pitch +6 requested', voice: pick('chirp3hd'), pitch: 6, forcePitch: true },
    ];
    const results = [];
    const m = monthKey();
    for (const x of tests) {
      if (!x.voice) { results.push({ ...x, ok: false, error: 'no voice of this type available' }); continue; }
      try {
        const raw = x.forcePitch && tts.rawSynth ? await tts.rawSynth({ text, voice: x.voice, pitch: x.pitch }) : await tts.synth({ text, voice: x.voice, pitch: x.pitch });
        await usage.add(m, voiceType(x.voice), text.length);
        const c = cleanFrames(raw);
        let b = ''; for (const byte of raw) b += String.fromCharCode(byte);
        results.push({ ...x, ok: true, bytes: raw.length, duration: +c.duration.toFixed(2), format: c.format && { sampleRate: c.format.sampleRate, bitrate: c.format.bitrate, mono: c.format.mono, version: c.format.version }, audio: btoa(b) });
      } catch (e) { results.push({ ...x, ok: false, error: e.message }); }
    }
    return json({ provider: tts.name, results });
  }

  return json({ error: 'not found' }, 404);
}
