// Speaker casting page (casting.html): the logic without the page, so scripts/casting-test.mjs can test it.
//
// The page edits the synced cloud cast {roles, cast} one speaker label at a time. Every decision is an op
// (applyOp) kept until it is saved, so a save made after another device changed the cast replays the ops on
// that newer copy instead of overwriting it. A voice profile is chosen by traits (sex, speech, pitch, how
// important the character is); pickVoice turns those into a WaveNet voice and pitch, kept distinct from the
// rest of the cast, and the traits stay on the cast entry (`traits`) for re-examining.

import { CHARACTERS, hash } from './voices.js';

// Labels the reader voices with the "???" role (public/js/app.js); they're never cast.
export const UNKNOWN = /^(\?+|voice|someone|unknown)$/i;
export const GENERIC = { male: 'Male Unnamed Character', female: 'Female Unnamed Character', group: 'Group of Characters' };
export const GENERIC_SHORT = { [GENERIC.male]: 'Unnamed man', [GENERIC.female]: 'Unnamed woman', [GENERIC.group]: 'Group' };
export const TRAITS = {
  sex: { label: 'Voice', options: [['m', 'Male'], ['f', 'Female'], ['?', 'Unknown']] },
  speech: { label: 'Speech', options: [['normal', 'Normal'], ['noble', 'Noble'], ['country', 'Country'], ['?', 'Unknown']] },
  pitch: { label: 'Pitch', options: [['high', 'High'], ['low', 'Low'], ['?', 'Unknown']] },
  role: { label: 'Character', options: [['main', 'Important'], ['side', 'Side'], ['?', 'Unknown']] },
};
export const NO_TRAITS = { sex: '?', speech: '?', pitch: '?', role: '?' };
const GENERIC_TRAITS = {
  [GENERIC.male]: { sex: 'm', speech: 'normal', pitch: '?', role: 'main' },
  [GENERIC.female]: { sex: 'f', speech: 'normal', pitch: '?', role: 'main' },
  [GENERIC.group]: { sex: '?', speech: 'normal', pitch: '?', role: 'main' },
};

// WaveNet voices with a Neural2 twin (the server switches to the twin once WaveNet's free tier is used up),
// without en-US-Wavenet-B (no twin). Used until /api/audio/voices answers.
export const WAVENET = [
  ['en-US', 'male', 'ADIJ'], ['en-US', 'female', 'CEFGH'], ['en-GB', 'male', 'BDO'], ['en-GB', 'female', 'ACFN'],
  ['en-AU', 'male', 'BD'], ['en-AU', 'female', 'AC'],
].flatMap(([lang, gender, ls]) => [...ls].map(l => ({ name: `${lang}-Wavenet-${l}`, lang, gender })));

// The catalog the page picks from: /api/audio/voices narrowed like WAVENET.
export function wavenetCatalog(voices) {
  const names = new Set(voices.map(v => v.name));
  const list = voices.filter(v => v.type === 'wavenet' && /^en-(US|GB|AU)$/.test(v.lang) && v.name !== 'en-US-Wavenet-B'
    && names.has(v.name.replace('-Wavenet-', '-Neural2-')) && /^(male|female)$/i.test(v.gender ?? ''))
    .map(v => ({ name: v.name, lang: v.lang, gender: v.gender.toLowerCase() }));
  // Every accent in both genders, or the built-in list (the dev server's test voices are American only).
  const covers = ['en-US', 'en-GB', 'en-AU'].every(l => ['male', 'female'].every(g => list.some(v => v.lang === l && v.gender === g)));
  return covers ? list : WAVENET;
}

