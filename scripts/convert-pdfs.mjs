// One-time converter: Witch Cult PDF-only chapters (Arc 4 + a few Arc 3 interludes) → static JSON.
// Output: public/data/pdf/<chapterId>.json, served alongside the app (no per-request PDF parsing).
// Requires poppler's `pdftotext` (macOS: brew install poppler; Debian/Ubuntu: apt install poppler-utils).
//
//   node scripts/convert-pdfs.mjs            # convert everything listed in the TOC
//   node scripts/convert-pdfs.mjs --check    # report heading/TOC mismatches only
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { handleApi } from '../shared/api.js';
import { blocksToSegments, trimBoilerplate, contentHash, summarize } from '../shared/parse.js';

const OUT = 'public/data/pdf';
const CHECK = process.argv.includes('--check');
await fs.mkdir(OUT, { recursive: true });

const toc = await (await handleApi(new Request('http://local/api/toc'))).json();
const byPdf = new Map();
for (const c of toc.chapters.filter(c => c.kind === 'pdf')) {
  if (!byPdf.has(c.url)) byPdf.set(c.url, []);
  byPdf.get(c.url).push(c);
}

const HEADING = /^(CHAPTER\s+\d+[A-Z]?\b|INTERLUDE\b|INTERMISSION\b|FINAL CHAPTER\b|SPECIAL\b|APPENDIX\b|PROLOGUE\b|EPILOGUE\b)/;
const isHeading = l => HEADING.test(l) && l === l.toUpperCase() && l.length < 140;
const ENDS_SENTENCE = /[.!?…”」』\]―—–)~*]$/;

function pdfToParagraphs(file) {
  const raw = execFileSync('pdftotext', ['-layout', '-enc', 'UTF-8', file, '-'], { maxBuffer: 1 << 28 }).toString('utf8');
  const pages = raw.split('\f');
  // Running header = most common first non-empty line across pages.
  const firsts = {};
  for (const p of pages) { const f = p.split('\n').find(l => l.trim())?.trim(); if (f) firsts[f] = (firsts[f] ?? 0) + 1; }
  const header = Object.entries(firsts).sort((a, b) => b[1] - a[1])[0]?.[0];

  const paras = []; // {text, heading?}
  let cur = [];
  const flush = () => { if (cur.length) { paras.push({ text: cur.join(' ').replace(/\s+/g, ' ').trim() }); cur = []; } };
  for (const page of pages) {
    const lines = page.split('\n');
    let carried = cur.length > 0; // paragraph may continue across the page break
    for (let line of lines) {
      const t = line.trim();
      if (t === header) continue;
      if (/^\d{1,4}$/.test(t)) continue; // page number
      if (!t) { if (!carried) flush(); continue; }
      carried = false;
      if (isHeading(t)) { flush(); paras.push({ text: t, heading: true }); continue; }
      cur.push(t);
    }
    // At page end: keep paragraph open only if it doesn't look finished.
    if (cur.length && ENDS_SENTENCE.test(cur.at(-1))) flush();
  }
  flush();
  return paras;
}

function splitChapters(paras) {
  const chapters = [];
  let cur = null;
  for (const p of paras) {
    if (p.heading) {
      // Multi-line headings: a heading immediately following a heading continues it.
      if (cur && cur.blocks.length === 0 && !/^CHAPTER\s+\d+/.test(p.text)) { cur.heading += ' ' + p.text; continue; }
      cur = { heading: p.text, blocks: [] };
      chapters.push(cur);
    } else if (cur) {
      cur.blocks.push({ tag: 'p', text: p.text });
    }
  }
  return chapters;
}

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'wct-pdf-'));
let written = 0, problems = 0;
for (const [url, entries] of byPdf) {
  const file = path.join(tmp, path.basename(new URL(url).pathname));
  const r = await fetch(url, { headers: { 'user-agent': 'ReZeroPersonalReader/0.1' } });
  if (!r.ok) { console.log(`✗ download ${r.status} ${url}`); problems++; continue; }
  await fs.writeFile(file, Buffer.from(await r.arrayBuffer()));
  const chapters = splitChapters(pdfToParagraphs(file)).filter(c => c.blocks.length > 3);
  const flag = chapters.length === entries.length ? '✓' : '⚠';
  if (flag === '⚠') problems++;
  console.log(`${flag} ${path.basename(file)}: ${chapters.length} chapters in PDF, ${entries.length} in TOC`);
  if (flag === '⚠' || CHECK) {
    const n = Math.max(chapters.length, entries.length);
    for (let i = 0; i < n; i++) console.log(`    ${String(i + 1).padStart(3)}  TOC: ${(entries[i]?.title ?? '—').slice(0, 45).padEnd(45)}  PDF: ${chapters[i]?.heading.slice(0, 50) ?? '—'}`);
  }
  if (CHECK) continue;
  for (let i = 0; i < entries.length && i < chapters.length; i++) {
    const e = entries[i], c = chapters[i];
    const segments = blocksToSegments(trimBoilerplate(c.blocks));
    const out = { id: e.id, title: e.title, pdfHeading: c.heading, sourceUrl: url, contentHash: await contentHash(segments), stats: summarize(segments), segments };
    await fs.writeFile(path.join(OUT, `${e.id}.json`), JSON.stringify(out));
    written++;
  }
}
await fs.rm(tmp, { recursive: true, force: true });
console.log(`\n${written} chapter files written to ${OUT}; ${problems} PDF(s) need review.`);
