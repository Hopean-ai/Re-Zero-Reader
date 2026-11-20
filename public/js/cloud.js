// Phase 5: cloud voices. Plays server-generated chapter audio through a single <audio> element,
// which (unlike device speech) keeps playing with the iPhone screen locked and shows lock-screen
// controls. Same interface as Reader in speech.js so the app can switch engines freely.
//
// Generation is listening-driven: only the part being played plus a short lookahead (~3 parts,
// ≈ 6–10 min) is generated, so stopping early doesn't spend characters on unheard text.

import { silence, parseHeader, MOCK_FORMAT } from './mp3.js';
import { CHARACTERS, hash } from './voices.js';
import { OFFLINE } from './offline.js';

export const voiceType = (name = '') => /Chirp3-HD/i.test(name) ? 'chirp3hd' : /Neural2/i.test(name) ? 'neural2' : /Wavenet/i.test(name) ? 'wavenet' : 'other';
export const TYPE_LABEL = { wavenet: 'WaveNet', neural2: 'Neural2', chirp3hd: 'Chirp 3: HD' };
export const supportsPitch = type => type === 'wavenet' || type === 'neural2';
// Standout characters get Chirp 3: HD (most natural, no pitch control → each needs its own voice).
export const STANDOUT = ['Subaru', 'Emilia', 'Rem', 'Beatrice'];
const LOOKAHEAD = 3;
// Silence put in front of every freshly started slice. Browsers can drop the first moments of a new source
// while output (and the pitch-preserving time-stretch at non-1× speeds) warms up, which clipped the first
// words of the line; with a lead-in they drop silence instead. Left out at 2× and faster, where the pause
// stands out more than a clipped start.
const LEAD = 0.6, NO_LEAD_RATE = 2;
const OFFSETS = [0, 2, -2, 4, -3, 1, -1, 5, -4, 3]; // semitones

const silentUrl = (() => { let u; return () => u ??= URL.createObjectURL(new Blob([silence(MOCK_FORMAT, 0.25).bytes], { type: 'audio/mpeg' })); })();
const holdUrl = (() => { let u; return () => u ??= URL.createObjectURL(new Blob([silence(MOCK_FORMAT, 10).bytes], { type: 'audio/mpeg' })); })();
// iOS suspends a Home Screen app a few seconds after its audio pauses in the background, and the lock-screen
// Play button can't wake it again (WebKit bugs 198277, 261858). While paused in the background the element
// keeps playing silence so the app stays awake; Play then starts the real audio again from the current line.
const HOLD_MS = 30 * 60_000;
const homeScreenApp = () => navigator.standalone === true || matchMedia('(display-mode: standalone)').matches;

// ---------- automatic cloud casting (the updated voice plan) ----------
const genderOf = name => {
  name = name.replace(/^“(.+)”$|^"(.+)"$/, '$1$2'); // a quoted name (“Anastasia”: someone else under her name) takes her gender
  const key = Object.keys(CHARACTERS).find(k => name === k || name.startsWith(k + ' ') || name.endsWith(' ' + k));
  return key ? CHARACTERS[key] : '?';
};
const pickVoice = (pool, used, seed) => pool
  .map((v, k) => ({ v, k: (k + seed) % pool.length }))
  .sort((a, b) => (used(a.v.name) - used(b.v.name)) || (a.k - b.k))[0]?.v;

export function cloudRoleDefaults(voices) {
  const us = t => voices.filter(v => v.type === t && v.lang === 'en-US');
  const any = t => voices.filter(v => v.type === t);
  // Only WaveNet voices that have a Neural2 twin, so generation can overflow when WaveNet's free tier runs out.
  const hasTwin = v => voices.some(x => x.name === v.name.replace('-Wavenet-', '-Neural2-'));
  const wn = us('wavenet').filter(hasTwin).length ? us('wavenet').filter(hasTwin) : any('wavenet');
  const n2 = us('neural2').length ? us('neural2') : any('neural2');
  const narr = wn.find(v => v.gender === 'male') ?? wn[0] ?? n2[0];
  // WaveNet and Neural2 voices with the same letter sound identical, so WaveNet (4× cheaper) is used everywhere.
  const pool = wn.length ? wn : n2;
  const dlg = pool.find(v => v.gender === 'female') ?? pool[0] ?? narr;
  const unk = pool.find(v => v.gender === 'male' && v.name !== narr?.name) ?? pool[1] ?? dlg;
  return {
    narrator: { voice: narr?.name ?? '', pitch: 0, rate: 1 },
    dialogue: { voice: dlg?.name ?? '', pitch: 0, rate: 1 },
    unknown: { voice: unk?.name ?? '', pitch: -4, rate: 0.95 },
  };
}

