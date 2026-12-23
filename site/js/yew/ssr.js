// site/js/yew/ssr.js
// Pure, DOM-free, host-agnostic SSR module for public Wikidata entity pages.
// Reuses site/js/yew/render.js (single source of truth shared 1:1 with rendering.js)
// and hierarchy.js property-closure so SSR & JS render identical Creative work / Authority control / Other sections.

import {
  buildEntitySlug,
  extractEntityYear,
  extractEntityDateBadge,
  formatEntityPath,
  computePartonomyRefs,
} from './router.js';
import {
  escHtml,
  extractFormatterRules,
  resolveFormatterUrl,
  renderEntityHeroHtml,
  renderRefsBarInnerHtml,
  renderPropertySectionsHtml,
  renderPartonomyHtml,
  renderVersionColophonHtml,
} from './render.js';
import { classifyMagicQuery } from './magic.js';

export { escHtml };

function escJsonLd(obj) {
  return JSON.stringify(obj).replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026');
}

function extractClaimStrings(entity, pid, max = 5) {
  const list = entity?.claims?.[pid];
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const c of list) {
    const dv = c?.mainsnak?.datavalue;
    if (!dv) continue;
    if (dv.type === 'string' && dv.value) out.push(String(dv.value));
    if (out.length >= max) break;
  }
  return out;
}

function extractClaimQids(entity, pid, max = 8) {
  const list = entity?.claims?.[pid];
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const c of list) {
    const id = c?.mainsnak?.datavalue?.value?.id;
    if (id && !out.includes(id)) out.push(id);
    if (out.length >= max) break;
  }
  return out;
}

function formatClaimScalar(dv) {
  if (!dv) return '';
  if (dv.type === 'time' && dv.value?.time) {
    const m = String(dv.value.time).match(/^[+-]?(\d{4})(?:-(\d{2})-(\d{2}))?/);
    if (!m) return String(dv.value.time);
    const prec = dv.value.precision;
    if (prec <= 9 || m[2] === '00') return m[1];
    if (prec === 10 || m[3] === '00') return `${m[1]}-${m[2]}`;
    return `${m[1]}-${m[2]}-${m[3]}`;
  }
  if (dv.type === 'quantity' && dv.value?.amount != null) {
    const num = Math.abs(parseFloat(dv.value.amount));
    if (isNaN(num)) return '';
    const unit = String(dv.value.unit || '');
    if (unit.endsWith('Q7727')) return `${Math.round(num)} min`;
    if (unit.endsWith('Q25235')) return `${Math.round(num * 60)} min`;
    return String(Math.round(num));
  }
  if (dv.type === 'monolingualtext' && dv.value?.text) {
    return String(dv.value.text);
  }
  if (dv.type === 'string' && dv.value) {
    return String(dv.value);
  }
  return '';
}

async function fetchBatchedEntities(ids, props, fetchJson) {
  const clean = [...new Set((ids || []).filter(Boolean))];
  const out = {};
  const batches = [];
  for (let i = 0; i < clean.length; i += 50) batches.push(clean.slice(i, i + 50));
  await Promise.all(batches.map(async (batch) => {
    try {
      const data = await fetchJson(
        `https://www.wikidata.org/w/api.php?action=wbgetentities&ids=${batch.join('|')}&props=${props}&languages=en|mul&format=json&origin=*`
      );
      Object.assign(out, data?.entities || {});
    } catch {}
  }));
  return out;
}

