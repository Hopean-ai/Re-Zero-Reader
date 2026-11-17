// The Witch Cult PDFs as text (pdftotext -layout) → paragraphs. Used by convert-pdfs.mjs; tested in parse-test.mjs.
// A paragraph ends at a blank line, except at the foot of a page, where the page number and running header sit
// between its two halves: there it goes on if it had not finished.

const HEADING = /^(CHAPTER\s+\d+[A-Z]?\b|INTERLUDE\b|INTERMISSION\b|FINAL CHAPTER\b|SPECIAL\b|APPENDIX\b|PROLOGUE\b|EPILOGUE\b)/;
const isHeading = l => HEADING.test(l) && l === l.toUpperCase() && l.length < 140;
const ENDS_SENTENCE = /[.!?…”」』\]>―—–)~*]$/;

const count = (s, ch) => s.split(ch).length - 1;
const LABELED = /^\p{Lu}[\p{L}\p{N} .'’&-]{0,40}: ?[“"<\[「]/u;
// A translator's footnote at the foot of a page: "2   Cut in the anime…". Footnotes are numbered through each PDF.
const FOOTNOTE = /^ {0,3}(\d{1,2}) +\S/;

// Does the paragraph left open at the foot of a page (lines so far: cur) go on with `next`, the first line of text
// on the following page? Blank lines always sit between the two (page number, running header), so they say nothing.
function continues(cur, next) {
  if (LABELED.test(next)) return false;                               // narration often runs into a line unpunctuated
  const words = /[\p{L}\p{N}]/u;
  if (!words.test(next) || !words.test(cur.join(''))) return false;   // a scene break (※ ※ ※) stands alone
  const last = cur.at(-1).replace(/(?<=[.!?…”])\d{1,2}$/, ''), text = cur.join(' '); // "…like this.2": footnote mark
  if (!ENDS_SENTENCE.test(last)) return true;                        // "…ignoring the" / "seriousness of…"
  // A line of speech still open ("Otto: “… made it go well." / "And then…”").
  if (count(text, '“') > count(text, '”') || (/^[^:]{1,40}: ?</.test(text) && count(text, '<') > count(text, '>'))) return true;
  return /[―—–)~*]$/.test(last) && /^\p{Ll}/u.test(next);            // "…what he wanted—" / "that is, …"
}

// Small capitals come out of pdftotext with their larger first letter twice: on a line of its own above the word
// ("Juice: “H" / "        HOW, EVER…", "…Betelgeux ROMANÉ" / "        OMANÉE-CONTI!”") or doubled in place (“IIN, DEED.”).
// The second line starts in the column where the repeat starts.
function joinSmallCaps(prevLine, line) {
  const prev = prevLine.trimEnd(), t = line.trim(), col = line.length - line.trimStart().length;
  for (let k = Math.min(prev.length, t.length); k > 0; k--) {
    if (prev.endsWith(t.slice(0, k)) && /^\p{Lu}+$/u.test(t.slice(0, k)) && Math.abs(prev.length - k - col) <= 2) return t.slice(k);
  }
  return null;
}

// pdftotext -layout output (pages separated by form feeds) → paragraphs, chapter headings marked.
export function layoutToParagraphs(raw) {
  const pages = raw.split('\f');
  // Running header = most common first non-empty line across pages.
  const firsts = {};
  for (const p of pages) { const f = p.split('\n').find(l => l.trim())?.trim(); if (f) firsts[f] = (firsts[f] ?? 0) + 1; }
  const header = Object.entries(firsts).sort((a, b) => b[1] - a[1])[0]?.[0];

  const paras = []; // {text, heading?}
  let cur = [];       // lines of the paragraph being read
  let notes = [];     // footnotes met while it was open: they follow it, instead of cutting it in two
  let note = null;
  let gap = false;    // a blank line since the last line of text
  let turned = false; // a page break since the last line of text
  let prevLine = '';
  let lastNote = 0;
  const text = lines => lines.join(' ').replace(/\s+/g, ' ').replace(/“II(?=N)/g, '“I').trim();
  const flush = () => {
    if (cur.length) paras.push({ text: text(cur) });
    for (const n of notes) paras.push({ text: text(n) });
    cur = []; notes = []; note = null;
  };
  for (const page of pages) {
    let foot = false; // in the footnotes at the foot of this page
    const lines = page.split('\n');
    // Everything below a footnote is footnotes: numbered lines and their indented second lines.
    const footOnly = from => lines.slice(from).every(l => !l.trim() || /^\s*\d{1,4}$/.test(l) || FOOTNOTE.test(l) || /^ {2,}\S/.test(l));
    for (const [at, line] of lines.entries()) {
      const t = line.trim();
      if (t === header) continue;
      if (/^\d{1,4}$/.test(t)) continue; // page number
      if (!t) { gap = true; if (foot) note = null; continue; }
      if (isHeading(t)) { flush(); paras.push({ text: t, heading: true }); gap = turned = false; continue; }
      // A number set off as one (blank line above, gap after it), or the next number in line with only footnotes below.
      const fn = !foot && +line.match(FOOTNOTE)?.[1];
      if (fn && (gap && /^ {0,3}\d+ {2,}/.test(line) || fn === lastNote + 1 && lastNote > 0 && footOnly(at))) foot = true;
      if (foot && FOOTNOTE.test(line)) lastNote = +line.match(FOOTNOTE)[1];
      if (foot) {
        // Footnotes not separated by a blank line stay one paragraph, as they always were.
        if (!note) notes.push(note = []);
        note.push(t); gap = false;
        continue;
      }
      if (cur.length && gap && !(turned && continues(cur, t))) flush();
      const rest = !gap && cur.length && /^ {6,}\S/.test(line) ? joinSmallCaps(prevLine, line) : null;
      if (rest != null) cur[cur.length - 1] += rest; else cur.push(t);
      prevLine = line; gap = turned = false;
    }
    turned = true; gap = true;
  }
  flush();
  return paras;
}
