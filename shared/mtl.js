// Machine translation for chapters that have no English translation yet.
//
// shared/syosetu.js finds main-story episodes of the Japanese web novel (syosetu) that the English
// reading list lacks and adds them to the TOC as kind 'mtl'. This module translates them with Claude
// Sonnet, using the Witch Cult Translations style guide (shared/mtl-guide.js) as the house style.
// A chapter is translated in parts of a few thousand Japanese characters so each request stays around
// a minute; every part sees the chapter so far in English, the previous chapter's ending and the names
// already chosen, so names, speaker labels and tone stay consistent.
//
// With DeepL as the engine, Claude first reads the chapter's Japanese (shared/labels.js) and answers with
// line numbers, speaker names and each character's pronouns only; DeepL then translates the parts with that
// as context (who says each line, pronoun instructions), and the labels go on the finished lines.
//
//   GET  /api/chapter/mtl--…        the translated chapter, or 202 {mtl: {status, done, total}} (owner only)
//   POST /api/mtl/translate {id}    do the next piece of work on that chapter (at most one part), owner only;
//                                   {relabel: true} redoes speaker labels that were skipped or failed;
//                                   {reassemble: true} rebuilds a finished chapter from its stored parts;
//                                   {recheck: true, checkModel?} runs the name and pronoun check again
//                                   {repair: true} translates slid stretches again (other services), then rechecks
//   GET  /api/mtl/status            this month's spend vs. the cap, and every chapter's state (owner only)
//   POST /api/mtl/eval              relay for `scripts/mtl.mjs eval`: DeepL / Claude / other MT requests with the server's
//                                   keys, to check the translator against existing translations (owner only)
//
// Storage: blobs in R2 (env.AUDIO) under mtl/<id>/ — src.json (the Japanese lines), <job>/plan.json,
// <job>/p<k>.json (translated lines), <job>/labels.json (speaker labels), chapter.json (the finished
// chapter) — plus mtl/terms.json, the names learned so far, and mtl/speakers.json, the labels used.
// Chapter state, locks and the monthly spend are in D1 (KV fallback for dev).
// Translations are for the owner's personal use only: reading and translating them needs cloud voice access
// (the OWNER_NS check in audio.js), and the prompt says so.

import Anthropic from '@anthropic-ai/sdk';
import { STYLE_GUIDE, GUIDE_FETCHED } from './mtl-guide.js';
import { parseEpisode, parseIndexPage, NAROU_API, PER_PAGE, indexPageUrl, KIND_LABEL } from './syosetu.js';
import { blocksToSegments, summarize, contentHash, isSeparator } from './parse.js';
import { cloudAccess } from './audio.js';
import { deeplPart, deeplBase, deeplEstimate, deeplOptions, deeplUsage, glossaryId, glossaryEntries, repairSpeech, dropAddedQuotes, DEEPL_DEFAULTS } from './deepl.js';
import { ENGINES, translateLines, otherPart, slidChunks, repairPart, freeChars, serviceOrder, SERVICE_NAMES } from './mt-others.js';
import { CHECK_SYSTEM, CHECK_SYSTEM_FIX, checkPrompt, parseFixes, applyFixes } from './checks.js';
import { SPEAKERS, GUIDE_BLOCK, LABEL_SYSTEM, labelPrompt, parseLabels, parseCast, pronounInstructions, applyLabels, labelOpenedSpeech, speechLines, knownLabels, countLabels } from './labels.js';

export const MTL_PROMPT_VERSION = 'p1';
export const DEFAULT_MODEL = 'claude-sonnet-5-5';
const LOCK_MS = 4 * 60 * 1000;                 // one part (plus a repair call) takes about one to two minutes
const DEFAULT_CAP_USD = 30;
// USD per million tokens: [input, output]. Cache writes (5 min) are 1.25× input, cache reads 0.1×.
const PRICES = {
  'claude-sonnet-5-5': [2, 10], 'claude-sonnet-5': [2, 10], 'claude-sonnet-4-6': [3, 15],
  'claude-opus-5-5': [4, 20], 'claude-opus-5': [5, 25], 'claude-opus-4-8': [5, 25], 'claude-haiku-5-5': [0.1, 0.5],
};

const json = (data, status = 200, extra = {}) => new Response(JSON.stringify(data), {
  status, headers: { 'content-type': 'application/json; charset=utf-8', 'access-control-allow-origin': '*', 'cache-control': 'private, no-store', ...extra },
});
const monthKey = () => new Date().toISOString().slice(0, 7);
const JP = /[ぁ-ゖァ-ヺ一-鿿]/;

const hasAnthropic = env => !!(env.ANTHROPIC_API_KEY || env.ANTHROPIC_AUTH_TOKEN);

// Engine: DeepL when DEEPL_API_KEY is set (or MTL_ENGINE=deepl), otherwise Claude. DeepL chapters get
// speaker labels from Claude when there's an Anthropic key (MTL_LABELS=off turns that off).
export function settings(env = {}) {
  const engine = env.MTL_ENGINE || (env.DEEPL_API_KEY ? 'deepl' : 'claude');
  return {
    engine,
    model: engine === 'deepl' ? 'deepl' : env.MTL_MODEL || DEFAULT_MODEL,
    labels: engine === 'deepl' && env.MTL_PROVIDER !== 'mock' && hasAnthropic(env) && env.MTL_LABELS !== 'off',
    labelModel: env.MTL_LABEL_MODEL || DEFAULT_MODEL,
    // Claude's reading of a chapter for DeepL: high effort agreed with WCT's speaker labels more often
    // (88% vs 85% on the evaluation set) for about $0.08 a chapter.
    labelEffort: env.MTL_LABEL_EFFORT || 'high',
    // After DeepL: Claude checks the names and pronouns against the Japanese (shared/checks.js).
    check: engine === 'deepl' && env.MTL_PROVIDER !== 'mock' && hasAnthropic(env) && env.MTL_CHECK !== 'off',
    checkModel: env.MTL_CHECK_MODEL || DEFAULT_MODEL,
    checkEffort: env.MTL_CHECK_EFFORT || 'high',
    effort: env.MTL_EFFORT || 'medium',
    partChars: Math.max(1500, Math.min(12000, +(env.MTL_PART_CHARS ?? 4500))),
    capUsd: +(env.MTL_MONTHLY_USD ?? DEFAULT_CAP_USD),
  };
}

// ---------- the prompt ----------

export const RULES = `You translate chapters of the Japanese web novel Re:ゼロから始める異世界生活 (Re:Zero − Starting Life in Another World) by Tappei Nagatsuki from the original web version into English. The translation is read in a personal reader app that shows the text and reads it aloud with text-to-speech, giving every speaker their own voice. It fills a gap in the Witch Cult Translations (WCT) fan translation, so it should read as if WCT had translated it: follow the WCT style guide at the start of this prompt. Its glossary and character index are authoritative for names, terms, titles, honorifics and how each character speaks.

These translations are made solely for the personal use of the reader app's owner, for their own reading and listening. The app is private: translated chapters are available only on the owner's own devices, behind the same lock as the app's generated audio, and are never published, shared or sold.

Translate faithfully and completely. Keep every detail, image, joke, repetition and shift in tone; don't summarize, soften, censor or add anything. Re:Zero is often violent and grim: render it as written. Write natural, polished English prose, not literal machine translation, and keep Tappei's style: long winding narration broken by short punchy lines, ―― for interruptions and asides, … for trailing off, rhetorical repetition, and narration that slips into the point-of-view character's thoughts.

# Input
- Lines are numbered: [n] text. Each line is one paragraph of the original.
- 「…」 is speech. 『…』 sets apart quotations, names and terms, and also marks speech that comes through another channel (a voice inside someone's head, telepathy, a voice heard from afar, remembered words).
- 漢字《かな》 is ruby: a reading or gloss printed beside the text. A katakana ruby on a term is usually its real name (見えざる手《インビジブル・プロヴィデンス》 is Invisible Providence); use the glossary's English for it. When a ruby gives a different word than the base text (a pun or a double meaning), convey the sense the passage needs. A ruby made only of dots (言葉《・・》) marks emphasis: carry it through the wording.
- This is the raw web text. The style guide's note about a preprocessing script that converts brackets does not apply.
- Scene-break lines (△▼△▼△▼△, ※　※　※, ◇　◇　◇ and similar) are copied unchanged.

# Output
- Translate every line of <source> in order: exactly one output line per source line, starting with its number, as [n] English text. Never merge, split, skip, reorder or add lines, even when a line is a single word, a cry or a sound.
- A speech line becomes Speaker: [text], as in WCT's posts:
  [12] Emilia: [Then I'll go with you. That's settled.]
  Quotes inside speech use double quotes: [34] Otto: [He said “leave it to me,” and then he vanished.]
  A 『…』 line that is speech also gets Speaker: [text].
  A paragraph that mixes narration and speech stays narration, with the spoken words in “double quotes”.
- Speaker labels: the reader gives each label its own voice, so labels must be accurate and consistent.
  Use the character's short name, as WCT does (usually the given name). When the character is in the speaker list below, use that exact spelling.
  Work out who speaks from the narration around the line, who is present and who is being addressed, and from the speaker's voice: first-person pronoun, sentence endings and verbal tics (the character index lists many). In a back-and-forth between two people, lines alternate unless the text says otherwise.
  A character who speaks in a scene before the narration has said who they are is labelled ??? — even when their voice, verbal tics or the previous chapter make it obvious, because WCT leaves that reveal to the narration (this often happens at the start of a chapter or scene). From the moment the narration names or clearly identifies them, use their name. When the narration only describes them, use that description until it names them, keeping what sets them apart (Bearded Man, Masked Woman, Young Soldier rather than just Man, Woman or Soldier) so that different unnamed people get different voices; reuse the same label for the same person.
  Two people speaking together: A & B: [...]. More: A, B & C: [...]. A crowd: a plural label (Soldiers, Villagers, Everyone).
- Narration is third person and past tense, following the style guide.
- Plain text only. No Markdown, HTML, asterisks, underscores or other markup, because the text is read aloud: where the style guide asks for italics, underlining, bold or centering, just write the words.
- No translator's notes, comments or explanations anywhere.
- After the translation, list in <new_terms> each proper noun or special term in this part that is in neither the style guide's glossary nor the term list you were given (new characters, places, titles, techniques, items), one per line as Japanese => English. Leave it empty if there are none.

Reply in exactly this shape (the <title> line only when asked to translate the chapter title):
<title>English chapter title</title>
<translation>
[n] …
</translation>
<new_terms>
Japanese => English
</new_terms>

# Speaker list
Labels the reader already uses for recurring characters (exact spellings): ${SPEAKERS}.
`;

