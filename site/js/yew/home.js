// site/js/yew/home.js
// Pure, DOM-free, host-agnostic public Home page data + renderer for ueue.
// Powers:
//  1. Random / "I'm Feeling Lucky" (creative work or unscoped Wikidata entity)
//  2. Recently Released Creative Works (P577 <= beforeDate, cursor-paginated back in time)
//  3. Trending on Wikipedia (daily pageviews archived back to July 2015, date-steppable + deeper pagination)
//  4. Newly Added to Wikidata (recentchanges cursor-paginated back in time + live EventStreams SSE in browser)

import {
  buildEntitySlug,
  extractEntityYear,
  formatEntityPath,
} from './router.js';
import {
  escHtml,
  renderVersionColophonHtml,
} from './render.js';
import { formatSnapshotTimestamp } from './ssr.js';

export function pickAnyLabel(labelsObj, fallback = '') {
  if (!labelsObj || typeof labelsObj !== 'object') return fallback;
  if (labelsObj.en?.value) return labelsObj.en.value;
  if (labelsObj.mul?.value) return labelsObj.mul.value;
  for (const lang of ['fr', 'de', 'es', 'ja', 'it', 'pt', 'ko', 'zh', 'ru']) {
    if (labelsObj[lang]?.value) return labelsObj[lang].value;
  }
  const first = Object.values(labelsObj).find(v => v?.value);
  return first?.value || fallback;
}

export function formatViews(n) {
  const num = Number(n) || 0;
  if (num >= 1_000_000) return `${(num / 1_000_000).toFixed(1)}M`;
  if (num >= 1_000) return `${(num / 1_000).toFixed(1)}k`;
  return String(num);
}

function extractFirstQty(entity, pid) {
  const c = entity?.claims?.[pid]?.[0];
  const dv = c?.mainsnak?.datavalue;
  if (dv?.type !== 'quantity' || dv.value?.amount == null) return null;
  const num = Math.abs(parseFloat(dv.value.amount));
  if (isNaN(num)) return null;
  const unitQid = dv.value?.unit ? String(dv.value.unit).split('/').pop() : '';
  return { num, unitQid };
}

function extractExtentText(entity) {
  const dur = extractFirstQty(entity, 'P2047');
  if (dur) {
    let mins = dur.num;
    if (dur.unitQid === 'Q11574') mins = dur.num / 60; // seconds
    else if (dur.unitQid === 'Q25235') mins = dur.num * 60; // hours
    const rounded = Math.round(mins);
    if (rounded >= 60) {
      const h = Math.floor(rounded / 60);
      const m = rounded % 60;
      return m ? `${h}h ${m}m` : `${h}h`;
    }
    if (rounded > 0) return `${rounded}m`;
  }
  const seasons = extractFirstQty(entity, 'P2437');
  if (seasons && seasons.num > 0) {
    const n = Math.round(seasons.num);
    return `${n} ${n === 1 ? 'season' : 'seasons'}`;
  }
  const eps = extractFirstQty(entity, 'P1113');
  if (eps && eps.num > 0) {
    const n = Math.round(eps.num);
    return `${n} ${n === 1 ? 'ep' : 'eps'}`;
  }
  const pages = extractFirstQty(entity, 'P1104');
  if (pages && pages.num > 0) {
    return `${Math.round(pages.num)} pp`;
  }
  return '';
}

function extractGenreQids(entity, max = 2) {
  const out = [];
  for (const c of (entity?.claims?.P136 || [])) {
    const id = c?.mainsnak?.datavalue?.value?.id;
    if (id && /^Q\d+$/.test(id) && !out.includes(id)) {
      out.push(id);
      if (out.length >= max) break;
    }
  }
  return out;
}

async function fetchWikiThumbsBatch(enwikiTitles, fetchJson) {
  const out = {};
  const list = Array.from(new Set((enwikiTitles || []).filter(Boolean)));
  const batches = [];
  for (let i = 0; i < list.length; i += 50) batches.push(list.slice(i, i + 50));
  await Promise.all(batches.map(async (batch) => {
    const url = `https://en.wikipedia.org/w/api.php?action=query&format=json&origin=*&prop=pageimages&piprop=thumbnail&pithumbsize=320&pilicense=any&titles=${encodeURIComponent(batch.join('|'))}`;
    try {
      const data = await fetchJson(url, 8000);
      const norm = {};
      for (const n of (data?.query?.normalized || [])) norm[n.to] = n.from;
      for (const p of Object.values(data?.query?.pages || {})) {
        const thumb = p?.thumbnail?.source || '';
        if (!thumb) continue;
        const title = p.title || '';
        if (title) {
          out[title] = thumb;
          out[title.replace(/ /g, '_')] = thumb;
        }
        if (norm[title]) {
          out[norm[title]] = thumb;
          out[norm[title].replace(/ /g, '_')] = thumb;
        }
      }
    } catch {}
  }));
  return out;
}

