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
import { pickCoverFromSources, resolveCoversBatch } from './cover-art.js';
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

function extractReleaseIso(entity) {
  const claims = entity?.claims?.P577 || [];
  let best = '';
  for (const c of claims) {
    const t = c?.mainsnak?.datavalue?.value?.time;
    if (typeof t !== 'string') continue;
    const m = t.match(/^\+?(\d{4})-(\d{2})-(\d{2})/);
    if (!m) continue;
    const y = m[1];
    const mo = m[2] === '00' ? '06' : m[2];
    const dy = m[3] === '00' ? '15' : m[3];
    const iso = `${y}-${mo}-${dy}`;
    if (!best || iso < best) best = iso;
  }
  return best;
}

/**
 * Pluggable, pure feed-ranking algorithms for Trending on Wikipedia.
 * All run in <1ms over the exact same KV-cached upstream slices (zero extra API/KV calls).
 */
export const TREND_RANK_ALGORITHMS = [
  { id: 'views', label: 'views', title: 'Raw Wikipedia pageviews (cultural gravity)' },
  { id: 'breakout', label: 'breakout', title: 'Month-over-month spike: views / (prevViews + 50k)' },
  { id: 'hot', label: 'hot', title: 'Hacker News gravity decay: views / (daysSinceRelease + 2)^1.5' },
  { id: 'reddit', label: 'reddit', title: 'Reddit Hot: log10(views) + releaseEpoch / 14d' },
];

export function scoreTrendingItem(item, algo = 'views', nowMs = Date.now()) {
  const v = Math.max(1, Number(item?.views) || 0);
  if (algo === 'breakout') {
    const prev = Math.max(0, Number(item?.prevViews) || 0);
    return v / (prev + 50_000);
  }
  if (algo === 'hot') {
    const relTs = item?.releaseDate ? Date.parse(item.releaseDate) : NaN;
    const days = !isNaN(relTs) ? Math.max(0, (nowMs - relTs) / 86400_000) : 365;
    return v / Math.pow(days + 2, 1.5);
  }
  if (algo === 'reddit') {
    const relTs = item?.releaseDate ? Date.parse(item.releaseDate) : (nowMs - 365 * 86400_000);
    const epochDays = (isNaN(relTs) ? (nowMs - 365 * 86400_000) : relTs) / 86400_000;
    return Math.log10(v) + (epochDays / 14);
  }
  return v;
}

