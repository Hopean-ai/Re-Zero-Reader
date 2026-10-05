// Cloud TTS providers. Google is the real one; "mock" produces correctly-timed silence so the
// whole pipeline (stitching, timings, playback, quota meter) can be tested without an API key.

import { MOCK_FORMAT, silence } from './mp3.js';

// Voice type from a Google voice name, e.g. en-US-Neural2-F, en-US-Wavenet-D, en-US-Chirp3-HD-Charon.
export function voiceType(name = '') {
  if (/Chirp3-HD/i.test(name)) return 'chirp3hd';
  if (/Chirp-HD/i.test(name)) return 'chirphd';
  if (/Neural2/i.test(name)) return 'neural2';
  if (/Wavenet/i.test(name)) return 'wavenet';
  if (/Studio/i.test(name)) return 'studio';
  if (/Polyglot/i.test(name)) return 'polyglot';
  if (/Standard/i.test(name)) return 'standard';
  return 'other';
}
export const TYPE_LABEL = { wavenet: 'WaveNet', neural2: 'Neural2', chirp3hd: 'Chirp 3: HD', standard: 'Standard', studio: 'Studio', polyglot: 'Polyglot', chirphd: 'Chirp HD', other: 'Other' };
// Pitch is honored by SSML-capable voice types; Chirp 3: HD rejects/ignores it (per Google docs).
export const supportsPitch = type => ['wavenet', 'neural2', 'standard', 'polyglot'].includes(type);
// Only types in the updated plan are allowed (keeps costs predictable).
export const ALLOWED_TYPES = ['wavenet', 'neural2', 'chirp3hd'];

// Monthly free characters per type. WaveNet is 1M here (Google's pages disagree: 1M vs 4M);
// override with env FREE_CAPS='{"wavenet":4000000}' once the billing report confirms.
export const DEFAULT_FREE = { wavenet: 1_000_000, neural2: 1_000_000, chirp3hd: 1_000_000, standard: 4_000_000 };
export function caps(env) {
  let over = {};
  try { over = env.FREE_CAPS ? JSON.parse(env.FREE_CAPS) : {}; } catch {}
  const margin = +(env.CAP_MARGIN ?? 0.9);
  const free = { ...DEFAULT_FREE, ...over };
  return Object.fromEntries(Object.entries(free).map(([k, v]) => [k, Math.floor(v * margin)]));
}

// Google serves identical audio for same-letter WaveNet and Neural2 voices (measured: en-US-Wavenet-C
// and en-US-Neural2-C decode to the same samples, with and without pitch). That makes them
// interchangeable for quota purposes: WaveNet first ($4/1M), Neural2 twin once WaveNet's free
// allowance is used up. Not documented by Google, so the twin is only used when it exists.
// Loudness matching. Google's Chirp 3: HD voices come out 4–7 dB quieter than WaveNet/Neural2
// (measured: WaveNet ≈ −18.7 LUFS, Chirp −22 to −26 LUFS depending on the voice). volumeGainDb
// brings each Chirp voice up to the WaveNet level. Values measured per voice; others use the average.
export const CHIRP_GAIN = {'Achernar':  6,  'Achird':  4.0,  'Algenib':  6.5,  'Algieba':  4.5,  'Alnilam':  4.5,  'Aoede':  5.5,  'Autonoe':  8.0,  'Callirrhoe':  6.0,  'Charon':  1.5,  'Despina':  3.5,  'Enceladus':  6.0,  'Erinome':  5.0,  'Fenrir':  7.0,  'Gacrux':  5.5,  'Iapetus':  9.0,  'Kore':  4.5,  'Laomedeia':  6.5,  'Leda':  9,  'Orus':  5.0,  'Puck':  6.5,  'Pulcherrima':  2.5,  'Rasalgethi':  8.5,  'Sadachbia':  9.0,  'Sadaltager':  7.0,  'Schedar':  7.0,  'Sulafat':  5,  'Umbriel':  6.5,  'Vindemiatrix':  8.0,  'Zephyr':  10.0,  'Zubenelgenubi':  8.5};
export const CHIRP_GAIN_DEFAULT = 5;
export const gainFor = (voice = '') => voiceType(voice) === 'chirp3hd' ? (CHIRP_GAIN[voice.split('-').pop()] ?? CHIRP_GAIN_DEFAULT) : 0;

export const twinOf = name => /-Wavenet-/.test(name) ? name.replace('-Wavenet-', '-Neural2-') : /-Neural2-/.test(name) ? name.replace('-Neural2-', '-Wavenet-') : null;

export function provider(env) {
  if (env.TTS_PROVIDER === 'mock' || !env.GOOGLE_TTS_KEY && env.TTS_PROVIDER !== 'google') return mockProvider();
  return googleProvider(env);
}

function b64ToBytes(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let k = 0; k < bin.length; k++) out[k] = bin.charCodeAt(k);
  return out;
}

