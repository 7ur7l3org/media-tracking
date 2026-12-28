// functions/api/yew/telemetry.js
// Persistent always-on violation telemetry sink + viewer backed by dedicated D1 (`YEW_TELEMETRY_DB`).
//   POST   /api/yew/telemetry       -> ingest client storage/cache violations into D1
//   GET    /api/yew/telemetry       -> live grouped summary + recent violations (HTML in browser, JSON for curl/?format=json)
//   DELETE /api/yew/telemetry       -> clear recorded violations for a fresh audit pass

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Cache-Control': 'no-store',
};

function esc(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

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
      ua: (context.request.headers.get('user-agent') || '').slice(0, 160),
      colo: context.request.cf?.colo || '',
    };

    const db = context?.env?.YEW_TELEMETRY_DB || null;
    const stmts = [];
    for (const v of list) {
      const row = {
        kind: 'STORAGE_VIOLATION',
        ...meta,
        ts: v?.ts || new Date().toISOString(),
        api: v?.api || 'unknown',
        op: v?.op || 'unknown',
        key: v?.key !== undefined && v?.key !== null ? String(v.key).slice(0, 200) : null,
        caller: v?.caller || '',
        stack: v?.stack || '',
      };
      console.log(JSON.stringify(row));
      if (db?.prepare) {
        stmts.push(
          db.prepare(
            'INSERT INTO violations (ts, side, runtime, method, page_url, api, op, key, caller, stack, colo, ua) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
          ).bind(
            row.ts,
            row.side,
            row.runtime,
            'CLIENT',
            row.pageUrl,
            row.api,
            row.op,
            row.key,
            row.caller,
            row.stack,
            row.colo,
            row.ua
          )
        );
      }
    }
    if (db && stmts.length) {
      await db.batch(stmts);
    }
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  } catch (err) {
    return new Response(JSON.stringify({ ok: false, error: err?.message || String(err) }), {
      status: 400,
      headers: { ...CORS_HEADERS, 'Content-Type': 'application/json; charset=utf-8' },
    });
  }
}

export async function onRequestDelete(context) {
  const db = context?.env?.YEW_TELEMETRY_DB || null;
  if (!db?.prepare) {
    return new Response(JSON.stringify({ ok: false, error: 'YEW_TELEMETRY_DB not bound' }), {
      status: 500,
      headers: { ...CORS_HEADERS, 'Content-Type': 'application/json; charset=utf-8' },
    });
  }
  await db.prepare('DELETE FROM violations').run();
  return new Response(JSON.stringify({ ok: true, cleared: true }), {
    status: 200,
    headers: { ...CORS_HEADERS, 'Content-Type': 'application/json; charset=utf-8' },
  });
}

