// functions/lib/cover-dead.js
// Unified single-KV-key durable cache for ALL upstream cover URL probe results (`cover-probe:v1`):
//   - ok: 1 (HTTP 2xx image) -> 7-day TTL (matches cover-sw.js)
//   - ok: 0 (HTTP 404/410 or non-image) -> 24-hour TTL
// Costs 1 KV read (0 on L1 Cache API hit) and <=1 KV write per request regardless of card count,
// and enforces a per-request Cloudflare Workers subrequest budget (`maxProbes`) so Home, Search,
// and Entity SSR all share the exact same probe-and-inherit code path!

export const COVER_PROBE_KV_KEY = 'cover-probe:v1';
export const DEAD_COVER_KV_KEY = 'cover-dead:v1'; // legacy read-only migration fallback
export const PROBE_OK_TTL_MS = 7 * 24 * 60 * 60 * 1000;   // 7 days
export const DEAD_COVER_TTL_MS = 24 * 60 * 60 * 1000;     // 24 hours

export const ALLOWED_COVER_HOSTS = new Set([
  'live.metahub.space',
  'shared.fastly.steamstatic.com',
  'coverartarchive.org',
  'covers.openlibrary.org',
  'upload.wikimedia.org',
  'thumb.wikimedia.org',
  'commons.wikimedia.org',
  'static.tvmaze.com',
  'artworks.thetvdb.com',
]);

export function isAllowedCoverUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return false;
  try {
    const u = new URL(rawUrl);
    return u.protocol === 'https:' && ALLOWED_COVER_HOSTS.has(u.hostname);
  } catch {
    return false;
  }
}

function pruneProbeMap(raw, now = Date.now()) {
  const urls = {};
  const qids = {};
  const rawQids = (raw && typeof raw._qids === 'object' && raw._qids) ? raw._qids : {};
  for (const [u, entry] of Object.entries(raw || {})) {
    if (u === '_qids' || !isAllowedCoverUrl(u)) continue;
    // Support both new `{ ok: 1|0, ts }` and legacy `ts` (dead-only) entries
    const ok = typeof entry === 'number' ? 0 : (entry?.ok ? 1 : 0);
    const ts = typeof entry === 'number' ? entry : entry?.ts;
    if (typeof ts !== 'number') continue;
    const ttl = ok ? PROBE_OK_TTL_MS : DEAD_COVER_TTL_MS;
    if ((now - ts) < ttl) {
      urls[u] = { ok, ts };
    }
  }
  for (const [qid, entry] of Object.entries(rawQids)) {
    if (!/^Q\d+$/.test(qid) || !entry || typeof entry.url !== 'string' || typeof entry.ts !== 'number') continue;
    if ((now - entry.ts) >= PROBE_OK_TTL_MS) continue;
    if (urls[entry.url]?.ok === 0) continue;
    qids[qid] = entry;
  }
  return { urls, qids };
}

async function headCheckImage(url) {
  try {
    const res = await fetch(url, {
      method: 'HEAD',
      redirect: 'follow',
      headers: { 'User-Agent': 'ueue-cover-probe/0.2 (https://ueue.7ur.it)' },
    });
    if (res.status >= 200 && res.status < 300) {
      const ct = (res.headers.get('content-type') || '').toLowerCase();
      return { status: res.status, ok: !ct || ct.startsWith('image/') };
    }
    return { status: res.status, ok: false };
  } catch {
    return { status: 0, ok: false };
  }
}

export const COVER_PROBE_L1_TTL_SEC = 3600; // 1 hour in colo L1 (still updated immediately on flush/recordDead)