function googleProvider(env) {
  // TTS_BASE_URL/TTS_PROXY_KEY: optional key-injecting proxy (used in local testing); production sends the key directly.
  const base = (env.TTS_BASE_URL ?? 'https://texttospeech.googleapis.com').replace(/\/+$/, '') + '/v1';
  const headers = { 'content-type': 'application/json', ...(env.GOOGLE_TTS_KEY ? { 'x-goog-api-key': env.GOOGLE_TTS_KEY } : {}), ...(env.TTS_PROXY_KEY ? { 'x-api-key': env.TTS_PROXY_KEY } : {}) };
  return {
    name: 'google',
    async voices() {
      const r = await fetch(`${base}/voices?languageCode=en`, { headers });
      const j = await r.json();
      if (!r.ok) throw new Error(j.error?.message ?? `voices ${r.status}`);
      return (j.voices ?? [])
        .filter(v => v.languageCodes.some(l => /^en-/.test(l)))
        .map(v => ({ name: v.name, lang: v.languageCodes[0], gender: (v.ssmlGender ?? '').toLowerCase(), type: voiceType(v.name) }))
        .filter(v => ALLOWED_TYPES.includes(v.type));
    },
    // Setup test only: sends pitch even for Chirp 3: HD to see whether Google rejects or ignores it.
    async rawSynth({ text, voice, pitch }) {
      const body = { input: { text }, voice: { languageCode: voice.split('-').slice(0, 2).join('-'), name: voice }, audioConfig: { audioEncoding: 'MP3', sampleRateHertz: 24000, pitch } };
      const r = await fetch(`${base}/text:synthesize`, { method: 'POST', headers, body: JSON.stringify(body) });
      const j = await r.json();
      if (!r.ok) throw new Error(j.error?.message ?? `synthesize ${r.status}`);
      return b64ToBytes(j.audioContent);
    },
    // Returns MP3 bytes. Text input only (SSML tags are billable; plain text keeps cost = characters).
    // enc 'opus': Ogg Opus at 48 kHz. Google only offers Chirp 3: HD MP3 at 32 kbps, which cuts the
    // 8–12 kHz band by ~16 dB (sounds muddy); its Opus output keeps it (measured).
    async synth({ text, voice, pitch = 0, rate = 1, gain = gainFor(voice), enc = 'mp3' }) {
      const type = voiceType(voice);
      const audioConfig = enc === 'opus' ? { audioEncoding: 'OGG_OPUS', speakingRate: rate } : { audioEncoding: 'MP3', sampleRateHertz: 24000, speakingRate: rate };
      if (supportsPitch(type) && pitch) audioConfig.pitch = pitch;
      if (gain) audioConfig.volumeGainDb = gain;
      const body = { input: { text }, voice: { languageCode: voice.split('-').slice(0, 2).join('-'), name: voice }, audioConfig };
      let lastErr;
      for (let attempt = 0; attempt < 4; attempt++) {
        const r = await fetch(`${base}/text:synthesize`, { method: 'POST', headers, body: JSON.stringify(body) });
        if (r.ok) return b64ToBytes((await r.json()).audioContent);
        const j = await r.json().catch(() => ({}));
        lastErr = new Error(j.error?.message ?? `synthesize ${r.status}`);
        lastErr.status = r.status;
        if (r.status !== 429 && r.status < 500) break;               // only retry rate limits / server errors
        await new Promise(res => setTimeout(res, 800 * 2 ** attempt));
      }
      throw lastErr;
    },
  };
}

// ~15 characters per second ≈ 900/min, close to natural narration at 1×.
function mockProvider() {
  const voices = [];
  for (const [type, label] of [['wavenet', 'Wavenet'], ['neural2', 'Neural2'], ['chirp3hd', 'Chirp3-HD']]) {
    const names = type === 'chirp3hd' ? ['Charon', 'Kore', 'Puck', 'Aoede', 'Fenrir', 'Leda', 'Orus', 'Zephyr'] : ['A', 'C', 'D', 'F', 'H', 'I', 'J'];
    names.forEach((n, k) => voices.push({ name: `en-US-${label}-${n}`, lang: 'en-US', gender: k % 2 ? 'female' : 'male', type }));
  }
  return {
    name: 'mock',
    async voices() { return voices; },
    async synth({ text, rate = 1 }) {
      // Valid MP3 (silent) with a realistic duration; a fake Xing frame is prepended to exercise stripping.
      const s = silence(MOCK_FORMAT, Math.max(0.3, text.length / 15 / rate)).bytes;
      const xing = new Uint8Array(96); xing.set(MOCK_FORMAT.raw); xing.set([0x58, 0x69, 0x6e, 0x67], 4 + 9);
      const out = new Uint8Array(xing.length + s.length); out.set(xing); out.set(s, xing.length);
      return out;
    },
  };
}
