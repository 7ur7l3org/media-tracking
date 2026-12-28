// functions/lib/server-inhibitor.js
// Zero-authorization runtime storage & cache inhibitor for Cloudflare Pages Functions.
// Locks down globalThis.caches (non-configurable) and wraps KV / D1 / R2 bindings on context.env
// (exempting only ASSETS and the telemetry sink YEW_TELEMETRY_DB itself).
// Blocks ALL server-side cache/storage access and persists every violation into YEW_TELEMETRY_DB (D1).

let globalCachesLocked = false;
let activeReqUrl = '';
let activeReqMethod = '';
let activeReqColo = '';
let activeReqUa = '';
let activeTelemetryDb = null;
let activeWaitUntil = null;
let activeBlockedCount = 0;

function parseStack(err) {
  const raw = String(err?.stack || '');
  const lines = raw
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('Error') && !l.includes('server-inhibitor.js') && !l.includes('recordAndThrow') && !l.startsWith('at Proxy.'));
  return {
    caller: lines[0] || '',
    stack: lines.slice(0, 8).join('\n'),
  };
}

function persistViolation(row) {
  const db = activeTelemetryDb;
  if (!db?.prepare) return;
  const p = db
    .prepare(
      'INSERT INTO violations (ts, side, runtime, method, page_url, api, op, key, caller, stack, colo, ua) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
    )
    .bind(
      row.ts,
      row.side,
      row.runtime,
      row.method || '',
      row.pageUrl || '',
      row.api,
      row.op,
      row.key,
      row.caller || '',
      row.stack || '',
      row.colo || '',
      row.ua || ''
    )
    .run()
    .catch(() => {});
  if (typeof activeWaitUntil === 'function') {
    try { activeWaitUntil(p); } catch {}
  }
}

function recordAndThrow(api, op, key, reqMeta = null) {
  activeBlockedCount++;
  const { caller, stack } = parseStack(new Error());
  const row = {
    kind: 'STORAGE_VIOLATION',
    side: 'server',
    runtime: 'cloudflare-pages',
    ts: new Date().toISOString(),
    method: reqMeta?.method || activeReqMethod || '',
    pageUrl: reqMeta?.url || activeReqUrl || '',
    api,
    op,
    key: key !== undefined && key !== null ? String(key).slice(0, 200) : null,
    caller,
    stack,
    colo: activeReqColo || '',
    ua: activeReqUa || '',
  };
  console.log(JSON.stringify(row));
  persistViolation(row);
  throw new Error(`[SERVER_INHIBITOR] Blocked ${api}.${op}${row.key ? `(${row.key})` : ''} — no server cache/storage is authorized`);
}

function makeBlockedCacheProxy(apiName) {
  return new Proxy(Object.create(null), {
    get(_t, prop) {
      if (prop === Symbol.toStringTag) return 'BlockedCache';
      const op = String(prop);
      return function (arg) {
        const key = typeof arg === 'string' ? arg : (arg?.url || null);
        recordAndThrow(apiName, op, key);
      };
    },
  });
}

function makeBlockedCachesGlobal() {
  const defaultCache = makeBlockedCacheProxy('caches.default');
  return new Proxy(Object.create(null), {
    get(_t, prop) {
      if (prop === 'default') return defaultCache;
      if (prop === Symbol.toStringTag) return 'BlockedCacheStorage';
      const op = String(prop);
      return function (arg) {
        recordAndThrow('caches', op, typeof arg === 'string' ? arg : (arg?.url || null));
      };
    },
  });
}

export function makeBlockedBindingProxy(bindingName, reqMeta = null) {
  return new Proxy(Object.create(null), {
    get(_t, prop) {
      if (prop === Symbol.toStringTag) return 'BlockedBinding';
      if (prop === 'then') return undefined;
      const op = String(prop);
      return function (arg) {
        const key = typeof arg === 'string' ? arg : (arg?.prefix || arg?.key || null);
        recordAndThrow(`env.${bindingName}`, op, key, reqMeta);
      };
    },
  });
}

/**
 * Installs non-configurable globalThis.caches inhibitor once per isolate and wraps
 * storage bindings (YEW_CACHE / KV / D1 / R2) on context.env for the current request.
 */
export function installServerInhibitor(context) {
  activeReqUrl = context?.request?.url || '';
  activeReqMethod = context?.request?.method || '';
  activeReqColo = context?.request?.cf?.colo || '';
  activeReqUa = (context?.request?.headers?.get?.('user-agent') || '').slice(0, 160);
  activeTelemetryDb = context?.env?.YEW_TELEMETRY_DB || null;
  activeWaitUntil = typeof context?.waitUntil === 'function' ? context.waitUntil.bind(context) : null;
  activeBlockedCount = 0;

  if (!globalCachesLocked && typeof globalThis !== 'undefined') {
    globalCachesLocked = true;
    try {
      Object.defineProperty(globalThis, 'caches', {
        value: makeBlockedCachesGlobal(),
        writable: false,
        configurable: false,
        enumerable: true,
      });
    } catch (err) {
      console.log(JSON.stringify({
        kind: 'STORAGE_INHIBITOR_LOCK_ERR',
        side: 'server',
        global: 'caches',
        err: err?.message || String(err),
      }));
    }
  }

  const reqMeta = { url: activeReqUrl, method: activeReqMethod };
  const env = context?.env;
  if (env && typeof env === 'object') {
    for (const key of Object.keys(env)) {
      if (key === 'ASSETS' || key === 'YEW_TELEMETRY_DB') continue;
      const val = env[key];
      const looksLikeStorage =
        key === 'YEW_CACHE' ||
        (val && typeof val === 'object' && (
          typeof val.get === 'function' ||
          typeof val.put === 'function' ||
          typeof val.prepare === 'function'
        ));
      if (!looksLikeStorage) continue;
      try {
        Object.defineProperty(env, key, {
          value: makeBlockedBindingProxy(key, reqMeta),
          writable: false,
          configurable: true,
          enumerable: true,
        });
      } catch {}
    }
  }
}

export function getBlockedStorageCount() {
  return activeBlockedCount;
}