async function fetchEntitiesBatch(qids, props, fetchJson) {
  const out = {};
  const uniq = Array.from(new Set((qids || []).filter(q => /^Q\d+$/.test(q))));
  const batches = [];
  for (let i = 0; i < uniq.length; i += 50) batches.push(uniq.slice(i, i + 50));
  await Promise.all(batches.map(async (batch) => {
    const url = `https://www.wikidata.org/w/api.php?action=wbgetentities&ids=${encodeURIComponent(batch.join('|'))}&props=${encodeURIComponent(props)}&format=json&origin=*`;
    try {
      const data = await fetchJson(url, 10000);
      if (data?.entities) Object.assign(out, data.entities);
    } catch {}
  }));
  return out;
}

async function hydrateGenresOnItems(items, entitiesMap, fetchJson) {
  const genreQids = new Set();
  const itemGenreIds = new Map();
  for (const item of items) {
    const e = entitiesMap?.[item.qid];
    const gids = extractGenreQids(e, 2);
    if (gids.length) {
      itemGenreIds.set(item.qid, gids);
      gids.forEach(g => genreQids.add(g));
    }
    if (!item.extent && e) item.extent = extractExtentText(e);
  }
  if (!genreQids.size) return;
  const gEnts = await fetchEntitiesBatch(Array.from(genreQids), 'labels', fetchJson);
  for (const item of items) {
    const gids = itemGenreIds.get(item.qid);
    if (!gids) continue;
    item.genres = gids.map(g => pickAnyLabel(gEnts[g]?.labels, '')).filter(Boolean);
  }
}

export async function pickRandomQid({ scope = 'any', transport = null, sparql = null } = {}) {
  const fetchJson = async (url, timeoutMs = 8000) => {
    const res = transport ? await transport(url, { timeoutMs }) : await fetch(url);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  };

  if (scope === 'creative' && sparql?.select) {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const res = await fetchJson(
          'https://en.wikipedia.org/w/api.php?action=query&generator=random&grnnamespace=0&grnlimit=35&prop=pageprops&ppprop=wikibase_item&format=json&origin=*'
        );
        const qids = Object.values(res?.query?.pages || {})
          .map(p => p?.pageprops?.wikibase_item)
          .filter(q => q && /^Q\d+$/.test(q));
        if (!qids.length) continue;
        const vals = qids.map(q => `wd:${q}`).join(' ');
        const q = `
SELECT DISTINCT ?item WHERE {
  VALUES ?item { ${vals} }
  ?item wdt:P31/wdt:P279* wd:Q17537576 .
  FILTER NOT EXISTS { ?item wdt:P31/wdt:P279* wd:Q14204246 . }
  FILTER NOT EXISTS { ?item wdt:P31/wdt:P279* wd:Q13406463 . }
  FILTER NOT EXISTS { ?item wdt:P31/wdt:P279* wd:Q13442814 . }
}`;
        const { bindings } = await sparql.select(q);
        const hits = (bindings || []).map(b => b.item?.value?.split('/').pop()).filter(Boolean);
        if (hits.length) return hits[Math.floor(Math.random() * hits.length)];
      } catch {}
    }
  }

  const rnd = await fetchJson(
    'https://www.wikidata.org/w/api.php?action=query&list=random&rnnamespace=0&rnlimit=1&format=json&origin=*'
  );
  return rnd?.query?.random?.[0]?.title || 'Q17537576';
}

