// site/js/yew/tvdb-covers.js
// Optional TVDB v4 + TVmaze artwork provider (isolated from core public cover-art.js).

function firstStringClaim(entity, propId) {
  const arr = entity?.claims?.[propId];
  if (!Array.isArray(arr)) return null;
  for (const s of arr) {
    if (s?.rank === 'deprecated') continue;
    const val = s?.mainsnak?.datavalue?.value;
    if (typeof val === 'string' && val.trim()) return val.trim();
  }
  return null;
}

export function createTvdbCoverProvider({ transport, cache = null, getTvdbKey = null } = {}) {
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
    const bgType = movieId ? 15 : 3;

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

  return { fetchTvdbArtwork, fetchTvmazeArtwork, resolveTvdbThumb };
}
