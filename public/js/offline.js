// Chapters downloaded for offline reading and listening (Chapters → Download).
// The chapter text and, when this device uses cloud voices, the chapter's generated audio go into the OFFLINE cache,
// which the service worker reads from when the network is gone. The list of what's downloaded (and each chapter's
// audio plan, so the cloud player can start without asking the server) is kept in device storage.
// Chapters with no translation yet are skipped: downloading never starts a machine translation.
import * as store from './store.js';

export const OFFLINE = 'rzr-offline-v1';
let index = null;                                    // id → {at, bytes, audio: true when its audio plan is in the cache}
const load = async () => index ??= await store.load('offline', {});
export const init = load;
const save = () => store.save('offline', index);
export const has = id => !!index?.[id];
const planKey = id => new URL(`offline-plan/${encodeURIComponent(id)}`, location.href).href;   // never fetched: a cache key only
// The audio plan kept for a downloaded chapter, when it was made from the same version of the chapter.
export async function savedPlan(ch) {
  await load();
  if (!index[ch?.id]?.audio || !('caches' in self)) return null;
  const a = await (await caches.open(OFFLINE)).match(planKey(ch.id)).then(r => r?.json()).catch(() => null);
  return a && a.contentHash === ch.contentHash ? a : null;
}
export async function summary() {
  await load();
  const list = Object.values(index);
  return { count: list.length, audio: list.filter(x => x.audio).length, bytes: list.reduce((n, x) => n + (x.bytes ?? 0), 0) };
}
export async function removeAll() {
  index = {}; save();
  await self.rzrDesktop?.clearDownloads();
  if ('caches' in self) await caches.delete(OFFLINE);
}

// Downloads `ids` in order, one at a time. deps: {api, headers(), withAudio, cloud (CloudPlayer), onProgress(state)}.
// Returns {done, skipped (untranslated), failed, audioError}.
export async function download(ids, { api, headers, withAudio, cloud, onProgress, cancelled }) {
  await load();
  if (!('caches' in self)) throw new Error('This browser can’t keep chapters offline');
  navigator.storage?.persist?.().catch(() => {});   // ask the browser not to clear them when space runs low
  const cache = await caches.open(OFFLINE);
  const res = { done: 0, skipped: [], failed: [], audioError: null };
  for (let n = 0; n < ids.length; n++) {
    if (cancelled?.()) break;
    const id = ids[n], url = `${api}/chapter/${encodeURIComponent(id)}`;
    onProgress?.({ n, total: ids.length, id, stage: 'text' });
    let ch;
    try {
      const r = await fetch(url, { headers: { ...headers(), 'x-rzr-download': '1' }, cache: 'no-store' }); // the desktop program saves it to its folder
      if (r.status === 202) { res.skipped.push(id); continue; }       // not translated yet: left for you to open
      const body = await r.clone().json();
      if (!r.ok || body.error) { res.failed.push(id); continue; }
      ch = body;
      const keep = new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json; charset=utf-8' } });
      await cache.put(new URL(url, location.href).href, keep);
    } catch { res.failed.push(id); continue; }
    const entry = index[id] = { ...index[id], at: Date.now(), bytes: 0 };
    entry.bytes = JSON.stringify(ch).length;
    if (withAudio && !res.audioError) {
      try {
        const a = await cloud.download(ch, (k, parts, bytes) => { entry.bytes += bytes; onProgress?.({ n, total: ids.length, id, stage: 'audio', k, parts }); });
        await cache.put(planKey(id), new Response(JSON.stringify(a), { headers: { 'content-type': 'application/json' } }));
        entry.audio = true;
      } catch (e) { res.audioError = e.message; }
    }
    save();
    res.done++;
    onProgress?.({ n, total: ids.length, id, stage: 'saved' });
  }
  save();
  return res;
}