export const SYSTEM_PROMPT = [GUIDE_BLOCK, RULES];

// Split the chapter's lines into parts of roughly `target` characters, preferring to start a part at a
// scene break. Parts are [from, to) ranges over the non-blank lines.
export function planParts(lines, target = 4500, maxLines = 160) {
  const total = lines.reduce((s, l) => s + l.length, 0);
  const n = Math.max(1, Math.round(total / target));
  const per = total / n;
  const parts = [];
  let from = 0, size = 0;
  for (let i = 0; i < lines.length; i++) {
    size += lines[i].length;
    if (parts.length >= n - 1 || i === lines.length - 1) continue;
    const next = lines[i + 1];
    const atBreak = size >= per * 0.75 && isSeparator(next);
    if (atBreak || size >= per || i + 1 - from >= maxLines) { parts.push({ from, to: i + 1 }); from = i + 1; size = 0; }
  }
  parts.push({ from, to: lines.length });
  return parts;
}

const numbered = (lines, from, to) => lines.slice(from, to).map((l, k) => `[${from + k + 1}] ${l}`).join('\n');

// Terms worth repeating to the model: those whose Japanese appears in this part.
function relevantTerms(terms, text) {
  return Object.entries(terms).filter(([jp]) => jp.length > 1 && text.includes(jp)).map(([jp, en]) => `${jp} => ${en}`);
}

export function partPrompt({ arc, src, plan, k, done, terms = {}, prevChapterTail = [] }) {
  const { from, to } = plan.parts[k];
  const sourceText = numbered(src.lines, from, to);
  const sofar = [];
  for (let i = 0; i < from; i++) if (done[i + 1] != null) sofar.push(`[${i + 1}] ${done[i + 1]}`);
  const junction = [];
  for (let i = Math.max(0, from - 10); i < from; i++) junction.push(`[${i + 1}] ${src.lines[i]}`);
  const termLines = relevantTerms(terms, sourceText + src.title);
  const out = [`Chapter: ${src.title} (Arc ${arc})`, `This is part ${k + 1} of ${plan.parts.length}.`];
  if (termLines.length) out.push(`<terms>\nNames and terms already used in this translation; keep them:\n${termLines.join('\n')}\n</terms>`);
  if (k === 0 && prevChapterTail.length) out.push(`<previous_chapter_end>\nThe end of the previous chapter in English, for context only:\n${prevChapterTail.join('\n')}\n</previous_chapter_end>`);
  if (sofar.length) out.push(`<chapter_so_far>\nThis chapter so far in English (already done; for context and consistency only):\n${sofar.join('\n')}\n</chapter_so_far>`);
  if (junction.length) out.push(`<previous_source_lines>\nThe Japanese of the lines just before this part (already translated above):\n${junction.join('\n')}\n</previous_source_lines>`);
  out.push(`<source>\n${sourceText}\n</source>`);
  out.push(k === 0
    ? `Translate every line in <source>, lines ${from + 1} to ${to}. Also translate the chapter title (the words inside 『』 in the chapter heading) into <title>.`
    : `Translate every line in <source>, lines ${from + 1} to ${to}.`);
  return out.join('\n\n');
}

function repairPrompt({ arc, src, numbers, done }) {
  const want = new Set(numbers);
  const ctx = new Set();
  for (const n of numbers) for (let d = -3; d <= 3; d++) if (n + d >= 1 && n + d <= src.lines.length && !want.has(n + d)) ctx.add(n + d);
  const context = [...ctx].sort((a, b) => a - b).map(n => `[${n}] ${src.lines[n - 1]}${done[n] != null ? `\n[${n}] ${done[n]}` : ''}`);
  return [`Chapter: ${src.title} (Arc ${arc})`,
    `<context>\nNeighbouring lines, Japanese followed by the English already written (context only):\n${context.join('\n')}\n</context>`,
    `<source>\n${numbers.map(n => `[${n}] ${src.lines[n - 1]}`).join('\n')}\n</source>`,
    `These lines were missing from the translation or came back untranslated. Translate exactly these ${numbers.length} lines, one output line each, in the usual format.`].join('\n\n');
}

// ---------- reading the model's reply ----------