export async function fetchRecentlyReleased({ sparql, fetchJson, beforeDate = '', offset = 0, limit = 14 } = {}) {
  if (!sparql?.select) return { items: [], anchorDate: '', nextOffset: 0, hasMore: false };
  const cap = Math.max(6, Math.min(36, Number(limit) || 14));
  const off = Math.max(0, Number(offset) || 0);
  const anchorDate = /^\d{4}-\d{2}-\d{2}$/.test(beforeDate)
    ? beforeDate
    : new Date().toISOString().slice(0, 10);
  const endDt = new Date(`${anchorDate}T23:59:59Z`);
  const toIso = endDt.toISOString().slice(0, 19) + 'Z';
  const fromIso = new Date(endDt.getTime() - 180 * 86400_000).toISOString().slice(0, 10) + 'T00:00:00Z';

  // Deterministic ordering by DESC(?date) DESC(?item) with OFFSET so zero same-day releases are ever skipped!
  const query = `
PREFIX schema: <http://schema.org/>
SELECT ?item (MAX(?date) AS ?maxDate) (SAMPLE(?p31Label) AS ?typeLabel) WHERE {
  ?item wdt:P577 ?date .
  FILTER(?date >= "${fromIso}"^^xsd:dateTime && ?date <= "${toIso}"^^xsd:dateTime)
  ?article schema:about ?item ; schema:isPartOf <https://en.wikipedia.org/> .
  ?item wdt:P31 ?p31 .
  ?p31 wdt:P279* wd:Q17537576 .
  FILTER NOT EXISTS { ?item wdt:P31/wdt:P279* wd:Q14204246 . }
  FILTER NOT EXISTS { ?item wdt:P31/wdt:P279* wd:Q13406463 . }
  FILTER NOT EXISTS { ?item wdt:P31/wdt:P279* wd:Q13442814 . }
  OPTIONAL { ?p31 rdfs:label ?p31Label . FILTER(LANG(?p31Label) = "en") }
}
GROUP BY ?item
ORDER BY DESC(?maxDate) DESC(?item)
OFFSET ${off}
LIMIT ${cap + 1}`;

  const { bindings } = await sparql.select(query);
  const rows = (bindings || []).slice(0, cap);
  const hasMore = (bindings || []).length > cap;
  const list = rows
    .map(b => ({
      qid: b.item?.value?.split('/').pop() || '',
      date: (b.maxDate?.value || '').slice(0, 10),
      type: b.typeLabel?.value || '',
    }))
    .filter(x => /^Q\d+$/.test(x.qid));

  const ents = await fetchEntitiesBatch(list.map(x => x.qid), 'labels|descriptions|claims|sitelinks', fetchJson);
  const enTitles = list.map(x => ents[x.qid]?.sitelinks?.enwiki?.title).filter(Boolean);
  const thumbs = await fetchWikiThumbsBatch(enTitles, fetchJson);

  const items = list.map(x => {
    const e = ents[x.qid] || {};
    const label = pickAnyLabel(e.labels, x.qid);
    const description = pickAnyLabel(e.descriptions, '');
    const year = extractEntityYear(e) || (x.date ? x.date.slice(0, 4) : '');
    const slug = buildEntitySlug(label, year);
    const path = formatEntityPath(x.qid, { slug });
    const enTitle = e.sitelinks?.enwiki?.title || '';
    return {
      qid: x.qid,
      label,
      description,
      path,
      date: x.date,
      type: x.type || '',
      extent: extractExtentText(e),
      genres: [],
      thumbUrl: thumbs[enTitle] || '',
    };
  });

  await hydrateGenresOnItems(items, ents, fetchJson);
  const lastDate = items.length ? items[items.length - 1].date : '';
  return { items, anchorDate, lastDate, nextOffset: off + items.length, hasMore };
}

