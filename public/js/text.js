// Turning display text into speakable text: pronunciation rules, symbol cleanup, chunking.

const esc = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Rules: { from, to, wholeWord = true, caseSensitive = false, enabled = true }
export function compileRules(rules) {
  return rules
    .filter(r => r.enabled !== false && r.from && r.from.trim())
    // Longest first so "Natsuki Subaru" wins over "Subaru".
    .sort((a, b) => b.from.length - a.from.length)
    .map(r => {
      const body = esc(r.from.trim());
      // Suffix rules ("-sama") match inside words but must end at a word boundary.
      const src = r.wholeWord === false
        ? (r.from.trim().startsWith('-') ? `${body}(?![\\p{L}])` : body)
        : `(?<![\\p{L}\\p{N}])${body}(?![\\p{L}\\p{N}])`;
      return { re: new RegExp(src, 'gu' + (r.caseSensitive ? '' : 'i')), to: r.to ?? '' };
    });
}

export function applyRules(text, compiled) {
  for (const { re, to } of compiled) text = text.replace(re, to);
  return text;
}

// True when a line opens with an ellipsis ("…Subaru-kun?"), so the player can pause a little before it.
export const LEAD_PAUSE = 0.3;
export const leadsWithEllipsis = text => /^[\s"“'‘(]*(…|\.{2,})/.test(text ?? '');

// Clean up translation typography so voices don't read symbols aloud or stumble.
export function speakable(text) {
  let t = text
    .replace(/\s+[―—–]\s+/g, ', ')            // spaced dash ("Chapter 1 – Title") = pause
    .replace(/[―—–ー]{2,}/g, ', ')          // long dashes = pause
    .replace(/(^|\s)[―—–]|[―—–](\s|$)/g, '$1, $2')
    .replace(/…+|\.{3,}/g, '... ')
    .replace(/■+/g, ' ')                    // censored names
    .replace(/[「」『』【】〈〉《》\[\]]/g, '')
    .replace(/[※△▼◇◆♪☆★・]/g, ' ')
    .replace(/[~～]+/g, '')
    .replace(/\s*,\s*(,\s*)+/g, ', ')
    // Leading ellipsis/punctuation (also just inside an opening quote): Chirp 3: HD voices stumble on it
    // (dropped or invented first words, ~0.7 s of dead air). The hesitation becomes a short pause instead.
    .replace(/^([\s"“'‘(]*)[\s,.…]+/, '$1')
    .replace(/\s+/g, ' ')
    .trim();
  if (!/[\p{L}\p{N}]/u.test(t)) return ''; // e.g. "――――" or "…!" → silence
  return t;
}

// Split into utterance-sized chunks. Long utterances get cut off on Chrome (~15 s) and stall on iOS.
export function chunk(text, max = 220) {
  if (text.length <= max) return [text];
  const sentences = text.match(/[^.!?…]+[.!?…]+["'”’)]*\s*|[^.!?…]+$/g) ?? [text];
  const out = [];
  let cur = '';
  const push = s => { s = s.trim(); if (s) out.push(s); };
  for (let s of sentences) {
    if ((cur + s).length <= max) { cur += s; continue; }
    push(cur); cur = '';
    while (s.length > max) {
      let cut = Math.max(s.lastIndexOf(', ', max), s.lastIndexOf('; ', max));
      if (cut < max * 0.4) cut = s.lastIndexOf(' ', max);
      if (cut <= 0) cut = max;
      push(s.slice(0, cut + 1)); s = s.slice(cut + 1);
    }
    cur = s;
  }
  push(cur);
  return out;
}

// Default pronunciation guide. These are starting guesses meant to be tuned by ear.
export const DEFAULT_RULES = [
  { from: 'Natsuki Subaru', to: 'Nahtskee Soobahroo' },
  { from: 'Subaru', to: 'Soobahroo' },
  { from: 'Natsuki', to: 'Nahtskee' },
  { from: 'Barusu', to: 'Bahroosoo' },
  { from: 'Emilia', to: 'Emeelia' },
  { from: 'Beatrice', to: 'Bayahtreess' },
  { from: 'Beako', to: 'Bay-ahko' },
  { from: 'Roswaal', to: 'Roz-wahl' },
  { from: 'Petelgeuse', to: 'Petelgoose' },
  { from: 'Garfiel', to: 'Garfeel' },
  { from: 'Felis', to: 'Fehris' },
  { from: 'Ferris', to: 'Fehris' },
  { from: 'Crusch', to: 'Kroosh' },
  { from: 'Reinhard', to: 'Rine-hart' },
  { from: 'Wilhelm', to: 'Vil-helm' },
  { from: 'Echidna', to: 'Eh-kidna' },
  { from: 'Satella', to: 'Sah-tella' },
  { from: 'Frederica', to: 'Fredereeka' },
  { from: 'Lugunica', to: 'Loogooneeka' },
  { from: 'Vollachia', to: 'Volahkeeya' },
  { from: 'Kararagi', to: 'Kahrahrahgee' },
  { from: 'Gusteko', to: 'Goostehko' },
  { from: 'Od Lagna', to: 'Ode Lahgna' },
  { from: 'Cecilus', to: 'Seh-seelus' },
  { from: 'Meili', to: 'May-lee' },
  { from: 'Shaula', to: 'Shah-oola' },
  { from: 'Regulus', to: 'Reggyoulus' },
  { from: 'Mathers', to: 'Mahthers' },
  { from: '-sama', to: ' sahmah', wholeWord: false },
  { from: '-kun', to: ' koon', wholeWord: false },
  { from: '-chan', to: ' chahn', wholeWord: false },
  { from: '-san', to: ' sahn', wholeWord: false },
  { from: '-dono', to: ' dohno', wholeWord: false },
  { from: '???', to: '', wholeWord: false },
];
