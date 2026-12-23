// site/js/yew/wisp-http.js
// Zero-trust browser HTTP client over Wisp v1 + Epoxy-TLS (rustls in WASM).
// Provides both standard wispFetch() (for GitHub Device Flow OAuth, etc.) and
// an isomorphic-git compatible `http` plugin (eliminating plaintext CORS proxies).

const EPOXY_JS_URL   = 'https://cdn.jsdelivr.net/npm/@mercuryworkshop/epoxy-tls@2.1.20-1/full/epoxy.js';
const EPOXY_WASM_URL = 'https://cdn.jsdelivr.net/npm/@mercuryworkshop/epoxy-tls@2.1.20-1/full/epoxy.wasm';

const WISP_ENABLED_KEY = 'ueue.gitTransport'; // 'cors' (v1) | 'wisp' (v2)
const WISP_URL_KEY     = 'ueue.wispUrl';

export function getDefaultWispUrl() {
  if (typeof location === 'undefined') return 'wss://ueue.7ur.it/api/wisp';
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  // Local dev-server.py doesn't have CF sockets; point local dev to prod relay unless overridden
  if (location.hostname === '127.0.0.1' || location.hostname === 'localhost') {
    return 'wss://ueue.7ur.it/api/wisp';
  }
  return `${proto}//${location.host}/api/wisp`;
}

export function getWispUrl() {
  try {
    const saved = (localStorage.getItem(WISP_URL_KEY) || '').trim();
    if (saved) return saved;
  } catch {}
  return getDefaultWispUrl();
}

export function setWispUrl(url) {
  try {
    const clean = (url || '').trim();
    if (clean) localStorage.setItem(WISP_URL_KEY, clean);
    else localStorage.removeItem(WISP_URL_KEY);
  } catch {}
  resetClient();
}

export function getGitTransportMode() {
  try {
    return localStorage.getItem(WISP_ENABLED_KEY) === 'wisp' ? 'wisp' : 'cors';
  } catch {
    return 'cors';
  }
}

export function setGitTransportMode(mode) {
  try {
    localStorage.setItem(WISP_ENABLED_KEY, mode === 'wisp' ? 'wisp' : 'cors');
  } catch {}
}

let epoxyModPromise = null;
let cachedClient = null;
let cachedClientUrl = '';
let clientInitPromise = null;
let clientInitUrl = '';
let lastEpoxyLoadMs = 0;
let testEpoxyLoader = null;

export function _setEpoxyLoaderForTest(fn) {
  testEpoxyLoader = fn || null;
  epoxyModPromise = null;
  resetClient();
}

async function loadEpoxy() {
  if (testEpoxyLoader) return testEpoxyLoader();
  if (!epoxyModPromise) {
    const t0 = Date.now();
    epoxyModPromise = (async () => {
      const mod = await import(EPOXY_JS_URL);
      await mod.default(EPOXY_WASM_URL);
      lastEpoxyLoadMs = Date.now() - t0;
      return mod;
    })().catch(err => {
      epoxyModPromise = null;
      throw err;
    });
  }
  return epoxyModPromise;
}

export function resetClient(expectedClient = null) {
  if (expectedClient && cachedClient && cachedClient !== expectedClient) {
    // Another request already replaced cachedClient with a fresh instance; don't clobber it!
    expectedClient._detached = true;
    if ((expectedClient._refs || 0) <= 0) {
      try { expectedClient.free?.(); } catch {}
    }
    return;
  }
  clientInitPromise = null;
  clientInitUrl = '';
  if (cachedClient) {
    const old = cachedClient;
    cachedClient = null;
    cachedClientUrl = '';
    old._detached = true;
    // NEVER call free() while other requests are still in-flight on this WASM EpoxyClient!
    if ((old._refs || 0) <= 0) {
      try { old.free?.(); } catch {}
    }
  }
}

function retainClient(client) {
  if (client) client._refs = (client._refs || 0) + 1;
}

function releaseClient(client) {
  if (!client) return;
  client._refs = Math.max(0, (client._refs || 1) - 1);
  if (client._detached && client._refs === 0) {
    try { client.free?.(); } catch {}
  }
}