export async function fetchWikipediaTrending({ sparql, fetchJson, dateStr = '', limit = 16, offset = 0 } = {}) {
  const cap = Math.max(8, Math.min(40, Number(limit) || 16));
  const off = Math.max(0, Number(offset) || 0);

  let data = null;
  let usedDate = '';
  if (/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
    const [y, m, day] = dateStr.split('-');
    try {
      data = await fetchJson(`https://wikimedia.org/api/rest_v1/metrics/pageviews/top/en.wikipedia/all-access/${y}/${m}/${day}`, 8000);
      usedDate = dateStr;
    } catch {}
  }
  if (!data) {
    const now = new Date();
    for (let delta = 1; delta <= 4; delta++) {
      const d = new Date(now.getTime() - delta * 86400_000);
      const y = d.getUTCFullYear();
      const m = String(d.getUTCMonth() + 1).padStart(2, '0');
      const day = String(d.getUTCDate()).padStart(2, '0');
      try {
        data = await fetchJson(`https://wikimedia.org/api/rest_v1/metrics/pageviews/top/en.wikipedia/all-access/${y}/${m}/${day}`, 8000);
        usedDate = `${y}-${m}-${day}`;
        break;
      } catch {}
    }
  }
  if (!data?.items?.[0]?.articles) {
    return { date: usedDate, creative: [], all: [], hasMore: false, nextOffset: 0 };
  }

  // Pull a window of 120 articles starting at `off` so "Load more" walks deeper into the day's top 1,000!
  const filtered = data.items[0].articles.filter(a => a?.article && !a.article.includes(':') && a.article !== 'Main_Page');
  const windowArticles = filtered.slice(off, off + 120);
  const hasMore = (off + 120) < filtered.length;

  const qidByArticle = {};
  const thumbByArticle = {};
  const artBatches = [];
  for (let i = 0; i < windowArticles.length; i += 50) artBatches.push(windowArticles.slice(i, i + 50));
  await Promise.all(artBatches.map(async (batch) => {
    const titles = batch.map(a => a.article).join('|');
    const url = `https://en.wikipedia.org/w/api.php?action=query&format=json&origin=*&prop=pageprops|pageimages&ppprop=wikibase_item&piprop=thumbnail&pithumbsize=320&pilicense=any&titles=${encodeURIComponent(titles)}`;
    try {
      const res = await fetchJson(url, 10000);
      for (const p of Object.values(res?.query?.pages || {})) {
        const key = (p.title || '').replace(/ /g, '_');
        const qid = p?.pageprops?.wikibase_item;
        if (key && qid && /^Q\d+$/.test(qid)) {
          qidByArticle[key] = qid;
          if (p?.thumbnail?.source) thumbByArticle[key] = p.thumbnail.source;
        }
      }
    } catch {}
  }));

  const allQids = Array.from(new Set(Object.values(qidByArticle)));
  const cwTypes = new Map();
  const excluded = new Set();

  if (sparql?.select && allQids.length) {
    try {
      const vals = allQids.map(q => `wd:${q}`).join(' ');
      const query = `
SELECT DISTINCT ?item ?p31Label ?isExcl WHERE {
  VALUES ?item { ${vals} }
  OPTIONAL {
    ?item wdt:P31 ?exP31 .
    { ?exP31 wdt:P279* wd:Q14204246 . } UNION { ?exP31 wdt:P279* wd:Q13406463 . }
    BIND(1 AS ?isExcl)
  }
  OPTIONAL {
    ?item wdt:P31 ?p31 .
    ?p31 wdt:P279* wd:Q17537576 .
    OPTIONAL { ?p31 rdfs:label ?p31Label . FILTER(LANG(?p31Label) = "en") }
  }
}`;
      const { bindings } = await sparql.select(query);
      for (const b of (bindings || [])) {
        const q = b.item?.value?.split('/').pop();
        if (!q) continue;
        if (b.isExcl?.value === '1') excluded.add(q);
        const lbl = b.p31Label?.value || '';
        if (lbl) {
          if (!cwTypes.has(q)) cwTypes.set(q, []);
          if (!cwTypes.get(q).includes(lbl)) cwTypes.get(q).push(lbl);
        }
      }
    } catch {}
  }

  const creative = [];
  const all = [];
  const seenC = new Set();
  const seenA = new Set();

  for (const a of windowArticles) {
    const qid = qidByArticle[a.article];
    if (!qid || excluded.has(qid)) continue;
    const title = a.article.replace(/_/g, ' ');
    const item = {
      qid,
      label: title,
      description: '',
      path: formatEntityPath(qid, { slug: buildEntitySlug(title) }),
      views: a.views,
      viewsText: formatViews(a.views),
      type: (cwTypes.get(qid) || [])[0] || '',
      extent: '',
      genres: [],
      thumbUrl: thumbByArticle[a.article] || '',
    };
    if (!seenA.has(qid) && all.length < cap) {
      seenA.add(qid);
      all.push(item);
    }
    if (cwTypes.has(qid) && !seenC.has(qid) && creative.length < cap) {
      seenC.add(qid);
      creative.push({ ...item });
    }
    if (all.length >= cap && creative.length >= cap) break;
  }

  // Hydrate descriptions, extent (P2047/P2437/P1113/P1104), and genres (P136) for visible cards
  const visibleQids = Array.from(new Set([...creative.map(x => x.qid), ...all.map(x => x.qid)]));
  const ents = await fetchEntitiesBatch(visibleQids, 'descriptions|claims', fetchJson);
  for (const list of [creative, all]) {
    for (const item of list) {
      const e = ents[item.qid];
      if (!e) continue;
      item.description = pickAnyLabel(e.descriptions, '');
      item.extent = extractExtentText(e);
    }
  }
  await hydrateGenresOnItems([...creative, ...all], ents, fetchJson);

  return { date: usedDate, creative, all, hasMore, nextOffset: off + 120 };
}

