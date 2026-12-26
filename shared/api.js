// Runtime-agnostic API handler (Cloudflare Pages Functions + local Node dev server).
//
//   GET /api/toc                 ordered reading list
//   GET /api/chapter/:id         parsed chapter (segments with speakers) + prev/next
//   GET /api/health              sanity check
//   /api/speakers/…              speaker casting data (shared/speakers.js)
//
// env (all optional):
//   CACHE      KV-like store with get(key) / put(key, value, {expirationTtl})
//   ASSETS     static asset fetcher (Pages) — used for pre-converted PDF chapters
//   PARSER_VERSION  bump to invalidate cached parses after parser changes

import {
  isAllowedUrl, parsePandemoniumIndex, mergeSupplement, PANDEMONIUM_INDEX, htmlToBlocks, trimBoilerplate, blocksToSegments, reclassify, summarize, contentHash, stripTags,
} from './parse.js';
import { EXTRA_CHAPTERS } from './extra-chapters.js';
import { WCT_TOC } from './wct-toc.js';
import { mergeSideStories } from './side-stories.js';
import { mergeMissing } from './syosetu.js';
import { handleMtl, mtlChapter, loadJpIndex, mtlTitles, blobs } from './mtl.js';
import { CHOSOZO_ARCHIVE, CHOSOZO_HOST, parseChosozoArchive, mergeChosozo, chosozoHtml } from './chosozo.js';

// Witch Cult Translations closed in December 2026 (its pages now redirect to a goodbye notice). Its table of contents
// is kept in shared/wct-toc.js and its chapters are read from the pages saved in R2, never downloaded again.
const TOC_URL = 'https://witchculttranslation.com/table-of-content/';
const WCT_HOST = 'witchculttranslation.com';
// A second copy of every saved Witch Cult page, taken when the site closed; nothing writes there.
const WCT_ARCHIVE = 'archive/wct-2026-12-19/pages/';
const UA = 'ReZeroPersonalReader/0.1 (personal TTS reader; caches aggressively)';
const TOC_TTL = 6 * 3600;          // 6 hours
const CHAPTER_TTL = 7 * 24 * 3600; // 7 days (chapters are occasionally revised)
const DEFAULT_PARSER_VERSION = '7';

import { handleAudio } from './audio.js';
import { handleSpeakers } from './speakers.js';

const json = (data, status = 200, extra = {}) => new Response(JSON.stringify(data), {
  status,
  headers: {
    'content-type': 'application/json; charset=utf-8',
    'access-control-allow-origin': '*',
    'cache-control': status === 200 ? 'public, max-age=300' : 'no-store',
    ...extra,
  },
});

async function cached(env, key, ttl, producer) {
  if (env.CACHE) {
    const hit = await env.CACHE.get(key);
    if (hit) return { value: JSON.parse(hit), cache: 'hit' };
  }
  const value = await producer();
  // A producer can shorten the TTL (e.g. a TOC built while a secondary source was down).
  if (value?.cacheTtl) { ttl = value.cacheTtl; delete value.cacheTtl; }
  if (env.CACHE) await env.CACHE.put(key, JSON.stringify(value), { expirationTtl: ttl });
  return { value, cache: 'miss' };
}

async function upstream(url, accept = 'text/html', ua = UA, signal) {
  if (!isAllowedUrl(url)) throw new Error(`host not allowed: ${new URL(url).hostname}`);
  const r = await fetch(url, { headers: { 'user-agent': ua, accept }, redirect: 'follow', signal });
  if (!r.ok) throw new Error(`upstream ${r.status} for ${url}`);
  // A page sent to the site's home page is gone (how Witch Cult closed); treat it as an error, so a saved copy
  // of the page is used and kept rather than replaced.
  if (r.redirected && new URL(r.url).pathname === '/' && new URL(url).pathname !== '/') throw new Error(`upstream gone (redirected to the home page) for ${url}`);
  return r;
}

