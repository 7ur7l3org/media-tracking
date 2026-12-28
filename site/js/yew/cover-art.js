// site/js/yew/cover-art.js
// Single authoritative cover art provider waterfall shared 1:1 across client entity pages,
// Edge SSR (ssr.js), Search (/api/yew/covers), and Home (home.js):
//   1. Wikipedia (enwiki -> ALL other *wiki sitelinks) — identical poster everywhere!
//      (On entity pages, also grabs widescreen hero backdrop from Metahub P345 / Steam P1733 if available.)
//   2. Deterministic gap-fillers (Metahub P345, Steam P1733, CoverArtArchive P436, OpenLibrary P648/P212)
//   3. On-demand TV gap-fillers (entity pages only): TVmaze (P8600/P4835/P345) -> optional user-key TVDB v4
//   4. Fallbacks: Wikimedia Commons P18/P154 -> parent walk (P4908/P179/P361) / typographic card on Home

import { buildEntitySlug, formatEntityPath } from './router.js';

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
 */
export function pickCoverFromSources({ entity, wiki = null, det = undefined, thumbWidth = 320, size = 'small', deadUrls = null } = {}) {
  const isDead = (u) => Boolean(u && deadUrls?.has?.(u));
  const resolvedDet = det !== undefined ? det : getDeterministicCoverFromClaims(entity, { size });
  const p18 = firstStringClaim(entity, 'P18') || firstStringClaim(entity, 'P154');
  const commonsUrl = p18 ? commonsFileUrl(p18, thumbWidth) : '';
  const wikiUrl = typeof wiki === 'string' ? wiki : (wiki?.url || wiki?.thumbUrl || '');
  const wikiSource = typeof wiki === 'string' ? 'wiki' : (wiki?.source || 'wiki');

  const detUrl = (resolvedDet?.thumbUrl && !isDead(resolvedDet.thumbUrl)) ? resolvedDet.thumbUrl : '';
  const liveWikiUrl = (wikiUrl && !isDead(wikiUrl)) ? wikiUrl : '';
  const liveCommonsUrl = (commonsUrl && !isDead(commonsUrl)) ? commonsUrl : '';

  if (detUrl) {
    return {
      url: detUrl,
      fallbackUrl: liveWikiUrl || liveCommonsUrl || '',
      fallbackSource: liveWikiUrl ? wikiSource : (liveCommonsUrl ? 'commons' : ''),
      source: resolvedDet.source,
    };
  }
  if (liveWikiUrl) {
    return {
      url: liveWikiUrl,
      fallbackUrl: liveCommonsUrl || '',
      fallbackSource: liveCommonsUrl ? 'commons' : '',
      source: wikiSource,
    };
  }
  if (liveCommonsUrl) {
    return {
      url: liveCommonsUrl,
      fallbackUrl: '',
      fallbackSource: '',
      source: 'commons',
    };
  }
  return { url: '', fallbackUrl: '', fallbackSource: '', source: '' };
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

export function createCoverArtService({ transport, cache = null, getTvdbKey = null, probeUrl: externalProbeUrl = null } = {}) {
  // In-memory TVDB JWT cache keyed by apiKey (valid ~1 month, refresh every 12h)
  const tvdbTokens = new Map(); // apiKey -> { token, expiresAt }

  async function getTvdbToken(apiKey) {
    const cached = tvdbTokens.get(apiKey);
    if (cached && cached.expiresAt > Date.now()) return cached.token;
    const res = await transport('https://api4.thetvdb.com/v4/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ apikey: apiKey }),
      timeoutMs: 8000,
    });
    if (!res.ok) throw new Error(`TVDB login HTTP ${res.status}`);
    const json = await res.json();
    const token = json?.data?.token;
    if (!token) throw new Error('TVDB login returned no token');
    tvdbTokens.set(apiKey, { token, expiresAt: Date.now() + 12 * 3600_000 });
    return token;
  }

  async function fetchTvdbArtwork(entity, apiKey) {
    const movieId = firstStringClaim(entity, 'P12196');
    const seriesId = firstStringClaim(entity, 'P4835');
    if (!movieId && !seriesId) return null;

    const kind = movieId ? 'movies' : 'series';
    const id = movieId || seriesId;
    const bgType = movieId ? 15 : 3; // TVDB artwork type: 15 = movie background, 3 = series background

    const token = await getTvdbToken(apiKey);
    const res = await transport(`https://api4.thetvdb.com/v4/${kind}/${encodeURIComponent(id)}/extended`, {
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
      timeoutMs: 8000,
    });
    if (!res.ok) return null;
    const json = await res.json();
    const rec = json?.data;
    if (!rec) return null;

    const poster = rec.image || null;
    const artworks = Array.isArray(rec.artworks) ? rec.artworks : [];
    const bg = artworks
      .filter(a => a && a.type === bgType && a.image)
      .sort((a, b) => (b.score || 0) - (a.score || 0))[0]?.image || null;

    if (!poster && !bg) return null;
    return {
      thumbUrl: poster,
      fullUrl: poster || bg,
      backgroundUrl: bg,
      source: movieId ? 'tvdb-movie' : 'tvdb-series',
    };
  }

  async function fetchTvmazeArtwork(entity) {
    const tvmazeId = firstStringClaim(entity, 'P8600');
    const tvdbSeriesId = firstStringClaim(entity, 'P4835');
    const imdbId = firstStringClaim(entity, 'P345');
    const tvdbMovieId = firstStringClaim(entity, 'P12196');
    if (!tvmazeId && !tvdbSeriesId && (!imdbId || tvdbMovieId)) return null;

    let show = null;
    const tryJson = async (url) => {
      try {
        const res = await transport(url, { timeoutMs: 5000 });
        if (!res.ok) return null;
        return await res.json();
      } catch {
        return null;
      }
    };
    if (tvmazeId) show = await tryJson(`https://api.tvmaze.com/shows/${encodeURIComponent(tvmazeId)}`);
    if (!show && tvdbSeriesId) show = await tryJson(`https://api.tvmaze.com/lookup/shows?thetvdb=${encodeURIComponent(tvdbSeriesId)}`);
    if (!show && imdbId && !tvdbMovieId) show = await tryJson(`https://api.tvmaze.com/lookup/shows?imdb=${encodeURIComponent(imdbId)}`);
    if (!show?.id) return null;

    let poster = show.image?.medium || show.image?.original || null;
    let full = show.image?.original || poster || null;
    let bg = null;
    try {
      const imgs = await tryJson(`https://api.tvmaze.com/shows/${encodeURIComponent(show.id)}/images`);
      if (Array.isArray(imgs)) {
        const bgRec = imgs.find(im => im?.type === 'background' && im?.main && (im.resolutions?.original?.url || im.resolutions?.medium?.url))
          || imgs.find(im => im?.type === 'background' && (im.resolutions?.original?.url || im.resolutions?.medium?.url));
        if (bgRec) bg = bgRec.resolutions?.original?.url || bgRec.resolutions?.medium?.url || null;
        if (!poster) {
          const pRec = imgs.find(im => im?.type === 'poster' && (im.resolutions?.medium?.url || im.resolutions?.original?.url));
          if (pRec) {
            poster = pRec.resolutions?.medium?.url || pRec.resolutions?.original?.url || null;
            full = pRec.resolutions?.original?.url || poster;
          }
        }
      }
    } catch {}

    if (!poster && !bg) return null;
    return {
      thumbUrl: poster || bg,
      fullUrl: full || bg,
      backgroundUrl: bg,
      source: 'tvmaze',
    };
  }

  async function probeImageOk(url) {
    if (externalProbeUrl) return externalProbeUrl(url);
    if (!url || !transport) return false;
    try {
      const res = await transport(url, { method: 'HEAD', timeoutMs: 3500 });
      if (!res.ok) return false;
      const ct = (res.headers?.get?.('content-type') || '').toLowerCase();
      return !ct || ct.startsWith('image/');
    } catch {
      return false;
    }
  }

  async function resolveFresh(entity, tvdbKey) {
    if (!entity) return null;
    const qid = entity.id || '_single';
    const det = getDeterministicCoverFromClaims(entity, { size: 'large' });

    // SINGLE unified cover resolver (direct + fallback + 2-hop parent inheritance):
    // N=1 (Entity) and N=50 (Home/Search) execute the EXACT same resolveCoversBatch() code!
    if (transport) {
      const batch = await resolveCoversBatch(
        { [qid]: entity },
        { transport, size: 'large', thumbWidth: 600, probeUrl: probeImageOk }
      ).catch(() => ({}));
      const base = batch[qid];
      const bg = (det?.backgroundUrl && await probeImageOk(det.backgroundUrl)) ? det.backgroundUrl : null;
      if (base?.url) {
        return {
          thumbUrl: base.url,
          fullUrl: (!base.inherited && base.source === det?.source && det?.fullUrl) ? det.fullUrl : base.url,
          backgroundUrl: bg,
          source: base.source,
          sourceUrl: (!base.inherited && base.source === det?.source ? det?.sourceUrl : base.sourceUrl) || undefined,
          ...(base.viaDepth ? { viaDepth: base.viaDepth } : {}),
          ...(base.viaQid ? { viaQid: base.viaQid } : {}),
          ...(base.viaLabel ? { viaLabel: base.viaLabel } : {}),
          ...(base.viaPath ? { viaPath: base.viaPath } : {}),
          ...(base.viaRel ? { viaRel: base.viaRel } : {}),
        };
      }
      if (bg) {
        return {
          thumbUrl: bg,
          fullUrl: bg,
          backgroundUrl: bg,
          source: det?.source || 'public',
          sourceUrl: det?.sourceUrl || undefined,
        };
      }
    }

    // Entity-only on-demand gap-fillers (TVMaze / user-keyed TVDB) when public resolver found nothing
    if (transport) {
      try {
        const hit = await fetchTvmazeArtwork(entity);
        if (hit) return hit;
      } catch {}
    }
    if (tvdbKey && transport) {
      const synced = typeof window !== 'undefined' ? window.yew?.settingsSync?.getSyncedTvdbCover?.(entity.id) : null;
      if (synced) return synced;
      try {
        const hit = await fetchTvdbArtwork(entity, tvdbKey);
        if (hit) {
          if (typeof window !== 'undefined') window.yew?.settingsSync?.recordTvdbCover?.(entity.id, hit);
          return hit;
        }
      } catch {}
    }

    return null;
  }

  const COVER_CACHE_PREFIX = 'yew:cover:v6:';

  async function resolveCover(entity) {
    const qid = entity?.id;
    const tvdbKey = (typeof getTvdbKey === 'function' ? getTvdbKey() : '')?.trim() || '';
    const cacheKey = qid ? `${COVER_CACHE_PREFIX}${tvdbKey ? 'tvdb:' : ''}${qid}` : null;
    if (cache && cacheKey) {
      const hit = await cache.get(cacheKey);
      if (hit && (hit.fresh || hit.stale)) {
        if (hit.stale) {
          resolveFresh(entity, tvdbKey).then(fresh => cache.set(cacheKey, fresh)).catch(() => {});
        }
        return hit.data;
      }
    }
    const fresh = await resolveFresh(entity, tvdbKey);
    if (cache && cacheKey) await cache.set(cacheKey, fresh);
    return fresh;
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
    if (!cache) return null;
    const keys = tvdbKey
      ? [`${COVER_CACHE_PREFIX}tvdb:${qid}`, `${COVER_CACHE_PREFIX}${qid}`]
      : [`${COVER_CACHE_PREFIX}${qid}`];
    for (const k of keys) {
      const hit = await cache.get(k);
      const url = hit?.data?.thumbUrl || hit?.data?.fullUrl || hit?.data?.backgroundUrl;
      if (url) return { url, fallbackUrl: hit?.data?.fallbackUrl || '', isTvdb: k.includes(':tvdb:') };
    }
    return null;
  }

  async function resolveTvdbThumb(qid, claims) {
    const tvdbKey = (typeof getTvdbKey === 'function' ? getTvdbKey() : '')?.trim() || '';
    if (!tvdbKey || !transport || !qid || !claims) return null;
    const synced = typeof window !== 'undefined' ? window.yew?.settingsSync?.getSyncedTvdbCover?.(qid) : null;
    if (synced) return synced.thumbUrl || synced.fullUrl || synced.backgroundUrl || null;
    const entity = { id: qid, claims };
    if (!firstStringClaim(entity, 'P12196') && !firstStringClaim(entity, 'P4835')) return null;
    const cacheKey = `yew:cover:v3:tvdb:${qid}`;
    if (cache) {
      const hit = await cache.get(cacheKey);
      if (hit && (hit.fresh || hit.stale) && hit.data) {
        if (typeof window !== 'undefined') window.yew?.settingsSync?.recordTvdbCover?.(qid, hit.data);
        return hit.data.thumbUrl || hit.data.fullUrl || hit.data.backgroundUrl || null;
      }
    }
    try {
      const fresh = await fetchTvdbArtwork(entity, tvdbKey);
      if (fresh) {
        if (cache) await cache.set(cacheKey, fresh);
        if (typeof window !== 'undefined') window.yew?.settingsSync?.recordTvdbCover?.(qid, fresh);
        return fresh.thumbUrl || fresh.fullUrl || fresh.backgroundUrl || null;
      }
    } catch {}
    return null;
  }

  const memCovers = new Map(); // qid -> { url, fallbackUrl }

  function cacheResolvedCover(qid, c) {
    if (!qid || !c?.url) return;
    memCovers.set(qid, { url: c.url, fallbackUrl: c.fallbackUrl || '' });
    if (!cache) return;
    cache.set(`${COVER_CACHE_PREFIX}${qid}`, {
      thumbUrl: c.url,
      fullUrl: c.url,
      fallbackUrl: c.fallbackUrl || '',
      source: c.source || 'public',
    }).catch(() => {});
  }

  function getMemoryCachedCover(qid) {
    return qid ? (memCovers.get(qid) || null) : null;
  }

  /**
   * Single canonical DOM cover hydrator for all list/grid pages (Queues, Consumptions, etc.).
   * Reads [data-cover-qid] slots, paints from memory/yewSwrCache first, then batches all
   * remaining QIDs through /api/yew/covers (shared cover-probe:v1 KV cache + 2-hop inheritance),
   * and handles both onerror and OpenLibrary 1x1 placeholder fallbackUrl swaps.
   */
  async function hydrateCoverSlots(container, { shouldContinue = null } = {}) {
    if (!container || typeof document === 'undefined') return;
    const slots = Array.from(container.querySelectorAll('[data-cover-qid]'));
    const unique = Array.from(new Set(
      slots.map(el => el.getAttribute('data-cover-qid') || '').filter(q => /^Q\d+$/.test(q))
    ));
    if (!unique.length) return;

    const okToPaint = () => (typeof shouldContinue === 'function' ? shouldContinue() : true);

    const applyCover = (qid, coverObj, fromCache = false) => {
      const url = typeof coverObj === 'string' ? coverObj : coverObj?.url;
      const fallbackUrl = typeof coverObj === 'string' ? '' : (coverObj?.fallbackUrl || '');
      if (!url) return;
      memCovers.set(qid, { url, fallbackUrl });
      if (!okToPaint()) return;
      container.querySelectorAll(`[data-cover-qid="${qid}"]`).forEach((slot) => {
        if (slot.querySelector('img')) return;
        const img = document.createElement('img');
        img.src = url;
        img.alt = '';
        img.loading = 'lazy';
        img.decoding = 'async';
        let healed = false;
        const tryFallback = () => {
          if (fallbackUrl && img.src !== fallbackUrl) {
            img.src = fallbackUrl;
            memCovers.set(qid, { url: fallbackUrl, fallbackUrl: '' });
          } else if (fromCache && !healed) {
            healed = true;
            fetch(`/api/yew/covers?ids=${encodeURIComponent(qid)}`)
              .then(r => (r.ok ? r.json() : null))
              .then((j) => {
                const fresh = j?.covers?.[qid];
                if (fresh?.url && fresh.url !== img.src) {
                  cacheResolvedCover(qid, fresh);
                  img.src = fresh.url;
                } else {
                  img.remove();
                }
              })
              .catch(() => img.remove());
          } else {
            img.remove();
          }
        };
        img.addEventListener('error', tryFallback);
        img.addEventListener('load', () => {
          if (img.naturalWidth <= 1 || img.naturalHeight <= 1) tryFallback();
        });
        slot.appendChild(img);
        slot.classList.add('has-img');
      });
    };

    const missing = [];
    await Promise.all(unique.map(async (qid) => {
      const mem = memCovers.get(qid);
      if (mem) { applyCover(qid, mem, true); return; }
      try {
        const cached = await getCachedCoverUrl(qid);
        if (cached?.url) applyCover(qid, cached, true);
        else missing.push(qid);
      } catch {
        missing.push(qid);
      }
    }));

    if (!missing.length || !okToPaint()) return;

    for (let i = 0; i < missing.length; i += 25) {
      if (!okToPaint()) return;
      const chunk = missing.slice(i, i + 25);
      try {
        const res = await fetch(`/api/yew/covers?ids=${encodeURIComponent(chunk.join(','))}`);
        if (!res.ok) continue;
        const json = await res.json();
        const covers = json?.covers || {};
        for (const qid of chunk) {
          const c = covers[qid];
          if (c?.url) {
            applyCover(qid, c);
            cacheResolvedCover(qid, c);
          }
        }
      } catch {}
    }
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
export async function resolvePublicCover(entity, { transport, probeUrl = null } = {}) {
  if (!entity || !transport) return null;
  const svc = createCoverArtService({ transport, probeUrl });
  const hit = await svc.resolveCover(entity, { force: true });
  if (!hit) return null;
  return {
    url: hit.thumbUrl || hit.fullUrl || '',
    backgroundUrl: hit.backgroundUrl || undefined,
    source: hit.source || 'public',
    sourceUrl: hit.sourceUrl || (hit.pageTitle ? `https://${(hit.source || 'enwiki').replace(/wiki$/, '')}.wikipedia.org/wiki/${encodeURIComponent(hit.pageTitle.replace(/ /g, '_'))}` : undefined),
    ...(hit.viaQid ? { viaQid: hit.viaQid, viaLabel: hit.viaLabel || '', viaPath: hit.viaPath || '', viaRel: hit.viaRel || 'parent' } : {}),
  };
}

/**
 * Single batched public cover resolver shared by Search (/api/yew/covers) and Home (home.js).
 * Waterfall (zero per-item HTTP fan-out!):
 *   1. Deterministic claim URLs (Metahub P345, Steam P1733, CoverArtArchive P436, OpenLibrary P648/P212) — 0 HTTP calls
 *   2. Batched enwiki pageimages (up to 50 titles per call) — also serves as fallbackUrl for Tier 1
 *   3. Batched other *wiki pageimages (grouped by language, parallel) for any items still missing art (e.g. zhwiki/jawiki)
 *   4. Wikimedia Commons P18 / P154 — 0 HTTP calls
 * Returns: { [qid]: { url, fallbackUrl?, source } }
 */
export async function resolveCoversBatch(entitiesByQid, { transport, fetchJson, coverCache = null, size = 'small', thumbWidth = 240, deadUrls = null, maxParentDepth = 2, probeUrl = null, _visited = null } = {}) {
  const covers = {};
  const entries = Object.entries(entitiesByQid || {}).filter(([, e]) => e && e.missing === undefined);
  if (!entries.length) return covers;

  // 0. Check shared per-QID cover cache (KV / L1) first — 100% identical to entity page covers!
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
    if (fetchJson) return fetchJson(url, 6000);
    if (transport) {
      const res = await transport(url, { timeoutMs: 6000 });
      if (!res.ok) return null;
      return res.json();
    }
    return null;
  };

  const fetchWikiLangBatch = async (lang, titleToQids, targetMap = wikiThumbByQid) => {
    const titles = Array.from(titleToQids.keys());
    if (!titles.length || (!transport && !fetchJson)) return;
    for (let i = 0; i < titles.length; i += 50) {
      const chunk = titles.slice(i, i + 50);
      try {
        const wpUrl =
          `https://${lang}.wikipedia.org/w/api.php?action=query&prop=pageimages&piprop=thumbnail&pithumbsize=${thumbWidth}&pilicense=any&redirects=1&format=json&origin=*&titles=` +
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
        for (const page of Object.values(query.pages || {})) {
          const thumb = page?.thumbnail?.source;
          if (!thumb) continue;
          const origTitle = canonToOrig.get(page.title) || page.title;
          for (const qid of (titleToQids.get(origTitle) || [])) {
            if (!targetMap.has(qid)) {
              targetMap.set(qid, { url: thumb, source: `${lang}wiki` });
            }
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

  // Assemble final { url, fallbackUrl, source } via the SINGLE shared pickCoverFromSources()
  // Run probeUrl checks in parallel across the batch so Home (N=50) and Entity (N=1) share
  // the exact same fast probe-and-inherit path.
  const pickedEntries = remaining.map(([qid, ent]) => [
    qid,
    pickCoverFromSources({
      entity: ent,
      wiki: wikiThumbByQid.get(qid) || null,
      det: detByQid.get(qid) || null,
      thumbWidth,
      size,
      deadUrls,
    }),
  ]);

  if (probeUrl) {
    await Promise.all(pickedEntries.map(async ([qid, picked]) => {
      if (!picked.url) return;
      // Wikipedia pageimages URLs come directly from Wikipedia's live API; only HEAD-probe
      // deterministic/Commons URLs (or single-entity mode) so we never waste subrequest budget.
      const isWikiApiUrl = String(picked.source || '').endsWith('wiki');
      const primaryOk = (isWikiApiUrl && remaining.length > 1) ? true : await probeUrl(picked.url);
      if (primaryOk) {
        covers[qid] = {
          url: picked.url,
          fallbackUrl: picked.fallbackUrl || undefined,
          fallbackSource: picked.fallbackSource || undefined,
          source: picked.source,
          sourceUrl: picked.sourceUrl || undefined,
        };
      } else if (picked.fallbackUrl) {
        const fbIsWiki = String(picked.fallbackSource || '').endsWith('wiki');
        if ((fbIsWiki && remaining.length > 1) || await probeUrl(picked.fallbackUrl)) {
          covers[qid] = {
            url: picked.fallbackUrl,
            source: picked.fallbackSource || 'wiki',
          };
        }
      }
    }));
  } else {
    for (const [qid, picked] of pickedEntries) {
      if (picked.url) {
        covers[qid] = {
          url: picked.url,
          fallbackUrl: picked.fallbackUrl || undefined,
          fallbackSource: picked.fallbackSource || undefined,
          source: picked.source,
          sourceUrl: picked.sourceUrl || undefined,
        };
      }
    }
  }

  // SINGLE parent walk (P4908 season -> P179 series -> P361 part of), up to maxParentDepth hops,
  // shared by Home, Search, and Entity pages (ZERO duplicate parent-walk code!).
  if (maxParentDepth > 0 && (fetchJson || transport)) {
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
      for (let i = 0; i < parentList.length; i += 50) {
        const chunk = parentList.slice(i, i + 50);
        try {
          const url = `https://www.wikidata.org/w/api.php?action=wbgetentities&ids=${chunk.join('|')}&props=labels|claims|sitelinks&format=json&origin=*`;
          const json = await getJson(url);
          if (json?.entities) {
            for (const [pq, pe] of Object.entries(json.entities)) {
              if (pe && pe.missing === undefined) parentEnts[pq] = pe;
            }
          }
        } catch {}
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
          deadUrls,
          probeUrl,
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
                fallbackUrl: pc.fallbackUrl || undefined,
                fallbackSource: pc.fallbackSource || undefined,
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
