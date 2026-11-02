// DeepL engine for machine-translated chapters (used instead of Claude when DEEPL_API_KEY is set).
//
// Two ways to send a part (options.mode):
//   'doc'   the part as one XML document, one <l> element per source line: DeepL translates every line with
//           the lines around it as context and gives each back in its own element, so the numbered-line
//           structure and scene breaks carry over. Lines the document loses are redone one by one.
//   'lines' each line as its own text, with the few lines before it as DeepL's `context`.
// Names and terms come from a DeepL glossary built from the WCT style guide (glossary tables plus the
// character index's Japanese names), created once per guide version and remembered in KV. DeepL has no
// notion of who speaks, so a whole-line 「…」 becomes unlabeled speech ([text]); Claude adds the speaker
// labels afterwards (shared/labels.js) when the server has an Anthropic key, otherwise it's read with the
// "dialogue without a name" voice.
//
// Free API keys end in ":fx" (500,000 characters a month at no cost); others are DeepL API Pro.

import { STYLE_GUIDE } from './mtl-guide.js';
import { isSeparator, classifyBlock } from './parse.js';
import { speechOf } from './labels.js';

const JP = /[ぁ-ゖァ-ヺ一-鿿]/;
const PRO_USD_PER_CHAR = 25 / 1e6;

// Bump when a change alters what deeplPart returns for the same input (the eval cache is keyed on it).
export const ENGINE_VERSION = 'd6';
// Custom instructions for the quality-optimized model (DeepL allows ten, 300 characters each). Honorifics
// are left to the glossary: an instruction to keep them made DeepL add suffixes the Japanese doesn't have.
export const DEEPL_INSTRUCTIONS = [
  'This is a chapter of a Japanese fantasy web novel. Write natural, fluent English prose as a skilled literary translator would.',
  'Narration is third person and past tense, often slipping into the point-of-view character\'s thoughts; keep that.',
  'Translate every sentence completely; do not add, merge or leave out anything.',
];
// The chapter title gets its own instruction: with the prose ones DeepL turned a two-character title into an
// invented sentence.
const TITLE_INSTRUCTION = 'This is the title of a chapter of a novel: translate it as a short title, not a sentence.';
// How parts are sent, chosen by checking against WCT's translations (README, Phase 6): the part as one
// document, DeepL's quality-optimized model, the instructions above (plus each chapter's pronouns, added by
// mtl.js). `context`: source lines before the part sent as context. MTL_DEEPL_OPTIONS (JSON) overrides them.
export const DEEPL_DEFAULTS = { mode: 'doc', model: 'quality_optimized', instructions: DEEPL_INSTRUCTIONS, context: 5 };
export function deeplOptions(env = {}) {
  try { return { ...DEEPL_DEFAULTS, ...JSON.parse(env.MTL_DEEPL_OPTIONS || '{}') }; } catch { return { ...DEEPL_DEFAULTS }; }
}

export const deeplBase = (key, env = {}) => (env.DEEPL_BASE_URL || (key.endsWith(':fx') ? 'https://api-free.deepl.com' : 'https://api.deepl.com')).replace(/\/+$/, '');
export const isFreeKey = key => key.endsWith(':fx');

// WCT names the style guide doesn't list, checked against WCT's own chapters.
const SUPPLEMENT = { アベルちん: 'Abel-chin', ベア子: 'Beako' };
// Honorific suffixes after a name, as the style guide's Honorifics table renders them (Subaru-kun).
const SUFFIXES = { さん: 'san', くん: 'kun', 君: 'kun', ちゃん: 'chan', 様: 'sama', さま: 'sama', 殿: 'dono' };