export function cloudAutoCast(name, voices, existing = {}, narratorVoice = '') {
  const g = genderOf(name);
  const want = g === 'c' ? 'female' : g === 'f' ? 'female' : g === 'm' ? 'male' : null;
  const type = STANDOUT.includes(name) ? 'chirp3hd' : 'wavenet';
  const twin = narratorVoice.replace('-Neural2-', '-Wavenet-');
  const local = voices.filter(v => v.type === type && v.name !== narratorVoice && v.name !== twin
    && (type !== 'wavenet' || voices.some(x => x.name === v.name.replace('-Wavenet-', '-Neural2-'))));
  let pool = local.filter(v => v.lang === 'en-US' && (!want || v.gender === want));
  if (!pool.length) pool = local.filter(v => !want || v.gender === want);
  if (!pool.length) pool = local.length ? local : voices.filter(v => v.type === 'wavenet' || v.type === 'neural2');
  const others = Object.entries(existing).filter(([n]) => n !== name).map(([, p]) => p);
  const used = vn => others.filter(p => p.voice === vn).length;
  const v = pickVoice(pool, used, hash(name));
  if (!v) return { voice: '', pitch: 0, rate: 1, auto: true };
  if (!supportsPitch(v.type)) return { voice: v.name, pitch: 0, rate: 1, auto: true };
  const base = g === 'c' ? 3 : 0;
  const taken = others.filter(p => p.voice === v.name).map(p => p.pitch ?? 0);
  const off = OFFSETS.find(o => !taken.some(t => Math.abs(t - (base + o)) < 0.5)) ?? 0;
  return { voice: v.name, pitch: base + off, rate: 1, auto: true };
}

// ---------- Opus + mixed parts ----------
// Google only offers Chirp 3: HD MP3 at 32 kbps (muddy); Chirp lines are fetched as Ogg Opus instead
// when this device can decode it (Safari 18.4+, Chrome, Firefox, Edge). Mixed parts are decoded here and
// played as lossless 24 kHz PCM (WAV), which also makes starting at any line exact.
const TINY_OPUS = 'T2dnUwACAAAAAAAAAABlo5ZTAAAAAIdu6hMBE09wdXNIZWFkAQE4AYC7AAAAAABPZ2dTAAAAAAAAAAAAAGWjllMBAAAAZb2i7wE9T3B1c1RhZ3MMAAAATGF2ZjYyLjMuMTAwAQAAAB0AAABlbmNvZGVyPUxhdmM2Mi4xMS4xMDAgbGlib3B1c09nZ1MABHgMAAAAAAAAZaOWUwIAAAC5WGAhBAcGBgYIC+Y7I6tgCAissw7GCAissw7GCAissw7G';
let opusP = null;
export function canDecodeOpus() {
  return opusP ??= (async () => {
    try {
      const C = window.OfflineAudioContext || window.webkitOfflineAudioContext; if (!C) return false;
      const bin = Uint8Array.from(atob(TINY_OPUS), c => c.charCodeAt(0));
      const buf = await new C(1, 1, 24000).decodeAudioData(bin.buffer);
      return buf.length > 0;
    } catch { return false; }
  })();
}
function wavHeader(dataBytes, rate) {
  const h = new DataView(new ArrayBuffer(44)), w = (o, s) => [...s].forEach((c, k) => h.setUint8(o + k, c.charCodeAt(0)));
  w(0, 'RIFF'); h.setUint32(4, 36 + dataBytes, true); w(8, 'WAVE'); w(12, 'fmt '); h.setUint32(16, 16, true);
  h.setUint16(20, 1, true); h.setUint16(22, 1, true); h.setUint32(24, rate, true); h.setUint32(28, rate * 2, true);
  h.setUint16(32, 2, true); h.setUint16(34, 16, true); w(36, 'data'); h.setUint32(40, dataBytes, true);
  return h.buffer;
}
async function buildMixPcm(bytes, info) {
  const C = window.OfflineAudioContext || window.webkitOfflineAudioContext;
  const rate = info.rate || 24000, ctx = new C(1, 1, rate);
  const out = new Float32Array(Math.ceil((info.duration + 0.5) * rate));
  for (const s of info.segs) {
    const buf = await ctx.decodeAudioData(bytes.slice(s.a, s.b).buffer);
    const ch = buf.getChannelData(0), at = Math.round(s.t * rate);
    for (let j = 0; j < ch.length && at + j < out.length; j++) out[at + j] += ch[j];   // padding overlaps are ~silence
  }
  const n = Math.ceil(info.duration * rate), pcm = new Int16Array(n);
  for (let j = 0; j < n; j++) { const v = Math.max(-1, Math.min(1, out[j])); pcm[j] = v < 0 ? v * 0x8000 : v * 0x7fff; }
  return { pcm: new Blob([pcm.buffer]), rate };
}

