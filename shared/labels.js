// Speaker labels for machine-translated chapters whose engine doesn't assign them (DeepL).
//
// DeepL translates each line on its own and can't tell who is talking, so a line that is one 「…」 comes
// back as unlabeled speech ([text]). Once every DeepL part is done, one Claude request (labelChapter in
// mtl.js) reads the chapter's Japanese and names the speaker of each of those lines, and the names go in
// front of the English: Name: [text]. It reads the Japanese, not DeepL's English, because who is talking
// shows in first-person pronouns, sentence endings and forms of address: the style guide's character
// index lists them per character, and the English flattens them. The reply is line numbers and names
// only, never text of the chapter.

import { STYLE_GUIDE } from './mtl-guide.js';
import { PRESET_CAST } from '../public/js/presets.js';

const JP = /[ぁ-ゖァ-ヺ一-鿿]/;

// Speaker labels the reader's voice cast already uses (presets.js), so lines get the right voices.
export const SPEAKERS = Object.keys(PRESET_CAST.cast).filter(n => !/unnamed|group of/i.test(n)).join(', ');

// A line that is one 「…」 or 『…』: what's inside, else null. These are the lines DeepL returns as
// [text] and the ones that get a label.
export const speechOf = line => { const m = line.match(/^[「『](.*)[」』]$/s); return m ? m[1] : null; };
export const speechLines = src => src.lines.flatMap((l, i) => (speechOf(l) != null ? [i + 1] : []));

