// The Witch Cult PDFs set terms and emphasised words in capitals ("the SANCTUARY", "…is I'LL DO EVERYTHING EXACTLY
// AS ROSWAAL SAYS TO."). Each such run becomes a quotation in normal case: ‘Sanctuary’, ‘I'll do everything exactly
// as Roswaal says to.’ Used by convert-pdfs.mjs on every segment; tested in parse-test.mjs.
//
// Case inside a run: its first letter is a capital, and so is the first letter after a full stop, ? or ! inside it;
// "I" (I'll, I'm…) and the names and terms below keep their capitals; everything else is lower case.

// Names and terms that keep a capital wherever they stand (from how the rest of the text writes them).
const NAMES = new Set(`al archive beatrice blacksnake cardinal echidna emilia envy greed gluttony sloth lust wrath
  pride vainglory tristitia frederica garf garfiel guiltilaw guthunter hoshin juice kenichi lewes lugnica meyer natsuki
  omega otto petra regulus reid rem romanée conti roswaal satella shamac subaru tinzel sanctuary trial trials witch
  witches gospel gospels pandora elsa ram puck crusch goa huma fula donaa murak xenoglossy earthsoul windbreaker
  mordoba gauran krugan migurd meedan rogos gounzun gringam gullimoor bairabaira banzomanzo barbarmoa bautauk betoon
  denzen derderde donmorakin gafgaron magmarin mee jee mujigaemujigae palemigro peromio plinpa pototsk puraragurara
  todnozz velve winbrook yoohororoi mororok baumbem ulgarm ultimillion penny dragonsoulmobile lugunica wilhelm anastasia
  felt priscilla julius felix ferris felis reinhard monday furinkazan`.split(/\s+/).filter(Boolean));
// Terms of more than one word, written as the rest of the text writes them.
const TERMS = ['Return by Death', 'Returns by Death', 'Returned by Death', 'Returning by Death', 'Return by Deaths',
  'Gate Crossing', 'Blessing of Xenoglossy', 'Earthsoul Blessing', 'Windbreaker Blessing', 'Book of Wisdom',
  'Memories of the World', 'Unseen Hand', 'Unseen Hands', 'Sword Saint', 'Forbidden Archive', 'Witch Factor', 'Apostle of Greed',
  'Apostles of Greed', 'Apostle to the Witch', 'Faceless Goddess', 'Prayer Tree', 'Demihuman War', 'Hundred-Man Slash',
  'Ancestral Return', 'Sizeable Hare', 'Natsuki Subaru', 'Natsuki Kenichi', 'Natsuki Rem', 'Side Story', 'Test Site',
  'Witch of the Frozen Forest'];
const TERM_RES = TERMS.map(t => [new RegExp(`(?<![\\p{L}])${t}(?![\\p{L}])`, 'giu'), t]);
// Capitals that stay as they are: abbreviations and the like.
const KEEP = new Set('HP MP OK QA TV VIP LN TL AKA TPO OP SOS DIY KEK PTSD DNA AI RNG EMK EMT BO AM PM WN JP EN ＯＫＯＫ'.split(' '));
const HONORIFICS = new Set(['kun', 'san', 'sama', 'chan', 'tan', 'dono', 'sensei']);
const SMALL = /^(i|a)$/i;

// One capital word: \p{Lu} letters, joined inside by ' ’ - ·, maybe ending in N' (HEARIN', N').
const WORD = String.raw`(?<![\p{L}\p{N}])[\p{Lu}][\p{Lu}\p{N}]*(?:['’\-·][\p{Lu}\p{N}]+)*(?:(?<=N)['’](?=\s))?(?![\p{L}\p{N}])`;
const RUN = new RegExp(String.raw`${WORD}(?:[ ,.!?…—―\-:;]+${WORD})*[.!?…]*`, 'gu');
const squeeze = w => w.replace(/(\p{L})\1+/gu, '$1');
const SQUEEZED = new Set([...NAMES].map(squeeze));

