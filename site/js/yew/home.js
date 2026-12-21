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

const MONTHS_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/**
 * Computes deterministic [startIso, endIso, label, val, prevVal, nextVal] for
 * feed (reverse-chronological up to today), day (YYYY-MM-DD), month (YYYY-MM), quarter (YYYY-QN), or year (YYYY).
 */
export function resolveCalendarWindow(period = 'feed', val = '', { minDate = '1800-01-01', maxDate = '', completedMonthOnly = false } = {}) {
  const p = (period === 'feed' || period === 'day' || period === 'month' || period === 'quarter' || period === 'year') ? period : 'feed';
  const now = new Date();
  const todayIso = maxDate || now.toISOString().slice(0, 10);

  if (p === 'feed') {
    return {
      period: 'feed',
      val: '',
      label: 'up to today',
      startIso: '1800-01-01',
      endIso: todayIso,
      prevVal: '',
      nextVal: '',
      isCurrent: true,
    };
  }

  if (p === 'day') {
    const capDt = new Date(`${todayIso}T12:00:00Z`);
    let d = capDt;
    if (/^\d{4}-\d{2}-\d{2}$/.test(val)) {
      const parsed = new Date(`${val}T12:00:00Z`);
      if (!isNaN(parsed.getTime()) && parsed.getTime() <= capDt.getTime()) d = parsed;
    }
    const iso = d.toISOString().slice(0, 10);
    const prevIso = new Date(d.getTime() - 86400_000).toISOString().slice(0, 10);
    const nextIso = new Date(d.getTime() + 86400_000).toISOString().slice(0, 10);
    const isCurrent = iso >= todayIso;
    return {
      period: 'day',
      val: iso,
      label: `${MONTHS_SHORT[d.getUTCMonth()]} ${d.getUTCDate()}, ${d.getUTCFullYear()}`,
      startIso: iso,
      endIso: iso,
      prevVal: prevIso >= minDate ? prevIso : '',
      nextVal: !isCurrent && nextIso <= todayIso ? nextIso : '',
      isCurrent,
    };
  }

  if (p === 'year') {
    let curY = Number(todayIso.slice(0, 4));
    const curM = Number(todayIso.slice(5, 7));
    if (completedMonthOnly && curM === 1) curY -= 1; // Jan has no completed months yet for Wikimedia all-days
    const minY = Number(minDate.slice(0, 4)) || 1800;
    const y = /^\d{4}$/.test(val) ? Math.min(curY, Math.max(minY, Number(val))) : curY;
    const endIso = y === curY
      ? (completedMonthOnly ? new Date(Date.UTC(Number(todayIso.slice(0, 4)), curM - 1, 0)).toISOString().slice(0, 10) : todayIso)
      : `${y}-12-31`;
    return {
      period: 'year',
      val: String(y),
      label: String(y),
      startIso: `${y}-01-01`,
      endIso,
      prevVal: y > minY ? String(y - 1) : '',
      nextVal: y < curY ? String(y + 1) : '',
      isCurrent: y === curY,
    };
  }

  if (p === 'quarter') {
    let curY = Number(todayIso.slice(0, 4));
    let curM = Number(todayIso.slice(5, 7));
    if (completedMonthOnly) {
      // Wikimedia all-days is only published for completed months; step back 1 month for ceiling
      const prevMo = new Date(Date.UTC(curY, curM - 2, 1));
      curY = prevMo.getUTCFullYear();
      curM = prevMo.getUTCMonth() + 1;
    }
    const curQ = Math.floor((curM - 1) / 3) + 1;
    let y = curY, q = curQ;
    const m = String(val || '').match(/^(\d{4})-Q([1-4])$/i);
    if (m) {
      y = Number(m[1]);
      q = Number(m[2]);
      if (y > curY || (y === curY && q > curQ)) { y = curY; q = curQ; }
    }
    const startMonth = (q - 1) * 3;
    const startDate = new Date(Date.UTC(y, startMonth, 1));
    const endDate = new Date(Date.UTC(y, startMonth + 3, 0));
    const capEnd = completedMonthOnly
      ? new Date(Date.UTC(curY, curM, 0)).toISOString().slice(0, 10)
      : todayIso;
    const isCurrent = y === curY && q === curQ;
    const prevQ = q === 1 ? `${y - 1}-Q4` : `${y}-Q${q - 1}`;
    const prevStartIso = q === 1 ? `${y - 1}-10-01` : `${y}-${String((q - 2) * 3 + 1).padStart(2, '0')}-01`;
    const nextQ = isCurrent ? '' : (q === 4 ? `${y + 1}-Q1` : `${y}-Q${q + 1}`);
    return {
      period: 'quarter',
      val: `${y}-Q${q}`,
      label: `Q${q} ${y}`,
      startIso: startDate.toISOString().slice(0, 10),
      endIso: isCurrent ? capEnd : endDate.toISOString().slice(0, 10),
      prevVal: prevStartIso >= minDate.slice(0, 7) + '-01' ? prevQ : '',
      nextVal: nextQ,
      isCurrent,
    };
  }

  // 'month'
  let curY = Number(todayIso.slice(0, 4));
  let curM = Number(todayIso.slice(5, 7));
  if (completedMonthOnly) {
    const prevMo = new Date(Date.UTC(curY, curM - 2, 1));
    curY = prevMo.getUTCFullYear();
    curM = prevMo.getUTCMonth() + 1;
  }
  let y = curY, mo = curM;
  const m = String(val || '').match(/^(\d{4})-(\d{2})$/);
  if (m) {
    y = Number(m[1]);
    mo = Math.max(1, Math.min(12, Number(m[2])));
    if (y > curY || (y === curY && mo > curM)) { y = curY; mo = curM; }
  }
  const startDate = new Date(Date.UTC(y, mo - 1, 1));
  const endDate = new Date(Date.UTC(y, mo, 0));
  const isCurrent = y === curY && mo === curM;
  const prevDt = new Date(Date.UTC(y, mo - 2, 1));
  const nextDt = new Date(Date.UTC(y, mo, 1));
  const fmtYM = (d) => `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
  const prevYM = fmtYM(prevDt);
  return {
    period: 'month',
    val: fmtYM(startDate),
    label: `${MONTHS_SHORT[mo - 1]} ${y}`,
    startIso: startDate.toISOString().slice(0, 10),
    endIso: (isCurrent && !completedMonthOnly) ? todayIso : endDate.toISOString().slice(0, 10),
    prevVal: `${prevYM}-01` >= minDate.slice(0, 7) + '-01' ? prevYM : '',
    nextVal: isCurrent ? '' : fmtYM(nextDt),
    isCurrent,
  };
}

export async function fetchRecentlyReleased({
  sparql,
  fetchJson,
  period = 'feed',
  val = '',
  offset = 0,
  limit = 24,
} = {}) {
  const win = resolveCalendarWindow(period, val);
  if (!sparql?.select) return { items: [], window: win, nextOffset: 0, hasMore: false };

  const cap = Math.max(8, Math.min(250, Number(limit) || 24));
  const off = Math.max(0, Number(offset) || 0);
  const fromIso = `${win.startIso}T00:00:00Z`;
  const toIso = `${win.endIso}T23:59:59Z`;

  const dateFilter = win.period === 'feed'
    ? `FILTER(?date <= "${toIso}"^^xsd:dateTime)`
    : `FILTER(?date >= "${fromIso}"^^xsd:dateTime && ?date <= "${toIso}"^^xsd:dateTime)`;

  const query = `
PREFIX schema: <http://schema.org/>
SELECT ?item (MAX(?date) AS ?maxDate) (SAMPLE(?p31Label) AS ?typeLabel) WHERE {
  ?item wdt:P577 ?date .
  ${dateFilter}
  ?article schema:about ?item ; schema:isPartOf <https://en.wikipedia.org/> .
  ?item wdt:P31 ?p31 .
  ?p31 wdt:P279* wd:Q17537576 .
  FILTER(?p31 NOT IN (wd:Q13442814, wd:Q13406463, wd:Q4167410, wd:Q4167836))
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
  return { items, window: win, nextOffset: off + items.length, hasMore };
}

async function fetchTopArticlesForPeriod(win, fetchJson) {
  const base = 'https://wikimedia.org/api/rest_v1/metrics/pageviews/top/en.wikipedia/all-access';
  const cleanFilter = (arr) => (arr || []).filter(a => a?.article && !a.article.includes(':') && a.article !== 'Main_Page');

  if (win.period === 'day') {
    // Try requested day (or walk back 1..4 days if default latest isn't published yet)
    const [y, m, d] = win.val.split('-');
    try {
      const data = await fetchJson(`${base}/${y}/${m}/${d}`, 8000);
      return { articles: cleanFilter(data?.items?.[0]?.articles), window: win };
    } catch {
      const now = new Date();
      for (let delta = 1; delta <= 4; delta++) {
        const dt = new Date(now.getTime() - delta * 86400_000);
        const iso = dt.toISOString().slice(0, 10);
        const [yy, mm, dd] = iso.split('-');
        try {
          const data = await fetchJson(`${base}/${yy}/${mm}/${dd}`, 8000);
          return {
            articles: cleanFilter(data?.items?.[0]?.articles),
            window: resolveCalendarWindow('day', iso, { minDate: '2015-07-01', maxDate: iso }),
          };
        } catch {}
      }
      return { articles: [], window: win };
    }
  }

  if (win.period === 'month') {
    const [y, m] = win.val.split('-');
    try {
      const data = await fetchJson(`${base}/${y}/${m}/all-days`, 8000);
      return { articles: cleanFilter(data?.items?.[0]?.articles), window: win };
    } catch {
      return { articles: [], window: win };
    }
  }

  // Quarter (3 months) or Year (up to 12 months): sum monthly all-days in parallel!
  const months = [];
  const startY = Number(win.startIso.slice(0, 4));
  const startM = Number(win.startIso.slice(5, 7));
  const endY = Number(win.endIso.slice(0, 4));
  const endM = Number(win.endIso.slice(5, 7));
  for (let y = startY; y <= endY; y++) {
    const mFrom = y === startY ? startM : 1;
    const mTo = y === endY ? endM : 12;
    for (let mo = mFrom; mo <= mTo; mo++) {
      months.push(`${y}/${String(mo).padStart(2, '0')}`);
    }
  }
  const results = await Promise.all(
    months.map(ym => fetchJson(`${base}/${ym}/all-days`, 8000).catch(() => null))
  );
  const totals = new Map();
  for (const data of results) {
    for (const a of cleanFilter(data?.items?.[0]?.articles)) {
      totals.set(a.article, (totals.get(a.article) || 0) + (Number(a.views) || 0));
    }
  }
  const articles = Array.from(totals.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, 1000)
    .map(([article, views]) => ({ article, views }));
  return { articles, window: win };
}

export async function fetchWikipediaTrending({
  sparql,
  fetchJson,
  period = 'month',
  val = '',
  limit = 24,
  offset = 0,
} = {}) {
  const cap = Math.max(8, Math.min(100, Number(limit) || 24));
  const off = Math.max(0, Number(offset) || 0);
  const yesterdayIso = new Date(Date.now() - 86400_000).toISOString().slice(0, 10);
  const p = (period === 'day' || period === 'month' || period === 'quarter' || period === 'year') ? period : 'month';
  const initWin = resolveCalendarWindow(p, val, { minDate: '2015-07-01', maxDate: yesterdayIso, completedMonthOnly: p !== 'day' });

  const { articles: filtered, window: win } = await fetchTopArticlesForPeriod(initWin, fetchJson);
  if (!filtered.length) {
    return { window: win, date: win.val, creative: [], all: [], limit: cap, totalPool: 0, scannedTo: 0, hasMore: false, nextOffset: 0 };
  }

  // Scan enough top-1,000 ranks to yield ~cap creative works (creative works are ~25-35% of top articles)
  const scanSpan = Math.min(400, Math.max(120, cap * 4));
  const windowArticles = filtered.slice(off, off + scanSpan);
  const scannedTo = Math.min(filtered.length, off + windowArticles.length);
  const hasMore = scannedTo < filtered.length;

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

  return { window: win, date: win.val, creative, all, limit: cap, scanSpan, totalPool: filtered.length, scannedTo, hasMore, nextOffset: scannedTo };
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
  trendingPeriod = 'month',
  trendingVal = '',
  trendingLimit = 24,
  relPeriod = 'feed',
  relVal = '',
  relLimit = 24,
  newBefore = '',
} = {}) {
  const fetchJson = async (url, timeoutMs = 10000) => {
    const res = transport ? await transport(url, { timeoutMs }) : await fetch(url);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  };

  const [releasedRes, trending, newlyAdded] = await Promise.all([
    fetchRecentlyReleased({ sparql, fetchJson, period: relPeriod, val: relVal, limit: relLimit }).catch(() => ({
      items: [],
      window: resolveCalendarWindow(relPeriod, relVal),
      nextOffset: 0,
      hasMore: false,
    })),
    fetchWikipediaTrending({ sparql, fetchJson, period: trendingPeriod, val: trendingVal, limit: trendingLimit }).catch(() => ({
      window: resolveCalendarWindow(trendingPeriod, trendingVal, { minDate: '2015-07-01', completedMonthOnly: trendingPeriod !== 'day' }),
      date: '',
      creative: [],
      all: [],
      limit: trendingLimit,
      scanSpan: 120,
      totalPool: 0,
      scannedTo: 0,
      hasMore: false,
      nextOffset: 0,
    })),
    fetchNewlyAdded({ sparql, fetchJson, beforeTs: newBefore }).catch(() => ({ creative: [], all: [], nextBeforeTs: '' })),
  ]);

  return {
    recentlyReleased: releasedRes.items || [],
    releasedWindow: releasedRes.window || resolveCalendarWindow(relPeriod, relVal),
    releasedLimit: relLimit,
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

  return `<a class="home-card" href="${escHtml(item.path)}" data-item-type="${escHtml((item.type || '').toLowerCase())}" title="${escHtml(item.description || item.label)}">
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

function buildDynamicTypeFacetsHtml(items, sectionKey) {
  const counts = new Map();
  for (const item of (items || [])) {
    const t = String(item.type || '').trim().toLowerCase();
    if (!t) continue;
    counts.set(t, (counts.get(t) || 0) + 1);
  }
  const top = Array.from(counts.entries())
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 10);
  if (top.length < 2) return '';
  const chips = [
    `<button type="button" class="home-facet-btn active" data-facet-section="${escHtml(sectionKey)}" data-facet-type="">all (${items.length})</button>`,
    ...top.map(([t, c]) => `<button type="button" class="home-facet-btn" data-facet-section="${escHtml(sectionKey)}" data-facet-type="${escHtml(t)}">${escHtml(t)} (${c})</button>`),
  ].join(' · ');
  return `<div class="home-filter-bar" data-facet-bar="${escHtml(sectionKey)}"><span class="small-id">types in view:</span> ${chips}</div>`;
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

  const yesterdayIso = new Date(Date.now() - 86400_000).toISOString().slice(0, 10);
  const trendWin = bundle?.trending?.window || resolveCalendarWindow('month', bundle?.trending?.date || '', { minDate: '2015-07-01', maxDate: yesterdayIso, completedMonthOnly: true });
  const trendLimit = Number(bundle?.trending?.limit) || 24;
  const relWin = bundle?.releasedWindow || resolveCalendarWindow('feed', '');
  const relLimit = Number(bundle?.releasedLimit) || 24;

  const buildHomeHref = (overrides = {}) => {
    const p = new URLSearchParams();
    const nt = overrides.trending !== undefined ? overrides.trending : tScope;
    const nn = overrides.new !== undefined ? overrides.new : nScope;
    const nv = overrides.view !== undefined ? overrides.view : vMode;
    const ns = overrides.size !== undefined ? overrides.size : cSize;
    const ntp = overrides.trendPeriod !== undefined ? overrides.trendPeriod : (overrides.keepTrend ? trendWin.period : '');
    const ntv = overrides.trendVal !== undefined ? overrides.trendVal : (overrides.keepTrend ? trendWin.val : '');
    const ntl = overrides.trendLimit !== undefined ? overrides.trendLimit : (trendLimit !== 24 ? trendLimit : '');
    const nrl = overrides.relLimit !== undefined ? overrides.relLimit : (relLimit !== 24 ? relLimit : '');
    if (nt === 'all') p.set('trending', 'all');
    if (nn === 'all') p.set('new', 'all');
    if (nv === 'list') p.set('view', 'list');
    if (ns !== 'm') p.set('size', ns);
    if (ntp && ntp !== 'month') p.set('trendPeriod', ntp);
    if (ntv) p.set('trendVal', ntv);
    if (ntl && Number(ntl) !== 24) p.set('trendLimit', String(ntl));
    if (overrides.relPeriod && overrides.relPeriod !== 'feed') p.set('relPeriod', overrides.relPeriod);
    if (overrides.relVal) p.set('relVal', overrides.relVal);
    if (nrl && Number(nrl) !== 24) p.set('relLimit', String(nrl));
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

  // 1. Trending on Wikipedia (default: latest completed month + top N knob + day/month/quarter/year!)
  const trendCreative = bundle?.trending?.creative || [];
  const trendAll = bundle?.trending?.all || [];
  const trendingCreativeCards = trendCreative.map(item =>
    renderHomeCardHtml(item, { badgeText: `${item.viewsText} views`, timeZone })
  ).join('');
  const trendingAllCards = trendAll.map(item =>
    renderHomeCardHtml(item, { badgeText: `${item.viewsText} views`, timeZone })
  ).join('');
  const trendTotalPool = bundle?.trending?.totalPool || 0;
  const trendScannedTo = bundle?.trending?.scannedTo || 0;
  const trendNextOff = bundle?.trending?.nextOffset || trendScannedTo || 120;
  const trendSpan = bundle?.trending?.scanSpan || Math.min(400, Math.max(120, trendLimit * 4));
  const trendNextEnd = trendTotalPool ? Math.min(trendTotalPool, trendNextOff + trendSpan) : trendNextOff + trendSpan;
  const trendPeriodLinks = ['day', 'month', 'quarter', 'year'].map(p =>
    `<a href="${escHtml(buildHomeHref({ trendPeriod: p, trendVal: '' }))}" data-trend-period="${p}" class="home-scope-link${trendWin.period === p ? ' active' : ''}">${p}</a>`
  ).join(' / ');
  const trendLimitLinks = [12, 24, 48, 100].map(n =>
    `<a href="${escHtml(buildHomeHref({ trendPeriod: trendWin.period, trendVal: trendWin.val, trendLimit: n }))}" data-trend-limit="${n}" class="home-scope-link${trendLimit === n ? ' active' : ''}">${n}</a>`
  ).join('/');
  const trendNavHtml = `<span class="home-date-nav">
    ${trendWin.prevVal ? `<a href="${escHtml(buildHomeHref({ trendPeriod: trendWin.period, trendVal: trendWin.prevVal }))}" data-trend-nav="${escHtml(trendWin.prevVal)}" title="Previous ${escHtml(trendWin.period)}">‹</a>` : ''}
    <span class="home-date-label" data-trend-label>${escHtml(trendWin.label)}</span>
    ${trendWin.period === 'day' ? `<input type="date" class="home-date-picker" value="${escHtml(trendWin.val)}" min="2015-07-01" max="${escHtml(yesterdayIso)}" aria-label="Pick Wikipedia trending date" data-trending-date-input>` : ''}
    ${trendWin.nextVal ? `<a href="${escHtml(buildHomeHref({ trendPeriod: trendWin.period, trendVal: trendWin.nextVal }))}" data-trend-nav="${escHtml(trendWin.nextVal)}" title="Next ${escHtml(trendWin.period)}">›</a>` : ''}
  </span>`;
  const trendRankMeta = trendTotalPool ? `ranks 1–${trendScannedTo} of ${trendTotalPool}` : '';
  const trendingSection = `<section class="home-section" data-home-toggle-group="trending" data-home-section="trending" data-trend-period="${escHtml(trendWin.period)}" data-trend-val="${escHtml(trendWin.val)}" data-trend-limit="${trendLimit}">
    <details class="home-details" open>
      <summary class="home-section-head">
        <span class="home-section-left">
          <span class="home-section-title">Trending on Wikipedia</span>
          <span class="home-section-meta">${trendNavHtml} · ${trendPeriodLinks} · top ${trendLimitLinks} · <a href="${escHtml(buildHomeHref({ trending: 'creative', keepTrend: true }))}" data-toggle-group="trending" data-toggle-val="creative" class="home-scope-link${tScope === 'creative' ? ' active' : ''}">creative works</a> / <a href="${escHtml(buildHomeHref({ trending: 'all', keepTrend: true }))}" data-toggle-group="trending" data-toggle-val="all" class="home-scope-link${tScope === 'all' ? ' active' : ''}">everything</a>${trendRankMeta ? ` · <span data-trend-rank-meta>${escHtml(trendRankMeta)}</span>` : ''}</span>
        </span>
        <span class="chevron">▼</span>
      </summary>
      ${buildDynamicTypeFacetsHtml(trendCreative, 'trending')}
      <div class="home-card-grid" data-toggle-pane="trending:creative"${tScope !== 'creative' ? ' hidden' : ''}>${trendingCreativeCards || '<p class="small-id" style="grid-column:1/-1;opacity:0.65;">No matching Wikipedia pageviews for this period.</p>'}</div>
      <div class="home-card-grid" data-toggle-pane="trending:all"${tScope !== 'all' ? ' hidden' : ''}>${trendingAllCards}</div>
      <div class="home-load-more-row"${!bundle?.trending?.hasMore ? ' hidden' : ''}><button type="button" class="home-load-more-btn" data-home-more="trending" data-offset="${escHtml(String(trendNextOff))}" data-total="${escHtml(String(trendTotalPool))}">Load next ${trendLimit} (ranks ${trendNextOff + 1}–${trendNextEnd} of ${trendTotalPool}) ↓</button></div>
    </details>
  </section>`;

  // 2. All Releases (default: continuous reverse-chronological feed + month / quarter / year + batch size knob)
  const relItems = bundle?.recentlyReleased || [];
  const relNextOffset = bundle?.recentlyReleasedNextOffset || relItems.length;
  const relHasMore = Boolean(bundle?.recentlyReleasedHasMore);
  const recentCards = relItems.map(item =>
    renderHomeCardHtml(item, { badgeText: item.date || '', timeZone })
  ).join('');

  const periodLinks = ['feed', 'month', 'quarter', 'year'].map(p =>
    `<a href="${escHtml(buildHomeHref({ relPeriod: p, relVal: '' }))}" data-rel-period="${p}" class="home-scope-link${relWin.period === p ? ' active' : ''}">${p}</a>`
  ).join(' / ');
  const relLimitLinks = [24, 50, 100, 250].map(n =>
    `<a href="${escHtml(buildHomeHref({ relPeriod: relWin.period, relVal: relWin.val, relLimit: n }))}" data-rel-limit="${n}" class="home-scope-link${relLimit === n ? ' active' : ''}">${n}</a>`
  ).join('/');

  const relNavHtml = `<span class="home-date-nav">
    ${relWin.prevVal ? `<a href="${escHtml(buildHomeHref({ relPeriod: relWin.period, relVal: relWin.prevVal }))}" data-rel-nav="${escHtml(relWin.prevVal)}" title="Previous ${escHtml(relWin.period)}">‹</a>` : ''}
    <span class="home-date-label" data-rel-label>${escHtml(relWin.label)}</span>
    ${relWin.nextVal ? `<a href="${escHtml(buildHomeHref({ relPeriod: relWin.period, relVal: relWin.nextVal }))}" data-rel-nav="${escHtml(relWin.nextVal)}" title="Next ${escHtml(relWin.period)}">›</a>` : ''}
  </span>`;

  const relMoreLabel = relWin.period === 'feed'
    ? `Load older ${relLimit} ↓`
    : `Load next ${relLimit} in ${relWin.label} ↓`;

  const recentSection = `<section class="home-section" data-home-section="released" data-rel-period="${escHtml(relWin.period)}" data-rel-val="${escHtml(relWin.val)}" data-rel-limit="${relLimit}">
    <details class="home-details" open>
      <summary class="home-section-head">
        <span class="home-section-left">
          <span class="home-section-title">All Releases</span>
          <span class="home-section-meta">${relNavHtml} · ${periodLinks} · batch ${relLimitLinks} · <span data-rel-count>showing ${relItems.length}${relHasMore ? '+' : ''}</span></span>
        </span>
        <span class="chevron">▼</span>
      </summary>
      ${buildDynamicTypeFacetsHtml(relItems, 'released')}
      <div class="home-card-grid" data-grid="released">${recentCards || '<p class="small-id" style="grid-column:1/-1;opacity:0.65;">No matching releases recorded for this window yet.</p>'}</div>
      <div class="home-load-more-row"${!relHasMore ? ' hidden' : ''}><button type="button" class="home-load-more-btn" data-home-more="released" data-offset="${escHtml(String(relNextOffset))}">${escHtml(relMoreLabel)}</button></div>
    </details>
  </section>`;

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
    ${trendingSection}
    ${recentSection}
    ${newlyAddedSection}
  </div>`;

  return { mainHtml, footerHtml };
}