export const LABEL_RULES = `You work out who speaks each line of dialogue in a chapter of the Japanese web novel Re:ゼロから始める異世界生活 (Re:Zero − Starting Life in Another World) by Tappei Nagatsuki. The chapter has been machine-translated into English line by line for a personal reader app that shows the text and reads it aloud with text-to-speech, giving every speaker their own voice. The machine translation can't tell who is talking, so your labels decide which voice reads each line. They should be the labels the Witch Cult Translations (WCT) fan translation would use: follow the WCT style guide at the start of this prompt. Its character index gives each character's English name, Japanese name and Japanese speech quirks.

These translations are made solely for the personal use of the reader app's owner, for their own reading and listening. The app is private: translated chapters are available only on the owner's own devices, behind the same lock as the app's generated audio, and are never published, shared or sold.

Your reply is only line numbers, speaker labels and pronouns. Don't translate, quote, summarize or comment on the text.

# Input
- The chapter's Japanese text, one numbered line per paragraph: [n] text.
- 「…」 is speech. 『…』 marks speech that comes through another channel (a voice inside someone's head, telepathy, a voice heard from afar, remembered words), and also sets apart quotations, names and terms.
- 漢字《かな》 is ruby: a reading or gloss printed beside the text. A ruby made only of dots marks emphasis.
- <label_lines> lists the lines to label: every line that is one 「…」 or 『…』 on its own.

# Who is speaking
- Use the narration around the line, who is present in the scene, who is being addressed, and the speaker's voice: first-person pronoun (俺, 僕, 私, あたし, ボク, 妾, 儂 and so on), sentence endings and verbal tics (the character index lists each character's Japanese speech quirks), how they address others (names, nicknames, honorifics such as 様, さん, くん, たん) and how polite they are.
- In a back-and-forth between two people, lines alternate unless the text says otherwise.

# Labels
Label each line the way WCT would at that point of the chapter: read in order, and use only what the narration has told the reader by then.
- A speaker the narration has identified in this scene: the English of what this chapter's narration calls them. When the narration uses a codename, alias or title (often written in 『』), the label is that codename in English, even if the style guide's character index files the character under a real name the chapter never uses (the style guide's notes on speaker tags come first). Otherwise use the character's short name, as WCT does (usually the given name); when the character is in the speaker list below, use that exact spelling, otherwise the style guide's, or the spelling in <earlier_labels>.
- A voice whose speaker the narration hasn't shown yet: ???. This happens most in the first lines of a chapter or scene, and when someone joins a scene: the line comes first and the narration shows who spoke only afterwards. Label those lines ??? even though later lines, the voice, or your knowledge of the story make it clear who it was; from the line where the narration shows the speaker, use their name or description.
- Someone the narration has shown or described but not named, or whose name the point-of-view character doesn't know yet: the narration's own description, not ???, keeping what sets them apart (Bearded Man, Masked Woman, Young Soldier rather than just Man, Woman or Soldier) so that different unnamed people get different voices. Keep that label until the narration gives the name. Never name a character from what you know of the wider story.
- A name counts only from the line where this chapter's narration has used it; a character merely called by name in someone's speech doesn't count. When the speaker list has the character under another name than this chapter's narration uses (an alias), use the narration's name: the reader gives known aliases the same voice.
- Work through the chapter in order, keeping track of whom the narration has shown, described and named so far in each scene. Each label must be a name the narration has already used, a description it has already given, or ???. For example, in this made-up passage:
  [1] 「遅いぞ」
  [2] 振り向いたスバルの前で、背の高い男が壁にもたれていた。
  [3] 「悪い、道に迷った」
  [4] 「言い訳はいい。行くぞ」
  [5] 男――ガストンは、そう言って歩き出した。
  [6] 「おい、待てよガストン！」
  the labels are [1] ??? (the speaker is shown only in line 2), [3] Subaru, [4] Tall Man (shown and described, not yet named), [6] Subaru, and Gaston for the man from line 5 on.
- Two people speaking together: A & B. More: A, B & C. A crowd: a plural label (Soldiers, Villagers, Everyone).
- A listed 『…』 line that nobody says (a title, a sign, written words): a single hyphen, -.
- Labels are plain names: no colons, brackets, quotes or notes.

# Pronouns
The machine translation can't see gender in Japanese, which usually leaves pronouns out, and spells names it doesn't know its own way. In <pronouns>, list every character who appears in the chapter (speaking or not) with the pronoun the English narration should use for them: he, she, they or it. Use the same English names as your labels (for an unnamed character, the description you labelled them with; leave out ???). After a character's name, give in parentheses their name in Japanese as this chapter writes it, so the translation spells it the same way; not for descriptions. Decide pronouns from the Japanese (彼, 彼女, how the narration and other characters treat them) and the style guide: a crossdressing character gets he, unless the scene is seen through someone unaware of it.

# Reply
One line for every number in <label_lines>, in order, inside <labels>; then the pronouns, one character per line; nothing else:
<labels>
[12] Emilia
[13] Subaru
[15] ???
</labels>
<pronouns>
Emilia (エミリア): she
Subaru (スバル): he
Bearded Man: he
</pronouns>

# Speaker list
Labels the reader already uses for recurring characters (exact spellings): ${SPEAKERS}.
`;

// The style guide comes first and is the same in every Claude request (labels, the check, Claude translation),
// so it is cached once and read back by the next request within five minutes: the check, run seconds after the
// labels, pays a tenth of the price for it instead of writing it to the cache again.
export const GUIDE_BLOCK = `# WCT style guide\n${STYLE_GUIDE}`;
export const LABEL_SYSTEM = [GUIDE_BLOCK, LABEL_RULES];

// The request: the whole chapter in Japanese (labels depend on who is in the scene), the lines to label,
// and the labels earlier chapters used for characters outside the speaker list.
export function labelPrompt({ arc, src, want, known = [] }) {
  const out = [`Chapter: ${src.title} (Arc ${arc})`];
  if (known.length) out.push(`<earlier_labels>\nLabels earlier machine-translated chapters used for characters outside the speaker list (keep these spellings for the same characters):\n${known.join(', ')}\n</earlier_labels>`);
  out.push(`<chapter>\n${src.lines.map((l, i) => `[${i + 1}] ${l}`).join('\n')}\n</chapter>`);
  out.push(`<label_lines>\n${want.join(', ')}\n</label_lines>`);
  out.push(`Label the speaker of each of the ${want.length} lines in <label_lines>.`);
  return out.join('\n\n');
}

