// Cloudflare Pages Function: every /api/* request goes through the shared handler.
import { handleApi } from '../../shared/api.js';

export async function onRequest({ request, env }) {
  // Edge cache in front of KV: repeat requests within 5 min never reach the function logic.
  const cache = caches.default;
  const cacheable = request.method === 'GET' && !/^\/api\/(state|sync|audio)/.test(new URL(request.url).pathname) && !new URL(request.url).searchParams.has('refresh');
  const hit = cacheable && await cache.match(request);
  if (hit) return hit;
  const res = await handleApi(request, env);
  if (cacheable && res.status === 200) await cache.put(request, res.clone());
  return res;
}