// ---------- per-chapter generation job ----------
class Job {
  constructor(player, chapter) { this.p = player; this.chapter = chapter; this.ready = new Map(); this.pending = new Map(); this.blobs = new Map(); }
  init() {
    return this.initP ??= Promise.resolve(this.p.planFor(this.chapter))
      .then(async plan => this.p.post('/audio/plan', { chapterId: this.chapter.id, plan, rules: this.p.rules(), fmt: (await canDecodeOpus()) ? 2 : 1 }))
      .then(r => {
        // The server planned another version of this chapter than the one on screen (the parser changed since it was
        // loaded): its line numbers wouldn't match the page, so the app loads that version first.
        if (r.contentHash && this.chapter.contentHash && r.contentHash !== this.chapter.contentHash) throw Object.assign(new Error('This chapter was updated'), { stale: r.contentHash });
        Object.assign(this, { id: r.job, parts: r.parts, size: r.size, chars: r.chars }); for (const x of r.ready) this.ready.set(x.k, x); this.p.status(this); this.p.onUsage?.(r.usage); return this;
      })
      .catch(async e => {
        // No network (or no answer): a chapter downloaded for offline plays the audio it was downloaded with.
        const saved = !e.stale && await this.p.savedPlan?.(this.chapter);
        if (saved) { this.offline = true; Object.assign(this, { id: saved.job, parts: saved.parts, size: saved.size, chars: saved.chars }); for (const x of saved.ready) this.ready.set(x.k, x); this.p.status(this); return this; }
        this.initP = null; throw e;
      });
  }
  partUrl(k) { return `${this.p.api}/audio/part/${this.id}/p${k}.${this.ready.get(k)?.kind === 'mix' ? 'bin' : 'mp3'}?o=${encodeURIComponent(this.p.ownerId ?? '')}`; }
  part(k) {
    if (this.ready.has(k)) return Promise.resolve(this.ready.get(k));
    if (!this.pending.has(k)) {
      this.pending.set(k, this.p.post('/audio/batch', { job: this.id, part: k })
        .then(info => { this.ready.set(k, info); this.pending.delete(k); this.p.status(this); return info; })
        .catch(e => { this.pending.delete(k); throw e; }));
    }
    return this.pending.get(k);
  }
  blob(k) {
    if (!this.blobs.has(k)) {
      const mix = this.ready.get(k)?.kind === 'mix';
      this.blobs.set(k, fetch(this.partUrl(k))
        .then(r => { if (!r.ok) throw new Error(`audio ${r.status}`); return mix ? r.arrayBuffer() : r.blob(); })
        .then(b => mix ? buildMixPcm(new Uint8Array(b), this.ready.get(k)) : new Blob([b], { type: 'audio/mpeg' }))
        .catch(e => { this.blobs.delete(k); throw e; }));
    }
    return this.blobs.get(k);
  }
  prefetch(from) {
    for (let k = from; k < Math.min(this.parts, from + LOOKAHEAD); k++) this.part(k).then(() => k <= from + 1 && this.blob(k)).catch(() => {});
  }
  // Mixed parts are kept as decoded PCM (~3 MB a minute), so a whole chapter adds up to 100+ MB. iOS
  // answers that kind of memory pressure by stopping playback and dropping painted layers, so only the
  // part before, the current one and the lookahead are kept; anything else is downloaded again if needed.
  evict(k) { for (const key of this.blobs.keys()) if (key < k - 1 || key > k + LOOKAHEAD) this.blobs.delete(key); }
  get readyCount() { return this.ready.size; }
  dispose() { this.blobs.clear(); }
}