const tocKey = env => `toc:v${env.PARSER_VERSION ?? DEFAULT_PARSER_VERSION}:p9`; // p4: side stories added; p5: more side stories; p6: machine-translated side stories; p7: Chosozo; p8: saved Witch Cult TOC; p9: Twitter shorts moved to Arcs 5 and 6
// Upstream text with two retries for network errors, 5xx, and 403/429 (syosetu sometimes turns away
// requests from Cloudflare; the retries back off and identify as a regular browser).
const BROWSER_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15';
async function fetchText(url, accept) {
  let blocked = false;
  for (let k = 0; ; k++) {
    try { return await (await upstream(url, accept, blocked ? BROWSER_UA : UA)).text(); }
    catch (e) {
      blocked = /upstream (403|429)/.test(e.message);
      if (k >= 2 || /host not allowed/.test(e.message) || (/upstream 4\d\d/.test(e.message) && !blocked)) throw e;
      await new Promise(r => setTimeout(r, (blocked ? 4000 : 1500) * (k + 1)));
    }
  }
}
// The reading list's syosetu episode list: one try with a short timeout, no retries. loadJpIndex falls back
// to the last list it saved, and syosetu 403s the server, so fetchText's backoff held every TOC rebuild
// (and the chapter or TOC request waiting on it) for ~25 s.
const fetchOnce = async (url, accept) => (await upstream(url, accept, UA, AbortSignal.timeout(5000))).text();

async function getToc(env) {
  return cached(env, tocKey(env), TOC_TTL, async () => {
    let chapters = WCT_TOC.map(c => ({ ...c }));
    // Pandemonium Translations fills chapters Witch Cult doesn't list (Arc 2 ch. 20+). If it's down,
    // serve the Witch Cult list and retry soon rather than caching the gap for the full TTL.
    let cacheTtl;
    try {
      const extra = parsePandemoniumIndex(await (await upstream(PANDEMONIUM_INDEX)).text());
      chapters = mergeSupplement(chapters, extra);
    } catch { cacheTtl = 600; }
    chapters = mergeSupplement(chapters, EXTRA_CHAPTERS.map(e => ({ phase: null, host: new URL(e.url).hostname, kind: 'html', ...e })));
    // Main-story episodes of the Japanese web novel that still have no English translation become
    // machine-translation entries (kind 'mtl'). `replaced` maps such an id to the English entry that
    // covers it once a translator publishes the chapter (kept server-side; see /api/chapter).
    let replaced = {};
    try {
      ({ chapters, replaced } = mergeMissing(chapters, await loadJpIndex(env, fetchOnce), await mtlTitles(env)));
    } catch { cacheTtl = 600; }
    // Chosozo's translation of an episode stands in for our own machine translation of it (shared/chosozo.js).
    // If its archive can't be read, our own entries stay and the list is rebuilt soon.
    try {
      ({ chapters, replaced } = mergeChosozo(chapters, replaced, parseChosozoArchive(await (await upstream(CHOSOZO_ARCHIVE)).text())));
    } catch { cacheTtl = 600; }
    // Side stories go last, at the end of the arc each follows (after its machine-translated chapters).
    chapters = mergeSideStories(chapters);
    return { source: TOC_URL, generatedAt: new Date().toISOString(), count: chapters.length, chapters, replaced, ...(cacheTtl ? { cacheTtl } : {}) };
  });
}

// What a chapter is parsed from, as downloaded. Witch Cult: the post from the WordPress REST API (clean content +
// modified date), with the page as fallback. Other sites, and later parts of a multi-part post: the page.
async function download(entry, url) {
  if (entry.kind === 'wp-wct' && url === entry.url) {
    const slug = new URL(url).pathname.replace(/\/+$/, '').split('/').pop();
    try {
      const api = `https://witchculttranslation.com/wp-json/wp/v2/posts?slug=${encodeURIComponent(slug)}&_fields=id,title,content,modified,link`;
      const arr = await (await upstream(api, 'application/json')).json();
      if (Array.isArray(arr) && arr.length) {
        return { post: { content: arr[0].content.rendered, title: arr[0].title.rendered, modified: arr[0].modified } };
      }
    } catch { /* fall through to HTML */ }
  }
  return { page: await (await upstream(url)).text() };
}

