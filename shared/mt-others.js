// Other machine-translation services, for comparing them with DeepL (scripts/mtl.mjs eval --engine …):
// Google Cloud Translation (v2, API key), Azure Translator (v3) and Amazon Translate (SigV4-signed).
//
// translateLines(engine, env, lines) → English lines, one per Japanese line. Lines go in chunks joined by
// newlines, so each line is translated with its neighbours as context; a chunk whose reply doesn't line up with
// it (`misaligned`) is translated again in small groups, then line by line.

import { isSeparator } from './parse.js';
import { speechOf } from './labels.js';
import { plain, polish, speechText, wordless } from './deepl.js';

const CHUNK_CHARS = 3000;                      // Amazon's limit is 10,000 bytes a request (3 bytes a kana/kanji)
const GROUP_LINES = 6;                         // a chunk that came back slid is sent again in groups this size

// Free characters a month (Amazon's only for the first 12 months: set MTL_AWS_FREE_CHARS=0 after that).
// MTL_GOOGLE_FREE_CHARS, MTL_AZURE_FREE_CHARS and MTL_AWS_FREE_CHARS override them.
export const FREE_CHARS = { google: 500_000, azure: 2_000_000, aws: 2_000_000 };
export const freeChars = (env, name) => +(env[`MTL_${name.toUpperCase()}_FREE_CHARS`] ?? FREE_CHARS[name]);
export const SERVICE_NAMES = { deepl: 'DeepL', google: 'Google Translate', azure: 'Microsoft Translator', aws: 'Amazon Translate' };
// The order services are tried in, best first (the Oct/Nov 2026 comparison against WCT: DeepL 3.2% serious
// errors, Google 5.8%, Azure 9.5%, Amazon 16.4%). MTL_SERVICES (e.g. "deepl,google") changes or narrows it.
export const serviceOrder = env => (env.MTL_SERVICES || 'deepl,google,azure,aws').split(',').map(x => x.trim()).filter(x => SERVICE_NAMES[x]);

export const ENGINES = {
  google: {
    ready: env => !!(env.GOOGLE_TRANSLATE_KEY || env.GOOGLE_TTS_KEY),
    async translate(env, texts) {
      const key = env.GOOGLE_TRANSLATE_KEY || env.GOOGLE_TTS_KEY;
      const r = await fetch(`https://translation.googleapis.com/language/translate/v2?key=${encodeURIComponent(key)}`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ q: texts, source: 'ja', target: 'en', format: 'text' }),
      });
      const j = await r.json();
      if (!r.ok) throw Object.assign(new Error(`Google: ${j.error?.message ?? r.statusText}`), { status: r.status });
      return j.data.translations.map(t => t.translatedText);
    },
  },
  azure: {
    ready: env => !!env.AZURE_TRANSLATOR_KEY,
    async translate(env, texts) {
      const r = await fetch('https://api.cognitive.microsofttranslator.com/translate?api-version=3.0&from=ja&to=en', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'Ocp-Apim-Subscription-Key': env.AZURE_TRANSLATOR_KEY, ...(env.AZURE_TRANSLATOR_REGION ? { 'Ocp-Apim-Subscription-Region': env.AZURE_TRANSLATOR_REGION } : {}) },
        body: JSON.stringify(texts.map(Text => ({ Text }))),
      });
      const j = await r.json();
      if (!r.ok) throw Object.assign(new Error(`Azure: ${j.error?.message ?? r.statusText}`), { status: r.status });
      return j.map(x => x.translations[0].text);
    },
  },
  aws: {
    ready: env => !!(env.AWS_ACCESS_KEY_ID && env.AWS_SECRET_ACCESS_KEY),
    async translate(env, texts) {
      const out = [];
      for (const Text of texts) {
        const body = JSON.stringify({ Text, SourceLanguageCode: 'ja', TargetLanguageCode: 'en' });
        const r = await awsFetch(env, 'translate', 'AWSShineFrontendService_20170701.TranslateText', body);
        const j = await r.json();
        if (!r.ok) throw Object.assign(new Error(`Amazon: ${j.message ?? j.Message ?? r.statusText}`), { status: r.status });
        out.push(j.TranslatedText);
      }
      return out;
    },
  },
};

