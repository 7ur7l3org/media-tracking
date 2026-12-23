// site/js/yew/cover-art.js
// Single authoritative cover art provider waterfall shared 1:1 across client entity pages,
// Edge SSR (ssr.js), Search (/api/yew/covers), and Home (home.js):
//   1. Wikipedia (enwiki -> ALL other *wiki sitelinks) — identical poster everywhere!
//      (On entity pages, also grabs widescreen hero backdrop from Metahub P345 / Steam P1733 if available.)
//   2. Deterministic gap-fillers (Metahub P345, Steam P1733, CoverArtArchive P436, OpenLibrary P648/P212)
//   3. On-demand TV gap-fillers (entity pages only): TVmaze (P8600/P4835/P345) -> optional user-key TVDB v4
//   4. Fallbacks: Wikimedia Commons P18/P154 -> parent walk (P4908/P179/P361) / typographic card on Home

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
 * Priority: verified Wikipedia (enwiki / *wiki) -> Deterministic (Metahub/Steam/CAA/OL) -> Commons (P18/P154).
 */
export function pickCoverFromSources({ entity, wiki = null, det = undefined, thumbWidth = 320, size = 'small' } = {}) {
  const resolvedDet = det !== undefined ? det : getDeterministicCoverFromClaims(entity, { size });
  const p18 = firstStringClaim(entity, 'P18') || firstStringClaim(entity, 'P154');
  const commonsUrl = p18 ? commonsFileUrl(p18, thumbWidth) : '';
  const wikiUrl = typeof wiki === 'string' ? wiki : (wiki?.url || wiki?.thumbUrl || '');
  const wikiSource = typeof wiki === 'string' ? 'wiki' : (wiki?.source || 'wiki');

  if (wikiUrl) {
    return {
      url: wikiUrl,
      fallbackUrl: resolvedDet?.thumbUrl || commonsUrl || '',
      source: wikiSource,
      verified: true,
    };
  }
  if (resolvedDet?.thumbUrl) {
    return {
      url: resolvedDet.thumbUrl,
      fallbackUrl: commonsUrl || '',
      source: resolvedDet.source,
      verified: false,
    };
  }
  if (commonsUrl) {
    return {
      url: commonsUrl,
      fallbackUrl: '',
      source: 'commons',
      verified: true,
    };
  }
  return { url: '', fallbackUrl: '', source: '', verified: false };
}

/**
 * Pure, synchronous, 0-API-call deterministic cover URL lookup from Wikidata claims.
 * Shared by Search (/api/yew/covers), Home (home.js), and entity cover-art probing.
 * Priority: Metahub (P345 IMDb) -> Steam (P1733) -> CoverArtArchive (P436) -> OpenLibrary (P648/P212).
 */
