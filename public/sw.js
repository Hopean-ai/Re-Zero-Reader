// Service worker: app shell offline + previously opened chapters readable offline, and chapters downloaded for offline
// (Chapters → Download: their text and cloud voice audio, kept in OFFLINE until removed there).
const SHELL = 'rzr-shell-v21';
const DATA = 'rzr-data-v1';
const OFFLINE = 'rzr-offline-v1';
const SHELL_FILES = ['./', 'index.html', 'styles.css', 'config.js', 'manifest.webmanifest', 'js/app.js', 'js/speech.js', 'js/text.js', 'js/voices.js', 'js/store.js', 'js/sync.js', 'js/cloud.js', 'js/presets.js', 'js/mp3.js', 'casting.html', 'js/casting.js', 'js/casting-core.js', 'js/speaker-colors.js', 'js/offline.js', 'icons/icon.svg', 'icons/icon-192.png'];

self.addEventListener('install', e => { e.waitUntil(caches.open(SHELL).then(c => c.addAll(SHELL_FILES.map(f => new Request(f, { cache: 'reload' }))))); self.skipWaiting(); });
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => ![SHELL, DATA, OFFLINE].includes(k)).map(k => caches.delete(k)))));
  self.clients.claim();
});
self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin) return;
  // Cloud voice audio for a part never changes (its path names the chapter version and the voices), so a downloaded
  // copy is used even online. The ?o= owner id is left out of the match.
  if (url.pathname.startsWith('/api/audio/part/')) {
    e.respondWith(caches.open(OFFLINE).then(c => c.match(e.request, { ignoreSearch: true })).then(hit => hit || fetch(e.request)));
    return;
  }
  if (/^\/api\/(state|sync|audio)/.test(url.pathname)) return;
  if (url.pathname.startsWith('/api/')) {
    // Network first; fall back to the last copy when offline. With a copy at hand, a network that hasn't answered in
    // 6 s (a train, a weak signal) gets the copy instead, and a later answer still refreshes it.
    e.respondWith((async () => {
      const copy = async () => (await caches.match(e.request, { ignoreVary: true }))
        ?? (url.pathname.startsWith('/api/chapter/') ? (await caches.open(OFFLINE)).match(url.origin + url.pathname, { ignoreSearch: true, ignoreVary: true }) : undefined);
      const net = fetch(e.request).then(r => {
        // 200 only: a chapter that is still being machine-translated answers 202 and shouldn't be kept.
        if (r.status === 200) { const c = r.clone(); caches.open(DATA).then(d => d.put(e.request, c)); }
        return r;
      });
      const have = await copy();
      if (!have) return net.catch(async () => (await copy()) ?? Response.error());
      const slow = new Promise(res => setTimeout(() => res(have), 6000));
      return Promise.race([net.catch(() => have), slow]);
    })());
    return;
  }
  // Shell: network first so updates show up on the next launch (iPhone Home Screen apps otherwise keep
  // running old code for several launches); the cached copy is used when offline or the network is slow.
  e.respondWith((async () => {
    const hit = await caches.match(e.request);
    const net = fetch(e.request, { cache: 'no-cache' }).then(r => {
      if (r.ok) { const copy = r.clone(); caches.open(SHELL).then(c => c.put(e.request, copy)); }
      return r;
    });
    if (!hit) return net;
    const slow = new Promise(res => setTimeout(() => res(hit), 3000));
    return Promise.race([net.catch(() => hit), slow]);
  })());
});