async function getClient(wispUrl = getWispUrl()) {
  if (cachedClient && cachedClientUrl === wispUrl) return cachedClient;
  if (clientInitPromise && clientInitUrl === wispUrl) return clientInitPromise;
  resetClient();
  clientInitUrl = wispUrl;
  clientInitPromise = (async () => {
    const { EpoxyClient, EpoxyClientOptions } = await loadEpoxy();
    const opts = new EpoxyClientOptions();
    opts.wisp_v2 = false; // Wisp v1
    opts.redirect_limit = 5;
    const client = new EpoxyClient(wispUrl, opts);
    client._refs = 0;
    client._detached = false;
    cachedClient = client;
    cachedClientUrl = wispUrl;
    return client;
  })().finally(() => {
    clientInitPromise = null;
    clientInitUrl = '';
  });
  return clientInitPromise;
}

/**
 * End-to-end encrypted fetch() through Wisp + Epoxy-TLS (rustls in WASM).
 */
let nextWispReqId = 1;
const inFlightWisp = new Map(); // id -> { method, target, startedAt }

export function getInFlightWisp() {
  const now = Date.now();
  return Array.from(inFlightWisp.values()).map(r => ({
    ...r,
    elapsedMs: now - r.startedAt,
  }));
}

async function readResponseBytes(res) {
  if (!res?.body || typeof res.body.getReader !== 'function') {
    return new Uint8Array(await res.arrayBuffer());
  }
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value && value.byteLength > 0) {
        const u8 = value instanceof Uint8Array ? value : new Uint8Array(value);
        chunks.push(u8);
        total += u8.byteLength;
      }
    }
  } finally {
    try { reader.releaseLock(); } catch {}
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

async function executeWithClient(client, url, options, readArrayBuffer) {
  retainClient(client);
  try {
    // EpoxyClient.fetch expects a plain Record<string, string> headers object (NOT a Headers instance!).
    // Send Connection: close so idle HTTP/1.1 sockets never pile up against Cloudflare's 6-socket cap.
    const rawHeaders = options?.headers;
    const plainHeaders = rawHeaders instanceof Headers
      ? Object.fromEntries(rawHeaders.entries())
      : { ...(rawHeaders || {}) };
    if (!Object.keys(plainHeaders).some(k => k.toLowerCase() === 'connection')) {
      plainHeaders.Connection = 'close';
    }
    const fetchOpts = { ...options, headers: plainHeaders };
    const res = await client.fetch(url, fetchOpts);
    // ALWAYS read the full body via ReadableStream reader BEFORE releasing client!
    // Otherwise a sibling resetClient() can call client.free() while the caller is still
    // awaiting res.text()/res.json(), hanging the WASM ReadableStream forever.
    // Reading via getReader() also prevents Chromium Blink from masking stream errors as "Failed to fetch".
    const buf = await readResponseBytes(res);
    if (readArrayBuffer) return { res, buf };
    const status = res.status;
    const nullBody = status === 101 || status === 204 || status === 205 || status === 304 ||
      (options?.method || '').toUpperCase() === 'HEAD';
    const detached = new Response(nullBody ? null : buf, {
      status,
      statusText: res.statusText || '',
      headers: res.headers,
    });
    return { res: detached, buf: null };
  } finally {
    releaseClient(client);
  }
}

export async function wispFetch(url, options = {}, wispUrl = getWispUrl(), { _readArrayBuffer = false } = {}) {
  const t0 = Date.now();
  const reqId = nextWispReqId++;
  const method = (options?.method || 'GET').toUpperCase();
  let shortTarget = url;
  try { const u = new URL(url); shortTarget = `${u.host}${u.pathname}`; } catch {}
  const dbg = typeof window !== 'undefined' ? window.yew?.debug : null;
  const emit = (line) => {
    if (dbg?.logOp) dbg.logOp(line);
    else if (typeof self !== 'undefined' && typeof self.__ueueWorkerDiag === 'function') self.__ueueWorkerDiag(line);
  };
  const emitWispState = (phase) => {
    if (typeof globalThis !== 'undefined' && typeof globalThis.__ueueWorkerEmit === 'function') {
      globalThis.__ueueWorkerEmit({ type: 'wisp-flight', phase, reqId, method, target: shortTarget, startedAt: t0 });
    }
  };
  inFlightWisp.set(reqId, { method, target: shortTarget, startedAt: t0 });
  emit(`WISP -> ${method} ${shortTarget}`);
  emitWispState('start');
  const wasCold = !cachedClient || cachedClientUrl !== wispUrl;
  try {
    const tc0 = Date.now();
    const client = await getClient(wispUrl);
    const clientMs = Date.now() - tc0;
    try {
      const tf0 = Date.now();
      const { res, buf } = await executeWithClient(client, url, options, _readArrayBuffer);
      const fetchMs = Date.now() - tf0;
      const ms = Date.now() - t0;
      emit(`WISP ${method} ${shortTarget} -> ${res.status} (${ms}ms: client=${clientMs}ms${wasCold ? `[wasm=${lastEpoxyLoadMs}ms]` : ''}, fetch=${fetchMs}ms)`);
      dbg?.recordSlot?.('wisp', { status: 'ok', durationMs: ms, detail: `${res.status} ${shortTarget}` });
      return _readArrayBuffer ? { res, buf } : res;
    } catch (err) {
      const errMsg = err?.message || String(err);
      // Never blindly retry a non-idempotent git-receive-pack POST unless it failed before/during send (MuxTaskEnded/Connect/SendRequest+BrokenPipe)
      const isReceivePack = method === 'POST' && shortTarget.includes('git-receive-pack');
      const failedBeforeSend = /MuxTaskEnded|Connect|SendRequest.*BrokenPipe|broken pipe/i.test(errMsg);
      if (isReceivePack && !failedBeforeSend) {
        const ms = Date.now() - t0;
        // Detach the failed client so a dead WebSocket never poisons the next request
        resetClient(client);
        emit(`WISP ERR ${method} ${shortTarget} (${ms}ms, no-retry): ${errMsg}`);
        dbg?.recordSlot?.('wisp', { status: 'error', durationMs: ms, detail: `${shortTarget}: ${errMsg}` });
        throw err;
      }
      emit(`WISP retry ${method} ${shortTarget}: ${errMsg}`);
      // Detach ONLY the failed client (without freeing it while sibling requests are still using it!)
      resetClient(client);
      try {
        const retryClient = await getClient(wispUrl);
        const { res, buf } = await executeWithClient(retryClient, url, options, _readArrayBuffer);
        const ms = Date.now() - t0;
        emit(`WISP ${method} ${shortTarget} -> ${res.status} (${ms}ms, retry)`);
        dbg?.recordSlot?.('wisp', { status: 'ok', durationMs: ms, detail: `${res.status} ${shortTarget} (retry)` });
        return _readArrayBuffer ? { res, buf } : res;
      } catch (err2) {
        const ms = Date.now() - t0;
        emit(`WISP ERR ${method} ${shortTarget} (${ms}ms): ${err2?.message || err2}`);
        dbg?.recordSlot?.('wisp', { status: 'error', durationMs: ms, detail: `${shortTarget}: ${err2?.message || err2}` });
        throw err2;
      }
    }
  } finally {
    inFlightWisp.delete(reqId);
    emitWispState('end');
  }
}

async function collectBody(body) {
  if (!body) return undefined;
  if (typeof body === 'string' || body instanceof Uint8Array || body instanceof ArrayBuffer) {
    return body;
  }
  const chunks = [];
  let total = 0;
  for await (const chunk of body) {
    const u8 = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
    chunks.push(u8);
    total += u8.byteLength;
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

/**
 * Creates an isomorphic-git compatible `http` plugin backed by Wisp + Epoxy-TLS.
 * Drop-in replacement for `GitHttp` + `corsProxy` (no plaintext CORS proxy needed!).
 */
export function createWispGitHttp(wispUrl = getWispUrl()) {
  return {
    async request({ url, method = 'GET', headers = {}, body = undefined }) {
      const collected = await collectBody(body);
      const fetchOpts = { method, headers };
      if (collected !== undefined && method !== 'GET' && method !== 'HEAD') {
        fetchOpts.body = collected;
      }
      const { res, buf } = await wispFetch(url, fetchOpts, wispUrl, { _readArrayBuffer: true });
      const resHeaders = {};
      if (res.headers && typeof res.headers.forEach === 'function') {
        res.headers.forEach((v, k) => { resHeaders[k.toLowerCase()] = v; });
      }
      return {
        url: res.url || url,
        method,
        statusCode: res.status,
        statusMessage: res.statusText || '',
        headers: resHeaders,
        body: (async function* () { if (buf.byteLength > 0) yield buf; })(),
      };
    },
  };
}