export function getDeterministicCoverFromClaims(entity, { size = 'small' } = {}) {
  if (!entity?.claims) return null;
  const isLarge = size === 'large';

  // Films & TV: Metahub CDN via IMDb title ID (P345) — use live.metahub.space directly to skip 307 redirect hop
  const imdbId = firstStringClaim(entity, 'P345');
  if (imdbId && /^tt\d+$/i.test(imdbId)) {
    return {
      thumbUrl: `https://live.metahub.space/poster/${isLarge ? 'medium' : 'small'}/${encodeURIComponent(imdbId)}/img`,
      fullUrl: `https://live.metahub.space/poster/large/${encodeURIComponent(imdbId)}/img`,
      backgroundUrl: `https://live.metahub.space/background/medium/${encodeURIComponent(imdbId)}/img`,
      source: 'metahub',
      sourceUrl: `https://www.imdb.com/title/${encodeURIComponent(imdbId)}/`,
    };
  }

  // Video games: Steam CDN via Steam App ID (P1733)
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

async function fetchEntityForCover(qid, transport) {
  const url = `https://www.wikidata.org/wiki/Special:EntityData/${encodeURIComponent(qid)}.json`;
  const res = await transport(url, { timeoutMs: 8000 });
  if (!res.ok) return null;
  const data = await res.json();
  return data?.entities?.[qid] || null;
}

function isBrowserImageUrl(url) {
  if (!url) return false;
  const path = String(url).split('?')[0].toLowerCase();
  return !/\.(pdf|djvu|tiff?|og[gv]|webm|mp4|svgz)$/i.test(path);
}

async function fetchWikiPageImage(lang, title, transport) {
  const url = `https://${lang}.wikipedia.org/w/api.php?action=query&format=json&origin=*` +
    `&titles=${encodeURIComponent(title)}&prop=pageimages&piprop=thumbnail|original&pithumbsize=600&pilicense=any&redirects=1`;
  const res = await transport(url, { timeoutMs: 8000 });
  if (!res.ok) return null;
  const data = await res.json();
  const pages = Object.values(data?.query?.pages || {});
  for (const p of pages) {
    const thumb = p?.thumbnail?.source || null;
    const rawOrig = p?.original?.source || null;
    const safeOrig = isBrowserImageUrl(rawOrig) ? rawOrig : null;
    if (thumb || safeOrig) {
      return {
        thumbUrl: thumb || safeOrig,
        fullUrl: safeOrig || thumb,
        backgroundUrl: null,
        width: p?.thumbnail?.width || p?.original?.width || null,
        height: p?.thumbnail?.height || p?.original?.height || null,
        source: `${lang}wiki`,
        pageTitle: p.title || title,
      };
    }
  }
  return null;
}

export function createCoverArtService({ transport, cache = null, getTvdbKey = null } = {}) {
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

  async function resolveFresh(entity, tvdbKey, depth = 0, visited = new Set()) {
    if (!entity) return null;
    if (entity.id) visited.add(entity.id);

    const det = getDeterministicCoverFromClaims(entity, { size: 'large' });
    // Helper: optionally enrich a Wikipedia poster with a verified widescreen backdrop from Metahub/Steam
    const attachBackdrop = async (hit) => {
      if (!hit || hit.backgroundUrl || !det?.backgroundUrl || !transport) return hit;
      if (await probeImageOk(det.backgroundUrl)) {
        return { ...hit, backgroundUrl: det.backgroundUrl };
      }
      return hit;
    };

    // 1. Wikipedia (enwiki -> ALL other *wiki sitelinks) — 100% identical poster order to Home & Search!
    const enTitle = entity.sitelinks?.enwiki?.title;
    if (enTitle && transport) {
      try {
        const hit = await fetchWikiPageImage('en', enTitle, transport);
        if (hit) return attachBackdrop(hit);
      } catch {}
    }

    if (entity.sitelinks && transport) {
      const otherWikis = [];
      for (const [siteKey, sl] of Object.entries(entity.sitelinks)) {
        if (siteKey === 'enwiki' || !siteKey.endsWith('wiki') || siteKey === 'commonswiki') continue;
        const lang = siteKey.slice(0, -4).replace(/_/g, '-');
        if (!/^[a-z-]{2,12}$/.test(lang) || !sl?.title) continue;
        otherWikis.push({ lang, title: sl.title });
      }
      for (let i = 0; i < otherWikis.length; i += 6) {
        const wave = otherWikis.slice(i, i + 6);
        const hits = await Promise.all(
          wave.map(w => fetchWikiPageImage(w.lang, w.title, transport).catch(() => null))
        );
        const found = hits.find(Boolean);
        if (found) return attachBackdrop(found);
      }
    }

    // 2. Deterministic gap-fillers (Metahub P345, Steam P1733, CoverArtArchive P436, OpenLibrary P648/P212)
    if (transport && det) {
      const [thumbOk, bgOk] = await Promise.all([
        det.thumbUrl ? probeImageOk(det.thumbUrl) : Promise.resolve(false),
        det.backgroundUrl ? probeImageOk(det.backgroundUrl) : Promise.resolve(false),
      ]);
      if (thumbOk || bgOk) {
        const bg = bgOk ? det.backgroundUrl : null;
        return {
          ...det,
          thumbUrl: thumbOk ? det.thumbUrl : bg,
          fullUrl: thumbOk ? (det.fullUrl || det.thumbUrl) : bg,
          backgroundUrl: bg,
        };
      }
    }

    // 3. On-demand TV gap-fillers (only run when Wikipedia & Tier 2 miss or 404)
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

    // 4. Fallback: Wikidata P18 (image) or P154 (logo image) on Wikimedia Commons
    const p18 = firstStringClaim(entity, 'P18');
    if (p18) {
      return {
        thumbUrl: commonsFileUrl(p18, 600),
        fullUrl: commonsFileUrl(p18, null),
        backgroundUrl: null,
        source: 'commons-P18',
      };
    }
    const p154 = firstStringClaim(entity, 'P154');
    if (p154) {
      return {
        thumbUrl: commonsFileUrl(p154, 600),
        fullUrl: commonsFileUrl(p154, null),
        backgroundUrl: null,
        source: 'commons-P154',
      };
    }

    // 4. Fallback: walk up parent claims (P4908 season -> P179 series -> P361 part of), up to 2 hops
    if (depth < 2 && transport) {
      for (const parentQid of getParentQids(entity)) {
        if (visited.has(parentQid)) continue;
        visited.add(parentQid);
        try {
          const parentEntity = await fetchEntityForCover(parentQid, transport);
          if (!parentEntity) continue;
          const parentHit = await resolveFresh(parentEntity, tvdbKey, depth + 1, visited);
          if (parentHit) {
            const inherited = {
              ...parentHit,
              source: parentHit.source.includes('via ') ? parentHit.source : `${parentHit.source} (via ${parentQid})`,
            };
            if (depth === 0 && entity.id && String(inherited.source || '').startsWith('tvdb') && typeof window !== 'undefined') {
              window.yew?.settingsSync?.recordTvdbCover?.(entity.id, inherited);
            }
            return inherited;
          }
        } catch {}
      }
    }

    return null;
  }

  async function resolveCover(entity) {
    const qid = entity?.id;
    const tvdbKey = (typeof getTvdbKey === 'function' ? getTvdbKey() : '')?.trim() || '';
    const cacheKey = qid ? `yew:cover:v4:${tvdbKey ? 'tvdb:' : ''}${qid}` : null;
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
      ? [`yew:cover:v4:tvdb:${qid}`, `yew:cover:v4:${qid}`]
      : [`yew:cover:v4:${qid}`];
    for (const k of keys) {
      const hit = await cache.get(k);
      const url = hit?.data?.thumbUrl || hit?.data?.fullUrl || hit?.data?.backgroundUrl;
      if (url) return { url, isTvdb: k.includes(':tvdb:') };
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

  return { resolveCover, getCachedCoverUrl, resolveTvdbThumb };
}

/**
 * Stateless public cover resolver for SSR / Edge Workers (no client cache, no private TVDB keys).
 * Uses the exact same waterfall as client cover-art.js so SSR and client are 1:1.
 */
export async function resolvePublicCover(entity, { transport } = {}) {
  if (!entity || !transport) return null;
  const svc = createCoverArtService({ transport });
  const hit = await svc.resolveCover(entity, { force: true });
  if (!hit) return null;
  return {
    url: hit.thumbUrl || hit.fullUrl || '',
    backgroundUrl: hit.backgroundUrl || undefined,
    source: hit.source || 'public',
    sourceUrl: hit.sourceUrl || (hit.pageTitle ? `https://${(hit.source || 'enwiki').replace(/wiki$/, '')}.wikipedia.org/wiki/${encodeURIComponent(hit.pageTitle.replace(/ /g, '_'))}` : undefined),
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
export async function resolveCoversBatch(entitiesByQid, { transport, fetchJson, coverCache = null, size = 'small', thumbWidth = 240 } = {}) {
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

  const fetchWikiLangBatch = async (lang, titleToQids) => {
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
            if (!wikiThumbByQid.has(qid)) {
              wikiThumbByQid.set(qid, { url: thumb, source: `${lang}wiki` });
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
    const minRarity = (m) => {
      let best = 999;
      for (const qids of m.values()) {
        for (const q of qids) {
          const c = sitelinkCountByQid.get(q) || 999;
          if (c < best) best = c;
        }
      }
      return best;
    };
    const sortedLangs = Array.from(otherLangMaps.entries())
      .sort((a, b) => (b[1].size - a[1].size) || (minRarity(a[1]) - minRarity(b[1])));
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
      await Promise.all(wave.map(([lang, m]) => fetchWikiLangBatch(lang, m)));
    }
  }

  // Assemble final { url, fallbackUrl, source } via the SINGLE shared pickCoverFromSources()
  for (const [qid, ent] of remaining) {
    const picked = pickCoverFromSources({
      entity: ent,
      wiki: wikiThumbByQid.get(qid) || null,
      det: detByQid.get(qid) || null,
      thumbWidth,
      size,
    });
    if (picked.url) {
      covers[qid] = {
        url: picked.url,
        fallbackUrl: picked.fallbackUrl || undefined,
        source: picked.source,
      };
    }
  }

  return covers;
}
