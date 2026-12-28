// functions/lib/upstream-cache.js
// Single-KV-key durable per-unit upstream cache (`upstream-cache:v1`).
// Caches ONLY individual raw upstream inputs — NEVER derived single-URL cover blobs:
//   - wd[qid]        : cover/parent-relevant Wikidata claims + *wiki sitelinks + label (7d TTL)
//   - wp[lang:title] : Wikipedia pageimages { thumbUrl, fullUrl } or { thumbUrl: null } (7d TTL)
//   - tv[lookupKey]  : TVmaze artwork { thumbUrl, fullUrl, backgroundUrl, source } or { thumbUrl: null } (7d TTL)
//   - url[imageUrl]  : Image HEAD probe result { ok: 1|0, ts } (7d TTL if ok=1, 24h TTL if ok=0)
//
// Marking an image URL dead ONLY flips `url[imageUrl].ok = 0` — never evicts `wd`, `wp`, or `tv`.
// Costs 0 KV reads on L1 hit, 1 KV read on cold colo, <=1 KV write per request when dirty, 0 KV writes for bots.

export const UPSTREAM_CACHE_KV_KEY = 'upstream-cache:v1';
export const COVER_PROBE_KV_KEY = 'cover-probe:v1';   // legacy read-only migration fallback
export const DEAD_COVER_KV_KEY = 'cover-dead:v1';     // legacy read-only migration fallback
export const UPSTREAM_TTL_MS = 7 * 24 * 60 * 60 * 1000;   // 7 days
export const PROBE_OK_TTL_MS = 7 * 24 * 60 * 60 * 1000;   // 7 days
export const DEAD_COVER_TTL_MS = 24 * 60 * 60 * 1000;     // 24 hours
export const UPSTREAM_L1_TTL_SEC = 3600;                  // 1 hour in colo L1

// Exact Wikidata properties read by cover-art.js / tvdb-covers.js / parent-walk
const COVER_CLAIM_PIDS = [
  'P1733',  // Steam App ID
  'P345',   // IMDb ID
  'P436',   // MusicBrainz release group ID
  'P648',   // Open Library ID
  'P212',   // ISBN-13
  'P8600',  // TVmaze ID
  'P4835',  // TheTVDB series ID
  'P12196', // TheTVDB movie ID
  'P18',    // Commons image
  'P154',   // Commons logo image
  'P4908',  // season (parent walk)
  'P179',   // part of the series (parent walk)
  'P361',   // part of (parent walk)
  'P577',   // publication date (parent slug year)
  'P580',   // start time (parent slug year)
  'P571',   // inception (parent slug year)
];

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

/**
 * Strips a raw Wikidata entity down to ONLY the claims, *wiki sitelinks, and 1 label
 * needed by cover-art / parent-walk / TVmaze resolution (~300–500 bytes per QID).
 */
export function compactWikidataEntity(entity) {
  if (!entity || typeof entity !== 'object') return null;
  const claims = {};
  const rawClaims = entity.claims || {};
  for (const pid of COVER_CLAIM_PIDS) {
    const arr = rawClaims[pid];
    if (!Array.isArray(arr) || !arr.length) continue;
    const kept = [];
    for (const st of arr) {
      const val = st?.mainsnak?.datavalue?.value;
      if (val === undefined || val === null) continue;
      kept.push({
        ...(st.rank && st.rank !== 'normal' ? { rank: st.rank } : {}),
        mainsnak: { datavalue: { value: val } },
      });
    }
    if (kept.length) claims[pid] = kept;
  }
  const sitelinks = {};
  for (const [k, sl] of Object.entries(entity.sitelinks || {})) {
    if (k.endsWith('wiki') && k !== 'commonswiki' && sl?.title) {
      sitelinks[k] = { title: sl.title };
    }
  }
  const labels = {};
  if (entity.labels?.en?.value) {
    labels.en = { value: entity.labels.en.value };
  } else {
    const first = Object.entries(entity.labels || {})[0];
    if (first?.[1]?.value) labels[first[0]] = { value: first[1].value };
  }
  return {
    id: entity.id || undefined,
    claims,
    sitelinks,
    labels,
  };
}

