/* NearDesk offline shell.
   The free internet link changes when the Mac restarts. The iPhone home-screen app keeps
   pointing at the old link, so we keep a copy of the app here and serve it whenever the
   old link is dead. The app then auto-finds the Mac's new link and connects to it. */
const CACHE = 'neardesk-v3';
const FILES = ['./', 'index.html', 'config.js', 'app.js', 'style.css', 'manifest.json', 'icon.svg', 'apple-touch-icon.png', 'icon-192.png'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(FILES)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys()
    .then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});
self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin) return;
  if (url.pathname === '/ws' || url.pathname.endsWith('.apk')) return;
  // Network first (always fresh when the Mac is reachable), cached copy when it is not.
  e.respondWith(
    fetch(e.request).then(r => {
      if (!r.ok) throw new Error('dead link');
      const copy = r.clone();
      caches.open(CACHE).then(c => c.put(e.request, copy));
      return r;
    }).catch(() => caches.match(e.request, { ignoreSearch: true })
      .then(hit => hit || caches.match('index.html')))
  );
});
