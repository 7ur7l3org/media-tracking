// site/js/yew/home.js
// Pure, DOM-free, host-agnostic public Home page data + renderer for ueue.
// Powers:
//  1. Random / "I'm Feeling Lucky" (creative work or unscoped Wikidata entity)
//  2. Recently Released Creative Works (P577 <= today, enwiki-notable)
//  3. Trending on Wikipedia (Wikimedia Pageviews top articles, default Creative Works + toggle to Everything)
//  4. Newly Added to Wikidata (live brand-new Creative Works + All Entities)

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

function pickAnyLabel(labelsObj, fallback = '') {
  if (!labelsObj || typeof labelsObj !== 'object') return fallback;
  if (labelsObj.en?.value) return labelsObj.en.value;
  if (labelsObj.mul?.value) return labelsObj.mul.value;
  for (const lang of ['fr', 'de', 'es', 'ja', 'it', 'pt', 'ko', 'zh', 'ru']) {
    if (labelsObj[lang]?.value) return labelsObj[lang].value;
  }
  const first = Object.values(labelsObj).find(v => v?.value);
  return first?.value || fallback;
}

function formatViews(n) {
  const num = Number(n) || 0;
  if (num >= 1_000_000) return `${(num / 1_000_000).toFixed(1)}M`;
  if (num >= 1_000) return `${(num / 1_000).toFixed(1)}k`;
  return String(num);
}

async function fetchWikiThumbsBatch(enwikiTitles, fetchJson) {
  const out = {};
  const list = Array.from(new Set((enwikiTitles || []).filter(Boolean)));
  for (let i = 0; i < list.length; i += 50) {
    const batch = list.slice(i, i + 50);
    const url = `https://en.wikipedia.org/w/api.php?action=query&format=json&origin=*&prop=pageimages&piprop=thumbnail&pithumbsize=320&pilicense=any&titles=${encodeURIComponent(batch.join('|'))}`;
    try {
      const data = await fetchJson(url, 8000);
      const norm = {};
      for (const n of (data?.query?.normalized || [])) {
        norm[n.to] = n.from;
      }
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
  }
  return out;
}

async function fetchEntitiesBatch(qids, props, fetchJson) {
  const out = {};
  const uniq = Array.from(new Set((qids || []).filter(q => /^Q\d+$/.test(q))));
  for (let i = 0; i < uniq.length; i += 50) {
    const batch = uniq.slice(i, i + 50);
    const url = `https://www.wikidata.org/w/api.php?action=wbgetentities&ids=${encodeURIComponent(batch.join('|'))}&props=${encodeURIComponent(props)}&format=json&origin=*`;
    try {
      const data = await fetchJson(url, 10000);
      if (data?.entities) Object.assign(out, data.entities);
    } catch {}
  }
  return out;
}

/**
 * Picks a random Wikidata QID:
 *  - scope='creative': 30 random enwiki articles filtered via QLever to P31/P279* wd:Q17537576 (excluding Wikimedia lists/internal items)
 *  - scope='any': native Wikidata list=random in namespace 0
 */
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
        if (hits.length) {
          return hits[Math.floor(Math.random() * hits.length)];
        }
      } catch {}
    }
  }

  const rnd = await fetchJson(
    'https://www.wikidata.org/w/api.php?action=query&list=random&rnnamespace=0&rnlimit=1&format=json&origin=*'
  );
  return rnd?.query?.random?.[0]?.title || 'Q17537576';
}

async function fetchRecentlyReleased({ sparql, fetchJson }) {
  if (!sparql?.select) return [];
  const now = new Date();
  const toIso = new Date(now.getTime() + 86400_000).toISOString().slice(0, 10) + 'T00:00:00Z';
  const fromIso = new Date(now.getTime() - 90 * 86400_000).toISOString().slice(0, 10) + 'T00:00:00Z';

  const query = `
PREFIX schema: <http://schema.org/>
SELECT ?item ?date ?p31Label WHERE {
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
ORDER BY DESC(?date)
LIMIT 30`;

  const { bindings } = await sparql.select(query);
  const byQid = new Map();
  for (const b of (bindings || [])) {
    const qid = b.item?.value?.split('/').pop();
    if (!qid || !/^Q\d+$/.test(qid)) continue;
    const date = (b.date?.value || '').slice(0, 10);
    const tp = b.p31Label?.value || '';
    if (!byQid.has(qid)) {
      byQid.set(qid, { qid, date, types: tp ? [tp] : [] });
    } else if (tp && !byQid.get(qid).types.includes(tp)) {
      byQid.get(qid).types.push(tp);
    }
    if (byQid.size >= 14) break;
  }

  const list = Array.from(byQid.values());
  const ents = await fetchEntitiesBatch(list.map(x => x.qid), 'labels|descriptions|claims|sitelinks', fetchJson);
  const enTitles = list.map(x => ents[x.qid]?.sitelinks?.enwiki?.title).filter(Boolean);
  const thumbs = await fetchWikiThumbsBatch(enTitles, fetchJson);

  return list.map(x => {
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
      type: x.types[0] || '',
      thumbUrl: thumbs[enTitle] || '',
    };
  });
}

