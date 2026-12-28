// site/js/yew/cover-art.js
// Single authoritative isomorphic cover art resolver shared 1:1 across Entity pages,
// Edge SSR (ssr.js), Queues/Search (/api/yew/covers), and Home (home.js):
//   1. Deterministic (Steam P1733 -> Metahub P345 -> CoverArtArchive P436 -> OpenLibrary P648/P212)
//   2. TVmaze (public, keyless) / user-keyed TVDB v4 (when configured)
//   3. Wikipedia pageimages (enwiki -> alphabetical *wiki)
//   4. Wikimedia Commons (P18 / P154)
//   5. 2-hop parent walk (P4908 season -> P179 series -> P361 part of)
// Upstream inputs (Wikidata, Wikipedia, TVmaze, image HEAD) are cached per-unit via `upstreamCache`.

import { buildEntitySlug, formatEntityPath } from './router.js';
import { createTvdbCoverProvider } from './tvdb-covers.js';

function commonsFileUrl(fileName, width = 600) {
  const clean = fileName.replace(/^File:/i, '').replace(/ /g, '_');
  const base = `https://commons.wikimedia.org/wiki/Special:FilePath/${encodeURIComponent(clean)}`;
  return width ? `${base}?width=${width}` : base;
}

function firstStringClaim(entity, pid) {
  const claims = entity?.claims?.[pid];
  if (!Array.isArray(claims)) return null;
  const preferred = claims.find(s => s?.rank === 'preferred') || claims.find(s => s?.rank !== 'deprecated') || claims[0];
  const val = preferred?.mainsnak?.datavalue?.value;
  if (typeof val === 'string' && val.trim()) return val.trim();
  for (const c of claims) {
    const v = c?.mainsnak?.datavalue?.value;
    if (typeof v === 'string' && v.trim()) return v.trim();
  }
  return null;
}

/**
 * SINGLE authoritative cover-priority selector used by Entity pages, Search (/api/yew/covers), and Home (home.js).
 * Priority: Deterministic (Metahub/Steam/CAA/OL) -> Wikipedia (enwiki / *wiki) -> Commons (P18/P154).
 * Returns the ordered live candidates list (and top { url, source }).
 */
export function pickCoverCandidates({ entity, wiki = null, det = undefined, thumbWidth = 320, size = 'small', deadUrls = null } = {}) {
  const isDead = (u) => Boolean(u && deadUrls?.has?.(u));
  const resolvedDet = det !== undefined ? det : getDeterministicCoverFromClaims(entity, { size });
  const p18 = firstStringClaim(entity, 'P18') || firstStringClaim(entity, 'P154');
  const commonsUrl = p18 ? commonsFileUrl(p18, thumbWidth) : '';
  const wikiUrl = typeof wiki === 'string' ? wiki : (wiki?.url || wiki?.thumbUrl || '');
  const wikiSource = typeof wiki === 'string' ? 'wiki' : (wiki?.source || 'wiki');

  const out = [];
  if (resolvedDet?.thumbUrl && !isDead(resolvedDet.thumbUrl)) {
    out.push({ url: resolvedDet.thumbUrl, source: resolvedDet.source });
  }
  if (wikiUrl && !isDead(wikiUrl)) {
    out.push({ url: wikiUrl, source: wikiSource });
  }
  if (commonsUrl && !isDead(commonsUrl)) {
    out.push({ url: commonsUrl, source: 'commons' });
  }
  return out;
}

export function pickCoverFromSources(opts = {}) {
  const cands = pickCoverCandidates(opts);
  return cands[0] || { url: '', source: '' };
}

/**
 * Pure, synchronous, 0-API-call deterministic cover URL lookup from Wikidata claims.
 * Shared by Search (/api/yew/covers), Home (home.js), and entity cover-art probing.
 * Priority: Steam (P1733) -> Metahub (P345 IMDb) -> CoverArtArchive (P436) -> OpenLibrary (P648/P212).
 */