export async function onRequestGet(context) {
  const db = context?.env?.YEW_TELEMETRY_DB || null;
  if (!db?.prepare) {
    return new Response(JSON.stringify({ ok: false, error: 'YEW_TELEMETRY_DB not bound' }), {
      status: 500,
      headers: { ...CORS_HEADERS, 'Content-Type': 'application/json; charset=utf-8' },
    });
  }

  const url = new URL(context.request.url);
  const limit = Math.max(1, Math.min(500, Number(url.searchParams.get('limit')) || 100));
  const sideFilter = url.searchParams.get('side') || '';
  const where = (sideFilter === 'client' || sideFilter === 'server') ? 'WHERE side = ?' : '';
  const bindArgs = where ? [sideFilter] : [];

  const [totalRes, groupedRes, recentRes] = await Promise.all([
    db.prepare(`SELECT COUNT(*) AS total FROM violations ${where}`).bind(...bindArgs).first(),
    db.prepare(
      `SELECT side, runtime, api, op, key, caller, COUNT(*) AS count, MAX(ts) AS last_ts
       FROM violations ${where}
       GROUP BY side, runtime, api, op, key, caller
       ORDER BY side ASC, count DESC, last_ts DESC
       LIMIT 200`
    ).bind(...bindArgs).all(),
    db.prepare(
      `SELECT id, ts, side, runtime, method, page_url, api, op, key, caller, stack, colo
       FROM violations ${where}
       ORDER BY id DESC
       LIMIT ?`
    ).bind(...bindArgs, limit).all(),
  ]);

  const total = totalRes?.total || 0;
  const grouped = groupedRes?.results || [];
  const recent = recentRes?.results || [];

  const accept = context.request.headers.get('accept') || '';
  const wantsHtml = url.searchParams.get('format') === 'html' || (url.searchParams.get('format') !== 'json' && accept.includes('text/html'));

  if (!wantsHtml) {
    return new Response(JSON.stringify({ ok: true, total, grouped, recent }, null, 2), {
      status: 200,
      headers: { ...CORS_HEADERS, 'Content-Type': 'application/json; charset=utf-8' },
    });
  }

  const groupRows = grouped.map((g) => `
    <tr>
      <td><span class="badge ${g.side === 'client' ? 'b-cli' : 'b-srv'}">${esc(g.side)}</span></td>
      <td>${esc(g.runtime)}</td>
      <td><strong>${esc(g.count)}×</strong></td>
      <td><code>${esc(g.api)}.${esc(g.op)}</code></td>
      <td><code>${esc(g.key || '')}</code></td>
      <td class="caller"><code>${esc(g.caller || '')}</code></td>
      <td class="ts">${esc((g.last_ts || '').replace('T', ' ').slice(0, 19))}</td>
    </tr>`).join('');

  const recentRows = recent.map((r) => `
    <tr>
      <td class="ts">${esc((r.ts || '').replace('T', ' ').slice(11, 19))}</td>
      <td><span class="badge ${r.side === 'client' ? 'b-cli' : 'b-srv'}">${esc(r.side)}</span></td>
      <td><code>${esc(r.api)}.${esc(r.op)}(${esc(r.key || '')})</code></td>
      <td class="caller">
        <details><summary><code>${esc(r.caller || '(no stack)')}</code></summary><pre>${esc(r.stack || '')}</pre></details>
      </td>
      <td class="url">${esc(r.page_url || '')}</td>
    </tr>`).join('');

  const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>ueue Storage Violation Telemetry (${total})</title>
<style>
  body { background:#111; color:#e6e6e6; font-family:ui-monospace,SFMono-Regular,Menlo,monospace; font-size:13px; margin:0; padding:16px; }
  h1,h2 { font-weight:600; margin:16px 0 8px; }
  .bar { display:flex; gap:12px; flex-wrap:wrap; align-items:center; margin-bottom:14px; }
  a { color:#7cb7ff; }
  table { width:100%; border-collapse:collapse; margin-bottom:24px; }
  th,td { border:1px solid #2b2b2b; padding:6px 8px; text-align:left; vertical-align:top; }
  th { background:#1a1a1a; position:sticky; top:0; }
  code { color:#f0d080; word-break:break-all; }
  .caller code { color:#9ad1a0; }
  .url { color:#999; word-break:break-all; max-width:260px; }
  .ts { white-space:nowrap; color:#aaa; }
  .badge { padding:2px 6px; border-radius:3px; font-size:11px; font-weight:700; }
  .b-cli { background:#2a4d8f; color:#fff; }
  .b-srv { background:#7a2e2e; color:#fff; }
  pre { margin:6px 0 0; white-space:pre-wrap; font-size:11px; color:#ccc; }
</style>
</head>
<body>
  <h1>ueue Storage / Cache Violation Telemetry</h1>
  <div class="bar">
    <span>Total recorded: <strong>${total}</strong></span>
    <a href="?">All</a>
    <a href="?side=client">Client only</a>
    <a href="?side=server">Server only</a>
    <a href="?format=json">JSON</a>
    <a href="">↻ Refresh</a>
  </div>
  <h2>Grouped Signatures (${grouped.length})</h2>
  <table>
    <thead><tr><th>Side</th><th>Runtime</th><th>Count</th><th>API.op</th><th>Key</th><th>Caller</th><th>Last Seen (UTC)</th></tr></thead>
    <tbody>${groupRows || '<tr><td colspan="7">No violations recorded yet.</td></tr>'}</tbody>
  </table>
  <h2>Recent Events (latest ${recent.length})</h2>
  <table>
    <thead><tr><th>Time</th><th>Side</th><th>Call</th><th>Stack</th><th>Page URL</th></tr></thead>
    <tbody>${recentRows || '<tr><td colspan="5">No events yet.</td></tr>'}</tbody>
  </table>
</body>
</html>`;

  return new Response(html, {
    status: 200,
    headers: { ...CORS_HEADERS, 'Content-Type': 'text/html; charset=utf-8' },
  });
}