async function fetchWikipediaTrending({ sparql, fetchJson }) {
  // Wikimedia Pageviews top enwiki lags ~1 day behind UTC; try -1..-4 days
  const now = new Date();
  let data = null;
  let dateStr = '';
  for (let delta = 1; delta <= 4; delta++) {
    const d = new Date(now.getTime() - delta * 86400_000);
    const y = d.getUTCFullYear();
    const m = String(d.getUTCMonth() + 1).padStart(2, '0');
    const day = String(d.getUTCDate()).padStart(2, '0');
    const url = `https://wikimedia.org/api/rest_v1/metrics/pageviews/top/en.wikipedia/all-access/${y}/${m}/${day}`;
    try {
      data = await fetchJson(url, 8000);
      dateStr = `${y}-${m}-${day}`;
      break;
    } catch {}
  }
  if (!data?.items?.[0]?.articles) {
    return { date: '', creative: [], all: [] };
  }

  const articles = data.items[0].articles
    .filter(a => a?.article && !a.article.includes(':') && a.article !== 'Main_Page')
    .slice(0, 120);

  // Batch map article titles -> Wikidata QIDs + thumbnails in ONE MediaWiki call per 50!
  const qidByArticle = {};
  const thumbByArticle = {};
  for (let i = 0; i < articles.length; i += 50) {
    const batch = articles.slice(i, i + 50);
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
  }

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

  for (const a of articles) {
    const qid = qidByArticle[a.article];
    if (!qid || excluded.has(qid)) continue;
    const title = a.article.replace(/_/g, ' ');
    const item = {
      qid,
      label: title,
      path: formatEntityPath(qid, { slug: buildEntitySlug(title) }),
      views: a.views,
      viewsText: formatViews(a.views),
      type: (cwTypes.get(qid) || [])[0] || '',
      thumbUrl: thumbByArticle[a.article] || '',
    };
    if (!seenA.has(qid) && all.length < 16) {
      seenA.add(qid);
      all.push(item);
    }
    if (cwTypes.has(qid) && !seenC.has(qid) && creative.length < 16) {
      seenC.add(qid);
      creative.push(item);
    }
    if (all.length >= 16 && creative.length >= 16) break;
  }

  return { date: dateStr, creative, all };
}

export async function fetchNewlyAdded({ sparql, fetchJson }) {
  // Fast (~250ms total): pull latest 200 brand-new QIDs from Wikidata recentchanges (gives exact creation timestamps!)
  // then filter those 200 via VALUES + P31/P279* wd:Q17537576 (never scans all 10M creative works!).
  const rc = await fetchJson(
    'https://www.wikidata.org/w/api.php?action=query&list=recentchanges&rctype=new&rcnamespace=0&rclimit=200&format=json&origin=*',
    8000
  );
  const recentItems = (rc?.query?.recentchanges || [])
    .filter(x => x?.title && /^Q\d+$/.test(x.title));
  const tsByQid = new Map();
  const orderedQids = [];
  for (const x of recentItems) {
    if (!tsByQid.has(x.title)) {
      tsByQid.set(x.title, x.timestamp || '');
      orderedQids.push(x.title);
    }
  }

  // Filter all 200 brand-new QIDs for creative works in one tiny fast VALUES query
  const cwTypeByQid = new Map();
  if (sparql?.select && orderedQids.length) {
    try {
      const vals = orderedQids.map(q => `wd:${q}`).join(' ');
      const { bindings } = await sparql.select(`
SELECT DISTINCT ?item ?p31Label WHERE {
  VALUES ?item { ${vals} }
  ?item wdt:P31 ?p31 .
  ?p31 wdt:P279* wd:Q17537576 .
  FILTER NOT EXISTS { ?item wdt:P31/wdt:P279* wd:Q14204246 . }
  FILTER NOT EXISTS { ?item wdt:P31/wdt:P279* wd:Q13406463 . }
  FILTER NOT EXISTS { ?item wdt:P31/wdt:P279* wd:Q13442814 . }
  OPTIONAL { ?p31 rdfs:label ?p31Label . FILTER(LANG(?p31Label) = "en") }
}`);
      for (const b of (bindings || [])) {
        const q = b.item?.value?.split('/').pop();
        if (q && !cwTypeByQid.has(q)) {
          cwTypeByQid.set(q, b.p31Label?.value || '');
        }
      }
    } catch {}
  }

  const cwQids = orderedQids.filter(q => cwTypeByQid.has(q)).slice(0, 14);
  const allCandidateQids = orderedQids.slice(0, 24);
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
      timestamp: tsByQid.get(qid) || '',
      thumbUrl: thumbs[enTitle] || '',
      path: formatEntityPath(qid, { slug: buildEntitySlug(label, year) }),
    };
  };

  const creative = cwQids.map(buildItem).filter(Boolean).slice(0, 12);
  const all = allCandidateQids.map(buildItem).filter(Boolean).slice(0, 12);
  return { creative, all };
}