// Character names the reader knows: the preset cast with its aliases, and the style guide's character index
// (full names and each part of them).
let KNOWN = null;
export function knownNames() {
  if (KNOWN) return KNOWN;
  KNOWN = new Set();
  for (const [n, p] of Object.entries(PRESET_CAST.cast)) { KNOWN.add(n); for (const a of p.aliases ?? []) KNOWN.add(a); }
  for (const m of STYLE_GUIDE.matchAll(/^#### (.+)$/gm)) {
    const n = m[1].replace(/\(.*?\)/g, '').trim();
    KNOWN.add(n);
    for (const part of n.split(' ')) if (/^[A-Z]/.test(part) && part.length > 2) KNOWN.add(part);
  }
  return KNOWN;
}
function distance(a, b) {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++) d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  return d[a.length][b.length];
}
// A label that isn't a known name but is one or two letters away from exactly one known name (a spelling
// slip such as Etzo for Ezzo) becomes that name; anything else stays as it is.
export function normalizeLabel(label, known = knownNames()) {
  if (label === '???' || label === '-' || known.has(label)) return label;
  if (/[&,]/.test(label)) return label.split(/\s*(&|,)\s*/).map(p => (p === '&' || p === ',' ? p : normalizeLabel(p, known))).join(' ').replace(/ ,/g, ',');
  if (label.length < 4 || /\s/.test(label)) return label;
  const near = [...known].filter(k => !/\s/.test(k) && Math.abs(k.length - label.length) <= 2 && distance(k.toLowerCase(), label.toLowerCase()) <= (label.length >= 7 ? 2 : 1));
  return near.length === 1 ? near[0] : label;
}

