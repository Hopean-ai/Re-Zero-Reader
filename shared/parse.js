// Shared parsing logic. Pure JS, no dependencies: runs in Cloudflare Workers/Pages
// Functions, Node 18+, and the browser. Everything that touches source formatting lives here.

export const ALLOWED_HOSTS = [
  'witchculttranslation.com',
  'eminenttranslations.com',
  'kagurojp.wordpress.com',
  'translationchicken.com',
  'pandemoniumtranslations.com',
];

// Shared hosts allowed only under these paths (curated chapters in extra-chapters.js). Kept out of
// ALLOWED_HOSTS so parseToc doesn't pick up unrelated Google links from the Witch Cult TOC.
export const ALLOWED_URL_PREFIXES = [
  'https://docs.google.com/document/d/e/',
  'https://sites.google.com/view/moonbluetranslations/',
  'https://remonwater.wordpress.com/',
  // Side story (shared/side-stories.js): Rem IF Ex "Natsuki Rigel", a Google Doc that isn't published to the web.
  'https://docs.google.com/document/d/10U5KepVcrrnOMJDhPyo7aUpIZD0oDO2qrsVammswFUg/',
  // Japanese original (machine-translated chapters): the novel's pages and the Narou API.
  'https://ncode.syosetu.com/n2267be/',
  // Re:Zero Apocrypha (the author's side stories moved out of the main novel), for machine-translated side stories.
  'https://ncode.syosetu.com/n9525ii/',
  'https://api.syosetu.com/novelapi/api/',
  // Chosozo: AI translations of Arc 10 chapters and side stories (shared/chosozo.js).
  'https://chosozo.com/archive',
  'https://chosozo.com/chapter/',
];

export function isAllowedUrl(u) {
  const url = new URL(u);
  return ALLOWED_HOSTS.includes(url.hostname.replace(/^www\./, '')) || ALLOWED_URL_PREFIXES.some(p => url.href.startsWith(p));
}

// ---------- text helpers ----------

const NAMED = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', hellip: '…',
  mdash: '—', ndash: '–', lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”', laquo: '«', raquo: '»' };

export function decodeEntities(s) {
  return s
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&([a-z]+);/gi, (m, n) => NAMED[n.toLowerCase()] ?? m);
}

export function stripTags(html) {
  return decodeEntities(
    html.replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, '')
  ).replace(/\u00a0/g, ' ').replace(/[ \t]+/g, ' ').replace(/ *\n */g, '\n').trim();
}

// Extract readable blocks (paragraph-level) from an HTML fragment, in document order.
export function htmlToBlocks(html) {
  html = html.replace(/<(script|style|noscript|figure|iframe)[\s\S]*?<\/\1>/gi, '');
  const blocks = [];
  const re = /<(p|h[1-6]|li|blockquote)\b[^>]*>([\s\S]*?)<\/\1>/gi;
  let m;
  while ((m = re.exec(html))) {
    const text = stripTags(m[2]);
    if (text) blocks.push({ tag: m[1].toLowerCase(), text });
  }
  return blocks;
}

// Scene-break lines: ※　※　※, △▼△▼△, ◇◆◇, * * *, etc.
export function isSeparator(t) {
  const s = t.replace(/\s/g, '');
  return s.length >= 3 && /^[※△▼◇◆*＊☆★♦◊・~=]+$/.test(s);
}

