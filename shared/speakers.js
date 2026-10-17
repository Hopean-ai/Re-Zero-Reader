// Speaker casting data for public/casting.html, pre-gathered by scripts/speakers.mjs and kept in R2 (env.AUDIO)
// next to the generated audio. Owner-only, like generated audio and machine translation (cloudAccess): the line
// shards hold a few lines of every speaker.
//
//   GET /api/speakers/index                    every speaker label: lines and characters per chapter, plus the
//                                              chapter list (ETag, so an unchanged index costs a 304)
//   GET /api/speakers/lines?v=<v>&ids=3,17,…   a few lines each for up to MAX_IDS speakers (ids are positions in
//                                              index version v; 409 when v is no longer stored)
//   PUT /api/speakers/data/<v>/<file>          upload from scripts/speakers.mjs: lines/<k>.json, then index.json,
//                                              which switches readers to v and removes older versions
//
// Storage: speakers/index.json (current index), speakers/<v>/lines/<k>.json (shard k = ids k*shard … k*shard+shard-1).

import { cloudAccess } from './audio.js';

const MAX_IDS = 60;
const MAX_UPLOAD = 4 * 1024 * 1024;
const json = (data, status = 200, extra = {}) => new Response(JSON.stringify(data), {
  status, headers: { 'content-type': 'application/json; charset=utf-8', 'access-control-allow-origin': '*', 'cache-control': 'no-store', ...extra },
});

export async function handleSpeakers(request, env, url) {
  const path = url.pathname.replace(/\/+$/, '');
  const a = await cloudAccess(request, env, url);
  if (!a.ok) return json({ error: a.why === 'locked' ? 'Cloud voices are locked. Set OWNER_NS (see Settings → Cloud voices → owner id).' : 'This sync code has no access to cloud voices.' }, 403);
  const r2 = env.AUDIO;
  if (!r2) return json({ error: 'Storage (R2 binding AUDIO) is not configured.' }, 501);

  if (path === '/api/speakers/index' && request.method === 'GET') {
    const inm = request.headers.get('if-none-match');
    const obj = await r2.get('speakers/index.json', inm ? { onlyIf: { etagDoesNotMatch: inm.replace(/^W\/|"/g, '') } } : undefined);
    if (!obj) return json({ error: 'The speaker list has not been gathered yet: run node scripts/speakers.mjs.' }, 404);
    const etag = obj.httpEtag;
    if (!('body' in obj) || (etag && inm === etag)) return new Response(null, { status: 304, headers: { etag, 'cache-control': 'private, no-cache' } });
    return new Response(obj.body, { headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'private, no-cache', ...(etag ? { etag } : {}) } });
  }

  if (path === '/api/speakers/lines' && request.method === 'GET') {
    const v = url.searchParams.get('v') ?? '', shard = +(url.searchParams.get('shard') ?? 40);
    const ids = [...new Set((url.searchParams.get('ids') ?? '').split(',').filter(x => /^\d{1,5}$/.test(x)).map(Number))].slice(0, MAX_IDS);
    if (!/^[0-9a-f]{6,16}$/.test(v) || !ids.length || !(shard >= 1 && shard <= 1000)) return json({ error: 'send v, shard and ids' }, 400);
    const byShard = new Map();
    for (const id of ids) { const k = Math.floor(id / shard); if (!byShard.has(k)) byShard.set(k, []); byShard.get(k).push(id); }
    const lines = {};
    for (const [k, list] of byShard) {
      const obj = await r2.get(`speakers/${v}/lines/${k}.json`);
      if (!obj) return json({ error: 'stale', v }, 409);
      const data = JSON.parse(await obj.text());
      for (const id of list) lines[id] = data[id - k * shard] ?? [];
    }
    return json({ v, lines }, 200, { 'cache-control': 'private, max-age=31536000, immutable' });
  }

  const up = path.match(/^\/api\/speakers\/data\/([0-9a-f]{6,16})\/(index\.json|lines\/\d{1,4}\.json)$/);
  if (up && request.method === 'PUT') {
    const [, v, file] = up;
    const body = await request.text();
    if (body.length > MAX_UPLOAD) return json({ error: 'too large' }, 413);
    let data;
    try { data = JSON.parse(body); } catch { return json({ error: 'not JSON' }, 400); }
    const meta = { httpMetadata: { contentType: 'application/json; charset=utf-8' } };
    if (file !== 'index.json') { await r2.put(`speakers/${v}/${file}`, body, meta); return json({ ok: true }); }
    if (data.v !== v || !Array.isArray(data.speakers)) return json({ error: 'index does not match its version' }, 400);
    const shards = Math.ceil(data.speakers.length / (data.shard || 40));
    for (let k = 0; k < shards; k++) if (!await r2.head(`speakers/${v}/lines/${k}.json`)) return json({ error: `upload lines/${k}.json first` }, 409);
    await r2.put('speakers/index.json', body, meta);
    // Only the current version is kept; a page still holding an older index gets 409 for lines and reloads it.
    const old = [];
    let cursor;
    do {
      const page = await r2.list({ prefix: 'speakers/', cursor });
      for (const o of page.objects) if (o.key !== 'speakers/index.json' && !o.key.startsWith(`speakers/${v}/`)) old.push(o.key);
      cursor = page.truncated ? page.cursor : undefined;
    } while (cursor);
    for (let k = 0; k < old.length; k += 1000) await r2.delete(old.slice(k, k + 1000));
    return json({ ok: true, removed: old.length });
  }

  return json({ error: 'not found' }, 404);
}
