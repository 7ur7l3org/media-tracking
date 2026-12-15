// functions/api/yew/magic.js
// Cloudflare Pages Function: Edge SWR cache for public Magic URL/ID resolution.
// Always revalidates in the background via waitUntil on edge HIT.

import { createTransport } from '../../../site/js/yew/transport.js';
import { createSparqlClient } from '../../../site/js/yew/sparql.js';
import { createMagicResolver, normalizeMagicInput, looksLikeUrl } from '../../../site/js/yew/magic.js';

const EDGE_TTL_SECONDS = 7 * 24 * 3600; // 7 days in Cloudflare edge cache (always revalidated via waitUntil)

function isPublicHttpUrl(str) {
  try {
    const u = new URL(/^https?:\/\//i.test(str) ? str : `https://${str}`);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
    const h = u.hostname.toLowerCase();
    if (!h || h === 'localhost' || h.endsWith('.local') || h.endsWith('.internal')) return false;
    if (/^(127\.|10\.|192\.168\.|169\.254\.|0\.|172\.(1[6-9]|2\d|3[01])\.|\[?::1\]?|\[?fc|\[?fd|\[?fe80)/i.test(h)) return false;
    return true;
  } catch {
    return false;
  }
}

async function unwrapShortUrl(rawUrl) {
  if (!looksLikeUrl(rawUrl) || !isPublicHttpUrl(rawUrl)) return null;
  const full = /^https?:\/\//i.test(rawUrl) ? rawUrl : `https://${rawUrl}`;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 2500);
  try {
    const res = await fetch(full, {
      method: 'HEAD',
      redirect: 'follow',
      signal: ctrl.signal,
      headers: { 'User-Agent': 'ueue-edge-swr/0.1 (https://ueue.7ur.it)' },
    });
    if (res.url && res.url !== full && isPublicHttpUrl(res.url)) {
      return res.url;
    }
  } catch {}
  finally {
    clearTimeout(timer);
  }
  return null;
}

function makeResolver() {
  const transport = createTransport({
    defaultHeaders: {
      'User-Agent': 'ueue-edge-swr/0.1 (https://ueue.7ur.it; https://github.com/7ur7l3org/media-tracking)',
    },
  });
  const sparql = createSparqlClient({ transport });
  return createMagicResolver({ sparql, transport });
}

function jsonResponse(body, { edgeStatus, status = 200 } = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Yew-Edge-Cache': edgeStatus || 'BYPASS',
    },
  });
}

async function fetchAndStore(cache, cacheKey, normQuery) {
  const resolver = makeResolver();
  let data = await resolver.resolve(normQuery, { forceRefresh: true });
  // If a shortened/redirect URL yielded no hits, unwrap standard HTTP 301/302 redirects and retry
  if ((!data?.hits || data.hits.length === 0) && looksLikeUrl(normQuery)) {
    const unwrapped = await unwrapShortUrl(normQuery);
    if (unwrapped && unwrapped !== normQuery) {
      const retry = await resolver.resolve(unwrapped, { forceRefresh: true });
      if (retry?.hits?.length > 0) {
        data = {
          ...retry,
          query: normQuery,
          unwrappedUrl: unwrapped,
          _meta: { ...(retry._meta || {}), unwrappedUrl: unwrapped },
        };
      }
    }
  }
  data._meta = { ...(data._meta || {}), edgeStoredAt: Date.now() };
  if (cache && Array.isArray(data.hits) && data.hits.length > 0) {
    const edgeResp = new Response(JSON.stringify(data), {
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': `public, max-age=${EDGE_TTL_SECONDS}`,
      },
    });
    await cache.put(cacheKey, edgeResp);
  }
  return data;
}

export async function onRequestGet(context) {
  const url = new URL(context.request.url);
  const raw = (url.searchParams.get('q') || '').trim();
  const force = url.searchParams.get('refresh') === '1';
  const norm = normalizeMagicInput(raw);

  if (!norm || norm.length > 512) {
    return jsonResponse({ error: 'Invalid or missing query (?q=...)' }, { status: 400 });
  }

  const cache = typeof caches !== 'undefined' ? caches.default : null;
  const cacheKey = new Request(
    `https://yew-edge-cache.internal/magic/v1/${encodeURIComponent(norm)}`,
    { method: 'GET' }
  );

  if (cache && !force) {
    const cached = await cache.match(cacheKey);
    if (cached) {
      try {
        const data = await cached.json();
        const ageMs = data._meta?.edgeStoredAt ? Date.now() - data._meta.edgeStoredAt : 0;
        data._meta = { ...(data._meta || {}), edgeCache: 'hit', edgeAgeMs: ageMs };
        context.waitUntil(fetchAndStore(cache, cacheKey, norm).catch(() => {}));
        return jsonResponse(data, { edgeStatus: 'HIT' });
      } catch {
        // fall through to live fetch
      }
    }
  }

  try {
    const data = await fetchAndStore(cache, cacheKey, norm);
    data._meta = { ...(data._meta || {}), edgeCache: force ? 'refresh' : 'miss' };
    return jsonResponse(data, { edgeStatus: force ? 'REFRESH' : 'MISS' });
  } catch (err) {
    return jsonResponse({ error: err?.message || String(err) }, { status: 502, edgeStatus: 'ERROR' });
  }
}
