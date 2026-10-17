// Local dev server: serves public/ and routes /api/* through the same handler as Cloudflare.
// Uses a file-backed cache in .cache/ so repeated testing doesn't re-hit the source sites.
import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { handleApi } from '../shared/api.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pub = path.join(root, 'public');
const cacheDir = path.join(root, '.cache');
await fs.mkdir(cacheDir, { recursive: true });
const fname = k => path.join(cacheDir, encodeURIComponent(k) + '.json');

const CACHE = {
  async get(k) {
    try {
      const { exp, v } = JSON.parse(await fs.readFile(fname(k), 'utf8'));
      return exp > Date.now() ? v : null;
    } catch { return null; }
  },
  async put(k, v, { expirationTtl = 3600 } = {}) {
    await fs.writeFile(fname(k), JSON.stringify({ exp: Date.now() + expirationTtl * 1000, v }));
  },
  async delete(k) { await fs.rm(fname(k), { force: true }); },
};
const ASSETS = {
  async fetch(req) {
    const p = path.join(pub, decodeURIComponent(new URL(req.url).pathname));
    try { return new Response(await fs.readFile(p)); } catch { return new Response('not found', { status: 404 }); }
  },
};
// R2-compatible subset backed by .r2/ (put/get/head/list).
const r2Dir = path.join(root, '.r2');
const rpath = k => path.join(r2Dir, ...k.split('/'));
const AUDIO = {
  async put(k, v) { await fs.mkdir(path.dirname(rpath(k)), { recursive: true }); await fs.writeFile(rpath(k), typeof v === 'string' ? v : Buffer.from(v)); },
  async get(k) {
    try { const b = await fs.readFile(rpath(k)); return { body: b, text: async () => b.toString('utf8'), arrayBuffer: async () => b.buffer.slice(b.byteOffset, b.byteOffset + b.length) }; }
    catch { return null; }
  },
  async head(k) { try { await fs.stat(rpath(k)); return { key: k }; } catch { return null; } },
  async list({ prefix }) {
    const dir = path.dirname(rpath(prefix + 'x'));
    try {
      const names = await fs.readdir(dir, { recursive: true, withFileTypes: true });
      const base = prefix.slice(0, prefix.lastIndexOf('/') + 1);
      const objects = names.filter(d => d.isFile()).map(d => ({ key: base + path.relative(dir, path.join(d.parentPath ?? d.path, d.name)).split(path.sep).join('/') }));
      return { objects: objects.filter(o => o.key.startsWith(prefix)), truncated: false };
    } catch { return { objects: [], truncated: false }; }
  },
  async delete(keys) { for (const k of [keys].flat()) await fs.rm(rpath(k), { force: true }); },
};
const ENV = { CACHE, ASSETS, AUDIO, ...Object.fromEntries(['TTS_PROVIDER', 'GOOGLE_TTS_KEY', 'OWNER_NS', 'ALLOW_OPEN_AUDIO', 'FREE_CAPS', 'CAP_MARGIN', 'BATCH_SIZE',
  'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'MTL_PROVIDER', 'MTL_MODEL', 'MTL_EFFORT', 'MTL_PART_CHARS', 'MTL_MONTHLY_USD', 'MTL_ENGINE', 'DEEPL_API_KEY', 'DEEPL_BASE_URL', 'MTL_LABELS', 'MTL_LABEL_MODEL', 'MTL_LABEL_EFFORT', 'MTL_DEEPL_OPTIONS'].filter(k => process.env[k] != null).map(k => [k, process.env[k]])) };
// Credential-proxy mode for local testing (no raw key in this process).
if (process.env.CUSTOM_CRED_TEXTTOSPEECH_GOOGLEAPIS_COM_URL) {
  ENV.TTS_BASE_URL = process.env.CUSTOM_CRED_TEXTTOSPEECH_GOOGLEAPIS_COM_URL;
  ENV.TTS_PROXY_KEY = process.env.CUSTOM_CRED_TEXTTOSPEECH_GOOGLEAPIS_COM_PROXY_AUTH_KEY;
  ENV.TTS_PROVIDER ??= 'google';
}
if (!ENV.OWNER_NS && ENV.ALLOW_OPEN_AUDIO == null) ENV.ALLOW_OPEN_AUDIO = '1'; // local dev only

// Node's fetch ignores HTTPS_PROXY; honor it when present (e.g. credential-injecting proxies).
if (process.env.HTTPS_PROXY) {
  try { const { ProxyAgent, setGlobalDispatcher } = await import('undici'); setGlobalDispatcher(new ProxyAgent(process.env.HTTPS_PROXY)); }
  catch { console.warn('HTTPS_PROXY set but undici not installed; outbound fetch goes direct'); }
}

const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.json': 'application/json', '.css': 'text/css', '.webmanifest': 'application/manifest+json', '.png': 'image/png', '.svg': 'image/svg+xml', '.mp3': 'audio/mpeg' };

const port = +(process.env.PORT ?? 8787);
http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://localhost:${port}`);
  if (url.pathname.startsWith('/api/')) {
    const chunks = []; for await (const c of req) chunks.push(c);
    const body = ['GET', 'HEAD'].includes(req.method) ? undefined : Buffer.concat(chunks);
    const r = await handleApi(new Request(url, { method: req.method, body, headers: req.headers }), ENV);
    res.writeHead(r.status, Object.fromEntries(r.headers));
    res.end(Buffer.from(await r.arrayBuffer()));
    return;
  }
  let p = path.join(pub, decodeURIComponent(url.pathname));
  if (url.pathname.endsWith('/')) p = path.join(p, 'index.html');
  try {
    const body = await fs.readFile(p);
    res.writeHead(200, { 'content-type': TYPES[path.extname(p)] ?? 'application/octet-stream', 'access-control-allow-origin': '*' });
    res.end(body);
  } catch { res.writeHead(404); res.end('not found'); }
}).listen(port, () => console.log(`dev server on http://localhost:${port}`));
