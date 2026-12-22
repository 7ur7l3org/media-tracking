// functions/api/yew/hierarchy.js
// Cloudflare Pages Function: Edge SWR cache for public Wikidata hierarchy JSON.
// Reuses the exact pure ES modules from site/js/yew/ — zero duplicated logic, zero user tokens.

import { createTransport } from '../../../site/js/yew/transport.js';
import { createSparqlClient } from '../../../site/js/yew/sparql.js';
import { createHierarchyService } from '../../../site/js/yew/hierarchy.js';
import { createEdgeStore } from '../../lib/edge-store.js';

const EDGE_TTL_SECONDS = 7 * 24 * 3600; // 7 days in Cloudflare L1 + durable KV
const REVALIDATE_AFTER_MS = 60 * 60_000; // background refresh after 1h to stay well inside KV write budget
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

async function fetchAndStore(store, cacheKey, qid) {
  const svc = makeService();
  const data = await svc.exploreHierarchy(qid);
  data._meta = { ...(data._meta || {}), edgeStoredAt: Date.now() };
  await store.putJson(cacheKey, data, { l1TtlSec: EDGE_TTL_SECONDS, kvTtlSec: EDGE_TTL_SECONDS });
  return data;
}

export async function onRequestGet(context) {
  const url = new URL(context.request.url);
  const qid = (url.searchParams.get('id') || '').trim();
  const force = url.searchParams.get('refresh') === '1';

  if (!QID_RE.test(qid)) {
    return jsonResponse({ error: 'Invalid or missing QID (?id=Q...)' }, { status: 400 });
  }

  const store = createEdgeStore(context);
  const cacheKey = `hierarchy:v3:${qid}`;

  if (!force) {
    const { value: data, tier } = await store.getJson(cacheKey, { l1TtlSec: EDGE_TTL_SECONDS });
    if (data) {
      const ageMs = data._meta?.edgeStoredAt ? Date.now() - data._meta.edgeStoredAt : 0;
      data._meta = { ...(data._meta || {}), edgeCache: tier.toLowerCase(), edgeAgeMs: ageMs };
      if (url.searchParams.get('nobg') !== '1' && ageMs > REVALIDATE_AFTER_MS) {
        context.waitUntil(fetchAndStore(store, cacheKey, qid).catch(() => {}));
      }
      return jsonResponse(data, { edgeStatus: tier });
    }
  }

  try {
    const data = await fetchAndStore(store, cacheKey, qid);
    data._meta = { ...(data._meta || {}), edgeCache: force ? 'refresh' : 'miss' };
    return jsonResponse(data, { edgeStatus: force ? 'REFRESH' : 'MISS' });
  } catch (err) {
    return jsonResponse({ error: err?.message || String(err) }, { status: 502, edgeStatus: 'ERROR' });
  }
}
