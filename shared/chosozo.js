// Chosozo (chosozo.com): an AI translation of the Japanese web novel, posted soon after each episode, with WCT-style
// speaker labels. It covers Arc 10 past Witch Cult's latest chapter, so its chapters stand in for our own machine
// translation of the same episodes (kind 'mtl' entries from shared/syosetu.js), plus a few side stories
// (shared/side-stories.js). Chosozo retires a chapter once a human translation exists; so does the reading list
// (mergeMissing no longer adds the episode, so there is nothing to stand in for).
//
// Its terms ask not to scrape in bulk: the archive page is read with the reading list (every few hours) and a chapter
// page only when that chapter is opened, then kept like any other downloaded page (shared/api.js).

import { decodeEntities, stripTags } from './parse.js';

export const CHOSOZO_ARCHIVE = 'https://chosozo.com/archive';
export const CHOSOZO_HOST = 'chosozo.com';
export const chapterUrl = slug => `https://chosozo.com/chapter/${slug}`;
// The id a Chosozo chapter takes in place of a machine-translation entry: mtl--a10-c41 → chosozo--a10-c41.
export const chosozoId = mtlId => `chosozo--${mtlId.replace(/^mtl--/, '')}`;

// The archive is a Next.js page: its chapter list is the `initialChapters` array inside the page's flight data
// (self.__next_f.push([1,"…"]) string chunks). Returns [{arc, num, interlude, title, slug, url, human}] for the
// main story; `human` is set when Chosozo links a human translation instead.
export function parseChosozoArchive(html) {
  let flight = '';
  for (const m of html.matchAll(/self\.__next_f\.push\(\[1,("(?:[^"\\]|\\.)*")\]\)/g)) {
    try { flight += JSON.parse(m[1]); } catch { /* not a string chunk */ }
  }
  const at = flight.indexOf('"initialChapters":');
  if (at === -1) throw new Error('Chosozo archive: chapter list not found');
  const start = flight.indexOf('[', at);
  let depth = 0, end = start, inStr = false;
  for (let k = start; k < flight.length; k++) {
    const ch = flight[k];
    if (inStr) { if (ch === '\\') k++; else if (ch === '"') inStr = false; continue; }
    if (ch === '"') inStr = true;
    else if (ch === '[' || ch === '{') depth++;
    else if ((ch === ']' || ch === '}') && --depth === 0) { end = k + 1; break; }
  }
  const list = JSON.parse(flight.slice(start, end));
  return list
    .filter(c => c.chapter_type === 'main' && c.arc_number && c.chapter_number != null && c.slug)
    .map(c => ({
      arc: c.arc_number,
      num: Math.floor(c.chapter_number),
      interlude: c.chapter_subtype === 'interlude' || !Number.isInteger(c.chapter_number),
      title: String(c.title ?? '').trim(),
      slug: c.slug,
      url: chapterUrl(c.slug),
      human: c.wct_url ?? null,
    }))
    .sort((a, b) => a.arc - b.arc || a.num - b.num || a.interlude - b.interlude);
}

// Swaps each machine-translation entry of the main story for the Chosozo chapter of the same episode: numbered
// chapters by arc and number, interludes by the numbered chapter they follow. `replaced` (MTL id → the entry that
// now covers it) gains mtl id → chosozo id, so a reading position on our own translation moves over, and keeps
// pointing a chosozo id at the human translation once one replaces it.
export function mergeChosozo(chapters, replaced, archive) {
  const list = chapters.map(c => ({ ...c }));
  const out = { ...replaced };
  for (const [from, to] of Object.entries(replaced)) if (from.startsWith('mtl--')) out[chosozoId(from)] = to;
  const lastNum = new Map(); // arc → number of the latest numbered chapter seen
  list.forEach((c, k) => {
    if (c.side) return;
    const num = c.kind === 'mtl' ? c.jp?.num : Number(c.title.match(/^Chapter (\d+)\b/)?.[1] ?? NaN);
    if (Number.isFinite(num)) lastNum.set(c.arc, num);
    if (c.kind !== 'mtl') return;
    const interlude = c.jp?.piece === 'interlude';
    const hit = archive.find(a => !a.human && a.arc === c.arc && (interlude ? a.interlude && a.num === lastNum.get(c.arc) : !a.interlude && a.num === c.jp?.num));
    if (!hit) return;
    const id = chosozoId(c.id);
    list[k] = {
      id, arc: c.arc, phase: null, order: c.order, url: hit.url, host: CHOSOZO_HOST, kind: 'html',
      title: `${interlude ? 'Interlude' : `Chapter ${c.jp.num}`}: ${hit.title || c.title.replace(/^[^:]*:\s*/, '')}`,
    };
    out[c.id] = id;
  });
  return { chapters: list, replaced: out };
}

// A chapter page → simple HTML of <p> blocks the shared parser reads: "Name: "…"" for labeled lines (Chosozo's
// "— :" marks speech with no name: the line is left as plain speech), "Chapter 1: Title" for a book's part headings,
// "※ ※ ※" for its scene breaks and numbered sections. Returns null when the page has no chapter text.
export function chosozoHtml(page) {
  const at = page.indexOf('id="para-list"');
  if (at === -1) return null;
  const endAt = page.indexOf('class="report-row"', at);
  const body = page.slice(at, endAt === -1 ? undefined : endAt);
  const out = [];
  let partLabel = null, lastWasPart = false;
  const re = /<h2\b[^>]*class="(part-label|section-num)"[^>]*>([\s\S]*?)<\/h2>|<h3\b[^>]*class="part-title"[^>]*>([\s\S]*?)<\/h3>|<div class="scene-break"|<p\b[^>]*class="para-text"[^>]*>([\s\S]*?)<\/p>/g;
  const p = text => `<p>${text.replace(/&/g, '&amp;').replace(/</g, '&lt;')}</p>`;
  for (const m of body.matchAll(re)) {
    if (m[1] === 'part-label') { partLabel = stripTags(m[2]); out.push(p('※ ※ ※'), p(partLabel)); lastWasPart = true; continue; }
    if (m[3] != null) {
      const title = stripTags(m[3]);
      if (partLabel && out.at(-1) === p(partLabel)) out[out.length - 1] = p(`${partLabel}: ${title}`); else out.push(p(title));
      lastWasPart = true; continue;
    }
    if (m[1] === 'section-num') { if (!lastWasPart) out.push(p('※ ※ ※')); continue; }
    lastWasPart = false;
    if (m[4] == null) { out.push(p('※ ※ ※')); continue; }
    const sp = m[4].match(/^\s*<span class="chapter-speaker"[^>]*>([\s\S]*?)<\/span>([\s\S]*)$/);
    const text = stripTags(sp ? sp[2] : m[4]);
    if (!text) continue;
    const name = sp ? decodeEntities(sp[1].replace(/<!--[\s\S]*?-->/g, '')).trim().replace(/\s*[:：]$/, '').trim() : '';
    out.push(p(name && !/^[—―-]+$/.test(name) ? `${name}: ${text}` : text));
  }
  return out.join('\n');
}