export class CloudPlayer {
  constructor(opts) {
    Object.assign(this, opts); // api, code(), planFor(ch), rules(), canHold(), onIndex, onEnd, onState, onFallback, onStale, onStatus, onUsage, onNearEnd
    this.items = []; this.pos = 0; this.playing = false; this.gen = 0; this._rate = 1;
    this.jobs = new Map(); this.cur = null; this.switching = false; this.internalAt = 0;
    const a = this.audio = new Audio();
    a.preload = 'auto'; a.preservesPitch = true; a.setAttribute('playsinline', '');
    a.addEventListener('timeupdate', () => this.tick());
    a.addEventListener('ended', () => this.onPartEnded());
    // Media events arrive asynchronously, so pauses we caused ourselves are recognized by time.
    // Anything else (headphones unplugged, phone call, Siri) is an outside pause and is respected.
    const ours = () => this.switching || Date.now() - this.internalAt < 1500;
    a.addEventListener('pause', () => { if (this.playing && !a.ended && !ours()) { this.resumeAt = this.cur ? { pos: this.pos, cur: this.cur, t: a.currentTime } : null; this.gen++; this.setPlaying(false); } });
    a.addEventListener('play', () => {
      if (this.playing || this.held || ours()) return;
      if (a.loop) this.quiet();                  // stray silence (e.g. iOS restarting it on return): not playback
      else if (this.cur) this.setPlaying(true);
    });
    document.addEventListener('visibilitychange', () => { if (document.hidden) { if (!this.playing) this.hold(); } else this.letGo(); });
  }
  get supported() { return true; }
  get rate() { return this._rate; }
  set rate(v) { this._rate = v; this.audio.playbackRate = v; }

  async post(path, body) {
    const r = await fetch(this.api + path, { method: 'POST', headers: { 'content-type': 'application/json', 'x-sync-code': this.code() ?? '' }, body: JSON.stringify(body) });
    const j = await r.json().catch(() => ({ error: r.statusText }));
    if (!r.ok || j.error) throw Object.assign(new Error(j.error === 'quota' ? `Free ${TYPE_LABEL[j.type] ?? j.type} characters for this month are used up` : j.error || r.statusText), { status: r.status, info: j });
    return j;
  }
  status(job) { if (job === this.job) this.onStatus?.({ ready: job.readyCount, parts: job.parts, chars: job.chars }); }

  jobFor(chapter) {
    // Plan depends on current cast/rules; a fresh Job is created whenever load() is called again.
    if (!this.jobs.has(chapter.id)) this.jobs.set(chapter.id, new Job(this, chapter));
    return this.jobs.get(chapter.id);
  }
  load(items, pos = 0, chapter) {
    this.stop();
    this.items = items; this.pos = Math.min(Math.max(pos, 0), Math.max(items.length - 1, 0));
    if (chapter) {
      for (const [id, j] of this.jobs) if (id !== chapter.id && id !== chapter.nextId) { j.dispose(); this.jobs.delete(id); }
      this.chapter = chapter; this.job = this.jobFor(chapter);
    }
  }
  // Voices changed: drop old audio, and make the next play start fresh at the current line (not resume the old take).
  invalidate() { for (const j of this.jobs.values()) j.dispose(); this.jobs.clear(); this.resumeAt = null; if (this.chapter) this.job = this.jobFor(this.chapter); }

