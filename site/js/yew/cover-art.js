// site/js/yew/cover-art.js
// Pluggable cover art provider seam:
// 1. Optional zero-trust client-side TVDB v4 (when user sets a local TVDB API key) -> poster + crisp widescreen background
// 2. Zero-token default: enwiki pageimages -> other *wiki pageimages -> Wikimedia Commons P18/P154.

function commonsFileUrl(fileName, width = 600) {
  const clean = fileName.replace(/^File:/i, '').replace(/ /g, '_');
  const base = `https://commons.wikimedia.org/wiki/Special:FilePath/${encodeURIComponent(clean)}`;
  return width ? `${base}?width=${width}` : base;
}

function firstStringClaim(entity, pid) {
  const claims = entity?.claims?.[pid];
  if (!Array.isArray(claims)) return null;
  for (const c of claims) {
    const val = c?.mainsnak?.datavalue?.value;
    if (typeof val === 'string' && val.trim()) return val.trim();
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

async function fetchWikiPageImage(lang, title, transport) {
  const url = `https://${lang}.wikipedia.org/w/api.php?action=query&format=json&origin=*` +
    `&titles=${encodeURIComponent(title)}&prop=pageimages&piprop=thumbnail|original&pithumbsize=600&pilicense=any`;
  const res = await transport(url, { timeoutMs: 8000 });
  if (!res.ok) return null;
  const data = await res.json();
  const pages = Object.values(data?.query?.pages || {});
  for (const p of pages) {
    const thumb = p?.thumbnail?.source;
    const orig = p?.original?.source;
    if (thumb || orig) {
      return {
        thumbUrl: thumb || orig,
        fullUrl: orig || thumb,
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

  async function fetchCinemetaArtwork(entity) {
    const imdbId = firstStringClaim(entity, 'P345');
    if (!imdbId || !/^tt\d+$/i.test(imdbId)) return null;
    const isLikelySeries = Boolean(firstStringClaim(entity, 'P4835') || firstStringClaim(entity, 'P8600'));
    const kinds = isLikelySeries ? ['series', 'movie'] : ['movie', 'series'];
    for (const kind of kinds) {
      try {
        const res = await transport(`https://v3-cinemeta.strem.io/meta/${kind}/${encodeURIComponent(imdbId)}.json`, { timeoutMs: 4000 });
        if (!res.ok) continue;
        const json = await res.json();
        const meta = json?.meta;
        if (!meta) continue;
        const rawPoster = meta.poster || null;
        const bg = meta.background || null;
        if (!rawPoster && !bg) continue;
        const thumbUrl = rawPoster ? rawPoster.replace('/poster/small/', '/poster/medium/') : bg;
        const fullUrl = rawPoster ? rawPoster.replace(/\/poster\/(small|medium)\//, '/poster/large/') : bg;
        return {
          thumbUrl,
          fullUrl,
          backgroundUrl: bg,
          source: 'cinemeta',
        };
      } catch {}
    }
    return null;
  }

  async function resolveFresh(entity, tvdbKey, depth = 0, visited = new Set()) {
    if (!entity) return null;
    if (entity.id) visited.add(entity.id);

    // 0. Optional TVDB v4 (check synced private settings-repo cache first, then live client-side API)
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

    // 0.5. Zero-key TVmaze (posters + widescreen backdrops for TV shows)
    if (transport) {
      try {
        const hit = await fetchTvmazeArtwork(entity);
        if (hit) return hit;
      } catch {}
    }

    // 0.6. Zero-key Cinemeta / Metahub (posters + widescreen backdrops for films & TV by IMDb P345)
    if (transport) {
      try {
        const hit = await fetchCinemetaArtwork(entity);
        if (hit) return hit;
      } catch {}
    }

    // 1. English Wikipedia pageimage (includes fair-use theatrical posters)
    const enTitle = entity.sitelinks?.enwiki?.title;
    if (enTitle && transport) {
      try {
        const hit = await fetchWikiPageImage('en', enTitle, transport);
        if (hit) return hit;
      } catch {}
    }

    // 2. Fallback: up to 4 other Wikipedia sitelinks in parallel (preferred over Commons P154 logo!)
    if (entity.sitelinks && transport) {
      const otherWikis = [];
      for (const [siteKey, sl] of Object.entries(entity.sitelinks)) {
        if (siteKey === 'enwiki' || !siteKey.endsWith('wiki') || siteKey === 'commonswiki') continue;
        const lang = siteKey.slice(0, -4);
        if (!/^[a-z-]{2,12}$/.test(lang) || !sl?.title) continue;
        otherWikis.push({ lang, title: sl.title });
        if (otherWikis.length >= 4) break;
      }
      if (otherWikis.length) {
        const hits = await Promise.all(
          otherWikis.map(w => fetchWikiPageImage(w.lang, w.title, transport).catch(() => null))
        );
        const found = hits.find(Boolean);
        if (found) return found;
      }
    }

    // 3. Fallback: Wikidata P18 (image) or P154 (logo image) on Wikimedia Commons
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