export function formatTrendingScore(score, algo = 'views') {
  const s = Number(score);
  if (!isFinite(s) || algo === 'views') return '';
  if (algo === 'breakout') return `${s >= 10 ? s.toFixed(1) : s.toFixed(2)}×`;
  if (algo === 'hot') {
    const txt = s >= 1e6 ? `${(s / 1e6).toFixed(1)}M`
      : s >= 1e3 ? `${(s / 1e3).toFixed(1)}k`
      : s >= 10 ? String(Math.round(s))
      : s.toFixed(1);
    return `hot ${txt}`;
  }
  if (algo === 'reddit') return `score ${s.toFixed(1)}`;
  return '';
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

async function fetchWikiMetaBatch(enwikiTitles, fetchJson, { includeViews = false } = {}) {
  const thumbs = {};
  const views30d = {};
  const list = Array.from(new Set((enwikiTitles || []).filter(Boolean)));
  const batches = [];
  for (let i = 0; i < list.length; i += 50) batches.push(list.slice(i, i + 50));
  const props = includeViews ? 'pageimages|pageviews' : 'pageimages';
  const pvParam = includeViews ? '&pvipdays=30' : '';
  await Promise.all(batches.map(async (batch) => {
    const url = `https://en.wikipedia.org/w/api.php?action=query&format=json&origin=*&prop=${props}&piprop=thumbnail&pithumbsize=320&pilicense=any${pvParam}&titles=${encodeURIComponent(batch.join('|'))}`;
    try {
      const data = await fetchJson(url, 8000);
      const norm = {};
      for (const n of (data?.query?.normalized || [])) norm[n.to] = n.from;
      for (const p of Object.values(data?.query?.pages || {})) {
        const title = p.title || '';
        const orig = norm[title] || '';
        const thumb = p?.thumbnail?.source || '';
        if (thumb) {
          if (title) { thumbs[title] = thumb; thumbs[title.replace(/ /g, '_')] = thumb; }
          if (orig) { thumbs[orig] = thumb; thumbs[orig.replace(/ /g, '_')] = thumb; }
        }
        if (includeViews && p?.pageviews) {
          const total = Object.values(p.pageviews).reduce((acc, v) => acc + (Number(v) || 0), 0);
          if (total > 0) {
            if (title) { views30d[title] = total; views30d[title.replace(/ /g, '_')] = total; }
            if (orig) { views30d[orig] = total; views30d[orig.replace(/ /g, '_')] = total; }
          }
        }
      }
    } catch {}
  }));
  return { thumbs, views30d };
}

async function fetchWikiThumbsBatch(enwikiTitles, fetchJson) {
  const { thumbs } = await fetchWikiMetaBatch(enwikiTitles, fetchJson, { includeViews: false });
  return thumbs;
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

export async function fetchQidLabels(qids, fetchJson) {
  const uniq = Array.from(new Set((qids || []).map(q => String(q).trim()).filter(q => /^Q\d+$/.test(q))));
  if (!uniq.length || !fetchJson) return {};
  const ents = await fetchEntitiesBatch(uniq, 'labels', fetchJson);
  const out = {};
  for (const q of uniq) {
    const lbl = pickAnyLabel(ents[q]?.labels, '');
    if (lbl) out[q] = lbl;
  }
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
  const p = (period === 'feed' || period === 'day' || period === 'week' || period === 'month' || period === 'quarter' || period === 'year') ? period : 'feed';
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

  if (p === 'week') {
    const capDt = new Date(`${todayIso}T12:00:00Z`);
    const mondayOf = (dt) => {
      const dow = (dt.getUTCDay() + 6) % 7; // Mon=0 .. Sun=6
      return new Date(dt.getTime() - dow * 86400_000);
    };
    const curMon = mondayOf(capDt);
    let mon = curMon;
    if (/^\d{4}-\d{2}-\d{2}$/.test(val)) {
      const parsed = new Date(`${val}T12:00:00Z`);
      if (!isNaN(parsed.getTime())) {
        const m = mondayOf(parsed);
        if (m.getTime() <= curMon.getTime()) mon = m;
      }
    }
    const sun = new Date(mon.getTime() + 6 * 86400_000);
    const startIso = mon.toISOString().slice(0, 10);
    const isCurrent = startIso >= curMon.toISOString().slice(0, 10);
    const endDt = isCurrent ? capDt : sun;
    const endIso = endDt.toISOString().slice(0, 10);
    const prevIso = new Date(mon.getTime() - 7 * 86400_000).toISOString().slice(0, 10);
    const nextIso = new Date(mon.getTime() + 7 * 86400_000).toISOString().slice(0, 10);
    const m1 = MONTHS_SHORT[mon.getUTCMonth()];
    const m2 = MONTHS_SHORT[endDt.getUTCMonth()];
    const y1 = mon.getUTCFullYear();
    const y2 = endDt.getUTCFullYear();
    let label;
    if (startIso === endIso) label = `${m1} ${mon.getUTCDate()}, ${y1}`;
    else if (y1 === y2 && m1 === m2) label = `${m1} ${mon.getUTCDate()}–${endDt.getUTCDate()}, ${y1}`;
    else if (y1 === y2) label = `${m1} ${mon.getUTCDate()}–${m2} ${endDt.getUTCDate()}, ${y1}`;
    else label = `${m1} ${mon.getUTCDate()}, ${y1}–${m2} ${endDt.getUTCDate()}, ${y2}`;
    return {
      period: 'week',
      val: startIso,
      label,
      startIso,
      endIso,
      prevVal: prevIso >= minDate ? prevIso : '',
      nextVal: !isCurrent && nextIso <= curMon.toISOString().slice(0, 10) ? nextIso : '',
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

/**
 * Builds and caches the FULL rolled-up Wikidata `P279` tree for either:
 *   - axis='type'  (all P31 creative-work classes under Q17537576 on enwiki releases)
 *   - axis='genre' (all P136 genres on enwiki releases)
 * Compact tuple format: [id, label, parentId, directCount, totalCount, directKidCount, descCount]
 * Sorted by rolled-up totalCount DESC. Cached 30 days in L1 + KV (`home:full-tree:v1:<axis>`).
 */
export async function fetchFullOntologyTree({ sparql, axis = 'type', sliceCache = null, forceRefresh = false } = {}) {
  const ax = axis === 'genre' ? 'genre' : 'type';
  const cacheKey = `home:full-tree:v1:${ax}`;
  if (sliceCache && !forceRefresh) {
    const { value, tier } = await sliceCache.get(cacheKey, { l1TtlSec: 2592000 });
    if (value && Array.isArray(value.nodes) && value.nodes.length) {
      return { ...value, _cacheTier: tier };
    }
  }
  if (!sparql?.select) return { axis: ax, totalNodes: 0, rootCount: 0, nodes: [] };

  const nodesQuery = ax === 'genre'
    ? `PREFIX schema: <http://schema.org/>
SELECT ?x (SAMPLE(?lbl) AS ?label) (COUNT(DISTINCT ?it) AS ?cnt) WHERE {
  ?it wdt:P136 ?x ; wdt:P577 ?d .
  ?a schema:about ?it ; schema:isPartOf <https://en.wikipedia.org/> .
  ?x rdfs:label ?lbl . FILTER(LANG(?lbl) = "en")
} GROUP BY ?x`
    : `PREFIX schema: <http://schema.org/>
SELECT ?x (SAMPLE(?lbl) AS ?label) (COUNT(DISTINCT ?it) AS ?cnt) WHERE {
  ?x wdt:P279* wd:Q17537576 .
  FILTER(?x NOT IN (wd:Q13442814, wd:Q13406463, wd:Q4167410, wd:Q4167836, wd:Q1338798, wd:Q2334719, wd:Q105774620, wd:Q91615393))
  ?it wdt:P31 ?x ; wdt:P577 ?d .
  ?a schema:about ?it ; schema:isPartOf <https://en.wikipedia.org/> .
  ?x rdfs:label ?lbl . FILTER(LANG(?lbl) = "en")
} GROUP BY ?x`;

  const edgesQuery = ax === 'genre'
    ? `PREFIX schema: <http://schema.org/>
SELECT DISTINCT ?c ?p WHERE {
  { SELECT DISTINCT ?c WHERE { ?it wdt:P136 ?c ; wdt:P577 ?d . ?a schema:about ?it ; schema:isPartOf <https://en.wikipedia.org/> . } }
  ?c wdt:P279 ?p .
  FILTER(?c != ?p)
}`
    : `PREFIX schema: <http://schema.org/>
SELECT DISTINCT ?c ?p WHERE {
  { SELECT DISTINCT ?c WHERE { ?c wdt:P279* wd:Q17537576 . ?it wdt:P31 ?c ; wdt:P577 ?d . ?a schema:about ?it ; schema:isPartOf <https://en.wikipedia.org/> . } }
  ?c wdt:P279 ?p .
  FILTER(?c != ?p)
}`;

  const [nodeRes, edgeRes] = await Promise.all([
    sparql.select(nodesQuery),
    sparql.select(edgesQuery).catch(() => ({ bindings: [] })),
  ]);

  const byId = new Map();
  for (const b of (nodeRes.bindings || [])) {
    const id = b.x?.value?.split('/').pop() || '';
    const label = b.label?.value || '';
    if (!/^Q\d+$/.test(id) || !label) continue;
    if (ax === 'type' && id === 'Q17537576') continue;
    byId.set(id, { id, label, count: Number(b.cnt?.value) || 0, kids: [] });
  }
  if (!byId.size) return { axis: ax, totalNodes: 0, rootCount: 0, nodes: [] };

  const parentOf = new Map();
  for (const b of (edgeRes.bindings || [])) {
    const c = b.c?.value?.split('/').pop();
    const p = b.p?.value?.split('/').pop();
    if (!c || !p || c === p || !byId.has(c) || !byId.has(p)) continue;
    const prev = parentOf.get(c);
    // Attach to broadest parent in the set (highest direct count)
    if (!prev || byId.get(p).count > byId.get(prev).count) parentOf.set(c, p);
  }

  // Break any P279 cycles safely
  for (const id of byId.keys()) {
    const seen = new Set();
    let cur = id;
    while (parentOf.has(cur)) {
      if (seen.has(cur)) { parentOf.delete(cur); break; }
      seen.add(cur);
      cur = parentOf.get(cur);
    }
  }

  const roots = [];
  for (const n of byId.values()) {
    const p = parentOf.get(n.id);
    if (p && byId.has(p)) byId.get(p).kids.push(n);
    else roots.push(n);
  }

  const rollup = (n) => {
    let tot = n.count;
    let desc = 0;
    for (const k of n.kids) {
      const r = rollup(k);
      tot += r.tot;
      desc += 1 + r.desc;
    }
    n.total = tot;
    n.desc = desc;
    return { tot, desc };
  };
  roots.forEach(rollup);

  const flat = Array.from(byId.values())
    .sort((a, b) => b.total - a.total || b.count - a.count || a.label.localeCompare(b.label))
    .map(n => [n.id, n.label, parentOf.get(n.id) || '', n.count, n.total, n.kids.length, n.desc]);

  const result = {
    axis: ax,
    totalNodes: flat.length,
    rootCount: roots.length,
    nodes: flat,
    _cachedAt: Date.now(),
  };
  if (sliceCache && flat.length) {
    await sliceCache.put(cacheKey, result, { l1TtlSec: 2592000, kvTtlSec: 2592000 });
  }
  return { ...result, _cacheTier: 'MISS' };
}

export function buildOntologySummaryFromFullTree(fullTree, { maxRoots = 24, selectedQids = [] } = {}) {
  const raw = fullTree?.nodes || [];
  if (!raw.length) return { roots: [], byId: {}, expandedIds: [], totalNodes: 0, rootCount: 0 };
  const byId = {};
  const roots = [];
  const rootSet = new Set();
  for (const row of raw) {
    const [id, label, parentId, count, total, directKids, desc] = row;
    const obj = { id, label, parentId: parentId || '', count, total, kidCount: directKids, descCount: desc, children: [] };
    byId[id] = obj;
    if (!parentId && roots.length < maxRoots) {
      roots.push(obj);
      rootSet.add(id);
    }
  }

  // Pre-expand exact ancestor paths for any selected QIDs so SSR & No-JS render them in place with siblings
  const cleanSel = Array.from(new Set((selectedQids || []).map(q => String(q).trim()).filter(q => byId[q])));
  const expandedSet = new Set();
  const childNeed = new Map(); // parentId -> Set<required child id>
  for (const q of cleanSel) {
    let cur = byId[q];
    const guard = new Set();
    while (cur && !guard.has(cur.id)) {
      guard.add(cur.id);
      if (cur.parentId && byId[cur.parentId]) {
        expandedSet.add(cur.parentId);
        if (!childNeed.has(cur.parentId)) childNeed.set(cur.parentId, new Set());
        childNeed.get(cur.parentId).add(cur.id);
        cur = byId[cur.parentId];
      } else {
        if (!rootSet.has(cur.id)) {
          roots.push(cur);
          rootSet.add(cur.id);
        }
        break;
      }
    }
  }

  if (expandedSet.size) {
    const kidsByParent = new Map();
    for (const row of raw) {
      const parentId = row[2];
      if (!parentId || !expandedSet.has(parentId)) continue;
      if (!kidsByParent.has(parentId)) kidsByParent.set(parentId, []);
      kidsByParent.get(parentId).push(byId[row[0]]);
    }
    for (const [pId, allKids] of kidsByParent.entries()) {
      const req = childNeed.get(pId) || new Set();
      let maxIdx = 0;
      allKids.forEach((k, idx) => { if (req.has(k.id) && idx > maxIdx) maxIdx = idx; });
      const needCount = Math.max(40, maxIdx + 10);
      byId[pId].preloadedChildren = allKids.slice(0, needCount);
      byId[pId].hasMorePreloaded = allKids.length > needCount;
    }
  }

  return {
    roots,
    byId,
    expandedIds: Array.from(expandedSet),
    totalNodes: fullTree.totalNodes || raw.length,
    rootCount: fullTree.rootCount || roots.length,
  };
}

/**
 * Dynamically builds the top-level Wikidata creative-work class tree (`P279` under Q17537576)
 * ordered by recent release volume, with `kidCount` on every node for lazy infinite drill-down.
 * Cached 30 days in KV (`home:ontology:v2`, refreshed on `?refresh=1`).
 */
export async function fetchCreativeWorkOntology({ sparql, sliceCache = null, forceRefresh = false } = {}) {
  const cacheKey = 'home:ontology:v2';
  if (sliceCache && !forceRefresh) {
    const { value } = await sliceCache.get(cacheKey, { l1TtlSec: 2592000 });
    if (value && Array.isArray(value.roots) && value.roots.length) return value;
  }
  if (!sparql?.select) return { roots: [], byId: {} };

  const topQuery = `
PREFIX schema: <http://schema.org/>
SELECT ?cls (SAMPLE(?lbl) AS ?label) (COUNT(DISTINCT ?item) AS ?cnt) WHERE {
  ?item wdt:P577 ?d .
  FILTER(?d >= "2025-01-01T00:00:00Z"^^xsd:dateTime)
  ?article schema:about ?item ; schema:isPartOf <https://en.wikipedia.org/> .
  ?item wdt:P31 ?cls .
  ?cls wdt:P279* wd:Q17537576 .
  FILTER(?cls NOT IN (wd:Q13442814, wd:Q13406463, wd:Q4167410, wd:Q4167836, wd:Q1338798, wd:Q2334719, wd:Q105774620))
  ?cls rdfs:label ?lbl . FILTER(LANG(?lbl) = "en")
}
GROUP BY ?cls
ORDER BY DESC(?cnt)
LIMIT 36`;

  let nodes = [];
  try {
    const { bindings } = await sparql.select(topQuery);
    nodes = (bindings || [])
      .map(b => ({
        id: b.cls?.value?.split('/').pop() || '',
        label: b.label?.value || '',
        count: Number(b.cnt?.value) || 0,
        kidCount: 0,
        children: [],
      }))
      .filter(n => /^Q\d+$/.test(n.id) && n.label);
  } catch {
    return { roots: [], byId: {} };
  }
  if (!nodes.length) return { roots: [], byId: {} };

  const byId = Object.fromEntries(nodes.map(n => [n.id, n]));
  const vals = nodes.map(n => `wd:${n.id}`).join(' ');
  const parentOf = new Map();

  // In parallel: find P279 parent links among these nodes + total direct P279 subclass count per node
  const [relRes, kidRes] = await Promise.all([
    sparql.select(`SELECT DISTINCT ?child ?parent WHERE {
  VALUES ?child { ${vals} }
  VALUES ?parent { ${vals} }
  FILTER(?child != ?parent)
  ?child wdt:P279+ ?parent .
}`).catch(() => ({ bindings: [] })),
    sparql.select(`SELECT ?cls (COUNT(DISTINCT ?sub) AS ?kcnt) WHERE {
  VALUES ?cls { ${vals} }
  ?sub wdt:P279 ?cls .
} GROUP BY ?cls`).catch(() => ({ bindings: [] })),
  ]);

  for (const b of (kidRes.bindings || [])) {
    const id = b.cls?.value?.split('/').pop();
    if (id && byId[id]) byId[id].kidCount = Number(b.kcnt?.value) || 0;
  }
  for (const b of (relRes.bindings || [])) {
    const c = b.child?.value?.split('/').pop();
    const p = b.parent?.value?.split('/').pop();
    if (!c || !p || !byId[c] || !byId[p]) continue;
    const prev = parentOf.get(c);
    if (!prev || byId[p].count > byId[prev].count) parentOf.set(c, p);
  }

  const roots = [];
  for (const n of nodes) {
    const p = parentOf.get(n.id);
    if (p && byId[p] && p !== n.id && !parentOf.has(p)) {
      byId[p].children.push({ id: n.id, label: n.label, count: n.count, kidCount: n.kidCount });
    } else if (!p) {
      roots.push(n);
    }
  }
  for (const n of nodes) {
    const p = parentOf.get(n.id);
    if (p && parentOf.has(p)) {
      let gp = p;
      while (parentOf.has(gp) && gp !== parentOf.get(gp)) gp = parentOf.get(gp);
      if (byId[gp] && gp !== n.id) byId[gp].children.push({ id: n.id, label: n.label, count: n.count, kidCount: n.kidCount });
    }
  }

  const ontology = { roots: roots.slice(0, 20), byId, _cachedAt: Date.now() };
  if (sliceCache && ontology.roots.length) {
    await sliceCache.put(cacheKey, ontology, { l1TtlSec: 2592000, kvTtlSec: 2592000 });
  }
  return ontology;
}

/**
 * Dynamically builds the top-level Wikidata genre tree (`P136` values + `P279` hierarchy)
 * ordered by recent release volume, with `kidCount` on every node for lazy infinite drill-down.
 * Cached 30 days in KV (`home:genre-ontology:v1`, refreshed on `?refresh=1`).
 */
export async function fetchGenreOntology({ sparql, sliceCache = null, forceRefresh = false } = {}) {
  const cacheKey = 'home:genre-ontology:v1';
  if (sliceCache && !forceRefresh) {
    const { value } = await sliceCache.get(cacheKey, { l1TtlSec: 2592000 });
    if (value && Array.isArray(value.roots) && value.roots.length) return value;
  }
  if (!sparql?.select) return { roots: [], byId: {} };

  const topQuery = `
PREFIX schema: <http://schema.org/>
SELECT ?g (SAMPLE(?lbl) AS ?label) (COUNT(DISTINCT ?item) AS ?cnt) WHERE {
  ?item wdt:P577 ?d .
  FILTER(?d >= "2025-01-01T00:00:00Z"^^xsd:dateTime)
  ?article schema:about ?item ; schema:isPartOf <https://en.wikipedia.org/> .
  ?item wdt:P136 ?g .
  ?g rdfs:label ?lbl . FILTER(LANG(?lbl) = "en")
}
GROUP BY ?g
ORDER BY DESC(?cnt)
LIMIT 36`;

  let nodes = [];
  try {
    const { bindings } = await sparql.select(topQuery);
    nodes = (bindings || [])
      .map(b => ({
        id: b.g?.value?.split('/').pop() || '',
        label: b.label?.value || '',
        count: Number(b.cnt?.value) || 0,
        kidCount: 0,
        children: [],
      }))
      .filter(n => /^Q\d+$/.test(n.id) && n.label);
  } catch {
    return { roots: [], byId: {} };
  }
  if (!nodes.length) return { roots: [], byId: {} };

  const byId = Object.fromEntries(nodes.map(n => [n.id, n]));
  const vals = nodes.map(n => `wd:${n.id}`).join(' ');
  const parentOf = new Map();

  const [relRes, kidRes] = await Promise.all([
    sparql.select(`SELECT DISTINCT ?child ?parent WHERE {
  VALUES ?child { ${vals} }
  VALUES ?parent { ${vals} }
  FILTER(?child != ?parent)
  ?child wdt:P279+ ?parent .
}`).catch(() => ({ bindings: [] })),
    sparql.select(`SELECT ?cls (COUNT(DISTINCT ?sub) AS ?kcnt) WHERE {
  VALUES ?cls { ${vals} }
  ?sub wdt:P279 ?cls .
} GROUP BY ?cls`).catch(() => ({ bindings: [] })),
  ]);

  for (const b of (kidRes.bindings || [])) {
    const id = b.cls?.value?.split('/').pop();
    if (id && byId[id]) byId[id].kidCount = Number(b.kcnt?.value) || 0;
  }
  for (const b of (relRes.bindings || [])) {
    const c = b.child?.value?.split('/').pop();
    const p = b.parent?.value?.split('/').pop();
    if (!c || !p || !byId[c] || !byId[p]) continue;
    const prev = parentOf.get(c);
    if (!prev || byId[p].count > byId[prev].count) parentOf.set(c, p);
  }

  const roots = [];
  for (const n of nodes) {
    const p = parentOf.get(n.id);
    if (p && byId[p] && p !== n.id && !parentOf.has(p)) {
      byId[p].children.push({ id: n.id, label: n.label, count: n.count, kidCount: n.kidCount });
    } else if (!p) {
      roots.push(n);
    }
  }
  for (const n of nodes) {
    const p = parentOf.get(n.id);
    if (p && parentOf.has(p)) {
      let gp = p;
      while (parentOf.has(gp) && gp !== parentOf.get(gp)) gp = parentOf.get(gp);
      if (byId[gp] && gp !== n.id) byId[gp].children.push({ id: n.id, label: n.label, count: n.count, kidCount: n.kidCount });
    }
  }

  const ontology = { roots: roots.slice(0, 24), byId, _cachedAt: Date.now() };
  if (sliceCache && ontology.roots.length) {
    await sliceCache.put(cacheKey, ontology, { l1TtlSec: 2592000, kvTtlSec: 2592000 });
  }
  return ontology;
}

/**
 * Lazy-loads direct Wikidata `P279` subclasses of ANY QID, ordered by their own subclass count.
 * Cached 7d in L1 + 30d in KV (`home:subclasses:v1:<qid>:<offset>:<limit>`), refreshed on `?refresh=1`.
 */
export async function fetchDirectSubclasses({
  sparql,
  qid,
  offset = 0,
  limit = 30,
  sliceCache = null,
  forceRefresh = false,
} = {}) {
  const cleanQid = String(qid || '').trim();
  if (!/^Q\d+$/.test(cleanQid) || !sparql?.select) {
    return { qid: cleanQid, items: [], nextOffset: 0, hasMore: false };
  }
  const off = Math.max(0, Number(offset) || 0);
  const cap = Math.max(10, Math.min(100, Number(limit) || 30));
  const cacheKey = `home:subclasses:v1:${cleanQid}:${off}:${cap}`;
  if (sliceCache && !forceRefresh) {
    const { value, tier } = await sliceCache.get(cacheKey, { l1TtlSec: 604800 });
    if (value && Array.isArray(value.items)) return { ...value, _cacheTier: tier };
  }

  const query = `
SELECT ?sub (SAMPLE(?lbl) AS ?label) (COUNT(DISTINCT ?kid) AS ?kidCnt) WHERE {
  ?sub wdt:P279 wd:${cleanQid} .
  ?sub rdfs:label ?lbl . FILTER(LANG(?lbl) = "en")
  OPTIONAL { ?kid wdt:P279 ?sub . }
}
GROUP BY ?sub
ORDER BY DESC(?kidCnt) ASC(?label)
OFFSET ${off}
LIMIT ${cap + 1}`;

  const { bindings } = await sparql.select(query);
  const rows = (bindings || []).slice(0, cap);
  const hasMore = (bindings || []).length > cap;
  const items = rows
    .map(b => ({
      id: b.sub?.value?.split('/').pop() || '',
      label: b.label?.value || '',
      kidCount: Number(b.kidCnt?.value) || 0,
    }))
    .filter(x => /^Q\d+$/.test(x.id) && x.label);

  const result = { qid: cleanQid, items, nextOffset: off + items.length, hasMore, _cachedAt: Date.now() };
  if (sliceCache) {
    await sliceCache.put(cacheKey, result, { l1TtlSec: 604800, kvTtlSec: 2592000 });
  }
  return { ...result, _cacheTier: 'MISS' };
}

/**
 * Axis-aware Wikidata class/genre search (`wbsearchentities` + fast QLever verification).
 * Floats real creative-work subclasses (axis='type') or P136 genres (axis='genre') to the top
 * and returns `kidCount` so picked items can immediately be drilled into!
 */
export async function searchOntologyClasses({
  sparql,
  fetchJson,
  query,
  axis = 'type',
  limit = 15,
} = {}) {
  const q = String(query || '').trim();
  if (q.length < 2 || !fetchJson) return [];
  const cap = Math.max(5, Math.min(25, Number(limit) || 15));
  const isRawQid = /^Q\d+$/i.test(q);
  const fetchLimit = isRawQid ? 5 : Math.min(50, Math.max(30, cap * 2));
  const url = `https://www.wikidata.org/w/api.php?action=wbsearchentities&language=en&limit=${fetchLimit}&format=json&origin=*&search=${encodeURIComponent(q)}`;
  const d = await fetchJson(url, 6000);
  const hits = (d?.search || []).map(h => ({
    id: h.id,
    label: h.label || h.id,
    description: h.description || '',
    inAxis: false,
    kidCount: 0,
  })).filter(h => /^Q\d+$/.test(h.id));
  if (!hits.length || !sparql?.select) return hits.slice(0, cap);

  const vals = hits.map(h => `wd:${h.id}`).join(' ');
  const byId = Object.fromEntries(hits.map(h => [h.id, h]));
  let verified = false;
  try {
    const checkQ = axis === 'genre'
      ? `SELECT ?x (COUNT(DISTINCT ?kid) AS ?kcnt) (SAMPLE(?okRaw) AS ?ok) WHERE {
  VALUES ?x { ${vals} }
  BIND(EXISTS { ?it wdt:P136 ?x } AS ?okRaw)
  OPTIONAL { ?kid wdt:P279 ?x . }
} GROUP BY ?x`
      : `SELECT ?x (COUNT(DISTINCT ?kid) AS ?kcnt) (SAMPLE(?okRaw) AS ?ok) WHERE {
  VALUES ?x { ${vals} }
  BIND(EXISTS { ?x wdt:P279* wd:Q17537576 } AS ?okRaw)
  OPTIONAL { ?kid wdt:P279 ?x . }
} GROUP BY ?x`;
    const { bindings } = await sparql.select(checkQ);
    for (const b of (bindings || [])) {
      const id = b.x?.value?.split('/').pop();
      if (!id || !byId[id]) continue;
      byId[id].kidCount = Number(b.kcnt?.value) || 0;
      byId[id].inAxis = b.ok?.value === 'true' || b.ok?.value === '1';
    }
    verified = true;
  } catch {}

  const filtered = (verified && !isRawQid)
    ? hits.filter(h => h.inAxis)
    : hits;
  return filtered
    .sort((a, b) => Number(b.inAxis) - Number(a.inAxis) || (b.kidCount - a.kidCount))
    .slice(0, cap);
}

const CACHED_CLAIM_PIDS = ['P18', 'P154', 'P345', 'P436', 'P577', 'P580', 'P648', 'P212', 'P1733', 'P2047', 'P1104', 'P1113', 'P2437', 'P4835', 'P8600', 'P4908', 'P179', 'P361'];

// Trim raw wbgetentities objects to only the upstream fields we read so KV stores pure raw inputs (~40KB vs 3MB)
// without baking derived URLs/paths/formatting into KV.
function compactEntitiesForCache(ents) {
  const out = {};
  for (const [qid, e] of Object.entries(ents || {})) {
    if (!e || e.missing !== undefined) continue;
    const labels = {};
    if (e.labels?.en) labels.en = e.labels.en;
    if (e.labels?.mul) labels.mul = e.labels.mul;
    if (!labels.en && !labels.mul && e.labels) {
      const firstKey = Object.keys(e.labels)[0];
      if (firstKey) labels[firstKey] = e.labels[firstKey];
    }
    const descriptions = {};
    if (e.descriptions?.en) descriptions.en = e.descriptions.en;
    if (e.descriptions?.mul) descriptions.mul = e.descriptions.mul;
    const claims = {};
    if (e.claims) {
      for (const pid of CACHED_CLAIM_PIDS) {
        if (e.claims[pid]) claims[pid] = e.claims[pid];
      }
    }
    const sitelinks = {};
    if (e.sitelinks) {
      for (const [k, sl] of Object.entries(e.sitelinks)) {
        if (k.endsWith('wiki') && sl?.title) sitelinks[k] = { title: sl.title };
      }
    }
    out[qid] = { id: qid, labels, descriptions, claims, sitelinks };
  }
  return out;
}

// Reconciles a warm cached Home rawSlice against the shared durable probe cache (`probeUrl`)
// within the per-request Cloudflare subrequest budget. Already-probed URLs cost 0 outbound requests;
// unverified deterministic URLs are probed up to budget, and any newly-discovered 404s immediately
// inherit parent art via the exact same resolveCoversBatch() path!
async function reconcileWarmCovers(rawSlice, items, { probeUrl, deadUrls, fetchJson, sliceCache, cacheKey, cachePutOpts } = {}) {
  if (!probeUrl || !Array.isArray(items) || !items.length) return false;
  const isDeterministicHost = (u) => Boolean(u) && !/\.wikimedia\.org\/|wikipedia\.org\//i.test(u);
  const toCheck = items.filter(it => it?.qid && isDeterministicHost(it.thumbUrl));

  const failedQids = new Set();
  if (toCheck.length) {
    await Promise.all(toCheck.map(async (it) => {
      const ok = await probeUrl(it.thumbUrl);
      if (!ok) failedQids.add(it.qid);
    }));
  }

  // Also check any currently-blank items (e.g. primary was already in deadUrls before inheritedCovers
  // was populated) that have parent claims (P4908/P179/P361) and haven't been inheritance-checked yet!
  const needInherit = {};
  const hasParentClaim = (e) => Boolean(e?.claims?.P4908?.length || e?.claims?.P179?.length || e?.claims?.P361?.length);
  for (const it of items) {
    const qid = it?.qid;
    if (!qid) continue;
    const e = rawSlice.ents?.[qid];
    if (!e) continue;
    if (failedQids.has(qid) && !rawSlice.inheritedCovers?.[qid]?.url) {
      needInherit[qid] = e;
    } else if (!it.thumbUrl && !rawSlice.inheritedCovers?.[qid]?.url && !rawSlice.inheritedChecked?.[qid] && hasParentClaim(e)) {
      needInherit[qid] = e;
    }
  }

  if (!failedQids.size && !Object.keys(needInherit).length) return false;

  if (Object.keys(needInherit).length && fetchJson) {
    const extra = await resolveCoversBatch(needInherit, { fetchJson, size: 'small', thumbWidth: 320, deadUrls, probeUrl }).catch(() => ({}));
    let mutated = false;
    if (!rawSlice.inheritedCovers) rawSlice.inheritedCovers = {};
    if (!rawSlice.altWikiThumbs) rawSlice.altWikiThumbs = {};
    if (!rawSlice.inheritedChecked) rawSlice.inheritedChecked = {};
    for (const qid of Object.keys(needInherit)) {
      const cov = extra[qid];
      if (cov?.inherited && cov?.url) {
        rawSlice.inheritedCovers[qid] = {
          url: cov.url,
          ...(cov.fallbackUrl ? { fallbackUrl: cov.fallbackUrl } : {}),
          ...(cov.viaQid ? { viaQid: cov.viaQid } : {}),
        };
        mutated = true;
      } else if (cov?.url && String(cov.source || '').endsWith('wiki')) {
        rawSlice.altWikiThumbs[qid] = cov.url;
        mutated = true;
      } else {
        rawSlice.inheritedChecked[qid] = 1;
        mutated = true;
      }
    }
    if (mutated && sliceCache?.put && cacheKey && cachePutOpts) {
      const saveP = sliceCache.put(cacheKey, rawSlice, cachePutOpts).catch(() => {});
      if (sliceCache.waitUntil) sliceCache.waitUntil(saveP);
      else await saveP;
    }
  }
  return true;
}

export async function fetchRecentlyReleased({
  sparql,
  fetchJson,
  period = 'feed',
  val = '',
  offset = 0,
  limit = 50,
  classQids = [],
  genreQids = [],
  sliceCache = null,
  forceRefresh = false,
  deadUrls = null,
  probeUrl = null,
} = {}) {
  const win = resolveCalendarWindow(period, val);
  if (!sparql?.select) return { items: [], window: win, nextOffset: 0, hasMore: false, classQids: [], genreQids: [] };

  const cap = Math.max(8, Math.min(250, Number(limit) || 50));
  const off = Math.max(0, Number(offset) || 0);
  const cleanClasses = Array.from(new Set((classQids || []).map(q => String(q).trim()).filter(q => /^Q\d+$/.test(q)))).sort();
  const cleanGenres = Array.from(new Set((genreQids || []).map(q => String(q).trim()).filter(q => /^Q\d+$/.test(q)))).sort();
  const isCustomFilter = cleanClasses.length > 0 || cleanGenres.length > 0 || off > 0 || cap !== 50 || win.period !== 'feed';
  const keySuffix = `${cleanClasses.length ? `:c=${cleanClasses.join(',')}` : ''}${cleanGenres.length ? `:g=${cleanGenres.join(',')}` : ''}`;
  const cacheKey = `home:rel:raw:v4:${win.period}:${win.val || 'feed'}:${off}:${cap}${keySuffix}`;

  const deriveReleased = (raw) => {
    const ents = raw.ents || {};
    const wikiThumbs = raw.wikiThumbs || {};
    const views30dMap = raw.views30d || {};
    const altWikiThumbs = raw.altWikiThumbs || {};
    const inheritedCovers = raw.inheritedCovers || {};
    const items = (raw.list || []).map(x => {
      const e = ents[x.qid] || {};
      const label = pickAnyLabel(e.labels, x.enTitle || x.qid);
      const description = pickAnyLabel(e.descriptions, '');
      const year = extractEntityYear(e) || (x.date ? x.date.slice(0, 4) : '');
      const slug = buildEntitySlug(label, year);
      const path = formatEntityPath(x.qid, { slug });
      const views30d = views30dMap[x.enTitle] || 0;
      let cov = pickCoverFromSources({ entity: e, wiki: wikiThumbs[x.enTitle] || altWikiThumbs[x.qid] || '', thumbWidth: 320, size: 'small', deadUrls });
      const inh = inheritedCovers[x.qid];
      if (inh?.url) {
        const inhUrl = (deadUrls && deadUrls.has(inh.url)) ? (inh.fallbackUrl && !deadUrls.has(inh.fallbackUrl) ? inh.fallbackUrl : '') : inh.url;
        const inhFb = (inh.fallbackUrl && inh.fallbackUrl !== inhUrl && !(deadUrls && deadUrls.has(inh.fallbackUrl))) ? inh.fallbackUrl : '';
        if (!cov.url && inhUrl) cov = { url: inhUrl, fallbackUrl: inhFb };
        else if (cov.url && !cov.fallbackUrl && inhUrl && inhUrl !== cov.url) cov = { ...cov, fallbackUrl: inhUrl };
      }
      return {
        qid: x.qid,
        label,
        description,
        path,
        date: x.date,
        type: x.type || '',
        extent: extractExtentText(e),
        genres: x.genres,
        thumbUrl: cov.url,
        fallbackThumbUrl: cov.fallbackUrl,
        views30d,
      };
    });
    return {
      items,
      window: raw.window || win,
      nextOffset: off + items.length,
      hasMore: Boolean(raw.hasMore),
      classQids: raw.classQids || cleanClasses,
      genreQids: raw.genreQids || cleanGenres,
      _cachedAt: raw._cachedAt || Date.now(),
    };
  };

  const computeLive = async () => {
    const fromIso = `${win.startIso}T00:00:00Z`;
    const toIso = `${win.endIso}T23:59:59Z`;
    const endYear = Number(win.endIso.slice(0, 4)) || new Date().getUTCFullYear();

    const classClause = cleanClasses.length
      ? `VALUES ?rootCls { ${cleanClasses.map(q => `wd:${q}`).join(' ')} }
      ?p31 wdt:P279* ?rootCls .
      ?item wdt:P31 ?p31 .`
      : (cleanGenres.length
          ? ''
          : `?item wdt:P31 ?p31 .
      ?p31 wdt:P279* wd:Q17537576 .
      FILTER(?p31 NOT IN (wd:Q13442814, wd:Q13406463, wd:Q4167410, wd:Q4167836))`);

    const genreClause = cleanGenres.length
      ? `VALUES ?rootGenre { ${cleanGenres.map(q => `wd:${q}`).join(' ')} }
      ?gFilter wdt:P279* ?rootGenre .
      ?item wdt:P136 ?gFilter .`
      : '';

    const buildQuery = (dateFilter) => `
PREFIX schema: <http://schema.org/>
SELECT ?item ?maxDate (SAMPLE(?p31Label) AS ?typeLabel) (SAMPLE(?article) AS ?enArticle) (GROUP_CONCAT(DISTINCT ?gLabel; SEPARATOR="||") AS ?genreStr) WHERE {
  {
    SELECT ?item (MAX(?date) AS ?maxDate) WHERE {
      ${genreClause}
      ${classClause}
      ?item wdt:P577 ?date .
      ${dateFilter}
      ?article schema:about ?item ; schema:isPartOf <https://en.wikipedia.org/> .
    }
    GROUP BY ?item
    ORDER BY DESC(?maxDate) DESC(?item)
    OFFSET ${off}
    LIMIT ${cap + 1}
  }
  ?article schema:about ?item ; schema:isPartOf <https://en.wikipedia.org/> .
  OPTIONAL { ?item wdt:P31 ?p31 . ?p31 rdfs:label ?p31Label . FILTER(LANG(?p31Label) = "en") }
  OPTIONAL { ?item wdt:P136 ?g . ?g rdfs:label ?gLabel . FILTER(LANG(?gLabel) = "en") }
}
GROUP BY ?item ?maxDate
ORDER BY DESC(?maxDate) DESC(?item)`;

    let bindings = [];
    if (win.period === 'feed') {
      // Progressive date-floor widening: 2y -> 10y -> 40y -> unbounded.
      // Keeps broad P279* queries (e.g. science fiction) fast (~100ms–3s) while ensuring
      // sparser genres (e.g. disaster film) still fill a full page without timing out on all-of-history!
      const floors = [
        `${endYear - 1}-01-01T00:00:00Z`,
        `${endYear - 10}-01-01T00:00:00Z`,
        `${endYear - 40}-01-01T00:00:00Z`,
        '',
      ];
      for (let i = 0; i < floors.length; i++) {
        const fl = floors[i];
        const df = fl
          ? `FILTER(?date >= "${fl}"^^xsd:dateTime && ?date <= "${toIso}"^^xsd:dateTime)`
          : `FILTER(?date <= "${toIso}"^^xsd:dateTime)`;
        try {
          const r = await sparql.select(buildQuery(df));
          const b = r.bindings || [];
          if (b.length > bindings.length) bindings = b;
          if (bindings.length >= cap) break;
        } catch (err) {
          if (i === 0 && bindings.length === 0) throw err;
          break;
        }
      }
    } else {
      const dateFilter = `FILTER(?date >= "${fromIso}"^^xsd:dateTime && ?date <= "${toIso}"^^xsd:dateTime)`;
      const res = await sparql.select(buildQuery(dateFilter));
      bindings = res.bindings || [];
    }
    const rows = (bindings || []).slice(0, cap);
    const hasMore = (bindings || []).length > cap;
    const list = rows
      .map(b => {
        const artUrl = b.enArticle?.value || '';
        const rawTitle = artUrl.includes('/wiki/') ? artUrl.split('/wiki/')[1] : '';
        let enTitle = '';
        try { enTitle = decodeURIComponent(rawTitle).replace(/_/g, ' '); } catch { enTitle = rawTitle.replace(/_/g, ' '); }
        const genres = (b.genreStr?.value || '').split('||').map(s => s.trim()).filter(Boolean).slice(0, 3);
        return {
          qid: b.item?.value?.split('/').pop() || '',
          date: (b.maxDate?.value || '').slice(0, 10),
          type: b.typeLabel?.value || '',
          enTitle,
          genres,
        };
      })
      .filter(x => /^Q\d+$/.test(x.qid));

    const enTitles = list.map(x => x.enTitle).filter(Boolean);
    const [ents, wikiMeta] = await Promise.all([
      fetchEntitiesBatch(list.map(x => x.qid), 'labels|descriptions|claims|sitelinks', fetchJson),
      fetchWikiMetaBatch(enTitles, fetchJson, { includeViews: true }),
    ]);
    const thumbs = wikiMeta.thumbs || {};
    const views30dMap = wikiMeta.views30d || {};
    // Fetch alternate *wiki thumbnails ONLY for items lacking an enwiki thumbnail (stored as raw upstream input).
    const missingEnts = {};
    for (const x of list) {
      if (!thumbs[x.enTitle] && ents[x.qid]) missingEnts[x.qid] = ents[x.qid];
    }
    const extraCovers = Object.keys(missingEnts).length
      ? await resolveCoversBatch(missingEnts, { fetchJson, size: 'small', thumbWidth: 320, deadUrls, probeUrl }).catch(() => ({}))
      : {};
    const altWikiThumbs = {};
    const inheritedCovers = {};
    for (const [qid, cov] of Object.entries(extraCovers)) {
      const inhSrc = cov?.inherited ? cov : cov?.inheritedCover;
      if (inhSrc?.url) {
        inheritedCovers[qid] = {
          url: inhSrc.url,
          ...(inhSrc.fallbackUrl ? { fallbackUrl: inhSrc.fallbackUrl } : {}),
          ...(inhSrc.viaQid ? { viaQid: inhSrc.viaQid } : {}),
        };
      }
      if (cov?.inherited) continue;
      const wikiUrl = String(cov?.source || '').endsWith('wiki')
        ? cov.url
        : (String(cov?.fallbackSource || '').endsWith('wiki') ? cov.fallbackUrl : '');
      if (wikiUrl) altWikiThumbs[qid] = wikiUrl;
    }

    const rawSlice = {
      list,
      hasMore,
      ents: compactEntitiesForCache(ents),
      wikiThumbs: thumbs,
      views30d: views30dMap,
      altWikiThumbs,
      inheritedCovers,
      window: win,
      classQids: cleanClasses,
      genreQids: cleanGenres,
      _cachedAt: Date.now(),
    };
    if (sliceCache && list.length > 0) {
      // Strict KV discipline: only default unfiltered Home slice writes to durable KV;
      // stores ONLY raw upstream inputs so code/UI/cover-priority changes never invalidate KV!
      await sliceCache.put(cacheKey, rawSlice, {
        l1TtlSec: win.isCurrent ? 1800 : 86400,
        kvTtlSec: isCustomFilter ? 0 : 7 * 86400,
        l1Only: isCustomFilter,
      });
    }
    return deriveReleased(rawSlice);
  };

  if (sliceCache && !forceRefresh) {
    const { value, tier } = await sliceCache.get(cacheKey, { l1TtlSec: win.isCurrent ? 1800 : 86400 });
    if (value && Array.isArray(value.list)) {
      const ageMs = value._cachedAt ? Date.now() - value._cachedAt : Infinity;
      const staleAfter = win.isCurrent ? 15 * 60_000 : 6 * 3600_000;
      if (ageMs > staleAfter && sliceCache.waitUntil) {
        sliceCache.waitUntil(computeLive().catch(() => {}));
      }
      let derived = deriveReleased(value);
      const changed = await reconcileWarmCovers(value, derived.items, {
        probeUrl,
        deadUrls,
        fetchJson,
        sliceCache,
        cacheKey,
        cachePutOpts: {
          l1TtlSec: win.isCurrent ? 1800 : 86400,
          kvTtlSec: isCustomFilter ? 0 : 7 * 86400,
          l1Only: isCustomFilter,
        },
      });
      if (changed) derived = deriveReleased(value);
      return { ...derived, _cacheTier: tier };
    }
  }

  const live = await computeLive();
  return { ...live, _cacheTier: 'MISS' };
}

async function fetchTopArticlesForPeriod(win, fetchJson) {
  const base = 'https://wikimedia.org/api/rest_v1/metrics/pageviews/top/en.wikipedia/all-access';
  const WIKI_NS_RE = /^(?:Special|Wikipedia|Portal|File|Image|Help|Category|Template|Talk|User|Module|Draft|MediaWiki|TimedText|Book|Gadget|Gadget_definition|Topic|Project)(?:_talk)?:/i;
  const cleanFilter = (arr) => (arr || []).filter(a => a?.article && !WIKI_NS_RE.test(a.article) && a.article !== 'Main_Page' && a.article !== '-');

  if (win.period === 'day') {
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

  if (win.period === 'week') {
    const startDt = new Date(`${win.startIso}T12:00:00Z`);
    const endDt = new Date(`${win.endIso}T12:00:00Z`);
    const dayPaths = [];
    for (let t = startDt.getTime(); t <= endDt.getTime() && dayPaths.length < 7; t += 86400_000) {
      const iso = new Date(t).toISOString().slice(0, 10);
      const [y, m, d] = iso.split('-');
      dayPaths.push(`${y}/${m}/${d}`);
    }
    const results = await Promise.all(
      dayPaths.map(dp => fetchJson(`${base}/${dp}`, 8000).catch(() => null))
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
    return {
      articles,
      window: win.isCurrent ? { ...win, label: `${win.label} (to date)` } : win,
    };
  }

  if (win.period === 'month') {
    const [y, m] = win.val.split('-');
    // For completed months, Wikimedia's single all-days endpoint is instant!
    if (!win.isCurrent) {
      try {
        const data = await fetchJson(`${base}/${y}/${m}/all-days`, 8000);
        return { articles: cleanFilter(data?.items?.[0]?.articles), window: win };
      } catch {
        return { articles: [], window: win };
      }
    }
    // Current incomplete month: sample up to 5 evenly-spaced days from day 1..endIso in parallel!
    const lastDay = Math.max(1, Number(win.endIso.slice(8, 10)) || 1);
    const days = [];
    if (lastDay <= 5) {
      for (let d = 1; d <= lastDay; d++) days.push(d);
    } else {
      for (let i = 0; i < 5; i++) {
        const d = Math.max(1, Math.min(lastDay, Math.round(1 + (i * (lastDay - 1)) / 4)));
        if (!days.includes(d)) days.push(d);
      }
    }
    const results = await Promise.all(
      days.map(d => fetchJson(`${base}/${y}/${m}/${String(d).padStart(2, '0')}`, 8000).catch(() => null))
    );
    const totals = new Map();
    for (const data of results) {
      for (const a of cleanFilter(data?.items?.[0]?.articles)) {
        totals.set(a.article, (totals.get(a.article) || 0) + (Number(a.views) || 0));
      }
    }
    const scale = lastDay / Math.max(1, results.filter(Boolean).length);
    const articles = Array.from(totals.entries())
      .map(([article, views]) => ({ article, views: Math.round(views * scale) }))
      .sort((a, b) => b.views - a.views)
      .slice(0, 1000);
    return {
      articles,
      window: { ...win, label: `${win.label} (to date)` },
    };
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

export function shortPeriodLabel(win) {
  if (!win) return '';
  const curY = String(new Date().getUTCFullYear());
  if (win.period === 'month' && /^\d{4}-\d{2}$/.test(win.val || '')) {
    const [y, m] = win.val.split('-');
    const mon = MONTHS_SHORT[Number(m) - 1] || m;
    return y === curY ? mon : `${mon} ${y}`;
  }
  if (win.period === 'quarter') {
    return (win.label || win.val || '').replace(` ${curY}`, '');
  }
  if (win.period === 'day' || win.period === 'week') {
    return (win.label || win.val || '').replace(`, ${curY}`, '');
  }
  return win.label || win.val || '';
}

export async function fetchWikipediaTrending({
  sparql,
  fetchJson,
  period = 'month',
  val = '',
  limit = 12,
  offset = 0,
  excludeQids = null,
  sliceCache = null,
  forceRefresh = false,
  deadUrls = null,
  probeUrl = null,
} = {}) {
  const cap = Math.max(8, Math.min(100, Number(limit) || 12));
  const off = Math.max(0, Number(offset) || 0);
  const excl = excludeQids instanceof Set ? excludeQids : new Set();
  const yesterdayIso = new Date(Date.now() - 86400_000).toISOString().slice(0, 10);
  const p = (period === 'day' || period === 'week' || period === 'month' || period === 'quarter' || period === 'year') ? period : 'month';
  const initWin = resolveCalendarWindow(p, val, { minDate: '2015-07-01', maxDate: yesterdayIso, completedMonthOnly: p === 'quarter' || p === 'year' });

  // Cache the raw unfiltered upstream slice per (period, val, poolCap) — immutable past periods live forever in KV!
  const poolCap = Math.max(cap, excl.size > 0 ? Math.min(60, cap + 16) : cap);
  const cacheKey = `home:trend:raw:v4:${initWin.period}:${initWin.val}:${poolCap}`;

  const deriveTrending = (raw) => {
    const ents = raw.ents || {};
    const altWikiThumbs = raw.altWikiThumbs || {};
    const inheritedCovers = raw.inheritedCovers || {};
    const hydrateList = (arr) => (arr || []).map((item) => {
      const e = ents[item.qid] || {};
      let cov = pickCoverFromSources({ entity: e, wiki: item.enWikiThumb || item.thumbUrl || altWikiThumbs[item.qid] || '', thumbWidth: 320, size: 'small', deadUrls });
      const inh = inheritedCovers[item.qid];
      if (inh?.url) {
        const inhUrl = (deadUrls && deadUrls.has(inh.url)) ? (inh.fallbackUrl && !deadUrls.has(inh.fallbackUrl) ? inh.fallbackUrl : '') : inh.url;
        const inhFb = (inh.fallbackUrl && inh.fallbackUrl !== inhUrl && !(deadUrls && deadUrls.has(inh.fallbackUrl))) ? inh.fallbackUrl : '';
        if (!cov.url && inhUrl) cov = { url: inhUrl, fallbackUrl: inhFb };
        else if (cov.url && !cov.fallbackUrl && inhUrl && inhUrl !== cov.url) cov = { ...cov, fallbackUrl: inhUrl };
      }
      return {
        ...item,
        description: pickAnyLabel(e.descriptions, item.description || ''),
        extent: extractExtentText(e),
        releaseDate: extractReleaseIso(e),
        thumbUrl: cov.url,
        fallbackThumbUrl: cov.fallbackUrl,
      };
    });
    return {
      ...raw,
      creative: hydrateList(raw.creative),
      all: hydrateList(raw.all),
    };
  };

  const applyExclude = (rawBlock) => {
    if (!excl.size) {
      return {
        ...rawBlock,
        creative: (rawBlock.creative || []).slice(0, cap),
        all: (rawBlock.all || []).slice(0, cap),
        carryover: {},
        limit: cap,
      };
    }
    const carryover = {};
    const filterList = (list) => {
      const out = [];
      for (const item of (list || [])) {
        if (excl.has(item.qid)) {
          if (!carryover[item.qid]) carryover[item.qid] = item.views || 0;
          continue;
        }
        if (out.length < cap) out.push({ ...item, cumViews: item.views || 0, sinceLabel: '' });
      }
      return out;
    };
    return {
      ...rawBlock,
      creative: filterList(rawBlock.creative),
      all: filterList(rawBlock.all),
      carryover,
      limit: cap,
    };
  };

  const computeLive = async () => {
    const { articles: filtered, window: win } = await fetchTopArticlesForPeriod(initWin, fetchJson);
    if (!filtered.length) {
      return { window: win, date: win.val, creative: [], all: [], carryover: {}, sinceLabel: shortPeriodLabel(win), limit: poolCap, scanSpan: 0, totalPool: 0, scannedTo: 0, hasMore: false, nextOffset: 0, _cachedAt: Date.now() };
    }

    const scanSpan = Math.min(350, Math.max(96, poolCap * 4));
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
    const genresByQid = new Map();
    const excluded = new Set();

    if (sparql?.select && allQids.length) {
      try {
        const vals = allQids.map(q => `wd:${q}`).join(' ');
        const query = `
SELECT DISTINCT ?item ?p31Label ?gLabel ?isExcl WHERE {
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
  OPTIONAL {
    ?item wdt:P136 ?g .
    ?g rdfs:label ?gLabel . FILTER(LANG(?gLabel) = "en")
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
          const gl = b.gLabel?.value || '';
          if (gl) {
            if (!genresByQid.has(q)) genresByQid.set(q, []);
            const arr = genresByQid.get(q);
            if (arr.length < 3 && !arr.includes(gl)) arr.push(gl);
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
        cumViews: a.views,
        sinceLabel: '',
        type: (cwTypes.get(qid) || [])[0] || '',
        extent: '',
        genres: genresByQid.get(qid) || [],
        thumbUrl: thumbByArticle[a.article] || '',
      };
      if (!seenA.has(qid) && all.length < poolCap) {
        seenA.add(qid);
        all.push(item);
      }
      if (cwTypes.has(qid) && !seenC.has(qid) && creative.length < poolCap) {
        seenC.add(qid);
        creative.push({ ...item });
      }
      if (all.length >= poolCap && creative.length >= poolCap) break;
    }

    const visibleQids = Array.from(new Set([...creative.map(x => x.qid), ...all.map(x => x.qid)]));
    const ents = await fetchEntitiesBatch(visibleQids, 'descriptions|claims|sitelinks', fetchJson);
    const missingTrendEnts = {};
    for (const list of [creative, all]) {
      for (const item of list) {
        item.enWikiThumb = item.thumbUrl || '';
        if (!item.enWikiThumb && ents[item.qid]) missingTrendEnts[item.qid] = ents[item.qid];
      }
    }
    const extraTrendCovers = Object.keys(missingTrendEnts).length
      ? await resolveCoversBatch(missingTrendEnts, { fetchJson, size: 'small', thumbWidth: 320, deadUrls, probeUrl }).catch(() => ({}))
      : {};
    const altWikiThumbs = {};
    const inheritedCovers = {};
    for (const [qid, cov] of Object.entries(extraTrendCovers)) {
      const inhSrc = cov?.inherited ? cov : cov?.inheritedCover;
      if (inhSrc?.url) {
        inheritedCovers[qid] = {
          url: inhSrc.url,
          ...(inhSrc.fallbackUrl ? { fallbackUrl: inhSrc.fallbackUrl } : {}),
          ...(inhSrc.viaQid ? { viaQid: inhSrc.viaQid } : {}),
        };
      }
      if (cov?.inherited) continue;
      const wikiUrl = String(cov?.source || '').endsWith('wiki')
        ? cov.url
        : (String(cov?.fallbackSource || '').endsWith('wiki') ? cov.fallbackUrl : '');
      if (wikiUrl) altWikiThumbs[qid] = wikiUrl;
    }

    const rawSlice = {
      window: win,
      date: win.val,
      creative,
      all,
      ents: compactEntitiesForCache(ents),
      altWikiThumbs,
      inheritedCovers,
      sinceLabel: shortPeriodLabel(win),
      limit: poolCap,
      scanSpan,
      totalPool: filtered.length,
      scannedTo,
      hasMore,
      nextOffset: scannedTo,
      _cachedAt: Date.now(),
    };
    if (sliceCache && off === 0 && (creative.length > 0 || all.length > 0)) {
      // Past completed periods are 100% immutable -> cache forever in KV (raw inputs only)!
      const kvTtlSec = win.isCurrent ? 7 * 86400 : null;
      const l1TtlSec = win.isCurrent ? 1800 : 2592000;
      await sliceCache.put(cacheKey, rawSlice, { l1TtlSec, kvTtlSec });
    }
    return deriveTrending(rawSlice);
  };

  if (sliceCache && off === 0 && !(forceRefresh && initWin.isCurrent)) {
    const { value, tier } = await sliceCache.get(cacheKey, { l1TtlSec: initWin.isCurrent ? 1800 : 2592000 });
    if (value && (Array.isArray(value.creative) || Array.isArray(value.all))) {
      // Only background-revalidate current incomplete periods; past periods are immutable!
      if (initWin.isCurrent && sliceCache.waitUntil) {
        const ageMs = value._cachedAt ? Date.now() - value._cachedAt : Infinity;
        if (ageMs > 15 * 60_000) sliceCache.waitUntil(computeLive().catch(() => {}));
      }
      let derived = deriveTrending(value);
      const changed = await reconcileWarmCovers(value, [...(derived.creative || []), ...(derived.all || [])], {
        probeUrl,
        deadUrls,
        fetchJson,
        sliceCache,
        cacheKey,
        cachePutOpts: {
          l1TtlSec: initWin.isCurrent ? 1800 : 2592000,
          kvTtlSec: initWin.isCurrent ? 7 * 86400 : null,
        },
      });
      if (changed) derived = deriveTrending(value);
      return { ...applyExclude(derived), _cacheTier: tier };
    }
  }

  const liveRaw = await computeLive();
  return { ...applyExclude(liveRaw), _cacheTier: 'MISS' };
}

/**
 * Fetches a vertical timeline of consecutive Wikipedia Trending period blocks
 * (default: current month-to-date + previous completed month in parallel!),
 * deduplicating older blocks against newer ones and rolling cumulative views
 * ("1.4M views (6M since Nov)") onto the newer card!
 */
export async function fetchWikipediaTrendingTimeline({
  sparql,
  fetchJson,
  period = 'month',
  val = '',
  limit = 12,
  count = 2,
  excludeQids = null,
  sliceCache = null,
  forceRefresh = false,
  deadUrls = null,
  probeUrl = null,
} = {}) {
  const yesterdayIso = new Date(Date.now() - 86400_000).toISOString().slice(0, 10);
  const p = (period === 'day' || period === 'week' || period === 'month' || period === 'quarter' || period === 'year') ? period : 'month';
  const wins = [];
  let curVal = val;
  for (let i = 0; i < Math.max(1, Math.min(4, count)); i++) {
    const w = resolveCalendarWindow(p, curVal, { minDate: '2015-07-01', maxDate: yesterdayIso, completedMonthOnly: p === 'quarter' || p === 'year' });
    wins.push(w);
    if (!w.prevVal) break;
    curVal = w.prevVal;
  }
  const blocks = await Promise.all(
    wins.map((w, idx) => fetchWikipediaTrending({
      sparql,
      fetchJson,
      period: p,
      val: w.val,
      limit: idx === 0 ? limit : limit + 12, // overfetch older blocks so dedup still fills a full `limit`
      excludeQids: idx === 0 ? excludeQids : null,
      sliceCache,
      forceRefresh,
      deadUrls,
      probeUrl,
    }).catch(() => ({
      window: w,
      date: w.val,
      creative: [],
      all: [],
      carryover: {},
      sinceLabel: shortPeriodLabel(w),
      limit,
      scanSpan: 0,
      totalPool: 0,
      scannedTo: 0,
      hasMore: false,
      nextOffset: 0,
    })))
  );

  // Deduplicate older blocks against newer blocks & roll cumulative views onto the first occurrence!
  const dedupList = (key) => {
    const seen = new Map(); // qid -> item in newer block
    for (const b of blocks) {
      const lbl = shortPeriodLabel(b.window);
      const kept = [];
      for (const item of (b[key] || [])) {
        if (seen.has(item.qid)) {
          const prev = seen.get(item.qid);
          prev.cumViews = (prev.cumViews || prev.views || 0) + (item.views || 0);
          prev.prevViews = (prev.prevViews || 0) + (item.views || 0);
          prev.sinceLabel = lbl;
          continue;
        }
        if (kept.length < limit) {
          item.cumViews = item.cumViews || item.views || 0;
          seen.set(item.qid, item);
          kept.push(item);
        }
      }
      b[key] = kept;
    }
  };
  if (blocks.length > 1) {
    dedupList('creative');
    dedupList('all');
  }

  const nonEmpty = blocks.filter(b => b.creative.length || b.all.length);
  const finalBlocks = nonEmpty.length ? nonEmpty : blocks.slice(0, 1);
  const lastWin = finalBlocks[finalBlocks.length - 1]?.window;
  const nextVal = lastWin?.prevVal || '';
  const nextLabel = nextVal
    ? resolveCalendarWindow(p, nextVal, { minDate: '2015-07-01', maxDate: yesterdayIso, completedMonthOnly: p === 'quarter' || p === 'year' }).label
    : '';
  return {
    period: p,
    limit,
    blocks: finalBlocks,
    carryover: finalBlocks[0]?.carryover || {},
    sinceLabel: finalBlocks[0]?.sinceLabel || shortPeriodLabel(finalBlocks[0]?.window),
    nextVal,
    nextLabel,
    // Backwards-compatible summary fields for callers/tests
    window: finalBlocks[0]?.window || wins[0],
    creative: finalBlocks.flatMap(b => b.creative),
    all: finalBlocks.flatMap(b => b.all),
  };
}

export async function fetchNewlyAdded({ sparql, fetchJson, beforeTs = '', limit = 12, sliceCache = null, forceRefresh = false } = {}) {
  const cap = Math.max(6, Math.min(30, Number(limit) || 12));
  const cacheKey = `home:new:v4:latest:${cap}`;

  const computeLive = async () => {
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
    const batchCovers = await resolveCoversBatch(ents, { fetchJson, size: 'small', thumbWidth: 320 }).catch(() => ({}));

    const buildItem = (qid) => {
      const e = ents[qid];
      if (!e || e.missing !== undefined) return null;
      const label = pickAnyLabel(e.labels, '');
      if (!label) return null;
      const description = pickAnyLabel(e.descriptions, '');
      const year = extractEntityYear(e);
      const cov = batchCovers[qid];
      return {
        qid,
        label,
        description,
        type: cwTypeByQid.get(qid) || '',
        extent: extractExtentText(e),
        genres: [],
        timestamp: tsByQid.get(qid) || '',
        thumbUrl: cov?.url || '',
        fallbackThumbUrl: cov?.fallbackUrl || '',
        path: formatEntityPath(qid, { slug: buildEntitySlug(label, year) }),
      };
    };

    const creative = cwQids.map(buildItem).filter(Boolean).slice(0, cap);
    const all = allCandidateQids.map(buildItem).filter(Boolean).slice(0, cap);
    await hydrateGenresOnItems([...creative, ...all], ents, fetchJson);

    const oldestTs = recentItems.length ? (recentItems[recentItems.length - 1].timestamp || '') : '';
    const result = { creative, all, nextBeforeTs: oldestTs, _cachedAt: Date.now() };
    if (sliceCache && !beforeTs && (creative.length > 0 || all.length > 0)) {
      await sliceCache.put(cacheKey, result, { l1TtlSec: 300, kvTtlSec: 3600 });
    }
    return result;
  };

  if (sliceCache && !beforeTs && !forceRefresh) {
    const { value, tier } = await sliceCache.get(cacheKey, { l1TtlSec: 300 });
    if (value && (Array.isArray(value.creative) || Array.isArray(value.all))) {
      const ageMs = value._cachedAt ? Date.now() - value._cachedAt : Infinity;
      if (ageMs > 2 * 60_000 && sliceCache.waitUntil) {
        sliceCache.waitUntil(computeLive().catch(() => {}));
      }
      return { ...value, _cacheTier: tier };
    }
  }

  const live = await computeLive();
  return { ...live, _cacheTier: 'MISS' };
}

export async function fetchHomeBundle({
  transport = null,
  sparql = null,
  trendingPeriod = 'month',
  trendingVal = '',
  trendingLimit = 12,
  relPeriod = 'feed',
  relVal = '',
  relLimit = 50,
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
    fetchWikipediaTrendingTimeline({ sparql, fetchJson, period: trendingPeriod, val: trendingVal, limit: trendingLimit, count: 2 }).catch(() => ({
      period: trendingPeriod,
      limit: trendingLimit,
      blocks: [],
      nextVal: '',
      nextLabel: '',
      window: resolveCalendarWindow(trendingPeriod, trendingVal, { minDate: '2015-07-01' }),
      creative: [],
      all: [],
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

export function renderHomeCardHtml(item, { badgeText = '', badgeSubText = '', scoreText = '', timeZone = 'UTC', hidden = false } = {}) {
  const metaBits = [item.type, item.extent].filter(Boolean).join(' · ');
  const genreLine = (item.genres || []).join(', ');
  const hue = typographicHue(item.type || item.qid);
  const typoCoverHtml = (isHidden) => `<div class="home-typo-cover" style="--typo-hue:${hue};${isHidden ? 'display:none;' : ''}">
        <span class="home-typo-type">${escHtml(item.type || item.qid)}</span>
        <span class="home-typo-title">${escHtml(item.label)}</span>
        ${item.description ? `<span class="home-typo-desc">${escHtml(item.description)}</span>` : ''}
      </div>`;
  const recDead = `(window.__ueueDeadImgs=window.__ueueDeadImgs||[]).push(this.currentSrc||this.src);`;
  const onErr = item.fallbackThumbUrl
    ? `${recDead}if(this.dataset.fb){this.src=this.dataset.fb;delete this.dataset.fb;}else{var p=this.previousElementSibling;this.remove();if(p)p.style.display='';}`
    : `${recDead}var p=this.previousElementSibling;this.remove();if(p)p.style.display='';`;
  const fbAttr = item.fallbackThumbUrl
    ? ` data-fb="${escHtml(item.fallbackThumbUrl)}" onerror="${onErr}"`
    : ` onerror="${onErr}"`;
  const posterInner = item.thumbUrl
    ? `${typoCoverHtml(true)}<img src="${escHtml(item.thumbUrl)}" alt="" loading="eager"${fbAttr}>`
    : typoCoverHtml(false);

  const viewAttrs = item.views
    ? ` data-qid="${escHtml(item.qid)}" data-base-views="${escHtml(String(item.views))}" data-base-views-text="${escHtml(item.viewsText || '')}" data-cum-views="${escHtml(String(item.cumViews || item.views))}" data-prev-views="${escHtml(String(item.prevViews || 0))}" data-release-date="${escHtml(item.releaseDate || '')}" data-base-badge="${escHtml(badgeText)}"`
    : (item.qid ? ` data-qid="${escHtml(item.qid)}"` : '');
  const badgeInner = (badgeText || badgeSubText)
    ? `${badgeText ? escHtml(badgeText) : ''}${scoreText ? ` <span class="home-card-score">· ${escHtml(scoreText)}</span>` : ''}${badgeSubText ? `<span class="home-card-badge-sub">${escHtml(badgeSubText)}</span>` : ''}`
    : '';

  return `<a class="home-card" href="${escHtml(item.path)}" data-item-type="${escHtml((item.type || '').toLowerCase())}"${viewAttrs}${hidden ? ' hidden' : ''} title="${escHtml(item.description || item.label)}">
    <div class="home-card-poster">${posterInner}${badgeInner ? `<span class="home-card-badge">${badgeInner}</span>` : ''}</div>
    <div class="home-card-body">
      <div class="home-card-title">${escHtml(item.label)}</div>
      ${metaBits ? `<div class="home-card-sub">${escHtml(metaBits)}</div>` : ''}
      ${genreLine ? `<div class="home-card-genres">${escHtml(genreLine)}</div>` : ''}
      ${item.description ? `<div class="home-card-list-desc">${escHtml(item.description)}</div>` : ''}
    </div>
    ${badgeInner ? `<span class="home-card-list-badge">${badgeInner}</span>` : ''}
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

function buildDynamicTypeFacetsHtml(items, sectionKey, { selectedTypes = null, noJs = false } = {}) {
  const counts = new Map();
  for (const item of (items || [])) {
    const t = String(item.type || '').trim().toLowerCase();
    if (!t) continue;
    counts.set(t, (counts.get(t) || 0) + 1);
  }
  const top = Array.from(counts.entries())
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 14);
  if (top.length < 2) return '';
  const hasFilter = selectedTypes instanceof Set && selectedTypes.size > 0;
  const paramName = sectionKey === 'released' ? 'relType' : 'trendType';
  // 0 checked = show all! Checking any box filters to just those checked types in 1 click.
  const checks = top.map(([t, c]) => {
    const isChecked = hasFilter && selectedTypes.has(t);
    return `<label class="home-facet-check"><input type="checkbox" name="${paramName}" value="${escHtml(t)}"${isChecked ? ' checked' : ''} data-facet-section="${escHtml(sectionKey)}" data-facet-type="${escHtml(t)}"><span>${escHtml(t)} <span class="small-id">(${c})</span></span></label>`;
  }).join('');
  const activeNote = hasFilter ? ` · ${selectedTypes.size} active` : '';
  return `<details class="home-facets-details" data-facet-bar="${escHtml(sectionKey)}"${hasFilter ? ' open' : ''}>
    <summary class="home-facets-summary">
      <span>filter by type (${top.length} in view)<span class="home-facets-active-note" data-facet-note>${escHtml(activeNote)}</span></span>
      <span class="chevron">▼</span>
    </summary>
    <form class="home-facets-form" method="GET" action="/" data-facet-form="${escHtml(sectionKey)}">
      ${noJs ? '<input type="hidden" name="nojs" value="1">' : ''}
      <div class="home-facets-actions">
        <span class="small-id">tick any to filter (none = all)</span>
        <button type="button" class="home-facet-action-btn" data-facet-section="${escHtml(sectionKey)}" data-facet-action="clear">clear</button>
        <noscript><button type="submit" class="home-facet-apply">Apply</button></noscript>
      </div>
      <div class="home-facets-checks">${checks}</div>
    </form>
  </details>`;
}

function buildLazyOntologyFilterHtml(ontology, selectedQids = [], {
  axis = 'type',
  title = 'filter by type / medium (tree)',
  paramName = 'relClass',
  placeholder = 'Search any Wikidata type (e.g. visual novel, anime, short film, Q11424)…',
  items = [],
  extraLabels = {},
  noJs = false,
} = {}) {
  const roots = ontology?.roots || [];
  if (!roots.length) return '';
  const selSet = new Set((selectedQids || []).map(q => String(q).trim()).filter(q => /^Q\d+$/.test(q)));
  const expandedSet = new Set(ontology?.expandedIds || []);
  const customSelected = Array.from(selSet).filter(q => !ontology?.byId?.[q]);

  // Count how many items in the current view match each label
  const viewByLabel = new Map();
  for (const it of (items || [])) {
    if (axis === 'genre') {
      for (const g of (it?.genres || [])) {
        const k = String(g || '').trim().toLowerCase();
        if (k) viewByLabel.set(k, (viewByLabel.get(k) || 0) + 1);
      }
    } else {
      const t = String(it?.type || '').trim().toLowerCase();
      if (t) viewByLabel.set(t, (viewByLabel.get(t) || 0) + 1);
    }
  }
  const countFor = (label) => viewByLabel.get(String(label || '').trim().toLowerCase()) || 0;

  const fmtTot = (n) => n >= 1e6 ? `${(n / 1e6).toFixed(1).replace(/\.0$/, '')}M`
    : n >= 1e3 ? `${(n / 1e3).toFixed(1).replace(/\.0$/, '')}K`
    : String(n);

  const renderNode = (node) => {
    const checked = selSet.has(node.id) ? ' checked' : '';
    const vCount = countFor(node.label);
    const lblKey = String(node.label || '').trim().toLowerCase();
    const totalNum = Number(node.total) || Number(node.count) || 0;
    const totBadge = totalNum > 0 ? `<span class="home-ont-tot" title="${totalNum.toLocaleString()} total works in this branch">${fmtTot(totalNum)}</span>` : '';
    const countBadge = `<span class="home-ont-cnt" data-ont-cnt-axis="${escHtml(axis)}" data-ont-cnt-label="${escHtml(lblKey)}">${vCount > 0 ? `(${vCount} shown)` : ''}</span>`;
    const kidCnt = Number(node.kidCount) || 0;
    const canExpand = kidCnt > 0;
    const isPreOpen = canExpand && expandedSet.has(node.id) && Array.isArray(node.preloadedChildren) && node.preloadedChildren.length > 0;
    const expLabel = canExpand ? `${isPreOpen ? '▾' : '▸'} ${kidCnt}` : '';
    const expBtn = canExpand
      ? `<button type="button" class="home-ont-exp${isPreOpen ? ' is-open' : ''}" data-ont-expand="${escHtml(node.id)}" data-ont-axis="${escHtml(axis)}" data-ont-param="${escHtml(paramName)}" title="Expand ${kidCnt} direct subclasses of ${escHtml(node.label)}">${expLabel}</button>`
      : `<span class="home-ont-leaf">·</span>`;
    let kidsInner = '';
    if (isPreOpen) {
      const moreKidsBtn = node.hasMorePreloaded
        ? `<button type="button" class="home-ont-more-btn" data-ont-more="${escHtml(node.id)}" data-ont-axis="${escHtml(axis)}" data-ont-param="${escHtml(paramName)}" data-ont-offset="${node.preloadedChildren.length}">Load more (${node.preloadedChildren.length} of ${kidCnt}) ↓</button>`
        : '';
      kidsInner = node.preloadedChildren.map(renderNode).join('') + moreKidsBtn;
    }
    return `<div class="home-ont-row" data-ont-node="${escHtml(node.id)}">
      <div class="home-ont-row-head">
        ${expBtn}
        <label class="home-facet-check"><input type="checkbox" name="${escHtml(paramName)}" value="${escHtml(node.id)}"${checked} data-ont-check="${escHtml(node.id)}" data-ont-axis="${escHtml(axis)}"><span>${escHtml(node.label)} ${totBadge} ${countBadge}</span></label>
      </div>
      ${canExpand ? `<div class="home-ont-kids" data-ont-kids-for="${escHtml(node.id)}"${isPreOpen ? ' data-ont-loaded="1"' : ' hidden'}>${kidsInner}</div>` : ''}
    </div>`;
  };

  const labelForQid = (q) => ontology?.byId?.[q]?.label || extraLabels?.[q] || q;
  const customChips = customSelected.map(q => {
    const node = ontology?.byId?.[q];
    const lbl = labelForQid(q);
    const lblKey = String(lbl).trim().toLowerCase();
    const kidCnt = Number(node?.kidCount) || 0;
    const totalNum = Number(node?.total) || Number(node?.count) || 0;
    const totBadge = totalNum > 0 ? `<span class="home-ont-tot">${fmtTot(totalNum)}</span>` : '';
    const expBtn = kidCnt > 0
      ? `<button type="button" class="home-ont-exp" data-ont-expand="${escHtml(q)}" data-ont-axis="${escHtml(axis)}" data-ont-param="${escHtml(paramName)}" title="Expand subclasses">▸ ${kidCnt}</button>`
      : `<span class="home-ont-leaf">·</span>`;
    return `<div class="home-ont-row" data-ont-node="${escHtml(q)}">
      <div class="home-ont-row-head">
        ${expBtn}
        <label class="home-facet-check"><input type="checkbox" name="${escHtml(paramName)}" value="${escHtml(q)}" checked data-ont-check="${escHtml(q)}" data-ont-axis="${escHtml(axis)}"><span>${escHtml(lbl)}${lbl !== q ? ` <span class="small-id">(${escHtml(q)})</span>` : ''} ${totBadge} <span class="home-ont-cnt" data-ont-cnt-axis="${escHtml(axis)}" data-ont-cnt-label="${escHtml(lblKey)}"></span></span></label>
      </div>
      ${kidCnt > 0 ? `<div class="home-ont-kids" data-ont-kids-for="${escHtml(q)}" hidden></div>` : ''}
    </div>`;
  }).join('');

  const activeLabels = Array.from(selSet).map(labelForQid);
  const activeNote = activeLabels.length
    ? ` · ${activeLabels.length <= 3 ? activeLabels.join(', ') : `${activeLabels.slice(0, 3).join(', ')} +${activeLabels.length - 3}`}`
    : '';
  const totalNodes = Number(ontology?.totalNodes) || roots.length;
  const rootCount = Number(ontology?.rootCount) || roots.length;
  return `<details class="home-facets-details" data-ont-bar="${escHtml(axis)}" data-ont-param="${escHtml(paramName)}">
    <summary class="home-facets-summary">
      <span>${escHtml(title)}<span class="home-facets-active-note" data-ont-note="${escHtml(axis)}">${escHtml(activeNote)}</span></span>
      <span class="chevron">▼</span>
    </summary>
    <form class="home-facets-form" method="GET" action="/" data-ont-form="${escHtml(axis)}">
      ${noJs ? '<input type="hidden" name="nojs" value="1">' : ''}
      <div class="home-ont-search-row">
        <input type="text" class="home-ont-search-input" placeholder="${escHtml(placeholder)}" data-ont-search="${escHtml(axis)}" data-ont-param="${escHtml(paramName)}" autocomplete="off">
        <div class="home-ont-search-results" data-ont-results="${escHtml(axis)}" hidden></div>
      </div>
      <div class="home-facets-actions">
        <span class="small-id">0 checked = all · tap row to expand · ${rootCount.toLocaleString()} roots (${totalNodes.toLocaleString()} total)</span>
        <button type="button" class="home-facet-action-btn" data-ont-clear="${escHtml(axis)}">clear</button>
        <noscript><button type="submit" class="home-facet-apply">Apply</button></noscript>
      </div>
      <div class="home-ont-tree" data-ont-list="${escHtml(axis)}" data-ont-param="${escHtml(paramName)}" data-ont-offset="${roots.length}">${customChips}${roots.map(renderNode).join('')}</div>
    </form>
  </details>`;
}

function makeHomeHrefBuilder({
  tScope = 'creative',
  nScope = 'creative',
  vMode = 'cards',
  cSize = 'm',
  trendPeriod = 'month',
  trendLimit = 12,
  relLimit = 50,
  noJs = false,
} = {}) {
  return (overrides = {}) => {
    const p = new URLSearchParams();
    const nt = overrides.trending !== undefined ? overrides.trending : tScope;
    const nn = overrides.new !== undefined ? overrides.new : nScope;
    const nv = overrides.view !== undefined ? overrides.view : vMode;
    const ns = overrides.size !== undefined ? overrides.size : cSize;
    const ntp = overrides.trendPeriod !== undefined ? overrides.trendPeriod : (overrides.keepTrend ? trendPeriod : '');
    const ntl = overrides.trendLimit !== undefined ? overrides.trendLimit : (trendLimit !== 12 ? trendLimit : '');
    const nrl = overrides.relLimit !== undefined ? overrides.relLimit : (relLimit !== 50 ? relLimit : '');
    if (nt === 'all') p.set('trending', 'all');
    if (nn === 'all') p.set('new', 'all');
    if (nv === 'list') p.set('view', 'list');
    if (ns !== 'm') p.set('size', ns);
    if (ntp && ntp !== 'month') p.set('trendPeriod', ntp);
    if (overrides.trendVal) p.set('trendVal', overrides.trendVal);
    if (ntl && Number(ntl) !== 12) p.set('trendLimit', String(ntl));
    if (overrides.relPeriod && overrides.relPeriod !== 'feed') p.set('relPeriod', overrides.relPeriod);
    if (overrides.relVal) p.set('relVal', overrides.relVal);
    if (nrl && Number(nrl) !== 50) p.set('relLimit', String(nrl));
    if (overrides.newBefore) p.set('newBefore', overrides.newBefore);
    if (noJs) p.set('nojs', '1');
    const qs = p.toString();
    return qs ? `/?${qs}` : '/';
  };
}

export function renderHomeShellOpenHtml({
  trendingScope = 'creative',
  newScope = 'creative',
  viewMode = 'cards',
  cardSize = 'm',
  noJs = false,
} = {}) {
  const noJsQs = noJs ? '&nojs=1' : '';
  const noJsFirst = noJs ? '?nojs=1' : '';
  const vMode = viewMode === 'list' ? 'list' : 'cards';
  const cSize = (cardSize === 's' || cardSize === 'l') ? cardSize : 'm';
  const buildHomeHref = makeHomeHrefBuilder({ tScope: trendingScope, nScope: newScope, vMode, cSize, noJs });

  return `<div id="homeContent" class="home-content home-view-${vMode} home-size-${cSize}" data-ssr="1" data-view="${vMode}" data-size="${cSize}">
    <div class="home-utility-bar">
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
}

export function renderTrendingBlockHtml(block, { trendingScope = 'creative', timeZone = 'UTC', selectedTypes = null, trendRank = 'views' } = {}) {
  const tScope = trendingScope === 'all' ? 'all' : 'creative';
  const win = block?.window || { period: 'month', val: '', label: 'Recent' };
  const hasFilter = selectedTypes instanceof Set && selectedTypes.size > 0;
  const nowMs = Date.now();
  const sortList = (arr) => {
    const copy = [...(arr || [])];
    if (trendRank && trendRank !== 'views') {
      copy.sort((a, b) => scoreTrendingItem(b, trendRank, nowMs) - scoreTrendingItem(a, trendRank, nowMs));
    }
    return copy;
  };
  const formatTrendBadge = (item) => {
    const base = `${item.viewsText} views`;
    if (item.sinceLabel && item.cumViews && item.cumViews > item.views) {
      return `${base} (${formatViews(item.cumViews)} since ${item.sinceLabel})`;
    }
    return base;
  };
  const scoreTextFor = (item) => (trendRank && trendRank !== 'views')
    ? formatTrendingScore(scoreTrendingItem(item, trendRank, nowMs), trendRank)
    : '';
  const creativeCards = sortList(block?.creative).map(item =>
    renderHomeCardHtml(item, { badgeText: formatTrendBadge(item), badgeSubText: item.releaseDate || '', scoreText: scoreTextFor(item), timeZone, hidden: hasFilter && !selectedTypes.has((item.type || '').toLowerCase()) })
  ).join('');
  const allCards = sortList(block?.all).map(item =>
    renderHomeCardHtml(item, { badgeText: formatTrendBadge(item), badgeSubText: item.releaseDate || '', scoreText: scoreTextFor(item), timeZone, hidden: hasFilter && !selectedTypes.has((item.type || '').toLowerCase()) })
  ).join('');
  const rankMeta = block?.totalPool ? `ranks 1–${block.scannedTo || 0} of ${block.totalPool}` : '';
  return `<div class="home-period-block" data-period-val="${escHtml(win.val || '')}">
    <div class="home-period-head">
      <span class="home-period-title">${escHtml(win.label || win.val || 'Trending')}</span>
      ${rankMeta ? `<span class="small-id">${escHtml(rankMeta)}</span>` : ''}
    </div>
    <div class="home-card-grid" data-toggle-pane="trending:creative"${tScope !== 'creative' ? ' hidden' : ''}>${creativeCards || '<p class="small-id" style="grid-column:1/-1;opacity:0.65;">No matching Wikipedia pageviews for this period.</p>'}</div>
    <div class="home-card-grid" data-toggle-pane="trending:all"${tScope !== 'all' ? ' hidden' : ''}>${allCards}</div>
  </div>`;
}

export function renderTrendingSectionHtml(trending, {
  trendingScope = 'creative',
  newScope = 'creative',
  viewMode = 'cards',
  cardSize = 'm',
  noJs = false,
  timeZone = 'UTC',
  trendTypes = null,
  trendRank = 'views',
} = {}) {
  const tScope = trendingScope === 'all' ? 'all' : 'creative';
  const activeRank = TREND_RANK_ALGORITHMS.some(a => a.id === trendRank) ? trendRank : 'views';
  const blocks = Array.isArray(trending?.blocks) && trending.blocks.length
    ? trending.blocks
    : (trending?.creative?.length || trending?.all?.length ? [trending] : []);
  const trendPeriod = trending?.period || blocks[0]?.window?.period || 'month';
  const trendLimit = Number(trending?.limit) || 12;
  const buildHomeHref = makeHomeHrefBuilder({ tScope, nScope: newScope, vMode: viewMode, cSize: cardSize, trendPeriod, trendLimit, noJs });

  const cadenceLabels = { day: 'days', week: 'weeks', month: 'months', quarter: 'quarters', year: 'years' };
  const trendPeriodLinks = ['day', 'week', 'month', 'quarter', 'year'].map(p =>
    `<a href="${escHtml(buildHomeHref({ trendPeriod: p, trendVal: '' }))}" data-trend-period="${p}" class="home-scope-link${trendPeriod === p ? ' active' : ''}">${cadenceLabels[p]}</a>`
  ).join(' / ');
  const trendLimitLinks = [12, 24, 48].map(n =>
    `<a href="${escHtml(buildHomeHref({ trendPeriod, trendLimit: n }))}" data-trend-limit="${n}" class="home-scope-link${trendLimit === n ? ' active' : ''}">${n}</a>`
  ).join('/');
  const trendRankLinks = TREND_RANK_ALGORITHMS.map(a =>
    `<a href="${escHtml(buildHomeHref({ keepTrend: true }))}${buildHomeHref({ keepTrend: true }).includes('?') ? '&' : '?'}trendRank=${a.id}" data-trend-rank="${a.id}" title="${escHtml(a.title)}" class="home-scope-link${activeRank === a.id ? ' active' : ''}">${a.label}</a>`
  ).join('/');

  const allCreativeItems = blocks.flatMap(b => b.creative || []);
  const blocksHtml = blocks.map(b => renderTrendingBlockHtml(b, { trendingScope: tScope, timeZone, selectedTypes: trendTypes, trendRank: activeRank })).join('');
  const nextVal = trending?.nextVal || blocks[blocks.length - 1]?.window?.prevVal || '';
  const nextLabel = trending?.nextLabel || nextVal || `previous ${trendPeriod}`;

  return `<section class="home-section" data-home-toggle-group="trending" data-home-section="trending" data-trend-period="${escHtml(trendPeriod)}" data-trend-limit="${trendLimit}" data-trend-rank="${escHtml(activeRank)}">
    <details class="home-details" open>
      <summary class="home-section-head">
        <span class="home-section-left">
          <span class="home-section-title">Trending on Wikipedia</span>
          <span class="home-section-meta">${trendPeriodLinks} · top ${trendLimitLinks} · rank ${trendRankLinks} · <a href="${escHtml(buildHomeHref({ trending: 'creative', keepTrend: true }))}" data-toggle-group="trending" data-toggle-val="creative" class="home-scope-link${tScope === 'creative' ? ' active' : ''}">creative works</a> / <a href="${escHtml(buildHomeHref({ trending: 'all', keepTrend: true }))}" data-toggle-group="trending" data-toggle-val="all" class="home-scope-link${tScope === 'all' ? ' active' : ''}">everything</a></span>
        </span>
        <span class="chevron">▼</span>
      </summary>
      ${buildDynamicTypeFacetsHtml(allCreativeItems, 'trending', { selectedTypes: trendTypes, noJs })}
      <div class="home-timeline-blocks" data-trending-blocks>${blocksHtml || '<p class="small-id" style="opacity:0.65;">No matching Wikipedia pageviews loaded.</p>'}</div>
      <div class="home-load-more-row"${!nextVal ? ' hidden' : ''}><button type="button" class="home-load-more-btn" data-home-more="trending" data-next-val="${escHtml(nextVal)}">Load ${escHtml(nextLabel)} ↓</button></div>
    </details>
  </section>`;
}

const MONTHS_LONG = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

export function renderReleaseCardsWithMonthDividers(items, { timeZone = 'UTC', relTypes = null, prevMonth = '', bucketMode = '' } = {}) {
  const hasFilter = relTypes instanceof Set && relTypes.size > 0;
  const list = items || [];
  let mode = (bucketMode === 'month' || bucketMode === 'year' || bucketMode === '5year' || bucketMode === 'decade') ? bucketMode : '';
  if (!mode) {
    const months = new Set();
    const years = new Set();
    const fiveYears = new Set();
    for (const it of list) {
      if (/^\d{4}-\d{2}/.test(it.date || '')) {
        const yNum = Number(it.date.slice(0, 4));
        months.add(it.date.slice(0, 7));
        years.add(yNum);
        fiveYears.add(Math.floor(yNum / 5) * 5);
      }
    }
    const perMonth = months.size ? list.length / months.size : list.length;
    const perYear = years.size ? list.length / years.size : list.length;
    const per5Year = fiveYears.size ? list.length / fiveYears.size : list.length;
    if (months.size <= 1 || perMonth >= 4) mode = 'month';
    else if (years.size <= 1 || perYear >= 4) mode = 'year';
    else if (fiveYears.size <= 1 || per5Year >= 4) mode = '5year';
    else mode = 'decade';
  }
  let lastMonth = prevMonth || '';
  const parts = [];
  for (const item of list) {
    let key = '';
    let label = '';
    if (/^\d{4}-\d{2}/.test(item.date || '')) {
      const y = item.date.slice(0, 4);
      const yNum = Number(y);
      const m = item.date.slice(5, 7);
      if (mode === 'month') {
        key = `${y}-${m}`;
        label = `${MONTHS_LONG[Number(m) - 1] || m} ${y}`;
      } else if (mode === 'year') {
        key = y;
        label = y;
      } else if (mode === '5year') {
        const start = Math.floor(yNum / 5) * 5;
        const curYear = new Date().getUTCFullYear();
        const end = Math.min(start + 4, curYear);
        key = `${start}-${start + 4}`;
        label = start === end ? String(start) : `${start}–${end}`;
      } else {
        const dec = Math.floor(yNum / 10) * 10;
        key = `${dec}s`;
        label = `${dec}s`;
      }
    }
    if (key && key !== lastMonth) {
      lastMonth = key;
      parts.push(`<div class="home-month-divider" data-month-divider="${escHtml(key)}"><span>${escHtml(label)}</span></div>`);
    }
    const viewsBit = item.views30d > 0 ? `${formatViews(item.views30d)} views/30d` : '';
    parts.push(renderHomeCardHtml(item, {
      badgeText: item.date || '',
      badgeSubText: viewsBit,
      timeZone,
      hidden: hasFilter && !relTypes.has((item.type || '').toLowerCase()),
    }));
  }
  return { html: parts.join(''), lastMonth, bucketMode: mode };
}

export function renderReleasedSectionHtml(releasedData, {
  trendingScope = 'creative',
  newScope = 'creative',
  viewMode = 'cards',
  cardSize = 'm',
  noJs = false,
  timeZone = 'UTC',
  relTypes = null,
  relClasses = [],
  relGenres = [],
  ontology = null,
  genreOntology = null,
  extraLabels = {},
} = {}) {
  const relItems = releasedData?.items || releasedData?.recentlyReleased || [];
  const relWin = releasedData?.window || releasedData?.releasedWindow || resolveCalendarWindow('feed', '');
  const relLimit = Number(releasedData?.limit || releasedData?.releasedLimit) || 50;
  const relNextOffset = releasedData?.nextOffset ?? releasedData?.recentlyReleasedNextOffset ?? relItems.length;
  const relHasMore = Boolean(releasedData?.hasMore ?? releasedData?.recentlyReleasedHasMore);
  const activeClasses = Array.isArray(releasedData?.classQids) && releasedData.classQids.length ? releasedData.classQids : (relClasses || []);
  const activeGenres = Array.isArray(releasedData?.genreQids) && releasedData.genreQids.length ? releasedData.genreQids : (relGenres || []);
  const buildHomeHref = makeHomeHrefBuilder({ tScope: trendingScope, nScope: newScope, vMode: viewMode, cSize: cardSize, relLimit, noJs });

  const { html: recentCards, lastMonth, bucketMode } = renderReleaseCardsWithMonthDividers(relItems, { timeZone, relTypes });
  const periodLinks = ['feed', 'month', 'quarter', 'year'].map(p =>
    `<a href="${escHtml(buildHomeHref({ relPeriod: p, relVal: '' }))}" data-rel-period="${p}" class="home-scope-link${relWin.period === p ? ' active' : ''}">${p}</a>`
  ).join(' / ');
  const relLimitLinks = [25, 50, 100, 250].map(n =>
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

  const genreBarHtml = (genreOntology?.roots?.length)
    ? buildLazyOntologyFilterHtml(genreOntology, activeGenres, {
        axis: 'genre',
        title: 'filter by genre',
        paramName: 'relGenre',
        placeholder: 'Search any Wikidata genre (e.g. gothic fiction, horror, cyberpunk, Q200092)…',
        items: relItems,
        extraLabels,
        noJs,
      })
    : '';
  const typeBarHtml = (ontology?.roots?.length)
    ? buildLazyOntologyFilterHtml(ontology, activeClasses, {
        axis: 'type',
        title: 'type / medium',
        paramName: 'relClass',
        placeholder: 'Search any Wikidata type (e.g. anime, visual novel, short film, Q11424)…',
        items: relItems,
        extraLabels,
        noJs,
      })
    : buildDynamicTypeFacetsHtml(relItems, 'released', { selectedTypes: relTypes, noJs });
  const activeTypeNames = activeClasses.map(q => ontology?.byId?.[q]?.label || extraLabels?.[q] || q);
  const otherFiltersNote = activeTypeNames.length
    ? ` · ${activeTypeNames.length <= 2 ? activeTypeNames.join(', ') : `${activeTypeNames.slice(0, 2).join(', ')} +${activeTypeNames.length - 2}`}`
    : '';
  const otherFiltersHtml = typeBarHtml
    ? `<details class="home-other-filters" data-other-filters>
        <summary class="home-other-filters-summary"><span>other filters<span class="home-facets-active-note" data-other-filters-note>${escHtml(otherFiltersNote)}</span></span><span class="chevron">▾</span></summary>
        <div class="home-other-filters-body">${typeBarHtml}</div>
      </details>`
    : '';
  const filterBarHtml = `<div class="home-ont-filters-wrap">${genreBarHtml}${otherFiltersHtml}</div>`;

  return `<section class="home-section" data-home-section="released" data-rel-period="${escHtml(relWin.period)}" data-rel-val="${escHtml(relWin.val)}" data-rel-limit="${relLimit}" data-rel-classes="${escHtml(activeClasses.join(','))}" data-rel-genres="${escHtml(activeGenres.join(','))}" data-last-month="${escHtml(lastMonth)}" data-bucket-mode="${escHtml(bucketMode)}">
    <details class="home-details" open>
      <summary class="home-section-head">
        <span class="home-section-left">
          <span class="home-section-title">All Releases</span>
          <span class="home-section-meta">${relNavHtml} · ${periodLinks} · batch ${relLimitLinks} · <span data-rel-count>showing ${relItems.length}${relHasMore ? '+' : ''}</span></span>
        </span>
        <span class="chevron">▼</span>
      </summary>
      ${filterBarHtml}
      <div class="home-card-grid" data-grid="released">${recentCards || '<p class="small-id" style="grid-column:1/-1;opacity:0.65;">No matching releases recorded for this window yet.</p>'}</div>
      <div class="home-load-more-row"${!relHasMore ? ' hidden' : ''}><button type="button" class="home-load-more-btn" data-home-more="released" data-offset="${escHtml(String(relNextOffset))}">${escHtml(relMoreLabel)}</button></div>
    </details>
  </section>`;
}

export function renderNewlyAddedSectionHtml(newlyAdded, {
  trendingScope = 'creative',
  newScope = 'creative',
  viewMode = 'cards',
  cardSize = 'm',
  noJs = false,
  timeZone = 'UTC',
} = {}) {
  const tScope = trendingScope === 'all' ? 'all' : 'creative';
  const nScope = newScope === 'all' ? 'all' : 'creative';
  const buildHomeHref = makeHomeHrefBuilder({ tScope, nScope, vMode: viewMode, cSize: cardSize, noJs });
  const renderNewCards = (list) => (list || []).map(item =>
    renderHomeCardHtml(item, { badgeText: formatRelativeOrTime(item.timestamp, timeZone) || item.qid, timeZone })
  ).join('');
  const newCreativeList = newlyAdded?.creative || [];
  const newCreativeCards = renderNewCards(newCreativeList);
  const newAllCards = renderNewCards(newlyAdded?.all || []);
  const newRefreshHref = `/?${tScope === 'all' ? 'trending=all&' : ''}${nScope === 'all' ? 'new=all&' : ''}${noJs ? 'nojs=1&' : ''}refresh=new`;
  const nextNewBefore = newlyAdded?.nextBeforeTs || '';
  if (!newCreativeCards && !newAllCards) return '';
  return `<section class="home-section" data-home-toggle-group="new" data-home-section="new">
    <details class="home-details" open>
      <summary class="home-section-head">
        <span class="home-section-left">
          <span class="home-section-title">Newly added to Wikidata</span>
          <span class="home-section-meta"><button type="button" class="home-live-btn" data-home-live-toggle title="Toggle live Wikimedia EventStreams updates"><span class="home-live-dot"></span> live</button> · <a href="${escHtml(buildHomeHref({ new: 'creative' }))}" data-toggle-group="new" data-toggle-val="creative" class="home-scope-link${nScope === 'creative' ? ' active' : ''}">creative works</a> / <a href="${escHtml(buildHomeHref({ new: 'all' }))}" data-toggle-group="new" data-toggle-val="all" class="home-scope-link${nScope === 'all' ? ' active' : ''}">everything</a> · <a href="${escHtml(newRefreshHref)}" data-home-refresh="new" rel="nofollow" title="Refresh live feed">↻</a></span>
        </span>
        <span class="chevron">▼</span>
      </summary>
      <div class="home-card-grid" data-toggle-pane="new:creative"${nScope !== 'creative' ? ' hidden' : ''}>${newCreativeCards || '<p class="small-id" style="grid-column:1/-1;opacity:0.65;">No brand-new creative works in the latest 80 Wikidata edits yet (live stream listening…).</p>'}</div>
      <div class="home-card-grid" data-toggle-pane="new:all"${nScope !== 'all' ? ' hidden' : ''}>${newAllCards}</div>
      ${nextNewBefore ? `<div class="home-load-more-row"><a href="${escHtml(buildHomeHref({ newBefore: nextNewBefore }))}" class="home-load-more-btn" data-home-more="new" data-cursor="${escHtml(nextNewBefore)}">Load older additions ↓</a></div>` : ''}
    </details>
  </section>`;
}

export function renderHomeFooterHtml(bundle, {
  trendingScope = 'creative',
  newScope = 'creative',
  noJs = false,
  timeZone = 'UTC',
  buildInfo = null,
} = {}) {
  const snapTs = bundle?._edgeStoredAt || bundle?.fetchedAt || Date.now();
  const freshness = `fetched ${formatSnapshotTimestamp(snapTs, timeZone)}`;
  const refreshParams = new URLSearchParams();
  if (trendingScope === 'all') refreshParams.set('trending', 'all');
  if (newScope === 'all') refreshParams.set('new', 'all');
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
  return `<div class="yew-colophon ssr-freshness-note">
    ${buildBits ? `<div>${buildBits}</div>` : ''}
    <div>ssr · ${escHtml(freshness)} · <a href="${escHtml(refreshHref)}" rel="nofollow">refresh</a></div>
  </div>`;
}

export function renderHomeHtml(bundle, opts = {}) {
  const mainHtml = [
    renderHomeShellOpenHtml(opts),
    renderReleasedSectionHtml(bundle, opts),
    renderTrendingSectionHtml(bundle?.trending, opts),
    renderNewlyAddedSectionHtml(bundle?.newlyAdded, opts),
    '</div>',
  ].join('\n');
  const footerHtml = renderHomeFooterHtml(bundle, opts);
  return { mainHtml, footerHtml };
}