export async function fetchHomeBundle({ transport = null, sparql = null } = {}) {
  const fetchJson = async (url, timeoutMs = 10000) => {
    const res = transport ? await transport(url, { timeoutMs }) : await fetch(url);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  };

  const [recentlyReleased, trending, newlyAdded] = await Promise.all([
    fetchRecentlyReleased({ sparql, fetchJson }).catch(() => []),
    fetchWikipediaTrending({ sparql, fetchJson }).catch(() => ({ date: '', creative: [], all: [] })),
    fetchNewlyAdded({ sparql, fetchJson }).catch(() => ({ creative: [], all: [] })),
  ]);

  return {
    recentlyReleased,
    trending,
    newlyAdded,
    fetchedAt: Date.now(),
  };
}

function renderPosterCard(item, { badgeText = '', subText = '' } = {}) {
  const thumbHtml = item.thumbUrl
    ? `<img src="${escHtml(item.thumbUrl)}" alt="${escHtml(item.label)}" loading="lazy">`
    : `<span class="home-card-placeholder">${escHtml(item.qid)}</span>`;
  return `<a class="home-card" href="${escHtml(item.path)}" title="${escHtml(item.description || item.label)}">
    <div class="home-card-poster">${thumbHtml}${badgeText ? `<span class="home-card-badge">${escHtml(badgeText)}</span>` : ''}</div>
    <div class="home-card-title">${escHtml(item.label)}</div>
    ${subText ? `<div class="home-card-sub">${escHtml(subText)}</div>` : ''}
  </a>`;
}

