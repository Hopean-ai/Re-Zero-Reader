// Read-aloud engine on top of the Web Speech API.
// Handles: per-line voices, chunking, pause/resume (cancel + restart, since native pause is
// unreliable on Chrome/iOS), stale-callback protection, and gaps for scene breaks.

import { leadsWithEllipsis, LEAD_PAUSE } from "./text.js";

export class Reader {
  constructor({ voiceFor, chunksFor, onIndex, onProgress, onEnd, onState }) {
    Object.assign(this, { voiceFor, chunksFor, onIndex, onProgress, onEnd, onState });
    this.synth = window.speechSynthesis;
    this.items = [];
    this.pos = 0;
    this.playing = false;
    this.gen = 0;          // bumps on every stop/seek so old utterance callbacks are ignored
    this.timer = null;
    this.rate = 1;
    this.voices = [];
    this.cal = {};         // voiceURI → measured characters/second at rate 1 (per device, learned while reading)
    this.trim = 1;         // user fine-tune on top of the automatic match
    this.onCalib = null;
  }

  // Device voices speak at very different natural speeds (often much faster than Google's voices), and
  // browsers map the rate value unevenly: Safari on iPhone slows down a lot below 1 but barely speeds up
  // above 1. So instead of assuming rate is proportional, each sentence is timed and a per-voice,
  // per-speed multiplier is nudged until the measured pace matches the cloud voices at the same setting.
  calKey(voice, want) { return `${voice?.voiceURI || 'default'}@${(Math.round(want * 4) / 4).toFixed(2)}`; }
  multiplier(voice, want) {
    const k = this.calKey(voice, want);
    if (this.cal[k]) return this.cal[k];
    // New speed for this voice: start from the nearest speed already learned for it.
    const pre = (voice?.voiceURI || 'default') + '@';
    let best = null, bd = 1e9;
    for (const [key, m] of Object.entries(this.cal)) {
      if (!key.startsWith(pre)) continue;
      const d = Math.abs(parseFloat(key.slice(pre.length)) - want);
      if (d < bd) { bd = d; best = m; }
    }
    return best ?? 1;
  }
  rateFor(prof) {
    const want = (prof.rate ?? 1) * this.rate;
    return { want, rate: clamp(want * this.multiplier(prof.voice, want) * this.trim, 0.1, 10) };
  }
  learn(voice, want, text, seconds) {
    if (text.length < 40 || seconds < 1 || seconds > 60) return;      // too short to time reliably, or stalled
    const cps = text.length / seconds;
    if (cps < 3 || cps > 80) return;
    const target = TARGET_CPS * want * this.trim;
    const k = this.calKey(voice, want), m = this.multiplier(voice, want);
    // Damped so it settles without overshooting; if several sentences in a row miss in the same
    // direction (the browser barely responds to rate changes), take bigger steps.
    const ratio = target / cps, dir = ratio > 1.04 ? 1 : ratio < 0.96 ? -1 : 0;
    this.streak ??= {};
    this.streak[k] = dir && Math.sign(this.streak[k] ?? 0) === dir ? (this.streak[k] ?? 0) + dir : dir;
    const boost = Math.min(4, 1 + Math.abs(this.streak[k]) - 1) || 1;
    const step = clamp(ratio ** (0.85 * boost), 0.5, 2.5);
    this.cal[k] = clamp(m * step, 0.15, 12);
    this.onCalib?.(this.cal);
  }

  get supported() { return !!this.synth; }

  load(items, pos = 0) { this.stop(); this.items = items; this.pos = Math.min(Math.max(pos, 0), Math.max(items.length - 1, 0)); }

  play(from = this.pos) {
    if (!this.supported || !this.items.length) return;
    const g = ++this.gen;
    clearTimeout(this.timer);
    // Only cancel when something is queued: calling cancel() then speak() in the same tick
    // drops the first utterance on some Chrome builds, and iOS needs the first speak()
    // to happen synchronously inside the tap handler.
    if (this.synth.speaking || this.synth.pending) this.synth.cancel();
    this.pos = from;
    this.setPlaying(true);
    this.speakItem(g, from);
  }

  pause() { this.gen++; clearTimeout(this.timer); clearInterval(this.ticker); this.synth?.cancel(); this.setPlaying(false); }
  stop() { this.pause(); }
  toggle() { this.playing ? this.pause() : this.play(); }

