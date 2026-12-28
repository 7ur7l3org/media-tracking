// site/js/yew/storage-inhibitor.js
// Zero-authorization runtime storage & cache inhibitor for Window, SharedWorker, and ServiceWorker.
// Must load FIRST before any other script. Locks down localStorage, sessionStorage, indexedDB,
// caches, and document.cookie (non-configurable), blocks ALL access, and phones home every
// violation with exact stack provenance via 5-second debounced POST /api/yew/telemetry.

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

  // Capture native transport references before anything can tamper with them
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

  function recordAndThrow(api, op, key) {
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
    throw new Error(`[STORAGE_INHIBITOR] Blocked ${api}.${op}${entry.key ? `(${entry.key})` : ''} — no storage/cache is authorized`);
  }

  function makeStorageProxy(apiName) {
    const target = Object.create(null);
    return new Proxy(target, {
      get(_t, prop) {
        if (prop === Symbol.toStringTag) return 'BlockedStorage';
        const op = String(prop);
        if (op === 'getItem' || op === 'setItem' || op === 'removeItem' || op === 'key') {
          return function (k) {
            recordAndThrow(apiName, op, k);
          };
        }
        if (op === 'clear') {
          return function () {
            recordAndThrow(apiName, 'clear', null);
          };
        }
        if (op === 'length') {
          recordAndThrow(apiName, 'length', null);
        }
        recordAndThrow(apiName, `get:${op}`, op);
      },
      set(_t, prop) {
        recordAndThrow(apiName, `set:${String(prop)}`, String(prop));
      },
      deleteProperty(_t, prop) {
        recordAndThrow(apiName, `delete:${String(prop)}`, String(prop));
      },
      ownKeys() {
        recordAndThrow(apiName, 'ownKeys', null);
      },
    });
  }

  function makeIndexedDbProxy() {
    return new Proxy(Object.create(null), {
      get(_t, prop) {
        if (prop === Symbol.toStringTag) return 'BlockedIDBFactory';
        const op = String(prop);
        return function (dbName) {
          recordAndThrow('indexedDB', op, dbName);
        };
      },
    });
  }

  function makeCachesProxy() {
    return new Proxy(Object.create(null), {
      get(_t, prop) {
        if (prop === Symbol.toStringTag) return 'BlockedCacheStorage';
        const op = String(prop);
        return function (arg) {
          const key = typeof arg === 'string' ? arg : (arg?.url || null);
          recordAndThrow('caches', op, key);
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
      try {
        console.error(`[STORAGE_INHIBITOR:${runtime}] Failed to lock global ${name}:`, err);
      } catch {}
    }
  }

  if ('localStorage' in globalThis) lockGlobal('localStorage', makeStorageProxy('localStorage'));
  if ('sessionStorage' in globalThis) lockGlobal('sessionStorage', makeStorageProxy('sessionStorage'));
  if ('indexedDB' in globalThis) lockGlobal('indexedDB', makeIndexedDbProxy());
  if ('caches' in globalThis) lockGlobal('caches', makeCachesProxy());

  // Lock document.cookie on Window too
  if (typeof Document !== 'undefined' && Document.prototype) {
    try {
      Object.defineProperty(Document.prototype, 'cookie', {
        get() { recordAndThrow('document.cookie', 'get', null); },
        set(val) { recordAndThrow('document.cookie', 'set', String(val || '').split('=')[0]); },
        configurable: false,
      });
    } catch {}
  }

  // Ensure pending violations always flush on tab close / hide / reload
  if (typeof globalThis.addEventListener === 'function' && runtime === 'window') {
    globalThis.addEventListener('pagehide', () => flushViolations(true));
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'hidden') flushViolations(true);
      });
    }
  }
})();
