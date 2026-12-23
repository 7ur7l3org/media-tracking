// functions/api/wisp.js
// Zero-trust Wisp v1 WebSocket-to-TCP relay for Cloudflare Pages Functions.
// Browser terminates TLS directly inside WASM (Epoxy-TLS / rustls) with the upstream host;
// this relay only ever sees encrypted ciphertext + destination host:port.
//
// Normal HTTP GET (no Upgrade: websocket) serves a human-readable info & self-hosting page.

import { connect } from 'cloudflare:sockets';

const PKT_CONNECT  = 0x01;
const PKT_DATA     = 0x02;
const PKT_CONTINUE = 0x03;
const PKT_CLOSE    = 0x04;

const STREAM_TCP = 0x01;

const CLOSE_UNKNOWN    = 0x01;
const CLOSE_VOLUNTARY  = 0x02;
const CLOSE_NETWORK    = 0x03;
const CLOSE_BLOCKED    = 0x43;
const CLOSE_INVALID    = 0x41;

const INITIAL_BUFFER = 127;

// Strict allowlist: only Git hosts & OAuth endpoints over port 443.
// (Prevents open-relay abuse while keeping GitHub, Codeberg, etc. working.)
const ALLOWED_HOSTS = new Set([
  'github.com',
  'api.github.com',
  'codeberg.org',
]);

function makeContinuePacket(streamId, remaining) {
  const buf = new ArrayBuffer(9);
  const view = new DataView(buf);
  view.setUint8(0, PKT_CONTINUE);
  view.setUint32(1, streamId, true);
  view.setUint32(5, remaining, true);
  return buf;
}

function makeClosePacket(streamId, reason) {
  const buf = new ArrayBuffer(6);
  const view = new DataView(buf);
  view.setUint8(0, PKT_CLOSE);
  view.setUint32(1, streamId, true);
  view.setUint8(5, reason);
  return buf;
}

function makeDataPacket(streamId, chunk) {
  const out = new Uint8Array(5 + chunk.byteLength);
  const view = new DataView(out.buffer);
  view.setUint8(0, PKT_DATA);
  view.setUint32(1, streamId, true);
  out.set(chunk, 5);
  return out.buffer;
}