function pruneStore(raw, now = Date.now()) {
  const wd = {};
  const wp = {};
  const tv = {};
  const url = {};
  if (!raw || typeof raw !== 'object') return { wd, wp, tv, url };

  // Support both new `{ wd, wp, tv, url }` and legacy flat `{ [imageUrl]: { ok, ts } }`
  const rawUrls = (raw.url && typeof raw.url === 'object') ? raw.url : raw;
  for (const [u, entry] of Object.entries(rawUrls)) {
    if (u === 'wd' || u === 'wp' || u === 'tv' || u === 'url' || u === '_qids') continue;
    if (!isAllowedCoverUrl(u)) continue;
    const ok = typeof entry === 'number' ? 0 : (entry?.ok ? 1 : 0);
    const ts = typeof entry === 'number' ? entry : entry?.ts;
    if (typeof ts !== 'number') continue;
    const ttl = ok ? PROBE_OK_TTL_MS : DEAD_COVER_TTL_MS;
    if ((now - ts) < ttl) url[u] = { ok, ts };
  }

  for (const [qid, entry] of Object.entries(raw.wd || {})) {
    if (!/^Q\d+$/.test(qid) || !entry || typeof entry.ts !== 'number') continue;
    if ((now - entry.ts) < UPSTREAM_TTL_MS) wd[qid] = entry;
  }
  for (const [key, entry] of Object.entries(raw.wp || {})) {
    if (!entry || typeof entry.ts !== 'number') continue;
    if ((now - entry.ts) < UPSTREAM_TTL_MS) wp[key] = entry;
  }
  for (const [key, entry] of Object.entries(raw.tv || {})) {
    if (!entry || typeof entry.ts !== 'number') continue;
    if ((now - entry.ts) < UPSTREAM_TTL_MS) tv[key] = entry;
  }
  return { wd, wp, tv, url };
}

