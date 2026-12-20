// site/js/yew/ssr.js
// Pure, DOM-free, host-agnostic SSR module for public Wikidata entity pages.
// Generates <head> metadata (title, canonical, OpenGraph, Twitter Card, JSON-LD)
// and first-class No-JS HTML (hero banner, dynamic Wikidata properties, P1630 external links, partonomy).
// Zero hardcoded third-party sites and zero Cloudflare-specific APIs.

import {
  buildEntitySlug,
  extractEntityYear,
  formatEntityPath,
  computePartonomyRefs,
} from './router.js';

export function escHtml(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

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

function formatClaimValue(snak) {
  const dv = snak?.datavalue;
  if (!dv) return null;
  if (snak.datatype === 'url' && dv.type === 'string' && /^https?:\/\//i.test(dv.value || '')) {
    return { kind: 'url', url: String(dv.value), text: String(dv.value) };
  }
  if (dv.type === 'wikibase-entityid' && dv.value?.id) {
    return { kind: 'qid', qid: dv.value.id };
  }
  if (dv.type === 'time' && dv.value?.time) {
    const m = String(dv.value.time).match(/^[+-]?(\d{4})(?:-(\d{2})-(\d{2}))?/);
    if (!m) return { kind: 'text', text: String(dv.value.time) };
    const prec = dv.value.precision;
    if (prec <= 9 || m[2] === '00') return { kind: 'text', text: m[1] };
    if (prec === 10 || m[3] === '00') return { kind: 'text', text: `${m[1]}-${m[2]}` };
    return { kind: 'text', text: `${m[1]}-${m[2]}-${m[3]}` };
  }
  if (dv.type === 'quantity' && dv.value?.amount != null) {
    const num = Math.abs(parseFloat(dv.value.amount));
    if (isNaN(num)) return null;
    const unit = String(dv.value.unit || '');
    if (unit.endsWith('Q7727')) return { kind: 'text', text: `${Math.round(num)} min` };
    if (unit.endsWith('Q25235')) return { kind: 'text', text: `${Math.round(num * 60)} min` };
    return { kind: 'text', text: String(Math.round(num)) };
  }
  if (dv.type === 'monolingualtext' && dv.value?.text) {
    return { kind: 'text', text: String(dv.value.text) };
  }
  if (dv.type === 'string' && dv.value) {
    return { kind: 'text', text: String(dv.value) };
  }
  return null;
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
  // 1. Try enwiki (or first available wikipedia) REST summary thumbnail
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

  // 2. Fallback to Wikimedia Commons P18 (image) or P154 (logo)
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

export function formatRelativeAge(ageMs) {
  if (!ageMs || ageMs < 5000) return 'just now';
  const s = Math.floor(ageMs / 1000);
  if (s < 60) return `${s}s ago`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h}h ago`;
  const d = Math.floor(h / 24);
  return `${d}d ago`;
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

  // Run entity fetch + full hierarchy fetch in parallel (no artificial short timeout on hierarchy)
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
  // Merged/redirected Wikidata QID
  if (entity.id && entity.id.toUpperCase() !== cleanQid) {
    return { status: 'redirect', qid: entity.id.toUpperCase(), fromQid: cleanQid };
  }

  const label = entity.labels?.en?.value || entity.labels?.mul?.value || cleanQid;
  const description = entity.descriptions?.en?.value || entity.descriptions?.mul?.value || '';
  const aliases = (entity.aliases?.en || entity.aliases?.mul || [])
    .map(a => a?.value)
    .filter(Boolean)
    .slice(0, 6);
  const year = extractEntityYear(entity);
  const canonicalSlug = buildEntitySlug(label, year);
  const canonicalPath = formatEntityPath(cleanQid, { slug: canonicalSlug });

  // Dynamically discover ALL properties on this entity (zero hardcoded property or site lists!)
  const claimsObj = entity.claims || {};
  const allPids = Object.keys(claimsObj);
  const refQids = new Set();
  const rawPropEntries = [];
  const rawExtEntries = [];

  for (const pid of allPids) {
    const claims = claimsObj[pid];
    if (!Array.isArray(claims) || claims.length === 0) continue;
    const firstDt = claims[0]?.mainsnak?.datatype || '';
    if (firstDt === 'external-id') {
      const vals = extractClaimStrings(entity, pid, 3);
      if (vals.length > 0) rawExtEntries.push({ id: pid, values: vals });
      continue;
    }
    if (firstDt === 'commonsMedia' || firstDt === 'globe-coordinate' || firstDt === 'geo-shape') {
      continue;
    }
    const vals = [];
    for (const c of claims) {
      const v = formatClaimValue(c?.mainsnak);
      if (!v) continue;
      if (v.kind === 'qid') refQids.add(v.qid);
      vals.push(v);
      if (vals.length >= 12) break;
    }
    if (vals.length > 0) {
      rawPropEntries.push({ id: pid, values: vals });
    }
  }

  // Fetch public cover art + all property metadata (labels + P1630 formatter URLs) + referenced QID labels in parallel
  const [cover, propEntities, refEntities] = await Promise.all([
    fetchPublicCover(entity, fetchJson).catch(() => null),
    fetchBatchedEntities(allPids, 'labels|claims', fetchJson),
    fetchBatchedEntities(Array.from(refQids).slice(0, 150), 'labels', fetchJson),
  ]);

  const propLabel = (pid) =>
    propEntities?.[pid]?.labels?.en?.value ||
    propEntities?.[pid]?.labels?.mul?.value ||
    pid;

  const propFormatterUrl = (pid) => {
    const p1630 = propEntities?.[pid]?.claims?.P1630;
    if (!Array.isArray(p1630) || p1630.length === 0) return '';
    return p1630[0]?.mainsnak?.datavalue?.value || '';
  };

  const refLabel = (q) =>
    refEntities?.[q]?.labels?.en?.value ||
    refEntities?.[q]?.labels?.mul?.value ||
    q;

  const properties = rawPropEntries.map(p => ({
    id: p.id,
    label: propLabel(p.id),
    values: p.values.map(v => v.kind === 'qid'
      ? { kind: 'qid', qid: v.qid, label: refLabel(v.qid) }
      : v
    ),
  }));

  // External links dynamically formatted via Wikidata's own P1630 formatter URL (zero hardcoded sites!)
  const externalLinks = [];
  const sameAs = [`https://www.wikidata.org/entity/${cleanQid}`];
  const enwikiTitle = entity.sitelinks?.enwiki?.title;
  if (enwikiTitle) {
    const wikiUrl = `https://en.wikipedia.org/wiki/${encodeURIComponent(enwikiTitle.replace(/ /g, '_'))}`;
    externalLinks.push({ id: 'enwiki', label: 'Wikipedia', value: enwikiTitle, url: wikiUrl });
    sameAs.push(wikiUrl);
  }
  for (const ext of rawExtEntries) {
    const fmt = propFormatterUrl(ext.id);
    const lbl = propLabel(ext.id);
    for (const val of ext.values) {
      const href = fmt && fmt.includes('$1') ? fmt.replace('$1', encodeURIComponent(val)) : '';
      externalLinks.push({ id: ext.id, label: lbl, value: val, url: href });
      if (href && /^https?:\/\//i.test(href) && sameAs.length < 25) {
        sameAs.push(href);
      }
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
    properties,
    externalLinks,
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

  // Build schema.org JSON-LD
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

  const propById = Object.fromEntries((bundle.properties || []).map(p => [p.id, p.values]));
  if (propById.P57?.length) {
    jsonLd.director = propById.P57.map(v => ({ '@type': 'Person', name: v.label }));
  }
  if (propById.P50?.length) {
    jsonLd.author = propById.P50.map(v => ({ '@type': 'Person', name: v.label }));
  }
  if (propById.P136?.length) {
    jsonLd.genre = propById.P136.map(v => v.label);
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

function renderSsrPartonomyHtml(bundle) {
  const trees = bundle?.hierarchy?.structure?.trees;
  if (!Array.isArray(trees) || trees.length === 0) return '';

  const parts = [];
  for (const tree of trees) {
    if (tree.type === 'hierarchy' && Array.isArray(tree.edges) && tree.edges.length > 0) {
      const byParent = new Map();
      let rootLabel = tree.root;
      for (const e of tree.edges) {
        if (e.parentId === tree.root && e.parent) rootLabel = e.parent;
        if (!byParent.has(e.parentId)) byParent.set(e.parentId, []);
        byParent.get(e.parentId).push(e);
      }
      const ordVal = (v) => (v == null || v === '' || isNaN(Number(v))) ? Infinity : Number(v);
      let budget = 250;
      const renderBranch = (pid, visited = new Set(), depth = 0) => {
        if (depth > 4 || visited.has(pid) || budget <= 0) return '';
        const kids = byParent.get(pid);
        if (!kids || kids.length === 0) return '';
        const nextVisited = new Set(visited);
        nextVisited.add(pid);
        const sorted = [...kids].sort((a, b) => ordVal(a.ordinal) - ordVal(b.ordinal));
        let out = '<ul class="parts-tree">';
        for (const c of sorted) {
          if (budget <= 0) { out += '<li class="small-id">…</li>'; break; }
          budget--;
          const isCur = c.childId === bundle.qid;
          const ord = c.ordinal ? `<span class="part-num">${escHtml(c.ordinal)}.</span>` : '';
          const href = formatEntityPath(c.childId, { slug: buildEntitySlug(c.child || c.childId) });
          const link = `<a href="${escHtml(href)}">${escHtml(c.child || c.childId)}</a>`;
          const sub = renderBranch(c.childId, nextVisited, depth + 1);
          if (sub) {
            const open = isCur || sub.includes('current-entry') ? ' open' : '';
            out += `<li><details class="parts-tree"${open}><summary><span class="tree-caret">▸</span><span class="parts-row-title">${ord}<span class="part-label">${isCur ? '<strong class="current-entry">' : ''}${link}${isCur ? '</strong>' : ''}</span></span></summary><div class="tree-children">${sub}</div></details></li>`;
          } else {
            out += `<li class="parts-row"><span class="parts-row-title">${ord}<span class="part-label">${isCur ? '<strong class="current-entry">' : ''}${link}${isCur ? '</strong>' : ''}</span></span></li>`;
          }
        }
        out += '</ul>';
        return out;
      };
      const rootHref = formatEntityPath(tree.root, { slug: buildEntitySlug(rootLabel) });
      const body = renderBranch(tree.root);
      if (body) {
        parts.push(`<div class="prop-section">
          <details class="series-details" open>
            <summary><span class="summary-left">Partonomy : <a href="${escHtml(rootHref)}">${escHtml(rootLabel)}</a></span><span class="chevron">▼</span></summary>
            <div class="series-body">${body}</div>
          </details>
        </div>`);
      }
    } else if (tree.type === 'flat-collection' && Array.isArray(tree.members) && tree.members.length > 0) {
      const cHref = formatEntityPath(tree.container, { slug: buildEntitySlug(tree.containerLabel || tree.container) });
      const lis = tree.members.slice(0, 120).map(m => {
        const isCur = m.id === bundle.qid;
        const ord = m.ordinal ? `${escHtml(m.ordinal)}. ` : '';
        const href = formatEntityPath(m.id, { slug: buildEntitySlug(m.label || m.id) });
        return `<li>${isCur ? '<strong class="current-entry">' : ''}${ord}<a href="${escHtml(href)}">${escHtml(m.label || m.id)}</a>${isCur ? '</strong>' : ''}</li>`;
      }).join('');
      parts.push(`<div class="prop-section">
        <details class="series-details" open>
          <summary><span class="summary-left">Part of : <a href="${escHtml(cHref)}">${escHtml(tree.containerLabel || tree.container)}</a></span><span class="chevron">▼</span></summary>
          <div class="series-body"><div class="flat-collection"><ul>${lis}</ul></div></div>
        </details>
      </div>`);
    }
  }
  return parts.length ? parts.join('') : '';
}

export function renderSsrBody(bundle, {
  currentPath = '',
  cachedAgeMs = null,
} = {}) {
  const coverUrl = bundle.cover?.url || '';
  const hasCoverCls = coverUrl ? ' has-cover poster-only-bg' : '';
  const bgStyle = coverUrl ? ` style="background-image:url('${escHtml(coverUrl)}')"` : '';
  const posterHtml = coverUrl
    ? `<div class="entity-hero-poster-slot"><div class="entity-hero-poster-wrap"><img class="entity-hero-poster" src="${escHtml(coverUrl)}" alt="${escHtml(bundle.label)}" loading="eager"></div></div>`
    : `<div class="entity-hero-poster-slot"><div class="poster-placeholder"><span>${escHtml(bundle.qid)}</span></div></div>`;
  const artBadge = bundle.cover?.source
    ? `<a class="hero-art-source" href="${escHtml(bundle.cover.sourceUrl || '#')}" target="_blank" rel="noopener">art: ${escHtml(bundle.cover.source)} ↗</a>`
    : '';

  const activePath = currentPath || bundle.canonicalPath;
  const partRefs = bundle.hierarchy
    ? computePartonomyRefs(bundle.hierarchy, bundle.qid, bundle.hierarchy?.structure?.disambig || {})
    : [];
  const altLinks = partRefs
    .filter(r => r.path !== activePath)
    .map(r => `<a class="ref-pill" href="${escHtml(r.path)}">${escHtml(r.path)}</a>`)
    .join(' ');

  const heroHtml = `<div id="entityHero" class="entity-hero${hasCoverCls}" data-ssr="1">
    <div id="entityHeroBg" class="entity-hero-bg"${bgStyle}></div>
    <div class="entity-hero-inner">
      ${posterHtml}
      <div class="entity-hero-text">
        <span class="qid-badge">
          <a href="https://www.wikidata.org/wiki/${escHtml(bundle.qid)}" target="_blank" rel="noopener">${escHtml(bundle.qid)}</a>
          <span>·</span>
          <a class="qid-ext" href="https://www.wikidata.org/wiki/${escHtml(bundle.qid)}" target="_blank" rel="noopener">wikidata</a>
          <span class="sqid-link"><span>·</span> <a class="qid-ext" href="https://sqid.toolforge.org/#/view?id=${escHtml(bundle.qid)}" target="_blank" rel="noopener">sqid</a></span>
        </span>
        <h1><a href="${escHtml(bundle.canonicalPath)}">${escHtml(bundle.label)}</a></h1>
        ${bundle.description ? `<p class="entity-hero-desc">${escHtml(bundle.description)}</p>` : ''}
        ${bundle.aliases?.length ? `<p class="entity-hero-aliases">also known as: ${bundle.aliases.map(escHtml).join(', ')}</p>` : ''}
      </div>
    </div>
    ${artBadge}
  </div>
  <div id="entityRefsBar" class="entity-refs-bar">
    <span class="ref-group"><span class="ref-at">@</span> <a class="ref-pill" href="${escHtml(activePath)}">${escHtml(activePath)}</a>${altLinks ? ` · ${altLinks}` : ''}</span>
  </div>`;

  const propRows = (bundle.properties || []).map(p => {
    const valsHtml = p.values.map(v => {
      if (v.kind === 'qid') {
        const href = formatEntityPath(v.qid, { slug: buildEntitySlug(v.label) });
        return `<a href="${escHtml(href)}">${escHtml(v.label)}</a>`;
      }
      if (v.kind === 'url') {
        return `<a href="${escHtml(v.url)}" target="_blank" rel="noopener">${escHtml(v.text)} ↗</a>`;
      }
      return escHtml(v.text);
    }).join(', ');
    return `<tr><th>${escHtml(p.label)}</th><td>${valsHtml}</td></tr>`;
  }).join('');

  const extRows = (bundle.externalLinks || []).map(e =>
    e.url
      ? `<tr><th>${escHtml(e.label)}</th><td><a href="${escHtml(e.url)}" target="_blank" rel="noopener">${escHtml(e.value)} ↗</a></td></tr>`
      : `<tr><th>${escHtml(e.label)}</th><td>${escHtml(e.value)}</td></tr>`
  ).join('');

  const partonomyHtml = renderSsrPartonomyHtml(bundle);
  const freshness = cachedAgeMs != null
    ? `cached ${formatRelativeAge(cachedAgeMs)}`
    : 'live';
  const refreshHref = `${activePath}?refresh=1`;

  const infoHtml = `<div class="ssr-content" data-ssr="1">
    <div id="propertiesSlot">
      ${propRows ? `<div class="prop-section"><details class="group-details is-expanded" open><summary><span class="summary-left"><span class="section-label">Properties</span><span class="section-count">${(bundle.properties || []).length}</span></span></summary><table><tbody>${propRows}</tbody></table></details></div>` : ''}
      ${extRows ? `<div class="prop-section"><details class="group-details is-expanded"><summary><span class="summary-left"><span class="section-label">Authority Control &amp; External IDs</span><span class="section-count">${(bundle.externalLinks || []).length}</span></span></summary><table><tbody>${extRows}</tbody></table></details></div>` : ''}
    </div>
    ${partonomyHtml ? `<div id="seriesSlot">${partonomyHtml}</div>` : ''}
    <p class="small-id ssr-freshness-note">SSR · ${escHtml(freshness)} · <a href="${escHtml(refreshHref)}" rel="nofollow">refresh</a></p>
  </div>`;

  return { heroHtml, infoHtml };
}
