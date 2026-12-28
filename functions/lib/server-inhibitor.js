// functions/lib/server-inhibitor.js
// Zero-authorization runtime storage & cache inhibitor for Cloudflare Pages Functions.
// Locks down globalThis.caches (non-configurable) and wraps KV / D1 / R2 bindings on context.env,
// blocking ALL server-side cache/storage access and emitting structured JSON provenance to
// Cloudflare Workers logs (`STORAGE_VIOLATION`) for live `wrangler pages deployment tail`.

let globalCachesLocked = false;
let activeReqUrl = '';
let activeReqMethod = '';
let activeBlockedCount = 0;

function parseStack(err) {
  const raw = String(err?.stack || '');
  const lines = raw
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('Error') && !l.includes('server-inhibitor.js'));
  return {
    caller: lines[0] || '',
    stack: lines.slice(0, 8).join('\n'),
  };
}

function recordAndThrow(api, op, key, reqMeta = null) {
  activeBlockedCount++;
  const { caller, stack } = parseStack(new Error());
  const url = reqMeta?.url || activeReqUrl || '';
  const method = reqMeta?.method || activeReqMethod || '';
  const keyStr = key !== undefined && key !== null ? String(key).slice(0, 200) : null;
  console.log(JSON.stringify({
    kind: 'STORAGE_VIOLATION',
    side: 'server',
    runtime: 'cloudflare-pages',
    ts: new Date().toISOString(),
    method,
    pageUrl: url,
    api,
    op,
    key: keyStr,
    caller,
    stack,
  }));
  throw new Error(`[SERVER_INHIBITOR] Blocked ${api}.${op}${keyStr ? `(${keyStr})` : ''} — no server cache/storage is authorized`);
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
      if (prop === 'then') return undefined; // never look like a Promise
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
      if (key === 'ASSETS') continue; // static asset fetcher is NOT a cache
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
