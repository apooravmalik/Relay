// Relay service worker. Caches only the public app shell (static UI files) so the app can open
// offline and say so. It never caches /api/*, login, redirects, non-GET requests, responses marked
// no-store or responses that set cookies, so private data and credentials are never stored.
const VERSION = 'relay-shell-v2-1';
const SHELL = ['/', '/index.html', '/tokens.css', '/styles.css', '/app.js', '/ui.js', '/icons.js', '/shell.js', '/settings.js', '/session-client.js', '/markdown.js', '/local-preview.js', '/manifest.webmanifest', '/icon-192.png'];
const SHELL_PATHS = new Set(SHELL);

self.addEventListener('install', (event) => {
  // A first install activates at once; an update waits for the page to ask (SKIP_WAITING).
  event.waitUntil((async () => {
    const cache = await caches.open(VERSION);
    await Promise.all(SHELL.map(async (path) => {
      try {
        const response = await fetch(path, { cache: 'no-cache', credentials: 'same-origin' });
        if (cacheable(response)) await cache.put(path, response);
      } catch { /* offline install is fine; the network path still works */ }
    }));
    if (!self.registration.active) await self.skipWaiting();
  })());
});
self.addEventListener('activate', (event) => event.waitUntil((async () => {
  for (const name of await caches.keys()) if (name !== VERSION && name.startsWith('relay-shell-')) await caches.delete(name);
  await self.clients.claim();
})()));
self.addEventListener('message', (event) => { if (event.data?.type === 'SKIP_WAITING') self.skipWaiting(); });

function cacheable(response) {
  return response.ok && response.type === 'basic' && !response.redirected && !response.headers.has('set-cookie')
    && !/no-store|private/i.test(response.headers.get('cache-control') || '');
}

self.addEventListener('fetch', (event) => {
  const request = event.request, url = new URL(request.url);
  if (request.method !== 'GET' || url.origin !== self.location.origin || request.headers.has('authorization')) return;
  const navigation = request.mode === 'navigate' && (url.pathname === '/' || url.pathname === '/index.html');
  if (!navigation && !SHELL_PATHS.has(url.pathname)) return; // API, login and everything else: network only
  event.respondWith((async () => {
    const key = navigation ? '/' : url.pathname;
    try {
      const response = await fetch(request);
      if (cacheable(response)) (await caches.open(VERSION)).put(key, response.clone());
      return response;
    } catch (error) {
      const cached = await caches.match(key, { cacheName: VERSION });
      if (cached) return cached;
      throw error;
    }
  })());
});