  play(from = this.pos) {
    if (!this.items.length || !this.job) return;
    this.stopSample();
    const held = this.held; this.letGo(true); // held: silence keeps playing until the real audio replaces it
    const g = ++this.gen;
    from = Math.min(Math.max(from, 0), this.items.length - 1);
    const r = this.resumeAt; this.resumeAt = null;
    if (r && !held && r.pos === from && this.cur === r.cur && this.audio.src) { // resume mid-line (element keeps its position)
      this.setPlaying(true);
      this.switching = true;
      this.audio.playbackRate = this._rate;
      this.audio.play().catch(e => this.fail(g, e)).finally(() => { this.switching = false; });
      return;
    }
    this.pos = from; this.setPlaying(true); this.onIndex?.(from, this.items[from]);
    // iOS only lets audio start inside a tap; unlock the element synchronously, then load.
    this.seeking = true; // ignore timeupdates from the old clip until the new position is playing
    // Silence keeps the element playing while the audio is prepared, so locking the phone meanwhile doesn't stop it.
    this.bridge().catch(() => {}); this.unlocked = true;
    this.startAt(g, from).catch(e => this.fail(g, e));
  }
  async startAt(g, p) {
    this.busy(true);
    const job = await this.job.init();
    if (g !== this.gen) return;
    await this.startPart(g, job, Math.floor(p / job.size), this.items[p]?.i);
  }
  async startPart(g, job, k, seekI) {
    if (!job.ready.has(k)) this.bridge().catch(() => {});
    this.busy(true);
    const info = await job.part(k);
    const url = await job.blob(k);
    if (g !== this.gen) return;
    this.busy(false);
    job.prefetch(k + 1);
    if (k >= job.parts - 2) this.onNearEnd?.();
    this.cur = { job, k, info };
    job.evict(k);
    const a = this.audio;
    const line = seekI == null ? null : info.lines.find(l => l.i === seekI);
    const byte = line?.byte ?? 0;
    const leadIn = this._rate >= NO_LEAD_RATE ? 0 : LEAD;
    // Reading only up to line stopAfter: the clip ends where the next line begins (after the pause that follows
    // it), so the audio itself stops there and 'ended' fires on time even with the screen locked.
    const si = this.stopAfter != null ? info.lines.findIndex(l => l.i === this.items[this.stopAfter]?.i) : -1;
    const cut = si >= 0 ? info.lines[si + 1] : null;
    const key = `${job.id}/${k}@${line ? line.i : "start"}+${leadIn}${cut ? `-${cut.i}` : ''}`;
    this.switching = true; this.internalAt = Date.now();
    try {
      if (a.dataset.key !== key || a.ended || !a.src) {
        // Start exactly at the line: a byte slice of the part (no time-seeking inside mixed-bitrate MP3).
        // Mixed parts are PCM: a WAV header plus the samples from the line onward.
        let blob, lead = 0;
        if (url.pcm) {
          const from = Math.round((line?.start ?? 0) * url.rate) * 2, rest = url.pcm.slice(from, cut ? Math.round(cut.start * url.rate) * 2 : undefined), pad = new Uint8Array(Math.round(leadIn * url.rate) * 2);
          lead = pad.length / 2 / url.rate;
          blob = new Blob([wavHeader(pad.length + rest.size, url.rate), pad, rest], { type: 'audio/wav' });
        } else {
          // Silent frames in the part's own format (read from the slice's first frame header).
          const raw = new Uint8Array(await url.slice(byte, byte + 4).arrayBuffer()), fmt = parseHeader(raw, 0);
          const pad = leadIn ? silence(fmt && { ...fmt, raw }, leadIn) : { bytes: new Uint8Array(0), duration: 0 };
          lead = pad.duration;
          blob = new Blob([pad.bytes, byte || cut ? url.slice(byte, cut ? cut.byte : url.size) : url], { type: 'audio/mpeg' });
        }
        if (g !== this.gen) return;
        const src = URL.createObjectURL(blob);
        if (this.srcUrl) URL.revokeObjectURL(this.srcUrl);
        this.srcUrl = src; a.loop = false; a.src = src; a.dataset.key = key;
        this.offset = line?.start ?? 0; this.lead = lead;
        await new Promise((res, rej) => { a.addEventListener('loadedmetadata', res, { once: true }); a.addEventListener('error', () => rej(new Error('audio failed to load')), { once: true }); });
      } else a.currentTime = 0; // same slice: replay from its start
      if (g !== this.gen) return;
      a.playbackRate = this._rate;
      await a.play();
      this.seeking = false;
    } finally { this.switching = false; this.internalAt = Date.now(); }
  }
  tick() {
    if (!this.playing || !this.cur || this.seeking || this.audio.loop) return; // loop = silence while preparing
    const t = Math.max(0, this.audio.currentTime - (this.lead ?? 0)) + (this.offset ?? 0), lines = this.cur.info.lines;
    let k = 0;
    while (k + 1 < lines.length && lines[k + 1].start <= t + 0.05) k++;
    const cur = lines[k];
    const p = this.items.findIndex(s => s.i === cur.i);
    // Read up to line stopAfter (its clip is cut to end there, see startPart): if a later line shows anyway, stop.
    if (this.stopAfter != null && p > this.stopAfter) return this.stopAt(this.stopAfter);
    if (p >= 0 && p !== this.pos) { this.pos = p; this.onIndex?.(p, this.items[p]); }
    // How far into the line the audio is (0–1), so a line taller than the screen can scroll as it's read.
    if (p >= 0 && this.onProgress) {
      const end = lines[k + 1]?.start ?? (this.audio.duration - (this.lead ?? 0) + (this.offset ?? 0));
      const len = end - cur.start;
      if (len > 0) this.onProgress(p, Math.min(1, Math.max(0, (t - cur.start) / len)));
    }
  }
  onPartEnded() {
    if (!this.playing || !this.cur) return;
    if (this.stopAfter != null && this.pos >= this.stopAfter) return this.stopAt(this.stopAfter);
    const { job, k } = this.cur;
    if (k + 1 < job.parts) { const g = this.gen; this.startPart(g, job, k + 1, null).catch(e => this.fail(g, e)); }
    else { this.setPlaying(false); this.cur = null; this.onEnd?.(); }
  }
  pause() { if (this.playing && this.cur) this.resumeAt = { pos: this.pos, cur: this.cur, t: this.audio.currentTime }; this.gen++; this.quiet(); this.setPlaying(false); this.stopSample(); this.busy(false); this.hold(); }
  stop() { this.pause(); this.cur = null; this.resumeAt = null; }
  stopAt(p) { this.stopAfter = null; this.pause(); this.resumeAt = null; this.pos = p; this.onIndex?.(p, this.items[p]); } // Play then starts at line p again
  // Keep the app awake while paused in the background (see HOLD_MS). Runs inside the lock-screen Pause
  // handler, which is what lets the element start playing silence there.
  hold() {
    if (this.canHold?.() === false) return this.letGo(); // turned off in Settings, or device voices are in use
    if (this.held || !this.unlocked || !document.hidden || !homeScreenApp()) return;
    this.held = true; this.resumeAt = null; // the clip is replaced, so Play restarts at the current line
    const t = this.holdT = setTimeout(() => this.letGo(), HOLD_MS);
    this.bridge().catch(() => { if (this.holdT === t) this.letGo(); });
  }
  letGo(keepPlaying = false) {
    if (!this.held) return;
    this.held = false; clearTimeout(this.holdT); this.holdT = null;
    if (!keepPlaying) { this.audio.loop = false; this.quiet(); }
  }
  // Loop silence on the element. iOS only lets audio start inside a tap (or lock-screen button) and freezes a
  // Home Screen app soon after its audio stops in the background, so an element that keeps playing is what lets
  // the real audio start later with the phone locked. Called from inside the tap; the real clip replaces it.
  bridge() {
    const a = this.audio;
    if (a.loop && !a.paused) return Promise.resolve(); // already playing silence
    this.switching = true; this.internalAt = Date.now();
    a.loop = true; a.src = holdUrl(); delete a.dataset.key;
    return a.play().finally(() => { this.switching = false; this.internalAt = Date.now(); });
  }
  toggle() { this.playing ? this.pause() : this.play(); }
  seek(p) {
    p = Math.min(Math.max(p, 0), this.items.length - 1);
    if (this.playing) this.play(p); else { this.pos = p; this.onIndex?.(p, this.items[p]); }
  }
  step(d) { this.seek(this.pos + d); }
  setPlaying(v) { if (this.playing !== v) { this.playing = v; this.onState?.(v); } }
  // "Preparing audio…" for any wait (plan, generation, download/decoding, test clips). Shown after a
  // short delay so instant loads don't flicker.
  busy(on) {
    clearTimeout(this.busyT);
    if (on) { if (!this.busyOn) this.busyT = setTimeout(() => { this.busyOn = true; this.onBuffering?.(true); }, 200); }
    else if (this.busyOn) { this.busyOn = false; this.onBuffering?.(false); }
  }
  // Test clips and chapter playback never overlap: starting either stops the other.
  stopSample() {
    this.sampleGen = (this.sampleGen ?? 0) + 1;
    if (this.sampleEl && !this.sampleEl.paused) this.sampleEl.pause();
  }
  quiet() { this.internalAt = Date.now(); this.audio.pause(); }
  fail(g, e) {
    if (g !== this.gen) return;
    this.quiet();
    this.busy(false);
    this.setPlaying(false);
    if (e.stale && this.chapter) return this.dropStale(this.chapter, e.stale);
    this.onFallback?.(e);
  }
  dropStale(chapter, hash) { this.jobs.get(chapter.id)?.dispose(); this.jobs.delete(chapter.id); this.onStale?.(chapter, hash); }