export async function fetchNewlyAdded({ sparql, fetchJson, beforeTs = '', limit = 12 } = {}) {
  const cap = Math.max(6, Math.min(30, Number(limit) || 12));
  const startParam = beforeTs ? `&rcstart=${encodeURIComponent(beforeTs)}` : '';
  const rc = await fetchJson(
    `https://www.wikidata.org/w/api.php?action=query&list=recentchanges&rctype=new&rcnamespace=0&rclimit=80${startParam}&format=json&origin=*`,
    6000
  );
  const recentItems = (rc?.query?.recentchanges || [])
    .filter(x => x?.title && /^Q\d+$/.test(x.title));
  const tsByQid = new Map();
  const orderedQids = [];
  for (const x of recentItems) {
    if (beforeTs && x.timestamp === beforeTs) continue;
    if (!tsByQid.has(x.title)) {
      tsByQid.set(x.title, x.timestamp || '');
      orderedQids.push(x.title);
    }
  }

  // Fast single-hop P31 check on the 80 newest QIDs (avoids slow 4x P279* FILTER NOT EXISTS on QLever!)
  const cwTypeByQid = new Map();
  if (sparql?.select && orderedQids.length) {
    try {
      const vals = orderedQids.map(q => `wd:${q}`).join(' ');
      const { bindings } = await sparql.select(`
SELECT DISTINCT ?item ?p31 ?p31Label WHERE {
  VALUES ?item { ${vals} }
  ?item wdt:P31 ?p31 .
  FILTER(?p31 NOT IN (wd:Q13442814, wd:Q13406463, wd:Q4167410, wd:Q4167836))
  ?p31 wdt:P279* wd:Q17537576 .
  OPTIONAL { ?p31 rdfs:label ?p31Label . FILTER(LANG(?p31Label) = "en") }
}`);
      for (const b of (bindings || [])) {
        const q = b.item?.value?.split('/').pop();
        if (q && !cwTypeByQid.has(q)) cwTypeByQid.set(q, b.p31Label?.value || '');
      }
    } catch {}
  }

  const cwQids = orderedQids.filter(q => cwTypeByQid.has(q)).slice(0, cap + 4);
  const allCandidateQids = orderedQids.slice(0, cap + 12);
  const needQids = Array.from(new Set([...cwQids, ...allCandidateQids]));
  const ents = await fetchEntitiesBatch(needQids, 'labels|descriptions|claims|sitelinks', fetchJson);
  const enTitles = needQids.map(q => ents[q]?.sitelinks?.enwiki?.title).filter(Boolean);
  const thumbs = enTitles.length ? await fetchWikiThumbsBatch(enTitles, fetchJson) : {};

  const buildItem = (qid) => {
    const e = ents[qid];
    if (!e || e.missing !== undefined) return null;
    const label = pickAnyLabel(e.labels, '');
    if (!label) return null;
    const description = pickAnyLabel(e.descriptions, '');
    const year = extractEntityYear(e);
    const enTitle = e.sitelinks?.enwiki?.title || '';
    return {
      qid,
      label,
      description,
      type: cwTypeByQid.get(qid) || '',
      extent: extractExtentText(e),
      genres: [],
      timestamp: tsByQid.get(qid) || '',
      thumbUrl: thumbs[enTitle] || '',
      path: formatEntityPath(qid, { slug: buildEntitySlug(label, year) }),
    };
  };

  const creative = cwQids.map(buildItem).filter(Boolean).slice(0, cap);
  const all = allCandidateQids.map(buildItem).filter(Boolean).slice(0, cap);
  await hydrateGenresOnItems([...creative, ...all], ents, fetchJson);

  const oldestTs = recentItems.length ? (recentItems[recentItems.length - 1].timestamp || '') : '';
  return { creative, all, nextBeforeTs: oldestTs };
}

export async function fetchHomeBundle({
  transport = null,
  sparql = null,
  trendingDate = '',
  releasedBefore = '',
  newBefore = '',
} = {}) {
  const fetchJson = async (url, timeoutMs = 10000) => {
    const res = transport ? await transport(url, { timeoutMs }) : await fetch(url);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  };

  const [releasedRes, trending, newlyAdded] = await Promise.all([
    fetchRecentlyReleased({ sparql, fetchJson, beforeDate: releasedBefore }).catch(() => ({ items: [], anchorDate: '', lastDate: '', nextOffset: 0, hasMore: false })),
    fetchWikipediaTrending({ sparql, fetchJson, dateStr: trendingDate }).catch(() => ({ date: '', creative: [], all: [], hasMore: false, nextOffset: 0 })),
    fetchNewlyAdded({ sparql, fetchJson, beforeTs: newBefore }).catch(() => ({ creative: [], all: [], nextBeforeTs: '' })),
  ]);

  return {
    recentlyReleased: releasedRes.items || [],
    recentlyReleasedAnchor: releasedRes.anchorDate || '',
    recentlyReleasedLastDate: releasedRes.lastDate || '',
    recentlyReleasedNextOffset: releasedRes.nextOffset || 0,
    recentlyReleasedHasMore: Boolean(releasedRes.hasMore),
    trending,
    newlyAdded,
    fetchedAt: Date.now(),
  };
}

