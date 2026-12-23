// functions/lib/cover-dead.js
// Single-KV-key negative cache for known-404 cover URLs (24h TTL per entry).
// Costs 1 cached L1/KV read on Home SSR so known-404 deterministic URLs (Metahub, Steam,
// OpenLibrary, CoverArtArchive) are skipped at SSR time — zero broken-image icon flash!

export const DEAD_COVER_KV_KEY = 'cover-dead:v1';
export const DEAD_COVER_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours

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

function pruneMap(map, now = Date.now()) {
  const clean = {};
  for (const [u, ts] of Object.entries(map || {})) {
    if (typeof ts === 'number' && (now - ts) < DEAD_COVER_TTL_MS && isAllowedCoverUrl(u)) {
      clean[u] = ts;
    }
  }
  return clean;
}

export async function loadDeadCoverUrls(store) {
  if (!store?.getJson) return new Set();
  try {
    const { value } = await store.getJson(DEAD_COVER_KV_KEY, { l1TtlSec: 60 });
    const clean = pruneMap(value);
    return new Set(Object.keys(clean));
  } catch {
    return new Set();
  }
}

async function headCheckStatus(url) {
  try {
    const res = await fetch(url, {
      method: 'HEAD',
      redirect: 'follow',
      headers: { 'User-Agent': 'ueue-cover-probe/0.1 (https://ueue.7ur.it)' },
    });
    return res.status;
  } catch {
    return 0;
  }
}

export async function recordDeadCoverUrls(store, rawUrls, { probe = false } = {}) {
  if (!store?.getJson || !store?.putJson) return { recorded: [], cleared: [] };
  const uniq = Array.from(new Set((rawUrls || []).filter(isAllowedCoverUrl)));
  if (!uniq.length) return { recorded: [], cleared: [] };

  const now = Date.now();
  const existingRes = await store.getJson(DEAD_COVER_KV_KEY, { l1TtlSec: 0 }).catch(() => ({ value: null }));
  const map = pruneMap(existingRes?.value, now);

  const recorded = [];
  const cleared = [];
  let changed = false;

  if (probe) {
    const checks = await Promise.all(uniq.map(async (u) => [u, await headCheckStatus(u)]));
    for (const [u, status] of checks) {
      if (status === 404 || status === 410) {
        if (!map[u]) changed = true;
        map[u] = now;
        recorded.push(u);
      } else if (status >= 200 && status < 300 && map[u]) {
        delete map[u];
        changed = true;
        cleared.push(u);
      }
    }
  } else {
    for (const u of uniq) {
      if (!map[u]) changed = true;
      map[u] = now;
      recorded.push(u);
    }
  }

  if (changed) {
    await store.putJson(DEAD_COVER_KV_KEY, map, { l1TtlSec: 60, kvTtlSec: 86400 }).catch(() => {});
  }
  return { recorded, cleared };
}
