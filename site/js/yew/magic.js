// site/js/yew/magic.js
// Pure, DOM-free universal URL & external-ID resolver ("Magic Resolver").
// Resurrects & upgrades external-anything-resolver.js (v13) onto sparql.js failover + SWR caching.

const tokRE = /[\p{L}\p{N}]+/gu;

export function tokenize(s) {
  return (String(s || '').toLowerCase().match(tokRE)) || [];
}

export function normalizeMagicInput(raw) {
  let s = String(raw || '').trim();
  if (!s) return '';
  // Fix collapsed double-slash from HTTP path routing (e.g. "https:/www.imdb.com/..." -> "https://www.imdb.com/...")
  s = s.replace(/^(https?:)\/(?!\/)/i, '$1//');
  return s;
}

export function looksLikeUrl(s) {
  const str = String(s || '').trim();
  return /^[a-z][a-z0-9+.-]*:\/\//i.test(str) || /^[^\s/]+\.[a-z]{2,}\//i.test(str);
}

/**
 * Classifies whether a search box query should auto-trigger the Magic Resolver.
 * Keeps normal title searches fast and avoids unnecessary WDQS traffic.
 */
export function classifyMagicQuery(raw) {
  const s = normalizeMagicInput(raw);
  if (!s) return { shouldRun: false, skipTextSearch: false, reason: '', magicQuery: '', textQuery: '' };

  if (looksLikeUrl(s)) {
    return { shouldRun: true, skipTextSearch: true, reason: 'url', magicQuery: s, textQuery: '' };
  }
  // Android/mobile share strings like "Good Will Hunting https://share.google/..." or "Drive My Car https://imdb.com/title/tt14039582"
  const embeddedUrlMatch = s.match(/https?:\/\/[^\s]+/i);
  if (embeddedUrlMatch) {
    const urlPart = embeddedUrlMatch[0].replace(/[.,;!?)\]]+$/, '');
    const textPart = s.replace(embeddedUrlMatch[0], ' ').replace(/\s+/g, ' ').trim();
    return {
      shouldRun: true,
      skipTextSearch: !textPart,
      reason: 'embedded-url',
      magicQuery: urlPart,
      textQuery: textPart,
    };
  }
  if (/^(?:wd:)?Q\d+$/i.test(s)) {
    return { shouldRun: true, skipTextSearch: false, reason: 'qid', magicQuery: s, textQuery: s };
  }
  // Prefixed IDs like doi:10.1038/nphys1170, isbn:978-...
  if (/^[a-z]{2,12}:[^\s]+$/i.test(s) && /[\d/]/.test(s)) {
    return { shouldRun: true, skipTextSearch: true, reason: 'prefixed-id', magicQuery: s, textQuery: '' };
  }
  // Single token with at least one digit (e.g. tt0168366, 48736, B08N5WRWNW, 978-0140449136)
  // Exclude plain 4-digit years like "1984" or "2001" so normal year/title searches aren't noisy
  if (!/\s/.test(s) && s.length >= 3 && /\d/.test(s) && !/^(18|19|20)\d{2}$/.test(s)) {
    return { shouldRun: true, skipTextSearch: false, reason: 'id', magicQuery: s, textQuery: s };
  }
  return { shouldRun: false, skipTextSearch: false, reason: '', magicQuery: '', textQuery: s };
}

function escapeSparqlLiteral(str) {
  return String(str || '')
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\r/g, '\\r')
    .replace(/\n/g, '\\n');
}

function qidOf(uri) {
  if (!uri) return '';
  const m = String(uri).match(/([QP]\d+)$/);
  return m ? m[1] : '';
}