async function fetchPublicCover(entity, fetchJson, depth = 0, visited = new Set()) {
  if (!entity) return null;
  if (entity.id) visited.add(entity.id);

  // 0. Zero-key TVmaze (posters + widescreen backdrops for TV shows, works in SSR for everyone!)
  const p8600 = extractClaimStrings(entity, 'P8600', 1)[0];
  const p4835 = extractClaimStrings(entity, 'P4835', 1)[0];
  const p345 = extractClaimStrings(entity, 'P345', 1)[0];
  const p12196 = extractClaimStrings(entity, 'P12196', 1)[0];
  if (p8600 || p4835 || (p345 && !p12196)) {
    let show = null;
    if (p8600) show = await fetchJson(`https://api.tvmaze.com/shows/${encodeURIComponent(p8600)}`).catch(() => null);
    if (!show && p4835) show = await fetchJson(`https://api.tvmaze.com/lookup/shows?thetvdb=${encodeURIComponent(p4835)}`).catch(() => null);
    if (!show && p345 && !p12196) show = await fetchJson(`https://api.tvmaze.com/lookup/shows?imdb=${encodeURIComponent(p345)}`).catch(() => null);
    if (show?.id) {
      const poster = show.image?.original || show.image?.medium || '';
      let bg = '';
      try {
        const imgs = await fetchJson(`https://api.tvmaze.com/shows/${encodeURIComponent(show.id)}/images`);
        if (Array.isArray(imgs)) {
          const bgRec = imgs.find(im => im?.type === 'background' && im?.main && (im.resolutions?.original?.url || im.resolutions?.medium?.url))
            || imgs.find(im => im?.type === 'background' && (im.resolutions?.original?.url || im.resolutions?.medium?.url));
          if (bgRec) bg = bgRec.resolutions?.original?.url || bgRec.resolutions?.medium?.url || '';
        }
      } catch {}
      if (poster || bg) {
        return {
          url: poster || bg,
          backgroundUrl: bg || undefined,
          source: 'tvmaze',
          sourceUrl: show.url || `https://www.tvmaze.com/shows/${show.id}`,
        };
      }
    }
  }

  // 0.5. Zero-key Cinemeta / Metahub (posters + widescreen backdrops for films & TV by IMDb P345)
  if (p345 && /^tt\d+$/i.test(p345)) {
    const kinds = (p4835 || p8600) ? ['series', 'movie'] : ['movie', 'series'];
    for (const kind of kinds) {
      try {
        const json = await fetchJson(`https://v3-cinemeta.strem.io/meta/${kind}/${encodeURIComponent(p345)}.json`);
        const meta = json?.meta;
        if (!meta) continue;
        const rawPoster = meta.poster || '';
        const bg = meta.background || '';
        if (!rawPoster && !bg) continue;
        const poster = rawPoster ? rawPoster.replace('/poster/small/', '/poster/medium/') : bg;
        return {
          url: poster,
          backgroundUrl: bg || undefined,
          source: 'cinemeta',
          sourceUrl: `https://www.imdb.com/title/${encodeURIComponent(p345)}/`,
        };
      } catch {}
    }
  }

  // 1. enwiki pageimage, then up to 4 other *wiki sitelinks in parallel (preferred over Commons P154 logo!)
  const sitelinks = entity?.sitelinks || {};
  const tryWikiSummary = async (wikiKey) => {
    const title = sitelinks[wikiKey]?.title;
    if (!title) return null;
    const lang = wikiKey.replace(/wiki$/, '').replace(/_/g, '-');
    try {
      const sum = await fetchJson(
        `https://${lang}.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(title.replace(/ /g, '_'))}`
      );
      const url = sum?.originalimage?.source || sum?.thumbnail?.source || '';
      if (url) {
        return {
          url,
          source: `${lang}wiki`,
          sourceUrl: sum?.content_urls?.desktop?.page || `https://${lang}.wikipedia.org/wiki/${encodeURIComponent(title.replace(/ /g, '_'))}`,
        };
      }
    } catch {}
    return null;
  };
  if (sitelinks.enwiki) {
    const enHit = await tryWikiSummary('enwiki');
    if (enHit) return enHit;
  }
  const otherWikiKeys = Object.keys(sitelinks)
    .filter(k => k !== 'enwiki' && k.endsWith('wiki') && !k.includes('commons') && !k.includes('quote') && !k.includes('source'))
    .slice(0, 4);
  if (otherWikiKeys.length) {
    const otherHits = await Promise.all(otherWikiKeys.map(tryWikiSummary));
    const found = otherHits.find(Boolean);
    if (found) return found;
  }

  for (const pid of ['P18', 'P154']) {
    const fname = extractClaimStrings(entity, pid, 1)[0];
    if (fname) {
      const clean = fname.replace(/ /g, '_');
      let directUrl = '';
      try {
        const info = await fetchJson(
          `https://commons.wikimedia.org/w/api.php?action=query&titles=${encodeURIComponent('File:' + clean)}&prop=imageinfo&iiprop=url&iiurlwidth=800&format=json&origin=*`
        );
        const pages = Object.values(info?.query?.pages || {});
        const ii = pages[0]?.imageinfo?.[0];
        directUrl = ii?.thumburl || ii?.url || '';
      } catch {}
      return {
        url: directUrl || `https://commons.wikimedia.org/wiki/Special:FilePath/${encodeURIComponent(clean)}?width=800`,
        source: 'commons',
        sourceUrl: `https://commons.wikimedia.org/wiki/File:${encodeURIComponent(clean)}`,
      };
    }
  }

  // Fallback: walk up parent claims (P4908 season -> P179 series -> P361 part of), up to 2 hops (1:1 parity with cover-art.js)
  if (depth < 2) {
    const parentQids = [];
    for (const pid of ['P4908', 'P179', 'P361']) {
      for (const q of extractClaimQids(entity, pid, 1)) {
        if (!visited.has(q) && !parentQids.includes(q)) parentQids.push(q);
      }
    }
    for (const parentQid of parentQids) {
      visited.add(parentQid);
      try {
        const data = await fetchJson(
          `https://www.wikidata.org/w/api.php?action=wbgetentities&ids=${encodeURIComponent(parentQid)}&props=claims|sitelinks&format=json&origin=*`
        );
        const parentEntity = data?.entities?.[parentQid];
        if (!parentEntity) continue;
        const parentHit = await fetchPublicCover(parentEntity, fetchJson, depth + 1, visited);
        if (parentHit) {
          return {
            ...parentHit,
            source: parentHit.source.includes('via ') ? parentHit.source : `${parentHit.source} (via ${parentQid})`,
          };
        }
      } catch {}
    }
  }

  return null;
}

function ogTypeFromSchemaType(schemaType) {
  switch (schemaType) {
    case 'Movie': return 'video.movie';
    case 'TVEpisode': return 'video.episode';
    case 'TVSeries': return 'video.tv_show';
    case 'Book': return 'book';
    case 'Person': return 'profile';
    case 'MusicAlbum': return 'music.album';
    default: return 'website';
  }
}