function renderInfoHtml(url, env = {}) {
  const wsProto = url.protocol === 'https:' ? 'wss:' : 'ws:';
  const wsUrl = `${wsProto}//${url.host}${url.pathname}`;
  const hostsList = Array.from(ALLOWED_HOSTS).map(h => `<code>${h}:443</code>`).join(', ');
  const commitSha = (env.CF_PAGES_COMMIT_SHA || '').slice(0, 8);
  const srcLink = commitSha
    ? `https://github.com/7ur7l3org/media-tracking/blob/${env.CF_PAGES_COMMIT_SHA}/functions/api/wisp.js`
    : `https://github.com/7ur7l3org/media-tracking/blob/mistress/functions/api/wisp.js`;
  const commitBadge = commitSha
    ? ` · deployed commit: <a href="${srcLink}" target="_blank" rel="noopener"><code>${commitSha}</code></a>`
    : ` · <a href="${srcLink}" target="_blank" rel="noopener">source (functions/api/wisp.js)</a>`;
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>ueue Wisp Relay — Zero-Trust Encrypted Pipe</title>
  <style>
    :root{--bg:#0d0d0f;--surface:#141416;--border:#2a2a30;--text:#e8e8ec;--muted:#888890;--accent:#c9a96e;--accent2:#7c9cbc}
    *{box-sizing:border-box}
    body{margin:0 auto;max-width:760px;padding:2rem 1.25rem;background:var(--bg);color:var(--text);font:13.5px/1.6 ui-monospace,SFMono-Regular,Menlo,monospace}
    h1{font-family:Georgia,serif;font-weight:400;font-size:2rem;margin:0 0 0.5rem;color:#fff}
    h2{font-size:11px;letter-spacing:0.12em;text-transform:uppercase;color:var(--muted);margin:1.75rem 0 0.5rem}
    .card{background:var(--surface);border:1px solid var(--border);border-radius:4px;padding:1rem 1.15rem;margin-bottom:1rem}
    a{color:var(--accent2);text-decoration:none}a:hover{text-decoration:underline}
    code{background:#1c1c20;padding:0.12rem 0.35rem;border-radius:3px;color:var(--accent)}
    ul{margin:0.4rem 0 0;padding-left:1.25rem}li{margin:0.35rem 0}
    .muted{color:var(--muted);font-size:12px}
  </style>
</head>
<body>
  <h1>ueue Wisp Relay</h1>
  <p class="muted">Zero-trust Wisp v1 WebSocket-to-TCP relay · endpoint: <code>${wsUrl}</code>${commitBadge}</p>

  <div class="card">
    <strong>How zero-trust works here</strong>
    <p>Unlike a plaintext CORS proxy, this relay never terminates TLS. Your browser runs <strong>Epoxy-TLS (rustls in WebAssembly)</strong> and performs a real TLS handshake directly with <code>github.com</code>. This server only forwards encrypted TCP bytes and cannot read your GitHub token, OAuth codes, or private repository contents.</p>
    <p class="muted">Allowed destinations: ${hostsList}</p>
  </div>

  <h2>Bring Your Own Wisp Relay (Zero Lock-In)</h2>
  <div class="card">
    <p>You never have to trust this origin's relay. Any standard <strong>Wisp v1</strong> <code>wss://</code> endpoint works in <strong>ueue → Settings → Wisp Relay URL</strong>.</p>
    <ul>
      <li><strong>Self-host on Cloudflare Workers (free tier):</strong> <a href="https://github.com/MercuryWorkshop/wisp-server-workers" target="_blank" rel="noopener">MercuryWorkshop/wisp-server-workers</a> (uses <code>cloudflare:sockets</code>)</li>
      <li><strong>Self-host on Node / Rust / Python / VPS:</strong> <a href="https://github.com/MercuryWorkshop/wisp-protocol" target="_blank" rel="noopener">Wisp protocol &amp; server implementations</a> (<a href="https://github.com/MercuryWorkshop/epoxy-tls" target="_blank" rel="noopener">epoxy-tls</a>)</li>
      <li><strong>Public community relays:</strong> You can also point ueue at well-known public Wisp relays (e.g. <code>wss://wisp.mercurywork.shop/</code> or any community Wisp v1 server) — note that public relays are community-run and may occasionally rate-limit or go down, whereas self-hosting gives you dedicated availability.</li>
    </ul>
  </div>

  <p class="muted"><a href="/">← Back to ueue</a> · <a href="/test.html">Open test workbench</a></p>
</body>
</html>`;
}

export async function onRequest(context) {
  const { request, env } = context;
  const upgrade = request.headers.get('Upgrade') || '';

  if (upgrade.toLowerCase() !== 'websocket') {
    return new Response(renderInfoHtml(new URL(request.url), env), {
      status: 200,
      headers: {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'public, max-age=300',
      },
    });
  }

  const pair = new WebSocketPair();
  const client = pair[0];
  const server = pair[1];
  server.accept();

  let resolveClosed;
  const closedPromise = new Promise((r) => { resolveClosed = r; });
  if (typeof context.waitUntil === 'function') {
    context.waitUntil(closedPromise);
  }

  const streams = new Map(); // streamId -> { socket, writer, bufferRemaining, closed }
  const decoder = new TextDecoder();

  function safeSend(buf) {
    try {
      server.send(buf);
    } catch {}
  }

  async function closeStream(streamId, reason = CLOSE_VOLUNTARY, notifyClient = false) {
    const st = streams.get(streamId);
    if (st && !st.closed) {
      st.closed = true;
      streams.delete(streamId);
      try { await st.writer?.close?.(); } catch {}
      try { await st.socket?.close?.(); } catch {}
    }
    if (notifyClient) {
      safeSend(makeClosePacket(streamId, reason));
    }
  }

  server.addEventListener('message', async (event) => {
    try {
      if (event.data === 'ping') {
        safeSend('pong');
        return;
      }
      let raw = event.data;
      if (raw && typeof raw.arrayBuffer === 'function') {
        raw = await raw.arrayBuffer();
      }
      let bytes;
      if (ArrayBuffer.isView(raw)) {
        bytes = new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
      } else if (raw && typeof raw.byteLength === 'number') {
        bytes = new Uint8Array(raw);
      } else {
        safeSend(`diag:${typeof raw}:${raw?.constructor?.name || 'none'}`);
        return;
      }
      if (bytes.byteLength < 5) return;

      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      const type = view.getUint8(0);
      const streamId = view.getUint32(1, true);
      const payload = bytes.subarray(5);

      if (type === PKT_CONNECT) {
        if (streamId === 0 || payload.byteLength < 4 || streams.has(streamId)) {
          safeSend(makeClosePacket(streamId, CLOSE_INVALID));
          return;
        }
        const streamType = payload[0];
        const port = view.getUint16(6, true);
        const hostname = decoder.decode(payload.subarray(3)).trim().toLowerCase();

        if (streamType !== STREAM_TCP || port !== 443 || !ALLOWED_HOSTS.has(hostname)) {
          safeSend(makeClosePacket(streamId, CLOSE_BLOCKED));
          return;
        }

        try {
          const socket = connect({ hostname, port });
          const writer = socket.writable.getWriter();
          const st = { socket, writer, receivedCount: 0, closed: false };
          streams.set(streamId, st);

          // Pump upstream TCP bytes -> Wisp DATA frames
          (async () => {
            const reader = socket.readable.getReader();
            try {
              while (true) {
                const { done, value } = await reader.read();
                if (done) break;
                if (st.closed) break;
                if (value && value.byteLength > 0) {
                  safeSend(makeDataPacket(streamId, value));
                }
              }
              if (!st.closed) await closeStream(streamId, CLOSE_VOLUNTARY, true);
            } catch {
              if (!st.closed) await closeStream(streamId, CLOSE_NETWORK, true);
            } finally {
              try { reader.releaseLock(); } catch {}
            }
          })();
        } catch {
          safeSend(makeClosePacket(streamId, CLOSE_NETWORK));
        }
        return;
      }

      if (type === PKT_DATA) {
        const st = streams.get(streamId);
        if (!st || st.closed) return;
        st.receivedCount++;
        st.writer.write(payload).then(() => {
          if (st.closed) return;
          // Replenish flow-control window every 32 packets
          if (st.receivedCount >= 32) {
            st.receivedCount = 0;
            safeSend(makeContinuePacket(streamId, INITIAL_BUFFER));
          }
        }).catch(() => {
          closeStream(streamId, CLOSE_NETWORK, true);
        });
        return;
      }

      if (type === PKT_CLOSE) {
        closeStream(streamId, CLOSE_VOLUNTARY, false);
      }
    } catch {
      safeSend(makeClosePacket(0, CLOSE_UNKNOWN));
    }
  });

  const cleanupAll = () => {
    for (const id of Array.from(streams.keys())) {
      closeStream(id, CLOSE_UNKNOWN, false);
    }
    resolveClosed?.();
  };
  server.addEventListener('close', cleanupAll);
  server.addEventListener('error', cleanupAll);

  // Wisp v1 handshake: server sends initial CONTINUE on stream 0
  safeSend(makeContinuePacket(0, INITIAL_BUFFER));

  return new Response(null, { status: 101, webSocket: client });
}