  // Warm the next chapter so auto-advance starts instantly (also on the lock screen).
  prefetchChapter(chapter) {
    if (!chapter || this.jobs.has(chapter.id) && this.jobs.get(chapter.id).initP) return;
    const j = this.jobFor(chapter);
    j.init().then(() => j.part(0)).then(() => j.blob(0)).catch(e => { if (e.stale) this.dropStale(chapter, e.stale); });
  }

  // Chapters → Download: generates every part of the chapter's audio (with the voices this device uses now) and keeps
  // the files in the offline cache. onPart(k done, parts, bytes). Returns the plan the player needs to start offline.
  async download(chapter, onPart) {
    const job = new Job(this, chapter);
    await job.init();
    if (job.offline) throw new Error('No connection');
    const cache = await caches.open(OFFLINE);
    for (let k = 0; k < job.parts; k++) {
      await job.part(k);
      const url = job.partUrl(k), key = new URL(url, location.href); key.search = '';
      if (window.rzrDesktop) {               // the desktop program keeps audio as files in its folder instead
        const r = await fetch(url, { headers: { 'x-rzr-download': '1' } });
        if (!r.ok) throw new Error(`audio ${r.status}`);
        onPart?.(k + 1, job.parts, (await r.blob()).size);
        continue;
      }
      let hit = await cache.match(key.href);
      if (!hit) {
        const r = await fetch(url);
        if (!r.ok) throw new Error(`audio ${r.status}`);
        await cache.put(key.href, r.clone());
        hit = r;
      }
      onPart?.(k + 1, job.parts, +(hit.headers.get('content-length') ?? 0) || (await hit.blob()).size);
    }
    return { job: job.id, contentHash: chapter.contentHash, parts: job.parts, size: job.size, chars: job.chars, ready: [...job.ready.values()] };
  }

