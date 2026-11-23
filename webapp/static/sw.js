// Service worker: lets the dashboard be installed as an app and opened offline.
//
// Network first: every request goes to the server, and the cache is used only when the
// server cannot be reached. The first version served `/` from the cache for ever, so
// after an update browsers kept the old login page, whose scripts no longer existed.
// Bumping CACHE_NAME makes `activate` delete that cache and reload open pages once.
const CACHE_NAME = 'avena-dashboard-v2';
const PRECACHE = ['/manifest.json', '/icon-192.png', '/icon-512.png', '/favicon.png'];
// Never cached: the built-in login, and the live camera and its recordings (large).
const NO_CACHE = ['/login-creds'];
const NO_CACHE_PREFIX = ['/camera'];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then((cache) => Promise.allSettled(PRECACHE.map((url) => cache.add(url))))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const names = await caches.keys();
    const stale = names.filter((name) => name !== CACHE_NAME);
    await Promise.all(stale.map((name) => caches.delete(name)));
    await self.clients.claim();
    // Pages opened under the old worker may be showing a stale page: load them again.
    if (stale.length > 0) {
      const pages = await self.clients.matchAll({ type: 'window' });
      await Promise.all(pages.map((page) => page.navigate(page.url).catch(() => {})));
    }
  })());
});

self.addEventListener('fetch', (event) => {
  const request = event.request;
  const url = new URL(request.url);
  if (request.method !== 'GET' || url.origin !== self.location.origin || NO_CACHE.includes(url.pathname) || NO_CACHE_PREFIX.some((p) => url.pathname.startsWith(p))) return;
  event.respondWith((async () => {
    try {
      const response = await fetch(request);
      // Keep a copy of good, cacheable responses for offline use.
      if (response.ok && response.type === 'basic' && !response.headers.get('cache-control')?.includes('no-store')) {
        const copy = response.clone();
        caches.open(CACHE_NAME).then((cache) => cache.put(request, copy)).catch(() => {});
      }
      return response;
    } catch (error) {
      const cached = await caches.match(request);
      if (cached) return cached;
      throw error;
    }
  })());
});