// ---------- the index (scripts/speakers.mjs) ----------
// speakers: [name, lines, chars, flat] with flat = [chapter step, lines, chars, first line index, …].
export function decodeIndex(raw) {
  const speakers = raw.speakers.map(([name, lines, chars, flat], id) => {
    const apps = [];
    for (let k = 0, c = 0; k < flat.length; k += 4) { c = k ? c + flat[k] : flat[k]; apps.push([c, flat[k + 1], flat[k + 2], flat[k + 3]]); }
    return { id, name, lines, chars, apps };
  });
  return { ...raw, speakers, byName: new Map(speakers.map(s => [s.name, s])), chapterIdx: new Map(raw.chapters.map((c, k) => [c[0], k])) };
}

// Lines and characters from chapter `from` on.
export function after(sp, from) {
  let lines = 0, chars = 0;
  for (const a of sp.apps) if (a[0] >= from) { lines += a[1]; chars += a[2]; }
  return { lines, chars };
}

// ---------- the cast ----------
// label → the profile that voices it (its own name, or the profile listing it as an alias).
export function owners(cast = {}) {
  const m = new Map();
  for (const [n, p] of Object.entries(cast)) { m.set(n, n); for (const a of p?.aliases ?? []) if (!m.has(a)) m.set(a, n); }
  return m;
}

function detach(cast, name) {
  for (const [n, p] of Object.entries(cast)) {
    if (!p.aliases?.includes(name)) continue;
    const rest = p.aliases.filter(a => a !== name);
    if (rest.length) cast[n] = { ...p, aliases: rest }; else { const { aliases, ...q } = p; cast[n] = q; }
  }
}
// `name` becomes an alias of profile `to`; a profile it had retires and its aliases move along (like the reader's setAliases).
function aliasTo(cast, name, to) {
  if (name === to || !cast[to] || UNKNOWN.test(name.trim())) return;
  detach(cast, name);
  const moved = cast[name]?.aliases ?? [];
  delete cast[name];
  const list = [...(cast[to].aliases ?? [])];
  for (const a of [name, ...moved]) if (a !== to && !list.includes(a)) list.push(a);
  cast[to] = { ...cast[to], aliases: list };
}

// Ops (all JSON, so pending ones survive a reload):
//   {t:'profile', name, profile, label?}   give `name` this voice profile (keeping its aliases); `label`, when it
//                                         differs, becomes an alias of it ("Abel" cast as profile "Vincent")
//   {t:'alias', name, to, create?}         `name` is voiced by profile `to` (created from `create` if missing)
//   {t:'clear', name}                      unassign: drop its profile (its aliases become unassigned) or its alias
//   {t:'reset'}                            empty cast, roles kept (blank slate)
//   {t:'replace', value}                   the whole {roles, cast} (restoring a backup)
export function applyOp(value, op) {
  const v = { roles: { ...(value?.roles ?? {}) }, cast: { ...(value?.cast ?? {}) } };
  const cast = v.cast;
  if (op.t === 'reset') return { roles: v.roles, cast: {} };
  if (op.t === 'replace') return structuredClone(op.value);
  if (op.t === 'profile') {
    detach(cast, op.name);
    const kept = cast[op.name]?.aliases;
    cast[op.name] = { ...op.profile, ...(kept?.length ? { aliases: kept } : {}) };
    if (op.label && op.label !== op.name) aliasTo(cast, op.label, op.name);
  } else if (op.t === 'alias') {
    if (!cast[op.to] && op.create) { detach(cast, op.to); cast[op.to] = { ...op.create }; }
    aliasTo(cast, op.name, op.to);
  } else if (op.t === 'clear') {
    if (cast[op.name]) delete cast[op.name]; else detach(cast, op.name);
  }
  return v;
}
export const applyOps = (value, ops) => ops.reduce(applyOp, value);

