// Cloudflare Pages Function: every /api/* request goes through the shared handler.
import { handleApi } from '../../shared/api.js';

export async function onRequest(context) {
  const { request, env } = context;
  // Edge cache in front of KV: repeat requests within 5 min never reach the function logic.
  const cache = caches.default;
  const url = new URL(request.url);
  // Machine-translated chapters and speaker casting data are owner-only, so /api/chapter/mtl--… never comes from (or goes into) the shared cache.
  const cacheable = request.method === 'GET' && !/^\/api\/(state|sync|audio|mtl|speakers|desktop|chapter\/mtl--)/.test(url.pathname) && !url.searchParams.has('refresh');
  const hit = cacheable && await cache.match(request);
  if (hit) return hit;
  const res = await handleApi(request, env, { waitUntil: p => context.waitUntil(p) });
  if (cacheable && res.status === 200 && !/private|no-store/.test(res.headers.get('cache-control') ?? '')) await cache.put(request, res.clone());
  return res;
}