async function loadRawProbeMap(store, { l1TtlSec = COVER_PROBE_L1_TTL_SEC } = {}) {
  if (!store?.getJson) return { map: {}, qids: {}, tier: 'NO-STORE' };
  const now = Date.now();
  try {
    const { value, tier } = await store.getJson(COVER_PROBE_KV_KEY, { l1TtlSec });
    if (value && typeof value === 'object') {
      const { urls, qids } = pruneProbeMap(value, now);
      return { map: urls, qids, tier: tier || 'HIT' };
    }
    // One-time fallback to legacy cover-dead:v1 if cover-probe:v1 hasn't been written yet
    const legacy = await store.getJson(DEAD_COVER_KV_KEY, { l1TtlSec }).catch(() => ({ value: null }));
    if (legacy?.value && typeof legacy.value === 'object') {
      const { urls, qids } = pruneProbeMap(legacy.value, now);
      return { map: urls, qids, tier: `LEGACY-${legacy.tier || 'HIT'}` };
    }
    return { map: {}, qids: {}, tier: tier || 'MISS' };
  } catch (err) {
    return { map: {}, qids: {}, tier: `ERR:${err?.message || err}` };
  }
}

export async function loadDeadCoverUrls(store) {
  const { map } = await loadRawProbeMap(store, { l1TtlSec: COVER_PROBE_L1_TTL_SEC });
  const dead = new Set();
  for (const [u, entry] of Object.entries(map)) {
    if (!entry.ok) dead.add(u);
  }
  return dead;
}

/**
 * Loads the single-KV durable cover probe map once per request and returns a budgeted `probeUrl(url)`
 * helper + `deadUrls` Set + `flush()` writer (at most 1 KV write per request).
 */
export async function createCoverProbeCache(store, { maxProbes = 20, headCheck = headCheckImage } = {}) {
  const { map, qids, tier: loadTier } = await loadRawProbeMap(store, { l1TtlSec: COVER_PROBE_L1_TTL_SEC });
  const loadedCount = Object.keys(map).length;
  const loadedQidCount = Object.keys(qids).length;
  const deadUrls = new Set();
  for (const [u, entry] of Object.entries(map)) {
    if (!entry.ok) deadUrls.add(u);
  }

  let probesUsed = 0;
  let deferredCount = 0;
  let dirty = false;
  let lastFlush = null;
  const inFlight = new Map(); // url -> Promise<boolean>
  const probeDetails = []; // { url, status, ok, ms, cached }

  const getQidCover = (qid) => {
    if (!qid) return null;
    const hit = qids[qid];
    if (!hit?.url) return null;
    if (deadUrls.has(hit.url) || map[hit.url]?.ok === 0) return null;
    return {
      url: hit.url,
      source: hit.source || 'cache',
      ...(hit.viaQid ? { viaQid: hit.viaQid } : {}),
      ...(hit.viaLabel ? { viaLabel: hit.viaLabel } : {}),
      ...(hit.viaPath ? { viaPath: hit.viaPath } : {}),
      ...(hit.viaRel ? { viaRel: hit.viaRel } : {}),
      ...(hit.inherited ? { inherited: true } : {}),
    };
  };

  const setQidCover = (qid, cov) => {
    if (!qid || !/^Q\d+$/.test(qid) || !cov?.url) return;
    const prev = qids[qid];
    if (prev && prev.url === cov.url && prev.source === (cov.source || 'public')) return;
    qids[qid] = {
      url: cov.url,
      source: cov.source || 'public',
      ts: Date.now(),
      ...(cov.viaQid ? { viaQid: cov.viaQid } : {}),
      ...(cov.viaLabel ? { viaLabel: cov.viaLabel } : {}),
      ...(cov.viaPath ? { viaPath: cov.viaPath } : {}),
      ...(cov.viaRel ? { viaRel: cov.viaRel } : {}),
      ...(cov.inherited ? { inherited: true } : {}),
    };
    dirty = true;
  };

  const probeUrl = async (url) => {
    if (!url || !isAllowedCoverUrl(url)) return false;
    const cached = map[url];
    if (cached) return Boolean(cached.ok);
    if (inFlight.has(url)) return inFlight.get(url);
    if (probesUsed >= maxProbes) {
      deferredCount++;
      // Optimistic pass-through when CF subrequest budget is exhausted so we never blank a valid cover
      return true;
    }
    probesUsed++;
    const t0 = Date.now();
    const p = (async () => {
      const res = await headCheck(url);
      const ms = Date.now() - t0;
      if (res.status === 0 || res.status === 429 || res.status >= 500) {
        // Transient network / rate-limit error: don't poison durable cache
        probeDetails.push({ url, status: res.status, ok: true, ms, saved: false });
        return true;
      }
      const ok = res.ok ? 1 : 0;
      map[url] = { ok, ts: Date.now() };
      if (!ok) deadUrls.add(url);
      else deadUrls.delete(url);
      dirty = true;
      probeDetails.push({ url, status: res.status, ok: Boolean(ok), ms, saved: true });
      return Boolean(ok);
    })().finally(() => { inFlight.delete(url); });
    inFlight.set(url, p);
    return p;
  };

  const flush = async () => {
    if (!dirty || !store?.putJson) {
      lastFlush = { skipped: true, dirty, hasPut: Boolean(store?.putJson) };
      return false;
    }
    dirty = false;
    const { urls: prunedUrls, qids: prunedQids } = pruneProbeMap({ ...map, _qids: qids }, Date.now());
    const payload = { ...prunedUrls, _qids: prunedQids };
    try {
      lastFlush = (await store.putJson(COVER_PROBE_KV_KEY, payload, { l1TtlSec: COVER_PROBE_L1_TTL_SEC, kvTtlSec: 7 * 86400 })) || { ok: true };
    } catch (err) {
      lastFlush = { err: err?.message || String(err) };
    }
    return true;
  };

  return {
    deadUrls,
    isKnown: (url) => Boolean(url && map[url]),
    isKnownOk: (url) => Boolean(url && map[url]?.ok === 1),
    isKnownDead: (url) => Boolean(url && map[url]?.ok === 0),
    getQidCover,
    setQidCover,
    probeUrl,
    flush,
    stats: () => ({
      loadTier,
      loadedCount,
      loadedQidCount,
      probed: probesUsed,
      deferred: deferredCount,
      maxProbes,
      totalCached: Object.keys(map).length,
      totalQidsCached: Object.keys(qids).length,
      flush: lastFlush,
      details: probeDetails,
    }),
  };
}

