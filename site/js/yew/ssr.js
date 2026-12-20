// site/js/yew/ssr.js
// Pure, DOM-free, host-agnostic SSR module for public Wikidata entity pages.
// Reuses site/js/yew/render.js (single source of truth shared 1:1 with rendering.js)
// and hierarchy.js property-closure so SSR & JS render identical Creative work / Authority control / Other sections.

import {
  buildEntitySlug,
  extractEntityYear,
  formatEntityPath,
  computePartonomyRefs,
} from './router.js';
import {
  escHtml,
  renderEntityHeroHtml,
  renderRefsBarInnerHtml,
  renderPropertySectionsHtml,
  renderPartonomyHtml,
} from './render.js';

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
  for (let i = 0; i < clean.length; i += 50) {
    const batch = clean.slice(i, i + 50);
    try {
      const data = await fetchJson(
        `https://www.wikidata.org/w/api.php?action=wbgetentities&ids=${batch.join('|')}&props=${props}&languages=en|mul&format=json&origin=*`
      );
      Object.assign(out, data?.entities || {});
    } catch {}
  }
  return out;
}

async function fetchPublicCover(entity, fetchJson) {
  const sitelinks = entity?.sitelinks || {};
  const wikiKey = sitelinks.enwiki ? 'enwiki' : Object.keys(sitelinks).find(k => k.endsWith('wiki') && !k.includes('commons'));
  if (wikiKey && sitelinks[wikiKey]?.title) {
    const lang = wikiKey.replace(/wiki$/, '').replace(/_/g, '-');
    const title = sitelinks[wikiKey].title;
    try {
      const sum = await fetchJson(
        `https://${lang}.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(title.replace(/ /g, '_'))}`
      );
      const url = sum?.originalimage?.source || sum?.thumbnail?.source || '';
      if (url) {
        return {
          url,
          source: 'wikipedia',
          sourceUrl: sum?.content_urls?.desktop?.page || `https://${lang}.wikipedia.org/wiki/${encodeURIComponent(title.replace(/ /g, '_'))}`,
        };
      }
    } catch {}
  }

  for (const pid of ['P18', 'P154']) {
    const fname = extractClaimStrings(entity, pid, 1)[0];
    if (fname) {
      const clean = fname.replace(/ /g, '_');
      return {
        url: `https://commons.wikimedia.org/wiki/Special:FilePath/${encodeURIComponent(clean)}?width=800`,
        source: 'commons',
        sourceUrl: `https://commons.wikimedia.org/wiki/File:${encodeURIComponent(clean)}`,
      };
    }
  }
  return null;
}