function extractSchemaTypeFromP1709(qids, entitiesMap) {
  for (const q of (qids || [])) {
    const claims = entitiesMap?.[q]?.claims?.P1709 || [];
    for (const c of claims) {
      const val = c?.mainsnak?.datavalue?.value;
      if (typeof val !== 'string') continue;
      const m = val.match(/^https?:\/\/schema\.org\/([A-Z][A-Za-z0-9]+)$/);
      if (m) return m[1];
    }
  }
  return null;
}

/**
 * Pure ontology resolution: fetches the entire P279* (subclass of) ancestor DAG + P1709 (schema.org/*)
 * in a single SPARQL query (unlimited depth, zero hop cap, zero hardcoded QIDs), then runs a local
 * in-memory BFS from P31 to pick the nearest / most specific Schema.org class.
 */
async function resolveSchemaAndOgType(p31Ids, { sparql = null, fetchJson = null, schemaTypeCache = null } = {}) {
  const roots = (p31Ids || []).filter(q => /^Q\d+$/.test(q));
  if (!roots.length) return { schemaType: 'Thing', ogType: 'website' };

  const cacheKey = roots.join(',');
  if (schemaTypeCache?.get) {
    try {
      const hit = await schemaTypeCache.get(cacheKey);
      if (hit?.schemaType) return hit;
    } catch {}
  }

  const finish = (schemaType) => {
    const out = { schemaType, ogType: ogTypeFromSchemaType(schemaType) };
    if (schemaTypeCache?.set) {
      Promise.resolve(schemaTypeCache.set(cacheKey, out)).catch(() => {});
    }
    return out;
  };

  if (sparql?.select) {
    try {
      const vals = roots.map(q => `wd:${q}`).join(' ');
      const query = `
SELECT DISTINCT ?node ?parent ?schema WHERE {
  VALUES ?root { ${vals} }
  ?root wdt:P279* ?node .
  OPTIONAL { ?node wdt:P279 ?parent . }
  OPTIONAL {
    ?node wdt:P1709 ?schema .
    FILTER(STRSTARTS(STR(?schema), "https://schema.org/") || STRSTARTS(STR(?schema), "http://schema.org/"))
  }
}`;
      const { bindings } = await sparql.select(query);
      const parents = new Map();
      const schemas = new Map();
      for (const b of (bindings || [])) {
        const node = b.node?.value?.split('/').pop();
        if (!node) continue;
        const parent = b.parent?.value?.split('/').pop();
        if (parent) {
          if (!parents.has(node)) parents.set(node, new Set());
          parents.get(node).add(parent);
        }
        const rawSchema = b.schema?.value || '';
        const m = rawSchema.match(/^https?:\/\/schema\.org\/([A-Z][A-Za-z0-9]+)$/);
        if (m && !schemas.has(node)) {
          schemas.set(node, m[1]);
        }
      }
      // In-memory BFS over the full P279* DAG -> guaranteed shortest-path (most specific) schema.org type
      const visited = new Set(roots);
      const queue = [...roots];
      while (queue.length > 0) {
        const cur = queue.shift();
        if (schemas.has(cur)) {
          return finish(schemas.get(cur));
        }
        for (const p of (parents.get(cur) || [])) {
          if (!visited.has(p)) {
            visited.add(p);
            queue.push(p);
          }
        }
      }
      return finish('Thing');
    } catch {
      // Fall through to wbgetentities BFS if SPARQL is unavailable
    }
  }

  if (fetchJson) {
    const visited = new Set();
    let frontier = [...roots];
    while (frontier.length > 0) {
      const batch = frontier.filter(q => q && !visited.has(q)).slice(0, 50);
      if (!batch.length) break;
      batch.forEach(q => visited.add(q));
      const ents = await fetchBatchedEntities(batch, 'claims', fetchJson).catch(() => ({}));
      const found = extractSchemaTypeFromP1709(batch, ents);
      if (found) return finish(found);
      const next = [];
      for (const q of batch) {
        for (const c of (ents?.[q]?.claims?.P279 || [])) {
          const parentQid = c?.mainsnak?.datavalue?.value?.id;
          if (parentQid && !visited.has(parentQid) && !next.includes(parentQid)) {
            next.push(parentQid);
          }
        }
      }
      frontier = next;
    }
  }
  return finish('Thing');
}

export function formatSnapshotTimestamp(ts, timeZone = 'UTC') {
  const d = new Date(ts || Date.now());
  if (isNaN(d.getTime())) return '';
  const tz = timeZone || 'UTC';
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: 'numeric',
      minute: '2-digit',
      second: '2-digit',
      hour12: true,
      timeZoneName: 'short',
    }).formatToParts(d);
    const get = (t) => parts.find(p => p.type === t)?.value || '';
    const yr = get('year');
    const mo = get('month');
    const da = get('day');
    const hr = get('hour');
    const mi = get('minute');
    const se = get('second');
    const dp = get('dayPeriod');
    const tzName = get('timeZoneName') || tz;
    return `${yr}-${mo}-${da} ${hr}:${mi}:${se} ${dp} ${tzName}`;
  } catch {
    return d.toISOString().slice(0, 19).replace('T', ' ') + ' UTC';
  }
}