export function getDeterministicCoverFromClaims(entity, { size = 'small' } = {}) {
  if (!entity?.claims) return null;
  const isLarge = size === 'large';

  // Video games: Steam CDN via Steam App ID (P1733) — checked before IMDb because many games also have P345 (which 404s on Metahub)
  const steamId = firstStringClaim(entity, 'P1733');
  if (steamId && /^\d+$/.test(steamId)) {
    return {
      thumbUrl: `https://shared.fastly.steamstatic.com/store_item_assets/steam/apps/${steamId}/library_600x900.jpg`,
      fullUrl: `https://shared.fastly.steamstatic.com/store_item_assets/steam/apps/${steamId}/library_600x900_2x.jpg`,
      backgroundUrl: `https://shared.fastly.steamstatic.com/store_item_assets/steam/apps/${steamId}/library_hero.jpg`,
      source: 'steam',
      sourceUrl: `https://store.steampowered.com/app/${steamId}/`,
    };
  }

  // Films & TV: Metahub CDN via IMDb title ID (P345) — use /poster/medium/ uniformly so Home/Search/Entity share the same URL & SW cache (Metahub caches size buckets independently)
  const imdbId = firstStringClaim(entity, 'P345');
  if (imdbId && /^tt\d+$/i.test(imdbId)) {
    return {
      thumbUrl: `https://live.metahub.space/poster/medium/${encodeURIComponent(imdbId)}/img`,
      fullUrl: `https://live.metahub.space/poster/large/${encodeURIComponent(imdbId)}/img`,
      backgroundUrl: `https://live.metahub.space/background/medium/${encodeURIComponent(imdbId)}/img`,
      source: 'metahub',
      sourceUrl: `https://www.imdb.com/title/${encodeURIComponent(imdbId)}/`,
    };
  }

  // Music albums / releases: MusicBrainz Cover Art Archive via release-group ID (P436)
  const mbid = firstStringClaim(entity, 'P436');
  if (mbid && /^[0-9a-f-]{32,40}$/i.test(mbid)) {
    return {
      thumbUrl: `https://coverartarchive.org/release-group/${encodeURIComponent(mbid)}/front-${isLarge ? '500' : '250'}`,
      fullUrl: `https://coverartarchive.org/release-group/${encodeURIComponent(mbid)}/front-500`,
      backgroundUrl: null,
      source: 'coverartarchive',
      sourceUrl: `https://musicbrainz.org/release-group/${encodeURIComponent(mbid)}`,
    };
  }

  // Books: Open Library Covers via Open Library ID (P648) or ISBN-13 (P212)
  const olid = firstStringClaim(entity, 'P648');
  if (olid && /^OL\d+[WM]$/i.test(olid)) {
    return {
      thumbUrl: `https://covers.openlibrary.org/b/olid/${encodeURIComponent(olid)}-${isLarge ? 'L' : 'M'}.jpg?default=false`,
      fullUrl: `https://covers.openlibrary.org/b/olid/${encodeURIComponent(olid)}-L.jpg?default=false`,
      backgroundUrl: null,
      source: 'openlibrary',
      sourceUrl: `https://openlibrary.org/works/${encodeURIComponent(olid)}`,
    };
  }
  const isbn13 = firstStringClaim(entity, 'P212');
  if (isbn13) {
    const cleanIsbn = isbn13.replace(/[^0-9X]/gi, '');
    if (cleanIsbn.length === 13 || cleanIsbn.length === 10) {
      return {
        thumbUrl: `https://covers.openlibrary.org/b/isbn/${encodeURIComponent(cleanIsbn)}-${isLarge ? 'L' : 'M'}.jpg?default=false`,
        fullUrl: `https://covers.openlibrary.org/b/isbn/${encodeURIComponent(cleanIsbn)}-L.jpg?default=false`,
        backgroundUrl: null,
        source: 'openlibrary',
        sourceUrl: `https://openlibrary.org/isbn/${encodeURIComponent(cleanIsbn)}`,
      };
    }
  }

  return null;
}

function firstItemClaim(entity, pid) {
  const claims = entity?.claims?.[pid];
  if (!Array.isArray(claims)) return null;
  for (const c of claims) {
    const val = c?.mainsnak?.datavalue?.value;
    if (val && typeof val === 'object' && val['entity-type'] === 'item' && val.id) {
      return val.id;
    }
  }
  return null;
}

function getParentQids(entity) {
  const out = [];
  for (const pid of ['P4908', 'P179', 'P361']) {
    const id = firstItemClaim(entity, pid);
    if (id && !out.includes(id)) out.push(id);
  }
  return out;
}

