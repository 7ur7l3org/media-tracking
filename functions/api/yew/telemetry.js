// functions/api/yew/telemetry.js
// Live violation telemetry sink for client-side storage/cache inhibitor beacons.
// Emits structured JSON lines to Cloudflare Workers logs (streamed via `wrangler pages deployment tail`).
// Never touches KV, caches, or any storage.

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Cache-Control': 'no-store',
};

export async function onRequestOptions() {
  return new Response(null, { status: 204, headers: CORS_HEADERS });
}

export async function onRequestPost(context) {
  try {
    const raw = await context.request.text();
    const payload = raw ? JSON.parse(raw) : null;
    const list = Array.isArray(payload?.violations)
      ? payload.violations
      : (payload && payload.api ? [payload] : []);
    const meta = {
      side: payload?.side || 'client',
      runtime: payload?.runtime || 'window',
      pageUrl: payload?.url || context.request.headers.get('referer') || '',
      ua: context.request.headers.get('user-agent') || '',
      colo: context.request.cf?.colo || '',
    };
    for (const v of list) {
      console.log(JSON.stringify({
        kind: 'STORAGE_VIOLATION',
        ...meta,
        ts: v?.ts || new Date().toISOString(),
        api: v?.api || 'unknown',
        op: v?.op || 'unknown',
        key: v?.key ?? null,
        caller: v?.caller || '',
        stack: v?.stack || '',
      }));
    }
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  } catch (err) {
    console.log(JSON.stringify({
      kind: 'STORAGE_VIOLATION_PARSE_ERR',
      err: err?.message || String(err),
    }));
    return new Response(null, { status: 400, headers: CORS_HEADERS });
  }
}
