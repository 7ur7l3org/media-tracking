// functions/api/yew/home.js
// Edge API for incremental Home page pagination & historical date lookups:
//   - /api/yew/home?section=released&before=YYYY-MM-DD&limit=14
//   - /api/yew/home?section=trending&date=YYYY-MM-DD&offset=0&limit=16
//   - /api/yew/home?section=new&beforeTs=ISO&limit=12

import { createTransport } from '../../../site/js/yew/transport.js';
import { createSparqlClient } from '../../../site/js/yew/sparql.js';
import { createEdgeStore } from '../../lib/edge-store.js';
import { createUpstreamCache } from '../../lib/upstream-cache.js';
import {
  fetchRecentlyReleased,
  fetchFullOntologyTree,
  fetchDirectSubclasses,
  searchOntologyClasses,
  fetchWikipediaTrending,
  fetchWikipediaTrendingTimeline,
  fetchNewlyAdded,
  renderHomeCardHtml,
  renderReleaseCardsWithMonthDividers,
  renderTrendingBlockHtml,
  formatRelativeOrTime,
} from '../../../site/js/yew/home.js';

export async function onRequestGet(context) {
  const { request } = context;
  const url = new URL(request.url);
  const section = url.searchParams.get('section') || '';
  const limit = Number(url.searchParams.get('limit')) || 14;
  const timeZone = request.cf?.timezone || 'UTC';

  const transport = createTransport({
    defaultHeaders: {
      'User-Agent': 'ueue-edge-home/0.1 (https://ueue.7ur.it; https://github.com/7ur7l3org/media-tracking)',
    },
  });
  const sparql = createSparqlClient({ transport });
  const fetchJson = async (u) => {
    const res = await transport(u);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  };

  const store = createEdgeStore(context);
  const sliceCache = {
    get: (k, opts) => store.getJson(k, opts),
    put: (k, v, opts) => store.putJson(k, v, opts),
    waitUntil: (p) => context.waitUntil(p),
  };

  try {
    if (section === 'released') {
      const period = url.searchParams.get('period') || 'feed';
      const val = url.searchParams.get('val') || '';
      const offset = Number(url.searchParams.get('offset')) || 0;
      const cap = Math.max(8, Math.min(250, Number(url.searchParams.get('limit')) || 50));
      const prevMonth = url.searchParams.get('prevMonth') || '';
      const bucketMode = url.searchParams.get('bucketMode') || '';
      const rawClasses = url.searchParams.get('classes') || '';
      const rawGenres = url.searchParams.get('genres') || '';
      const parseQids = (raw) => raw
        ? raw.split(',').map(s => { const m = s.trim().match(/(?:^|\.)(Q\d+)$/i); return m ? m[1].toUpperCase() : ''; }).filter(Boolean)
        : [];
      const classQids = parseQids(rawClasses);
      const genreQids = parseQids(rawGenres);
      const upstreamCache = await createUpstreamCache(store, { maxProbes: 25 });
      const res = await fetchRecentlyReleased({ sparql, fetchJson, period, val, offset, limit: cap, classQids, genreQids, sliceCache, deadUrls: upstreamCache.deadUrls, probeUrl: upstreamCache.probeUrl, upstreamCache });
      context.waitUntil(upstreamCache.flush());
      const { html, lastMonth, bucketMode: usedMode } = renderReleaseCardsWithMonthDividers(res.items || [], { timeZone, prevMonth, bucketMode });
      const ttl = res.window?.isCurrent ? 900 : 21600;
      return Response.json({
        section: 'released',
        count: res.items.length,
        limit: cap,
        classQids: res.classQids || classQids,
        genreQids: res.genreQids || genreQids,
        window: res.window,
        nextOffset: res.nextOffset,
        hasMore: res.hasMore,
        lastMonth,
        bucketMode: usedMode,
        html,
      }, { headers: { 'Cache-Control': 'no-store', 'X-Yew-Cache-Tier': res._cacheTier || 'MISS' } });
    }

    if (section === 'ontology-tree') {
      const axis = url.searchParams.get('axis') === 'genre' ? 'genre' : 'type';
      const forceRefresh = url.searchParams.get('refresh') === '1';
      const tree = await fetchFullOntologyTree({ sparql, axis, sliceCache, forceRefresh });
      return Response.json({
        section: 'ontology-tree',
        ...tree,
      }, { headers: { 'Cache-Control': 'public, max-age=86400', 'X-Yew-Cache-Tier': tree._cacheTier || 'MISS' } });
    }

    if (section === 'subclasses') {
      const qid = url.searchParams.get('qid') || '';
      const offset = Number(url.searchParams.get('offset')) || 0;
      const cap = Math.max(10, Math.min(100, Number(url.searchParams.get('limit')) || 30));
      const forceRefresh = url.searchParams.get('refresh') === '1';
      const res = await fetchDirectSubclasses({ sparql, qid, offset, limit: cap, sliceCache, forceRefresh });
      return Response.json({
        section: 'subclasses',
        ...res,
      }, { headers: { 'Cache-Control': 'public, max-age=86400', 'X-Yew-Cache-Tier': res._cacheTier || 'MISS' } });
    }

    if (section === 'class-search') {
      const q = url.searchParams.get('q') || '';
      const axis = url.searchParams.get('axis') === 'genre' ? 'genre' : 'type';
      const cap = Math.max(5, Math.min(25, Number(url.searchParams.get('limit')) || 15));
      const items = await searchOntologyClasses({ sparql, fetchJson, query: q, axis, limit: cap });
      return Response.json({
        section: 'class-search',
        axis,
        items,
      }, { headers: { 'Cache-Control': 'public, max-age=3600' } });
    }

    if (section === 'trending') {
      const period = url.searchParams.get('period') || 'month';
      const val = url.searchParams.get('val') || url.searchParams.get('date') || '';
      const scope = url.searchParams.get('scope') === 'all' ? 'all' : 'creative';
      const count = Math.max(1, Math.min(4, Number(url.searchParams.get('count')) || 1));
      const cap = Math.max(8, Math.min(100, Number(url.searchParams.get('limit')) || 12));
      const rawExcl = url.searchParams.get('exclude') || '';
      const excludeQids = rawExcl
        ? new Set(rawExcl.split(',').map(s => s.trim()).filter(s => /^Q\d+$/.test(s)).slice(0, 250))
        : null;
      const upstreamCache = await createUpstreamCache(store, { maxProbes: 25 });
      const timeline = await fetchWikipediaTrendingTimeline({ sparql, fetchJson, period, val, limit: cap, count, excludeQids, sliceCache, deadUrls: upstreamCache.deadUrls, probeUrl: upstreamCache.probeUrl, upstreamCache });
      context.waitUntil(upstreamCache.flush());
      const blocksHtml = (timeline.blocks || []).map(b => renderTrendingBlockHtml(b, { trendingScope: scope, timeZone })).join('');
      const isCurrentAny = (timeline.blocks || []).some(b => b?.window?.isCurrent);
      const ttl = isCurrentAny ? 900 : 2592000;
      const tiers = (timeline.blocks || []).map(b => b._cacheTier || 'MISS').join(',');
      return Response.json({
        section: 'trending',
        period: timeline.period,
        limit: cap,
        nextVal: timeline.nextVal || '',
        nextLabel: timeline.nextLabel || '',
        carryover: timeline.carryover || {},
        sinceLabel: timeline.sinceLabel || '',
        blockCount: (timeline.blocks || []).length,
        blocksHtml,
      }, { headers: { 'Cache-Control': 'no-store', 'X-Yew-Cache-Tier': tiers } });
    }

    if (section === 'new') {
      const beforeTs = url.searchParams.get('beforeTs') || '';
      const upstreamCache = await createUpstreamCache(store, { maxProbes: 18 });
      const res = await fetchNewlyAdded({ sparql, fetchJson, beforeTs, limit, deadUrls: upstreamCache.deadUrls, probeUrl: upstreamCache.probeUrl, upstreamCache });
      context.waitUntil(upstreamCache.flush());
      const creativeHtml = (res.creative || []).map(item => renderHomeCardHtml(item, { badgeText: formatRelativeOrTime(item.timestamp, timeZone) || item.qid, timeZone })).join('');
      const allHtml = (res.all || []).map(item => renderHomeCardHtml(item, { badgeText: formatRelativeOrTime(item.timestamp, timeZone) || item.qid, timeZone })).join('');
      return Response.json({
        section: 'new',
        nextBeforeTs: res.nextBeforeTs,
        creativeCount: res.creative.length,
        allCount: res.all.length,
        creativeHtml,
        allHtml,
      }, { headers: { 'Cache-Control': 'no-store' } });
    }

    return Response.json({ error: 'Unknown section (expected released, trending, or new)' }, { status: 400 });
  } catch (err) {
    return Response.json({ error: String(err?.message || err) }, { status: 500 });
  }
}
