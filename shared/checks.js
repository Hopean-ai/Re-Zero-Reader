// Name and pronoun check for DeepL chapters.
//
// Japanese usually leaves out the subject and says nothing about gender, so DeepL guesses: narration slips
// into the first person ("I was taken aback" for Subaru) and characters change gender mid-chapter. Once
// every part is translated, one Claude request (checkChapter in mtl.js) reads each Japanese line next to its
// English and replies with small corrections only ([49] I was taken aback → he was taken aback), never the
// chapter's text. A correction is applied only where its words occur exactly once in that line, and never to
// the speaker label in front of speech.

import { SPEAKERS, GUIDE_BLOCK } from './labels.js';

export const CHECK_RULES = `You proofread the names and pronouns in a machine translation of a chapter of the Japanese web novel Re:ゼロから始める異世界生活 (Re:Zero − Starting Life in Another World) by Tappei Nagatsuki. DeepL translated the chapter line by line for a personal reader app that shows the text and reads it aloud with text-to-speech. Japanese usually leaves out subjects and gender, so DeepL sometimes guesses wrong: you find those slips and give the smallest fix for each.

These translations are made solely for the personal use of the reader app's owner, for their own reading and listening. The app is private: translated chapters are available only on the owner's own devices, behind the same lock as the app's generated audio, and are never published, shared or sold.

Your reply is a list of small corrections, each a few words long. Don't translate, rewrite, summarize or comment on the text.

# Input
- <cast>: the characters in the chapter with their English names, Japanese names and pronouns, worked out earlier from the Japanese. The WCT style guide at the start of this prompt gives the official spellings.
- <chapter>: every line as [n], then JP: the Japanese and EN: the machine translation. Speech is written Speaker: [text]; the label before the colon is not part of the translation: never correct it.

# What to fix
Only these, and only where the Japanese makes it clear:
- A wrong pronoun for a character: he/she/they/it and their forms (him, her, his, hers, himself, herself, them, their), checked against <cast> and the Japanese (彼, 彼女, who the sentence is about).
- Wrong person in the narration: the narration is third person, so an "I", "me", "my" or "myself" in narration (outside [ ]) that stands for the point-of-view character becomes his or her name or pronoun. Leave "we", "us" and "you" in narration alone, and I and you inside speech.
- The wrong character: a name or pronoun pointing at someone other than the one the Japanese means (who did what to whom). A description that points at the right person (the old man, the enemy, the girl) is not a slip.
- A character's or place's name spelled differently from <cast> or the style guide, or left in Japanese or romanized another way (Liara for Reala).
Leave everything else alone: style, word choice, tense, other meaning errors, punctuation, honorifics, and anything you aren't sure of.

# Reply
Inside <fixes>, one correction per line, in line order:
[n] old → new
- old: the exact words from that EN line, copied character for character (same quote marks and apostrophes), just long enough to occur once in the line: the wrong word plus a neighbouring word or two if needed.
- new: what replaces them; change only the name or pronoun (and a verb form that has to agree with it, such as I am → he is). Keep each correction to a few words; if a sentence needs more than that, give one correction per pronoun.
- A line with two slips gets two lines.
<fixes>
[16] I recall → Subaru recalled
[42] his sword → her sword
[57] Liara → Reala
</fixes>
If there is nothing to fix, reply <fixes></fixes>.

# Speaker list
Names the reader uses for recurring characters (exact spellings): ${SPEAKERS}.
`;

export const CHECK_SYSTEM = [GUIDE_BLOCK, CHECK_RULES];

// Chapters translated by Google, Azure or Amazon: the same check, plus short phrases whose meaning the Japanese
// plainly contradicts (a third fewer serious errors on Google in the 2026-11-02 eval; DeepL makes few of those).
export const CHECK_RULES_FIX = CHECK_RULES
  .replace('DeepL translated the chapter line by line', 'A machine translation service translated the chapter line by line')
  .replace('so DeepL sometimes guesses wrong', 'so the service sometimes guesses wrong')
  .replace("- A character's or place's name spelled differently", `- A short phrase (up to about eight words) whose meaning the Japanese plainly contradicts: a negation flipped, subject and object swapped, a word mistranslated so that what happens changes (刀 as "knife" is fine; 殴った as "kissed" is not). Give the corrected phrase, keeping the rest of the sentence; leave clumsy but correct English alone.
- A character's or place's name spelled differently`)
  .replace('Leave everything else alone: style, word choice, tense, other meaning errors,', 'Leave everything else alone: style, word choice, tense, longer meaning errors,')
  .replace("change only the name or pronoun (and a verb form that has to agree with it, such as I am → he is)", "change only the name, pronoun or wrong phrase (and a verb form that has to agree with it, such as I am → he is)");
export const CHECK_SYSTEM_FIX = [GUIDE_BLOCK, CHECK_RULES_FIX];

// Lines worth checking: those with letters in them (scene breaks and wordless cries are left out).
const checkable = t => typeof t === 'string' && /\p{L}/u.test(t);

// The request: the cast from the label step, then every line's Japanese and English.
export function checkPrompt({ src, lines, cast = [] }) {
  const castText = cast.map(c => `${c.name}${c.jp ? ` (${c.jp})` : ''}: ${c.pronoun}`).join('\n');
  const body = src.lines.map((jp, i) => (checkable(lines[i + 1]) ? `[${i + 1}]\nJP: ${jp}\nEN: ${lines[i + 1]}` : null)).filter(Boolean).join('\n\n');
  return `Chapter: ${src.title}\n\n<cast>\n${castText}\n</cast>\n\n<chapter>\n${body}\n</chapter>\n\nCheck the names and pronouns in every EN line.`;
}

// Where the translation starts in a line: after a speaker label (Name: [text]), else at 0.
const textStart = line => { const m = line.match(/^[^:[\]]{1,40}: (?=\[)/); return m ? m[0].length : 0; };
const curly = t => t.replace(/'/g, '’');

// [{n, old, new}] from the reply, or null when the reply has no <fixes> at all (not an answer to the task).
export function parseFixes(text) {
  const m = text.match(/<fixes>([\s\S]*?)(?:<\/fixes>|$)/);
  if (!m) return null;
  const out = [];
  for (const raw of m[1].split('\n')) {
    const f = raw.trim().match(/^\[(\d+)\]\s*(.+?)\s*(?:→|->)\s*(.+)$/);
    if (!f || f[2] === f[3] || f[2].length > 120 || f[3].length > 120) continue;
    out.push({ n: +f[1], old: f[2], new: f[3] });
  }
  return out;
}

const count = (s, sub) => s.split(sub).length - 1;
// The fixes put on the lines ({n: text}). Each must match exactly once in the line's text (straight
// apostrophes may stand for curly ones); others are skipped. Returns {lines, applied}.
export function applyFixes(lines, fixes = []) {
  const out = { ...lines };
  let applied = 0;
  for (const f of fixes) {
    const line = out[f.n];
    if (!checkable(line)) continue;
    const at = textStart(line), text = line.slice(at);
    let { old, new: rep } = f;
    if (count(text, old) !== 1 && count(text, curly(old)) === 1) { old = curly(old); rep = curly(rep); }
    if (count(text, old) !== 1) continue;
    out[f.n] = line.slice(0, at) + text.replace(old, () => rep);
    applied++;
  }
  return { lines: out, applied };
}