function shiftIsoDate(dateStr, deltaDays) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return '';
  const d = new Date(`${dateStr}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + deltaDays);
  return d.toISOString().slice(0, 10);
}

function typographicHue(seed) {
  let h = 0;
  const s = String(seed || 'Q1');
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) % 360;
  return h;
}

export function renderHomeCardHtml(item, { badgeText = '', timeZone = 'UTC' } = {}) {
  const metaBits = [item.type, item.extent].filter(Boolean).join(' · ');
  const genreLine = (item.genres || []).join(', ');
  const hue = typographicHue(item.type || item.qid);
  const posterInner = item.thumbUrl
    ? `<img src="${escHtml(item.thumbUrl)}" alt="${escHtml(item.label)}" loading="lazy">`
    : `<div class="home-typo-cover" style="--typo-hue:${hue};">
        <span class="home-typo-type">${escHtml(item.type || item.qid)}</span>
        <span class="home-typo-title">${escHtml(item.label)}</span>
        ${item.description ? `<span class="home-typo-desc">${escHtml(item.description)}</span>` : ''}
      </div>`;

  return `<a class="home-card" href="${escHtml(item.path)}" title="${escHtml(item.description || item.label)}">
    <div class="home-card-poster">${posterInner}${badgeText ? `<span class="home-card-badge">${escHtml(badgeText)}</span>` : ''}</div>
    <div class="home-card-body">
      <div class="home-card-title">${escHtml(item.label)}</div>
      ${metaBits ? `<div class="home-card-sub">${escHtml(metaBits)}</div>` : ''}
      ${genreLine ? `<div class="home-card-genres">${escHtml(genreLine)}</div>` : ''}
      ${item.description ? `<div class="home-card-list-desc">${escHtml(item.description)}</div>` : ''}
    </div>
    ${badgeText ? `<span class="home-card-list-badge">${escHtml(badgeText)}</span>` : ''}
  </a>`;
}

export function formatRelativeOrTime(iso, timeZone = 'UTC') {
  if (!iso) return '';
  const ts = Date.parse(iso);
  if (isNaN(ts)) return '';
  const diffMin = Math.max(0, Math.round((Date.now() - ts) / 60_000));
  if (diffMin < 1) return 'just now';
  if (diffMin < 60) return `${diffMin}m ago`;
  if (diffMin < 24 * 60) return `${Math.round(diffMin / 60)}h ago`;
  return formatSnapshotTimestamp(ts, timeZone);
}

export function renderHomeHtml(bundle, {
  trendingScope = 'creative',
  newScope = 'creative',
  viewMode = 'cards',
  cardSize = 'm',
  noJs = false,
  timeZone = 'UTC',
  buildInfo = null,
} = {}) {
  const noJsQs = noJs ? '&nojs=1' : '';
  const noJsFirst = noJs ? '?nojs=1' : '';
  const tScope = trendingScope === 'all' ? 'all' : 'creative';
  const nScope = newScope === 'all' ? 'all' : 'creative';
  const vMode = viewMode === 'list' ? 'list' : 'cards';
  const cSize = (cardSize === 's' || cardSize === 'l') ? cardSize : 'm';

  const trendingDate = bundle?.trending?.date || '';
  const prevTrendDate = trendingDate && trendingDate > '2015-07-01' ? shiftIsoDate(trendingDate, -1) : '';
  const yesterdayIso = new Date(Date.now() - 86400_000).toISOString().slice(0, 10);
  const nextTrendDate = trendingDate && trendingDate < yesterdayIso ? shiftIsoDate(trendingDate, 1) : '';

  const buildHomeHref = (overrides = {}) => {
    const p = new URLSearchParams();
    const nt = overrides.trending !== undefined ? overrides.trending : tScope;
    const nn = overrides.new !== undefined ? overrides.new : nScope;
    const nv = overrides.view !== undefined ? overrides.view : vMode;
    const ns = overrides.size !== undefined ? overrides.size : cSize;
    const ntd = overrides.trendingDate !== undefined ? overrides.trendingDate : (overrides.keepDate ? trendingDate : '');
    if (nt === 'all') p.set('trending', 'all');
    if (nn === 'all') p.set('new', 'all');
    if (nv === 'list') p.set('view', 'list');
    if (ns !== 'm') p.set('size', ns);
    if (ntd) p.set('trendingDate', ntd);
    if (overrides.releasedBefore) p.set('releasedBefore', overrides.releasedBefore);
    if (overrides.newBefore) p.set('newBefore', overrides.newBefore);
    if (noJs) p.set('nojs', '1');
    const qs = p.toString();
    return qs ? `/?${qs}` : '/';
  };

  // Utility bar: random links + view/size controls + right-aligned sync status slot
  const utilityBar = `<div class="home-utility-bar">
    <span class="home-utility-left">
      <span class="small-id">🎲 random:</span>
      <a href="/random?scope=creative${noJsQs}">creative work</a>
      <span class="small-id">·</span>
      <a href="/random${noJsFirst}">anything</a>
      <span class="small-id home-util-sep">|</span>
      <span class="home-view-controls">
        <a href="${escHtml(buildHomeHref({ view: 'cards' }))}" data-home-view="cards" class="home-scope-link${vMode === 'cards' ? ' active' : ''}">cards</a>/<a href="${escHtml(buildHomeHref({ view: 'list' }))}" data-home-view="list" class="home-scope-link${vMode === 'list' ? ' active' : ''}">list</a>
        <span class="home-size-controls" data-size-controls>
          <span class="small-id">·</span>
          <a href="${escHtml(buildHomeHref({ size: 's' }))}" data-home-size="s" class="home-scope-link${cSize === 's' ? ' active' : ''}" title="Small cards">S</a>
          <a href="${escHtml(buildHomeHref({ size: 'm' }))}" data-home-size="m" class="home-scope-link${cSize === 'm' ? ' active' : ''}" title="Medium cards">M</a>
          <a href="${escHtml(buildHomeHref({ size: 'l' }))}" data-home-size="l" class="home-scope-link${cSize === 'l' ? ' active' : ''}" title="Large cards">L</a>
        </span>
      </span>
    </span>
    <span id="homeSyncSlot" class="home-utility-right"></span>
  </div>`;

  // 1. Recently Released (explicit date span + jump-to-date picker + zero-skip OFFSET pagination)
  const relItems = bundle?.recentlyReleased || [];
  const recentCards = relItems.map(item =>
    renderHomeCardHtml(item, { badgeText: item.date || '', timeZone })
  ).join('');
  const relFirstDate = relItems[0]?.date || '';
  const relLastDate = bundle?.recentlyReleasedLastDate || relItems[relItems.length - 1]?.date || '';
  const relAnchor = bundle?.recentlyReleasedAnchor || relFirstDate || new Date().toISOString().slice(0, 10);
  const relNextOffset = bundle?.recentlyReleasedNextOffset || relItems.length;
  const relHasMore = bundle?.recentlyReleasedHasMore !== false && relItems.length > 0;
  const relSpanText = relFirstDate && relLastDate
    ? (relFirstDate === relLastDate ? relFirstDate : `${relFirstDate} → ${relLastDate}`)
    : 'P577';
  const relTodayIso = new Date().toISOString().slice(0, 10);
  const recentSection = recentCards ? `<section class="home-section" data-home-section="released">
    <details class="home-details" open>
      <summary class="home-section-head">
        <span class="home-section-left">
          <span class="home-section-title">Recently released</span>
          <span class="home-section-meta">P577 · <span data-released-span="${escHtml(relFirstDate)}">${escHtml(relSpanText)}</span> <input type="date" class="home-date-picker" value="${escHtml(relAnchor)}" max="${escHtml(relTodayIso)}" aria-label="Jump to releases on or before date" title="Jump to releases on or before date" data-released-date-input></span>
        </span>
        <span class="chevron">▼</span>
      </summary>
      <div class="home-card-grid" data-grid="released">${recentCards}</div>
      ${relHasMore ? `<div class="home-load-more-row"><a href="${escHtml(buildHomeHref({ releasedBefore: relLastDate }))}" class="home-load-more-btn" data-home-more="released" data-anchor="${escHtml(relAnchor)}" data-offset="${escHtml(String(relNextOffset))}" data-last-date="${escHtml(relLastDate)}">Load older (≤ ${escHtml(relLastDate || relAnchor)}) ↓</a></div>` : ''}
    </details>
  </section>` : '';

  // 2. Trending on Wikipedia (date stepper + Load more)
  const trendingCreativeCards = (bundle?.trending?.creative || []).map(item =>
    renderHomeCardHtml(item, { badgeText: `${item.viewsText} views`, timeZone })
  ).join('');
  const trendingAllCards = (bundle?.trending?.all || []).map(item =>
    renderHomeCardHtml(item, { badgeText: `${item.viewsText} views`, timeZone })
  ).join('');
  const dateNavHtml = trendingDate
    ? `<span class="home-date-nav">
        ${prevTrendDate ? `<a href="${escHtml(buildHomeHref({ trendingDate: prevTrendDate }))}" data-trending-date="${escHtml(prevTrendDate)}" title="Previous day (${escHtml(prevTrendDate)})">‹</a>` : ''}
        <span class="home-date-label" data-current-trending-date="${escHtml(trendingDate)}">${escHtml(trendingDate)}</span>
        <input type="date" class="home-date-picker" value="${escHtml(trendingDate)}" min="2015-07-01" max="${escHtml(yesterdayIso)}" aria-label="Pick Wikipedia trending date" data-trending-date-input>
        ${nextTrendDate ? `<a href="${escHtml(buildHomeHref({ trendingDate: nextTrendDate }))}" data-trending-date="${escHtml(nextTrendDate)}" title="Next day (${escHtml(nextTrendDate)})">›</a>` : ''}
      </span>`
    : '';
  const trendingSection = (trendingCreativeCards || trendingAllCards) ? `<section class="home-section" data-home-toggle-group="trending" data-home-section="trending">
    <details class="home-details" open>
      <summary class="home-section-head">
        <span class="home-section-left">
          <span class="home-section-title">Trending on Wikipedia</span>
          <span class="home-section-meta">${dateNavHtml} · <a href="${escHtml(buildHomeHref({ trending: 'creative', keepDate: true }))}" data-toggle-group="trending" data-toggle-val="creative" class="home-scope-link${tScope === 'creative' ? ' active' : ''}">creative works</a> / <a href="${escHtml(buildHomeHref({ trending: 'all', keepDate: true }))}" data-toggle-group="trending" data-toggle-val="all" class="home-scope-link${tScope === 'all' ? ' active' : ''}">everything</a></span>
        </span>
        <span class="chevron">▼</span>
      </summary>
      <div class="home-card-grid" data-toggle-pane="trending:creative"${tScope !== 'creative' ? ' hidden' : ''}>${trendingCreativeCards}</div>
      <div class="home-card-grid" data-toggle-pane="trending:all"${tScope !== 'all' ? ' hidden' : ''}>${trendingAllCards}</div>
      ${bundle?.trending?.hasMore ? `<div class="home-load-more-row"><button type="button" class="home-load-more-btn" data-home-more="trending" data-offset="${escHtml(String(bundle.trending.nextOffset || 120))}" data-date="${escHtml(trendingDate)}">Load more trending ↓</button></div>` : ''}
    </details>
  </section>` : '';

  // 3. Newly Added to Wikidata (live SSE toggle + creative/all toggle + Load older cursor)
  const renderNewCards = (list) => (list || []).map(item =>
    renderHomeCardHtml(item, { badgeText: formatRelativeOrTime(item.timestamp, timeZone) || item.qid, timeZone })
  ).join('');
  const newCreativeList = bundle?.newlyAdded?.creative?.length ? bundle.newlyAdded.creative : (bundle?.newlyAdded?.all || []);
  const newCreativeCards = renderNewCards(newCreativeList);
  const newAllCards = renderNewCards(bundle?.newlyAdded?.all || []);
  const newRefreshHref = `/?${tScope === 'all' ? 'trending=all&' : ''}${nScope === 'all' ? 'new=all&' : ''}${noJs ? 'nojs=1&' : ''}refresh=new`;
  const nextNewBefore = bundle?.newlyAdded?.nextBeforeTs || '';
  const newlyAddedSection = (newCreativeCards || newAllCards) ? `<section class="home-section" data-home-toggle-group="new" data-home-section="new">
    <details class="home-details" open>
      <summary class="home-section-head">
        <span class="home-section-left">
          <span class="home-section-title">Newly added to Wikidata</span>
          <span class="home-section-meta"><button type="button" class="home-live-btn" data-home-live-toggle title="Toggle live Wikimedia EventStreams updates"><span class="home-live-dot"></span> live</button> · <a href="${escHtml(buildHomeHref({ new: 'creative' }))}" data-toggle-group="new" data-toggle-val="creative" class="home-scope-link${nScope === 'creative' ? ' active' : ''}">creative works</a> / <a href="${escHtml(buildHomeHref({ new: 'all' }))}" data-toggle-group="new" data-toggle-val="all" class="home-scope-link${nScope === 'all' ? ' active' : ''}">everything</a> · <a href="${escHtml(newRefreshHref)}" data-home-refresh="new" rel="nofollow" title="Refresh live feed">↻</a></span>
        </span>
        <span class="chevron">▼</span>
      </summary>
      <div class="home-card-grid" data-toggle-pane="new:creative"${nScope !== 'creative' ? ' hidden' : ''}>${newCreativeCards}</div>
      <div class="home-card-grid" data-toggle-pane="new:all"${nScope !== 'all' ? ' hidden' : ''}>${newAllCards}</div>
      ${nextNewBefore ? `<div class="home-load-more-row"><a href="${escHtml(buildHomeHref({ newBefore: nextNewBefore }))}" class="home-load-more-btn" data-home-more="new" data-cursor="${escHtml(nextNewBefore)}">Load older additions ↓</a></div>` : ''}
    </details>
  </section>` : '';

  const snapTs = bundle?._edgeStoredAt || bundle?.fetchedAt || Date.now();
  const freshness = `fetched ${formatSnapshotTimestamp(snapTs, timeZone)}`;
  const refreshParams = new URLSearchParams();
  if (tScope === 'all') refreshParams.set('trending', 'all');
  if (nScope === 'all') refreshParams.set('new', 'all');
  if (noJs) refreshParams.set('nojs', '1');
  refreshParams.set('refresh', '1');
  const refreshHref = `/?${refreshParams.toString()}`;
  const buildBits = buildInfo
    ? renderVersionColophonHtml({
        time: buildInfo.time || '',
        fingerprint: buildInfo.fingerprint || '',
        commit: buildInfo.commit || '',
      })
    : '';
  const footerHtml = `<div class="yew-colophon ssr-freshness-note">
    ${buildBits ? `<div>${buildBits}</div>` : ''}
    <div>ssr · ${escHtml(freshness)} · <a href="${escHtml(refreshHref)}" rel="nofollow">refresh</a></div>
  </div>`;

  const mainHtml = `<div id="homeContent" class="home-content home-view-${vMode} home-size-${cSize}" data-ssr="1" data-view="${vMode}" data-size="${cSize}">
    ${utilityBar}
    ${recentSection}
    ${trendingSection}
    ${newlyAddedSection}
  </div>`;

  return { mainHtml, footerHtml };
}
