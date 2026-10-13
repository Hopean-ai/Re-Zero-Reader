// DeepL engine for machine-translated chapters (used instead of Claude when DEEPL_API_KEY is set).
//
// Each source line is translated as its own text, with the few lines before it sent as DeepL's
// `context` (not translated, not billed). Names and terms come from a DeepL glossary built from the WCT
// style guide (glossary tables plus the character index's Japanese names), created once per guide
// version and remembered in KV. DeepL has no notion of who speaks, so a whole-line 「…」 becomes
// unlabeled speech ([text]); Claude adds the speaker labels afterwards (shared/labels.js) when the
// server has an Anthropic key, otherwise it's read with the "dialogue without a name" voice.
//
// Free API keys end in ":fx" (500,000 characters a month at no cost); others are DeepL API Pro.

import { STYLE_GUIDE } from './mtl-guide.js';
import { isSeparator } from './parse.js';
import { speechOf } from './labels.js';

const JP = /[ぁ-ゖァ-ヺ一-鿿]/;
const PRO_USD_PER_CHAR = 25 / 1e6;

export const deeplBase = (key, env = {}) => (env.DEEPL_BASE_URL || (key.endsWith(':fx') ? 'https://api-free.deepl.com' : 'https://api.deepl.com')).replace(/\/+$/, '');
export const isFreeKey = key => key.endsWith(':fx');

// Japanese → English pairs from the style guide: "JP | English | …" table rows and the character index.
export function glossaryFromGuide(guide = STYLE_GUIDE) {
  const out = new Map();
  const add = (jp, en) => {
    jp = jp.replace(/《[^》]*》/g, '').trim(); en = en.replace(/\s+/g, ' ').trim();
    if (jp.length < 2 || !JP.test(jp) || /[<>（()）\tX]/.test(jp) || !en || JP.test(en) || /[<>\t]|TBD|n\/a|^--$/i.test(en) || out.has(jp)) return;
    out.set(jp, en);
  };
  let heading = null;
  for (const line of guide.split('\n')) {
    const h = line.match(/^#### (.+)$/);
    if (h) { heading = h[1].replace(/\(.*?\)/g, '').replace(/\s+/g, ' ').trim(); continue; }
    const n = line.match(/^Name in Japanese:\s*([^(（]+)/);
    if (n && heading) {
      const jp = n[1].trim(), en = heading;
      add(jp, en);
      const jParts = jp.split('・'), eParts = en.split(' ');
      if (jParts.length > 1 && jParts.length === eParts.length) jParts.forEach((p, i) => add(p, eParts[i]));
      continue;
    }
    if (line.startsWith('#')) heading = null;
    const cells = line.split(' | ');
    if (cells.length < 2 || !JP.test(cells[0]) || JP.test(cells[1])) continue;
    const en = cells[1].split('/')[0].replace(/\([^)]*\)/g, '').replace(/\s+/g, ' ').trim();
    for (const jp of cells[0].split(/[,、]/)) add(jp, en);
  }
  return out;
}

async function sha(s) {
  return [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)))].map(b => b.toString(16).padStart(2, '0')).join('').slice(0, 16);
}

async function call(d, path, body) {
  const r = await fetch(`${d.base}${path}`, { method: 'POST', headers: { authorization: `DeepL-Auth-Key ${d.key}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  if (r.status === 456) throw Object.assign(new Error('The DeepL character allowance for this month is used up.'), { status: 429, code: 'quota' });
  if (r.status === 403) throw Object.assign(new Error('DeepL refused the API key (check DEEPL_API_KEY).'), { status: 502 });
  if (!r.ok) throw Object.assign(new Error(`DeepL ${r.status}: ${(await r.text()).slice(0, 200)}`), { status: 502 });
  return r.json();
}

// The glossary id for the current style guide, created on first use; null if DeepL wouldn't take it.
async function glossaryId(d) {
  const entries = [...glossaryFromGuide()].map(([jp, en]) => `${jp}\t${en}`).join('\n');
  const key = `mtl:deepl-glossary:${await sha(entries)}`;
  const known = await d.kv?.get(key);
  if (known) return known === 'none' ? null : known;
  let id = null;
  try { id = (await call(d, '/v2/glossaries', { name: key.slice(4), source_lang: 'ja', target_lang: 'en', entries, entries_format: 'tsv' })).glossary_id ?? null; }
  catch (e) { if (e.code === 'quota' || /refused the API key/.test(e.message)) throw e; }
  await d.kv?.put(key, id ?? 'none', id ? {} : { expirationTtl: 24 * 3600 });
  return id;
}

// Ruby: keep the base text (an emphasis-dot ruby carries no words).
const plain = l => l.replace(/《[^》]*》/g, '');

// Same shape as translatePart in mtl.js: {k, lines: {n: text}, title, terms, usage, model}.
export async function deeplPart({ d, src, plan, k }) {
  const { from, to } = plan.parts[k];
  const gid = await glossaryId(d);
  const jobs = [];
  for (let n = from + 1; n <= to; n++) {
    const line = src.lines[n - 1];
    if (isSeparator(line)) continue;
    const inner = speechOf(line);   // a whole-line quote is speech: translate what's inside, return [text]
    jobs.push({ n, text: plain(inner ?? line), speech: inner != null, context: src.lines.slice(Math.max(0, n - 6), n - 1).map(plain).join('\n') });
  }
  const sub = k === 0 ? src.title.match(/『(.*)』/)?.[1] : null;
  const out = {};
  let chars = 0, calls = 0, title = null;
  // One request per line group that shares a context window, at most 50 texts each.
  for (let i = 0; i < jobs.length; i += 25) {
    const group = jobs.slice(i, i + 25);
    const body = { text: group.map(j => j.text), source_lang: 'JA', target_lang: 'EN-US', context: group[0].context || undefined, ...(gid ? { glossary_id: gid } : {}) };
    const res = await call(d, '/v2/translate', body);
    calls++; chars += body.text.join('').length;
    res.translations.forEach((t, x) => { const j = group[x]; const en = t.text.trim().replace(/^["“「]|["”」]$/g, ''); out[j.n] = j.speech ? `[${en}]` : en; });
  }
  if (sub) {
    const res = await call(d, '/v2/translate', { text: [plain(sub)], source_lang: 'JA', target_lang: 'EN-US', ...(gid ? { glossary_id: gid } : {}) });
    calls++; chars += sub.length; title = res.translations[0]?.text.trim() || null;
  }
  for (let n = from + 1; n <= to; n++) if (isSeparator(src.lines[n - 1])) out[n] = src.lines[n - 1];
  const usd = isFreeKey(d.key) ? 0 : +(chars * PRO_USD_PER_CHAR).toFixed(5);
  return { k, lines: out, title, terms: {}, usage: { input: chars, output: 0, cacheRead: 0, cacheWrite: 0, usd, calls }, model: 'deepl' };
}

export const deeplEstimate = (key, chars) => (isFreeKey(key) ? 0 : chars * PRO_USD_PER_CHAR);
