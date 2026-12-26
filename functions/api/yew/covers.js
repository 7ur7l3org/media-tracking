// functions/api/yew/covers.js
// Cloudflare Pages Function: thin edge-cached wrapper around site/js/yew/cover-art.js:resolveCoversBatch().
// 100% public & zero-trust (never touches user tokens or private TVDB keys).

import { createTransport } from '../../../site/js/yew/transport.js';
import { resolveCoversBatch } from '../../../site/js/yew/cover-art.js';
import { createEdgeStore } from '../../lib/edge-store.js';
import { createCoverProbeCache } from '../../lib/cover-dead.js';

const EDGE_FRESH_S = 86400;        // 24 hours fresh at Cloudflare edge
const EDGE_STALE_S = 604800;       // 7 days stale-while-revalidate
const MAX_IDS = 25;
const USER_AGENT = 'ueue-yew-edge/1.0 (https://ueue.7ur.it)';

function jsonResp(body, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Access-Control-Allow-Origin': '*',
      'Cache-Control': `public, max-age=${EDGE_FRESH_S}, stale-while-revalidate=${EDGE_STALE_S}`,
      ...extraHeaders,
    },
  });
}

async function resolveCoversForQids(qids, { deadUrls = null, probeUrl = null } = {}) {
  if (!qids.length) return {};
  const wdUrl = `https://www.wikidata.org/w/api.php?action=wbgetentities&ids=${encodeURIComponent(qids.join('|'))}&props=claims|sitelinks&format=json`;
  const wdRes = await fetch(wdUrl, { headers: { 'User-Agent': USER_AGENT } });
  if (!wdRes.ok) throw new Error(`Wikidata HTTP ${wdRes.status}`);
  const wdJson = await wdRes.json();
  const transport = createTransport({ defaultHeaders: { 'User-Agent': USER_AGENT } });
  return resolveCoversBatch(wdJson?.entities || {}, { transport, size: 'small', thumbWidth: 180, deadUrls, probeUrl });
}

export async function onRequestGet(context) {
  const url = new URL(context.request.url);
  const raw = (url.searchParams.get('ids') || '').trim();
  const qids = Array.from(new Set(
    raw.split(/[|,]/).map(s => s.trim().toUpperCase()).filter(s => /^Q\d+$/.test(s))
  )).slice(0, MAX_IDS).sort();

  if (!qids.length) {
    return jsonResp({ error: 'Provide ?ids=Q1,Q2,...' }, 400, { 'Cache-Control': 'no-store' });
  }

  // Canonical edge cache key (sorted QIDs)
  const cacheUrl = new URL(url.origin + '/api/yew/covers');
  cacheUrl.searchParams.set('ids', qids.join(','));
  const cacheKey = new Request(cacheUrl.toString(), { method: 'GET' });
  const cache = caches.default;

  try {
    const hit = await cache.match(cacheKey);
    if (hit) {
      const headers = new Headers(hit.headers);
      headers.set('X-Yew-Edge-Cache', 'HIT');
      return new Response(hit.body, { status: hit.status, headers });
    }
  } catch {}

  try {
    const t0 = Date.now();
    const store = createEdgeStore(context);
    const probeCache = await createCoverProbeCache(store, { maxProbes: 18 });
    const covers = await resolveCoversForQids(qids, { deadUrls: probeCache.deadUrls, probeUrl: probeCache.probeUrl });
    context.waitUntil(probeCache.flush());
    const payload = {
      covers,
      count: Object.keys(covers).length,
      probeStats: probeCache.stats(),
      durationMs: Date.now() - t0,
    };
    const resp = jsonResp(payload, 200, { 'X-Yew-Edge-Cache': 'MISS' });
    try {
      context.waitUntil(cache.put(cacheKey, resp.clone()));
    } catch {}
    return resp;
  } catch (err) {
    return jsonResp({ error: err?.message || String(err), covers: {} }, 502, { 'Cache-Control': 'no-store' });
  }
}