/**
 * Starts a 3-stage entity fetch for progressive HTML streaming:
 *  - Stage 1 (fast, ~250-350ms): entity metadata + cover + schema.org type (ready to flush <head> + Hero!)
 *  - Stage 2 (parallel): property definitions + closure + referenced item labels (flushes #propertiesSlot!)
 *  - Stage 3 (parallel from t=0): full SPARQL partonomy hierarchy (flushes #seriesSlot + caches full bundle!)
 */
export async function startStagedEntityBundle(qid, {
  transport = null,
  sparql = null,
  hierarchyService = null,
  schemaTypeCache = null,
} = {}) {
  const cleanQid = String(qid || '').trim().toUpperCase();
  const fetchJson = async (url, timeoutMs = 10000) => {
    const res = transport
      ? await transport(url, { timeoutMs })
      : await fetch(url);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  };

  // Start entity fetch + full hierarchy fetch in parallel at t=0
  const hierarchyPromise = (hierarchyService
    ? hierarchyService.exploreHierarchy(cleanQid)
    : Promise.resolve(null)
  ).catch(() => null);

  const entData = await fetchJson(
    `https://www.wikidata.org/w/api.php?action=wbgetentities&ids=${encodeURIComponent(cleanQid)}&props=labels|descriptions|aliases|claims|sitelinks&format=json&origin=*`
  );

  const entitiesMap = entData?.entities || {};
  const entity = entitiesMap[cleanQid] || Object.values(entitiesMap)[0];
  if (!entity || entity.missing !== undefined) {
    return { status: 'missing', qid: cleanQid };
  }
  if (entity.id && entity.id.toUpperCase() !== cleanQid) {
    return { status: 'redirect', qid: entity.id.toUpperCase(), fromQid: cleanQid };
  }

  const pickAny = (obj, fb = '') => {
    if (!obj || typeof obj !== 'object') return fb;
    if (obj.en?.value) return obj.en.value;
    if (obj.mul?.value) return obj.mul.value;
    const first = Object.values(obj).find(v => v?.value);
    return first?.value || fb;
  };
  const label = pickAny(entity.labels, cleanQid);
  const description = pickAny(entity.descriptions, '');
  const aliases = (entity.aliases?.en || entity.aliases?.mul || [])
    .map(a => a?.value)
    .filter(v => v && v.toLowerCase() !== label.toLowerCase())
    .slice(0, 6);
  const year = extractEntityYear(entity);
  const dateBadge = extractEntityDateBadge(entity);
  const canonicalSlug = buildEntitySlug(label, year);
  const canonicalPath = formatEntityPath(cleanQid, { slug: canonicalSlug });

  const claimsObj = entity.claims || {};
  const allPids = Object.keys(claimsObj);
  const refQids = new Set();
  for (const pid of allPids) {
    for (const c of (claimsObj[pid] || [])) {
      const rv = c?.mainsnak?.datavalue?.value;
      if (rv && rv['entity-type'] === 'item' && rv.id) {
        refQids.add(rv.id);
      }
    }
  }
  const p31Ids = extractClaimQids(entity, 'P31', 5);
  const baseSameAs = [`https://www.wikidata.org/entity/${cleanQid}`];
  const enwikiTitle = entity.sitelinks?.enwiki?.title;
  if (enwikiTitle) {
    baseSameAs.push(`https://en.wikipedia.org/wiki/${encodeURIComponent(enwikiTitle.replace(/ /g, '_'))}`);
  }

  // Kick off Stage 2 (properties + labels + closure) in parallel with Stage 1 (cover + schemaType)
  const propertiesPromise = (async () => {
    const [propEntities, closureRes, refEntities] = await Promise.all([
      fetchBatchedEntities(allPids, 'labels|claims', fetchJson),
      hierarchyService?.getPropertyClosure
        ? hierarchyService.getPropertyClosure(allPids).catch(() => ({ data: {} }))
        : Promise.resolve({ data: {} }),
      fetchBatchedEntities(Array.from(refQids), 'labels', fetchJson),
    ]);

    const closureMapping = closureRes?.data || closureRes || {};
    const propDefinitions = {};
    for (const pid of allPids) {
      const pe = propEntities?.[pid];
      const pLabel = pe?.labels?.en?.value || pe?.labels?.mul?.value || pid;
      const formatterRules = extractFormatterRules(pe?.claims?.P1630);
      propDefinitions[pid] = {
        label: pLabel,
        formatter: formatterRules.find(r => r.rank === 'preferred')?.url || formatterRules[0]?.url || null,
        formatterRules,
      };
    }

    const itemLabels = {};
    for (const q of refQids) {
      const e = refEntities?.[q];
      itemLabels[q] = e?.labels?.en?.value || e?.labels?.mul?.value || q;
    }

    const propertyRows = [];
    const sameAs = [...baseSameAs];
    for (const pid of allPids) {
      const row = { prop: pid, values: [] };
      const propDef = propDefinitions[pid];
      for (const claim of (claimsObj[pid] || [])) {
        const dv = claim?.mainsnak?.datavalue;
        if (!dv) continue;
        const rv = dv.value;
        if (rv && rv['entity-type'] === 'item' && rv.id) {
          row.values.push({ type: 'wikidata', qid: rv.id, display: rv.id, hyperlink: rv.id });
        } else {
          const display = formatClaimScalar(dv);
          if (!display) continue;
          let hyperlink = resolveFormatterUrl(propDef?.formatterRules, display);
          if (hyperlink) {
            if (/^https?:\/\//i.test(hyperlink) && sameAs.length < 25) {
              sameAs.push(hyperlink);
            }
          } else if (/^https?:\/\//i.test(display)) {
            hyperlink = display;
          }
          row.values.push({ type: 'text', display, hyperlink });
        }
      }
      if (row.values.length > 0) {
        propertyRows.push(row);
      }
    }
    return { propertyRows, propDefinitions, closureMapping, itemLabels, sameAs };
  })();

  // Await ONLY fast Stage 1 (cover + edge-cached schemaType) so <head> + Hero flush immediately!
  const [cover, schemaInfo] = await Promise.all([
    fetchPublicCover(entity, fetchJson).catch(() => null),
    resolveSchemaAndOgType(p31Ids, { sparql, fetchJson, schemaTypeCache }).catch(() => ({ schemaType: 'Thing', ogType: 'website' })),
  ]);
  const { schemaType, ogType } = schemaInfo;

  const stage1Bundle = {
    status: 'ok',
    qid: cleanQid,
    label,
    description,
    aliases,
    year,
    dateBadge,
    canonicalSlug,
    canonicalPath,
    cover,
    propertyRows: [],
    propDefinitions: {},
    closureMapping: {},
    itemLabels: {},
    sitelinks: entity.sitelinks || {},
    sameAs: baseSameAs,
    schemaType,
    ogType,
    hierarchy: null,
    fetchedAt: Date.now(),
  };

  const fullBundlePromise = Promise.all([propertiesPromise, hierarchyPromise]).then(([props, hierarchy]) => ({
    ...stage1Bundle,
    ...props,
    hierarchy,
    fetchedAt: Date.now(),
  }));

  return {
    status: 'ok',
    stage1Bundle,
    propertiesPromise,
    hierarchyPromise,
    fullBundlePromise,
  };
}

