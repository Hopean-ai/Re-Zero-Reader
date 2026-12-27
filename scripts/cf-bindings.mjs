// R2 / D1 bindings backed by the Cloudflare REST API, so server code (shared/audio.js) can run from a
// command line against the live bucket and database. Auth: CLOUDFLARE_API_TOKEN (Bearer), or a proxy that
// injects it. CLOUDFLARE_ACCOUNT_ID is required. Used by scripts/pregen.mjs --local.

const ACCOUNT = process.env.CLOUDFLARE_ACCOUNT_ID;
const BASE = `https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}`;
const AUTH = { Authorization: `Bearer ${process.env.CLOUDFLARE_API_TOKEN || 'proxy-injected'}` };

async function cf(method, p, { body, headers = {}, raw = false, ok404 = false } = {}) {
  for (let a = 0; ; a++) {
    let r;
    try { r = await fetch(BASE + p, { method, headers: { ...AUTH, ...headers }, body }); } catch (e) { if (a >= 4) throw e; await new Promise(s => setTimeout(s, 1000 * 2 ** a)); continue; }
    if (ok404 && r.status === 404) return null;
    if (r.ok) return raw ? r : r.json();
    const text = await r.text();
    if (a >= 4 || (r.status < 500 && r.status !== 429)) throw new Error(`Cloudflare ${method} ${p.split('?')[0]} → ${r.status}: ${text.slice(0, 200)}`);
    await new Promise(s => setTimeout(s, 1000 * 2 ** a));
  }
}

export function r2(bucket) {
  const obj = key => `/r2/buckets/${bucket}/objects/${encodeURIComponent(key)}`;
  return {
    async get(key) {
      const r = await cf('GET', obj(key), { raw: true, ok404: true });
      if (!r) return null;
      const buf = new Uint8Array(await r.arrayBuffer());
      return { size: buf.length, body: buf, async text() { return new TextDecoder().decode(buf); }, async json() { return JSON.parse(new TextDecoder().decode(buf)); }, async arrayBuffer() { return buf.buffer; } };
    },
    async head(key) {
      const r = await cf('GET', `/r2/buckets/${bucket}/objects?prefix=${encodeURIComponent(key)}&per_page=1`);
      const o = (r.result ?? []).find(x => x.key === key);
      return o ? { key, size: o.size } : null;
    },
    async put(key, value, opts = {}) {
      const body = typeof value === 'string' ? new TextEncoder().encode(value) : value;
      await cf('PUT', obj(key), { body, headers: { 'content-type': opts.httpMetadata?.contentType ?? 'application/octet-stream' } });
    },
    async list({ prefix = '' } = {}) {
      const objects = []; let cursor;
      do {
        const r = await cf('GET', `/r2/buckets/${bucket}/objects?prefix=${encodeURIComponent(prefix)}&per_page=1000${cursor ? '&cursor=' + encodeURIComponent(cursor) : ''}`);
        objects.push(...(r.result ?? []).map(o => ({ key: o.key, size: o.size })));
        cursor = r.result_info?.is_truncated ? r.result_info.cursor : null;
      } while (cursor);
      return { objects, truncated: false };
    },
  };
}

export function d1(databaseId) {
  const query = async (sql, params) => (await cf('POST', `/d1/database/${databaseId}/query`, { body: JSON.stringify({ sql, params }), headers: { 'content-type': 'application/json' } })).result[0];
  const stmt = (sql, params = []) => ({
    bind: (...p) => stmt(sql, p),
    async run() { return query(sql, params); },
    async all() { const r = await query(sql, params); return { results: r.results ?? [] }; },
    async first() { const r = await query(sql, params); return r.results?.[0] ?? null; },
  });
  return { prepare: sql => stmt(sql) };
}
