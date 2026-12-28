// functions/api/yew/covers.js
// Cloudflare Pages Function: thin edge-cached wrapper around site/js/yew/cover-art.js:resolveCoversBatch().
// 100% public & zero-trust (never touches user tokens or private TVDB keys).

import { createTransport } from '../../../site/js/yew/transport.js';
import { resolveCoversBatch } from '../../../site/js/yew/cover-art.js';
import { createEdgeStore } from '../../lib/edge-store.js';
import { createCoverProbeCache } from '../../lib/cover-dead.js';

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
    return jsonResp({ error: 'Provide ?ids=Q1,Q2,...' }, 400);
  }

  try {
    const t0 = Date.now();
    const store = createEdgeStore(context);
    const probeCache = await createCoverProbeCache(store, { maxProbes: 18 });
    const covers = {};
    const uncached = [];
    for (const qid of qids) {
      const hit = probeCache.getQidCover(qid);
      if (hit?.url) covers[qid] = hit;
      else uncached.push(qid);
    }
    if (uncached.length > 0) {
      const fresh = await resolveCoversForQids(uncached, {
        deadUrls: probeCache.deadUrls,
        probeUrl: probeCache.probeUrl,
      });
      for (const [qid, cov] of Object.entries(fresh || {})) {
        if (cov?.url) {
          covers[qid] = cov;
          probeCache.setQidCover(qid, cov);
        }
      }
    }
    const tFlush0 = Date.now();
    await probeCache.flush();
    return jsonResp({
      covers,
      count: Object.keys(covers).length,
      qidHits: qids.length - uncached.length,
      qidFetched: uncached.length,
      probeStats: probeCache.stats(),
      flushMs: Date.now() - tFlush0,
      durationMs: Date.now() - t0,
    }, 200);
  } catch (err) {
    return jsonResp({ error: err?.message || String(err), covers: {} }, 502, { 'Cache-Control': 'no-store' });
  }
}