export async function fetchPublicEntityBundle(qid, opts = {}) {
  const staged = await startStagedEntityBundle(qid, opts);
  if (staged.status !== 'ok') return staged;
  return staged.fullBundlePromise;
}

export function buildHeadTags(bundle, {
  origin = 'https://ueue.7ur.it',
  currentPath = '',
  noIndex = false,
} = {}) {
  const cleanOrigin = String(origin || 'https://ueue.7ur.it').replace(/\/+$/, '');
  const titleCore = bundle.year && !String(bundle.label).includes(bundle.year)
    ? `${bundle.label} (${bundle.year})`
    : bundle.label;
  const pageTitle = `${titleCore} — ueue🫵`;

  const rowsByProp = Object.fromEntries((bundle.propertyRows || []).map(r => [r.prop, r.values]));
  const lbl = (q) => bundle.itemLabels?.[q] || q;
  const firstText = (pid) => rowsByProp[pid]?.find(v => v.type === 'text' && v.display)?.display || '';
  const firstLabels = (pid, n = 2) => (rowsByProp[pid] || []).filter(v => v.qid).slice(0, n).map(v => lbl(v.qid));

  // Build concise, metadata-rich description (no generic boilerplate!)
  const descBits = [];
  if (bundle.description) descBits.push(bundle.description);
  const descLower = String(bundle.description || '').toLowerCase();
  const runtime = firstText('P2047');
  if (runtime && !descLower.includes(runtime.toLowerCase())) descBits.push(runtime);
  const seasons = firstText('P2437');
  const episodes = firstText('P1113');
  if (seasons) descBits.push(`${seasons} ${Number(seasons) === 1 ? 'season' : 'seasons'}`);
  else if (episodes) descBits.push(`${episodes} ${Number(episodes) === 1 ? 'episode' : 'episodes'}`);
  const genres = firstLabels('P136', 2).filter(g => !descLower.includes(g.toLowerCase()));
  if (genres.length) descBits.push(genres.join(', '));
  if (!bundle.description) {
    const creators = firstLabels('P57', 2).length ? firstLabels('P57', 2)
      : (firstLabels('P50', 2).length ? firstLabels('P50', 2) : firstLabels('P170', 2));
    if (creators.length) descBits.push(`by ${creators.join(', ')}`);
  }
  const metaDesc = descBits.length
    ? descBits.join(' · ')
    : `${titleCore} (${bundle.qid})`;

  const canonicalUrl = `${cleanOrigin}${bundle.canonicalPath}`;
  const ogUrl = `${cleanOrigin}${currentPath || bundle.canonicalPath}`;

  const jsonLd = {
    '@context': 'https://schema.org',
    '@type': bundle.schemaType || 'CreativeWork',
    name: bundle.label,
    url: canonicalUrl,
    sameAs: bundle.sameAs || [`https://www.wikidata.org/entity/${bundle.qid}`],
  };
  if (bundle.description) jsonLd.description = bundle.description;
  if (bundle.aliases?.length) jsonLd.alternateName = bundle.aliases;
  if (bundle.year) jsonLd.datePublished = bundle.year;
  if (bundle.cover?.url) jsonLd.image = bundle.cover.url;

  if (rowsByProp.P57?.length) {
    jsonLd.director = rowsByProp.P57.filter(v => v.qid).map(v => ({ '@type': 'Person', name: lbl(v.qid) }));
  }
  if (rowsByProp.P50?.length) {
    jsonLd.author = rowsByProp.P50.filter(v => v.qid).map(v => ({ '@type': 'Person', name: lbl(v.qid) }));
  }
  if (rowsByProp.P136?.length) {
    jsonLd.genre = rowsByProp.P136.filter(v => v.qid).map(v => lbl(v.qid));
  }

  // Use compact side thumbnail ('summary') for portrait posters; reserve 'summary_large_image' for true widescreen backdrops
  const twitterCard = bundle.cover?.backgroundUrl ? 'summary_large_image' : 'summary';

  const tags = [
    `<meta name="description" content="${escHtml(metaDesc)}">`,
    `<link rel="canonical" href="${escHtml(canonicalUrl)}">`,
    noIndex ? `<meta name="robots" content="noindex, follow">` : '',
    `<meta property="og:site_name" content="ueue🫵">`,
    `<meta property="og:type" content="${escHtml(bundle.ogType || 'website')}">`,
    `<meta property="og:title" content="${escHtml(titleCore)}">`,
    `<meta property="og:description" content="${escHtml(metaDesc)}">`,
    `<meta property="og:url" content="${escHtml(ogUrl)}">`,
    bundle.cover?.url ? `<meta property="og:image" content="${escHtml(bundle.cover.url)}">` : '',
    bundle.cover?.url ? `<meta property="og:image:alt" content="${escHtml(bundle.label)}">` : '',
    `<meta name="twitter:card" content="${twitterCard}">`,
    `<meta name="twitter:title" content="${escHtml(titleCore)}">`,
    `<meta name="twitter:description" content="${escHtml(metaDesc)}">`,
    bundle.cover?.url ? `<meta name="twitter:image" content="${escHtml(bundle.cover.url)}">` : '',
    `<script type="application/ld+json">${escJsonLd(jsonLd)}</script>`,
  ].filter(Boolean);

  return {
    title: pageTitle,
    metaDesc,
    canonicalUrl,
    headHtml: tags.join('\n  '),
    jsonLd,
  };
}

