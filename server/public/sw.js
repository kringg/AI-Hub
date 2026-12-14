// AI Hub service worker: caches only the static app shell so the PWA opens offline.
// API responses (private titles and links) are never cached.
const CACHE = 'hub-shell-v20';
const SHELL = ['/', '/index.html', '/app.css', '/app.js', '/manifest.webmanifest',
  '/img/icon-192.png', '/img/icon-32.png', '/img/apple-touch-icon.png'];

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  const url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== self.location.origin || url.pathname.startsWith('/api/')) return;
  const isShell = req.mode === 'navigate' || SHELL.includes(url.pathname);
  if (!isShell) return;
  // Network first, so deploys show up immediately; fall back to the cached shell offline.
  event.respondWith((async () => {
    try {
      const res = await fetch(req, { cache: 'no-cache' });
      if (res.ok) {
        const copy = res.clone();
        caches.open(CACHE).then((c) => c.put(req.mode === 'navigate' ? '/' : req, copy));
      }
      return res;
    } catch {
      const cached = await caches.match(req.mode === 'navigate' ? '/' : req);
      return cached || Response.error();
    }
  })());
});