// "???", or a name of letters, digits, spaces and ' ’ . & , - (up to 40 characters, like parse.js allows).
const NAME = /^(?:\?{3}|[\p{L}\p{N}][\p{L}\p{N} '’.&,-]{0,39})$/u;

// {n: label} for the wanted lines; "-" marks a line nobody says. Anything that isn't a plain name
// (Japanese, quoted text, notes) is dropped, so the line keeps its unlabeled voice.
export function parseLabels(text, want) {
  const wanted = new Set(want);
  const body = (text.match(/<labels>([\s\S]*?)(?:<\/labels>|$)/) ?? [, text])[1];
  const labels = {};
  for (const raw of body.split('\n')) {
    const l = raw.trim();
    const m = l.match(/^\[(\d+)\]\s*(.+)$/) ?? l.match(/^(?:line\s*)?(\d+)\s*[.:)]\s*(.+)$/i);
    if (!m || !wanted.has(+m[1]) || labels[m[1]] != null) continue;
    const label = m[2].trim().replace(/^["“']+|["”']+$/g, '').replace(/\s*[:：]$/, '').trim();
    if (/^[-–—]$/.test(label)) labels[m[1]] = '-';
    else if (!JP.test(label) && NAME.test(label)) labels[m[1]] = normalizeLabel(label);
  }
  return labels;
}

// [{name, jp, pronoun}] from the <pronouns> part of the reply ("Emilia (エミリア): she"; jp only for names).
export function parseCast(text) {
  const body = (text.match(/<pronouns>([\s\S]*?)(?:<\/pronouns>|$)/) ?? [])[1] ?? '';
  const out = [];
  for (const raw of body.split('\n')) {
    const m = raw.trim().replace(/^[-•]\s*/, '').match(/^(.{1,40}?)\s*(?:[(（]([^()（）]{1,20})[)）])?\s*[:：]\s*(he|she|they|it)\b/i);
    if (!m) continue;
    const name = m[1].trim(), jp = m[2]?.trim();
    if (name !== '???' && !JP.test(name) && NAME.test(name) && !out.some(c => c.name === name)) out.push({ name: normalizeLabel(name), ...(jp && JP.test(jp) ? { jp } : {}), pronoun: m[3].toLowerCase() });
  }
  return out;
}
// {English name: 'he' | 'she' | 'they' | 'it'}.
export const parsePronouns = text => Object.fromEntries(parseCast(text).map(c => [c.name, c.pronoun]));

// DeepL custom instructions (at most `room`, 300 characters each) that pin each character's English spelling
// ("リアラ → Reala") and pronouns ("Reala she/her"). Takes the cast from parseCast, or a {name: pronoun} map.
// Japanese stays out of the pronoun list: written as "Ram (ラム)", DeepL copied the Japanese into the text.
// When room is short, pronouns come first: wrong pronouns were the commoner error.
const FORMS = { he: 'he/him', she: 'she/her', they: 'they/them', it: 'it/its' };
export function pronounInstructions(cast = [], room = 6) {
  const list = Array.isArray(cast) ? cast : Object.entries(cast).map(([name, pronoun]) => ({ name, pronoun }));
  const pack = (head, more, items) => {
    const out = [];
    let cur = '';
    for (const it of items) {
      if (cur && (`${cur}; ${it}.`).length > 300) { out.push(`${cur}.`); cur = ''; }
      cur = cur ? `${cur}; ${it}` : (out.length ? more : head) + it;
    }
    if (cur) out.push(`${cur}.`);
    return out;
  };
  const pronouns = pack('Pronouns for the characters (use exactly these): ', 'More pronouns: ', list.map(c => `${c.name} ${FORMS[c.pronoun]}`));
  const names = pack('Spell these names exactly so in English: ', 'More names: ', list.filter(c => c.jp && c.jp !== c.name).map(c => `${c.jp} → ${c.name}`));
  return [...pronouns, ...names].slice(0, room);
}

// Puts the labels on the translated lines: [text] → Name: [text]; a line nobody says becomes narration.
export function applyLabels(lines, labels = {}) {
  const out = { ...lines };
  for (const [n, label] of Object.entries(labels)) {
    const t = out[n];
    if (typeof t !== 'string' || !/^\[[\s\S]*\]$/.test(t)) continue;
    out[n] = label === '-' ? t.slice(1, -1).trim() : `${label}: ${t}`;
  }
  return out;
}

// Speech the Japanese runs over two paragraphs (「…  / …」): the first is translated as narration and isn't in
// <label_lines>, the second is. The first gets the label Claude gave the second, so the line isn't left without one.
export function labelOpenedSpeech(lines, src, labels = {}) {
  const out = { ...lines };
  const count = (t, c) => t.split(c).length - 1;
  src.lines.forEach((jp, i) => {
    const n = i + 1, label = labels[n + 1], t = out[n];
    if (!/^「/.test(jp) || count(jp, '「') <= count(jp, '」') || !label || label === '-' || typeof t !== 'string' || /^\[[\s\S]*\]$/.test(t)) return;
    if (count(src.lines[i + 1] ?? '', '」') <= count(src.lines[i + 1] ?? '', '「')) return;
    out[n] = `${label}: [${t.trim().replace(/^[“"]\s*/, '').replace(/\s*[”"]$/, '')}]`;
  });
  return out;
}

// Labels to remember for later chapters: names outside the speaker list, most used first.
export function knownLabels(counts = {}, max = 150) {
  const preset = new Set(Object.keys(PRESET_CAST.cast));
  return Object.entries(counts).filter(([l]) => !preset.has(l)).sort((a, b) => b[1] - a[1]).slice(0, max).map(([l]) => l);
}
export function countLabels(counts = {}, labels = {}) {
  const out = { ...counts };
  for (const l of Object.values(labels)) if (l !== '-' && l !== '???') out[l] = (out[l] ?? 0) + 1;
  return out;
}