export function renderSsrPropertiesSlotHtml(bundle, {
  currentPath = '',
  preserveParams = null,
  expandMode = '',
} = {}) {
  const activePath = currentPath || bundle.canonicalPath;
  const expandParams = new URLSearchParams(preserveParams || '');
  expandParams.delete('refresh');
  expandParams.set('expand', expandMode === 'all' ? 'none' : 'all');
  const expandQs = expandParams.toString();
  const expandToggleHref = `${activePath}${expandQs ? '?' + expandQs : ''}`;

  const hasPropsOrSitelinks = (bundle.propertyRows?.length > 0) || (Object.keys(bundle.sitelinks || {}).length > 0);
  const propsHtml = hasPropsOrSitelinks
    ? renderPropertySectionsHtml({
        propertyRows: bundle.propertyRows || [],
        propDefinitions: bundle.propDefinitions || {},
        closureMapping: bundle.closureMapping || {},
        itemLabels: bundle.itemLabels || {},
        sitelinks: bundle.sitelinks || {},
        interactive: false,
        expandMode,
        expandToggleHref,
      })
    : '';
  return propsHtml ? `<div id="propertiesSlot">${propsHtml}</div>` : '';
}

export function renderSsrSeriesSlotHtml(bundle, {
  currentPath = '',
  preserveParams = null,
  expandMode = '',
} = {}) {
  const activePath = currentPath || bundle.canonicalPath;
  const expandParams = new URLSearchParams(preserveParams || '');
  expandParams.delete('refresh');
  expandParams.set('expand', expandMode === 'all' ? 'none' : 'all');
  const expandQs = expandParams.toString();
  const expandToggleHref = `${activePath}${expandQs ? '?' + expandQs : ''}`;

  const partonomyHtml = renderPartonomyHtml({
    qid: bundle.qid,
    hierarchy: bundle.hierarchy,
    interactive: false,
    expandMode,
    expandToggleHref,
  });
  return partonomyHtml ? `<div id="seriesSlot">${partonomyHtml}</div>` : '';
}