// Content container per site (first match wins). Comments/sidebars live outside these.
const CONTAINERS = {
  'eminenttranslations.com': ['reader-paged-content', 'entry-content'],
  'translationchicken.com': ['post-content', 'entry-content'],
  'pandemoniumtranslations.com': ['reader-paged-content', 'reader-content'],
  'docs.google.com': ['doc-content'],
  default: ['entry-content', 'post-content'],
};

// Return the inner HTML of the first <div> whose class list contains `cls`, matching nested divs.
export function extractDiv(html, cls) {
  const open = new RegExp(`<div\\b[^>]*class="[^"]*\\b${cls}\\b[^"]*"[^>]*>`, 'i');
  const m = open.exec(html);
  if (!m) return null;
  const re = /<div\b[^>]*>|<\/div>/gi;
  re.lastIndex = m.index + m[0].length;
  let depth = 1, t;
  while ((t = re.exec(html))) {
    depth += t[0][1] === '/' ? -1 : 1;
    if (depth === 0) return html.slice(m.index + m[0].length, t.index);
  }
  return html.slice(m.index + m[0].length);
}

// {html, title, modified} of a download: a WordPress post as is, a page's chapter text found by its site's container.
function sourceContent(entry, { url, post, page }) {
  if (post) return { html: post.content, title: stripTags(post.title), modified: post.modified };
  let content = null;
  if (entry.host === CHOSOZO_HOST) content = chosozoHtml(page);
  // Google Sites has no content wrapper: the story starts at the page's <h2> title, after the site nav.
  else if (entry.host === 'sites.google.com') { const at = page.indexOf('<h2'); content = at === -1 ? null : page.slice(at); }
  for (const cls of content ? [] : CONTAINERS[entry.host] ?? CONTAINERS.default) {
    content = extractDiv(page, cls);
    if (content) break;
  }
  if (!content) throw new Error(`could not find chapter text on ${url}`);
  // Strip share buttons / related-post widgets that some themes nest inside the content div.
  content = content.replace(/<div\b[^>]*class="[^"]*(sharedaddy|jp-relatedposts|wpcnt|wordads|sd-sharing)[\s\S]*$/i, '');
  const t = page.match(/<h1[^>]*class="[^"]*(?:entry|post)-title[^"]*"[^>]*>([\s\S]*?)<\/h1>/i) || page.match(/<title>([\s\S]*?)<\/title>/i);
  const mod = page.match(/property="article:modified_time" content="([^"]+)"/);
  return { html: content, title: t ? stripTags(t[1]).replace(/\s+[|–-]\s+[^|–-]+$/, '') : null, modified: mod ? mod[1] : null };
}

// Curated chapters (extra-chapters.js): the title line uses the translator's wording (so it doesn't match
// the TOC title), Moonblue puts "(T/N: …)" notes inline, remonwater puts the speaker inside the
// dialogue brackets, and Sites pages end with a "Previous Contents
// Next" nav row. Applied only to these so existing chapters' content hashes (and audio) don't change.
const CURATED_IDS = new Set(EXTRA_CHAPTERS.map(e => e.id));
// remonwater wraps the speaker inside the brackets ("[Rem: …]"); move it out to the "Rem: […]" form.
// Tolerates a missing "]" and, for names already seen with a colon, a missing ":" ("[Rem When …]").
const INNER_LABEL = /^\[([^:：\[\]\n]{1,25}?)\s*[:：]\s*([^\]]*)\]?$/;
function moveBracketedSpeaker(t, known) {
  const m = t.match(INNER_LABEL);
  if (m) return `${m[1]}: [${m[2]}]`;
  const n = t.match(/^\[(\S+)\s+([^\]]+)\]?$/);
  return n && known.has(n[1]) ? `${n[1]}: [${n[2]}]` : t;
}