async function headCheckImage(url) {
  try {
    const res = await fetch(url, {
      method: 'HEAD',
      redirect: 'follow',
      headers: { 'User-Agent': 'ueue-cover-probe/0.3 (https://ueue.7ur.it)' },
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

async function loadRawUpstreamCache(store, { l1TtlSec = UPSTREAM_L1_TTL_SEC } = {}) {
  if (!store?.getJson) return { data: pruneStore(null), tier: 'NO-STORE' };
  const now = Date.now();
  try {
    const { value, tier } = await store.getJson(UPSTREAM_CACHE_KV_KEY, { l1TtlSec });
    if (value && typeof value === 'object') {
      return { data: pruneStore(value, now), tier: tier || 'HIT' };
    }
    // One-time read-only migration from legacy cover-probe:v1 (carries over URL HEAD statuses, drops _qids)
    const legacy = await store.getJson(COVER_PROBE_KV_KEY, { l1TtlSec });
    if (legacy?.value && typeof legacy.value === 'object') {
      return { data: pruneStore(legacy.value, now), tier: `MIGRATED-${legacy.tier || 'HIT'}` };
    }
    const deadLegacy = await store.getJson(DEAD_COVER_KV_KEY, { l1TtlSec });
    if (deadLegacy?.value && typeof deadLegacy.value === 'object') {
      return { data: pruneStore(deadLegacy.value, now), tier: `LEGACY-${deadLegacy.tier || 'HIT'}` };
    }
    return { data: pruneStore(null), tier: tier || 'MISS' };
  } catch (err) {
    return { data: pruneStore(null), tier: `ERR:${err?.message || err}` };
  }
}

export async function createUpstreamCache(store, { maxProbes = 20, headCheck = headCheckImage } = {}) {
  const { data, tier: loadTier } = await loadRawUpstreamCache(store, { l1TtlSec: UPSTREAM_L1_TTL_SEC });
  const { wd, wp, tv, url: urlMap } = data;
  const loadedCounts = {
    wd: Object.keys(wd).length,
    wp: Object.keys(wp).length,
    tv: Object.keys(tv).length,
    url: Object.keys(urlMap).length,
  };

  const deadUrls = new Set();
  for (const [u, entry] of Object.entries(urlMap)) {
    if (!entry.ok) deadUrls.add(u);
  }

  let wdHits = 0, wdMisses = 0;
  let wpHits = 0, wpMisses = 0;
  let tvHits = 0, tvMisses = 0;
  let probesUsed = 0, deferredCount = 0;
  let dirty = false;
  let lastFlush = null;
  const inFlight = new Map();
  const probeDetails = [];

  const getWd = (qid) => {
    if (!qid) return null;
    const hit = wd[qid];
    if (hit) { wdHits++; return hit; }
    wdMisses++;
    return null;
  };

  const setWd = (qid, entity) => {
    if (!qid || !/^Q\d+$/.test(qid) || !entity) return;
    const compact = compactWikidataEntity(entity);
    if (!compact) return;
    wd[qid] = { ...compact, ts: Date.now() };
    dirty = true;
  };

  const wpKey = (lang, title) => `${lang}:${title}`;

  const getWiki = (lang, title) => {
    if (!lang || !title) return undefined;
    const key = wpKey(lang, title);
    if (Object.prototype.hasOwnProperty.call(wp, key)) {
      wpHits++;
      return wp[key]; // { thumbUrl: string|null, fullUrl?: string|null, ts }
    }
    wpMisses++;
    return undefined; // undefined = cache miss (distinct from { thumbUrl: null } = cached negative)
  };

  const setWiki = (lang, title, info) => {
    if (!lang || !title) return;
    const key = wpKey(lang, title);
    wp[key] = {
      thumbUrl: info?.thumbUrl || null,
      ...(info?.fullUrl && info.fullUrl !== info.thumbUrl ? { fullUrl: info.fullUrl } : {}),
      ts: Date.now(),
    };
    dirty = true;
  };

  const getTv = (lookupKey) => {
    if (!lookupKey) return undefined;
    if (Object.prototype.hasOwnProperty.call(tv, lookupKey)) {
      tvHits++;
      return tv[lookupKey];
    }
    tvMisses++;
    return undefined;
  };

  const setTv = (lookupKey, info) => {
    if (!lookupKey) return;
    tv[lookupKey] = info?.thumbUrl ? {
      thumbUrl: info.thumbUrl,
      ...(info.fullUrl && info.fullUrl !== info.thumbUrl ? { fullUrl: info.fullUrl } : {}),
      ...(info.backgroundUrl ? { backgroundUrl: info.backgroundUrl } : {}),
      source: info.source || 'tvmaze',
      ts: Date.now(),
    } : { thumbUrl: null, ts: Date.now() };
    dirty = true;
  };

  const probeUrl = async (rawUrl) => {
    if (!rawUrl || !isAllowedCoverUrl(rawUrl)) return false;
    const cached = urlMap[rawUrl];
    if (cached) return Boolean(cached.ok);
    if (inFlight.has(rawUrl)) return inFlight.get(rawUrl);
    if (probesUsed >= maxProbes) {
      deferredCount++;
      return true;
    }
    probesUsed++;
    const t0 = Date.now();
    const p = (async () => {
      const res = await headCheck(rawUrl);
      const ms = Date.now() - t0;
      if (res.status === 0 || res.status === 429 || res.status >= 500) {
        probeDetails.push({ url: rawUrl, status: res.status, ok: true, ms, saved: false });
        return true;
      }
      const ok = res.ok ? 1 : 0;
      urlMap[rawUrl] = { ok, ts: Date.now() };
      if (!ok) deadUrls.add(rawUrl);
      else deadUrls.delete(rawUrl);
      dirty = true;
      probeDetails.push({ url: rawUrl, status: res.status, ok: Boolean(ok), ms, saved: true });
      return Boolean(ok);
    })().finally(() => { inFlight.delete(rawUrl); });
    inFlight.set(rawUrl, p);
    return p;
  };

  const flush = async () => {
    if (!dirty || !store?.putJson) {
      lastFlush = { skipped: true, dirty, hasPut: Boolean(store?.putJson) };
      return false;
    }
    dirty = false;
    const payload = pruneStore({ wd, wp, tv, url: urlMap }, Date.now());
    try {
      lastFlush = (await store.putJson(UPSTREAM_CACHE_KV_KEY, payload, {
        l1TtlSec: UPSTREAM_L1_TTL_SEC,
        kvTtlSec: 7 * 86400,
      })) || { ok: true };
    } catch (err) {
      lastFlush = { err: err?.message || String(err) };
    }
    return true;
  };

  return {
    deadUrls,
    getWd,
    setWd,
    getWiki,
    setWiki,
    getTv,
    setTv,
    probeUrl,
    isKnown: (u) => Boolean(u && urlMap[u]),
    isKnownOk: (u) => Boolean(u && urlMap[u]?.ok === 1),
    isKnownDead: (u) => Boolean(u && urlMap[u]?.ok === 0),
    flush,
    stats: () => ({
      loadTier,
      loaded: loadedCounts,
      wd: { hits: wdHits, misses: wdMisses, total: Object.keys(wd).length },
      wp: { hits: wpHits, misses: wpMisses, total: Object.keys(wp).length },
      tv: { hits: tvHits, misses: tvMisses, total: Object.keys(tv).length },
      probed: probesUsed,
      deferred: deferredCount,
      maxProbes,
      totalUrlsCached: Object.keys(urlMap).length,
      flush: lastFlush,
      details: probeDetails,
    }),
  };
}

/**
 * Records dead/alive image URLs in `upstream-cache:v1` (`url` map ONLY — NEVER evicts `wd`, `wp`, or `tv`).
 */
export async function recordDeadCoverUrls(store, rawUrls, { probe = false } = {}) {
  if (!store?.getJson || !store?.putJson) return { recorded: [], cleared: [], flush: null };
  const uniq = Array.from(new Set((rawUrls || []).filter(isAllowedCoverUrl)));
  if (!uniq.length) return { recorded: [], cleared: [], flush: null };

  const now = Date.now();
  const { data } = await loadRawUpstreamCache(store, { l1TtlSec: 0 });
  const { wd, wp, tv, url: urlMap } = data;

  const recorded = [];
  const cleared = [];
  let changed = false;

  if (probe) {
    await Promise.all(uniq.map(async (u) => {
      const res = await headCheckImage(u);
      if (res.status === 0 || res.status === 429 || res.status >= 500) return;
      if (!res.ok) {
        urlMap[u] = { ok: 0, ts: now };
        recorded.push(u);
        changed = true;
      } else {
        urlMap[u] = { ok: 1, ts: now };
        cleared.push(u);
        changed = true;
      }
    }));
  } else {
    for (const u of uniq) {
      urlMap[u] = { ok: 0, ts: now };
      recorded.push(u);
      changed = true;
    }
  }

  let flush = { skipped: true, changed };
  if (changed) {
    flush = await store.putJson(
      UPSTREAM_CACHE_KV_KEY,
      pruneStore({ wd, wp, tv, url: urlMap }, now),
      { l1TtlSec: UPSTREAM_L1_TTL_SEC, kvTtlSec: 7 * 86400 }
    );
  }
  return { recorded, cleared, flush };
}

export async function loadDeadCoverUrls(store) {
  const { data } = await loadRawUpstreamCache(store, { l1TtlSec: UPSTREAM_L1_TTL_SEC });
  const dead = new Set();
  for (const [u, entry] of Object.entries(data.url)) {
    if (!entry.ok) dead.add(u);
  }
  return dead;
}