export function createCoverArtService({ transport, cache = null, getTvdbKey = null, probeUrl: externalProbeUrl = null, upstreamCache = null } = {}) {
  const tvdb = createTvdbCoverProvider({ transport, cache, getTvdbKey });
  const reportedDead = new Set();

  function reportDeadCoverUrl(url) {
    if (!url || reportedDead.has(url) || typeof window === 'undefined' || typeof fetch !== 'function') return;
    reportedDead.add(url);
    fetch('/api/yew/cover-dead', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url }),
    }).catch(() => {});
  }

  async function probeImageOk(url) {
    if (externalProbeUrl) return externalProbeUrl(url);
    if (upstreamCache?.probeUrl) return upstreamCache.probeUrl(url);
    if (!url || !transport) return false;
    try {
      const res = await transport(url, { method: 'HEAD' });
      const ct = (res.headers?.get?.('content-type') || '').toLowerCase();
      const ok = res.ok && (!ct || ct.startsWith('image/'));
      if (!ok) reportDeadCoverUrl(url);
      return ok;
    } catch {
      reportDeadCoverUrl(url);
      return false;
    }
  }

  const memCovers = new Map(); // tab-lifetime QID -> { url } (no cross-reload stale cache)

  async function resolveCover(entity) {
    if (!entity || !transport) return null;
    const qid = entity.id || '_single';
    const tvdbKey = (typeof getTvdbKey === 'function' ? getTvdbKey() : '')?.trim() || '';
    const batch = await resolveCoversBatch(
      { [qid]: entity },
      {
        transport,
        size: 'large',
        thumbWidth: 600,
        deadUrls: upstreamCache?.deadUrls || null,
        probeUrl: probeImageOk,
        upstreamCache,
        tvdbProvider: tvdb,
        tvdbKey,
        includeBackdrop: true,
      }
    ).catch(() => ({}));
    const hit = batch[qid];
    if (!hit?.url) return null;
    if (entity.id) memCovers.set(entity.id, { url: hit.url });
    return {
      thumbUrl: hit.url,
      fullUrl: hit.fullUrl || hit.url,
      backgroundUrl: hit.backgroundUrl || null,
      source: hit.source,
      sourceUrl: hit.sourceUrl || undefined,
      ...(hit.viaDepth ? { viaDepth: hit.viaDepth } : {}),
      ...(hit.viaQid ? { viaQid: hit.viaQid } : {}),
      ...(hit.viaLabel ? { viaLabel: hit.viaLabel } : {}),
      ...(hit.viaPath ? { viaPath: hit.viaPath } : {}),
      ...(hit.viaRel ? { viaRel: hit.viaRel } : {}),
    };
  }

  async function getCachedCoverUrl(qid) {
    if (!qid) return null;
    const tvdbKey = (typeof getTvdbKey === 'function' ? getTvdbKey() : '')?.trim() || '';
    if (tvdbKey) {
      const synced = typeof window !== 'undefined' ? window.yew?.settingsSync?.getSyncedTvdbCover?.(qid) : null;
      if (synced) {
        const url = synced.thumbUrl || synced.fullUrl || synced.backgroundUrl;
        if (url) return { url, isTvdb: true };
      }
    }
    const mem = memCovers.get(qid);
    return mem?.url ? { url: mem.url, isTvdb: false } : null;
  }

  const resolveTvdbThumb = tvdb.resolveTvdbThumb;

  function cacheResolvedCover(qid, c) {
    if (!qid || !c?.url) return;
    memCovers.set(qid, { url: c.url });
  }

  function getMemoryCachedCover(qid) {
    return qid ? (memCovers.get(qid) || null) : null;
  }

  /**
   * Single canonical DOM cover hydrator for all list/grid pages (Queues, Search, etc.).
   * Reads [data-cover-qid] slots, paints from tab-lifetime memCovers first, then resolves
   * remaining QIDs via /api/yew/covers (backed directly by cover-probe:v1 KV) and falls through
   * to the exact same isomorphic resolveCoversBatch() in the browser if CF probe budget deferred.
   */
  async function hydrateCoverSlots(container, { shouldContinue = null } = {}) {
    if (!container || typeof document === 'undefined') return;
    const slots = Array.from(container.querySelectorAll('[data-cover-qid]'));
    const unique = Array.from(new Set(
      slots.map(el => el.getAttribute('data-cover-qid') || '').filter(q => /^Q\d+$/.test(q))
    ));
    if (!unique.length) return;

    const tHydrate0 = Date.now();
    const logOp = (msg) => window.yew?.debug?.logOp?.(msg);
    const recordSlot = (patch) => window.yew?.debug?.recordSlot?.('coverArt', patch);
    const okToPaint = () => (typeof shouldContinue === 'function' ? shouldContinue() : true);
    let imgLoaded = 0;
    let imgErrored = 0;
    let imgSlow = 0;
    let imgTotal = 0;
    const shortUrl = (u) => {
      try { const p = new URL(u); return `${p.host}${p.pathname.slice(0, 48)}`; } catch { return String(u || '').slice(0, 60); }
    };
    const updateSlot = (status = 'ok', extra = '') => {
      const slowPart = imgSlow ? `, ${imgSlow} slow` : '';
      recordSlot({
        status,
        durationMs: Date.now() - tHydrate0,
        detail: `${imgLoaded}/${imgTotal} imgs (${imgErrored} err${slowPart}) · ${unique.length} qids${extra ? ` · ${extra}` : ''}`,
      });
    };

    const applyCover = (qid, coverObj) => {
      const url = typeof coverObj === 'string' ? coverObj : coverObj?.url;
      if (!url) return;
      memCovers.set(qid, { url });
      if (!okToPaint()) return;
      container.querySelectorAll(`[data-cover-qid="${qid}"]`).forEach((slot) => {
        if (slot.querySelector('img')) return;
        imgTotal++;
        const tImg0 = Date.now();
        const img = document.createElement('img');
        img.src = url;
        img.alt = '';
        img.loading = 'lazy';
        img.decoding = 'async';
        img.addEventListener('load', () => {
          imgLoaded++;
          const dt = Date.now() - tImg0;
          if (dt >= 500) imgSlow++;
          if (imgLoaded + imgErrored >= imgTotal) updateSlot(imgErrored ? 'degraded' : 'ok');
        }, { once: true });
        let reprocessed = false;
        img.addEventListener('error', async () => {
          imgErrored++;
          logOp(`COVERS img ERR ${qid} ${shortUrl(url)} (${Date.now() - tImg0}ms) -> /api/yew/cover-dead`);
          updateSlot('degraded', `err=${shortUrl(url)}`);
          reportDeadCoverUrl(url);
          memCovers.delete(qid);
          img.remove();
          if (reprocessed || !okToPaint() || !transport) return;
          reprocessed = true;
          try {
            const tRe0 = Date.now();
            const wdRes = await fetch(
              `https://www.wikidata.org/w/api.php?action=wbgetentities&ids=${encodeURIComponent(qid)}&props=claims|sitelinks&format=json&origin=*`
            );
            if (!wdRes.ok) return;
            const wdJson = await wdRes.json();
            const resolved = await resolveCoversBatch(wdJson?.entities || {}, {
              transport,
              size: 'small',
              thumbWidth: 240,
              deadUrls: new Set([url]),
              probeUrl: probeImageOk,
            });
            const fresh = resolved?.[qid];
            logOp(`COVERS reprocess ${qid}: ${fresh?.url ? `${fresh.source} ${shortUrl(fresh.url)}` : 'none'} (${Date.now() - tRe0}ms)`);
            if (fresh?.url && fresh.url !== url) {
              cacheResolvedCover(qid, fresh);
              applyCover(qid, fresh);
            }
          } catch {}
        }, { once: true });
        slot.appendChild(img);
        slot.classList.add('has-img');
      });
    };

    const missing = [];
    let memHits = 0;
    await Promise.all(unique.map(async (qid) => {
      const mem = memCovers.get(qid);
      if (mem) { memHits++; applyCover(qid, mem); return; }
      try {
        const cached = await getCachedCoverUrl(qid);
        if (cached?.url) { memHits++; applyCover(qid, cached); }
        else missing.push(qid);
      } catch {
        missing.push(qid);
      }
    }));

    logOp(`COVERS hydrate(${unique.length} qids): mem=${memHits}, fetch=${missing.length}`);
    recordSlot({ status: missing.length ? 'loading' : 'ok', detail: `mem=${memHits}, fetch=${missing.length}` });
    if (!missing.length || !okToPaint()) return;

    const stillMissing = [];
    for (let i = 0; i < missing.length; i += 25) {
      if (!okToPaint()) return;
      const chunk = missing.slice(i, i + 25);
      const tApi0 = Date.now();
      try {
        const res = await fetch(`/api/yew/covers?ids=${encodeURIComponent(chunk.join(','))}`);
        const wallMs = Date.now() - tApi0;
        if (!res.ok) {
          logOp(`COVERS /api/yew/covers(${chunk.length}) -> HTTP ${res.status} (${wallMs}ms)`);
          stillMissing.push(...chunk);
          continue;
        }
        const json = await res.json();
        const covers = json?.covers || {};
        const ps = json?.cacheStats || json?.probeStats || {};
        let found = 0;
        for (const qid of chunk) {
          const c = covers[qid];
          if (c?.url) {
            found++;
            applyCover(qid, c);
            cacheResolvedCover(qid, c);
          } else {
            stillMissing.push(qid);
          }
        }
        const fl = ps.flush ? ` flush=${JSON.stringify(ps.flush)}` : '';
        const wdInfo = ps.wd ? ` wd=${ps.wd.hits}h/${ps.wd.misses}m(${ps.wd.total})` : '';
        const wpInfo = ps.wp ? ` wp=${ps.wp.hits}h/${ps.wp.misses}m(${ps.wp.total})` : '';
        const tvInfo = ps.tv ? ` tv=${ps.tv.hits}h/${ps.tv.misses}m(${ps.tv.total})` : '';
        logOp(`COVERS /api/yew/covers(${chunk.length}) -> 200 (wall=${wallMs}ms, srv=${json?.durationMs ?? '?'}ms, found=${found}/${chunk.length}, tier=${ps.loadTier || '?'}${wdInfo}${wpInfo}${tvInfo}, urls=${ps.totalUrlsCached ?? '?'}, probed=${ps.probed ?? 0}, deferred=${ps.deferred ?? 0}${fl})`);
        if (Array.isArray(ps.details) && ps.details.length) {
          const topSlow = [...ps.details].sort((a, b) => (b.ms || 0) - (a.ms || 0)).slice(0, 6);
          for (const d of topSlow) {
            logOp(`COVERS probe ${shortUrl(d.url)} -> HTTP ${d.status} ok=${d.ok} saved=${d.saved} (${d.ms}ms)`);
          }
        }
      } catch (err) {
        logOp(`COVERS /api/yew/covers(${chunk.length}) ERR (${Date.now() - tApi0}ms): ${err?.message || err}`);
        stillMissing.push(...chunk);
      }
    }

    // If Cloudflare couldn't resolve any items (e.g. cold cache / subrequest budget), run the EXACT same
    // isomorphic resolveCoversBatch() in the browser with probeImageOk (which also warms cover-probe:v1 KV).
    if (stillMissing.length && okToPaint() && transport) {
      for (let i = 0; i < stillMissing.length; i += 25) {
        if (!okToPaint()) return;
        const chunk = stillMissing.slice(i, i + 25);
        const tBr0 = Date.now();
        try {
          const wdRes = await fetch(
            `https://www.wikidata.org/w/api.php?action=wbgetentities&ids=${encodeURIComponent(chunk.join('|'))}&props=claims|sitelinks&format=json&origin=*`
          );
          if (!wdRes.ok) continue;
          const wdJson = await wdRes.json();
          const resolved = await resolveCoversBatch(wdJson?.entities || {}, {
            transport,
            size: 'small',
            thumbWidth: 240,
            probeUrl: probeImageOk,
          });
          let found = 0;
          for (const qid of chunk) {
            const c = resolved?.[qid];
            if (c?.url) {
              found++;
              applyCover(qid, c);
              cacheResolvedCover(qid, c);
            }
          }
          logOp(`COVERS browser-resolve(${chunk.length}): found=${found}/${chunk.length} (${Date.now() - tBr0}ms)`);
        } catch (err) {
          logOp(`COVERS browser-resolve(${chunk.length}) ERR: ${err?.message || err}`);
        }
      }
    }
    updateSlot(imgLoaded + imgErrored >= imgTotal ? 'ok' : 'loading');
  }

  return {
    resolveCover,
    getCachedCoverUrl,
    resolveTvdbThumb,
    cacheResolvedCover,
    getMemoryCachedCover,
    hydrateCoverSlots,
  };
}