function trimCuratedChapter(blocks) {
  blocks = blocks
    .map(b => ({ ...b, text: b.text.replace(/\s*\(T\/N:[^)]*\)/gi, '').trim() }))
    .filter(b => b.text && !/https?:\/\//.test(b.text) && !/^\(?(T\/N|TL ?note|TL)\s*[:：]/i.test(b.text));
  const known = new Set(blocks.flatMap(b => b.text.split('\n')).map(t => t.match(INNER_LABEL)?.[1]).filter(Boolean));
  blocks = blocks.map(b => ({ ...b, text: b.text.split('\n').map(t => moveBracketedSpeaker(t, known)).join('\n') }));
  if (blocks.length && blocks[0].text.length < 150 && /^(arc\s+3\s+)?(chapter\s+\d+|interlude)\b/i.test(blocks[0].text)) blocks.shift();
  const nav = /^(previous|contents|next|table of contents)(\s+(previous|contents|next))*$/i;
  while (blocks.length && nav.test(blocks.at(-1).text.trim())) blocks.pop();
  return blocks;
}

// Downloaded pages are kept in R2 (blobs) apart from their parse, so a PARSER_VERSION bump re-parses them instead of
// downloading every chapter again. A kept page is current for CHAPTER_TTL, like the parse it feeds; an older one is
// downloaded again, or used anyway if the site can't be reached. Only pages that parse are kept.
const pageKey = (id, part) => `pages/${id}${part ? `.p${part}` : ''}.json`;