// ---------- what to show next ----------
// state: {mode: 'blank'|'add'|'review', order: 'chars'|'after'|'chrono', from: chapter index, skipped, reviewed}
// Returns the speakers to go through, in order, and how many were left out by the chapter.
export function buildQueue(index, state, cast) {
  const own = owners(cast), skipped = new Set(state.skipped ?? []), reviewed = new Set(state.reviewed ?? []);
  const from = state.order === 'chars' ? 0 : state.from ?? 0;
  const open = index.speakers.filter(s => !skipped.has(s.name) && (state.mode === 'review' ? !reviewed.has(s.name) : !own.has(s.name)));
  if (state.order === 'after') {
    const scored = open.map(s => ({ s, a: after(s, from) }));
    const list = scored.filter(x => x.a.chars > 0).sort((x, y) => y.a.chars - x.a.chars || y.a.lines - x.a.lines || x.s.id - y.s.id).map(x => x.s);
    return { list, before: open.length - list.length };
  }
  if (state.order === 'chrono') {
    const scored = open.map(s => ({ s, a: s.apps.find(a => a[0] >= from) })).filter(x => x.a);
    const list = scored.sort((x, y) => x.a[0] - y.a[0] || x.a[3] - y.a[3] || x.s.id - y.s.id).map(x => x.s);
    return { list, before: open.length - list.length };
  }
  return { list: open, before: 0 };   // the index is already sorted by characters spoken
}

export function progress(index, cast) {
  const own = owners(cast);
  let assigned = 0;
  for (const s of index.speakers) if (own.has(s.name)) assigned++;
  return { assigned, total: index.speakers.length };
}

