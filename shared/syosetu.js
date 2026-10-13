// Japanese source: the Re:Zero web novel on Shōsetsuka ni Narō (ncode.syosetu.com/n2267be).
// Pure parsing + gap detection; fetching and caching live in shared/mtl.js. Runs in Workers and Node.
//
// An "episode" is one syosetu page. Main-story episodes are titled 第X章N『…』 (numbered chapter) or
// 第X章幕間/断章/番外編/終幕/蛇足『…』 (interlude-like pieces placed inside an arc), plus the
// プロローグ. リゼロＥＸ side stories and the わんでい collections are not part of the reading list.

import { decodeEntities } from './parse.js';

export const NCODE = 'n2267be';
export const SYOSETU_BASE = `https://ncode.syosetu.com/${NCODE}/`;
export const SYOSETU_HOST = 'ncode.syosetu.com';
export const NAROU_API = `https://api.syosetu.com/novelapi/api/?out=json&ncode=${NCODE}&of=ga-gl`;
export const PER_PAGE = 100;
export const indexPageUrl = p => p > 1 ? `${SYOSETU_BASE}?p=${p}` : SYOSETU_BASE;
export const episodeUrl = n => `${SYOSETU_BASE}${n}/`;

const KANJI_DIGIT = { 〇: 0, 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
// "十" → 10, "十二" → 12, "二十三" → 23, "3" → 3.
export function kanjiNumber(s) {
  s = s.normalize('NFKC').trim();
  if (/^\d+$/.test(s)) return +s;
  if (![...s].every(c => c in KANJI_DIGIT || c === '十')) return null;
  const t = s.indexOf('十');
  if (t === -1) return [...s].reduce((n, c) => n * 10 + KANJI_DIGIT[c], 0);
  const tens = t === 0 ? 1 : KANJI_DIGIT[s[t - 1]];
  const ones = t === s.length - 1 ? 0 : KANJI_DIGIT[s[t + 1]];
  return tens * 10 + ones;
}

// JP piece kinds → the words WCT uses for them in English titles.
export const KIND_LABEL = { interlude: 'Interlude', fragment: 'Fragment', extra: 'Extra', curtain: 'Curtain’s Close', appendix: 'Appendix', prologue: 'Prologue' };
const JP_KIND = { 幕間: 'interlude', 間章: 'interlude', 断章: 'fragment', 番外編: 'extra', 終幕: 'curtain', 蛇足: 'appendix' };

// {arc, num} for a numbered chapter, {arc, kind} for interludes etc., null for side stories.
// `heading` is the index heading the episode sits under (第一章　『怒涛の一日目』), used for the prologue.
export function episodeInfo(title, heading = '') {
  const t = title.normalize('NFKC').replace(/\s*★\s*$/, '').trim();
  const sub = (t.match(/『(.*)』/) ?? [])[1]?.trim() ?? '';
  let m = t.match(/^第(\S+?)章\s*(\d+)\s*(?:『|$)/);
  if (m) { const arc = kanjiNumber(m[1]); return arc ? { arc, num: +m[2], sub } : null; }
  m = t.match(/^第(\S+?)章\s*(幕間|間章|断章|番外編|終幕|蛇足)/);
  if (m) { const arc = kanjiNumber(m[1]); return arc ? { arc, kind: JP_KIND[m[2]], sub } : null; }
  if (/^プロローグ/.test(t)) {
    const h = heading.normalize('NFKC').match(/^第(\S+?)章/);
    return { arc: h ? kanjiNumber(h[1]) ?? 1 : 1, kind: 'prologue', sub };
  }
  return null;
}

// One index page → episodes in order. `heading` is null for episodes before the page's first heading
// (pages after the first usually start mid-arc); loadIndex carries the previous page's heading over.
export function parseIndexPage(html) {
  const episodes = [];
  let heading = null;
  const re = /<div class="p-eplist__chapter-title">([\s\S]*?)<\/div>|<a href="\/n2267be\/(\d+)\/" class="p-eplist__subtitle">([\s\S]*?)<\/a>/g;
  let m;
  while ((m = re.exec(html))) {
    if (m[1] !== undefined) { heading = decodeEntities(m[1].replace(/<[^>]+>/g, '')).trim(); continue; }
    episodes.push({ n: +m[2], heading, title: decodeEntities(m[3].replace(/<[^>]+>/g, '')).replace(/\s+$/, '').trim() });
  }
  const pages = [...html.matchAll(/href="\/n2267be\/\?p=(\d+)"/g)].map(x => +x[1]);
  return { episodes, lastPage: Math.max(1, ...pages) };
}

// Ruby: 商人《あきんど》. Runs of emphasis dots (傍点, ruby whose reading is just "・") become one
// group: 言葉《・・》, which the prompt explains.
function rubyToText(html) {
  html = html.replace(/<rp>[\s\S]*?<\/rp>/gi, '');
  html = html.replace(/<ruby>([\s\S]*?)<\/ruby>/gi, (_, inner) => {
    const rt = (inner.match(/<rt>([\s\S]*?)<\/rt>/i) ?? [])[1] ?? '';
    const base = inner.replace(/<rt>[\s\S]*?<\/rt>/gi, '').replace(/<\/?rb>/gi, '');
    return `${base}《${rt}》`;
  });
  return html.replace(/((?:[^《》\s]《[・﹅]》){2,})/g, run => {
    const chars = [...run.matchAll(/([^《》\s])《[・﹅]》/g)].map(x => x[1]);
    return `${chars.join('')}《${'・'.repeat(chars.length)}》`;
  });
}

// One episode page → {title, lines}. Only the main text (<p id="L…">); the author's preface (Lp…)
// and afterword (La…) are left out. Blank lines are kept as '' so paragraph spacing survives.
export function parseEpisode(html) {
  const t = html.match(/<h1 class="p-novel__title[^"]*">([\s\S]*?)<\/h1>/);
  const lines = [];
  for (const m of html.matchAll(/<p id="L\d+">([\s\S]*?)<\/p>/g)) {
    const raw = rubyToText(m[1]).replace(/<br\s*\/?>/gi, '').replace(/<[^>]+>/g, '');
    lines.push(decodeEntities(raw).replace(/^[\s　]+|[\s　]+$/g, ''));
  }
  while (lines.length && !lines.at(-1)) lines.pop();
  while (lines.length && !lines[0]) lines.shift();
  return { title: t ? decodeEntities(t[1].replace(/<[^>]+>/g, '')).trim() : null, lines };
}

// ---------- matching JP episodes to the English reading list ----------

// The English entry's identity within its arc: {num} or {kind}.
function enInfo(title) {
  const n = title.match(/^(?:arc\s*\d+\s*,?\s*)?chapter\s+(\d+)\b/i);
  if (n) return { num: +n[1] };
  if (/^prologue\b/i.test(title)) return { kind: 'prologue' };
  if (/^(interlude|intermission|intermezzo)\b/i.test(title)) return { kind: 'interlude' };
  if (/^fragment\b/i.test(title)) return { kind: 'fragment' };
  if (/^curtain/i.test(title)) return { kind: 'curtain' };
  if (/^(appendix|superfluous|epilogue)\b/i.test(title)) return { kind: 'appendix' };
  if (/^(extra|side story|bonus|special)\b/i.test(title)) return { kind: 'extra' };
  return { kind: 'other' };
}

// Short stable hash for ids of unnumbered pieces (FNV-1a over the NFKC title).
function shortHash(s) {
  let h = 0x811c9dc5;
  for (const c of s.normalize('NFKC')) { h ^= c.codePointAt(0); h = Math.imul(h, 0x01000193) >>> 0; }
  return h.toString(36).padStart(7, '0').slice(-7);
}

export const mtlId = (info, title) => info.num != null ? `mtl--a${info.arc}-c${info.num}` : `mtl--a${info.arc}-${info.kind}-${shortHash(title)}`;
export const isMtlId = id => /^mtl--a\d+-/.test(id);

export function mtlTitle(info, enTitle) {
  const head = info.num != null ? `Chapter ${info.num}` : KIND_LABEL[info.kind] ?? 'Interlude';
  return `${head}: ${enTitle || info.sub || '…'}`;
}

// Main-story episodes (with arc info), in syosetu order.
export function storyEpisodes(episodes) {
  const out = [];
  let heading = '';
  for (const e of episodes) {
    if (e.heading) heading = e.heading;
    const info = episodeInfo(e.title, heading);
    if (info) out.push({ ...e, heading, info });
  }
  return out;
}

// Adds a machine-translation entry for every main-story episode that has no English entry, in the
// position syosetu gives it. Numbered chapters match by number. Unnumbered pieces match by kind
// within the stretch after the same numbered chapter; English pieces sitting after the last English
// numbered chapter of the arc (because later chapters are missing in English) match any Japanese
// piece from that point on. Returns {chapters, replaced}: replaced maps an MTL id to the English entry
// that now covers it, so a reading position on an old MTL chapter can move to the real translation.
// `titles` (id → English title) names chapters that have already been translated.
export function mergeMissing(chapters, episodes, titles = {}) {
  const list = chapters.map(c => ({ ...c }));
  const replaced = {};
  const story = storyEpisodes(episodes);
  const arcs = [...new Set(story.map(e => e.info.arc))];
  for (const arc of arcs) {
    const J = story.filter(e => e.info.arc === arc);
    const E = list.filter(c => c.arc === arc).map(c => ({ c, ...enInfo(c.title) }));
    const byNum = new Map();
    for (const e of E) if (e.num != null && !byNum.has(e.num)) byNum.set(e.num, e.c);
    const maxE = Math.max(0, ...byNum.keys());
    const groups = new Map(), tail = [];
    let last = 0;
    for (const e of E) {
      if (e.num != null) { last = e.num; continue; }
      if (last >= maxE) tail.push(e);
      else (groups.get(last) ?? groups.set(last, []).get(last)).push(e);
    }
    const used = new Set();
    const placed = new Map(); // episode n → TOC id
    last = 0;
    for (const j of J) {
      let hit = null;
      if (j.info.num != null) { last = j.info.num; hit = byNum.get(j.info.num) ?? null; }
      else {
        const pool = last >= maxE ? tail : groups.get(last) ?? [];
        hit = pool.find(e => !used.has(e) && e.kind === j.info.kind)?.c ?? null;
        if (hit) used.add(pool.find(e => e.c === hit));
      }
      if (hit) { placed.set(j.n, hit.id); replaced[mtlId(j.info, j.title)] = hit.id; }
    }
    // Insert the missing ones right after the nearest earlier episode of the arc that has an entry.
    J.forEach((j, k) => {
      if (placed.has(j.n)) return;
      const id = mtlId(j.info, j.title);
      const entry = {
        id, arc, phase: null, title: mtlTitle(j.info, titles[id]), url: episodeUrl(j.n), host: SYOSETU_HOST, kind: 'mtl',
        jp: { episode: j.n, title: j.title, ...(j.info.num != null ? { num: j.info.num } : { piece: j.info.kind }) },
      };
      let at = -1;
      for (let b = k - 1; b >= 0 && at === -1; b--) { const pid = placed.get(J[b].n); if (pid) at = list.findIndex(c => c.id === pid) + 1; }
      for (let f = k + 1; f < J.length && at === -1; f++) { const nid = placed.get(J[f].n); if (nid) at = list.findIndex(c => c.id === nid); }
      if (at === -1) {
        const lastOfArc = list.findLastIndex(c => c.arc <= arc);
        at = lastOfArc + 1;
      }
      list.splice(at, 0, entry);
      placed.set(j.n, id);
    });
  }
  list.forEach((c, i) => { c.order = i; });
  return { chapters: list, replaced };
}