/**
 * Stateless public cover resolver for SSR / Edge Workers (no client cache, no private TVDB keys).
 * Uses the exact same waterfall as client cover-art.js so SSR and client are 1:1.
 */
export async function resolvePublicCover(entity, { transport, probeUrl = null, upstreamCache = null } = {}) {
  if (!entity || !transport) return null;
  const svc = createCoverArtService({ transport, probeUrl, upstreamCache });
  const hit = await svc.resolveCover(entity, { force: true });
  if (!hit) return null;
  return {
    url: hit.thumbUrl || hit.fullUrl || '',
    fullUrl: hit.fullUrl || hit.thumbUrl || '',
    backgroundUrl: hit.backgroundUrl || undefined,
    source: hit.source || 'public',
    sourceUrl: hit.sourceUrl || (hit.pageTitle ? `https://${(hit.source || 'enwiki').replace(/wiki$/, '')}.wikipedia.org/wiki/${encodeURIComponent(hit.pageTitle.replace(/ /g, '_'))}` : undefined),
    ...(hit.viaQid ? { viaQid: hit.viaQid, viaLabel: hit.viaLabel || '', viaPath: hit.viaPath || '', viaRel: hit.viaRel || 'parent' } : {}),
  };
}

/**
 * Single batched public cover resolver shared by Entity, SSR, Queues/Search (/api/yew/covers), and Home.
 * Priority: Deterministic (Steam/Metahub/CAA/OpenLibrary) -> TVmaze/TVDB -> Wikipedia (enwiki/*wiki) -> Commons -> 2-hop parent.
 * Caches ONLY individual upstream inputs via `upstreamCache` (Wikidata, Wikipedia, TVmaze, image HEAD) and batches only misses.
 */