// ---------- alias suggestions ----------
const INVISIBLE = /[​-‍⁠﻿]/g;
export const norm = s => s.normalize('NFKC').replace(INVISIBLE, '')
  .replace(/^[\s“”"‘’'*「」『』—―–-]+|[\s“”"‘’'*「」『』?？!！…]+$/g, '').replace(/\s+/g, ' ').toLowerCase();
const words = s => norm(s).split(/[^\p{L}\p{N}'’-]+/u).filter(Boolean);

// Optimal string alignment distance (Levenshtein plus swapped neighbours), stopping above `max`.
export function osa(a, b, max = 2) {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    let best = Infinity;
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
      best = Math.min(best, d[i][j]);
    }
    if (best > max) return max + 1;
  }
  return d[a.length][b.length];
}

// Edit distance when two names differ by a misspelling in one word (1 for words of 4–5 letters, up to 2 from 6),
// else 0. Numbers never count ("Boy 1" and "Boy 2" are different people), nor do short words (Rem, Ram).
const NUMBER = /^(\d+|one|two|three|four|five|six|seven|eight|nine|ten)$/;
function typo(n, c) {
  const a = n.split(' '), b = c.split(' ');
  if (a.length !== b.length) return 0;
  const diff = a.map((x, i) => x !== b[i] ? i : -1).filter(i => i !== -1);
  if (diff.length !== 1) return 0;
  const x = a[diff[0]], y = b[diff[0]], len = Math.min(x.length, y.length);
  if (len < 4 || NUMBER.test(x) || NUMBER.test(y)) return 0;
  if ([x, y].some((w, k) => [w + 's', w + 'es'].includes(k ? x : y))) return 0;   // a plural is a group, not a typo
  const max = len >= 6 ? 2 : 1, d = osa(x, y, max);
  return d <= max ? d : 0;
}

const GROUP_WORDS = new Set(['everyone', 'everybody', 'all', 'both', 'crowd', 'audience', 'others', 'people', 'children', 'men', 'women',
  'wives', 'twins', 'troops', 'refugees', 'passersby', 'candidates', 'enemies', 'customers', 'spirits', 'fairies', 'shadows', 'witches',
  'knights', 'soldiers', 'guards', 'rebels', 'shudraqians', 'corps', 'battalion', 'forces', 'company', 'couple', 'villagers', 'figures',
  'princes', 'blackdogs', 'leweses', 'kids', 'else', 'group', 'together', 'everyone else']);
const MALE_WORDS = new Set(['man', 'boy', 'guy', 'father', 'dad', 'brother', 'son', 'husband', 'king', 'prince', 'emperor', 'lord', 'sir',
  'uncle', 'grandpa', 'grandfather', 'gentleman', 'monk', 'beastman', 'wolfman', 'oxman', 'rhinoman', 'deerman', 'sheepman', 'lizardman',
  'sheepboy', 'bastard', 'he', 'him', 'mr']);
const FEMALE_WORDS = new Set(['woman', 'girl', 'lady', 'mother', 'mom', 'sister', 'daughter', 'wife', 'queen', 'princess', 'maid', 'nun',
  'aunt', 'grandma', 'grandmother', 'witch', 'maiden', 'deergirl', 'her', 'she', 'miss', 'madam', 'wives']);
const PERSON_WORDS = new Set(['soldier', 'guard', 'merchant', 'shopkeeper', 'host', 'gladiator', 'messenger', 'knight', 'villager', 'worker',
  'visitor', 'stranger', 'rescuer', 'servant', 'receptionist', 'customer', 'sailor', 'barkeeper', 'caretaker', 'subordinate', 'officer',
  'general', 'governor', 'chief', 'leader', 'kid', 'child', 'person', 'human', 'elf', 'enemy', 'figure', 'youth', 'redhead', 'swordmaster',
  'civil', 'superior', 'platoon', 'shinobi', 'genin', 'undead', 'giant', 'stargazer', 'beast', 'cloak', 'nun', 'priest', 'staff']);
const CHILD_WORDS = new Set(['boy', 'girl', 'kid', 'child', 'children', 'little', 'young', 'sheepboy', 'deergirl']);
const OLD_WORDS = new Set(['old', 'elderly', 'grandpa', 'grandma', 'grandfather', 'grandmother', 'chief']);

export const isGroupLabel = label => {
  const n = norm(label);
  if (/\s(&|and)\s/.test(n)) return true;
  const w = words(label);
  return GROUP_WORDS.has(n) || GROUP_WORDS.has(w.at(-1));
};
export function genderWords(label) {
  const w = words(label);
  const m = w.some(x => MALE_WORDS.has(x)), f = w.some(x => FEMALE_WORDS.has(x));
  return m && !f ? 'm' : f && !m ? 'f' : null;
}
const isGeneric = label => { const w = words(label); return w.some(x => PERSON_WORDS.has(x) || MALE_WORDS.has(x) || FEMALE_WORDS.has(x)); };

// Profiles (or not-yet-cast labels) this label is probably another name for, best first:
// [{to, why, score, cast}] where cast=false means `to` is a speaker label without a profile yet. Pass only the
// labels that say more than this one (the likelier name: Emilia for Emila, not the other way round).
export function suggestAliases(label, cast, labels = []) {
  const own = owners(cast);
  const out = new Map();
  const add = (to, score, why) => {
    if (!to || to === label) return;
    const prev = out.get(to);
    if (!prev || prev.score < score) out.set(to, { to, score, why, cast: !!cast[to] || Object.values(GENERIC).includes(to) });
  };
  const n = norm(label), quoted = /^[“"‘'].+[”"’']$/.test(label.trim());
  const wild = /\?/.test(label.slice(1, -1)) && /\p{L}/u.test(label) ? new RegExp('^' + norm(label.replace(/\?/g, '\u0000')).replace(/[.*+^${}()|[\]\\]/g, '\\$&').replace(/\u0000/g, '.') + '$') : null;
  const candidates = new Map();                     // name to compare → profile (or label) it leads to
  for (const [name, to] of own) candidates.set(name, to);
  // Labels without a profile, unless they're just another spelling of one that has a profile (‘Subaru’ next to Subaru).
  const castNorms = new Set([...own.keys()].map(norm));
  for (const l of labels) if (!candidates.has(l) && !UNKNOWN.test(l) && !castNorms.has(norm(l))) candidates.set(l, l);
  for (const [name, to] of candidates) {
    if (name === label || to === label) continue;
    const c = norm(name);
    if (!c) continue;
    // WCT quotes a label for someone speaking under another's name or in another's body (“Anastasia”), so
    // that's a likely match but not a sure one.
    if (c === n) { add(to, quoted ? 70 : 100, quoted ? `speaking as ${name}?` : name === to ? 'same name' : `same as “${name}”`); continue; }
    if (wild?.test(c)) { add(to, 90, `matches “${name}”`); continue; }
    const d = typo(n, c);
    if (d) { add(to, 85 - 5 * d, `spelled like “${name}”`); continue; }
    if (c.length >= 3) {
      const at = (' ' + n + ' ').search(new RegExp(`[^\\p{L}\\p{N}]${c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[^\\p{L}\\p{N}]`, 'u'));
      if (at !== -1) add(to, 60 - Math.min(10, at / 4), `“${name}” is in the name`);
    }
  }
  if (isGroupLabel(label)) add(GENERIC.group, 75, 'several speakers');
  else if (isGeneric(label)) {
    const g = genderWords(label);
    if (g !== 'f') add(GENERIC.male, g === 'm' ? 55 : 40, 'unnamed');
    if (g !== 'm') add(GENERIC.female, g === 'f' ? 55 : 39, 'unnamed');
  }
  return [...out.values()].sort((a, b) => b.score - a.score || a.to.localeCompare(b.to)).slice(0, 6);
}

// ---------- traits ----------
// Chirp 3: HD voices the preset uses (no WaveNet twin to look them up by).
const CHIRP_GENDER = { Achernar: 'female', Achird: 'male', Charon: 'male', Leda: 'female', Puck: 'male', Sulafat: 'female' };
// Accent and gender of a cast voice: Neural2 voices are their same-letter WaveNet twins; others come from the
// full catalog's genders (name → gender) when the page has it.
function voiceInfo(name, catalog, genders = {}) {
  if (!/^en-\w\w-/.test(name ?? '')) return null;
  const twin = catalog.find(v => v.name === name.replace('-Neural2-', '-Wavenet-'));
  return twin ?? { lang: name.slice(0, 5), gender: genders[name] ?? CHIRP_GENDER[name.split('-').pop()] ?? null };
}

// Starting traits for a label: its profile's own traits, or what its current voice says, or guesses from the
// name and how much it speaks. `guessed` lists the traits that are guesses rather than stored choices.
export function guessTraits(label, { profile, lines = 0, catalog = WAVENET, genders } = {}) {
  if (profile?.traits) return { traits: { ...NO_TRAITS, ...profile.traits }, guessed: [] };
  const t = { ...NO_TRAITS }, guessed = [];
  const set = (k, v) => { if (v && v !== '?') { t[k] = v; guessed.push(k); } };
  if (profile?.voice) {
    const v = voiceInfo(profile.voice, catalog, genders);
    set('sex', v?.gender === 'male' ? 'm' : v?.gender === 'female' ? 'f' : null);
    set('speech', v?.lang === 'en-GB' ? 'noble' : v?.lang === 'en-AU' ? 'country' : v?.lang === 'en-US' ? 'normal' : null);
    set('pitch', profile.pitch >= 2 ? 'high' : profile.pitch <= -2 ? 'low' : null);
  } else {
    const plain = norm(label);
    const key = Object.keys(CHARACTERS).find(k => { const c = k.toLowerCase(); return plain === c || plain.startsWith(c + ' ') || plain.endsWith(' ' + c); });
    const g = key ? CHARACTERS[key] : null;
    set('sex', g === 'm' ? 'm' : g === 'f' || g === 'c' ? 'f' : genderWords(label));
    const w = words(label);
    set('pitch', g === 'c' || w.some(x => CHILD_WORDS.has(x)) ? 'high' : w.some(x => OLD_WORDS.has(x)) ? 'low' : null);
  }
  set('role', lines >= 150 ? 'main' : lines < 30 && !profile ? 'side' : null);
  return { traits: t, guessed };
}
export const genericCreate = (name, cast, roles, catalog) => {
  const traits = GENERIC_TRAITS[name] ?? NO_TRAITS;
  return { ...pickVoice(traits, name, cast, roles, catalog), traits };
};

// ---------- traits → voice ----------
// Pitch (semitones) by trait, nearest the middle of the band first.
const BANDS = { high: [4, 3, 5, 6, 2, 7], low: [-4, -3, -5, -6, -2, -7], '?': [0, 1, -1, 2, -2, 3, -3] };
const base = v => (v ?? '').replace('-Neural2-', '-Wavenet-');
const less = (a, b) => { for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] < b[i]; return false; };
// Hand-tuned profiles (no traits) count as important: they were cast on purpose.
const important = p => !p.traits || p.traits.role === 'main';

// The voice and pitch for these traits. Speech picks the accent (noble: British, country: Australian, like the
// preset's Kararagi speakers; otherwise American), sex the voice gender, pitch the band. An important character
// gets the voice and pitch furthest from everyone else's (at least 2 semitones from anyone on the same voice when
// the pool allows it). A side character may share with other side characters but stays clear of important ones,
// and its voice comes from its name, so side characters spread over the pool. Never the narrator's voice.
export function pickVoice(traits, name, cast = {}, roles = {}, catalog = WAVENET) {
  const lang = traits.speech === 'noble' ? 'en-GB' : traits.speech === 'country' ? 'en-AU' : 'en-US';
  const gender = traits.sex === 'm' ? 'male' : traits.sex === 'f' ? 'female' : null;
  const narr = base(roles?.narrator?.voice);
  const usable = catalog.filter(v => base(v.name) !== narr);
  let pool = usable.filter(v => v.lang === lang && (!gender || v.gender === gender));
  if (!pool.length) pool = usable.filter(v => !gender || v.gender === gender);
  if (!pool.length) pool = usable.length ? usable : catalog;
  const others = Object.entries(cast).filter(([n]) => n !== name).map(([, p]) => p).filter(p => p?.voice);
  const band = BANDS[traits.pitch] ?? BANDS['?'];
  const main = traits.role === 'main', h = hash(name);
  let best = null;
  pool.forEach((v, k) => {
    const same = others.filter(p => base(p.voice) === base(v.name));
    const uses = same.length, order = (k + h) % pool.length;
    band.forEach((pitch, b) => {
      const near = same.filter(p => Math.abs((p.pitch ?? 0) - pitch) < 2);
      const clash = near.filter(important).length, exact = same.filter(p => Math.abs((p.pitch ?? 0) - pitch) < 0.5).length;
      const score = main ? [clash + near.length, near.length, uses, b, order] : [clash, exact, order, b];
      if (!best || less(score, best.score)) best = { score, voice: v.name, pitch };
    });
  });
  return { voice: best?.voice ?? pool[0]?.name ?? '', pitch: best?.pitch ?? 0, rate: 1 };
}

// ---------- describing ----------
export function describeProfile(p) {
  if (!p) return '';
  const st = p.pitch ? ` ${p.pitch > 0 ? '+' : ''}${p.pitch}` : '';
  return `${p.voice.replace(/^en-/, '')}${st}`;
}
export function traitText(t) {
  if (!t) return '';
  return Object.entries(TRAITS).map(([k, d]) => t[k] && t[k] !== '?' ? d.options.find(o => o[0] === t[k])?.[1] : null).filter(Boolean).join(' · ') || 'all unknown';
}
// Label as text with invisible characters made visible ("Subaru" + zero-width space would look like "Subaru").
export const visibleLabel = s => s.replace(INVISIBLE, '⟨zero-width space⟩').replace(/^\s|\s$/g, '⟨space⟩');
