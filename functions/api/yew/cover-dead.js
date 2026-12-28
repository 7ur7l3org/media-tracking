// functions/api/yew/cover-dead.js
// POST /api/yew/cover-dead — client reports cover URLs that returned 404 on Home.
// Server verifies each URL with a HEAD request before storing in cover-dead:v1 (24h TTL)
// so Home SSR skips known-404 URLs on subsequent loads with zero broken-image icon flash.

import { createEdgeStore } from '../../lib/edge-store.js';
import { recordDeadCoverUrls } from '../../lib/upstream-cache.js';

export async function onRequestPost(context) {
  try {
    const body = await context.request.json().catch(() => null);
    const rawUrls = Array.isArray(body?.urls)
      ? body.urls
      : (typeof body?.url === 'string' ? [body.url] : []);
    if (!rawUrls.length) {
      return Response.json({ ok: true, recorded: [], cleared: [], flush: { skipped: true } });
    }
    const store = createEdgeStore(context);
    const { recorded, cleared, flush } = await recordDeadCoverUrls(store, rawUrls, { probe: true });
    return Response.json({ ok: true, recorded, cleared, flush });
  } catch (err) {
    return Response.json({ ok: false, error: err?.message || String(err) }, { status: 400 });
  }
}
