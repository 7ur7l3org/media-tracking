// site/js/yew/cover-art.js
// Pluggable cover art provider seam (zero-token default: enwiki pageimages -> other wiki -> Commons P18/P154).
// Future token-backed providers (TVDB / TMDB / Fanart.tv) slot in right ahead of or alongside these.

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
        width: p?.thumbnail?.width || p?.original?.width || null,
        height: p?.thumbnail?.height || p?.original?.height || null,
        source: `${lang}wiki`,
        pageTitle: p.title || title,
      };
    }
  }
  return null;
}

export function createCoverArtService({ transport, cache = null } = {}) {
  async function resolveFresh(entity) {
    if (!entity) return null;

    // 1. English Wikipedia pageimage (includes fair-use theatrical posters)
    const enTitle = entity.sitelinks?.enwiki?.title;
    if (enTitle && transport) {
      try {
        const hit = await fetchWikiPageImage('en', enTitle, transport);
        if (hit) return hit;
      } catch {}
    }

    // 2. Fallback: first other Wikipedia sitelink (e.g. jawiki, frwiki, kowiki)
    if (entity.sitelinks && transport) {
      for (const [siteKey, sl] of Object.entries(entity.sitelinks)) {
        if (siteKey === 'enwiki' || !siteKey.endsWith('wiki') || siteKey === 'commonswiki') continue;
        const lang = siteKey.slice(0, -4);
        if (!/^[a-z-]{2,12}$/.test(lang) || !sl?.title) continue;
        try {
          const hit = await fetchWikiPageImage(lang, sl.title, transport);
          if (hit) return hit;
        } catch {}
        break; // try at most 1 non-en wiki to stay fast
      }
    }

    // 3. Fallback: Wikidata P18 (image) or P154 (logo image) on Wikimedia Commons
    const p18 = firstStringClaim(entity, 'P18');
    if (p18) {
      return {
        thumbUrl: commonsFileUrl(p18, 600),
        fullUrl: commonsFileUrl(p18, null),
        source: 'commons-P18',
      };
    }
    const p154 = firstStringClaim(entity, 'P154');
    if (p154) {
      return {
        thumbUrl: commonsFileUrl(p154, 600),
        fullUrl: commonsFileUrl(p154, null),
        source: 'commons-P154',
      };
    }

    return null;
  }

  async function resolveCover(entity) {
    const qid = entity?.id;
    const cacheKey = qid ? `yew:cover:v1:${qid}` : null;
    if (cache && cacheKey) {
      const hit = await cache.get(cacheKey);
      if (hit && (hit.fresh || hit.stale)) {
        // Revalidate in background if stale
        if (hit.stale) {
          resolveFresh(entity).then(fresh => cache.set(cacheKey, fresh)).catch(() => {});
        }
        return hit.data;
      }
    }
    const fresh = await resolveFresh(entity);
    if (cache && cacheKey) await cache.set(cacheKey, fresh);
    return fresh;
  }

  return { resolveCover };
}