// Exported for scripts/parse-check.mjs, which re-parses every chapter offline to see what a parser change changes.
export async function buildChapter(entry, env, origin, { fresh = false, waitUntil } = {}) {
  let segments, title = entry.title, modified = null, fetchedAt = new Date().toISOString(), cacheTtl;
  if (entry.kind === 'pdf') {
    // Pre-converted once by scripts/convert-pdfs.mjs and served as static JSON.
    const path = `/data/pdf/${entry.id}.json`;
    const r = env.ASSETS ? await env.ASSETS.fetch(new Request(origin + path)) : await fetch(origin + path);
    if (!r.ok) throw Object.assign(new Error(`PDF chapter not converted yet: ${entry.id}`), { status: 501 });
    const pre = await r.json();
    // Classified when converted; brought up to the current parser's rules here (Arc 4's "Name: <text>" lines).
    segments = reclassify(pre.segments); title = pre.title ?? title;
  } else {
    let store = null;
    try { store = blobs(env); } catch { /* nowhere to keep pages: always download */ }
    const used = [], downloaded = [];
    const source = async (part, url) => {
      const key = pageKey(entry.id, part);
      // Witch Cult is closed: its pages come only from what was saved (the archive copy if the page itself is missing).
      if (new URL(url).hostname.replace(/^www\./, '') === WCT_HOST) {
        if (!store) throw Object.assign(new Error(`Witch Cult has closed and no saved copy is reachable: ${url}`), { status: 503 });
        const kept = await store.get(key).catch(() => null) ?? await store.get(WCT_ARCHIVE + key.slice('pages/'.length)).catch(() => null);
        if (!kept) throw Object.assign(new Error(`Witch Cult has closed and this page was never saved: ${url}`), { status: 410 });
        used.push(kept);
        return kept;
      }
      const kept = store && !fresh ? await store.get(key).catch(() => null) : null;
      const same = kept?.url === url;
      let src = same && Date.now() - Date.parse(kept.fetchedAt) < CHAPTER_TTL * 1000 ? kept : null;
      if (!src) {
        try { src = { url, fetchedAt: new Date().toISOString(), ...(await download(entry, url)) }; downloaded.push([key, src]); }
        catch (e) { if (!same) throw e; src = kept; }
      }
      used.push(src);
      return src;
    };
    const got = sourceContent(entry, await source(0, entry.url));
    // WCT post titles are clean ("Arc 10, Chapter 1 – “Friends”"); other sites often aren't, so keep the TOC title.
    if (entry.kind === 'wp-wct' && got.title) title = got.title;
    modified = got.modified;
    // Chosozo pages hold only the story (no translator header): a first scene that mentions "support" stays.
    let blocks = trimBoilerplate(htmlToBlocks(got.html), { header: entry.host !== CHOSOZO_HOST });
    // Side stories on remonwater / Google Docs need the same tidying (bracketed speakers, inline notes).
    if (CURATED_IDS.has(entry.id) || (entry.side && /remonwater|docs\.google/.test(entry.host))) blocks = trimCuratedChapter(blocks);
    if (entry.side) {
      // Translator's preamble before `startAt`, and numbered footnotes ("1. [Nii Nii is …]") at the end.
      const at = entry.startAt ? blocks.slice(0, 20).findIndex(b => b.text.includes(entry.startAt)) : -1;
      if (at > 0) blocks = blocks.slice(at);
      while (blocks.length && /^\d+\.\s*\[/.test(blocks.at(-1).text.trim())) blocks.pop();
    }
    segments = blocksToSegments(blocks, { title: entry.title });
    // Multi-part posts (TranslationChicken): follow "Next Part N/M: <url>" and stitch parts together.
    for (let part = 0; part < 6; part++) {
      const last = segments.at(-1);
      const nm = last?.type === 'narration' && last.text.match(/^next part[^:]*:\s*(https?:\/\/\S+)/i);
      if (!nm) break;
      segments.pop();
      const more = sourceContent(entry, await source(part + 1, nm[1]));
      segments.push({ type: 'break', text: '' }, ...blocksToSegments(trimBoilerplate(htmlToBlocks(more.html))));
    }
    segments = segments.map((x, i) => ({ ...x, i }));
    // The parse lasts as long as its oldest page stays current (an hour when that page is past it).
    fetchedAt = used[0].fetchedAt;
    const oldest = Math.min(...used.map(s => Date.parse(s.fetchedAt)));
    cacheTtl = Math.max(3600, Math.round(CHAPTER_TTL - (Date.now() - oldest) / 1000));
    if (store && downloaded.length) {
      const save = Promise.all(downloaded.map(([k, v]) => store.put(k, v))).catch(() => {});
      if (waitUntil) waitUntil(save); else await save;
    }
  }
  return {
    id: entry.id, order: entry.order, arc: entry.arc, title, tocTitle: entry.title,
    sourceUrl: entry.url, host: entry.host, kind: entry.kind,
    ...(entry.side ? { side: true } : {}),
    sourceModified: modified, fetchedAt,
    contentHash: await contentHash(segments),
    stats: summarize(segments),
    segments,
    ...(cacheTtl ? { cacheTtl } : {}),
  };
}

// ---------- cross-device sync (Phase 4) ----------
// A personal sync code (shared between your devices) is hashed into a namespace; the code itself
// is never stored. Each field (progress, rules, prefs, cloud, casting) is last-write-wins on its updatedAt.
// `casting` is the speaker casting page's progress (public/js/casting.js): order, skipped and re-examined names.
const SYNC_FIELDS = ['progress', 'rules', 'prefs', 'cloud', 'casting'];
const MAX_FIELD = 128 * 1024;

async function syncNamespace(code) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode('rzr-sync:' + code));
  return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('').slice(0, 32);
}

