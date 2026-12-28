// functions/api/yew/magic.js
// Cloudflare Pages Function: Edge L1+KV SWR cache for public Magic URL/ID resolution.

import { createTransport } from '../../../site/js/yew/transport.js';
import { createSparqlClient } from '../../../site/js/yew/sparql.js';
import { createMagicResolver, normalizeMagicInput, looksLikeUrl } from '../../../site/js/yew/magic.js';
import { createEdgeStore } from '../../lib/edge-store.js';

const EDGE_TTL_SECONDS = 7 * 24 * 3600; // 7 days in L1 + KV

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
  try {
    const res = await fetch(full, {
      method: 'HEAD',
      redirect: 'follow',
      headers: { 'User-Agent': 'ueue-edge-swr/0.1 (https://ueue.7ur.it)' },
    });
    if (res.url && res.url !== full && isPublicHttpUrl(res.url)) {
      return res.url;
    }
  } catch {}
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

async function fetchAndStore(store, cacheKey, normQuery) {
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
  if (store && Array.isArray(data.hits) && data.hits.length > 0) {
    await store.putJson(cacheKey, data, { l1TtlSec: EDGE_TTL_SECONDS, kvTtlSec: EDGE_TTL_SECONDS });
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

  const store = createEdgeStore(context);
  const cacheKey = `magic:v1:${encodeURIComponent(norm)}`;

  if (!force) {
    const { value: data, tier } = await store.getJson(cacheKey, { l1TtlSec: EDGE_TTL_SECONDS });
    if (data && typeof data === 'object') {
      const ageMs = data._meta?.edgeStoredAt ? Date.now() - data._meta.edgeStoredAt : 0;
      data._meta = { ...(data._meta || {}), edgeCache: 'hit', edgeTier: tier, edgeAgeMs: ageMs };
      if (ageMs > 60 * 60_000) {
        context.waitUntil(fetchAndStore(store, cacheKey, norm).catch(() => {}));
      }
      return jsonResponse(data, { edgeStatus: tier || 'HIT' });
    }
  }

  try {
    const data = await fetchAndStore(store, cacheKey, norm);
    data._meta = { ...(data._meta || {}), edgeCache: force ? 'refresh' : 'miss' };
    return jsonResponse(data, { edgeStatus: force ? 'REFRESH' : 'MISS' });
  } catch (err) {
    return jsonResponse({ error: err?.message || String(err) }, { status: 502, edgeStatus: 'ERROR' });
  }
}
