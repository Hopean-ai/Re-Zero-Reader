// Fetches the TOC and one or more chapters per arc through the real handler and reports parse quality.
import { handleApi } from '../shared/api.js';
import fs from 'node:fs/promises';

const mem = new Map();
const CACHE = { get: async k => mem.get(k) ?? null, put: async (k, v) => mem.set(k, v), delete: async k => mem.delete(k) };
const ASSETS = { fetch: async req => { try { return new Response(await fs.readFile('public' + new URL(req.url).pathname)); } catch { return new Response('', { status: 404 }); } } };
const call = async p => (await handleApi(new Request('http://local' + p), { CACHE, ASSETS })).json();

const toc = await call('/api/toc');
console.log(`TOC: ${toc.count} chapters`);
const byArc = {};
for (const c of toc.chapters) (byArc[c.arc] ??= []).push(c);
for (const [a, list] of Object.entries(byArc)) {
  const kinds = [...new Set(list.map(c => c.kind))].join(',');
  console.log(`  Arc ${a}: ${list.length} entries [${kinds}]  first="${list[0].title}"  last="${list.at(-1).title}"`);
}
const picks = process.argv.slice(2).length ? process.argv.slice(2)
  : Object.values(byArc).flatMap(l => [l.find(c => c.kind !== 'pdf') ?? l[0]]).map(c => c.id);
for (const id of picks) {
  const ch = await call('/api/chapter/' + encodeURIComponent(id));
  if (ch.error) { console.log(`\n✗ ${id}: ${ch.error}`); continue; }
  const top = Object.entries(ch.stats.speakers).sort((a, b) => b[1] - a[1]).slice(0, 6).map(([k, v]) => `${k}:${v}`).join(' ');
  console.log(`\n✓ [A${ch.arc}] ${ch.title}  (${ch.kind})\n  segs=${ch.stats.segments} chars=${ch.stats.chars} labeled=${ch.stats.labeledDialogueRatio} hash=${ch.contentHash}\n  speakers: ${top}\n  prev=${ch.prevId} next=${ch.nextId}`);
  for (const s of ch.segments.slice(0, 4)) console.log(`   ${s.i} ${s.type}${s.speaker ? '(' + s.speaker + ')' : ''}: ${s.text.slice(0, 80)}`);
  console.log('   …'); for (const s of ch.segments.slice(-2)) console.log(`   ${s.i} ${s.type}${s.speaker ? '(' + s.speaker + ')' : ''}: ${s.text.slice(0, 80)}`);
}