// Storage: Cloudflare D1 when bound (100k writes/day free), otherwise any KV-like store.
let d1Ready = false;
function syncStore(env) {
  if (env.DB) {
    const db = env.DB;
    const init = async () => {
      if (d1Ready) return;
      await db.prepare('CREATE TABLE IF NOT EXISTS sync (ns TEXT NOT NULL, field TEXT NOT NULL, value TEXT NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY (ns, field))').run();
      d1Ready = true;
    };
    return {
      async read(ns) {
        await init();
        const { results } = await db.prepare('SELECT field, value, updated_at FROM sync WHERE ns = ?').bind(ns).all();
        return Object.fromEntries(results.map(r => [r.field, { value: JSON.parse(r.value), updatedAt: r.updated_at }]));
      },
      async write(ns, fields) {
        await init();
        const stmt = db.prepare(`INSERT INTO sync (ns, field, value, updated_at) VALUES (?, ?, ?, ?)
          ON CONFLICT (ns, field) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
          WHERE excluded.updated_at > sync.updated_at`);
        await db.batch(Object.entries(fields).map(([f, x]) => stmt.bind(ns, f, JSON.stringify(x.value), x.updatedAt)));
      },
    };
  }
  const kv = env.STATE ?? env.CACHE;
  if (!kv) return null;
  return {
    async read(ns) { const raw = await kv.get('sync:' + ns); return raw ? JSON.parse(raw) : {}; },
    async write(ns, fields) {
      const cur = await this.read(ns);
      for (const [f, x] of Object.entries(fields)) if (!cur[f] || x.updatedAt > cur[f].updatedAt) cur[f] = x;
      await kv.put('sync:' + ns, JSON.stringify(cur), { expirationTtl: 400 * 24 * 3600 });
    },
  };
}

async function handleSync(request, env) {
  const code = (request.headers.get('x-sync-code') ?? '').trim().toUpperCase();
  if (!/^[A-Z0-9-]{12,64}$/.test(code)) return json({ error: 'missing or invalid sync code' }, 401);
  const store = syncStore(env);
  if (!store) return json({ error: 'sync storage not configured' }, 501);
  const ns = await syncNamespace(code);
  if (request.method === 'PUT') {
    const body = await request.text();
    if (body.length > SYNC_FIELDS.length * MAX_FIELD) return json({ error: 'too large' }, 413);
    const { fields = {} } = JSON.parse(body);
    const clean = {};
    for (const f of SYNC_FIELDS) {
      const x = fields[f];
      if (!x || typeof x.updatedAt !== 'number') continue;
      if (JSON.stringify(x.value).length > MAX_FIELD) return json({ error: `${f} too large` }, 413);
      clean[f] = { value: x.value, updatedAt: Math.min(x.updatedAt, Date.now() + 60_000) };
    }
    if (Object.keys(clean).length) await store.write(ns, clean);
  }
  return json({ fields: await store.read(ns), serverTime: Date.now() }, 200, { 'cache-control': 'no-store' });
}

async function loadChapter(id, env, origin, { fresh = false, waitUntil } = {}) {
  const { value: toc } = await getToc(env);
  const idx = toc.chapters.findIndex(c => c.id === id);
  if (idx === -1) throw Object.assign(new Error(`unknown chapter id: ${id}`), { status: 404 });
  if (toc.chapters[idx].kind === 'mtl') {
    const value = await blobs(env).get(`mtl/${id}/chapter.json`);
    if (!value) throw Object.assign(new Error(`chapter ${id} has not been translated yet`), { status: 409 });
    return { value, cache: 'stored', toc, idx };
  }
  const v = env.PARSER_VERSION ?? DEFAULT_PARSER_VERSION;
  const key = `ch:v${v}:${id}`;
  if (fresh && env.CACHE?.delete) await env.CACHE.delete(key);
  const { value, cache } = await cached(env, key, CHAPTER_TTL, () => buildChapter(toc.chapters[idx], env, origin, { fresh, waitUntil }));
  return { value, cache, toc, idx };
}