export function extractCandidateIds(str) {
  const out = [];
  const seen = new Set();
  const add = (v) => {
    const clean = String(v || '').trim();
    if (clean && !seen.has(clean)) {
      seen.add(clean);
      out.push(clean);
    }
  };

  const qs = str.split('?')[1];
  if (qs) {
    for (const m of qs.matchAll(/(?:^|[&?])[^=]+=(\w{3,})/g)) {
      add(m[1]);
    }
  }

  const core = str.replace(/[?#].*$/, '');
  const last = core.replace(/\/+$/, '').split('/').pop();
  if (last && /\w/.test(last)) add(last);

  const long = (str.match(/[A-Za-z0-9]{6,}/g) || []).sort((a, b) => b.length - a.length)[0];
  if (long) add(long);

  return out;
}

export function buildScore(hit, inTok) {
  const uniqArr = (a) => [...new Set(a)];
  const inter = (A, B) => uniqArr(A.filter((x) => B.includes(x)));

  const itemM = inter(tokenize(hit.itemLabel), inTok);
  const propM = inter(tokenize(hit.propertyLabel), inTok);

  return {
    total: propM.length * 4 + itemM.length * 2,
    prop: { matches: propM, points: propM.length * 4 },
    item: { matches: itemM, points: itemM.length * 2 },
  };
}

function dedupeHits(arr) {
  const seen = new Set();
  const out = [];
  for (const h of arr) {
    const k = `${h.qid}|${h.propertyId}|${h.id}`;
    if (!seen.has(k)) {
      seen.add(k);
      out.push(h);
    }
  }
  return out;
}

function extractDirectQid(s) {
  // Raw QID or wd:QID
  const m1 = s.match(/^(?:wd:)?(Q\d+)$/i);
  if (m1) return m1[1].toUpperCase();
  // Wikidata URL
  const m2 = s.match(/^https?:\/\/(?:www\.|m\.)?wikidata\.org\/(?:wiki|entity)\/(Q\d+)/i);
  if (m2) return m2[1].toUpperCase();
  // ueue / slug.QID URL
  const m3 = s.match(/^https?:\/\/[^/]+\/(?:[^/?#]+\.)?(Q\d+)(?:[/?#]|$)/i);
  if (m3) return m3[1].toUpperCase();
  return '';
}

function extractWikipediaRef(s) {
  const url = /^https?:\/\//i.test(s) ? s : `https://${s}`;
  const m = url.match(/^https?:\/\/([a-z-]{2,12})\.(?:m\.)?wikipedia\.org\/wiki\/([^?#]+)/i);
  if (!m) return null;
  let title = m[2];
  try { title = decodeURIComponent(title); } catch {}
  title = title.replace(/_/g, ' ').trim();
  if (!title) return null;
  const lang = m[1].toLowerCase().replace(/-/g, '_');
  return { site: `${lang}wiki`, title, lang };
}

export function createMagicResolver({
  sparql,
  cache = null,
  transport = null,
  getEdgeBase = null,
} = {}) {
  const fetchJson = async (url, { signal, timeoutMs = 10000 } = {}) => {
    const fn = transport
      ? (u) => transport(u, { signal, timeoutMs })
      : (u) => fetch(u, { signal });
    const res = await fn(url);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  };

  async function resolveDirectQid(qid, { signal } = {}) {
    let label = qid;
    let description = '';
    try {
      const data = await fetchJson(
        `https://www.wikidata.org/w/api.php?action=wbgetentities&ids=${encodeURIComponent(qid)}&props=labels|descriptions&languages=en|mul&format=json&origin=*`,
        { signal, timeoutMs: 8000 }
      );
      const ent = data?.entities?.[qid];
      if (!ent || ent.missing !== undefined) return [];
      label = ent.labels?.en?.value || ent.labels?.mul?.value || qid;
      description = ent.descriptions?.en?.value || ent.descriptions?.mul?.value || '';
    } catch {
      // Still return the QID even if label fetch fails
    }
    return [{
      qid,
      item: `http://www.wikidata.org/entity/${qid}`,
      itemLabel: label,
      description,
      propertyId: 'QID',
      propertyLabel: 'Wikidata QID',
      id: qid,
      strategy: 'qid',
    }];
  }

  async function resolveWikipedia(ref, { signal } = {}) {
    try {
      const data = await fetchJson(
        `https://www.wikidata.org/w/api.php?action=wbgetentities&sites=${encodeURIComponent(ref.site)}&titles=${encodeURIComponent(ref.title)}&props=labels|descriptions&languages=en|mul&format=json&origin=*`,
        { signal, timeoutMs: 8000 }
      );
      const entities = data?.entities || {};
      const hits = [];
      for (const [qid, ent] of Object.entries(entities)) {
        if (!/^Q\d+$/i.test(qid) || ent.missing !== undefined) continue;
        hits.push({
          qid: qid.toUpperCase(),
          item: `http://www.wikidata.org/entity/${qid.toUpperCase()}`,
          itemLabel: ent.labels?.en?.value || ent.labels?.mul?.value || ref.title,
          description: ent.descriptions?.en?.value || ent.descriptions?.mul?.value || '',
          propertyId: ref.site,
          propertyLabel: `Wikipedia (${ref.lang})`,
          id: ref.title,
          strategy: 'wikipedia',
        });
      }
      return hits;
    } catch {
      return [];
    }
  }

  async function resolveByIdValue(id, { signal } = {}) {
    if (!sparql || signal?.aborted) return { hits: [], endpoints: [] };
    const lit = escapeSparqlLiteral(id);
    const q = `
      SELECT DISTINCT ?item ?itemLabel ?idProp ?idPropLabel WHERE {
        VALUES ?rawValue { "${lit}" }
        ?idProp wikibase:propertyType wikibase:ExternalId ;
                wikibase:directClaim ?pWdt .
        ?item ?pWdt ?rawValue .
        OPTIONAL { ?item rdfs:label ?itemEn . FILTER(LANG(?itemEn) = "en") }
        OPTIONAL { ?item rdfs:label ?itemMul . FILTER(LANG(?itemMul) = "mul") }
        BIND(COALESCE(?itemEn, ?itemMul) AS ?itemLabel)
        OPTIONAL { ?idProp rdfs:label ?propEn . FILTER(LANG(?propEn) = "en") }
        OPTIONAL { ?idProp rdfs:label ?propMul . FILTER(LANG(?propMul) = "mul") }
        BIND(COALESCE(?propEn, ?propMul) AS ?idPropLabel)
      } LIMIT 60
    `;
    const res = await sparql.select(q, { signal });
    const hits = (res.bindings || []).map((b) => {
      const qid = qidOf(b.item?.value);
      const propId = qidOf(b.idProp?.value);
      return {
        qid,
        item: b.item?.value || '',
        itemLabel: b.itemLabel?.value || qid,
        propertyId: propId,
        property: b.idProp?.value || '',
        propertyLabel: b.idPropLabel?.value || propId,
        id,
        strategy: 'exact-id',
      };
    }).filter((h) => h.qid);
    return { hits, endpoints: res.meta?.endpoint ? [res.meta.endpoint] : [] };
  }

  async function resolveByUrlPattern(url, { signal } = {}) {
    if (!sparql || signal?.aborted) return { hits: [], endpoints: [] };
    const fullUrl = /^[a-z][a-z0-9+.-]*:\/\//i.test(url) ? url : `https://${url}`;
    const litUrl = escapeSparqlLiteral(fullUrl);
    const q1 = `
      SELECT DISTINCT ?prop ?propLabel ?pattern ?pWdt WHERE {
        BIND("${litUrl}" AS ?u)
        ?prop wikibase:propertyType wikibase:ExternalId ;
              wdt:P8966 ?pattern ;
              wikibase:directClaim ?pWdt .
        FILTER regex(?u, ?pattern, "i")
        OPTIONAL { ?prop rdfs:label ?propEn . FILTER(LANG(?propEn) = "en") }
        OPTIONAL { ?prop rdfs:label ?propMul . FILTER(LANG(?propMul) = "mul") }
        BIND(COALESCE(?propEn, ?propMul) AS ?propLabel)
      } LIMIT 25
    `;
    const r1 = await sparql.select(q1, { signal });
    const endpoints = r1.meta?.endpoint ? [r1.meta.endpoint] : [];
    const props = r1.bindings || [];
    if (!props.length) return { hits: [], endpoints };

    for (const row of props) {
      if (signal?.aborted) break;
      const pattern = row.pattern?.value;
      const pWdt = row.pWdt?.value;
      const propUri = row.prop?.value || '';
      const propId = qidOf(propUri);
      const propLabel = row.propLabel?.value || propId;
      if (!pattern || !pWdt) continue;

      let m = null;
      try {
        m = new RegExp(pattern, 'i').exec(fullUrl);
      } catch {
        continue;
      }
      if (!m || !m[1]) continue;
      const id = m[1];
      const litId = escapeSparqlLiteral(id);

      const q2 = `
        SELECT DISTINCT ?item ?itemLabel WHERE {
          VALUES ?v { "${litId}" }
          ?item <${pWdt}> ?v .
          OPTIONAL { ?item rdfs:label ?itemEn . FILTER(LANG(?itemEn) = "en") }
          OPTIONAL { ?item rdfs:label ?itemMul . FILTER(LANG(?itemMul) = "mul") }
          BIND(COALESCE(?itemEn, ?itemMul) AS ?itemLabel)
        } LIMIT 50
      `;
      const r2 = await sparql.select(q2, { signal });
      if (r2.meta?.endpoint) endpoints.push(r2.meta.endpoint);
      const rows = r2.bindings || [];
      if (rows.length) {
        const hits = rows.map((r) => {
          const qid = qidOf(r.item?.value);
          return {
            qid,
            item: r.item?.value || '',
            itemLabel: r.itemLabel?.value || qid,
            propertyId: propId,
            property: propUri,
            propertyLabel: propLabel,
            id,
            url: fullUrl,
            strategy: 'p8966-url',
          };
        }).filter((h) => h.qid);
        if (hits.length) return { hits, endpoints };
      }
    }
    return { hits: [], endpoints };
  }

  async function resolveFresh(norm, { signal, forceRefresh = false } = {}) {
    const t0 = Date.now();
    const inTok = tokenize(norm);

    // Fast-path 0a: direct Wikidata QID / ueue URL
    const directQid = extractDirectQid(norm);
    if (directQid) {
      const hits = await resolveDirectQid(directQid, { signal });
      return {
        query: norm,
        hits: hits.map((h) => ({ ...h, score: buildScore(h, inTok) })),
        strategy: 'qid',
        _meta: { source: 'live', endpoints: ['wbgetentities'], durationMs: Date.now() - t0 },
      };
    }

    // Fast-path 0b: Wikipedia URL
    const wikiRef = extractWikipediaRef(norm);
    if (wikiRef) {
      const hits = await resolveWikipedia(wikiRef, { signal });
      if (hits.length) {
        return {
          query: norm,
          hits: hits.map((h) => ({ ...h, score: buildScore(h, inTok) })),
          strategy: 'wikipedia',
          _meta: { source: 'live', endpoints: ['wbgetentities'], durationMs: Date.now() - t0 },
        };
      }
    }

    // Edge SWR cache (when running in browser with edgeBase enabled)
    const edgeBase = typeof getEdgeBase === 'function' ? getEdgeBase() : null;
    if (edgeBase && transport) {
      try {
        const qs = `q=${encodeURIComponent(norm)}${forceRefresh ? '&refresh=1' : ''}`;
        const res = await transport(`${edgeBase}/magic?${qs}`, { signal, timeoutMs: 15000 });
        if (res.ok) {
          const data = await res.json();
          if (data && Array.isArray(data.hits)) {
            const edgeStatus = (res.headers.get('X-Yew-Edge-Cache') || data._meta?.edgeCache || 'hit').toLowerCase();
            data._meta = {
              ...(data._meta || {}),
              source: edgeStatus === 'hit' ? 'edge-hit' : 'live',
              via: 'cf-edge',
              edgeCache: edgeStatus,
              endpoints: [`cf-edge(${edgeStatus})`, ...(data._meta?.endpoints || [])],
              durationMs: Date.now() - t0,
            };
            return data;
          }
        }
      } catch (err) {
        if (signal?.aborted) throw err;
        // Automatic fallback to direct browser SPARQL
      }
    }

    const urlFirst = looksLikeUrl(norm);
    const endpoints = [];

    // Strategy 1
    const s1 = urlFirst
      ? await resolveByUrlPattern(norm, { signal })
      : await resolveByIdValue(norm, { signal });
    endpoints.push(...s1.endpoints);
    if (s1.hits.length) {
      const hits = dedupeHits(s1.hits).map((h) => ({ ...h, score: buildScore(h, inTok) }));
      hits.sort((a, b) => b.score.total - a.score.total);
      return {
        query: norm,
        hits,
        strategy: urlFirst ? 'p8966-url' : 'exact-id',
        _meta: { source: 'live', endpoints: [...new Set(endpoints)], durationMs: Date.now() - t0 },
      };
    }

    // Strategy 2
    if (!signal?.aborted) {
      const s2 = urlFirst
        ? await resolveByIdValue(norm, { signal })
        : await resolveByUrlPattern(norm, { signal });
      endpoints.push(...s2.endpoints);
      if (s2.hits.length) {
        const hits = dedupeHits(s2.hits).map((h) => ({ ...h, score: buildScore(h, inTok) }));
        hits.sort((a, b) => b.score.total - a.score.total);
        return {
          query: norm,
          hits,
          strategy: urlFirst ? 'exact-id' : 'p8966-url',
          _meta: { source: 'live', endpoints: [...new Set(endpoints)], durationMs: Date.now() - t0 },
        };
      }
    }

    // Strategy 3: candidate IDs (strictly sequential to respect WDQS concurrency limits)
    let agg = [];
    const cands = extractCandidateIds(norm).filter((c) => c !== norm).slice(0, 4);
    for (const cand of cands) {
      if (signal?.aborted) break;
      const sc = await resolveByIdValue(cand, { signal });
      endpoints.push(...sc.endpoints);
      for (const h of sc.hits) {
        agg.push({ ...h, strategy: 'candidate-id' });
      }
    }
    agg = dedupeHits(agg).map((h) => ({ ...h, score: buildScore(h, inTok) }));
    agg.sort((a, b) => b.score.total - a.score.total);

    return {
      query: norm,
      hits: agg,
      strategy: agg.length ? 'candidate-id' : 'none',
      _meta: { source: 'live', endpoints: [...new Set(endpoints)], durationMs: Date.now() - t0 },
    };
  }

  async function resolve(raw, { signal, forceRefresh = false } = {}) {
    const norm = normalizeMagicInput(raw);
    if (!norm) {
      return { query: '', hits: [], strategy: 'none', _meta: { source: 'empty', durationMs: 0 } };
    }

    const cacheKey = `yew:magic:v1:${norm}`;
    if (cache && !forceRefresh) {
      const cached = await cache.get(cacheKey);
      if (cached && cached.data && Array.isArray(cached.data.hits)) {
        // Background refresh if stale
        if (cached.stale) {
          resolveFresh(norm, { forceRefresh: true }).then((fresh) => {
            if (fresh && fresh.hits?.length) cache.set(cacheKey, fresh);
          }).catch(() => {});
        }
        return {
          ...cached.data,
          _meta: {
            ...(cached.data._meta || {}),
            source: cached.fresh ? 'cache-fresh' : 'cache-stale',
            ageMs: cached.ageMs || 0,
          },
        };
      }
    }

    const data = await resolveFresh(norm, { signal, forceRefresh });
    if (cache && data && data.hits?.length > 0) {
      cache.set(cacheKey, data).catch(() => {});
    }
    return data;
  }

  return {
    resolve,
    classifyMagicQuery,
    normalizeMagicInput,
  };
}