// Japanese → English pairs from the style guide: "JP | English | …" table rows, the character index
// (names, and nicknames in its notes: “エミリアたん” (Emilia-tan), “Ferris” (フェリス), codename is White
// Sheep (白羊), Uses Gar-bo for Garfiel (ガー坊) …), each character name with an honorific suffix, and
// SUPPLEMENT. Short katakana from the notes are left out (DeepL could match them inside longer names).
export function glossaryFromGuide(guide = STYLE_GUIDE) {
  const out = new Map(), names = [];
  const add = (jp, en) => {
    jp = jp.replace(/《[^》]*》/g, '').replace(/[“”"「」『』]/g, '').trim(); en = en.replace(/\s+/g, ' ').trim();
    if (jp.length < 2 || !JP.test(jp) || /[<>（()）\tX]/.test(jp) || !en || JP.test(en) || /[<>\t]|TBD|n\/a|^--$/i.test(en) || out.has(jp)) return;
    // Two-kana names (ミミ, ライ, マナ) match inside other words (ミミズ "earthworm" became "Mimi"); DeepL gets these
    // names right by itself, and Claude's reading of a chapter pins the ones that appear in it.
    if (/^[ァ-ヺー]{1,2}$/.test(jp)) return;
    out.set(jp, en);
  };
  // A note's English must look like a name or title ("Witch of Glaciation", "Gar-bo"), not a remark.
  const NAMEISH = /^[A-Z][\w’'\-]*(?:[ -](?:[A-Z][\w’'\-]*|of|the|van|von|de|el|la|du))*$/;
  const note = (jp, en) => { jp = jp.replace(/[“”"「」『』\s]/g, ''); en = en.replace(/[.,;]+$/, '').trim(); if ((/[一-鿿]/.test(jp) || jp.length >= 3) && NAMEISH.test(en)) add(jp, en); };
  let heading = null;
  for (const line of guide.split('\n')) {
    const h = line.match(/^#### (.+)$/);
    if (h) { heading = h[1].replace(/\(.*?\)/g, '').replace(/\s+/g, ' ').trim(); continue; }
    const n = line.match(/^Name in Japanese:\s*([^(（]+)/);
    if (n && heading) {
      const jp = n[1].trim(), en = heading;
      add(jp, en); names.push([jp, en]);
      const jParts = jp.split('・'), eParts = en.split(' ');
      if (jParts.length > 1 && jParts.length === eParts.length) jParts.forEach((p, i) => { add(p, eParts[i]); names.push([p, eParts[i]]); });
      continue;
    }
    if (line.startsWith('#')) heading = null;
    if (heading && /^\s*-/.test(line)) {
      for (const m of line.matchAll(/[“"]([^”"]{1,24})[”"]\s*[(（]([^()（）]{1,40})[)）]/g)) {
        if (JP.test(m[1]) && !JP.test(m[2])) note(m[1], m[2]);
        else if (!JP.test(m[1]) && JP.test(m[2])) note(m[2], m[1]);
      }
      const m = line.match(/(?:codename is|Full name is|Uses|Referred to as|Can use the name)\s+([A-Z][A-Za-z’'\-]*(?: [A-Z][A-Za-z’'\-]*)*)(?:\s+(?:for|by)\s+[A-Z][A-Za-z ]*?)?\s*[(（][“"]?([^()（）“”"]{1,20})[”"]?[)）]/)
        ?? line.match(/as ([A-Z][A-Za-z’'\-]+) \(when [“"]([^”"]+)[”"] is used\)/);
      if (m && JP.test(m[2]) && !JP.test(m[1])) note(m[2], m[1]);
      continue;
    }
    const cells = line.split(' | ');
    if (cells.length < 2 || !JP.test(cells[0]) || JP.test(cells[1])) continue;
    const en = cells[1].split('/')[0].replace(/\([^)]*\)/g, '').replace(/\s+/g, ' ').trim();
    for (const jp of cells[0].split(/[,、]/)) add(jp, en);
  }
  for (const [jp, en] of Object.entries(SUPPLEMENT)) add(jp, en);
  for (const [jp, en] of names) if (jp.length >= 2 && !jp.includes('・') && /^[A-Z][a-z’'\-]+$/.test(en)) for (const [sj, se] of Object.entries(SUFFIXES)) add(jp + sj, `${en}-${se}`);
  return out;
}
export const glossaryEntries = () => [...glossaryFromGuide()].map(([jp, en]) => `${jp}\t${en}`).join('\n');

async function sha(s) {
  return [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)))].map(b => b.toString(16).padStart(2, '0')).join('').slice(0, 16);
}

// d: {key, base, kv, opts, fetch?}. `fetch(path, body)` replaces the direct request (the eval CLI goes
// through the reader's server, which holds the key).
async function call(d, path, body, method = 'POST') {
  const r = d.fetch ? await d.fetch(path, body)
    : await fetch(`${d.base}${path}`, { method, headers: { authorization: `DeepL-Auth-Key ${d.key}`, 'content-type': 'application/json' }, ...(method === 'POST' ? { body: JSON.stringify(body) } : {}) });
  // 456 is the monthly allowance, except from the glossary endpoint: there it means the account's glossary
  // limit (one on DeepL API Free).
  if (r.status === 456 && path.startsWith('/v2/glossaries')) throw Object.assign(new Error('DeepL allows no more glossaries on this account.'), { status: 502, code: 'glossaries' });
  if (r.status === 456) throw Object.assign(new Error('The DeepL character allowance for this month is used up.'), { status: 429, code: 'quota' });
  if (r.status === 403) throw Object.assign(new Error('DeepL refused the API key (check DEEPL_API_KEY).'), { status: 502 });
  if (!r.ok) {
    const text = await r.text();
    throw Object.assign(new Error(`DeepL ${r.status}: ${text.slice(0, 200)}`), { status: 502, deeplStatus: r.status, ...(r.status === 404 && /glossary/i.test(text) ? { code: 'glossary-gone' } : {}) });
  }
  return method === 'DELETE' ? null : r.json();
}

// The glossary id for the current style guide (or the given TSV entries), created on first use; null if
// DeepL wouldn't take it. When the account is at its glossary limit, this app's older glossaries (named
// deepl-glossary:…) are deleted first. `fresh`: don't trust the remembered id (DeepL said it's gone).
export async function glossaryId(d, entries = glossaryEntries(), { fresh = false } = {}) {
  const key = `mtl:deepl-glossary:${await sha(entries)}`;
  const known = fresh ? null : await d.kv?.get(key);
  if (known) return known === 'none' ? null : known;
  const body = { name: key.slice(4), source_lang: 'ja', target_lang: 'en', entries, entries_format: 'tsv', ...(fresh ? { fresh } : {}) };
  let id = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    try { id = (await call(d, '/v2/glossaries', body)).glossary_id ?? null; break; }
    catch (e) {
      if (e.code === 'glossaries' && attempt === 0 && !d.fetch) { await pruneGlossaries(d, body.name); continue; }
      if (e.code === 'quota' || /refused the API key/.test(e.message)) throw e;
      await d.kv?.put('mtl:deepl-glossary-error', String(e.message).slice(0, 300), { expirationTtl: 7 * 24 * 3600 });
      break;
    }
  }
  if (id && !d.fetch) await d.kv?.delete?.('mtl:deepl-glossary-error');
  await d.kv?.put(key, id ?? 'none', id ? {} : { expirationTtl: 3600 });
  return id;
}

// Deletes this app's glossaries other than `keep` (by name), to make room under the account's limit.
async function pruneGlossaries(d, keep) {
  const { glossaries = [] } = await call(d, '/v2/glossaries', null, 'GET');
  for (const g of glossaries) if (/^(deepl-glossary:|mtl-check)/.test(g.name) && g.name !== keep) await call(d, `/v2/glossaries/${g.glossary_id}`, null, 'DELETE');
}

// Ruby: keep the base text (an emphasis-dot ruby carries no words).
export const plain = l => l.replace(/《[^》]*》/g, '');
const escXml = s => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const unescXml = s => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
// A translated speech line without the quotes DeepL put around it.
const unquote = t => t.trim().replace(/^["“「『]\s*/, '').replace(/\s*["”」』]$/, '');
// A speech line as DeepL returns it, down to the words: with a speaker tag DeepL writes the line script-style
// (<sp>Mimi</sp>: “…”), so the tag, the colon after it and the quotes all go.
export const speechText = t => unquote(t.replace(/<sp>[\s\S]*?<\/sp>/g, '').replace(/^\s*[:：]\s*/, ''));
// Speech lines stored while DeepL got speaker tags: "[: “words…]" (the colon, and an opening quote whose
// closing one was taken off) or "[said, “words…]" (a narration frame DeepL wrote around the speech; the
// Japanese line is the speech alone). Assembly puts them right.
export function repairSpeech(line) {
  const m = typeof line === 'string' && line.match(/^\[([\s\S]*)\]$/);
  if (!m) return line;
  const colon = /^\s*[:：]\s*/.test(m[1]);
  let t = m[1].replace(/^\s*[:：]\s*/, '');
  const opens = (t.match(/[“「『]/g) ?? []).length, closes = (t.match(/[”」』]/g) ?? []).length;
  if (opens > closes && /^[“「『]/.test(t)) t = t.slice(1).trimStart();
  else if (opens > closes) {
    const f = t.match(/^([^“”"「」『』]{1,80}?)[,:：]\s*[“「『]([^“”「」『』]*)$/);
    if (f && f[1].trim().split(/\s+/).length <= 12) t = f[2].trim();
  } else if (colon && /^["“「『]/.test(t) && /["”」』]$/.test(t)) t = unquote(t);
  return t === m[1] ? line : `[${t}]`;
}

// Quote marks the translation put around a line whose Japanese has none: a ―― thought (――痛い、ヤバい！ →
// “It hurts, this is bad!”, ――レムさん！？ → “Rem-san!?”). The reader would take the paragraph for speech nobody is
// labeled as saying, so when it would, the marks go and it stays narration. Quotes DeepL puts around a word inside
// narration (“protection”) and lines of speech ([…], Name: […]) are left alone.
const JP_QUOTES = /[「」『』“”"〝〟″]/;
export function dropAddedQuotes(line, jp) {
  if (typeof line !== 'string' || typeof jp !== 'string' || JP_QUOTES.test(jp)) return line;
  const c = classifyBlock(line);
  if (c.type !== 'dialogue' || c.speaker) return line;
  return line.replace(/\s*[“”"]\s*/g, m => (/^\s|\s$/.test(m) ? ' ' : '')).replace(/ {2,}/g, ' ').trim();
}

// WCT punctuation (style guide, Formatting): ―― for em dashes, with a space after it between words and none
// before it; a single … for any ellipsis; ASCII ! ? , : ( ); “” for leftover Japanese quotes.
export function polish(t) {
  return t
    .replace(/\.{3,}|…+/g, '…')
    .replace(/(?:[—―]|--)+/g, m => (m.replace(/--/g, '―').length >= 3 ? '――――' : '――'))
    .replace(/([A-Za-z,;’'”"])\s+(――)/g, '$1$2')
    .replace(/([A-Za-z])――(?=[A-Za-z])/g, '$1―― ')
    .replace(/！/g, '!').replace(/？/g, '?').replace(/，/g, ', ').replace(/：/g, ': ').replace(/（/g, '(').replace(/）/g, ')')
    .replace(/[「『]/g, '“').replace(/[」』]/g, '”')
    .replace(/([!?])\1{2,}/g, '$1$1').replace(/ {2,}/g, ' ').trim();
}

// Speech with no words in it (「――――」, 「――っ」) is written out WCT's way without DeepL: dashes kept, a lone
// small っ as "Hk" (style guide), one … for an ellipsis.
const SMALL = { っ: 'Hk', ッ: 'Hk', ぁ: 'Ah', ァ: 'Ah', ぃ: 'Ee', ィ: 'Ee', ぅ: 'Oo', ゥ: 'Oo', ぇ: 'Eh', ェ: 'Eh', ぉ: 'Oh', ォ: 'Oh' };
export function wordless(inner) {
  const t = inner.replace(/《[^》]*》/g, '');
  if (!t || /[ぁ-ゖァ-ヺ一-鿿Ａ-ｚA-Za-z0-9０-９]/.test(t.replace(/[っッぁぃぅぇぉァィゥェォ]/g, ''))) return null;
  const w = polish(t.replace(/[っッぁぃぅぇぉァィゥェォ]/g, c => SMALL[c]));
  return /[A-Za-z]$/.test(w) ? `${w}.` : w;
}

const options = (gid, o) => ({
  source_lang: 'JA', target_lang: 'EN-US', show_billed_characters: true,
  ...(gid ? { glossary_id: gid } : {}), ...(o.model ? { model_type: o.model } : {}), ...(o.instructions?.length ? { custom_instructions: o.instructions } : {}),
});
const billed = (res, texts) => res.translations.reduce((s, t, i) => s + (t.billed_characters ?? texts[i]?.length ?? 0), 0);

// Same shape as translatePart in mtl.js: {k, lines: {n: text}, title, terms, usage, model}.
export async function deeplPart({ d, src, plan, k }) {
  const o = { ...DEEPL_DEFAULTS, ...d.opts };
  const { from, to } = plan.parts[k];
  let gid = await glossaryId(d);
  // A glossary DeepL no longer has (deleted to make room for another): make it again and retry once.
  const translate = async body => {
    try { return await call(d, '/v2/translate', body); }
    catch (e) {
      if (e.code !== 'glossary-gone' || !body.glossary_id) throw e;
      gid = await glossaryId(d, undefined, { fresh: true });
      return call(d, '/v2/translate', { ...body, ...(gid ? { glossary_id: gid } : { glossary_id: undefined }) });
    }
  };
  const jobs = [];
  const got = {};
  for (let n = from + 1; n <= to; n++) {
    const line = src.lines[n - 1];
    if (isSeparator(line)) continue;
    const inner = speechOf(line), w = inner != null ? wordless(inner) : null;
    if (w != null) got[n] = w;
    jobs.push({ n, line, speech: inner != null });
  }
  let chars = 0, calls = 0, used = null;
  if (o.mode === 'doc' && jobs.some(j => !got[j.n])) {
    // No speaker tags here: with one in front of a speech line DeepL wrote it script-style ("Mimi: “…”") or
    // as narration ("Mimi said, “…”", once adding an action from the lines around it).
    const xml = jobs.filter(j => !got[j.n]).map(j => `<l i="${j.n}">${escXml(plain(j.line))}</l>`).join('\n');
    const context = src.lines.slice(Math.max(0, from - o.context), from).filter(l => !isSeparator(l)).map(plain).join('\n');
    const body = { text: [xml], ...options(gid, o), tag_handling: 'xml', tag_handling_version: 'v2', outline_detection: false, splitting_tags: ['l'], ...(context ? { context } : {}) };
    const res = await translate(body);
    calls++; chars += billed(res, body.text); used = res.translations[0]?.model_type_used ?? used;
    for (const m of (res.translations[0]?.text ?? '').matchAll(/<l i="(\d+)">([\s\S]*?)<\/l>/g)) got[m[1]] = unescXml(m[2]).trim();
  }
  // A line far longer than its Japanese could hold (English runs about 2.7 times the Japanese, 5.4 at most in the
  // evaluation) is DeepL elaborating: it's done again below without the custom instructions.
  const padded = new Set(jobs.filter(j => got[j.n] && got[j.n].length > 5 * plain(j.line).length + 40).map(j => j.n));
  for (const n of padded) delete got[n];
  // 'lines' mode, and any line the document came back without: one text per line, preceding lines as context.
  const rest = jobs.filter(j => !got[j.n]);
  for (let i = 0; i < rest.length; i += 25) {
    const group = rest.slice(i, i + 25);
    const first = group[0].n;
    const context = src.lines.slice(Math.max(0, first - 1 - o.context), first - 1).filter(l => !isSeparator(l)).map(plain).join('\n');
    const plainer = group.some(j => padded.has(j.n)) ? { ...o, instructions: [] } : o;
    const body = { text: group.map(j => plain(j.speech ? speechOf(j.line) : j.line)), ...options(gid, plainer), ...(context ? { context } : {}) };
    const res = await translate(body);
    calls++; chars += billed(res, body.text); used = res.translations[0]?.model_type_used ?? used;
    res.translations.forEach((t, x) => { got[group[x].n] = t.text.trim(); });
  }
  const out = {};
  for (const j of jobs) out[j.n] = j.speech ? `[${polish(speechText(got[j.n]))}]` : polish(got[j.n].replace(/<sp>[\s\S]*?<\/sp>\s*/g, ''));
  for (let n = from + 1; n <= to; n++) if (isSeparator(src.lines[n - 1])) out[n] = src.lines[n - 1];
  // The chapter title (part 0): the words inside 『』 in the heading.
  let title = null;
  const sub = k === 0 ? src.title.match(/『(.*)』/)?.[1] : null;
  if (sub) {
    const body = { text: [plain(sub)], ...options(gid, { ...o, instructions: o.model ? [TITLE_INSTRUCTION] : [] }) };
    const res = await translate(body);
    calls++; chars += billed(res, body.text); title = polish(unquote(res.translations[0]?.text ?? '')) || null;
  }
  const usd = isFreeKey(d.key) ? 0 : +(chars * PRO_USD_PER_CHAR).toFixed(5);
  return { k, lines: out, title, terms: {}, usage: { input: chars, output: 0, cacheRead: 0, cacheWrite: 0, usd, calls }, model: 'deepl', glossary: !!gid, ...(used ? { modelType: used } : {}) };
}

export const deeplEstimate = (key, chars) => (isFreeKey(key) ? 0 : chars * PRO_USD_PER_CHAR);

// This month's DeepL character count and allowance.
export async function deeplUsage(env) {
  const key = env.DEEPL_API_KEY;
  if (!key) return null;
  try {
    const r = await fetch(`${deeplBase(key, env)}/v2/usage`, { headers: { authorization: `DeepL-Auth-Key ${key}` } });
    if (!r.ok) return { free: isFreeKey(key), error: `DeepL ${r.status}` };
    const j = await r.json();
    const glossaryError = await env.CACHE?.get('mtl:deepl-glossary-error');
    return { free: isFreeKey(key), used: j.character_count, limit: j.character_limit, ...(glossaryError ? { glossaryError } : {}) };
  } catch (e) { return { free: isFreeKey(key), error: String(e.message ?? e) }; }
}
