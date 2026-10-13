// Compares a machine translation of a chapter with an existing English translation of the same chapter
// (used by `node scripts/mtl.mjs eval`). Pure functions; no network.
//
// The two translations are aligned paragraph by paragraph with dynamic programming on shared content
// words (allowing one paragraph to match two, since translators sometimes split or join paragraphs).
// From the alignment come: speaker-label agreement on matched speech lines, paragraphs of the
// reference with no counterpart (possible omissions), weakly matching pairs (worth reading), plus
// proper-noun and style checks and a chrF score for tracking changes between prompt versions.

const STOP = new Set(('a an the and or but if of to in on at by for with from as is was were be been being it its he she they them his her their ' +
  'i you we me my your our us this that these those there here not no so do did does had has have would could should will can just than then too ' +
  'very what which who whom whose when where why how all any some into out up down over under again once only own same such both each few more most ' +
  'other one oh ah um uh yes also even still well now like get got').split(' '));

const fold = t => t.normalize('NFKD').replace(/[̀-ͯ]/g, '');
export function words(t) {
  return (fold(t).toLowerCase().replace(/[’']/g, "'").match(/[a-z0-9']+/g) ?? [])
    .map(w => w.replace(/'s$/, '').replace(/(?<=\w{3})(ing|ed|es|s)$/, ''))
    .filter(w => w.length > 1 && !STOP.has(w));
}
function dice(a, b) {
  if (!a.size || !b.size) return 0;
  let n = 0;
  for (const w of a.size < b.size ? a : b) if ((a.size < b.size ? b : a).has(w)) n++;
  return 2 * n / (a.size + b.size);
}

// Alignment of segment lists A (machine translation) and B (reference). Returns pairs {a: [i…], b: [j…], sim}.
export function align(A, B, { threshold = 0.18 } = {}) {
  const wa = A.map(s => new Set(words(s.text))), wb = B.map(s => new Set(words(s.text)));
  const join = (w, i) => new Set([...w[i], ...(w[i + 1] ?? [])]);
  const n = A.length, m = B.length;
  const score = Array.from({ length: n + 1 }, () => new Float64Array(m + 1));
  const back = Array.from({ length: n + 1 }, () => new Int8Array(m + 1));
  // Speech pairs with speech and narration with narration (labels are not used, so speaker agreement isn't biased).
  const kind = (i, j) => (A[i].type === B[j].type ? 0.08 : -0.08);
  // moves: 1 = (1,1), 2 = (1,2), 3 = (2,1), 4 = skip A, 5 = skip B
  for (let i = 0; i <= n; i++) for (let j = 0; j <= m; j++) {
    if (!i && !j) continue;
    let best = -Infinity, mv = 0;
    const take = (v, k) => { if (v > best) { best = v; mv = k; } };
    if (i && j) take(score[i - 1][j - 1] + dice(wa[i - 1], wb[j - 1]) - threshold + kind(i - 1, j - 1), 1);
    if (i && j > 1) take(score[i - 1][j - 2] + dice(wa[i - 1], join(wb, j - 2)) - threshold - 0.05, 2);
    if (i > 1 && j) take(score[i - 2][j - 1] + dice(join(wa, i - 2), wb[j - 1]) - threshold - 0.05, 3);
    if (i) take(score[i - 1][j], 4);
    if (j) take(score[i][j - 1], 5);
    score[i][j] = best; back[i][j] = mv;
  }
  const pairs = [];
  let i = n, j = m;
  while (i || j) {
    const mv = back[i][j];
    if (mv === 1) { pairs.push({ a: [i - 1], b: [j - 1], sim: dice(wa[i - 1], wb[j - 1]) }); i--; j--; }
    else if (mv === 2) { pairs.push({ a: [i - 1], b: [j - 2, j - 1], sim: dice(wa[i - 1], join(wb, j - 2)) }); i--; j -= 2; }
    else if (mv === 3) { pairs.push({ a: [i - 2, i - 1], b: [j - 1], sim: dice(join(wa, i - 2), wb[j - 1]) }); i -= 2; j--; }
    else if (mv === 4) { pairs.push({ a: [i - 1], b: [], sim: 0 }); i--; }
    else { pairs.push({ a: [], b: [j - 1], sim: 0 }); j--; }
  }
  pairs.reverse();
  // Paragraphs left over on both sides within one stretch are almost always the same paragraphs worded
  // differently (too few shared words to match): pair them in order as paraphrases when the kind matches
  // and the lengths are alike.
  const out = [];
  for (let k = 0; k < pairs.length;) {
    if (pairs[k].a.length && pairs[k].b.length) { out.push(pairs[k++]); continue; }
    const run = [];
    while (k < pairs.length && !(pairs[k].a.length && pairs[k].b.length)) run.push(pairs[k++]);
    const as = run.flatMap(p => p.a), bs = run.flatMap(p => p.b);
    let x = 0, y = 0;
    while (x < as.length || y < bs.length) {
      const i = as[x], j = bs[y];
      const r = i != null && j != null ? A[i].text.length / Math.max(1, B[j].text.length) : 0;
      if (i != null && j != null && A[i].type === B[j].type && r >= 0.4 && r <= 2.5) { out.push({ a: [i], b: [j], sim: dice(wa[i], wb[j]), paraphrase: true }); x++; y++; }
      else if (j == null || (i != null && i - (as[0] ?? 0) <= j - (bs[0] ?? 0))) out.push({ a: [as[x++]], b: [], sim: 0 });
      else out.push({ a: [], b: [bs[y++]], sim: 0 });
    }
  }
  return out;
}

// chrF (character n-gram F-score, β = 2) over whole texts, 0–100.
export function chrF(hyp, ref, N = 6, beta = 2) {
  const norm = t => fold(t).toLowerCase().replace(/\s+/g, ' ');
  const grams = (t, k) => { const m = new Map(); for (let i = 0; i + k <= t.length; i++) { const g = t.slice(i, i + k); m.set(g, (m.get(g) ?? 0) + 1); } return m; };
  const h = norm(hyp), r = norm(ref);
  let p = 0, rc = 0, used = 0;
  for (let k = 1; k <= N; k++) {
    const gh = grams(h, k), gr = grams(r, k);
    let match = 0, th = 0, tr = 0;
    for (const v of gh.values()) th += v;
    for (const v of gr.values()) tr += v;
    for (const [g, v] of gh) match += Math.min(v, gr.get(g) ?? 0);
    if (!th || !tr) continue;
    p += match / th; rc += match / tr; used++;
  }
  if (!used) return 0;
  p /= used; rc /= used;
  return p + rc ? +(100 * (1 + beta ** 2) * p * rc / (beta ** 2 * p + rc)).toFixed(2) : 0;
}

// Capitalized words that aren't sentence-initial: names, places, terms.
function properNouns(segs) {
  const m = new Map();
  for (const s of segs) {
    const toks = fold(s.text).split(/\s+/);
    toks.forEach((t, k) => {
      const w = t.replace(/^[^\p{L}]+|[^\p{L}'-]+$/gu, '').replace(/['’]s$/, '');
      if (!/^\p{Lu}\p{Ll}+/u.test(w) || k === 0 || /[.!?…―\]“"]$/.test(toks[k - 1])) return;
      m.set(w, (m.get(w) ?? 0) + 1);
    });
    if (s.speaker) for (const w of fold(s.speaker).split(/[ ,&]+/)) if (/^\p{Lu}/u.test(w)) m.set(w, (m.get(w) ?? 0) + 1);
  }
  return m;
}

const count = (text, re) => (text.match(re) ?? []).length;
function style(segs) {
  const text = segs.map(s => s.text).join('\n');
  return {
    threeDots: count(text, /\.\.\./g), ellipsis: count(text, /…/g), dashes: count(text, /――/g), doubleHyphen: count(text, /--/g),
    straightQuotes: count(text, /"/g), markup: count(text, /[*_<>#]/g), japanese: count(text, /[ぁ-ゖァ-ヺ一-鿿]/g),
    honorifics: Object.fromEntries(['san', 'sama', 'kun', 'chan', 'dono', 'tan', 'nee', 'nii'].map(h => [h, count(text, new RegExp(`-${h}\\b`, 'gi'))]).filter(([, v]) => v)),
  };
}

// `canon` maps a speaker label to its voice profile (preset cast aliases), so Abel/Vincent count as the same voice.
// `named(label)` says whether a label names a known character; disagreements are then split into a wrong
// character (both name someone, different voices), reveal timing (a name on one side, ??? or a description on
// the other) and unnamed wording (neither names anyone: "Worker" vs "Young Man").
export function compare(mtl, ref, { canon = x => x, named = () => false } = {}) {
  const A = mtl.filter(s => s.type !== 'break'), B = ref.filter(s => s.type !== 'break');
  const pairs = align(A, B);
  const len = segs => segs.reduce((s, x) => s + x.text.length, 0);
  const label = s => (s?.speaker ?? '(none)').trim();
  const loose = l => fold(l).toLowerCase().replace(/[^a-z?&,]+/g, '');
  let dlg = 0, exact = 0, voice = 0, looseOk = 0, wrong = 0, timing = 0, wording = 0;
  const confusion = new Map();
  for (const p of pairs) {
    if (!p.a.length || !p.b.length || (p.sim < 0.25 && !p.paraphrase)) continue;
    const a = A[p.a[0]], b = B[p.b[0]];
    if (a.type !== 'dialogue' || b.type !== 'dialogue') continue;
    dlg++;
    const la = label(a), lb = label(b);
    if (la === lb) exact++;
    if (canon(la) === canon(lb)) voice++;
    if (loose(canon(la)) === loose(canon(lb))) looseOk++;
    else {
      const k = `${lb} → ${la}`; confusion.set(k, (confusion.get(k) ?? 0) + 1);
      const na = la.split(/\s*(?:&|,)\s*/).some(named), nb = lb.split(/\s*(?:&|,)\s*/).some(named);
      if (na && nb) wrong++; else if (na || nb) timing++; else wording++;
    }
  }
  const matchedRef = new Set(pairs.filter(p => p.a.length && (p.sim >= 0.12 || p.paraphrase)).flatMap(p => p.b));
  const unmatchedRef = B.map((s, j) => ({ j, s })).filter(x => !matchedRef.has(x.j));
  const matchedMtl = new Set(pairs.filter(p => p.b.length && (p.sim >= 0.12 || p.paraphrase)).flatMap(p => p.a));
  const unmatchedMtl = A.map((s, i) => ({ i, s })).filter(x => !matchedMtl.has(x.i));
  const pn = (m, other) => [...m].filter(([w, c]) => c >= 2 && !other.has(w)).sort((x, y) => y[1] - x[1]).map(([w, c]) => `${w} ×${c}`);
  const pa = properNouns(A), pb = properNouns(B);
  const speakers = segs => { const m = {}; for (const s of segs) if (s.type === 'dialogue') m[label(s)] = (m[label(s)] ?? 0) + 1; return m; };
  const metrics = {
    segments: { mtl: A.length, ref: B.length, mtlDialogue: A.filter(s => s.type === 'dialogue').length, refDialogue: B.filter(s => s.type === 'dialogue').length },
    lengthRatio: +(len(A) / Math.max(1, len(B))).toFixed(3),
    coverage: +(1 - unmatchedRef.reduce((s, x) => s + x.s.text.length, 0) / Math.max(1, len(B))).toFixed(3),
    speakerAgreement: dlg ? { comparedLines: dlg, exact: +(exact / dlg).toFixed(3), sameVoice: +(voice / dlg).toFixed(3), loose: +(looseOk / dlg).toFixed(3),
      wrongCharacter: +(wrong / dlg).toFixed(3), revealTiming: +(timing / dlg).toFixed(3), unnamedWording: +(wording / dlg).toFixed(3) } : null,
    speakerConfusion: [...confusion].sort((x, y) => y[1] - x[1]).slice(0, 20).map(([k, v]) => `${k} ×${v}`),
    speakers: { mtl: speakers(A), ref: speakers(B) },
    namesOnlyInRef: pn(pb, pa).slice(0, 30),
    namesOnlyInMtl: pn(pa, pb).slice(0, 30),
    style: { mtl: style(A), ref: style(B) },
    chrF: chrF(A.map(s => s.text).join('\n'), B.map(s => s.text).join('\n')),
  };
  const show = s => `${s.type === 'dialogue' ? `${label(s)}: [${s.text}]` : s.text}`;
  const review = {
    weakPairs: pairs.filter(p => p.a.length && p.b.length && p.sim < 0.2).map(p => ({ sim: +p.sim.toFixed(2), mtl: p.a.map(i => show(A[i])).join(' ⏎ '), ref: p.b.map(j => show(B[j])).join(' ⏎ ') }))
      .sort((x, y) => (y.ref.length + y.mtl.length) * (1 - y.sim) - (x.ref.length + x.mtl.length) * (1 - x.sim)).slice(0, 25),
    refWithoutMatch: unmatchedRef.filter(x => x.s.text.length >= 50).slice(0, 25).map(x => ({ j: x.j, ref: show(x.s) })),
    mtlWithoutMatch: unmatchedMtl.filter(x => x.s.text.length >= 50).slice(0, 25).map(x => ({ i: x.i, mtl: show(x.s) })),
    speakerMismatches: pairs.filter(p => p.a.length && p.b.length && (p.sim >= 0.25 || p.paraphrase) && A[p.a[0]].type === 'dialogue' && B[p.b[0]].type === 'dialogue' && loose(canon(label(A[p.a[0]]))) !== loose(canon(label(B[p.b[0]]))))
      .slice(0, 40).map(p => ({ mtl: show(A[p.a[0]]), ref: show(B[p.b[0]]) })),
  };
  return { metrics, review, pairs };
}

export function reportMarkdown(title, { metrics: m, review: r }, extra = {}) {
  const out = [`# ${title}`, ''];
  for (const [k, v] of Object.entries(extra)) out.push(`- ${k}: ${typeof v === 'object' ? JSON.stringify(v) : v}`);
  out.push('', '## Metrics', '```json', JSON.stringify(m, null, 1), '```');
  const list = (h, rows, f) => { if (!rows.length) return; out.push('', `## ${h}`, ''); rows.forEach(x => out.push(f(x), '')); };
  list('Speaker label mismatches (reference → machine translation)', r.speakerMismatches, x => `- REF: ${x.ref}\n  MTL: ${x.mtl}`);
  list('Weakly matching paragraphs (read these)', r.weakPairs, x => `- (${x.sim}) REF: ${x.ref}\n  MTL: ${x.mtl}`);
  list('Reference paragraphs with no counterpart (possible omissions)', r.refWithoutMatch, x => `- [${x.j}] ${x.ref}`);
  list('Machine-translation paragraphs with no counterpart (possible additions)', r.mtlWithoutMatch, x => `- [${x.i}] ${x.mtl}`);
  return out.join('\n');
}