export async function resolveCoversBatch(entitiesByQid, { transport, fetchJson, coverCache = null, size = 'small', thumbWidth = 600, deadUrls = null, maxParentDepth = 2, probeUrl = null, upstreamCache = null, tvdbProvider = null, tvdbKey = '', includeBackdrop = false, _visited = null } = {}) {
  const covers = {};
  const entries = Object.entries(entitiesByQid || {}).filter(([, e]) => e && e.missing === undefined);
  if (!entries.length) return covers;
  const effectiveDeadUrls = deadUrls || upstreamCache?.deadUrls || null;
  const effectiveProbeUrl = probeUrl || upstreamCache?.probeUrl || null;

  const remaining = [];
  if (coverCache?.get) {
    const cachedList = await Promise.all(entries.map(async ([qid, ent]) => {
      try {
        const hit = await coverCache.get(qid);
        if (hit && (hit.url || hit.thumbUrl)) return [qid, ent, hit];
      } catch {}
      return [qid, ent, null];
    }));
    for (const [qid, ent, hit] of cachedList) {
      if (hit) {
        covers[qid] = {
          url: hit.url || hit.thumbUrl,
          source: hit.source || 'cache',
        };
      } else {
        remaining.push([qid, ent]);
      }
    }
  } else {
    remaining.push(...entries);
  }
  if (!remaining.length) return covers;

  const detByQid = new Map();
  const wikiThumbByQid = new Map();
  const commonsByQid = new Map();

  const getJson = async (url) => {
    if (fetchJson) return fetchJson(url);
    if (transport) {
      const res = await transport(url);
      if (!res.ok) return null;
      return res.json();
    }
    return null;
  };

  const fetchWikiLangBatch = async (lang, titleToQids, targetMap = wikiThumbByQid) => {
    const titles = Array.from(titleToQids.keys());
    if (!titles.length) return;
    const uncachedTitles = [];
    for (const t of titles) {
      if (upstreamCache?.getWiki) {
        const cached = upstreamCache.getWiki(lang, t);
        if (cached !== undefined) {
          if (cached?.thumbUrl) {
            for (const qid of (titleToQids.get(t) || [])) {
              if (!targetMap.has(qid)) {
                targetMap.set(qid, { url: cached.thumbUrl, fullUrl: cached.fullUrl || cached.thumbUrl, source: `${lang}wiki` });
              }
            }
          }
          continue;
        }
      }
      uncachedTitles.push(t);
    }
    if (!uncachedTitles.length || (!transport && !fetchJson)) return;
    for (let i = 0; i < uncachedTitles.length; i += 50) {
      const chunk = uncachedTitles.slice(i, i + 50);
      try {
        const wpUrl =
          `https://${lang}.wikipedia.org/w/api.php?action=query&prop=pageimages&piprop=thumbnail|original&pithumbsize=${thumbWidth}&pilicense=any&redirects=1&format=json&origin=*&titles=` +
          encodeURIComponent(chunk.join('|'));
        const json = await getJson(wpUrl);
        if (!json) continue;
        const query = json?.query || {};
        const canonToOrig = new Map();
        for (const t of chunk) canonToOrig.set(t, t);
        for (const n of query.normalized || []) {
          if (n.from && n.to) canonToOrig.set(n.to, canonToOrig.get(n.from) || n.from);
        }
        for (const r of query.redirects || []) {
          if (r.from && r.to) canonToOrig.set(r.to, canonToOrig.get(r.from) || r.from);
        }
        const foundOrigTitles = new Set();
        for (const page of Object.values(query.pages || {})) {
          const thumb = page?.thumbnail?.source || page?.original?.source || '';
          const full = page?.original?.source || thumb;
          if (!thumb) continue;
          const origTitle = canonToOrig.get(page.title) || page.title;
          foundOrigTitles.add(origTitle);
          upstreamCache?.setWiki?.(lang, origTitle, { thumbUrl: thumb, fullUrl: full });
          for (const qid of (titleToQids.get(origTitle) || [])) {
            if (!targetMap.has(qid)) {
              targetMap.set(qid, { url: thumb, fullUrl: full, source: `${lang}wiki` });
            }
          }
        }
        // Record negative results so imageless Wikipedia pages aren't re-queried on every reload
        for (const origTitle of chunk) {
          if (!foundOrigTitles.has(origTitle)) {
            upstreamCache?.setWiki?.(lang, origTitle, { thumbUrl: null });
          }
        }
      } catch {}
    }
  };

  // Collect deterministic claims, enwiki titles, & Commons fallbacks
  const enTitleToQids = new Map();
  for (const [qid, ent] of remaining) {
    const det = getDeterministicCoverFromClaims(ent, { size });
    if (det) detByQid.set(qid, det);
    const enTitle = ent.sitelinks?.enwiki?.title;
    if (enTitle) {
      if (!enTitleToQids.has(enTitle)) enTitleToQids.set(enTitle, []);
      enTitleToQids.get(enTitle).push(qid);
    }
    const p18 = firstStringClaim(ent, 'P18') || firstStringClaim(ent, 'P154');
    if (p18) commonsByQid.set(qid, commonsFileUrl(p18, thumbWidth));
  }

  // Batched enwiki pageimages
  await fetchWikiLangBatch('en', enTitleToQids);

  // ALL alternate *wiki languages for items still missing a verified Wikipedia image (ZERO arbitrary caps!)
  // Sorted by coverage count so the highest-yield languages run first in parallel waves.
  const otherLangMaps = new Map(); // lang -> Map<title, qid[]>
  const sitelinkCountByQid = new Map();
  for (const [qid, ent] of remaining) {
    if (wikiThumbByQid.has(qid)) continue;
    const altLinks = [];
    for (const [siteKey, sl] of Object.entries(ent.sitelinks || {})) {
      if (siteKey === 'enwiki' || !siteKey.endsWith('wiki') || siteKey === 'commonswiki') continue;
      const lang = siteKey.slice(0, -4).replace(/_/g, '-');
      if (!/^[a-z-]{2,12}$/.test(lang) || !sl?.title) continue;
      altLinks.push([lang, sl.title]);
    }
    sitelinkCountByQid.set(qid, altLinks.length || 999);
    for (const [lang, title] of altLinks) {
      if (!otherLangMaps.has(lang)) otherLangMaps.set(lang, new Map());
      const m = otherLangMaps.get(lang);
      if (!m.has(title)) m.set(title, []);
      m.get(title).push(qid);
    }
  }
  if (otherLangMaps.size) {
    // Strictly deterministic language order (alphabetical by lang code) so Home (N=50)
    // and Entity (N=1) ALWAYS select the exact same *wiki image regardless of batch composition or network race!
    const sortedLangs = Array.from(otherLangMaps.entries())
      .sort((a, b) => a[0].localeCompare(b[0]));
    for (let i = 0; i < sortedLangs.length; i += 6) {
      const wave = sortedLangs.slice(i, i + 6).map(([lang, m]) => {
        // Prune QIDs that already resolved in an earlier wave
        const needed = new Map();
        for (const [title, qids] of m.entries()) {
          const left = qids.filter(q => !wikiThumbByQid.has(q));
          if (left.length) needed.set(title, left);
        }
        return needed.size ? [lang, needed] : null;
      }).filter(Boolean);
      if (!wave.length) continue;
      // Collect each language's hits into its own map, then merge in strict sortedLangs order (zero race!)
      const waveResults = await Promise.all(wave.map(async ([lang, m]) => {
        const hits = new Map();
        await fetchWikiLangBatch(lang, m, hits);
        return hits;
      }));
      for (const hits of waveResults) {
        for (const [qid, hit] of hits.entries()) {
          if (!wikiThumbByQid.has(qid)) wikiThumbByQid.set(qid, hit);
        }
      }
    }
  }

  // Assemble final { url, source } in exact priority order:
  //   1. Deterministic (Steam / Metahub / CoverArtArchive / OpenLibrary)
  //   2. TVmaze (public, keyless) / user-keyed TVDB (when enabled)
  //   3. Wikipedia pageimages (enwiki / alphabetical *wiki)
  //   4. Wikimedia Commons (P18 / P154)
  const tvProvider = tvdbProvider || (transport ? createTvdbCoverProvider({ transport }) : null);
  const entByQid = new Map(remaining);
  const candEntries = remaining.map(([qid, ent]) => [
    qid,
    pickCoverCandidates({
      entity: ent,
      wiki: wikiThumbByQid.get(qid) || null,
      det: detByQid.get(qid) || null,
      thumbWidth,
      size,
      deadUrls: effectiveDeadUrls,
    }),
  ]);

  const getTvmazeLookupKey = (ent) => {
    const tvmazeId = firstStringClaim(ent, 'P8600');
    if (tvmazeId) return `tvmaze:${tvmazeId}`;
    const tvdbSeriesId = firstStringClaim(ent, 'P4835');
    if (tvdbSeriesId) return `tvdb:${tvdbSeriesId}`;
    const imdbId = firstStringClaim(ent, 'P345');
    const tvdbMovieId = firstStringClaim(ent, 'P12196');
    if (imdbId && !tvdbMovieId) return `imdb:${imdbId}`;
    return '';
  };

  const tryTvmazeOrTvdb = async (qid, ent) => {
    if (!ent) return null;
    const tvKey = getTvmazeLookupKey(ent);
    if (tvKey) {
      let cachedTv = upstreamCache?.getTv ? upstreamCache.getTv(tvKey) : undefined;
      if (cachedTv === undefined && tvProvider) {
        try {
          const m = await tvProvider.fetchTvmazeArtwork(ent);
          upstreamCache?.setTv?.(tvKey, m);
          cachedTv = m || { thumbUrl: null };
        } catch {
          cachedTv = null;
        }
      }
      if (cachedTv?.thumbUrl && !(effectiveDeadUrls && effectiveDeadUrls.has(cachedTv.thumbUrl))) {
        return {
          url: cachedTv.thumbUrl,
          fullUrl: cachedTv.fullUrl || cachedTv.thumbUrl,
          ...(cachedTv.backgroundUrl ? { backgroundUrl: cachedTv.backgroundUrl } : {}),
          source: cachedTv.source || 'tvmaze',
        };
      }
    }
    if (tvdbKey && tvProvider) {
      const synced = typeof window !== 'undefined' ? window.yew?.settingsSync?.getSyncedTvdbCover?.(qid) : null;
      if (synced?.thumbUrl && !(effectiveDeadUrls && effectiveDeadUrls.has(synced.thumbUrl))) {
        return { url: synced.thumbUrl, fullUrl: synced.fullUrl || synced.thumbUrl, backgroundUrl: synced.backgroundUrl || null, source: synced.source };
      }
      try {
        const t = await tvProvider.fetchTvdbArtwork(ent, tvdbKey);
        if (t?.thumbUrl && !(effectiveDeadUrls && effectiveDeadUrls.has(t.thumbUrl))) {
          if (typeof window !== 'undefined') window.yew?.settingsSync?.recordTvdbCover?.(qid, t);
          return { url: t.thumbUrl, fullUrl: t.fullUrl || t.thumbUrl, backgroundUrl: t.backgroundUrl || null, source: t.source };
        }
      } catch {}
    }
    return null;
  };

  await Promise.all(candEntries.map(async ([qid, cands]) => {
    const det = detByQid.get(qid) || null;
    const wikiHit = wikiThumbByQid.get(qid) || null;
    const detCands = cands.filter(c => !String(c.source || '').endsWith('wiki') && c.source !== 'commons');
    const wikiAndCommons = cands.filter(c => String(c.source || '').endsWith('wiki') || c.source === 'commons');

    // Optional backdrop probe (only when requested, sharing the exact same upstream probe cache)
    const resolveBg = async () => {
      if (!includeBackdrop || !det?.backgroundUrl) return null;
      if (effectiveDeadUrls && effectiveDeadUrls.has(det.backgroundUrl)) return null;
      const ok = effectiveProbeUrl ? await effectiveProbeUrl(det.backgroundUrl) : true;
      return ok ? det.backgroundUrl : null;
    };

    // Tier 1: Deterministic (Steam / Metahub / CAA / OpenLibrary)
    for (const cand of detCands) {
      if (!cand.url) continue;
      const ok = effectiveProbeUrl ? await effectiveProbeUrl(cand.url) : true;
      if (ok) {
        const backgroundUrl = await resolveBg();
        covers[qid] = {
          url: cand.url,
          fullUrl: (cand.source === det?.source && det?.fullUrl) ? det.fullUrl : cand.url,
          ...(backgroundUrl ? { backgroundUrl } : {}),
          source: cand.source,
          ...(cand.source === det?.source && det?.sourceUrl ? { sourceUrl: det.sourceUrl } : {}),
        };
        return;
      }
    }

    // Tier 2: TVmaze / user-keyed TVDB (right before Wikipedia & Commons)
    const tvHit = await tryTvmazeOrTvdb(qid, entByQid.get(qid));
    if (tvHit?.url) {
      if (!tvHit.backgroundUrl && includeBackdrop) {
        const backgroundUrl = await resolveBg();
        if (backgroundUrl) tvHit.backgroundUrl = backgroundUrl;
      }
      covers[qid] = tvHit;
      return;
    }

    // Tier 3 & 4: Wikipedia (*wiki) -> Commons
    for (const cand of wikiAndCommons) {
      if (!cand.url) continue;
      const isWikiApiUrl = String(cand.source || '').endsWith('wiki');
      const ok = (!effectiveProbeUrl || isWikiApiUrl) ? true : await effectiveProbeUrl(cand.url);
      if (ok) {
        const backgroundUrl = await resolveBg();
        covers[qid] = {
          url: cand.url,
          fullUrl: (isWikiApiUrl && wikiHit?.fullUrl) ? wikiHit.fullUrl : cand.url,
          ...(backgroundUrl ? { backgroundUrl } : {}),
          source: cand.source,
        };
        return;
      }
    }

    // If only a backdrop exists when includeBackdrop is requested, return it as cover+backdrop
    const bgOnly = await resolveBg();
    if (bgOnly) {
      covers[qid] = {
        url: bgOnly,
        fullUrl: bgOnly,
        backgroundUrl: bgOnly,
        source: det?.source || 'public',
        ...(det?.sourceUrl ? { sourceUrl: det.sourceUrl } : {}),
      };
    }
  }));

  // SINGLE parent walk (P4908 season -> P179 series -> P361 part of), up to maxParentDepth hops,
  // shared by Home, Search, Queues, and Entity pages (batches ONLY uncached parent QIDs!).
  if (maxParentDepth > 0 && (fetchJson || transport || upstreamCache?.getWd)) {
    const visited = _visited ? new Set(_visited) : new Set(Object.keys(entitiesByQid || {}));
    const missingWithParents = [];
    const parentQidsNeeded = new Set();
    for (const [qid, ent] of remaining) {
      if (covers[qid]?.url) continue;
      const parents = getParentQids(ent).filter(pq => !visited.has(pq));
      if (parents.length > 0) {
        missingWithParents.push([qid, parents]);
        for (const pq of parents) parentQidsNeeded.add(pq);
      }
    }
    if (parentQidsNeeded.size > 0) {
      const parentList = Array.from(parentQidsNeeded);
      const parentEnts = {};
      const uncachedParents = [];
      for (const pq of parentList) {
        const cachedEnt = upstreamCache?.getWd?.(pq);
        if (cachedEnt) parentEnts[pq] = cachedEnt;
        else uncachedParents.push(pq);
      }
      if (uncachedParents.length > 0 && (fetchJson || transport)) {
        for (let i = 0; i < uncachedParents.length; i += 50) {
          const chunk = uncachedParents.slice(i, i + 50);
          try {
            const url = `https://www.wikidata.org/w/api.php?action=wbgetentities&ids=${chunk.join('|')}&props=labels|claims|sitelinks&format=json&origin=*`;
            const json = await getJson(url);
            if (json?.entities) {
              for (const [pq, pe] of Object.entries(json.entities)) {
                if (pe && pe.missing === undefined) {
                  parentEnts[pq] = pe;
                  upstreamCache?.setWd?.(pq, pe);
                }
              }
            }
          } catch {}
        }
      }
      if (Object.keys(parentEnts).length > 0) {
        const nextVisited = new Set(visited);
        for (const pq of Object.keys(parentEnts)) nextVisited.add(pq);
        const parentCovers = await resolveCoversBatch(parentEnts, {
          transport,
          fetchJson,
          coverCache,
          size,
          thumbWidth,
          deadUrls: effectiveDeadUrls,
          probeUrl: effectiveProbeUrl,
          upstreamCache,
          tvdbProvider: tvProvider,
          tvdbKey,
          includeBackdrop,
          maxParentDepth: maxParentDepth - 1,
          _visited: nextVisited,
        });
        for (const [qid, parents] of missingWithParents) {
          for (const pq of parents) {
            const pc = parentCovers[pq];
            if (pc?.url) {
              const hopDepth = (pc.viaDepth || 0) + 1;
              const relLabel = hopDepth === 1 ? 'parent' : hopDepth === 2 ? 'grandparent' : `ancestor ×${hopDepth}`;
              const viaQid = pc.viaQid || pq;
              const pe = parentEnts[pq];
              const parentLabel = pe?.labels?.en?.value || Object.values(pe?.labels || {})[0]?.value || '';
              const parentYear = (() => {
                for (const pid of ['P577', 'P580', 'P571']) {
                  const t = pe?.claims?.[pid]?.[0]?.mainsnak?.datavalue?.value?.time;
                  const m = typeof t === 'string' && t.match(/^[+-]?(\d{4})/);
                  if (m) return m[1];
                }
                return '';
              })();
              const viaLabel = pc.viaLabel || parentLabel;
              const viaPath = pc.viaPath || formatEntityPath(viaQid, { slug: buildEntitySlug(viaLabel, parentYear) });
              const baseSource = String(pc.source || '').replace(/\s*\(via [^)]+\)/i, '');
              covers[qid] = {
                url: pc.url,
                ...(pc.fullUrl ? { fullUrl: pc.fullUrl } : {}),
                ...(pc.backgroundUrl ? { backgroundUrl: pc.backgroundUrl } : {}),
                source: `${baseSource} (via ${relLabel} ${viaQid})`,
                sourceUrl: pc.sourceUrl || undefined,
                viaDepth: hopDepth,
                viaQid,
                viaLabel,
                viaPath,
                viaRel: relLabel,
                inherited: true,
              };
              break;
            }
          }
        }
      }
    }
  }

  return covers;
}
