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

export const LABEL_RULES = `You work out who speaks each line of dialogue in a chapter of the Japanese web novel Re:ゼロから始める異世界生活 (Re:Zero − Starting Life in Another World) by Tappei Nagatsuki. The chapter has been machine-translated into English line by line for a personal reader app that shows the text and reads it aloud with text-to-speech, giving every speaker their own voice. The machine translation can't tell who is talking, so your labels decide which voice reads each line. They should be the labels the Witch Cult Translations (WCT) fan translation would use: follow the WCT style guide at the end of this prompt. Its character index gives each character's English name, Japanese name and Japanese speech quirks.

These translations are made solely for the personal use of the reader app's owner, for their own reading and listening. The app is private: translated chapters are available only on the owner's own devices, behind the same lock as the app's generated audio, and are never published, shared or sold.

Your reply is only line numbers and speaker labels. Don't translate, quote, summarize or comment on the text.

# Input
- The chapter's Japanese text, one numbered line per paragraph: [n] text.
- 「…」 is speech. 『…』 marks speech that comes through another channel (a voice inside someone's head, telepathy, a voice heard from afar, remembered words), and also sets apart quotations, names and terms.
- 漢字《かな》 is ruby: a reading or gloss printed beside the text. A ruby made only of dots marks emphasis.
- <label_lines> lists the lines to label: every line that is one 「…」 or 『…』 on its own.

# Who is speaking
- Use the narration around the line, who is present in the scene, who is being addressed, and the speaker's voice: first-person pronoun (俺, 僕, 私, あたし, ボク, 妾, 儂 and so on), sentence endings and verbal tics (the character index lists each character's Japanese speech quirks), how they address others (names, nicknames, honorifics such as 様, さん, くん, たん) and how polite they are.
- In a back-and-forth between two people, lines alternate unless the text says otherwise.

# Labels
- The character's short name in English, as WCT uses it (usually the given name). When the character is in the speaker list below, use that exact spelling; otherwise the style guide's spelling, or the spelling in <earlier_labels>.
- A character who speaks in a scene before the narration has said who they are is labelled ??? — even when their voice or verbal tics make it obvious, because WCT leaves that reveal to the narration (this often happens at the start of a chapter or scene). From the moment the narration names or clearly identifies them, use their name.
- When the narration only describes them, use that description until it names them, keeping what sets them apart (Bearded Man, Masked Woman, Young Soldier rather than just Man, Woman or Soldier) so that different unnamed people get different voices; reuse the same label for the same person.
- Two people speaking together: A & B. More: A, B & C. A crowd: a plural label (Soldiers, Villagers, Everyone).
- A listed 『…』 line that nobody says (a title, a sign, written words): a single hyphen, -.
- Labels are plain names: no colons, brackets, quotes or notes.

# Reply
One line for every number in <label_lines>, in order, inside <labels>, and nothing else:
<labels>
[12] Emilia
[13] Subaru
[15] ???
</labels>

# Speaker list
Labels the reader already uses for recurring characters (exact spellings): ${SPEAKERS}.

# WCT style guide
`;

export const LABEL_SYSTEM = LABEL_RULES + STYLE_GUIDE;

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
    else if (!JP.test(label) && NAME.test(label)) labels[m[1]] = label;
  }
  return labels;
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
