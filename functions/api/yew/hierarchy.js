// functions/api/yew/hierarchy.js
// Cloudflare Pages Function: Edge SWR cache for public Wikidata hierarchy JSON.
// Reuses the exact pure ES modules from site/js/yew/ — zero duplicated logic, zero user tokens.

import { createTransport } from '../../../site/js/yew/transport.js';
import { createSparqlClient } from '../../../site/js/yew/sparql.js';
import { createHierarchyService } from '../../../site/js/yew/hierarchy.js';

const EDGE_TTL_SECONDS = 7 * 24 * 3600; // 7 days in Cloudflare edge cache (always revalidated via waitUntil)
const QID_RE = /^Q\d+$/;

function makeService() {
  const transport = createTransport({
    defaultHeaders: {
      'User-Agent': 'ueue-edge-swr/0.1 (https://ueue.7ur.it; https://github.com/7ur7l3org/media-tracking)',
    },
  });
  const sparql = createSparqlClient({ transport });
  return createHierarchyService({ sparql, transport });
}

function jsonResponse(body, { edgeStatus, status = 200 } = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store', // Browser uses IndexedDB SWR; edge uses caches.default
      'X-Yew-Edge-Cache': edgeStatus || 'BYPASS',
    },
  });
}

async function fetchAndStore(cache, cacheKey, qid) {
  const svc = makeService();
  const data = await svc.exploreHierarchy(qid);
  data._meta = { ...(data._meta || {}), edgeStoredAt: Date.now() };
  if (cache) {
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
  const qid = (url.searchParams.get('id') || '').trim();
  const force = url.searchParams.get('refresh') === '1';

  if (!QID_RE.test(qid)) {
    return jsonResponse({ error: 'Invalid or missing QID (?id=Q...)' }, { status: 400 });
  }

  const cache = typeof caches !== 'undefined' ? caches.default : null;
  const cacheKey = new Request(`https://yew-edge-cache.internal/hierarchy/v2/${qid}`, { method: 'GET' });

  if (cache && !force) {
    const cached = await cache.match(cacheKey);
    if (cached) {
      try {
        const data = await cached.json();
        const ageMs = data._meta?.edgeStoredAt ? Date.now() - data._meta.edgeStoredAt : 0;
        data._meta = { ...(data._meta || {}), edgeCache: 'hit', edgeAgeMs: ageMs };
        // Skip duplicate background refresh if caller will immediately send ?refresh=1
        if (url.searchParams.get('nobg') !== '1') {
          context.waitUntil(fetchAndStore(cache, cacheKey, qid).catch(() => {}));
        }
        return jsonResponse(data, { edgeStatus: 'HIT' });
      } catch {
        // fall through to live fetch
      }
    }
  }

  try {
    const data = await fetchAndStore(cache, cacheKey, qid);
    data._meta = { ...(data._meta || {}), edgeCache: force ? 'refresh' : 'miss' };
    return jsonResponse(data, { edgeStatus: force ? 'REFRESH' : 'MISS' });
  } catch (err) {
    return jsonResponse({ error: err?.message || String(err) }, { status: 502, edgeStatus: 'ERROR' });
  }
}
