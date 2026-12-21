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

async function fetchNewlyAdded({ sparql, fetchJson }) {
  // 1. Live pulse of brand-new QIDs from Wikidata recentchanges
  const rc = await fetchJson(
    'https://www.wikidata.org/w/api.php?action=query&list=recentchanges&rctype=new&rcnamespace=0&rclimit=40&format=json&origin=*',
    8000
  );
  const recentItems = (rc?.query?.recentchanges || [])
    .filter(x => x?.title && /^Q\d+$/.test(x.title));
  const recentQids = Array.from(new Set(recentItems.map(x => x.title)));

  // 2. Also fetch highest-QID newly created creative works via QLever (so the Creative Works column is always rich!)
  const [recentEnts, newestCwRes] = await Promise.all([
    fetchEntitiesBatch(recentQids.slice(0, 20), 'labels|descriptions|claims', fetchJson),
    sparql?.select
      ? sparql.select(`
SELECT ?item ?p31Label WHERE {
  ?item wdt:P31 ?p31 .
  ?p31 wdt:P279* wd:Q17537576 .
  FILTER NOT EXISTS { ?item wdt:P31/wdt:P279* wd:Q14204246 . }
  FILTER NOT EXISTS { ?item wdt:P31/wdt:P279* wd:Q13406463 . }
  FILTER NOT EXISTS { ?item wdt:P31/wdt:P279* wd:Q13442814 . }
  OPTIONAL { ?p31 rdfs:label ?p31Label . FILTER(LANG(?p31Label) = "en") }
}
ORDER BY DESC(xsd:integer(SUBSTR(STR(?item), 33)))
LIMIT 20`).catch(() => ({ bindings: [] }))
      : Promise.resolve({ bindings: [] }),
  ]);

  const all = [];
  for (const x of recentItems) {
    const qid = x.title;
    const e = recentEnts[qid];
    if (!e || e.missing !== undefined) continue;
    const label = pickAnyLabel(e.labels, '');
    if (!label) continue; // skip completely unlabeled bot stubs in display
    const description = pickAnyLabel(e.descriptions, '');
    const year = extractEntityYear(e);
    all.push({
      qid,
      label,
      description,
      path: formatEntityPath(qid, { slug: buildEntitySlug(label, year) }),
      timestamp: x.timestamp || '',
    });
    if (all.length >= 10) break;
  }

  const cwTypeByQid = new Map();
  for (const b of (newestCwRes?.bindings || [])) {
    const q = b.item?.value?.split('/').pop();
    if (!q || !/^Q\d+$/.test(q)) continue;
    if (!cwTypeByQid.has(q)) cwTypeByQid.set(q, b.p31Label?.value || '');
    if (cwTypeByQid.size >= 14) break;
  }
  const cwQids = Array.from(cwTypeByQid.keys());
  const cwEnts = await fetchEntitiesBatch(cwQids, 'labels|descriptions|claims', fetchJson);
  const creative = [];
  for (const qid of cwQids) {
    const e = cwEnts[qid];
    if (!e || e.missing !== undefined) continue;
    const label = pickAnyLabel(e.labels, qid);
    const description = pickAnyLabel(e.descriptions, '');
    const year = extractEntityYear(e);
    creative.push({
      qid,
      label,
      description,
      type: cwTypeByQid.get(qid) || '',
      path: formatEntityPath(qid, { slug: buildEntitySlug(label, year) }),
    });
    if (creative.length >= 10) break;
  }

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

export function renderHomeHtml(bundle, {
  trendingScope = 'creative',
  noJs = false,
  timeZone = 'UTC',
  buildInfo = null,
} = {}) {
  const noJsQs = noJs ? '&nojs=1' : '';
  const noJsFirst = noJs ? '?nojs=1' : '';
  const scope = trendingScope === 'all' ? 'all' : 'creative';

  // Subtle utility bar right under search header
  const utilityBar = `<div class="home-utility-bar">
    <a class="home-chip" href="/random?scope=creative${noJsQs}">🎲 random creative work</a>
    <a class="home-chip" href="/random${noJsFirst}">🎲 random anything</a>
    <a class="home-chip" href="/creative-work.Q17537576${noJsFirst}">creative work <span class="small-id">Q17537576</span></a>
  </div>`;

  // 1. Recently Released
  const recentCards = (bundle?.recentlyReleased || []).map(item =>
    renderPosterCard(item, {
      badgeText: item.date || '',
      subText: item.type || item.qid,
    })
  ).join('');
  const recentSection = recentCards ? `<section class="home-section">
    <div class="home-section-head">
      <h2 class="home-section-title">Recently released</h2>
      <span class="home-section-meta">by Wikidata publication date (<a href="https://www.wikidata.org/wiki/Property:P577" target="_blank" rel="noopener">P577</a>)</span>
    </div>
    <div class="home-card-grid">${recentCards}</div>
  </section>` : '';

  // 2. Trending on Wikipedia
  const trendingList = scope === 'all'
    ? (bundle?.trending?.all || [])
    : (bundle?.trending?.creative || []);
  const trendingCards = trendingList.map(item =>
    renderPosterCard(item, {
      badgeText: `${item.viewsText} views`,
      subText: item.type || item.qid,
    })
  ).join('');
  const trendingDate = bundle?.trending?.date ? ` · ${bundle.trending.date}` : '';
  const toggleCreativeHref = `/${noJs ? '?nojs=1' : ''}`;
  const toggleAllHref = `/?trending=all${noJsQs}`;
  const trendingSection = trendingCards ? `<section class="home-section">
    <div class="home-section-head">
      <h2 class="home-section-title">Trending on Wikipedia</h2>
      <span class="home-section-meta">daily pageviews${escHtml(trendingDate)} · <a href="${escHtml(toggleCreativeHref)}" class="home-scope-link${scope === 'creative' ? ' active' : ''}">creative works</a> / <a href="${escHtml(toggleAllHref)}" class="home-scope-link${scope === 'all' ? ' active' : ''}">everything</a></span>
    </div>
    <div class="home-card-grid">${trendingCards}</div>
  </section>` : '';

  // 3. Newly Added to Wikidata (2 compact columns: Creative Works | All Entities)
  const renderNewList = (items) => (items || []).map(item => `<li>
    <a href="${escHtml(item.path)}">${escHtml(item.label)}</a>
    <span class="small-id">${escHtml(item.qid)}${item.type ? ` · ${escHtml(item.type)}` : ''}</span>
    ${item.description ? `<div class="home-new-desc">${escHtml(item.description)}</div>` : ''}
  </li>`).join('');

  const newCwHtml = renderNewList(bundle?.newlyAdded?.creative);
  const newAllHtml = renderNewList(bundle?.newlyAdded?.all);
  const newlyAddedSection = (newCwHtml || newAllHtml) ? `<section class="home-section">
    <div class="home-section-head">
      <h2 class="home-section-title">Newly added to Wikidata</h2>
      <span class="home-section-meta">live QID pulse</span>
    </div>
    <div class="home-new-cols">
      ${newCwHtml ? `<div class="home-new-col"><div class="home-col-label">Creative works</div><ul class="home-new-list">${newCwHtml}</ul></div>` : ''}
      ${newAllHtml ? `<div class="home-new-col"><div class="home-col-label">All entities</div><ul class="home-new-list">${newAllHtml}</ul></div>` : ''}
    </div>
  </section>` : '';

  const snapTs = bundle?._edgeStoredAt || bundle?.fetchedAt || Date.now();
  const freshness = `fetched ${formatSnapshotTimestamp(snapTs, timeZone)}`;
  const refreshHref = `/?${scope === 'all' ? 'trending=all&' : ''}${noJs ? 'nojs=1&' : ''}refresh=1`;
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
