// functions/api/yew/home.js
// Edge API for incremental Home page pagination & historical date lookups:
//   - /api/yew/home?section=released&before=YYYY-MM-DD&limit=14
//   - /api/yew/home?section=trending&date=YYYY-MM-DD&offset=0&limit=16
//   - /api/yew/home?section=new&beforeTs=ISO&limit=12

import { createTransport } from '../../../site/js/yew/transport.js';
import { createSparqlClient } from '../../../site/js/yew/sparql.js';
import {
  fetchRecentlyReleased,
  fetchWikipediaTrending,
  fetchNewlyAdded,
  renderHomeCardHtml,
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
  const fetchJson = async (u, timeoutMs = 10000) => {
    const res = await transport(u, { timeoutMs });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  };

  const cache = typeof caches !== 'undefined' ? caches.default : null;

  try {
    if (section === 'released') {
      const period = url.searchParams.get('period') || 'feed';
      const val = url.searchParams.get('val') || '';
      const offset = Number(url.searchParams.get('offset')) || 0;
      const cap = Math.max(8, Math.min(250, Number(url.searchParams.get('limit')) || 24));
      const cacheKey = new Request(`https://yew-edge-cache.internal/home-released/v3/${period}/${val || 'current'}/${offset}/${cap}`, { method: 'GET' });
      if (cache) {
        const hit = await cache.match(cacheKey);
        if (hit) return hit;
      }
      const res = await fetchRecentlyReleased({ sparql, fetchJson, period, val, offset, limit: cap });
      const html = (res.items || []).map(item => renderHomeCardHtml(item, { badgeText: item.date || '', timeZone })).join('');
      const ttl = res.window?.isCurrent ? 1800 : 21600;
      const resp = Response.json({
        section: 'released',
        count: res.items.length,
        limit: cap,
        window: res.window,
        nextOffset: res.nextOffset,
        hasMore: res.hasMore,
        html,
      }, { headers: { 'Cache-Control': `public, max-age=${ttl}` } });
      if (cache) context.waitUntil(cache.put(cacheKey, resp.clone()));
      return resp;
    }

    if (section === 'trending') {
      const period = url.searchParams.get('period') || 'month';
      const val = url.searchParams.get('val') || url.searchParams.get('date') || '';
      const offset = Number(url.searchParams.get('offset')) || 0;
      const cap = Math.max(8, Math.min(100, Number(url.searchParams.get('limit')) || 24));
      const cacheKey = new Request(`https://yew-edge-cache.internal/home-trending/v3/${period}/${val || 'latest'}/${offset}/${cap}`, { method: 'GET' });
      if (cache && val) {
        const hit = await cache.match(cacheKey);
        if (hit) return hit;
      }
      const res = await fetchWikipediaTrending({ sparql, fetchJson, period, val, offset, limit: cap });
      const creativeHtml = (res.creative || []).map(item => renderHomeCardHtml(item, { badgeText: `${item.viewsText} views`, timeZone })).join('');
      const allHtml = (res.all || []).map(item => renderHomeCardHtml(item, { badgeText: `${item.viewsText} views`, timeZone })).join('');
      const ttl = res.window?.isCurrent ? 3600 : 2592000; // 30 days for immutable historical days/months/quarters/years!
      const resp = Response.json({
        section: 'trending',
        window: res.window,
        date: res.date,
        limit: res.limit || cap,
        scanSpan: res.scanSpan || 120,
        totalPool: res.totalPool,
        scannedTo: res.scannedTo,
        hasMore: res.hasMore,
        nextOffset: res.nextOffset,
        creativeCount: res.creative.length,
        allCount: res.all.length,
        creativeHtml,
        allHtml,
      }, { headers: { 'Cache-Control': `public, max-age=${ttl}` } });
      if (cache && val) context.waitUntil(cache.put(cacheKey, resp.clone()));
      return resp;
    }

    if (section === 'new') {
      const beforeTs = url.searchParams.get('beforeTs') || '';
      const res = await fetchNewlyAdded({ sparql, fetchJson, beforeTs, limit });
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