export async function recordDeadCoverUrls(store, rawUrls, { probe = false } = {}) {
  if (!store?.getJson || !store?.putJson) return { recorded: [], cleared: [] };
  const uniq = Array.from(new Set((rawUrls || []).filter(isAllowedCoverUrl)));
  if (!uniq.length) return { recorded: [], cleared: [] };

  const now = Date.now();
  const { map, qids } = await loadRawProbeMap(store, { l1TtlSec: 0 });

  const recorded = [];
  const cleared = [];
  let changed = false;

  const evictQidsForUrl = (deadUrl) => {
    for (const [qid, entry] of Object.entries(qids)) {
      if (entry?.url === deadUrl) {
        delete qids[qid];
        changed = true;
      }
    }
  };

  if (probe) {
    const checks = await Promise.all(uniq.map(async (u) => [u, await headCheckImage(u)]));
    for (const [u, res] of checks) {
      if (res.status === 404 || res.status === 410 || (res.status >= 200 && res.status < 300 && !res.ok)) {
        if (map[u]?.ok !== 0) changed = true;
        map[u] = { ok: 0, ts: now };
        evictQidsForUrl(u);
        recorded.push(u);
      } else if (res.ok) {
        if (map[u]?.ok !== 1) changed = true;
        map[u] = { ok: 1, ts: now };
        cleared.push(u);
      }
    }
  } else {
    for (const u of uniq) {
      if (map[u]?.ok !== 0) changed = true;
      map[u] = { ok: 0, ts: now };
      evictQidsForUrl(u);
      recorded.push(u);
    }
  }

  if (changed) {
    await store.putJson(COVER_PROBE_KV_KEY, { ...map, _qids: qids }, { l1TtlSec: COVER_PROBE_L1_TTL_SEC, kvTtlSec: 7 * 86400 }).catch(() => {});
  }
  return { recorded, cleared };
}
