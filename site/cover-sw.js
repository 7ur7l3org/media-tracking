/* site/cover-sw.js
 * Lightweight, read-only browser-side Service Worker that caches Wikimedia cover images
 * in local CacheStorage (Cache-First, 7-day SWR).
 *
 * Why: upload.wikimedia.org & thumb.wikimedia.org omit Cache-Control headers, so recently
 * uploaded posters (where CDN Age > 10% of Last-Modified age) arrive "stale on arrival"
 * per RFC 9111 and force a network 304 revalidation round-trip on every single page load.
 *
 * Scope: ONLY intercepts GET requests to Wikimedia image hosts. Every other request
 * (HTML, JS, CSS, /api/*, Wisp, Wikidata, SPARQL, etc.) is completely untouched.
 * Runs 100% locally in the user's browser — our servers never proxy or touch any pixels.
 */

const CACHE_NAME = 'ueue-cover-cache-v1';
const TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
const COVER_HOSTS = new Set([
  'upload.wikimedia.org',
  'thumb.wikimedia.org',
  'commons.wikimedia.org',
  'live.metahub.space',
  'shared.fastly.steamstatic.com',
  'coverartarchive.org',
  'covers.openlibrary.org',
  'static.tvmaze.com',
  'artworks.thetvdb.com',
]);

self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('message', (event) => {
  if (event.data?.type === 'SKIP_WAITING') {
    self.skipWaiting();
  }
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const names = await caches.keys();
    await Promise.all(
      names
        .filter((n) => n.startsWith('ueue-cover-cache-') && n !== CACHE_NAME)
        .map((n) => caches.delete(n))
    );
    await self.clients.claim();
  })());
});

async function fetchAndStore(req, cache) {
  try {
    // Use CORS mode (Wikimedia sends Access-Control-Allow-Origin: *) so Chrome stores
    // the exact ~30 KB image size instead of ~7 MB opaque-response padding, AND so we
    // can inspect res.ok and never cache 429/5xx errors.
    const corsReq = new Request(req.url, { mode: 'cors', credentials: 'omit' });
    const res = await fetch(corsReq);
    if (!res.ok) return res;
    const headers = new Headers(res.headers);
    headers.set('Cache-Control', 'public, max-age=604800');
    headers.set('X-Ueue-Cached-At', String(Date.now()));
    const buf = await res.arrayBuffer();
    const wrapped = new Response(buf, {
      status: res.status,
      statusText: res.statusText,
      headers,
    });
    try {
      await cache.put(req.url, wrapped.clone());
    } catch {}
    return wrapped;
  } catch {
    // Fallback to browser's native fetch if a redirect ever lacks CORS headers
    return fetch(req);
  }
}

async function handleCoverRequest(req, event) {
  const cache = await caches.open(CACHE_NAME);
  const cached = await cache.match(req.url);
  if (cached) {
    const cachedAt = Number(cached.headers.get('X-Ueue-Cached-At') || 0);
    if (cachedAt && (Date.now() - cachedAt) >= TTL_MS) {
      event.waitUntil(fetchAndStore(req, cache).catch(() => {}));
    }
    return cached;
  }
  return fetchAndStore(req, cache);
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  let url;
  try {
    url = new URL(req.url);
  } catch {
    return;
  }
  if (!COVER_HOSTS.has(url.hostname)) return;
  event.respondWith(handleCoverRequest(req, event));
});