function inferSchemaAndOgType(p31Ids) {
  const s = new Set(p31Ids || []);
  if (s.has('Q11424') || s.has('Q202866') || s.has('Q24862') || s.has('Q506240')) {
    return { schemaType: 'Movie', ogType: 'video.movie' };
  }
  if (s.has('Q21191270') || s.has('Q1983062')) {
    return { schemaType: 'TVEpisode', ogType: 'video.episode' };
  }
  if (s.has('Q5398426') || s.has('Q117467246') || s.has('Q1259759') || s.has('Q63952888')) {
    return { schemaType: 'TVSeries', ogType: 'video.tv_show' };
  }
  if (s.has('Q7725634') || s.has('Q571') || s.has('Q8261') || s.has('Q21198342')) {
    return { schemaType: 'Book', ogType: 'book' };
  }
  if (s.has('Q7889')) {
    return { schemaType: 'VideoGame', ogType: 'website' };
  }
  return { schemaType: 'CreativeWork', ogType: 'website' };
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

export async function fetchPublicEntityBundle(qid, {
  transport = null,
  hierarchyService = null,
} = {}) {
  const cleanQid = String(qid || '').trim().toUpperCase();
  const fetchJson = async (url, timeoutMs = 10000) => {
    const res = transport
      ? await transport(url, { timeoutMs })
      : await fetch(url);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  };

  // Run entity fetch + full hierarchy fetch in parallel
  const [entRes, hierRes] = await Promise.allSettled([
    fetchJson(
      `https://www.wikidata.org/w/api.php?action=wbgetentities&ids=${encodeURIComponent(cleanQid)}&props=labels|descriptions|aliases|claims|sitelinks&languages=en|mul&format=json&origin=*`
    ),
    hierarchyService ? hierarchyService.exploreHierarchy(cleanQid) : Promise.resolve(null),
  ]);

  if (entRes.status !== 'fulfilled') {
    throw entRes.reason || new Error('Failed to fetch Wikidata entity');
  }
  const entitiesMap = entRes.value?.entities || {};
  const entity = entitiesMap[cleanQid] || Object.values(entitiesMap)[0];
  if (!entity || entity.missing !== undefined) {
    return { status: 'missing', qid: cleanQid };
  }
  if (entity.id && entity.id.toUpperCase() !== cleanQid) {
    return { status: 'redirect', qid: entity.id.toUpperCase(), fromQid: cleanQid };
  }

  const label = entity.labels?.en?.value || entity.labels?.mul?.value || cleanQid;
  const description = entity.descriptions?.en?.value || entity.descriptions?.mul?.value || '';
  const aliases = (entity.aliases?.en || entity.aliases?.mul || [])
    .map(a => a?.value)
    .filter(v => v && v.toLowerCase() !== label.toLowerCase())
    .slice(0, 6);
  const year = extractEntityYear(entity);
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

  // Fetch cover + property definitions (labels + P1630 formatter) + property-closure + referenced QID labels in parallel
  const [cover, propEntities, closureRes, refEntities] = await Promise.all([
    fetchPublicCover(entity, fetchJson).catch(() => null),
    fetchBatchedEntities(allPids, 'labels|claims', fetchJson),
    hierarchyService?.getPropertyClosure
      ? hierarchyService.getPropertyClosure(allPids).catch(() => ({ data: {} }))
      : Promise.resolve({ data: {} }),
    fetchBatchedEntities(Array.from(refQids).slice(0, 200), 'labels', fetchJson),
  ]);

  const closureMapping = closureRes?.data || closureRes || {};
  const propDefinitions = {};
  for (const pid of allPids) {
    const pe = propEntities?.[pid];
    const pLabel = pe?.labels?.en?.value || pe?.labels?.mul?.value || pid;
    const p1630 = pe?.claims?.P1630?.[0]?.mainsnak?.datavalue?.value || null;
    propDefinitions[pid] = { label: pLabel, formatter: p1630 };
  }

  const itemLabels = {};
  for (const q of refQids) {
    const e = refEntities?.[q];
    itemLabels[q] = e?.labels?.en?.value || e?.labels?.mul?.value || q;
  }

  // Build exact same propertyRows structure as rendering.js!
  const propertyRows = [];
  const sameAs = [`https://www.wikidata.org/entity/${cleanQid}`];
  const enwikiTitle = entity.sitelinks?.enwiki?.title;
  if (enwikiTitle) {
    sameAs.push(`https://en.wikipedia.org/wiki/${encodeURIComponent(enwikiTitle.replace(/ /g, '_'))}`);
  }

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
        let hyperlink = null;
        if (propDef?.formatter && propDef.formatter.includes('$1')) {
          hyperlink = propDef.formatter.replace('$1', display);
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

  const p31Ids = extractClaimQids(entity, 'P31', 5);
  const { schemaType, ogType } = inferSchemaAndOgType(p31Ids);
  const hierarchy = hierRes.status === 'fulfilled' ? hierRes.value : null;

  return {
    status: 'ok',
    qid: cleanQid,
    label,
    description,
    aliases,
    year,
    canonicalSlug,
    canonicalPath,
    cover,
    propertyRows,
    propDefinitions,
    closureMapping,
    itemLabels,
    sameAs,
    schemaType,
    ogType,
    hierarchy,
    fetchedAt: Date.now(),
  };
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
  const pageTitle = `${titleCore} — ueue`;
  const descParts = [];
  if (bundle.description) descParts.push(bundle.description);
  else if (bundle.year) descParts.push(bundle.year);
  const metaDesc = descParts.length
    ? `${descParts.join(' · ')} — Track & explore on ueue`
    : `${titleCore} — Track & explore on ueue (Wikidata ${bundle.qid})`;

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

  const rowsByProp = Object.fromEntries((bundle.propertyRows || []).map(r => [r.prop, r.values]));
  const lbl = (q) => bundle.itemLabels?.[q] || q;
  if (rowsByProp.P57?.length) {
    jsonLd.director = rowsByProp.P57.filter(v => v.qid).map(v => ({ '@type': 'Person', name: lbl(v.qid) }));
  }
  if (rowsByProp.P50?.length) {
    jsonLd.author = rowsByProp.P50.filter(v => v.qid).map(v => ({ '@type': 'Person', name: lbl(v.qid) }));
  }
  if (rowsByProp.P136?.length) {
    jsonLd.genre = rowsByProp.P136.filter(v => v.qid).map(v => lbl(v.qid));
  }

  const tags = [
    `<meta name="description" content="${escHtml(metaDesc)}">`,
    `<link rel="canonical" href="${escHtml(canonicalUrl)}">`,
    noIndex ? `<meta name="robots" content="noindex, follow">` : '',
    `<meta property="og:site_name" content="ueue">`,
    `<meta property="og:type" content="${escHtml(bundle.ogType || 'website')}">`,
    `<meta property="og:title" content="${escHtml(titleCore)}">`,
    `<meta property="og:description" content="${escHtml(metaDesc)}">`,
    `<meta property="og:url" content="${escHtml(ogUrl)}">`,
    bundle.cover?.url ? `<meta property="og:image" content="${escHtml(bundle.cover.url)}">` : '',
    bundle.cover?.url ? `<meta property="og:image:alt" content="${escHtml(bundle.label)}">` : '',
    `<meta name="twitter:card" content="${bundle.cover?.url ? 'summary_large_image' : 'summary'}">`,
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
    canonicalPath: bundle.canonicalPath,
    cover: bundle.cover,
    isSsr: true,
  }) + `<div id="entityRefsBar" class="entity-refs-bar">${renderRefsBarInnerHtml({ allRefs, origin, interactive: false })}</div>`;

  const expandParams = new URLSearchParams(preserveParams || '');
  expandParams.delete('refresh');
  expandParams.set('expand', expandMode === 'all' ? 'none' : 'all');
  const expandQs = expandParams.toString();
  const expandToggleHref = `${activePath}${expandQs ? '?' + expandQs : ''}`;

  const propsHtml = (bundle.propertyRows?.length > 0)
    ? renderPropertySectionsHtml({
        propertyRows: bundle.propertyRows,
        propDefinitions: bundle.propDefinitions || {},
        closureMapping: bundle.closureMapping || {},
        itemLabels: bundle.itemLabels || {},
        interactive: false,
        expandMode,
        expandToggleHref,
      })
    : '';

  const partonomyHtml = renderPartonomyHtml({ qid: bundle.qid, hierarchy: bundle.hierarchy });

  const snapTs = bundle._edgeStoredAt || bundle.fetchedAt || (cachedAgeMs != null ? Date.now() - cachedAgeMs : Date.now());
  const freshness = `fetched ${formatSnapshotTimestamp(snapTs, timeZone)}`;
  const refreshParams = new URLSearchParams(preserveParams || '');
  refreshParams.set('refresh', '1');
  const refreshHref = `${activePath}?${refreshParams.toString()}`;

  const infoHtml = `<div class="ssr-content" data-ssr="1">
    ${propsHtml ? `<div id="propertiesSlot">${propsHtml}</div>` : ''}
    ${partonomyHtml ? `<div id="seriesSlot">${partonomyHtml}</div>` : ''}
  </div>`;
  const buildBits = buildInfo
    ? [
        buildInfo.time ? `version: ${escHtml(buildInfo.time)}` : '',
        buildInfo.fingerprint ? `sha: ${escHtml(buildInfo.fingerprint)}` : '',
        buildInfo.commit ? `commit: ${escHtml(buildInfo.commit)}` : '',
      ].filter(Boolean).join(' · ')
    : '';
  const footerHtml = `<div class="ssr-freshness-note">
    ${buildBits ? `<div class="yew-version-colophon">${buildBits}</div>` : ''}
    <div class="small-id">ssr · ${escHtml(freshness)} · <a href="${escHtml(refreshHref)}" rel="nofollow">refresh</a></div>
  </div>`;

  return { heroHtml, infoHtml, footerHtml };
}
