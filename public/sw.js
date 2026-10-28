// Service worker: app shell offline + previously opened chapters readable offline.
const SHELL = 'rzr-shell-v20';
const DATA = 'rzr-data-v1';
const SHELL_FILES = ['./', 'index.html', 'styles.css', 'config.js', 'manifest.webmanifest', 'js/app.js', 'js/speech.js', 'js/text.js', 'js/voices.js', 'js/store.js', 'js/sync.js', 'js/cloud.js', 'js/presets.js', 'js/mp3.js', 'casting.html', 'js/casting.js', 'js/casting-core.js', 'js/speaker-colors.js', 'icons/icon.svg', 'icons/icon-192.png'];

self.addEventListener('install', e => { e.waitUntil(caches.open(SHELL).then(c => c.addAll(SHELL_FILES.map(f => new Request(f, { cache: 'reload' }))))); self.skipWaiting(); });
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => ![SHELL, DATA].includes(k)).map(k => caches.delete(k)))));
  self.clients.claim();
});
self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin) return;
  if (/^\/api\/(state|sync|audio)/.test(url.pathname)) return;
  if (url.pathname.startsWith('/api/')) {
    // Network first; fall back to the last copy when offline.
    e.respondWith(fetch(e.request).then(r => {
      // 200 only: a chapter that is still being machine-translated answers 202 and shouldn't be kept.
      if (r.status === 200) { const copy = r.clone(); caches.open(DATA).then(c => c.put(e.request, copy)); }
      return r;
    }).catch(() => caches.match(e.request)));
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
