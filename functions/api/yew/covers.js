// functions/api/yew/covers.js
// Cloudflare Pages Function: thin edge-cached wrapper around site/js/yew/cover-art.js:resolveCoversBatch().
// Caches ONLY individual upstream units (Wikidata, Wikipedia, TVmaze, image HEAD) in upstream-cache:v1
// and batches ONLY the misses. Never caches derived single-URL cover blobs.

import { createTransport } from '../../../site/js/yew/transport.js';
import { resolveCoversBatch } from '../../../site/js/yew/cover-art.js';
import { createEdgeStore } from '../../lib/edge-store.js';
import { createUpstreamCache } from '../../lib/upstream-cache.js';

const MAX_IDS = 25;
const USER_AGENT = 'ueue-yew-edge/1.0 (https://ueue.7ur.it)';

function jsonResp(body, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Access-Control-Allow-Origin': '*',
      'Cache-Control': 'no-store',
      ...extraHeaders,
    },
  });
}

async function fetchWikidataEntitiesCached(qids, { upstreamCache, fetchImpl = fetch } = {}) {
  const entities = {};
  const missing = [];
  for (const qid of qids) {
    const hit = upstreamCache?.getWd?.(qid);
    if (hit) entities[qid] = hit;
    else missing.push(qid);
  }
  if (missing.length > 0) {
    for (let i = 0; i < missing.length; i += 50) {
      const chunk = missing.slice(i, i + 50);
      const wdUrl = `https://www.wikidata.org/w/api.php?action=wbgetentities&ids=${encodeURIComponent(chunk.join('|'))}&props=labels|claims|sitelinks&format=json`;
      const wdRes = await fetchImpl(wdUrl, { headers: { 'User-Agent': USER_AGENT } });
      if (!wdRes.ok) throw new Error(`Wikidata HTTP ${wdRes.status}`);
      const wdJson = await wdRes.json();
      for (const [qid, ent] of Object.entries(wdJson?.entities || {})) {
        if (ent && ent.missing === undefined) {
          entities[qid] = ent;
          upstreamCache?.setWd?.(qid, ent);
        }
      }
    }
  }
  return entities;
}

export async function onRequestGet(context) {
  const url = new URL(context.request.url);
  const raw = (url.searchParams.get('ids') || '').trim();
  const qids = Array.from(new Set(
    raw.split(/[|,]/).map(s => s.trim().toUpperCase()).filter(s => /^Q\d+$/.test(s))
  )).slice(0, MAX_IDS).sort();

  if (!qids.length) {
    return jsonResp({ error: 'Provide ?ids=Q1,Q2,...' }, 400);
  }

  try {
    const t0 = Date.now();
    const store = createEdgeStore(context);
    const upstreamCache = await createUpstreamCache(store, { maxProbes: 18 });
    const entities = await fetchWikidataEntitiesCached(qids, { upstreamCache });
    const transport = createTransport({ defaultHeaders: { 'User-Agent': USER_AGENT } });
    const covers = await resolveCoversBatch(entities, {
      transport,
      size: 'small',
      thumbWidth: 600,
      deadUrls: upstreamCache.deadUrls,
      probeUrl: upstreamCache.probeUrl,
      upstreamCache,
      includeBackdrop: true,
    });
    const tFlush0 = Date.now();
    await upstreamCache.flush();
    return jsonResp({
      covers,
      count: Object.keys(covers).length,
      cacheStats: upstreamCache.stats(),
      flushMs: Date.now() - tFlush0,
      durationMs: Date.now() - t0,
    }, 200);
  } catch (err) {
    return jsonResp({ error: err?.message || String(err), covers: {} }, 502, { 'Cache-Control': 'no-store' });
  }
}