function caseWord(w) {
  if (/^I(['’]|$)/u.test(w) && !/^I[\p{L}]/u.test(w)) return 'I' + w.slice(1).toLowerCase(); // I, I'll, I'm
  if (/^\p{Lu}$/u.test(w) && w !== 'A') return w;                                     // THE LEGITIMATE X
  return w.split(/(?<=-)/).map(part => {
    const bare = part.replace(/['’]S$/u, '').replace(/[^\p{L}]/gu, '').toLowerCase(); // GREED'S → greed
    const low = part.toLowerCase();
    if (bare === 'i') return part.toUpperCase();
    if (HONORIFICS.has(bare)) return low;
    if (NAMES.has(bare) || (bare.length > 3 && SQUEEZED.has(squeeze(bare)))) return low[0].toUpperCase() + low.slice(1);
    return low;
  }).join('');
}

function recaseRun(run) {
  let out = run.replace(new RegExp(WORD, 'gu'), caseWord);
  for (const [re, t] of TERM_RES) out = out.replace(re, t);
  // First letter, and the first after a full stop, ? or ! inside the run.
  out = out.replace(/^(\P{L}*)(\p{L})/u, (m, a, b) => a + b.toUpperCase());
  out = out.replace(/([.!?…]\s+[—―]?)(\p{L})/gu, (m, a, b) => a + b.toUpperCase());
  // A stutter before a capital: s-Sanctuary → S-Sanctuary.
  return out.replace(/(?<![\p{L}])(\p{L})-(\p{Lu})/gu, (m, a, b) => a.toUpperCase() + '-' + b);
}

// log(original, replacement) is called for each run changed (for reviewing a reconversion).
export function recaseCaps(text, log) {
  let out = '', last = 0;
  for (const m of text.matchAll(RUN)) {
    let start = m.index, run = m[0];
    const before = text.slice(0, start);
    // "what am I DOING" / "Every time I RETURN BY DEATH": that I belongs to the sentence around the run.
    const lead = run.match(/^I(?:\s+)(?=\p{Lu})/u);
    if (lead && /(\b(am|have|had|means|time|when|if)|,)\s*$/iu.test(before)) { start += lead[0].length; run = run.slice(lead[0].length); }
    // Garfiel's "'S HEAVENS SIGH…" / "'N SANCTUARY!": a clipped word before the run stays outside it, in lower case.
    const clip = /['’]$/.test(text.slice(0, start)) && run.match(/^[SN]\s+(?=\p{Lu})/u);
    if (clip) { out += text.slice(last, start) + run[0].toLowerCase() + clip[0].slice(1); start += clip[0].length; run = run.slice(clip[0].length); last = start; }
    let after = text.slice(start + run.length);
    // "SANCTUARY. I think…" / "I LOVE YOU I seriously": a closing one-letter word starts the plain text after the run.
    for (let tail; (tail = run.match(/([\s,.!?…—―]+)(\p{Lu}(?:-\p{Lu})*['’]?)$/u)) && (/[,.!?…—―]/.test(tail[1]) || /^([\s-]+|['’])\p{Ll}/u.test(after));) {
      run = run.slice(0, -tail[0].length); after = text.slice(start + run.length);
    }
    run = run.replace(/[\s,:;—―-]+$/u, ''); // trailing separators stay outside
    after = text.slice(start + run.length);
    const words = run.match(new RegExp(WORD, 'gu')) ?? [];
    const letters = words.filter(w => w.split('-').some(p => p.replace(/[^\p{L}]/gu, '').length > 1)); // not I-I
    // Only runs with a word of two or more letters, and not abbreviations or anything with a digit (A4-C3, 8AM).
    if (!letters.length || words.every(w => KEEP.has(w) || /\p{N}/u.test(w) || SMALL.test(w))) continue;
    // A possessive goes inside the quotes: SANCTUARY's → ‘Sanctuary's’.
    const poss = after.match(/^['’]s(?![\p{L}])/u)?.[0] ?? '';
    let body = recaseRun(run) + poss;
    // Closing . ? ! inside the quotes when the run is a sentence of its own (at least four words, or two or more that
    // make the whole sentence); after a single word or a term it stays outside: her ‘Past’.
    const [, core, punct = ''] = body.match(/^(.*?)([.!?…]*)$/su);
    const sentence = words.length >= 4 || words.length > 1 && (/(^|[.!?…:—―“"‘']\s*)$/u.test(text.slice(0, start)) && /^(\s|$|”|")/u.test(text.slice(start + run.length + poss.length)));
    // Already in quotes ('WITCH OF ENVY,'): case only.
    const quoted = /['‘"“]$/.test(text.slice(0, start)) && /^[.,!?…]*['’"”]/.test(text.slice(start + run.length + poss.length));
    if (quoted) { /* case only */ } else if (punct && !sentence) body = `‘${core}’${punct}`;
    else body = `‘${body}’`;
    log?.(text.slice(start, start + run.length + poss.length), body, text);
    out += text.slice(last, start) + body;
    last = start + run.length + poss.length;
  }
  return out + text.slice(last);
}