export function renderSsrFooterHtml(bundle, {
  currentPath = '',
  cachedAgeMs = null,
  preserveParams = null,
  timeZone = 'UTC',
  buildInfo = null,
} = {}) {
  const activePath = currentPath || bundle.canonicalPath;
  const snapTs = bundle._edgeStoredAt || bundle.fetchedAt || (cachedAgeMs != null ? Date.now() - cachedAgeMs : Date.now());
  const freshness = `fetched ${formatSnapshotTimestamp(snapTs, timeZone)}`;
  const refreshParams = new URLSearchParams(preserveParams || '');
  refreshParams.set('refresh', '1');
  const refreshHref = `${activePath}?${refreshParams.toString()}`;

  const buildBits = buildInfo
    ? renderVersionColophonHtml({
        time: buildInfo.time || '',
        fingerprint: buildInfo.fingerprint || '',
        commit: buildInfo.commit || '',
      })
    : '';
  return `<div class="yew-colophon ssr-freshness-note">
    ${buildBits ? `<div>${buildBits}</div>` : ''}
    <div>ssr · ${escHtml(freshness)} · <a href="${escHtml(refreshHref)}" rel="nofollow">refresh</a></div>
  </div>`;
}

export function renderSsrBody(bundle, {
  origin = 'https://ueue.7ur.it',
  currentPath = '',
  cachedAgeMs = null,
  preserveParams = null,
  timeZone = 'UTC',
  expandMode = '',
  buildInfo = null,
} = {}) {
  const activePath = currentPath || bundle.canonicalPath;
  const partRefs = bundle.hierarchy
    ? computePartonomyRefs(bundle.hierarchy, bundle.qid, bundle.hierarchy?.structure?.disambig || {})
    : [];

  const allRefs = [
    { path: bundle.canonicalPath, title: 'Canonical QID permalink', active: activePath.toLowerCase() === bundle.canonicalPath.toLowerCase() },
    ...partRefs.map(r => ({
      path: r.path,
      title: `Partonomy ref under ${r.rootLabel}`,
      active: activePath.toLowerCase() === r.path.toLowerCase(),
    })),
  ];

  const heroHtml = renderEntityHeroHtml({
    qid: bundle.qid,
    label: bundle.label,
    description: bundle.description,
    aliases: bundle.aliases,
    dateBadge: bundle.dateBadge || (bundle.year ? { text: bundle.year, title: bundle.year } : null),
    canonicalPath: bundle.canonicalPath,
    cover: bundle.cover,
    isSsr: true,
  }) + `<div id="entityRefsBar" class="entity-refs-bar">${renderRefsBarInnerHtml({ allRefs, origin, interactive: false })}</div>`;

  const propsSlotHtml = renderSsrPropertiesSlotHtml(bundle, { currentPath: activePath, preserveParams, expandMode });
  const seriesSlotHtml = renderSsrSeriesSlotHtml(bundle, { currentPath: activePath, preserveParams, expandMode });
  const infoHtml = `<div class="ssr-content" data-ssr="1">
    ${propsSlotHtml}
    ${seriesSlotHtml}
  </div>`;
  const footerHtml = renderSsrFooterHtml(bundle, { currentPath: activePath, cachedAgeMs, preserveParams, timeZone, buildInfo });

  return { heroHtml, infoHtml, footerHtml };
}

/**
 * Pure SSR search renderer for /?q=... (supports No-JS search via <form action="/" method="GET">).
 */
