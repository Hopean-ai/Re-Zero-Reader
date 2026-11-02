// Other machine-translation services, for comparing them with DeepL (scripts/mtl.mjs eval --engine …):
// Google Cloud Translation (v2, API key), Azure Translator (v3) and Amazon Translate (SigV4-signed).
//
// translateLines(engine, env, lines) → English lines, one per Japanese line. Lines go in chunks joined by
// newlines, so each line is translated with its neighbours as context; a chunk whose reply doesn't come back
// with the same number of lines is translated again line by line.

import { isSeparator } from './parse.js';
import { speechOf } from './labels.js';
import { plain, polish, speechText, wordless } from './deepl.js';

const CHUNK_CHARS = 3000;                      // Amazon's limit is 10,000 bytes a request (3 bytes a kana/kanji)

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

// English for each Japanese line (blank lines stay blank).
export async function translateLines(engine, env, lines) {
  const e = ENGINES[engine];
  if (!e) throw Object.assign(new Error(`unknown engine ${engine}`), { status: 400 });
  if (!e.ready(env)) throw Object.assign(new Error(`${engine} has no key on the server`), { status: 501 });
  const chunks = [];
  let cur = [];
  for (let i = 0; i < lines.length; i++) {
    if (cur.length && [...cur.map(j => lines[j]), lines[i]].join('\n').length > CHUNK_CHARS) { chunks.push(cur); cur = []; }
    cur.push(i);
  }
  if (cur.length) chunks.push(cur);
  const out = Array(lines.length).fill('');
  for (const idx of chunks) {
    const [joined] = await e.translate(env, [idx.map(i => lines[i]).join('\n')]);
    let got = joined.split('\n');
    if (got.length !== idx.length) got = await e.translate(env, idx.map(i => lines[i]));
    idx.forEach((i, k) => { out[i] = (got[k] ?? '').trim(); });
  }
  return out;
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

// One part of a chapter in the same shape as deeplPart's: speech as [text], scene breaks kept, wordless speech
// written out without the service. `translate(lines)` → English lines (translateLines, or the eval relay).
export async function otherPart({ translate, src, plan, k, engine }) {
  const { from, to } = plan.parts[k];
  const jobs = [], out = {};
  for (let n = from + 1; n <= to; n++) {
    const line = src.lines[n - 1];
    if (isSeparator(line)) { out[n] = line; continue; }
    const inner = speechOf(line), w = inner != null ? wordless(inner) ?? interjection(inner) : null;
    if (w != null) out[n] = `[${w}]`;
    else jobs.push({ n, speech: inner != null, text: plain(line) });
  }
  const got = jobs.length ? await translate(jobs.map(j => j.text)) : [];
  jobs.forEach((j, i) => { const t = got[i] ?? ''; out[j.n] = j.speech ? `[${polish(speechText(t))}]` : polish(t); });
  let title = null;
  const sub = k === 0 ? src.title.match(/『(.*)』/)?.[1] : null;
  if (sub) title = polish(speechText((await translate([plain(sub)]))[0] ?? '')) || null;
  const chars = jobs.reduce((s, j) => s + j.text.length, 0) + (sub?.length ?? 0);
  return { k, lines: out, title, terms: {}, usage: { input: chars, output: 0, cacheRead: 0, cacheWrite: 0, usd: 0, calls: 1 }, model: engine };
}
