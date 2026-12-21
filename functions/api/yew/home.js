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
      const before = url.searchParams.get('before') || '';
      const offset = Number(url.searchParams.get('offset')) || 0;
      const res = await fetchRecentlyReleased({ sparql, fetchJson, beforeDate: before, offset, limit });
      const html = (res.items || []).map(item => renderHomeCardHtml(item, { badgeText: item.date || '', timeZone })).join('');
      return Response.json({
        section: 'released',
        count: res.items.length,
        anchorDate: res.anchorDate,
        firstDate: res.items[0]?.date || '',
        lastDate: res.lastDate,
        nextOffset: res.nextOffset,
        hasMore: res.hasMore,
        html,
      }, { headers: { 'Cache-Control': 'public, max-age=1800' } });
    }

    if (section === 'trending') {
      const dateStr = url.searchParams.get('date') || '';
      const offset = Number(url.searchParams.get('offset')) || 0;
      const cacheKey = new Request(`https://yew-edge-cache.internal/home-trending/v1/${dateStr || 'latest'}/${offset}/${limit}`, { method: 'GET' });
      if (cache && dateStr) {
        const hit = await cache.match(cacheKey);
        if (hit) return hit;
      }
      const res = await fetchWikipediaTrending({ sparql, fetchJson, dateStr, offset, limit });
      const creativeHtml = (res.creative || []).map(item => renderHomeCardHtml(item, { badgeText: `${item.viewsText} views`, timeZone })).join('');
      const allHtml = (res.all || []).map(item => renderHomeCardHtml(item, { badgeText: `${item.viewsText} views`, timeZone })).join('');
      const isHistorical = Boolean(dateStr && dateStr < new Date(Date.now() - 2 * 86400_000).toISOString().slice(0, 10));
      const ttl = isHistorical ? 2592000 : 3600; // 30 days for immutable historical dates!
      const resp = Response.json({
        section: 'trending',
        date: res.date,
        hasMore: res.hasMore,
        nextOffset: res.nextOffset,
        creativeCount: res.creative.length,
        allCount: res.all.length,
        creativeHtml,
        allHtml,
      }, { headers: { 'Cache-Control': `public, max-age=${ttl}` } });
      if (cache && dateStr) context.waitUntil(cache.put(cacheKey, resp.clone()));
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