const HEADER_HINT = /(translat|proofread|edited|editor|realign|rights|source|credit|art\b|art source|fan art|tl ?note|preamble|checking|not a professional|ncode\.syosetu|https?:\/\/|@|discord|patreon|support)/i;
const FOOTER_START = /^(translation notes?|translator'?s? notes?|tl ?notes?|t\/n|author'?s? notes?|notes?)\s*[:：]?\s*$|^(translation notes?|tl ?notes?|author'?s? notes?)\s*[:：]/i;

// Remove translator credits / disclaimers at the top and notes at the bottom.
// `header: false` for the PDFs, split at their chapter headings: there is no header, and a story opening with a word
// like "rights" or "support" before its first scene break is not one.
export function trimBoilerplate(blocks, { header = true } = {}) {
  let start = 0;
  // Walk forward through separator-delimited header sections near the top.
  for (let guard = 0; header && guard < 8; guard++) {
    let sep = -1;
    for (let i = start; i < Math.min(blocks.length, start + 40); i++) {
      if (isSeparator(blocks[i].text)) { sep = i; break; }
    }
    if (sep === -1) break;
    const section = blocks.slice(start, sep);
    const looksLikeHeader = section.length === 0 || section.some(b => HEADER_HINT.test(b.text));
    if (!looksLikeHeader) break;
    start = sep + 1;
  }
  // An inline "TL Note: …" placed before the story is part of the header, not the start of the footer
  // (otherwise the footer cut below would discard the whole chapter).
  while (start < blocks.length && FOOTER_START.test(blocks[start].text) && /[:：]\s*\S/.test(blocks[start].text)) start++;
  let end = blocks.length;
  for (let i = start; i < blocks.length; i++) {
    if (FOOTER_START.test(blocks[i].text)) { end = i; break; }
  }
  let out = blocks.slice(start, end);
  // Drop trailing footnote lines ("[1] – ...") and leading/trailing separators.
  while (out.length && (isSeparator(out.at(-1).text) || /^\[\d+\]/.test(out.at(-1).text))) out.pop();
  while (out.length && isSeparator(out[0].text)) out.shift();
  return out;
}

// ---------- dialogue classification ----------

const CLOSERS = { '[': ']', '「': '」', '『': '』', '“': '”', '"': '"', '«': '»', '<': '>' };
// "Name: [text]"  /  "Name: 「text」"  /  "Name: “text”". WCT quotes the label for someone speaking under another's
// name or in another's body ("“Anastasia”: [text]"); the quotes stay in the speaker name, which keeps them apart.
// A few labels close with the opening quote ("“Subaru“"); cleanLabel straightens those.
const LABELED = /^(“[^:：\[\]「」『』“”"\n]{1,40}[”“]|"[^:：\[\]「」『』“”"\n]{1,40}"|[^:：\[\]「」『』“”"\n]{1,40}?)\s*[:：]\s*([\[「『“"])([\s\S]*)$/;
// Label with the colon missing or typed as "." / ";": "??? [text]", "Subaru “text”", "Emilia「text」".
// Only name-like labels ("???" or up to three capitalized words) followed by a single complete
// quote, so narration such as "Subaru grinned. “…”" or "The “Hag” was …" stays narration.
// 『』 is left out: it marks titles and displayed text ("Time Limit『Condition: Unlimited』").
const LABELED_LOOSE = /^(\?+|\p{Lu}[\p{L}'’-]*(?: \p{Lu}[\p{L}'’-]*){0,2})\s*[.;；]?\s*([\[「“"<])([^\[\]「」“”"<>]+)([\]」”">])$/u;
const ANGLE_RUN = /^<[^<>]*[\p{L}\p{N}][^<>]*>(?:\s*<[^<>]*[\p{L}\p{N}][^<>]*>)*$/u;
const NOT_A_NAME = /^(a|an|and|but|he|i|it|now|or|she|so|that|the|then|there|they|this|we|yet|you)$/i;
// Speech in other wrappings, only after a name-like label: "Puck: <text>" (Arc 4's telepathy), "Man: ”text”",
// "Crusch: ‘text’", "Rem: 'text'".
const NAME = String.raw`\?+|\p{Lu}[\p{L}'’-]*(?: \p{Lu}[\p{L}'’-]*){0,2}`;
const LABELED_OTHER = new RegExp(String.raw`^(${NAME})\s*[:：]\s*([<＜”‘'])([\s\S]*)$`, 'u');
// A name-like label and whatever follows its colon: a known speaker whose opening bracket was lost, or a label
// alone on its line (relabel). Words translators put before a colon that aren't speakers are left out.
const BARE_LABEL = new RegExp(String.raw`^(${NAME})\s*[:：]\s*([\s\S]*)$`, 'u');
const NOT_A_SPEAKER = /^(note|notes|tl|t\/n|source|sources|translator|translators|editor|editors|proofreader|chapter|arc|part|prologue|epilogue|https?)$/i;
const PARTICLES = /^(a|an|and|of|the|in|with|from|to|at|on|de|van|von|el|la|le|du|di|da)$/;
// Several speakers' lines run together in one paragraph: an interruption inside the first line ("Roy: [Filóre
// Lugu―― Rom: [Hunter ta Wind Two!]]"), "Felt: […] / Flam: […]" or "Subaru: “…” Emilia: “…”". Another label starts
// a new line after a closing mark, a slash or a dash; after a comma ("…here, Roz-chi: “…") it is quoted speech.
// Labels here may name a group ("Rachins & Gaston").
const GROUP = String.raw`(?:${NAME})(?:\s+(?:&|and)\s+(?:${NAME}))*`;
const NEXT_LABEL = new RegExp(String.raw`(?<=[\]」』”"―—>])\s*(?:\/\s*)?(?=(${GROUP})\s*[:：]\s*[\[「『“"<])`, 'gu');
// Another speaker's whole bracketed line in the middle of one, after any word: "Petra: [AAAA Aldebaran: [――Play
// ball.] AAAA]". The text after it is the first speaker's again. Brackets only, and the inner line must close.
const NESTED_LABEL = new RegExp(String.raw`(?<=[^\s,，、:：&])\s+(?=(${GROUP})\s*[:：]\s*\[)`, 'gu');
// The next of several "[Name: …]" lines run together, after the one before has closed.
const INNER_LABEL_RUN = new RegExp(String.raw`\]\s*(?=\[\*?(?:${GROUP})\*?\s*[:：])`, 'u');
// A paragraph of narration ending with a whole labeled line: "…by towering, grand walls. Subaru: […]".
const LABEL_AFTER_NARRATION = new RegExp(String.raw`(?<=[.!?…)])\s+(?=(${NAME})\s*[:：]\s*([\[「“]))`, 'gu');

// A label is a speaker's name, a description ("Man with an Eyepatch") or several names ("Beatrice, Emilia &
// Petra"), not a sentence that happens to precede a colon ("…X had said", "X nodded at Y, saying").
function looksLikeName(label) {
  if (/^[^\p{L}\p{N}?“"‘]/u.test(label)) return false;
  if (label.includes(',') && !/\s(&|and)\s/.test(label)) return false;
  const words = label.split(/\s+/);
  return !(words.length >= 4 && words.filter(w => /^\p{Ll}/u.test(w) && !PARTICLES.test(w)).length >= 2);
}
// Invisible characters ("Subaru" + zero-width space), emphasis asterisks ("*The Boy*") and a quoted label closed
// with the opening quote ("“Subaru“") would otherwise make separate speakers of the same name.
export function cleanLabel(label) {
  return label.replace(/[\u200B-\u200D\u2060\uFEFF]/g, '').replace(/^\*+\s*([^*]+?)\s*\*+$/, '$1').replace(/^“(.+)“$/, '“$1”').trim();
}
// Speech whose opening mark was lost: drop the closing one too (and *emphasis* around the whole line).
const unwrapBare = t => { t = t.trim(); return /^\*[^*]+\*$/.test(t) ? t.slice(1, -1).trim() : t.replace(/[”"\]」>＞]$/, '').trim(); };

// A double-quoted line closed with the other kind of mark ("…”, “…", “…“: Arc 3's moonblue chapters): a mark left
// unmatched at the end is the line's own closer. A quote inside the line ("…called “Hag”") is matched and stays.
function dropStrayQuote(t) {
  const n = ch => t.split(ch).length - 1, c = t.at(-1);
  const stray = c === '"' ? n('"') % 2 : c === '”' ? n('”') > n('“') : c === '“' && n('“') > n('”');
  return stray ? t.slice(0, -1).trim() : t;
}

function unwrap(opener, body) {
  const closer = CLOSERS[opener];
  body = body.trim();
  if (body.endsWith(closer)) body = body.slice(0, -closer.length);
  else if (closer === '”' || closer === '"') body = dropStrayQuote(body);
  return body.trim();
}

export function cleanText(t) {
  return t.replace(/\[\d{1,2}\]/g, '').replace(/[ \t]+/g, ' ').trim();
}

// Does the opening quote close partway, with words after it (“Hag” was …, "…," he said)? Quotes opened inside it
// ("I heard "no” from him.”) are skipped; a straight " opens a quote after a space and closes one after a word.
// Also when another quote follows it and words come after that one (“Eek!?” “Whoa!?” Cries rang out.).
function closedBeforeWords(body) {
  let depth = 0, quoteAfter = false;
  for (let k = 0; k < body.length; k++) {
    const ch = body[k];
    const opens = ch === '“' || (ch === '"' && (k === 0 || /[\s(―—-]/.test(body[k - 1])) && /\S/.test(body[k + 1] ?? ''));
    if (opens) depth++;
    else if (ch === '”' || ch === '"') {
      if (depth) depth--;
      // Words after a space, or straight after a dash (“Poison”――this does not mean …: a term, then narration).
      else if (/^(?:[.,!?…~―—-]*\s+|[―—]+\s*)[\p{L}\p{N}]/u.test(body.slice(k + 1))) return true;
      else if (/^[.,!?…~―—-]*\s+["“]/.test(body.slice(k + 1))) quoteAfter = true;
    } else if (quoteAfter && !depth && /[\p{L}\p{N}]/u.test(ch)) return true;
  }
  return false;
}

// Inside a double-quoted paragraph (outer marks off): the quote closes before words, and a quote opens again later.
const REOPENS = /”[^“”]*\p{L}[^“”]*“|"[.,!?…~―—-]*\s[^"]*\p{L}[^"]*\s"(?=\S)/u;
const mixedWithNarration = body => closedBeforeWords(body) && REOPENS.test(body);

export function classifyBlock(text) {
  if (isSeparator(text)) return { type: 'break', text: '' };
  // Bare section numbers ("1", "2" …) used as scene breaks on some translator sites.
  if (/^\s*\d{1,3}\s*$/.test(text)) return { type: 'break', text: '' };
  const t = cleanText(text);
  const m = t.match(LABELED);
  const label = m && cleanLabel(m[1]);
  if (label && !/^(https?|tl ?note|note)$/i.test(label) && looksLikeName(label)) {
    return { type: 'dialogue', speaker: label, text: unwrap(m[2], m[3]) };
  }
  const o = t.match(LABELED_OTHER);
  if (o && !NOT_A_NAME.test(o[1]) && !NOT_A_SPEAKER.test(o[1])) {
    return { type: 'dialogue', speaker: o[1], text: o[3].trim().replace(/[>＞”’'"]$/, '').trim() };
  }
  const l = t.match(LABELED_LOOSE);
  if (l && CLOSERS[l[2]] === l[4] && !NOT_A_NAME.test(l[1])) {
    return { type: 'dialogue', speaker: cleanLabel(l[1]), text: l[3].trim() };
  }
  // Unlabeled speech that is the whole paragraph: [—!]  /  “...”  /  「...」  /  «...» (Puck's beast voice, Arc 3
  // ch. 49–50). Elsewhere «» mark terms («Witch’s Curse»), so a « paragraph is speech only when its first « closes
  // at the end: "«Pain» and «Death» and «Fear»" stays narration.
  // Speech and narration mixed in one paragraph (“…,” he said. “…”: the quote closes before words and opens again
  // after them) is narration. A lost mark inside speech ("“What do you mean servant”? Don’t …”) doesn't reopen.
  const first = t[0];
  if (CLOSERS[first] && t.endsWith(CLOSERS[first]) && t.length > 2 && (!'«<'.includes(first) || spanEnd(t, 0) === t.length - 1)
    && !('“"'.includes(first) && mixedWithNarration(t.slice(1, -1)))) {
    // The label inside the marks (Greed IF): "[Subaru: Ah, Aaah]", "[Subaru :…Even if…]", "[*Dark-haired Woman*: …]",
    // and Echidna's voice in Subaru's head, "“Echidna: …”".
    const inner = '[“"'.includes(first) && t.slice(1, -1).trim().replace(/^\*+([^*:：]+?)\*+(?=\s*[:：])/, '$1').match(BARE_LABEL);
    if (inner && inner[2] && !NOT_A_NAME.test(inner[1]) && !NOT_A_SPEAKER.test(inner[1])) {
      return { type: 'dialogue', speaker: inner[1], text: inner[2].trim() };
    }
    return { type: 'dialogue', speaker: null, text: t.slice(1, -1).trim() };
  }
  // <...> in Arc 4's PDFs: telepathy, the tomb's voice, words remembered or written. A run of them ("<…> <…>") is
  // one line each (splitRunTogether); one cut off at the end of a chapter ("<Witness the uncomeatable—") still counts.
  // "<<Author's note>>" and narration with a <term> inside stay narration.
  if (ANGLE_RUN.test(t) || /^<[^<>]*[\p{L}\p{N}][^<>]*$/u.test(t)) {
    return { type: 'dialogue', speaker: null, text: t.replace(/^<|>$/g, '').trim() };
  }
  // Double-quoted speech with the marks mixed or lost (Arc 3's Google Docs chapters): "…”, “…", “…“, punctuation
  // after the closing mark ("…”. ……", "…”!"), a quote inside it ("…"word”.), or a paragraph of speech that never
  // closes. A mark closing a quote before words (“Hag” was …, "…," he said) leaves the paragraph as narration.
  // Also a single opening quote closed with a double one ('…”), and speech whose opening mark was lost (…”.).
  const q = t.match(/^["“]([\s\S]+?)\s*(?:["”“][.,!?…~\s]*)?$/) || t.match(/^['‘]([^"“”]+?)\s*["”][.,!?…~\s]*$/)
    || (!BARE_LABEL.test(t) && t.match(/^()([^"“”]+?)\s*["”][.,!?…~\s]*$/)?.slice(1));
  if (q && /[\p{L}\p{N}]/u.test(q[1]) && !closedBeforeWords(q[1])) return { type: 'dialogue', speaker: null, text: q[1].trim() };
  return { type: 'narration', text: t };
}

// A closing mark left over from the line a piece was cut from ("Pfff.”" of “Pfff.” Emilia: “…”).
function dropUnmatchedCloser(t) {
  const c = t.at(-1), o = Object.keys(CLOSERS).find(k => CLOSERS[k] === c);
  if (!o) return t;
  const n = ch => t.split(ch).length - 1;
  return (o === c ? n(c) % 2 : n(c) > n(o)) ? t.slice(0, -1).trim() : t;
}

// Index of the mark closing the span that opens at t[from] (nested brackets counted), or -1.
function spanEnd(t, from) {
  const o = t[from], c = CLOSERS[o];
  for (let k = from + 1, depth = 1; k < t.length; k++) {
    if (t[k] === c && --depth === 0) return k;
    if (t[k] === o && o !== c) depth++;
  }
  return -1;
}
const LABEL_START = new RegExp(String.raw`^(?:${GROUP})\s*[:：]\s*`, 'u');
const opensAt = t => t.match(LABEL_START)?.[0].length ?? -1;
// The line's own bracket or quote has closed: "Pfff.”" in “Pfff.” Emilia: “…”.
const closes = t => Object.entries(CLOSERS).some(([o, c]) => o !== c && t.split(c).length > t.split(o).length);

// Speech that is a run of quotes (“Eek!?” “Whoa!?”, its outer marks already gone: Eek!?” “Whoa!?): one piece per
// quote, cut where a quote closes and the next opens. Quotes inside a piece (“there”) are left alone; pieces in a row
// with no words (“――――” “――――”) stay one line.
function splitQuotes(t) {
  const pieces = [];
  let depth = 0, from = 0;
  for (let k = 0; k < t.length; k++) {
    const ch = t[k];
    const opens = ch === '“' || (ch === '"' && (k === 0 || /[\s(―—-]/.test(t[k - 1])) && /\S/.test(t[k + 1] ?? ''));
    if (opens) depth++;
    else if (ch === '”' || ch === '"') {
      if (depth) { depth--; continue; }
      const next = t.slice(k + 1).match(/^\s+["“](?=\S)/);
      if (!next) continue;
      pieces.push(t.slice(from, k).trim());
      from = k + 1 + next[0].length;
      k = from - 1;
    }
  }
  pieces.push(t.slice(from).trim());
  const words = p => /[\p{L}\p{N}]/u.test(p);
  return pieces.filter(Boolean).reduce((out, p) => {
    if (out.length && !words(p) && !words(out.at(-1))) out[out.length - 1] += ' ' + p;
    else out.push(p);
    return out;
  }, []);
}

// One segment per speaker when a paragraph runs several lines together (NEXT_LABEL, NESTED_LABEL,
// LABEL_AFTER_NARRATION), and one per quote in a run of quotes.
function splitRunTogether(s) {
  if (s.type === 'narration') {
    for (const m of s.text.matchAll(LABEL_AFTER_NARRATION)) {
      if (NOT_A_NAME.test(m[1]) || NOT_A_SPEAKER.test(m[1]) || s.text.at(-1) !== CLOSERS[m[2]]) continue;
      const rest = classifyBlock(s.text.slice(m.index + m[0].length));
      if (rest.type === 'dialogue' && rest.speaker) return [{ ...s, text: s.text.slice(0, m.index).trim() }, ...splitRunTogether(rest)];
    }
    return [s];
  }
  if (s.type !== 'dialogue') return [s];
  // Several "[Name: …]" lines in one paragraph (classifyBlock took the first label and the outer brackets):
  // "No way……] [???: Without even…] [???: D-Does he…".
  const run = s.speaker ? s.text.split(INNER_LABEL_RUN) : [];
  if (run.length > 1) {
    const rest = run.slice(1).map(p => classifyBlock(`${p.trim()}]`));
    if (rest.every(r => r.type === 'dialogue' && r.speaker)) return [{ ...s, text: run[0].trim() }, ...rest].flatMap(splitRunTogether);
  }
  // A run of <…> lines (classifyBlock took off the outer marks): "What the hell…!> <You think…> <Good…".
  const angles = /^[^<>]+(?:>\s*<[^<>]+)+$/.test(s.text) ? s.text.split(/>\s*</).map(p => p.trim()) : null;
  if (angles) return angles.map(text => ({ ...s, text }));
  const quotes = splitQuotes(s.text);
  if (quotes.length > 1) return quotes.flatMap(text => splitRunTogether({ ...s, text }));
  if (!s.speaker) return [s];
  const t = s.text, start = m => m.index + m[0].length;
  const nested = [...t.matchAll(NESTED_LABEL)].filter(m => spanEnd(t, start(m) + opensAt(t.slice(start(m)))) !== -1);
  const cuts = [...t.matchAll(NEXT_LABEL), ...nested].filter(m => !NOT_A_NAME.test(m[1]) && !NOT_A_SPEAKER.test(m[1]))
    .sort((a, b) => start(a) - start(b))
    .filter((m, k, all) => k === 0 || start(m) >= start(all[k - 1]) + all[k - 1][1].length);
  if (!cuts.length) return [s];
  const first = t.slice(0, cuts[0].index).trim(), stillOpen = !closes(first);
  const out = [{ ...s, text: dropUnmatchedCloser(first) }];
  for (let k = 0; k < cuts.length; k++) {
    let p = t.slice(start(cuts[k]), cuts[k + 1]?.index).trim(), after = '';
    // An inner line that closes before the piece ends, inside a line still open, gives the rest back to its speaker.
    const end = spanEnd(p, opensAt(p));
    if (stillOpen && end !== -1 && /[\p{L}\p{N}]/u.test(p.slice(end + 1))) { after = p.slice(end + 1).trim(); p = p.slice(0, end + 1); }
    const piece = classifyBlock(p);
    if (piece.type !== 'dialogue' || !piece.speaker) return [s];
    out.push({ ...piece, text: dropUnmatchedCloser(piece.text) });
    if (after) out.push({ ...s, text: dropUnmatchedCloser(after) });
  }
  return out;
}

// Translator's notes inside the story ("[T/N: Subaru says “tanma”, …]", kagurojp): a paragraph that is only a note is
// dropped, a note inside a line is cut out. The note's own brackets or parentheses mark where it ends.
const TL_NOTE_START = String.raw`(?:T\/N|TN|N\/T|TL ?notes?|translator'?s? notes?)\s*[:：]`;
const TL_NOTE_LINE = new RegExp(String.raw`^(?:\[\s*${TL_NOTE_START}[\s\S]*\]|\(\s*${TL_NOTE_START}[\s\S]*\)|${TL_NOTE_START}[\s\S]*)$`, 'i');
const TL_NOTE_INLINE = new RegExp(String.raw`\s*(?:\[\s*${TL_NOTE_START}[^\]]*\]|\(\s*${TL_NOTE_START}[^)]*\))`, 'gi');

export function blocksToSegments(blocks, { title } = {}) {
  const segs = [];
  // Drop leading lines that just repeat the chapter title (e.g. "Chapter 1:" / "The Unfamiliar Ceiling").
  if (title) {
    const norm = x => x.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
    const nt = norm(title);
    // Only look at the first few blocks; images/captions sometimes precede the title lines.
    const head = blocks.slice(0, 5).filter(b => !/^h[1-3]$/.test(b.tag) && !(norm(b.text) && nt.includes(norm(b.text))));
    blocks = [...head, ...blocks.slice(5)];
  }
  // Speaker whose "[" is still open at the end of their paragraph: a later unlabeled paragraph that closes it, even
  // across a scene break, continues their line ("Petra: [AAAA…" / "×　×　×" / "AAAA… Aldebaran: […] AAAA]").
  let open = null;
  const count = (t, ch) => t.split(ch).length - 1;
  for (const b of blocks) {
    // Some posts put several lines in one <p> separated by <br>.
    for (const raw of b.text.split('\n')) {
      if (TL_NOTE_LINE.test(raw.trim())) continue;
      const line = raw.replace(TL_NOTE_INLINE, '');
      if (!line.trim()) continue;
      let c = classifyBlock(line);
      if (open && c.type !== 'break' && count(line, ']') > count(line, '[')) c = classifyBlock(`${open}: [${line.trim()}`);
      if (c.type !== 'break' && /[\p{L}\p{N}]/u.test(c.text)) {
        const opener = line.trim()[opensAt(line.trim())];
        open = c.type === 'dialogue' && c.speaker && opener === '[' && count(line, '[') > count(line, ']') ? c.speaker : null;
      }
      for (const s of splitRunTogether(c)) {
        if (s.type === 'break' && (segs.length === 0 || segs.at(-1).type === 'break')) continue;
        if (s.type !== 'break' && !s.text) continue;
        // Stray punctuation-only narration ("! —", ". —") from inline formatting splits.
        if (s.type === 'narration' && !/[\p{L}\p{N}]/u.test(s.text)) continue;
        segs.push(s);
      }
    }
  }
  const nav = /^(next|previous|prev)\s+(chapter|part)\b|^(table of contents?|toc)$/i;
  while (segs.length && (segs.at(-1).type === 'break' || (segs.at(-1).type === 'narration' && nav.test(segs.at(-1).text) && !/next part/i.test(segs.at(-1).text)))) segs.pop();
  return relabel(segs).map((s, i) => ({ i, ...s }));
}

const LOST_COLON = new RegExp(String.raw`^(${NAME})\s+((?:[^\p{L}\s]|I(?![\p{L}'’]))[\s\S]*)$`, 'u');
// Fixes that need the whole chapter: "Name: text" with the opening bracket or quote lost, from someone who speaks
// with a label elsewhere in the chapter; and a label on a line of its own ("Ley:") with the speech on the next line.
function relabel(segs) {
  const known = new Set(segs.filter(s => s.type === 'dialogue' && s.speaker).map(s => s.speaker));
  const out = [];
  for (const s of segs) {
    const m = s.type === 'narration' && s.text.match(BARE_LABEL);
    const name = m && !NOT_A_NAME.test(m[1]) && !NOT_A_SPEAKER.test(m[1]) ? m[1] : null;
    if (name && m[2] && known.has(name)) { out.push({ type: 'dialogue', speaker: name, text: unwrapBare(m[2]) }); continue; }
    const prev = out.at(-1), alone = prev?.type === 'narration' && prev.text.match(BARE_LABEL);
    if (s.type === 'dialogue' && !s.speaker && alone && !alone[2] && !NOT_A_NAME.test(alone[1]) && !NOT_A_SPEAKER.test(alone[1])) {
      out.pop(); out.push({ ...s, speaker: alone[1] }); continue;
    }
    // A label whose colon was lost, from someone labeled elsewhere in the chapter: "[Emilia ――Ah]", "[Subaru …..]",
    // "[Emilia I… I… n-now…]" (Greed IF). Only before a mark or a lone "I", so "Subaru is…" isn't taken for one.
    const lost = s.type === 'dialogue' && !s.speaker && s.text.match(LOST_COLON);
    if (lost && known.has(lost[1])) { out.push({ ...s, speaker: lost[1], text: lost[2] }); continue; }
    // A line broken in two (the PDFs: "Otto: “…made it go" / "reasonably well.”"): the lowercase rest is still theirs.
    if (s.type === 'dialogue' && !s.speaker && prev?.type === 'dialogue' && prev.speaker && /^\p{Ll}/u.test(s.text)) {
      out.push({ ...s, speaker: prev.speaker }); continue;
    }
    out.push(s);
  }
  return out;
}

// Segments stored by an earlier parse (the pre-converted PDF chapters) brought up to the current rules: narration
// is classified again, labels are cleaned, and the chapter-wide fixes apply. Indices are renumbered.
export function reclassify(segments) {
  const segs = segments.map(({ i, ...s }) => s.type === 'narration' ? classifyBlock(s.text)
    : s.type === 'dialogue' && s.speaker ? { ...s, speaker: cleanLabel(s.speaker) } : s)
    .flatMap(splitRunTogether)
    .filter(s => s.type === 'break' || s.text);
  return relabel(segs).map((s, i) => ({ i, ...s }));
}

export function summarize(segments) {
  const speakers = {};
  let chars = 0;
  for (const s of segments) {
    chars += s.text.length;
    if (s.type === 'dialogue') {
      const k = s.speaker ?? '(unlabeled)';
      speakers[k] = (speakers[k] ?? 0) + 1;
    }
  }
  const dialogue = segments.filter(s => s.type === 'dialogue');
  const labeled = dialogue.filter(s => s.speaker).length;
  return { segments: segments.length, chars, speakers, labeledDialogueRatio: dialogue.length ? +(labeled / dialogue.length).toFixed(3) : null };
}

// Stable hash of the spoken content. Phase 5 keys generated audio on (chapterId, contentHash)
// so audio is regenerated only when the translation text actually changes.
export async function contentHash(segments) {
  const norm = segments.map(s => `${s.type}|${s.speaker ?? ''}|${s.text}`).join('\n');
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(norm));
  return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('').slice(0, 16);
}

// ---------- table of contents ----------

function slugOf(u) {
  const p = new URL(u).pathname.replace(/\/+$/, '').split('/').filter(Boolean);
  return p.at(-1) ?? '';
}

export function chapterIdFor(u, pdfIndex) {
  const url = new URL(u);
  const host = url.hostname.replace(/^www\./, '');
  // Pandemonium slugs repeat across arcs (/arc-1/chapter-20, /arc-2/chapter-20), so keep the arc segment.
  if (host === 'pandemoniumtranslations.com') {
    const [arc, ch] = url.pathname.replace(/\/+$/, '').split('/').slice(-2);
    return `pandemonium--${arc}-${ch}`;
  }
  if (url.pathname.endsWith('.pdf')) {
    const base = url.pathname.split('/').pop().replace(/\.pdf$/, '');
    return `pdf--${base}--${String(pdfIndex).padStart(3, '0')}`;
  }
  const slug = decodeURIComponent(slugOf(u)).replace(/[^\w-]+/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '');
  const prefix = host === 'witchculttranslation.com' ? 'wct' : host.split('.')[0];
  return `${prefix}--${slug}`;
}

const SKIP_PATH = /\/(cdn-cgi|cut-content|table-of-content|re-zero-world-map|kotodama-translations|dmca|feed|wp-login|comments)\b|re-zero-10th-anniversary/;

// Parse the Witch Cult "Table of Content" page into an ordered reading list.
export function parseToc(html, baseUrl = 'https://witchculttranslation.com/table-of-content/') {
  const body = (html.match(/<div class="entry-content[\s\S]*?<\/article>/) || [html])[0];
  const re = /<h1[^>]*>([\s\S]*?)<\/h1>|<a\b[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
  const chapters = [];
  const seen = new Set();
  const pdfCounts = {};
  let arc = null, phase = null, m;
  while ((m = re.exec(body))) {
    if (m[1] !== undefined) {
      const h = stripTags(m[1]);
      const a = h.match(/^Arc\s+(\d+)/i);
      if (a) { arc = +a[1]; phase = null; }
      const p = h.match(/^Phase\s+(\d+)/i);
      if (p) phase = +p[1];
      continue;
    }
    let href = decodeEntities(m[2]).trim();
    let url;
    try { url = new URL(href, baseUrl); } catch { continue; }
    const host = url.hostname.replace(/^www\./, '');
    if (!ALLOWED_HOSTS.includes(host)) continue;
    if (url.pathname === '/' || SKIP_PATH.test(url.pathname)) continue;
    const isPdf = url.pathname.endsWith('.pdf');
    if (url.pathname.startsWith('/wp-content/') && !isPdf) continue;
    const title = stripTags(m[3]).replace(/\s+/g, ' ');
    if (!title) continue;
    url.search = ''; url.hash = '';
    const clean = url.toString();
    // Arc from URL when possible (more reliable than heading position on this page).
    const am = clean.match(/arc-(\d+)|vol-(\d+)|\/a(\d+)-/);
    if (am) arc = +(am[1] ?? am[2] ?? am[3]);
    let pdfIndex;
    if (isPdf) { pdfCounts[clean] = (pdfCounts[clean] ?? 0) + 1; pdfIndex = pdfCounts[clean]; }
    const id = chapterIdFor(clean, pdfIndex);
    if (seen.has(id)) continue;
    seen.add(id);
    chapters.push({
      id, arc, phase: isPdf ? phase : null, title, url: clean, host,
      kind: isPdf ? 'pdf' : host === 'witchculttranslation.com' ? 'wp-wct' : 'html',
      ...(isPdf ? { pdfIndex } : {}),
    });
  }
  chapters.forEach((c, i) => { c.order = i; });
  return chapters;
}

// ---------- supplementary source: Pandemonium Translations ----------
// Fills chapters the Witch Cult TOC doesn't list (e.g. Arc 2 chapters 20+). Only main-story entries
// (prologue, numbered chapters, interludes) are taken; side stories and EX volumes are skipped.

export const PANDEMONIUM_INDEX = 'https://pandemoniumtranslations.com/translations/rezero-starting-life-in-another-world';
const PANDEMONIUM_ENTRY = /^\/reader\/rezero-starting-life-in-another-world\/arc-(\d+)\/(prologue|chapter-\d+|interlude[\w-]*)$/;

export function parsePandemoniumIndex(html, baseUrl = PANDEMONIUM_INDEX) {
  const re = /<a\b[^>]*href="([^"#?]+)"[^>]*>([\s\S]*?)<\/a>/gi;
  const out = [];
  const seen = new Set();
  let m;
  while ((m = re.exec(html))) {
    const path = decodeEntities(m[1]).replace(/\/+$/, '');
    const pm = path.match(PANDEMONIUM_ENTRY);
    if (!pm) continue;
    const url = new URL(path, baseUrl).toString();
    const id = chapterIdFor(url);
    if (seen.has(id)) continue;
    // Link text is "<span>Title</span><span>HTL ★ ✎</span>"; the first text span is the title.
    const span = m[2].match(/<span\b[^>]*>([^<]+)<\/span>/);
    const title = stripTags(span ? span[1] : m[2]).replace(/\s+/g, ' ');
    if (!title) continue;
    seen.add(id);
    out.push({ id, arc: +pm[1], phase: null, title, url, host: 'pandemoniumtranslations.com', kind: 'html' });
  }
  return out;
}

// Identity of a main-story entry within its arc: "ch:N", "prologue", or the normalized title.
function entryKey(c) {
  const n = c.title.match(/^chapter\s+(\d+)\b/i);
  if (n) return `ch:${+n[1]}`;
  if (/^prologue\b/i.test(c.title)) return 'prologue';
  return 't:' + c.title.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
}

// Insert supplementary entries that the primary list lacks. A numbered chapter goes before the first
// same-arc chapter with a higher number, else after the arc's last numbered chapter (ahead of any
// trailing interludes); `after: N` puts an entry right after chapter N; anything else goes at the end
// of its arc. Re-numbers `order`.
export function mergeSupplement(chapters, extra) {
  const list = [...chapters];
  const have = new Set(list.map(c => `${c.arc}|${entryKey(c)}`));
  // Anchored entries go last so later numbered chapters can't land between them and their anchor.
  for (const e of [...extra.filter(x => x.after == null), ...extra.filter(x => x.after != null)]) {
    const key = entryKey(e);
    if (have.has(`${e.arc}|${key}`)) continue;
    have.add(`${e.arc}|${key}`);
    const num = key.startsWith('ch:') ? +key.slice(3) : null;
    let at = -1;
    if (e.after != null) {
      const prev = list.findIndex(c => c.arc === e.arc && entryKey(c) === `ch:${e.after}`);
      if (prev !== -1) at = prev + 1;
    }
    if (at === -1 && num !== null) {
      at = list.findIndex(c => c.arc === e.arc && entryKey(c).startsWith('ch:') && +entryKey(c).slice(3) > num);
      if (at === -1) {
        const lastNum = list.findLastIndex(c => c.arc === e.arc && entryKey(c).startsWith('ch:'));
        if (lastNum !== -1) at = lastNum + 1;
      }
    }
    if (at === -1) {
      const lastInArc = list.findLastIndex(c => c.arc === e.arc);
      at = lastInArc !== -1 ? lastInArc + 1 : list.findIndex(c => c.arc > e.arc);
      if (at === -1) at = list.length;
    }
    const { after, ...entry } = e;
    list.splice(at, 0, entry);
  }
  list.forEach((c, i) => { c.order = i; });
  return list;
}