export function parseReply(text) {
  const title = (text.match(/<title>([\s\S]*?)<\/title>/) ?? [])[1]?.trim().replace(/^["“]|["”]$/g, '') || null;
  const body = (text.match(/<translation>([\s\S]*?)(?:<\/translation>|$)/) ?? [, text])[1];
  const lines = {};
  let cur = null;
  for (const raw of body.split('\n')) {
    const l = raw.trim();
    if (!l || /^<\/?\w+>$/.test(l) || /^```/.test(l)) continue;
    const m = l.match(/^\[(\d+)\]\s*(.*)$/);
    if (m) { cur = +m[1]; lines[cur] = lines[cur] != null ? `${lines[cur]} ${m[2].trim()}`.trim() : m[2].trim(); }
    else if (cur != null) lines[cur] = `${lines[cur]} ${l}`.trim();
  }
  const terms = {};
  for (const l of ((text.match(/<new_terms>([\s\S]*?)(?:<\/new_terms>|$)/) ?? [])[1] ?? '').split('\n')) {
    const m = l.trim().replace(/^[-•]\s*/, '').match(/^(.+?)\s*(?:=>|→|=)\s*(.+)$/);
    if (m && JP.test(m[1]) && !JP.test(m[2])) terms[m[1].trim()] = m[2].trim();
  }
  return { title, lines, terms };
}

// Line numbers in [from, to) that are missing or still contain Japanese (scene breaks are filled from the source).
export function problems(src, from, to, lines) {
  const bad = [];
  for (let n = from + 1; n <= to; n++) {
    if (isSeparator(src.lines[n - 1])) continue;
    const t = lines[n];
    if (t == null || !t.trim() || JP.test(t.replace(/《[^》]*》/g, ''))) bad.push(n);
  }
  return bad;
}

// ---------- calling the model ----------

export function costOf(usage = {}, model = DEFAULT_MODEL) {
  const [i, o] = PRICES[model] ?? PRICES[DEFAULT_MODEL];
  return ((usage.input_tokens ?? 0) * i + (usage.cache_creation_input_tokens ?? 0) * i * 1.25 + (usage.cache_read_input_tokens ?? 0) * i * 0.1 + (usage.output_tokens ?? 0) * o) / 1e6;
}

// Mock model for offline tests: echoes each line in a clearly fake form, labelling speech lines.
function mockReply(user) {
  const src = (user.match(/<source>\n([\s\S]*?)\n<\/source>/) ?? [])[1] ?? '';
  const out = src.split('\n').map(l => {
    const m = l.match(/^\[(\d+)\] (.*)$/); if (!m) return '';
    if (isSeparator(m[2])) return `[${m[1]}] ${m[2]}`;
    return /^[「『]/.test(m[2]) ? `[${m[1]}] Mock Speaker: [Mock speech, line ${m[1]}.]` : `[${m[1]}] Mock narration, line ${m[1]}.`;
  }).filter(Boolean);
  return { text: `${/chapter title/.test(user) ? '<title>Mock Title</title>\n' : ''}<translation>\n${out.join('\n')}\n</translation>\n<new_terms>\n</new_terms>`,
    usage: [{ usage: { input_tokens: Math.round(user.length / 2), output_tokens: Math.round(out.join('\n').length / 4) }, model: 'mock' }], model: 'mock', stop: 'end_turn' };
}

export const configured = env => env.MTL_PROVIDER === 'mock' || (settings(env).engine === 'deepl' ? !!env.DEEPL_API_KEY : hasAnthropic(env));
const jobPrefix = cfg => (cfg.engine === 'deepl' ? 'd2' : MTL_PROMPT_VERSION);

function anthropic(env) {
  if (!hasAnthropic(env)) throw Object.assign(new Error('Machine translation is not set up: the server has no ANTHROPIC_API_KEY.'), { status: 501 });
  return new Anthropic({
    apiKey: env.ANTHROPIC_API_KEY ?? null, authToken: env.ANTHROPIC_AUTH_TOKEN ?? null,
    ...(env.ANTHROPIC_BASE_URL ? { baseURL: env.ANTHROPIC_BASE_URL } : {}),
    timeout: 5 * 60 * 1000, maxRetries: 2,
  });
}

export function makeClient(env) {
  if (env.MTL_PROVIDER === 'mock') return { mock: true };
  if (settings(env).engine === 'deepl') {
    if (!env.DEEPL_API_KEY) throw Object.assign(new Error('Machine translation is not set up: the server has no DEEPL_API_KEY.'), { status: 501 });
    return { deepl: { key: env.DEEPL_API_KEY, base: deeplBase(env.DEEPL_API_KEY, env), kv: env.CACHE, opts: deeplOptions(env) } };
  }
  return anthropic(env);
}

// Chapters translated by a translation service (DeepL, or the services after it), not by Claude.
export const byService = model => !!SERVICE_NAMES[model];

// The translation service for the next part: the best one (serviceOrder) that still has room in its free
// allowance for the rest of the chapter, so a chapter stays with one service where it can; else the best with
// room for this part. The service already in use keeps the chapter while this part fits. DeepL's allowance is
// DeepL's own count (a Pro key has no limit: it is paid, within MTL_MONTHLY_USD); the others' are counted here
// per month. Returns null when every allowance is used up.
async function pickService({ env, state, plan, partChars, restChars, skip = [] }) {
  const m = monthKey(), counted = await state.serviceUsage(m);
  const room = {};
  for (const name of serviceOrder(env)) {
    if (skip.includes(name)) continue;
    if (name === 'deepl') {
      if (!env.DEEPL_API_KEY) continue;
      const u = await deeplUsage(env);
      room.deepl = u?.limit ? u.limit - u.used : u?.error ? 0 : Infinity;
    } else if (ENGINES[name].ready(env)) room[name] = Math.floor(freeChars(env, name) * 0.97) - (counted[name] ?? 0);
  }
  const names = Object.keys(room);
  if (plan.service && room[plan.service] >= partChars) return plan.service;
  return names.find(n => room[n] >= restChars) ?? names.find(n => room[n] >= partChars) ?? null;
}

// One request to the requested model only: no server-side fallback to another model if it declines.
async function callModel(client, { model, effort }, user, { system = SYSTEM_PROMPT, task, maxTokens = 16000 } = {}) {
  if (client.mock) return mockReply(user);
  const res = await client.messages.create({
    model, max_tokens: maxTokens,
    output_config: { effort },
    // A string is one cached block (the eval relay); a list caches its first block (the shared style guide).
    system: (Array.isArray(system) ? system : [system]).map((text, i) => ({ type: 'text', text, ...(i === 0 ? { cache_control: { type: 'ephemeral' } } : {}) })),
    messages: [{ role: 'user', content: user }],
  });
  const usage = [{ usage: res.usage, model: res.model }];
  if (res.stop_reason === 'refusal') throw declined(`a ${res.stop_details?.category ?? 'policy'} refusal`, [{ usage }], task);
  const text = res.content.filter(b => b.type === 'text').map(b => b.text).join('');
  return { text, usage, model: res.model, stop: res.stop_reason };
}

// Claude may decline (a refusal, or a reply that explains instead of doing the task, e.g. because
// translating a whole chapter reproduces the book). That decision stands: no other model, no re-asking.
function declined(reason, calls, task = 'translate this chapter') {
  return Object.assign(new Error(`Claude declined to ${task} (${String(reason).replace(/\s+/g, ' ').trim().slice(0, 280)}).`), { status: 422, declined: true, calls });
}

const ZERO = () => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, usd: 0, calls: 0 });
// Token and dollar totals over model calls (each call lists one usage entry per model that ran).
function addUp(calls) {
  const t = ZERO();
  for (const c of calls) for (const { usage = {}, model } of c.usage) {
    t.input += usage.input_tokens ?? 0; t.output += usage.output_tokens ?? 0;
    t.cacheRead += usage.cache_read_input_tokens ?? 0; t.cacheWrite += usage.cache_creation_input_tokens ?? 0;
    t.usd += costOf(usage, PRICES[model] ? model : DEFAULT_MODEL); t.calls++;
  }
  t.usd = +t.usd.toFixed(5);
  return t;
}

// Translate part k: one call, then (only if lines are missing or untranslated) one repair call. A part
// that still has gaps throws instead of being saved, so nothing is ever dropped silently.
export async function translatePart({ client, cfg, arc, src, plan, k, done, terms, prevChapterTail, hints = {} }) {
  if (client.deepl) {
    // Claude's reading of the chapter, when there is one: each character's pronouns and name spelling.
    const o = { ...DEEPL_DEFAULTS, ...client.deepl.opts };
    const cast = hints.cast ?? hints.pronouns;
    const pronouns = o.model && cast ? pronounInstructions(cast, 10 - (o.instructions?.length ?? 0)) : [];
    return deeplPart({ d: { ...client.deepl, opts: { ...o, instructions: [...(o.instructions ?? []), ...pronouns] } }, src, plan, k });
  }
  const calls = [];
  // Every error carries the usage of the calls made so far (a decline on the repair request included).
  const call = user => callModel(client, cfg, user).then(r => { calls.push(r); return r; }, e => { e.calls = [...calls, ...(e.calls ?? [])]; throw e; });
  const { from, to } = plan.parts[k];
  let r = await call(partPrompt({ arc, src, plan, k, done, terms, prevChapterTail }));
  if (r.stop === 'max_tokens') throw Object.assign(new Error(`part ${k + 1} was too long for one reply`), { status: 502, tooLong: true, calls });
  let got = parseReply(r.text);
  if (!Object.keys(got.lines).length) throw declined(r.text || 'empty reply', calls);
  // A reply that numbered this part's lines from 1 instead of keeping the source numbers: map by order.
  const expected = to - from, keys = Object.keys(got.lines).map(Number).sort((a, b) => a - b);
  if (from > 0 && keys.length === expected && keys[0] === 1 && keys.at(-1) === expected) got = { ...got, lines: Object.fromEntries(keys.map(n => [n + from, got.lines[n]])) };
  const lines = { ...got.lines };
  const newTerms = { ...got.terms };
  let bad = problems(src, from, to, lines);
  if (bad.length) {
    const all = { ...done, ...lines };
    r = await call(repairPrompt({ arc, src, numbers: bad, done: all }));
    const fix = parseReply(r.text);
    if (!Object.keys(fix.lines).length) throw declined(r.text || 'empty reply', calls);
    for (const n of bad) if (fix.lines[n] != null) lines[n] = fix.lines[n];
    Object.assign(newTerms, fix.terms);
    bad = problems(src, from, to, lines);
    if (bad.length) throw Object.assign(new Error(`part ${k + 1}: lines ${bad.slice(0, 8).join(', ')}${bad.length > 8 ? '…' : ''} could not be translated`), { status: 502, calls });
  }
  const out = {};
  for (let n = from + 1; n <= to; n++) out[n] = isSeparator(src.lines[n - 1]) ? src.lines[n - 1] : lines[n];
  return { k, lines: out, title: got.title, terms: newTerms, usage: addUp(calls), model: calls[0].model };
}

// ---------- speaker labels (DeepL chapters) ----------

// Who says each whole-line quote, from one Claude request over the chapter's Japanese (shared/labels.js).
// Returns {status: 'done' | 'declined', labels: {n: name}, usage, model, reason?}. A refusal, or a reply
// with no labels in it, is a decline: it stands (no other model, no re-asking) and the chapter keeps its
// unlabeled speech. Other failures (network, overload, a cut-off reply) throw with the usage in e.calls.
export async function labelChapter({ client, cfg, arc, src, known = [] }) {
  const want = speechLines(src);
  if (!want.length) return { status: 'done', labels: {}, usage: ZERO(), model: null };
  const task = 'label the speakers in this chapter';
  let r;
  try { r = await callModel(client, { model: cfg.labelModel, effort: cfg.labelEffort ?? cfg.effort }, labelPrompt({ arc, src, want, known }), { system: LABEL_SYSTEM, task }); }
  catch (e) {
    if (e.declined) return { status: 'declined', labels: {}, usage: addUp(e.calls ?? []), model: cfg.labelModel, reason: e.message };
    throw e;
  }
  const calls = [r], labels = parseLabels(r.text, want);
  if (!Object.keys(labels).length) {
    if (r.stop === 'max_tokens') throw Object.assign(new Error('the speaker labels were cut off'), { status: 502, calls });
    return { status: 'declined', labels: {}, usage: addUp(calls), model: r.model, reason: declined(r.text || 'empty reply', calls, task).message };
  }
  const cast = parseCast(r.text);
  return { status: 'done', labels, cast, pronouns: Object.fromEntries(cast.map(c => [c.name, c.pronoun])), usage: addUp(calls), model: r.model };
}

// A generous estimate of one labeling request, for the budget check: the cached system prompt written
// once, the chapter's Japanese, and the reasoning plus one short line per label.
function labelEstimate(cfg, src) {
  const [i, o] = PRICES[cfg.labelModel] ?? PRICES[DEFAULT_MODEL];
  return (32000 * i * 1.25 + src.lines.join('').length * 1.2 * i + (8000 + speechLines(src).length * 12) * o) / 1e6;
}

// ---------- name and pronoun check (DeepL chapters) ----------

// One Claude request over the chapter's Japanese and English (shared/checks.js). Returns {status: 'done' |
// 'declined', fixes: [{n, old, new}], usage, model, reason?}. A refusal, or a reply without <fixes>, is a
// decline: it stands and the chapter keeps DeepL's text. Other failures throw with the usage in e.calls.
export async function checkChapter({ client, model, effort, src, lines, cast = [], system = CHECK_SYSTEM }) {
  const task = 'check the names and pronouns in this chapter';
  let r;
  try { r = await callModel(client, { model, effort }, checkPrompt({ src, lines, cast }), { system, task, maxTokens: 21000 }); }
  catch (e) {
    if (e.declined) return { status: 'declined', fixes: [], usage: addUp(e.calls ?? []), model, reason: e.message };
    throw e;
  }
  const calls = [r], fixes = parseFixes(r.text);
  if (!fixes) {
    if (r.stop === 'max_tokens') throw Object.assign(new Error('the name and pronoun check was cut off'), { status: 502, calls });
    return { status: 'declined', fixes: [], usage: addUp(calls), model: r.model, reason: declined(r.text || 'empty reply', calls, task).message };
  }
  return { status: 'done', fixes, usage: addUp(calls), model: r.model };
}
function checkEstimate(model, src) {
  const [i, o] = PRICES[model] ?? PRICES[DEFAULT_MODEL];
  return (45000 * i * 1.25 + src.lines.join('').length * 2.5 * i + 8000 * o) / 1e6;
}

// ---------- assembling a chapter ----------

export function mtlHeading(entry, enTitle) {
  const info = entry.jp ?? {};
  if (entry.side) return { title: entry.title, tocTitle: entry.title }; // side stories keep their curated title
  const kind = info.num != null ? `Chapter ${info.num}` : KIND_LABEL[info.piece] ?? 'Interlude';
  return { title: `Arc ${entry.arc}, ${kind} – “${enTitle}”`, tocTitle: `${kind}: ${enTitle}` };
}

// The finished English lines ({n: text}) before the name and pronoun check: parts repaired, speaker labels on.
export function assembleLines(src, parts, labeled = null) {
  let lines = {};
  for (const p of parts) for (const [n, l] of Object.entries(p.lines)) lines[n] = dropAddedQuotes(repairSpeech(l), src.lines[n - 1]);
  if (labeled) lines = labelOpenedSpeech(applyLabels(lines, labeled.labels), src, labeled.labels);
  return lines;
}

// `labeled`: the speaker-label step's result for a DeepL chapter (labelChapter), or null; `checked`: the
// name and pronoun check's result (checkChapter), or null.
export async function assemble(entry, src, parts, meta = {}, labeled = null, checked = null) {
  let lines = assembleLines(src, parts, labeled), applied = 0;
  if (checked?.fixes?.length) ({ lines, applied } = applyFixes(lines, checked.fixes));
  const blocks = src.lines.map((l, i) => ({ tag: 'p', text: isSeparator(l) ? '※ ※ ※' : lines[i + 1] }));
  const segments = blocksToSegments(blocks).map((s, i) => ({ ...s, i }));
  const enTitle = parts.find(p => p.title)?.title || src.title.match(/『(.*)』/)?.[1] || src.title;
  const { title, tocTitle } = mtlHeading(entry, enTitle);
  const usage = ZERO();
  for (const p of [...parts, labeled, checked].filter(Boolean)) for (const k of Object.keys(usage)) usage[k] += p.usage?.[k] ?? 0;
  usage.usd = +usage.usd.toFixed(4);
  const labels = labeled && { status: labeled.status, model: labeled.model ?? null, count: Object.values(labeled.labels ?? {}).filter(l => l !== '-').length, ...(labeled.reason ? { reason: labeled.reason } : {}) };
  return {
    id: entry.id, order: entry.order, arc: entry.arc, title, tocTitle,
    sourceUrl: entry.url, host: entry.host, kind: 'mtl',
    sourceModified: null, fetchedAt: new Date().toISOString(),
    mtl: { model: parts[0]?.model ?? null, ...(parts.some(p => p.model !== parts[0]?.model || p.repaired && p.repaired.service !== p.model) || parts[0]?.model !== 'deepl' && byService(parts[0]?.model) ? { services: [...new Set(parts.flatMap(p => [p.model, p.repaired?.service].filter(Boolean)))] } : {}), promptVersion: MTL_PROMPT_VERSION, guide: GUIDE_FETCHED, jpTitle: src.title, enTitle, usage, ...(labels ? { labels } : {}), ...(checked ? { check: { status: checked.status, model: checked.model ?? null, fixes: applied, ...(checked.reason ? { reason: checked.reason } : {}) } } : {}), ...meta },
    contentHash: await contentHash(segments),
    stats: summarize(segments),
    segments,
  };
}

// ---------- storage ----------

// JSON blobs: R2 when bound, else the KV-like cache (local dev).
export function blobs(env) {
  if (env.AUDIO) return {
    async get(k) { const o = await env.AUDIO.get(k); return o ? JSON.parse(await o.text()) : null; },
    async put(k, v) { await env.AUDIO.put(k, JSON.stringify(v), { httpMetadata: { contentType: 'application/json' } }); },
  };
  const kv = env.STATE ?? env.CACHE;
  if (!kv) throw Object.assign(new Error('No storage configured for translations (R2 binding AUDIO).'), { status: 501 });
  return {
    async get(k) { const raw = await kv.get('blob:' + k); return raw ? JSON.parse(raw) : null; },
    async put(k, v) { await kv.put('blob:' + k, JSON.stringify(v)); },
  };
}

const COLS = ['job', 'status', 'title', 'parts', 'done', 'error', 'cost'];
// Per-chapter state, locks and the monthly spend: D1 when bound, else the KV-like cache (single process).
export function stateStore(env) {
  if (env.DB) {
    const db = env.DB;
    let ready = false;
    const init = async () => {
      if (ready) return;
      await db.prepare(`CREATE TABLE IF NOT EXISTS mtl_chapters (id TEXT PRIMARY KEY, job TEXT, status TEXT NOT NULL DEFAULT 'new', title TEXT,
        parts INTEGER NOT NULL DEFAULT 0, done INTEGER NOT NULL DEFAULT 0, error TEXT, cost REAL NOT NULL DEFAULT 0,
        lock_until INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL DEFAULT 0)`).run();
      await db.prepare('CREATE TABLE IF NOT EXISTS mtl_usage (month TEXT PRIMARY KEY, usd REAL NOT NULL DEFAULT 0, input INTEGER NOT NULL DEFAULT 0, output INTEGER NOT NULL DEFAULT 0, calls INTEGER NOT NULL DEFAULT 0)').run();
      await db.prepare('CREATE TABLE IF NOT EXISTS mtl_service_usage (month TEXT NOT NULL, service TEXT NOT NULL, chars INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (month, service))').run();
      ready = true;
    };
    return {
      async get(id) { await init(); return await db.prepare('SELECT * FROM mtl_chapters WHERE id = ?').bind(id).first(); },
      async all() { await init(); return (await db.prepare('SELECT id, job, status, title, parts, done, error, cost, updated_at FROM mtl_chapters ORDER BY id').all()).results; },
      async update(id, patch) {
        await init();
        const keys = Object.keys(patch).filter(k => COLS.includes(k));
        await db.prepare('INSERT OR IGNORE INTO mtl_chapters (id, updated_at) VALUES (?, ?)').bind(id, Date.now()).run();
        if (keys.length) await db.prepare(`UPDATE mtl_chapters SET ${keys.map(k => `${k} = ?`).join(', ')}, updated_at = ? WHERE id = ?`).bind(...keys.map(k => patch[k] ?? null), Date.now(), id).run();
      },
      async lock(id) {
        await init();
        const now = Date.now();
        await db.prepare('INSERT OR IGNORE INTO mtl_chapters (id, updated_at) VALUES (?, ?)').bind(id, now).run();
        const r = await db.prepare('UPDATE mtl_chapters SET lock_until = ? WHERE id = ? AND lock_until < ?').bind(now + LOCK_MS, id, now).run();
        return (r.meta?.changes ?? 0) === 1;
      },
      async unlock(id) { await init(); await db.prepare('UPDATE mtl_chapters SET lock_until = 0 WHERE id = ?').bind(id).run(); },
      async usage(m) { await init(); return await db.prepare('SELECT usd, input, output, calls FROM mtl_usage WHERE month = ?').bind(m).first() ?? { usd: 0, input: 0, output: 0, calls: 0 }; },
      // Characters sent to each translation service other than DeepL this month: {google: n, …}.
      async serviceUsage(m) { await init(); return Object.fromEntries((await db.prepare('SELECT service, chars FROM mtl_service_usage WHERE month = ?').bind(m).all()).results.map(r => [r.service, r.chars])); },
      async addServiceChars(m, service, n) { await init(); await db.prepare('INSERT INTO mtl_service_usage (month, service, chars) VALUES (?, ?, ?) ON CONFLICT (month, service) DO UPDATE SET chars = chars + excluded.chars').bind(m, service, n).run(); },
      async addUsage(m, u) {
        await init();
        await db.prepare(`INSERT INTO mtl_usage (month, usd, input, output, calls) VALUES (?, ?, ?, ?, ?) ON CONFLICT (month) DO UPDATE SET
          usd = usd + excluded.usd, input = input + excluded.input, output = output + excluded.output, calls = calls + excluded.calls`).bind(m, u.usd, u.input + u.cacheRead + u.cacheWrite, u.output, u.calls).run();
      },
    };
  }
  const kv = env.STATE ?? env.CACHE;
  const mem = stateStore.mem ??= new Map();
  const read = async () => JSON.parse((kv && await kv.get('mtl:state')) || '{}');
  const write = async s => kv?.put('mtl:state', JSON.stringify(s), { expirationTtl: 400 * 24 * 3600 });
  return {
    async get(id) { return (await read())[id] ?? null; },
    async all() { return Object.entries(await read()).map(([id, r]) => ({ id, ...r })); },
    async update(id, patch) { const s = await read(); s[id] = { ...s[id], ...Object.fromEntries(Object.entries(patch).filter(([k]) => COLS.includes(k))), updated_at: Date.now() }; await write(s); },
    async lock(id) { const now = Date.now(); if ((mem.get(id) ?? 0) > now) return false; mem.set(id, now + LOCK_MS); return true; },
    async unlock(id) { mem.delete(id); },
    async usage(m) { return JSON.parse((kv && await kv.get('mtl:usage:' + m)) || 'null') ?? { usd: 0, input: 0, output: 0, calls: 0 }; },
    async serviceUsage(m) { return JSON.parse((kv && await kv.get('mtl:svc:' + m)) || '{}'); },
    async addServiceChars(m, service, n) { const u = await this.serviceUsage(m); u[service] = (u[service] ?? 0) + n; await kv?.put('mtl:svc:' + m, JSON.stringify(u), { expirationTtl: 400 * 24 * 3600 }); },
    async addUsage(m, u) {
      const cur = await this.usage(m);
      const next = { usd: cur.usd + u.usd, input: cur.input + u.input + u.cacheRead + u.cacheWrite, output: cur.output + u.output, calls: cur.calls + u.calls };
      await kv?.put('mtl:usage:' + m, JSON.stringify(next), { expirationTtl: 400 * 24 * 3600 });
    },
  };
}

// English titles of finished chapters, for the TOC.
export async function mtlTitles(env) {
  try { return Object.fromEntries((await stateStore(env).all()).filter(r => r.status === 'done' && r.title).map(r => [r.id, r.title])); }
  catch { return {}; }
}

// The syosetu episode list. The Narou API gives the episode count; each index page (100 episodes) is
// cached under a key that includes how many episodes it should hold, so only the last page is refetched
// when a new episode appears.
// When syosetu can't be reached (it sometimes turns Cloudflare away), the last complete list is used, so
// the machine-translation chapters don't drop out of the reading list. The owner's CLI can also hand the
// server the list it fetched (POST /api/mtl/episodes): kept for a week, it is used while it is longer than
// what the server can see, so a new episode reaches the reading list without waiting for the server.
const JP_LAST = 'jpidx:v1:last', JP_HANDED = 'jpidx:v1:handed';
export async function loadJpIndex(env, fetchText) {
  const handed = env.CACHE && JSON.parse((await env.CACHE.get(JP_HANDED)) || 'null');
  let eps;
  try { eps = await fetchJpIndex(env, fetchText); }
  catch (e) {
    const last = env.CACHE && JSON.parse((await env.CACHE.get(JP_LAST)) || 'null');
    eps = [last, handed].filter(Boolean).sort((a, b) => b.length - a.length)[0];
    if (!eps) throw e;
    return eps;
  }
  if (handed && handed.length > eps.length) eps = handed;
  await env.CACHE?.put(JP_LAST, JSON.stringify(eps));
  return eps;
}
// An episode list from the CLI: [{n, heading, title}] in syosetu order, as parseIndexPage gives them. It must
// hold every episode the server already knows, under the same titles, so a bad list can't drop chapters.
export async function handJpIndex(env, episodes) {
  const bad = msg => Object.assign(new Error(msg), { status: 400 });
  if (!Array.isArray(episodes) || !episodes.length || episodes.length > 10000) throw bad('episodes: a list of syosetu episodes');
  const eps = episodes.map((e, k) => {
    if (e?.n !== k + 1 || typeof e.title !== 'string' || !e.title || e.title.length > 300 || (e.heading != null && (typeof e.heading !== 'string' || e.heading.length > 300))) throw bad(`episode ${k + 1} is not usable`);
    return { n: e.n, heading: e.heading ?? null, title: e.title };
  });
  const known = JSON.parse((await env.CACHE.get(JP_LAST)) || 'null') ?? [];
  if (eps.length < known.length) throw Object.assign(new Error(`the list has ${eps.length} episodes; the server already knows ${known.length}`), { status: 409 });
  const norm = s => (s ?? '').normalize('NFKC').replace(/\s+/g, '');
  const changed = known.find((e, k) => norm(e.title) !== norm(eps[k].title));
  if (changed) throw Object.assign(new Error(`episode ${changed.n} is “${eps[changed.n - 1].title}” here, “${changed.title}” on the server`), { status: 409 });
  await env.CACHE.put(JP_HANDED, JSON.stringify(eps), { expirationTtl: 7 * 24 * 3600 });
  await env.CACHE.put(JP_LAST, JSON.stringify(eps));
  return { episodes: eps.length, added: eps.length - known.length };
}
async function fetchJpIndex(env, fetchText) {
  const kv = env.CACHE;
  let total = null, first = null;
  try { total = JSON.parse(await fetchText(NAROU_API, 'application/json')).find(x => x.general_all_no)?.general_all_no ?? null; } catch { /* use the pager */ }
  if (!total) { first = parseIndexPage(await fetchText(indexPageUrl(1))); total = first.lastPage * PER_PAGE; }
  const pages = Math.ceil(total / PER_PAGE);
  const out = [];
  for (let p = 1; p <= pages; p++) {
    const expect = p < pages ? PER_PAGE : total - PER_PAGE * (pages - 1);
    const key = `jpidx:v1:p${p}:${expect}`;
    let eps = kv ? JSON.parse((await kv.get(key)) || 'null') : null;
    if (!eps) {
      eps = (p === 1 && first ? first : parseIndexPage(await fetchText(indexPageUrl(p)))).episodes;
      if (kv && eps.length === expect) await kv.put(key, JSON.stringify(eps), { expirationTtl: 30 * 24 * 3600 });
    }
    out.push(...eps);
  }
  return out;
}

// The Japanese text of an episode, fetched once and kept. If syosetu turns the server away, the owner's
// CLI can fetch the page itself and hand it over (POST /api/mtl/source); both go through checkSource.
function checkSource(entry, ep) {
  const norm = s => (s ?? '').normalize('NFKC').replace(/\s+/g, '');
  const lines = (ep.lines ?? []).filter(l => typeof l === 'string' && l.trim());
  if (!lines.length || lines.length > 5000 || lines.some(l => l.length > 5000)) throw Object.assign(new Error(`no usable text for ${entry.url}`), { status: 422 });
  if (entry.jp?.title && norm(ep.title) !== norm(entry.jp.title)) throw Object.assign(new Error(`${entry.url} now holds “${ep.title}”, not “${entry.jp.title}”; the episode list changed, try again in a few hours`), { status: 409 });
  return { episode: entry.jp?.episode ?? null, url: entry.url, title: ep.title, lines, fetchedAt: new Date().toISOString() };
}
async function source(env, entry, fetchText) {
  const store = blobs(env);
  const key = `mtl/${entry.id}/src.json`;
  let src = await store.get(key);
  if (src) return src;
  try { src = checkSource(entry, parseEpisode(await fetchText(entry.url))); }
  catch (e) { if (/upstream (403|429)/.test(e.message)) e.code = 'source-blocked'; throw e; }
  await store.put(key, src);
  return src;
}

const row0Declined = (row, cfg) => row?.status === 'declined' && cfg.engine !== 'claude';

// Units of work in a job: its parts, plus the speaker-label step for DeepL.
const steps = plan => plan.parts.length + (plan.labels ? 1 : 0) + (plan.check ? 1 : 0);

// Why a finished chapter's speaker labels can't be redone ('done' when there's nothing to redo), or null.
function noRelabel(finished, cfg) {
  const s = finished.mtl?.labels?.status;
  if (!byService(finished.mtl?.model) || !finished.mtl?.job || s === 'done') return 'done';
  if (s === 'declined') return 'Claude declined to label the speakers in this chapter, and that stands.';
  if (!cfg.labels) return 'Speaker labels need DeepL as the engine and an ANTHROPIC_API_KEY on the server (and MTL_LABELS not set to off).';
  return null;
}

// The speaker-label step of a DeepL chapter. Skipped (speech stays unlabeled) when labels are off or the
// month's budget can't cover it. Any other failure but a decline fails the request, so the client asks
// again; after three tries the chapter is put together without labels (the reader's Add speaker labels
// button can try again later).
async function labelStep({ env, cfg, state, store, row, plan, base, entry, src, id }) {
  const skip = reason => ({ status: 'skipped', reason, labels: {}, usage: ZERO(), model: null });
  if (!cfg.labels) return skip('speaker labels are off (no ANTHROPIC_API_KEY, or MTL_LABELS=off)');
  const m = monthKey(), used = await state.usage(m);
  if (used.usd + labelEstimate(cfg, src) > cfg.capUsd) return skip(`the monthly budget is used up ($${used.usd.toFixed(2)} of $${cfg.capUsd})`);
  let labeled;
  try {
    labeled = await labelChapter({ client: anthropic(env), cfg, arc: entry.arc, src, known: knownLabels(await store.get('mtl/speakers.json') ?? {}) });
  } catch (e) {
    const u = addUp(e.calls ?? []);
    if (u.calls) { await state.addUsage(m, u); row.cost = (row.cost ?? 0) + u.usd; await state.update(id, { cost: row.cost }); }
    plan.labelTries = (plan.labelTries ?? 0) + 1;
    await store.put(`${base}/plan.json`, plan);
    const why = String(e.error?.error?.message ?? e.message ?? e).slice(0, 240);   // the API's own message, not the raw body
    // An account out of credit, or a key Anthropic refuses, won't fix itself in a minute: go on without labels.
    if (e.status === 401 || e.status === 403 || /credit balance|billing/i.test(why)) {
      labeled = { status: 'skipped', reason: `the Anthropic API refused: ${why}`, labels: {}, usage: ZERO(), model: null };
      return labeled;
    }
    if (plan.labelTries < 3) throw Object.assign(new Error(`Adding speaker labels failed: ${why}`), { status: 502, stage: 'labels' });
    labeled = { status: 'error', reason: `the labeling request failed: ${why}`, labels: {}, usage: ZERO(), model: null };
  }
  await state.addUsage(m, labeled.usage);
  row.cost = (row.cost ?? 0) + labeled.usage.usd;
  await state.update(id, { cost: row.cost });
  return labeled;
}

// The name and pronoun check of a DeepL chapter, like labelStep: skipped when it is off or the budget can't
// cover it; a failure other than a decline fails the request, and after three tries the chapter is put
// together without it. `model` overrides the configured one (scripts/mtl.mjs recheck --model).
async function checkStep({ env, cfg, state, store, row, plan, base, src, id, lines, cast, parts, model = cfg.checkModel, effort = cfg.checkEffort }) {
  const skip = reason => ({ status: 'skipped', reason, fixes: [], usage: ZERO(), model: null });
  if (!hasAnthropic(env)) return skip('no ANTHROPIC_API_KEY');
  const m = monthKey(), used = await state.usage(m);
  if (used.usd + checkEstimate(model, src) > cfg.capUsd) return skip(`the monthly budget is used up ($${used.usd.toFixed(2)} of $${cfg.capUsd})`);
  let checked;
  try {
    // Parts from Google, Azure or Amazon also get short mistranslated phrases fixed.
    const system = parts.some(p => p.model in ENGINES) ? CHECK_SYSTEM_FIX : CHECK_SYSTEM;
    checked = await checkChapter({ client: anthropic(env), model, effort, src, lines, cast, system });
  } catch (e) {
    const u = addUp(e.calls ?? []);
    if (u.calls) { await state.addUsage(m, u); row.cost = (row.cost ?? 0) + u.usd; await state.update(id, { cost: row.cost }); }
    plan.checkTries = (plan.checkTries ?? 0) + 1;
    await store.put(`${base}/plan.json`, plan);
    const why = String(e.error?.error?.message ?? e.message ?? e).slice(0, 240);
    if (e.status === 401 || e.status === 403 || /credit balance|billing/i.test(why)) return skip(`the Anthropic API refused: ${why}`);
    if (plan.checkTries < 3) throw Object.assign(new Error(`Checking names and pronouns failed: ${why}`), { status: 502, stage: 'check' });
    return { status: 'error', reason: `the check request failed: ${why}`, fixes: [], usage: ZERO(), model: null };
  }
  await state.addUsage(m, checked.usage);
  row.cost = (row.cost ?? 0) + checked.usage.usd;
  await state.update(id, { cost: row.cost });
  return checked;
}

// ---------- routes ----------

// Translations are locked behind cloud voice access: the same owner check as generated audio.
const LOCKED = {
  locked: 'Machine-translated chapters are locked behind cloud voice access, which isn’t set up yet (OWNER_NS; see Voices → Cloud voices → owner id).',
  nosync: 'Machine-translated chapters need cloud voice access: turn on sync with the owner’s sync code (Settings → Sync between devices).',
  forbidden: 'Machine-translated chapters need cloud voice access, and this sync code doesn’t have it.',
};
async function owner(request, env) {
  const a = await cloudAccess(request, env);
  return a.ok ? a : { ok: false, res: json({ error: LOCKED[a.why], code: a.why }, 403) };
}

// GET /api/chapter/<mtl id>: the finished chapter, or its progress (202) while it isn't done.
export async function mtlChapter(request, env, entry, { prevId, nextId }) {
  const a = await owner(request, env); if (!a.ok) return a.res;
  const done = await blobs(env).get(`mtl/${entry.id}/chapter.json`);
  // A Claude decline doesn't apply once another engine translates.
  if (row0Declined(await stateStore(env).get(entry.id), settings(env))) await stateStore(env).update(entry.id, { status: 'new', error: null });
  if (done) return json({ ...done, order: entry.order, prevId, nextId });
  const row = await stateStore(env).get(entry.id), cfg = settings(env);
  // Where the job is: Claude reading the chapter (labels and pronouns, the first step), or DeepL's parts.
  const plan = row?.job ? await blobs(env).get(`mtl/${entry.id}/${row.job}/plan.json`) : null;
  const read = plan?.labels ? !!(await blobs(env).get(`mtl/${entry.id}/${row.job}/labels.json`)) : true;
  const partsDone = plan ? Math.min(plan.parts.length, Math.max(0, (row.done ?? 0) - (plan.labels && read ? 1 : 0))) : 0;
  const where = plan ? { stage: !read ? 'labels' : plan.check && partsDone === plan.parts.length ? 'check' : 'translate', partsDone, partsTotal: plan.parts.length } : {};
  return json({
    id: entry.id, order: entry.order, arc: entry.arc, title: entry.title, tocTitle: entry.title, sourceUrl: entry.url, host: entry.host, kind: 'mtl',
    segments: [], stats: summarize([]), prevId, nextId,
    mtl: { status: ['error', 'declined'].includes(row?.status) ? row.status : row?.done ? 'partial' : 'new', done: row?.done ?? 0, total: row?.parts ?? null, error: row?.error ?? null,
      configured: configured(env), engine: cfg.engine, labels: cfg.labels, ...where },
  }, 202);
}

export async function handleMtl(request, env, url, { getToc, loadChapter, fetchText, onDone }) {
  const path = url.pathname.replace(/\/+$/, '');
  const a = await owner(request, env); if (!a.ok) return a.res;
  const cfg = settings(env);
  const state = stateStore(env);

  // The Japanese text of a chapter, fetched by the owner's CLI when syosetu blocks the server.
  if (path === '/api/mtl/source' && request.method === 'POST') {
    const { id, title, lines } = await request.json();
    const { value: toc } = await getToc();
    const entry = toc.chapters.find(c => c.id === id);
    if (!entry || entry.kind !== 'mtl') return json({ error: `not a machine-translation chapter: ${id}` }, 404);
    const store = blobs(env), key = `mtl/${id}/src.json`;
    if (!(await store.get(key))) await store.put(key, checkSource(entry, { title, lines }));
    return json({ ok: true });
  }

  // The syosetu episode list, fetched by the owner's CLI, so a new episode shows up in the reading list at once
  // (the server sees syosetu late or not at all). The reading list is rebuilt with it.
  if (path === '/api/mtl/episodes' && request.method === 'POST') {
    try {
      const r = await handJpIndex(env, (await request.json()).episodes);
      await onDone?.();
      return json({ ok: true, ...r });
    } catch (e) { return json({ error: String(e.message ?? e) }, e.status ?? 500); }
  }

  if (path === '/api/mtl/status') {
    const m = monthKey();
    return json({ month: m, usage: await state.usage(m), capUsd: cfg.capUsd, model: cfg.model, effort: cfg.effort,
      engine: cfg.engine, labels: cfg.labels, labelModel: cfg.labels ? cfg.labelModel : null, configured: configured(env),
      deepl: await deeplUsage(env), chapters: await state.all(),
      services: await (async () => { const u = await state.serviceUsage(m); return serviceOrder(env).filter(n => n !== 'deepl').map(n => ({ name: n, ready: ENGINES[n].ready(env), used: u[n] ?? 0, limit: freeChars(env, n) })); })() });
  }

  // Relay for scripts/mtl.mjs eval: the translator's DeepL and Claude requests, made with the server's keys
  // so the keys never leave it. Nothing is stored; Claude's cost counts toward the monthly budget.
  if (path === '/api/mtl/eval' && request.method === 'POST') {
    const { deepl, claude, mt } = await request.json();
    // Other translation services, to compare with DeepL: {mt: {engines: true}} says which have keys,
    // {mt: {engine, lines}} translates a part's Japanese lines.
    if (mt) {
      if (mt.engines) return json(Object.fromEntries(Object.entries(ENGINES).map(([k, e]) => [k, e.ready(env)])));
      if (!Array.isArray(mt.lines) || mt.lines.length > 400 || mt.lines.some(l => typeof l !== 'string') || mt.lines.join('').length > 12000) return json({ error: 'not allowed' }, 400);
      try {
        const lines = await translateLines(mt.engine, env, mt.lines);
        await state.addServiceChars(monthKey(), mt.engine, mt.lines.join('').length);   // counts toward the free allowance
        return json({ lines });
      }
      catch (e) { return json({ error: String(e.message ?? e) }, e.status ?? 502); }
    }
    if (deepl) {
      if (!env.DEEPL_API_KEY) return json({ error: 'The server has no DEEPL_API_KEY.' }, 501);
      const d = { key: env.DEEPL_API_KEY, base: deeplBase(env.DEEPL_API_KEY, env), kv: env.CACHE };
      // A glossary: the one for the server's style guide, or one made from the entries sent (cached by content).
      // {check: true} tries to create it without caching and returns DeepL's own answer; list / delete manage them.
      const auth = { authorization: `DeepL-Auth-Key ${d.key}`, 'content-type': 'application/json' };
      const entries = typeof deepl.body?.entries === 'string' ? deepl.body.entries : undefined;
      if (deepl.path === '/v2/glossaries' && deepl.body?.check) {
        const r = await fetch(`${d.base}/v2/glossaries`, { method: 'POST', headers: auth, body: JSON.stringify({ name: 'mtl-check', source_lang: 'ja', target_lang: 'en', entries: entries ?? glossaryEntries(), entries_format: 'tsv' }) });
        return json({ status: r.status, body: (await r.text()).slice(0, 1000) });
      }
      if (deepl.path === '/v2/glossaries') return json({ glossary_id: await glossaryId(d, entries, { fresh: !!deepl.body?.fresh }) });
      if (deepl.path === '/v2/glossaries/list') return new Response(await (await fetch(`${d.base}/v2/glossaries`, { headers: auth })).text(), { headers: { 'content-type': 'application/json' } });
      if (deepl.path === '/v2/glossaries/delete' && /^[\w-]+$/.test(deepl.body?.id ?? '')) return json({ status: (await fetch(`${d.base}/v2/glossaries/${deepl.body.id}`, { method: 'DELETE', headers: auth })).status });
      if (deepl.path === '/v2/usage') return json(await deeplUsage(env));
      if (deepl.path !== '/v2/translate' || JSON.stringify(deepl.body ?? {}).length > 120_000) return json({ error: 'not allowed' }, 400);
      const r = await fetch(`${d.base}/v2/translate`, { method: 'POST', headers: { authorization: `DeepL-Auth-Key ${d.key}`, 'content-type': 'application/json' }, body: JSON.stringify(deepl.body) });
      return new Response(await r.text(), { status: r.status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'private, no-store' } });
    }
    if (claude) {
      if (!hasAnthropic(env)) return json({ error: 'The server has no ANTHROPIC_API_KEY.' }, 501);
      const sys = typeof claude.system === 'string' ? [claude.system] : claude.system;
      if (!Array.isArray(sys) || !sys.length || sys.length > 3 || sys.some(t => typeof t !== 'string') || typeof claude.user !== 'string' || sys.join('').length + claude.user.length > 400_000) return json({ error: 'not allowed' }, 400);
      const m = monthKey(), used = await state.usage(m);
      if (used.usd + 0.5 > cfg.capUsd) return json({ error: 'quota', usedUsd: +used.usd.toFixed(2), capUsd: cfg.capUsd }, 429);
      try {
        const r = await callModel(anthropic(env), { model: claude.model || cfg.labelModel, effort: claude.effort || cfg.effort }, claude.user, { system: sys, task: 'label the speakers in this chapter' });
        const u = addUp([r]);
        await state.addUsage(m, u);
        return json({ text: r.text, stop: r.stop, model: r.model, usage: u });
      } catch (e) {
        const u = addUp(e.calls ?? []);
        if (u.calls) await state.addUsage(m, u);
        return json({ error: String(e.message ?? e), declined: !!e.declined, usage: u }, e.status ?? 502);
      }
    }
    return json({ error: 'nothing to do' }, 400);
  }

  if (path === '/api/mtl/translate' && request.method === 'POST') {
    const { id, restart = false, relabel = false, reassemble = false, repair = false, recheck: recheckAsked = false, checkModel = null, checkEffort = null } = await request.json();
    let recheck = recheckAsked;
    const { value: toc } = await getToc();
    const idx = toc.chapters.findIndex(c => c.id === id);
    const entry = toc.chapters[idx];
    if (!entry || entry.kind !== 'mtl') return json({ error: `not a machine-translation chapter: ${id}` }, 404);
    const store = blobs(env);
    const progress = row => ({ id, status: row?.status ?? 'new', done: row?.done ?? 0, total: row?.parts ?? null, error: row?.error ?? null });
    // Put a finished chapter together again from its stored parts and labels (no DeepL or Claude calls), so
    // fixes to assembly reach chapters already translated.
    if (reassemble || recheck || repair) {
      const finished = await store.get(`mtl/${id}/chapter.json`);
      if (!finished?.mtl?.job) return json({ error: `${id} isn't translated yet` }, 409);
      if (!(await state.lock(id))) return json({ ...progress(await state.get(id)), status: 'busy', retryAfter: 15 });
      try {
        const job = finished.mtl.job, base = `mtl/${id}/${job}`;
        const [plan, src] = [await store.get(`${base}/plan.json`), await store.get(`mtl/${id}/src.json`)];
        const parts = [];
        for (let k = 0; k < (plan?.parts.length ?? 0); k++) { const p = await store.get(`${base}/p${k}.json`); if (!p) break; parts.push(p); }
        if (!plan || !src || parts.length !== plan.parts.length) return json({ error: `the stored parts of ${id} are incomplete` }, 409);
        const labeled = plan.labels ? await store.get(`${base}/labels.json`) : null;
        let checked = await store.get(`${base}/checks.json`), costUsd = finished.mtl.costUsd ?? 0;
        // Lines a service sent back slid against the Japanese (before translateLines checked for it): those
        // chunks are translated again, by the part's service while it has room, and the name check runs again.
        let repaired = null;
        if (repair) {
          if (!byService(finished.mtl.model)) return json({ error: `${id} wasn't translated by a translation service` }, 409);
          repaired = { chunks: 0, lines: 0, chars: 0 };
          for (let k = 0; k < parts.length; k++) {
            const part = parts[k];
            if (!ENGINES[part.model]) continue;
            const chunks = slidChunks(src, plan, k, part.lines);
            if (!chunks.length) continue;
            const need = 2 * chunks.reduce((s, c) => s + c.chars, 0);
            const service = await pickService({ env, state, plan: { service: part.model }, partChars: need, restChars: need, skip: ['deepl'] });
            if (!service) return json({ ...progress(await state.get(id)), status: 'done', error: 'Every translation service’s free allowance is used up for this month.' }, 429);
            const r = await repairPart({ translate: lines => translateLines(service, env, lines), part, chunks });
            await state.addServiceChars(monthKey(), service, r.sent);
            parts[k] = { ...part, lines: r.lines, repaired: { at: new Date().toISOString(), service, lines: r.redone } };
            await store.put(`${base}/p${k}.json`, parts[k]);
            repaired.chunks += chunks.length; repaired.lines += r.redone; repaired.chars += r.sent;
          }
          if (!repaired.chunks) return json({ ...progress(await state.get(id)), status: 'done', repaired });
          recheck = true;
        }
        // Check names and pronouns again (or for the first time, on a chapter translated before the check).
        if (recheck) {
          if (!byService(finished.mtl.model)) return json({ error: `${id} wasn't translated by a translation service` }, 409);
          const model = checkModel && PRICES[checkModel] ? checkModel : cfg.checkModel;
          const row = { ...(await state.get(id)) };
          plan.checkTries = 0;
          const lines = assembleLines(src, parts, labeled);
          try { checked = await checkStep({ env, cfg, state, store, row, plan, base, src, id, lines, cast: labeled?.cast ?? [], parts, model, effort: ['low', 'medium', 'high'].includes(checkEffort) ? checkEffort : cfg.checkEffort }); }
          catch (e) { return json({ ...progress(await state.get(id)), status: 'done', error: String(e.message ?? e), stage: 'check' }, e.status ?? 502); }
          await store.put(`${base}/checks.json`, { ...checked, at: new Date().toISOString() });
          costUsd = +(costUsd + checked.usage.usd).toFixed(4);
        }
        const chapter = await assemble(entry, src, parts, { job, costUsd }, labeled, checked);
        await store.put(`mtl/${id}/chapter.json`, chapter);
        await onDone?.(id);
        return json({ ...progress(await state.get(id)), status: 'done', title: chapter.tocTitle, ...(repaired ? { repaired } : {}), ...(recheck ? { check: chapter.mtl.check } : { reassembled: true }) });
      } finally { await state.unlock(id); }
    }
    if (!restart) {
      // Finished, unless a newer job (Translate again) is still running: then keep going with that one.
      // Relabel goes on with the finished job when its speaker labels were skipped or failed.
      const row = await state.get(id), finished = await store.get(`mtl/${id}/chapter.json`);
      if (finished && (!row?.job || row.status === 'done' || finished.mtl?.job === row.job)) {
        const why = relabel ? noRelabel(finished, cfg) : 'done';
        if (why === 'done') return json({ ...progress(row), status: 'done' });
        if (why) return json({ ...progress(row), status: 'done', error: why }, 409);
      }
    }
    if (!(await state.lock(id))) return json({ ...progress(await state.get(id)), status: 'busy', retryAfter: 15 });
    let redo = false;
    try {
      const client = makeClient(env);
      let row = await state.get(id);
      if (restart || !row?.job || !row.job.startsWith(jobPrefix(cfg) + '-')) {
        row = { job: `${jobPrefix(cfg)}-${Date.now().toString(36)}`, status: 'running', parts: 0, done: 0, error: null, cost: 0 };
        await state.update(id, row);
      }
      const base = `mtl/${id}/${row.job}`;
      const src = await source(env, entry, fetchText);
      let plan = await store.get(`${base}/plan.json`);
      if (!plan) {
        plan = { parts: planParts(src.lines, cfg.partChars), terms: {}, labels: cfg.labels, check: cfg.check, createdAt: Date.now() };
        await store.put(`${base}/plan.json`, plan);
        await state.update(id, { parts: steps(plan), status: 'running' });
      }
      const parts = [];
      for (let k = 0; k < plan.parts.length; k++) { const p = await store.get(`${base}/p${k}.json`); if (!p) break; parts.push(p); }
      // Add speaker labels: run the label step again on the finished job (the chapter stays 'done' meanwhile).
      if (relabel && !restart && parts.length === plan.parts.length && cfg.labels && !['done', 'declined'].includes((await store.get(`${base}/labels.json`))?.status)) {
        redo = true;
        plan.labels = true; plan.labelTries = 0;
        await store.put(`${base}/plan.json`, plan);
      }
      // DeepL chapters: Claude reads the Japanese first (speaker labels and pronouns), in a request of its own,
      // so that DeepL can be told who says each line and which pronouns each character takes.
      const labelsKey = `${base}/labels.json`;
      let labeled = plan.labels && !redo ? await store.get(labelsKey) : null;
      const checksKey = `${base}/checks.json`;
      let checked = plan.check ? await store.get(checksKey) : null, translated = false;
      const stepsDone = () => parts.length + (labeled ? 1 : 0) + (checked ? 1 : 0);
      const more = () => ({ stage: plan.labels && !labeled ? 'labels' : parts.length === plan.parts.length ? 'check' : 'translate', partsDone: parts.length, partsTotal: plan.parts.length });
      if (plan.labels && !labeled) {
        labeled = await labelStep({ env, cfg, state, store, row, plan, base, entry, src, id });
        await store.put(labelsKey, { ...labeled, at: new Date().toISOString() });
        if (labeled.status === 'done') await store.put('mtl/speakers.json', countLabels(await store.get('mtl/speakers.json') ?? {}, labeled.labels));
        if (parts.length < plan.parts.length) {
          await state.update(id, { done: stepsDone(), error: null, status: 'running' });
          return json({ ...progress(await state.get(id)), ...more() });
        }
      }
      if (parts.length < plan.parts.length) {
        const k = parts.length;
        const m = monthKey(), used = await state.usage(m);
        const partChars = src.lines.slice(plan.parts[k].from, plan.parts[k].to).join('').length;
        // DeepL chapters: the best translation service with free characters left (DeepL, then Google, Azure, Amazon).
        let service = null;
        if (client.deepl) {
          const restChars = src.lines.slice(plan.parts[k].from).join('').length;
          service = await pickService({ env, state, plan, partChars, restChars });
          if (!service) {
            await state.update(id, { status: 'error', error: 'Every translation service’s free allowance is used up for this month (DeepL, Google, Microsoft, Amazon).' });
            return json({ ...progress(await state.get(id)), status: 'quota', error: 'Every translation service’s free allowance is used up for this month.' }, 429);
          }
        }
        const estimate = service === 'deepl' ? deeplEstimate(client.deepl.key, partChars) : service ? 0 : 0.15 + (partChars * 1.6 * (PRICES[cfg.model] ?? PRICES[DEFAULT_MODEL])[1]) / 1e6;
        if (used.usd + estimate > cfg.capUsd) {
          await state.update(id, { status: 'error', error: `Monthly translation budget reached ($${used.usd.toFixed(2)} of $${cfg.capUsd}).` });
          return json({ ...progress(await state.get(id)), status: 'quota', error: 'quota', usedUsd: +used.usd.toFixed(2), capUsd: cfg.capUsd }, 429);
        }
        const done = {};
        for (const p of parts) Object.assign(done, p.lines);
        const terms = { ...(await store.get('mtl/terms.json') ?? {}), ...plan.terms };
        let prevChapterTail = [];
        if (k === 0 && toc.chapters[idx - 1] && !client.deepl) {
          try {
            const prev = await loadChapter(toc.chapters[idx - 1].id, request);
            prevChapterTail = (prev.segments ?? []).filter(s => s.type !== 'break').slice(-30).map(s => s.type === 'dialogue' ? `${s.speaker ?? '(unnamed)'}: [${s.text}]` : s.text);
          } catch { /* previous chapter not available (e.g. not translated yet): no context */ }
        }
        const hints = labeled?.status === 'done' ? { cast: labeled.cast, pronouns: labeled.pronouns } : {};
        let part;
        const viaOther = name => otherPart({ translate: lines => translateLines(name, env, lines), src, plan, k, engine: name });
        try {
          if (service && service !== 'deepl') part = await viaOther(service);
          else {
            try { part = await translatePart({ client, cfg, arc: entry.arc, src, plan, k, done, terms, prevChapterTail, hints }); }
            catch (e) {
              // DeepL ran out partway: go on with the next service that has room.
              if (e.code !== 'quota' || !service) throw e;
              service = await pickService({ env, state, plan: {}, partChars, restChars: partChars, skip: ['deepl'] });
              if (!service) throw Object.assign(new Error('Every translation service’s free allowance is used up for this month.'), { status: 429 });
              part = await viaOther(service);
            }
          }
          if (service && service !== 'deepl') await state.addServiceChars(m, service, part.usage.input);
          if (service) plan.service = service;
        } catch (e) {
          if (e.calls) { const u = addUp(e.calls); await state.addUsage(m, u); await state.update(id, { cost: (row.cost ?? 0) + u.usd }); row.cost = (row.cost ?? 0) + u.usd; }
          if (e.tooLong && plan.parts[k].to - plan.parts[k].from > 8) {
            // Split the part in two and let the next request translate the first half.
            const { from, to } = plan.parts[k], mid = from + Math.floor((to - from) / 2);
            plan.parts.splice(k, 1, { from, to: mid }, { from: mid, to });
            await store.put(`${base}/plan.json`, plan);
            await state.update(id, { parts: steps(plan), error: null });
            return json({ ...progress(await state.get(id)), ...more() });
          }
          throw e;
        }
        await store.put(`${base}/p${k}.json`, { ...part, at: new Date().toISOString() });
        parts.push(part);
        plan.terms = { ...plan.terms, ...part.terms };
        await store.put(`${base}/plan.json`, plan);
        await state.addUsage(m, part.usage);
        row.cost = (row.cost ?? 0) + part.usage.usd;
        await state.update(id, { done: stepsDone(), cost: row.cost, error: null, status: 'running' });
        translated = true;
      }
      // DeepL chapters: Claude checks the names and pronouns, in a request of its own after the last part.
      if (parts.length === plan.parts.length && plan.check && !checked) {
        if (translated) return json({ ...progress(await state.get(id)), ...more() });
        const lines = assembleLines(src, parts, labeled);
        checked = await checkStep({ env, cfg, state, store, row, plan, base, src, id, lines, cast: labeled?.cast ?? [], parts });
        await store.put(checksKey, { ...checked, at: new Date().toISOString() });
      }
      if (parts.length === plan.parts.length) {
        const chapter = await assemble(entry, src, parts, { job: row.job, costUsd: +(row.cost ?? 0).toFixed(4) }, labeled, checked);
        await store.put(`mtl/${id}/chapter.json`, chapter);
        await store.put('mtl/terms.json', { ...(await store.get('mtl/terms.json') ?? {}), ...plan.terms });
        await state.update(id, { status: 'done', title: chapter.mtl.enTitle, parts: steps(plan), done: steps(plan), error: null });
        await onDone?.(id);
        return json({ ...progress(await state.get(id)), status: 'done', title: chapter.tocTitle, ...(labeled ? { labels: chapter.mtl.labels } : {}) });
      }
      return json({ ...progress(await state.get(id)), ...more() });
    } catch (e) {
      // A failed relabel leaves the finished chapter as it was.
      const status = redo ? 'done' : e.declined ? 'declined' : 'error';
      await state.update(id, { status, error: String(e.message ?? e).slice(0, 300) });
      return json({ ...progress(await state.get(id)), status: redo ? 'error' : status, error: String(e.message ?? e), ...(e.code ? { code: e.code } : {}), ...(e.stage ? { stage: e.stage } : {}) }, e.status ?? 502);
    } finally {
      await state.unlock(id);
    }
  }

  return json({ error: 'not found' }, 404);
}