// Amazon's JSON APIs: a POST signed with Signature Version 4.
const enc = new TextEncoder();
const hex = buf => [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
const sha256 = async s => hex(await crypto.subtle.digest('SHA-256', enc.encode(s)));
async function hmac(key, s) {
  const k = await crypto.subtle.importKey('raw', typeof key === 'string' ? enc.encode(key) : key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return crypto.subtle.sign('HMAC', k, enc.encode(s));
}
async function awsFetch(env, service, target, body) {
  const region = env.AWS_REGION || 'us-east-1', host = `${service}.${region}.amazonaws.com`;
  const amzDate = new Date().toISOString().replace(/[-:]|\.\d{3}/g, ''), day = amzDate.slice(0, 8);
  const headers = { 'content-type': 'application/x-amz-json-1.1', host, 'x-amz-date': amzDate, 'x-amz-target': target };
  const names = Object.keys(headers).sort();
  const canonical = ['POST', '/', '', ...names.map(n => `${n}:${headers[n]}`), '', names.join(';'), await sha256(body)].join('\n');
  const scope = `${day}/${region}/${service}/aws4_request`;
  const toSign = ['AWS4-HMAC-SHA256', amzDate, scope, await sha256(canonical)].join('\n');
  let k = await hmac(`AWS4${env.AWS_SECRET_ACCESS_KEY}`, day);
  for (const part of [region, service, 'aws4_request']) k = await hmac(k, part);
  const sig = hex(await hmac(k, toSign));
  const { host: _h, ...send } = headers;
  return fetch(`https://${host}/`, { method: 'POST', body, headers: { ...send, authorization: `AWS4-HMAC-SHA256 Credential=${env.AWS_ACCESS_KEY_ID}/${scope}, SignedHeaders=${names.join(';')}, Signature=${sig}` } });
}

// Line indexes in groups of up to CHUNK_CHARS characters, joined by newlines.
function chunkLines(lines) {
  const chunks = [];
  let cur = [];
  for (let i = 0; i < lines.length; i++) {
    if (cur.length && [...cur.map(j => lines[j]), lines[i]].join('\n').length > CHUNK_CHARS) { chunks.push(cur); cur = []; }
    cur.push(i);
  }
  if (cur.length) chunks.push(cur);
  return chunks;
}

// English for each Japanese line (blank lines stay blank).
export async function translateLines(engine, env, lines) {
  const e = ENGINES[engine];
  if (!e) throw Object.assign(new Error(`unknown engine ${engine}`), { status: 400 });
  if (!e.ready(env)) throw Object.assign(new Error(`${engine} has no key on the server`), { status: 501 });
  const chunks = chunkLines(lines);
  const out = Array(lines.length).fill('');
  let sent = 0;
  // Joined lines back as one line each, or null when they don't line up (`misaligned`).
  const joined = async groups => {
    const texts = groups.map(idx => idx.map(i => lines[i]).join('\n'));
    sent += texts.reduce((s, t) => s + t.length, 0);
    const got = await e.translate(env, texts);
    return groups.map((idx, g) => {
      const ls = (got[g] ?? '').split('\n').map(t => t.trim());
      if (idx.length === 1) return [ls.join(' ').trim()];
      return ls.length === idx.length && !misaligned(idx.map(i => lines[i]), ls) ? ls : null;
    });
  };
  // A chunk can come back with the right number of lines yet slid against the Japanese (Google: a blank line
  // where a line was, two lines run together, one split in two; Arc 3 Extra "King"). It is sent again as groups of
  // a few lines, which keep some context, and a group that still doesn't line up goes line by line.
  for (const idx of chunks) {
    let [got] = await joined([idx]);
    if (got) { idx.forEach((i, k) => { out[i] = got[k]; }); continue; }
    const groups = [];
    for (let g = 0; g < idx.length; g += GROUP_LINES) groups.push(idx.slice(g, g + GROUP_LINES));
    const res = await joined(groups);
    const single = groups.filter((_, g) => !res[g]).flat();
    groups.forEach((grp, g) => res[g]?.forEach((t, k) => { out[grp[k]] = t; }));
    if (single.length) (await joined(single.map(i => [i]))).forEach(([t], k) => { out[single[k]] = t; });
  }
  return Object.assign(out, { sent });
}

// Japanese lines and the English that came back for them line by line, slid out of place: a line with words
// that came back empty, speech (「…」) that came back without a quote mark at its start (all three services write
// speech as "…"), or a line with no quote marks at all that came back as nothing but a quote. (Narration that
// quotes a thought, 強い子だ、とエミリアは…, often comes back opening with one: "She's strong," Emilia thought.)
const QUOTE_START = /^["“”「『']/;
export function misaligned(jp, en) {
  return jp.some((j, i) => {
    const p = plain(j).trim(), t = (en[i] ?? '').trim();
    if (!p || isSeparator(p)) return false;
    if (!t) return true;
    if (/^「/.test(p)) return !QUOTE_START.test(t);
    return !/[「」『』“”"〝〟]/.test(p) && /^["“][^"“”]*["”]$/.test(t);
  });
}

// ---------- help for services that take no glossary or instructions (Google, Azure, Amazon) ----------
// (Putting the glossary's English names into the Japanese before sending was tried: more who-did-what errors.)

// Speech that is one short interjection (「へ」, 「――え」, 「あっ」): written out as WCT does instead of being sent,
// since Google reads a lone へ as "fart" and え as "picture".
const INTERJECTIONS = { 'え': 'Eh', 'へ': 'Huh', 'あ': 'Ah', 'お': 'Oh', 'う': 'Ugh', 'ん': 'Hm', 'は': 'Ha', 'ほ': 'Hoh', 'わ': 'Wah', 'な': 'Wha', 'ひ': 'Hii', 'ああ': 'Ahh', 'あぁ': 'Ahh', 'うん': 'Yeah', 'はい': 'Yes', 'いや': 'No', 'おい': 'Hey', 'ねえ': 'Hey', 'ねぇ': 'Hey', 'ふん': 'Hmph', 'はあ': 'Haah', 'はぁ': 'Haah', 'へえ': 'Huh', 'へぇ': 'Huh', 'ほう': 'Hoh', 'ほぉ': 'Hoh', 'うう': 'Ugh', 'うぅ': 'Ugh', 'えぇ': 'Ehh', 'えー': 'Ehh', 'む': 'Mm', 'むぅ': 'Mmm', 'うぐ': 'Ugh', 'ぐ': 'Gh', 'くっ': 'Kh', 'ちっ': 'Tch', 'げ': 'Ugh', 'げっ': 'Ugh', 'ふぇ': 'Fueh', 'はっ': 'Hah', 'ふふ': 'Hehe', 'あら': 'My', 'おや': 'Oh my' };
export function interjection(inner) {
  const m = plain(inner).match(/^((?:――|…)*)([ぁ-ゖー]{1,3}?)([っッ]?)([！？!?…―。、〜ー]*)$/);
  if (!m) return null;
  const en = INTERJECTIONS[m[2] + m[3]] ?? INTERJECTIONS[m[2]];
  if (!en) return null;
  return polish(`${m[1]}${en}${m[4].replace(/[。、〜ー]/g, '') || (m[3] ? '!' : '.')}`);
}

// A part's lines for the service ({n, speech, text}) and the ones written out without it (separators, wordless speech).
function partJobs(src, plan, k) {
  const { from, to } = plan.parts[k];
  const jobs = [], out = {};
  for (let n = from + 1; n <= to; n++) {
    const line = src.lines[n - 1];
    if (isSeparator(line)) { out[n] = line; continue; }
    const inner = speechOf(line), w = inner != null ? wordless(inner) ?? interjection(inner) : null;
    if (w != null) out[n] = `[${w}]`;
    else jobs.push({ n, speech: inner != null, text: plain(line) });
  }
  return { jobs, out };
}
const stored = (j, t) => (j.speech ? `[${polish(speechText(t ?? ''))}]` : polish(t ?? ''));

// One part of a chapter in the same shape as deeplPart's: speech as [text], scene breaks kept, wordless speech
// written out without the service. `translate(lines)` → English lines (translateLines, or the eval relay).
export async function otherPart({ translate, src, plan, k, engine }) {
  const { jobs, out } = partJobs(src, plan, k);
  const got = jobs.length ? await translate(jobs.map(j => j.text)) : [];
  jobs.forEach((j, i) => { out[j.n] = stored(j, got[i]); });
  let title = null;
  const sub = k === 0 ? src.title.match(/『(.*)』/)?.[1] : null;
  if (sub) title = polish(speechText((await translate([plain(sub)]))[0] ?? '')) || null;
  // Characters sent, retries included (translateLines counts them), for the services' free allowances.
  const chars = (got.sent ?? jobs.reduce((s, j) => s + j.text.length, 0)) + (sub?.length ?? 0);
  return { k, lines: out, title, terms: {}, usage: { input: chars, output: 0, cacheRead: 0, cacheWrite: 0, usd: 0, calls: 1 }, model: engine };
}

// A stored part (otherPart's shape) translated before translateLines checked for slid lines: the chunks that
// show it (a line that came back empty, or narration with no quote marks that came back as nothing but a quote),
// as {jobs, chars}. Whole chunks, since the lines around a blank one slid too.
export function slidChunks(src, plan, k, lines) {
  const { jobs, out } = partJobs(src, plan, k);
  const bad = j => {
    const t = lines[j.n];
    if (typeof t !== 'string') return true;
    if (j.speech) return t === '[]';
    return !t.trim() || (!/[「」『』“”"〝〟]/.test(j.text) && /^["“][^"“”]*["”]$/.test(t.trim()));
  };
  return chunkLines(jobs.map(j => j.text)).map(idx => idx.map(i => jobs[i])).filter(group => group.some(bad))
    .map(group => ({
      jobs: group, chars: group.map(j => j.text).join('\n').length,
      // Lines in that stretch written out without the service (「へ？」 → [Huh?]; sent to it before that was done).
      own: Object.fromEntries(Object.entries(out).filter(([n]) => +n > group[0].n && +n < group.at(-1).n)),
    }));
}

// Those chunks translated again (`translate`: translateLines for a service): the part's lines with them replaced,
// the characters sent and the number of lines redone.
export async function repairPart({ translate, part, chunks }) {
  const lines = { ...part.lines };
  let sent = 0, redone = 0;
  for (const c of chunks) {
    const got = await translate(c.jobs.map(j => j.text));
    sent += got.sent ?? c.chars;
    c.jobs.forEach((j, i) => { lines[j.n] = stored(j, got[i]); });
    Object.assign(lines, c.own);
    redone += c.jobs.length;
  }
  return { lines, sent, redone };
}
