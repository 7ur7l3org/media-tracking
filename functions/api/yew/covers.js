// functions/api/yew/covers.js
// Cloudflare Pages Function: batched, edge-cached public cover thumbnails
// (Metahub/Steam/CoverArtArchive/OpenLibrary deterministic URLs + Wikipedia pageimages + Commons P18/P154).
// 100% public & zero-trust (never touches user tokens or private TVDB keys).

import { getDeterministicCoverFromClaims } from '../../../site/js/yew/cover-art.js';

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

function pickFirstStringClaim(claims, prop) {
  const arr = claims?.[prop];
  if (!Array.isArray(arr) || !arr.length) return null;
  const preferred = arr.find(s => s?.rank === 'preferred') || arr.find(s => s?.rank !== 'deprecated') || arr[0];
  const val = preferred?.mainsnak?.datavalue?.value;
  return typeof val === 'string' && val.trim() ? val.trim() : null;
}

function commonsThumbUrl(filename, width = 180) {
  const clean = filename.replace(/ /g, '_');
  return `https://commons.wikimedia.org/wiki/Special:FilePath/${encodeURIComponent(clean)}?width=${width}`;
}

async function resolveCoversBatch(qids) {
  const covers = {};
  if (!qids.length) return covers;

  // 1. Single batched Wikidata wbgetentities call for sitelinks + P18/P154 claims
  const wdUrl = `https://www.wikidata.org/w/api.php?action=wbgetentities&ids=${encodeURIComponent(qids.join('|'))}&props=claims|sitelinks&format=json`;
  const wdRes = await fetch(wdUrl, { headers: { 'User-Agent': USER_AGENT } });
  if (!wdRes.ok) throw new Error(`Wikidata HTTP ${wdRes.status}`);
  const wdJson = await wdRes.json();
  const entities = wdJson?.entities || {};

  const titleToQids = new Map();
  const commonsFallbacks = new Map();
  const detByQid = new Map();
  const enwikiByQid = new Map();

  for (const qid of qids) {
    const ent = entities[qid];
    if (!ent || ent.missing !== undefined) continue;
    const det = getDeterministicCoverFromClaims(ent, { size: 'small' });
    if (det) detByQid.set(qid, det);
    const enTitle = ent.sitelinks?.enwiki?.title;
    if (enTitle) {
      if (!titleToQids.has(enTitle)) titleToQids.set(enTitle, []);
      titleToQids.get(enTitle).push(qid);
    }
    const p18 = pickFirstStringClaim(ent.claims, 'P18') || pickFirstStringClaim(ent.claims, 'P154');
    if (p18) commonsFallbacks.set(qid, p18);
  }

  // 2. Single batched enwiki pageimages call for all enwiki titles
  const titles = Array.from(titleToQids.keys());
  if (titles.length) {
    try {
      const wpUrl =
        `https://en.wikipedia.org/w/api.php?action=query&prop=pageimages&piprop=thumbnail&pithumbsize=180&redirects=1&format=json&titles=` +
        encodeURIComponent(titles.join('|'));
      const wpRes = await fetch(wpUrl, { headers: { 'User-Agent': USER_AGENT } });
      if (wpRes.ok) {
        const wpJson = await wpRes.json();
        const query = wpJson?.query || {};
        const canonToOrig = new Map();
        for (const t of titles) canonToOrig.set(t, t);
        for (const n of query.normalized || []) {
          if (n.from && n.to) canonToOrig.set(n.to, canonToOrig.get(n.from) || n.from);
        }
        for (const r of query.redirects || []) {
          if (r.from && r.to) canonToOrig.set(r.to, canonToOrig.get(r.from) || r.from);
        }
        for (const page of Object.values(query.pages || {})) {
          const thumb = page?.thumbnail?.source;
          if (!thumb) continue;
          const origTitle = canonToOrig.get(page.title) || page.title;
          const matchedQids = titleToQids.get(origTitle) || [];
          for (const qid of matchedQids) {
            if (!enwikiByQid.has(qid)) enwikiByQid.set(qid, thumb);
          }
        }
      }
    } catch {
      // Fall through to deterministic + Commons fallbacks
    }
  }

  // 3. Assemble best primary + seamless client-side fallbackUrl (0 extra API calls!)
  for (const qid of qids) {
    const det = detByQid.get(qid);
    const wikiUrl = enwikiByQid.get(qid) || null;
    const commonsUrl = commonsFallbacks.has(qid) ? commonsThumbUrl(commonsFallbacks.get(qid), 180) : null;
    const fallbackUrl = wikiUrl || commonsUrl || undefined;
    if (det) {
      covers[qid] = { url: det.thumbUrl, fallbackUrl, source: det.source };
    } else if (wikiUrl) {
      covers[qid] = { url: wikiUrl, fallbackUrl: commonsUrl || undefined, source: 'enwiki' };
    } else if (commonsUrl) {
      covers[qid] = { url: commonsUrl, source: 'commons' };
    }
  }

  return covers;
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
    const covers = await resolveCoversBatch(qids);
    const payload = {
      covers,
      count: Object.keys(covers).length,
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