export async function fetchAndRenderSsrSearch(query, {
  offset = 0,
  limit = 20,
  noJs = false,
  transport = null,
  magicResolver = null,
} = {}) {
  const term = String(query || '').trim();
  if (!term) return { providerBarHtml: '', paginationHtml: '', pageInfoHtml: '', resultsHtml: '' };

  const fetchJson = async (url, timeoutMs = 10000) => {
    const res = transport ? await transport(url, { timeoutMs }) : await fetch(url);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  };

  const cls = classifyMagicQuery(term);
  const runMagic = Boolean(offset === 0 && cls.shouldRun && magicResolver);
  const runMwapi = !(runMagic && cls.skipTextSearch);
  const magicQuery = cls.magicQuery || term;
  const mwapiQuery = cls.textQuery || term;

  const [magicRes, mwRes] = await Promise.allSettled([
    runMagic ? magicResolver.resolve(magicQuery) : Promise.resolve(null),
    runMwapi
      ? fetchJson(
          `https://www.wikidata.org/w/api.php?action=query&list=search&srnamespace=0&srsearch=${encodeURIComponent(mwapiQuery)}&srlimit=${limit}&sroffset=${offset}&format=json&origin=*`
        )
      : Promise.resolve(null),
  ]);

  const magicByQid = new Map();
  const magicOrder = [];
  let magicMeta = null;
  if (magicRes.status === 'fulfilled' && magicRes.value?.hits) {
    magicMeta = magicRes.value;
    for (const h of magicRes.value.hits) {
      if (!h.qid || magicByQid.has(h.qid)) continue;
      magicByQid.set(h.qid, h);
      magicOrder.push(h.qid);
    }
  }

  const mwItems = mwRes.status === 'fulfilled' ? (mwRes.value?.query?.search || []) : [];
  const totalHits = mwRes.status === 'fulfilled' ? (mwRes.value?.query?.searchinfo?.totalhits ?? null) : null;
  const mwOrder = mwItems.map(it => it.title).filter(t => /^Q\d+$/.test(t));
  const mwSet = new Set(mwOrder);

  const allQids = [...new Set([...magicOrder.slice(0, 12), ...mwOrder])];
  const entities = allQids.length > 0 ? await fetchBatchedEntities(allQids, 'labels|descriptions|claims', fetchJson) : {};

  const p31Ids = new Set();
  for (const q of allQids) {
    const p31 = entities[q]?.claims?.P31?.[0]?.mainsnak?.datavalue?.value?.id;
    if (p31) p31Ids.add(p31);
  }
  const p31Entities = p31Ids.size > 0 ? await fetchBatchedEntities(Array.from(p31Ids), 'labels', fetchJson) : {};

  const merged = allQids.map(qid => {
    const ent = entities[qid] || {};
    const label = ent.labels?.en?.value || ent.labels?.mul?.value || magicByQid.get(qid)?.itemLabel || qid;
    const desc = ent.descriptions?.en?.value || ent.descriptions?.mul?.value || '';
    const year = extractEntityYear(ent);
    const p31 = ent.claims?.P31?.[0]?.mainsnak?.datavalue?.value?.id || '';
    const typeLabel = p31 ? (p31Entities[p31]?.labels?.en?.value || p31Entities[p31]?.labels?.mul?.value || '') : '';
    const magicHit = magicByQid.get(qid) || null;
    const inMwapi = mwSet.has(qid);
    return { qid, label, desc, year, typeLabel, magicHit, inMwapi, both: Boolean(magicHit && inMwapi) };
  });

  merged.sort((a, b) => {
    const ta = a.both ? 0 : (a.magicHit ? 1 : 2);
    const tb = b.both ? 0 : (b.magicHit ? 1 : 2);
    return ta - tb;
  });

  const pills = [];
  if (runMagic) {
    const trace = [magicMeta?.strategy && magicMeta.strategy !== 'none' ? magicMeta.strategy : '', typeof magicMeta?._meta?.durationMs === 'number' ? `${magicMeta._meta.durationMs}ms` : ''].filter(Boolean).join(' · ');
    pills.push(`<span class="provider-pill magic">✨ Magic (${magicOrder.length}${trace ? ` · ${escHtml(trace)}` : ''})</span>`);
  }
  if (runMwapi) {
    pills.push(`<span class="provider-pill mwapi">Wikidata mwapi (${mwOrder.length}${totalHits != null ? ` of ${totalHits}` : ''})</span>`);
  }
  const providerBarHtml = pills.length ? `<div class="search-provider-bar">${pills.join('')}</div>` : '';

  const qsSuffix = noJs ? '?nojs=1' : '';
  const resultsHtml = merged.length === 0
    ? '<p>No results found.</p>'
    : '<ul>' + merged.map(item => {
        const slug = buildEntitySlug(item.label, item.year || '');
        const href = `${formatEntityPath(item.qid, { slug })}${qsSuffix}`;
        const metaParts = [];
        if (item.year) metaParts.push(escHtml(item.year));
        if (item.typeLabel) metaParts.push(`<span class="search-type-tag">${escHtml(item.typeLabel)}</span>`);
        metaParts.push(`<span class="search-qid">${escHtml(item.qid)}</span>`);
        let srcHtml = '';
        if (runMagic) {
          const chips = [];
          if (item.magicHit) {
            const h = item.magicHit;
            chips.push(`<span class="search-src-pill magic">✨ ${escHtml(h.propertyLabel || h.propertyId || 'Magic')}${h.id && h.id !== h.qid ? `: ${escHtml(h.id)}` : ''}</span>`);
          }
          if (item.inMwapi) chips.push('<span class="search-src-pill mwapi">mwapi</span>');
          if (chips.length) srcHtml = `<div class="search-src-row">${chips.join('')}</div>`;
        }
        return `<li class="search-result-item">
          <div class="search-body">
            <div class="search-row-head">
              <span class="search-title-wrap"><a href="${escHtml(href)}"><strong>${escHtml(item.label)}</strong></a></span>
              <span class="search-meta">${metaParts.join(' · ')}</span>
            </div>
            ${item.desc ? `<div class="search-desc">${escHtml(item.desc)}</div>` : ''}
            ${srcHtml}
          </div>
        </li>`;
      }).join('') + '</ul>';

  const makePageHref = (newOffset) => {
    const p = new URLSearchParams();
    p.set('q', term);
    if (newOffset > 0) p.set('offset', String(newOffset));
    if (noJs) p.set('nojs', '1');
    return `/?${p.toString()}`;
  };
  let paginationHtml = '';
  let pageInfoHtml = '';
  if (runMwapi && mwOrder.length > 0) {
    const prevLink = offset > 0 ? `<a class="btn-ghost" href="${escHtml(makePageHref(Math.max(0, offset - limit)))}">Previous</a>` : '';
    const hasNext = mwOrder.length >= limit && (totalHits == null || offset + mwOrder.length < totalHits);
    const nextLink = hasNext ? `<a class="btn-ghost" href="${escHtml(makePageHref(offset + limit))}">Next</a>` : '';
    paginationHtml = [prevLink, nextLink].filter(Boolean).join(' ');
    pageInfoHtml = `<span>Results ${offset + 1}–${offset + mwOrder.length}${totalHits != null ? ` of ${totalHits}` : ''}</span>`;
  }

  return { providerBarHtml, paginationHtml, pageInfoHtml, resultsHtml };
}