  seek(p) {
    p = Math.min(Math.max(p, 0), this.items.length - 1);
    if (this.playing) this.play(p); else { this.pos = p; this.onIndex?.(p, this.items[p]); }
  }
  step(d) { this.seek(this.pos + d); }

  setPlaying(v) { if (this.playing !== v) { this.playing = v; this.onState?.(v); } }

  speakItem(g, p) {
    if (g !== this.gen) return;
    if (p >= this.items.length) { this.setPlaying(false); this.onEnd?.(); return; }
    if (this.stopAfter != null && p > this.stopAfter) { // read up to that line: stop and stay on it
      const s = this.stopAfter; this.stopAfter = null; this.pause(); this.pos = s; this.onIndex?.(s, this.items[s]); return;
    }
    this.pos = p;
    const item = this.items[p];
    this.onIndex?.(p, item);
    const next = (delay = 0) => {
      if (g !== this.gen) return;
      if (delay) this.timer = setTimeout(() => this.speakItem(g, p + 1), delay);
      else this.speakItem(g, p + 1);
    };
    if (item.type === 'break') return next(1000 / this.rate);
    const chunks = this.chunksFor(item);
    if (!chunks.length) return next(500 / this.rate); // silent line like "――――"
    const prof = this.voiceFor(item);
    let k = 0, done = 0;
    const total = chunks.reduce((n, c) => n + c.length, 0);
    const speakChunk = () => {
      if (g !== this.gen) return;
      // Same pauses as the cloud audio (280 ms between lines, 800 ms after headings), scaled by speed.
      if (k >= chunks.length) return next(((item.type === 'heading' ? 800 : 280) + (leadsWithEllipsis(this.items[p + 1]?.text) ? LEAD_PAUSE * 1000 : 0)) / this.rate);
      const text = chunks[k++], before = done;
      done += text.length;
      const u = new SpeechSynthesisUtterance(text);
      // Network voices (Chrome's "Google …", Edge's "Online (Natural)") say nothing offline: the system voice reads instead.
      if (prof.voice && (prof.voice.localService !== false || navigator.onLine)) { u.voice = prof.voice; u.lang = prof.voice.lang; }
      u.pitch = clamp(prof.pitch ?? 1, 0, 2);
      const { want, rate } = this.rateFor(prof);
      u.rate = rate;
      let t0 = performance.now();
      // How far into the line the voice is (0–1), so a line taller than the screen can scroll as it's read:
      // estimated twice a second from the pace the voice is calibrated to, capped at the end of this chunk.
      const cps = TARGET_CPS * want * this.trim;
      u.onstart = () => {
        t0 = performance.now();
        clearInterval(this.ticker);
        if (g !== this.gen || !this.onProgress) return;
        const report = () => { if (g === this.gen) this.onProgress(p, (before + Math.min(text.length, (performance.now() - t0) / 1000 * cps)) / total); };
        report(); this.ticker = setInterval(report, 500);
      };
      u.onend = () => { clearInterval(this.ticker); if (g === this.gen) this.learn(prof.voice, want, text, (performance.now() - t0) / 1000); speakChunk(); };
      u.onerror = e => {
        if (g !== this.gen || e.error === 'interrupted' || e.error === 'canceled') return;
        console.warn('speech error', e.error); speakChunk();
      };
      this.synth.speak(u);
      // iOS occasionally leaves the queue paused after interruptions (calls, Siri).
      if (this.synth.paused) this.synth.resume();
    };
    speakChunk();
  }

  // One-off sample (cast screen "test" button). Stops the main reader.
  sample(text, prof) {
    this.pause();
    const u = new SpeechSynthesisUtterance(text);
    if (prof.voice) { u.voice = prof.voice; u.lang = prof.voice.lang; }
    u.pitch = clamp(prof.pitch ?? 1, 0, 2);
    u.rate = this.rateFor(prof).rate;
    this.synth.speak(u);
  }
}

// Google's WaveNet/Neural2/Chirp voices average about 15.7 characters per second at 1.0× (measured).
export const TARGET_CPS = 15.7;

const clamp = (x, a, b) => Math.min(b, Math.max(a, x));