// `waitUntil` (Pages) lets work finish after the response, such as keeping a downloaded page.
export async function handleApi(request, env = {}, { waitUntil } = {}) {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, '');
  if (request.method === 'OPTIONS') return new Response(null, { headers: { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET, PUT, POST', 'access-control-allow-headers': 'content-type, x-sync-code' } });
  try {
    if (path === '/api/health') return json({ ok: true, time: new Date().toISOString() });
    if (path === '/api/sync') return await handleSync(request, env);

    // Small key/value store for settings + reading position. Used by the preview build now;
    // Phase 4 turns this into cross-device sync (keys namespaced by a personal sync key).
    const st = path.match(/^\/api\/state\/([\w.:-]{1,80})$/);
    if (st) {
      const store = env.STATE ?? env.CACHE;
      if (!store) return json({ error: 'no state store configured' }, 501);
      const key = 'state:' + st[1];
      if (request.method === 'PUT') {
        const body = await request.text();
        if (body.length > 256 * 1024) return json({ error: 'too large' }, 413);
        const { value } = JSON.parse(body);
        await store.put(key, JSON.stringify(value), { expirationTtl: 400 * 24 * 3600 });
        return json({ ok: true });
      }
      const raw = await store.get(key);
      return json({ value: raw ? JSON.parse(raw) : null }, 200, { 'cache-control': 'no-store' });
    }

    if (path === '/api/toc') {
      const { value: { replaced, ...value }, cache } = await getToc(env);
      return json(value, 200, { 'x-cache': cache });
    }

    if (path.startsWith('/api/audio/')) {
      return await handleAudio(request, env, url, { cached, loadChapter: async id => (await loadChapter(id, env, url.origin, { waitUntil })).value });
    }

    if (path.startsWith('/api/speakers/')) return await handleSpeakers(request, env, url);

    // Desktop program updates (desktop/main.js, electron-updater): latest.yml + installer, put in R2 desktop/ by .github/workflows/desktop.yml.
    const dm = path.match(/^\/api\/desktop\/([\w.-]+)$/);
    if (dm && (request.method === 'GET' || request.method === 'HEAD')) {
      const obj = await env.AUDIO?.get('desktop/' + dm[1]);
      if (!obj) return json({ error: 'Not found' }, 404);
      const type = dm[1].endsWith('.yml') ? 'text/yaml; charset=utf-8' : 'application/octet-stream';
      return new Response(request.method === 'HEAD' ? null : obj.body, { headers: { 'content-type': type, 'content-length': String(obj.size), 'cache-control': 'no-store' } });
    }

    if (path.startsWith('/api/mtl/')) {
      return await handleMtl(request, env, url, {
        getToc: () => getToc(env),
        loadChapter: async id => (await loadChapter(id, env, url.origin, { waitUntil })).value,
        fetchText,
        onDone: async () => { await env.CACHE?.delete?.(tocKey(env)); }, // the TOC picks up the English title
      });
    }

    const m = path.match(/^\/api\/chapter\/(.+)$/);
    if (m) {
      const id = decodeURIComponent(m[1]);
      const { value: toc } = await getToc(env);
      const at = toc.chapters.findIndex(c => c.id === id);
      // A machine-translated chapter that a translator has since published: point the reader at it.
      if (at === -1 && toc.replaced?.[id]) return json({ error: 'This chapter now has an English translation.', replacedBy: toc.replaced[id] }, 404);
      if (toc.chapters[at]?.kind === 'mtl') {
        return await mtlChapter(request, env, toc.chapters[at], { prevId: toc.chapters[at - 1]?.id ?? null, nextId: toc.chapters[at + 1]?.id ?? null });
      }
      const { value, cache, toc: t2, idx } = await loadChapter(id, env, url.origin, { fresh: url.searchParams.get('refresh') === '1', waitUntil });
      return json({
        ...value,
        prevId: t2.chapters[idx - 1]?.id ?? null,
        nextId: t2.chapters[idx + 1]?.id ?? null,
      }, 200, { 'x-cache': cache });
    }
    return json({ error: 'not found' }, 404);
  } catch (e) {
    return json({ error: String(e.message ?? e) }, e.status ?? 502);
  }
}