  async sample(text, prof) {
    this.pause();                                   // also stops any earlier test clip
    const tok = this.sampleGen;
    // One reusable element, unlocked inside the tap (iOS only lets audio start from a gesture).
    const el = this.sampleEl ??= Object.assign(new Audio(), { preload: 'auto' });
    if (!this.sampleUnlocked) { el.src = silentUrl(); el.play().catch(() => {}); this.sampleUnlocked = true; }
    this.busy(true);
    try {
      const enc = (await canDecodeOpus()) ? 'opus' : 'mp3';
      const r = await fetch(this.api + '/audio/sample', { method: 'POST', headers: { 'content-type': 'application/json', 'x-sync-code': this.code() ?? '' }, body: JSON.stringify({ text, ...prof, enc }) });
      if (!r.ok) { const j = await r.json().catch(() => ({})); throw Object.assign(new Error(j.error === 'quota' ? 'Monthly free characters used up for this voice type' : j.error || r.statusText), { status: r.status, info: j }); }
      const blob = await r.blob();
      if (tok !== this.sampleGen || this.playing) return;   // superseded by playback or another test
      if (this.sampleUrl) URL.revokeObjectURL(this.sampleUrl);
      el.src = this.sampleUrl = URL.createObjectURL(blob);
      el.playbackRate = 1;
      await el.play();
    } finally { if (tok === this.sampleGen) this.busy(false); }
  }

}
