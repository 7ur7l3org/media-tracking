// site/js/yew/storage-inhibitor.js
// Zero-authorization runtime storage & cache inhibitor for Window, SharedWorker, and ServiceWorker.
// Must load FIRST before any other script. Locks down localStorage, sessionStorage, indexedDB,
// caches, and document.cookie (non-configurable), blocks ALL reads/writes with safe empty no-ops
// (no uncaught crashes so downstream code keeps running and every storage touch is exposed),
// and phones home every violation with exact stack provenance via 5s debounced POST /api/yew/telemetry.

(function installStorageInhibitor() {
  if (globalThis.__ueueStorageInhibitorInstalled) return;
  globalThis.__ueueStorageInhibitorInstalled = true;

  const TELEMETRY_URL = '/api/yew/telemetry';
  const DEBOUNCE_MS = 5000;

  const runtime =
    typeof ServiceWorkerGlobalScope !== 'undefined' && globalThis instanceof ServiceWorkerGlobalScope
      ? 'service-worker'
      : typeof SharedWorkerGlobalScope !== 'undefined' && globalThis instanceof SharedWorkerGlobalScope
        ? 'shared-worker'
        : typeof WorkerGlobalScope !== 'undefined' && globalThis instanceof WorkerGlobalScope
          ? 'worker'
          : 'window';

  const nativeFetch = typeof globalThis.fetch === 'function' ? globalThis.fetch.bind(globalThis) : null;
  const nativeSendBeacon =
    typeof navigator !== 'undefined' && typeof navigator.sendBeacon === 'function'
      ? navigator.sendBeacon.bind(navigator)
      : null;

  const pending = [];
  let flushTimer = null;

  function parseStack(err) {
    const raw = String(err?.stack || '');
    const lines = raw
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith('Error') && !l.includes('storage-inhibitor.js'));
    return {
      caller: lines[0] || '',
      stack: lines.slice(0, 8).join('\n'),
    };
  }

  function flushViolations(useBeacon = false) {
    if (flushTimer !== null) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    if (!pending.length) return;
    const batch = pending.splice(0, pending.length);
    const body = JSON.stringify({
      side: 'client',
      runtime,
      url: typeof location !== 'undefined' ? location.href : '',
      violations: batch,
    });
    try {
      if (useBeacon && nativeSendBeacon) {
        const blob = new Blob([body], { type: 'application/json' });
        if (nativeSendBeacon(TELEMETRY_URL, blob)) return;
      }
      if (nativeFetch) {
        nativeFetch(TELEMETRY_URL, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body,
          keepalive: true,
        }).catch(() => {});
      }
    } catch {}
  }

  function scheduleFlush() {
    if (flushTimer !== null) clearTimeout(flushTimer);
    flushTimer = setTimeout(() => flushViolations(false), DEBOUNCE_MS);
  }

  function recordViolation(api, op, key) {
    const { caller, stack } = parseStack(new Error());
    const entry = {
      ts: new Date().toISOString(),
      api,
      op,
      key: key !== undefined && key !== null ? String(key).slice(0, 200) : null,
      caller,
      stack,
    };
    pending.push(entry);
    scheduleFlush();
    try {
      console.warn(`[STORAGE_INHIBITOR:${runtime}] BLOCKED ${api}.${op}(${entry.key ?? ''}) @ ${caller}`);
    } catch {}
    return entry;
  }

  function makeStorageProxy(apiName) {
    const target = Object.create(null);
    return new Proxy(target, {
      get(_t, prop) {
        if (prop === Symbol.toStringTag) return 'BlockedStorage';
        const op = String(prop);
        if (op === 'getItem' || op === 'key') {
          return function (k) { recordViolation(apiName, op, k); return null; };
        }
        if (op === 'setItem' || op === 'removeItem') {
          return function (k) { recordViolation(apiName, op, k); };
        }
        if (op === 'clear') {
          return function () { recordViolation(apiName, 'clear', null); };
        }
        if (op === 'length') {
          recordViolation(apiName, 'length', null);
          return 0;
        }
        recordViolation(apiName, `get:${op}`, op);
        return undefined;
      },
      set(_t, prop) {
        recordViolation(apiName, `set:${String(prop)}`, String(prop));
        return true;
      },
      deleteProperty(_t, prop) {
        recordViolation(apiName, `delete:${String(prop)}`, String(prop));
        return true;
      },
      ownKeys() {
        recordViolation(apiName, 'ownKeys', null);
        return [];
      },
    });
  }

  function makeBlockedIdbRequest(op, dbName) {
    const err = new Error(`[STORAGE_INHIBITOR] Blocked indexedDB.${op}(${dbName || ''})`);
    const listeners = { error: [] };
    const req = {
      result: undefined,
      error: err,
      readyState: 'pending',
      source: null,
      transaction: null,
      onerror: null,
      onsuccess: null,
      onupgradeneeded: null,
      onblocked: null,
      addEventListener(type, fn) {
        if (listeners[type]) listeners[type].push(fn);
      },
      removeEventListener(type, fn) {
        if (listeners[type]) listeners[type] = listeners[type].filter((f) => f !== fn);
      },
    };
    queueMicrotask(() => {
      req.readyState = 'done';
      const ev = { type: 'error', target: req, currentTarget: req, preventDefault() {}, stopPropagation() {} };
      try { if (typeof req.onerror === 'function') req.onerror(ev); } catch {}
      for (const fn of listeners.error) { try { fn(ev); } catch {} }
    });
    return req;
  }

  function makeIndexedDbProxy() {
    return new Proxy(Object.create(null), {
      get(_t, prop) {
        if (prop === Symbol.toStringTag) return 'BlockedIDBFactory';
        const op = String(prop);
        if (op === 'databases') {
          return function () { recordViolation('indexedDB', 'databases', null); return Promise.resolve([]); };
        }
        if (op === 'cmp') {
          return function () { recordViolation('indexedDB', 'cmp', null); return 0; };
        }
        return function (dbName) {
          recordViolation('indexedDB', op, dbName);
          return makeBlockedIdbRequest(op, dbName);
        };
      },
    });
  }

  function makeDummyCache(cacheName) {
    return {
      match(req) { recordViolation(`caches(${cacheName})`, 'match', typeof req === 'string' ? req : req?.url); return Promise.resolve(undefined); },
      matchAll(req) { recordViolation(`caches(${cacheName})`, 'matchAll', typeof req === 'string' ? req : req?.url); return Promise.resolve([]); },
      put(req) { recordViolation(`caches(${cacheName})`, 'put', typeof req === 'string' ? req : req?.url); return Promise.resolve(undefined); },
      add(req) { recordViolation(`caches(${cacheName})`, 'add', typeof req === 'string' ? req : req?.url); return Promise.resolve(undefined); },
      addAll() { recordViolation(`caches(${cacheName})`, 'addAll', null); return Promise.resolve(undefined); },
      delete(req) { recordViolation(`caches(${cacheName})`, 'delete', typeof req === 'string' ? req : req?.url); return Promise.resolve(false); },
      keys() { recordViolation(`caches(${cacheName})`, 'keys', null); return Promise.resolve([]); },
    };
  }

  function makeCachesProxy() {
    return new Proxy(Object.create(null), {
      get(_t, prop) {
        if (prop === Symbol.toStringTag) return 'BlockedCacheStorage';
        const op = String(prop);
        if (op === 'open') {
          return function (name) { recordViolation('caches', 'open', name); return Promise.resolve(makeDummyCache(name || '')); };
        }
        if (op === 'match') {
          return function (req) { recordViolation('caches', 'match', typeof req === 'string' ? req : req?.url); return Promise.resolve(undefined); };
        }
        if (op === 'keys') {
          return function () { recordViolation('caches', 'keys', null); return Promise.resolve([]); };
        }
        if (op === 'has' || op === 'delete') {
          return function (name) { recordViolation('caches', op, name); return Promise.resolve(false); };
        }
        return function (arg) {
          recordViolation('caches', op, typeof arg === 'string' ? arg : (arg?.url || null));
          return Promise.resolve(undefined);
        };
      },
    });
  }

  function lockGlobal(name, value) {
    try {
      Object.defineProperty(globalThis, name, {
        value,
        writable: false,
        configurable: false,
        enumerable: true,
      });
    } catch (err) {
      try { console.error(`[STORAGE_INHIBITOR:${runtime}] Failed to lock global ${name}:`, err); } catch {}
    }
  }

  if ('localStorage' in globalThis) lockGlobal('localStorage', makeStorageProxy('localStorage'));
  if ('sessionStorage' in globalThis) lockGlobal('sessionStorage', makeStorageProxy('sessionStorage'));
  if ('indexedDB' in globalThis) lockGlobal('indexedDB', makeIndexedDbProxy());
  if ('caches' in globalThis) lockGlobal('caches', makeCachesProxy());

  if (typeof Document !== 'undefined' && Document.prototype) {
    try {
      Object.defineProperty(Document.prototype, 'cookie', {
        get() { recordViolation('document.cookie', 'get', null); return ''; },
        set(val) { recordViolation('document.cookie', 'set', String(val || '').split('=')[0]); },
        configurable: false,
      });
    } catch {}
  }

  if (typeof globalThis.addEventListener === 'function' && runtime === 'window') {
    globalThis.addEventListener('pagehide', () => flushViolations(true));
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'hidden') flushViolations(true);
      });
    }
  }
})();