function formatRelativeOrTime(iso, timeZone = 'UTC') {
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
  noJs = false,
  timeZone = 'UTC',
  buildInfo = null,
} = {}) {
  const noJsQs = noJs ? '&nojs=1' : '';
  const noJsFirst = noJs ? '?nojs=1' : '';
  const tScope = trendingScope === 'all' ? 'all' : 'creative';
  const nScope = newScope === 'all' ? 'all' : 'creative';

  const buildHomeHref = (nextT, nextN) => {
    const p = new URLSearchParams();
    if (nextT === 'all') p.set('trending', 'all');
    if (nextN === 'all') p.set('new', 'all');
    if (noJs) p.set('nojs', '1');
    const qs = p.toString();
    return qs ? `/?${qs}` : '/';
  };

  // Subtle HTML-y inline random links + right-aligned sync slot on the same row
  const utilityBar = `<div class="home-utility-bar">
    <span class="home-utility-left">
      <span class="small-id">🎲 random:</span>
      <a href="/random?scope=creative${noJsQs}">creative work</a>
      <span class="small-id">·</span>
      <a href="/random${noJsFirst}">anything</a>
    </span>
    <span id="homeSyncSlot" class="home-utility-right"></span>
  </div>`;

  // 1. Recently Released (collapsible <details open>)
  const recentCards = (bundle?.recentlyReleased || []).map(item =>
    renderPosterCard(item, {
      badgeText: item.date || '',
      subText: item.type || item.qid,
    })
  ).join('');
  const recentSection = recentCards ? `<section class="home-section">
    <details class="home-details" open>
      <summary class="home-section-head">
        <span class="home-section-left">
          <span class="home-section-title">Recently released</span>
          <span class="home-section-meta">by publication date (P577)</span>
        </span>
        <span class="chevron">▼</span>
      </summary>
      <div class="home-card-grid">${recentCards}</div>
    </details>
  </section>` : '';

  // 2. Trending on Wikipedia (collapsible <details open>, instant JS scope toggle + No-JS link fallback)
  const trendingCreativeCards = (bundle?.trending?.creative || []).map(item =>
    renderPosterCard(item, {
      badgeText: `${item.viewsText} views`,
      subText: item.type || item.qid,
    })
  ).join('');
  const trendingAllCards = (bundle?.trending?.all || []).map(item =>
    renderPosterCard(item, {
      badgeText: `${item.viewsText} views`,
      subText: item.type || item.qid,
    })
  ).join('');
  const trendingDate = bundle?.trending?.date ? ` · ${bundle.trending.date}` : '';
  const trendingSection = (trendingCreativeCards || trendingAllCards) ? `<section class="home-section" data-home-toggle-group="trending">
    <details class="home-details" open>
      <summary class="home-section-head">
        <span class="home-section-left">
          <span class="home-section-title">Trending on Wikipedia</span>
          <span class="home-section-meta">daily pageviews${escHtml(trendingDate)} · <a href="${escHtml(buildHomeHref('creative', nScope))}" data-toggle-group="trending" data-toggle-val="creative" class="home-scope-link${tScope === 'creative' ? ' active' : ''}">creative works</a> / <a href="${escHtml(buildHomeHref('all', nScope))}" data-toggle-group="trending" data-toggle-val="all" class="home-scope-link${tScope === 'all' ? ' active' : ''}">everything</a></span>
        </span>
        <span class="chevron">▼</span>
      </summary>
      <div class="home-card-grid" data-toggle-pane="trending:creative"${tScope !== 'creative' ? ' hidden' : ''}>${trendingCreativeCards}</div>
      <div class="home-card-grid" data-toggle-pane="trending:all"${tScope !== 'all' ? ' hidden' : ''}>${trendingAllCards}</div>
    </details>
  </section>` : '';

  // 3. Newly Added to Wikidata (collapsible <details open> + instant creative/all toggle + timestamps + refresh)
  const renderNewCards = (list) => (list || []).map(item => {
    const when = formatRelativeOrTime(item.timestamp, timeZone);
    return renderPosterCard(item, {
      badgeText: when || item.qid,
      subText: item.type || item.description || item.qid,
    });
  }).join('');
  const newCreativeList = bundle?.newlyAdded?.creative?.length ? bundle.newlyAdded.creative : (bundle?.newlyAdded?.all || []);
  const newCreativeCards = renderNewCards(newCreativeList);
  const newAllCards = renderNewCards(bundle?.newlyAdded?.all || []);
  const newFallbackNote = (nScope === 'creative' && !(bundle?.newlyAdded?.creative?.length))
    ? ' (no creative works in latest 200)'
    : '';
  const newRefreshHref = `/?${tScope === 'all' ? 'trending=all&' : ''}${nScope === 'all' ? 'new=all&' : ''}${noJs ? 'nojs=1&' : ''}refresh=new`;
  const newlyAddedSection = (newCreativeCards || newAllCards) ? `<section class="home-section" data-home-toggle-group="new">
    <details class="home-details" open>
      <summary class="home-section-head">
        <span class="home-section-left">
          <span class="home-section-title">Newly added to Wikidata</span>
          <span class="home-section-meta">live QID pulse${escHtml(newFallbackNote)} · <a href="${escHtml(buildHomeHref(tScope, 'creative'))}" data-toggle-group="new" data-toggle-val="creative" class="home-scope-link${nScope === 'creative' ? ' active' : ''}">creative works</a> / <a href="${escHtml(buildHomeHref(tScope, 'all'))}" data-toggle-group="new" data-toggle-val="all" class="home-scope-link${nScope === 'all' ? ' active' : ''}">everything</a> · <a href="${escHtml(newRefreshHref)}" data-home-refresh="new" rel="nofollow" title="Refresh live feed">↻ refresh</a></span>
        </span>
        <span class="chevron">▼</span>
      </summary>
      <div class="home-card-grid" data-toggle-pane="new:creative"${nScope !== 'creative' ? ' hidden' : ''}>${newCreativeCards}</div>
      <div class="home-card-grid" data-toggle-pane="new:all"${nScope !== 'all' ? ' hidden' : ''}>${newAllCards}</div>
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

  const mainHtml = `<div id="homeContent" class="home-content" data-ssr="1">
    ${utilityBar}
    ${recentSection}
    ${trendingSection}
    ${newlyAddedSection}
  </div>`;

  return { mainHtml, footerHtml };
}
