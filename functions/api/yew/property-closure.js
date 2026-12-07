// functions/api/yew/property-closure.js
// Cloudflare Pages Function: Edge SWR cache for Wikidata property closure (?ids=P31,P345,...)

import { createTransport } from '../../../site/js/yew/transport.js';
import { createSparqlClient } from '../../../site/js/yew/sparql.js';
import { createHierarchyService } from '../../../site/js/yew/hierarchy.js';

const EDGE_TTL_SECONDS = 7 * 24 * 3600;
const PID_RE = /^P\d+$/;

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
      'Cache-Control': 'no-store',
      'X-Yew-Edge-Cache': edgeStatus || 'BYPASS',
    },
  });
}

async function fetchAndStore(cache, cacheKey, pids) {
  const svc = makeService();
  const closure = await svc.getPropertyClosure(pids);
  if (cache) {
    const edgeResp = new Response(JSON.stringify(closure), {
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': `public, max-age=${EDGE_TTL_SECONDS}`,
      },
    });
    await cache.put(cacheKey, edgeResp);
  }
  return closure;
}

export async function onRequestGet(context) {
  const url = new URL(context.request.url);
  const raw = (url.searchParams.get('ids') || '').trim();
  const pids = Array.from(new Set(raw.split(',').map(s => s.trim()).filter(s => PID_RE.test(s)))).sort();

  if (pids.length === 0) {
    return jsonResponse({}, { edgeStatus: 'EMPTY' });
  }

  const cache = typeof caches !== 'undefined' ? caches.default : null;
  const cacheKey = new Request(`https://yew-edge-cache.internal/propclosure/v2/${pids.join(',')}`, { method: 'GET' });

  if (cache) {
    const cached = await cache.match(cacheKey);
    if (cached) {
      try {
        const data = await cached.json();
        context.waitUntil(fetchAndStore(cache, cacheKey, pids).catch(() => {}));
        return jsonResponse(data, { edgeStatus: 'HIT' });
      } catch {}
    }
  }

  try {
    const data = await fetchAndStore(cache, cacheKey, pids);
    return jsonResponse(data, { edgeStatus: 'MISS' });
  } catch (err) {
    return jsonResponse({ error: err?.message || String(err) }, { status: 502, edgeStatus: 'ERROR' });
  }
}
