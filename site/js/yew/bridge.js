// site/js/yew/bridge.js
// Browser adapter wiring pure ES modules into window.yew + IndexedDB SWR cache.

import { getConfig, setVersionOverride } from './config.js';
import { createTransport } from './transport.js';
import { createSparqlClient } from './sparql.js';
import { createHierarchyService, pickLabel } from './hierarchy.js';
import { createCoverArtService } from './cover-art.js';
import { initDebugHud, nukeAllCaches } from './debug-hud.js';
import * as wisp from './wisp-http.js';
import * as githubAuth from './github-auth.js';
import * as settingsSync from './settings-sync.js';
import * as repos from './repos.js';
import * as router from './router.js';
import * as render from './render.js';
import * as repoClient from './repo-client.js';
import * as session from './session.js';
import * as boot from './boot.js';
import { createMagicResolver, classifyMagicQuery, normalizeMagicInput } from './magic.js';

function createIndexedDBSwrCache({ freshMs, maxStaleMs }) {
  const DB_NAME = 'yewSwrCache';
  const STORE = 'entries';
  let dbPromise = null;

  function openDB() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, 1);
      req.onerror = (e) => reject(e.target.error);
      req.onsuccess = (e) => {
        const db = e.target.result;
        db.onversionchange = () => { db.close(); dbPromise = null; };
        resolve(db);
      };
      req.onupgradeneeded = (e) => {
        const db = e.target.result;
        if (!db.objectStoreNames.contains(STORE)) {
          db.createObjectStore(STORE, { keyPath: 'key' });
        }
      };
    });
    return dbPromise;
  }

  return {
    async get(key) {
      try {
        const db = await openDB();
        return await new Promise((resolve) => {
          const tx = db.transaction(STORE, 'readonly');
          const req = tx.objectStore(STORE).get(key);
          req.onsuccess = () => {
            const entry = req.result;
            if (!entry) return resolve(null);
            const ageMs = Date.now() - entry.timestamp;
            if (ageMs <= freshMs) return resolve({ fresh: true, stale: false, ageMs, data: entry.data });
            if (ageMs <= maxStaleMs) return resolve({ fresh: false, stale: true, ageMs, data: entry.data });
            resolve(null);
          };
          req.onerror = () => resolve(null);
        });
      } catch {
        return null;
      }
    },
    async set(key, data) {
      try {
        const db = await openDB();
        await new Promise((resolve) => {
          const tx = db.transaction(STORE, 'readwrite');
          tx.objectStore(STORE).put({ key, timestamp: Date.now(), data });
          tx.oncomplete = () => resolve();
          tx.onerror = () => resolve();
        });
      } catch {
        // ignore quota/private-mode errors
      }
    },
  };
}

const METRICS_KEY = 'ueue.metrics.v1';
let debug = null;
function recordMetric(metric) {
  const entry = { at: new Date().toISOString(), ...metric };
  if (debug?.logOp) {
    if (metric.type === 'sparql') {
      const att = (metric.attempts || [])
        .map(a => `${a.endpoint}:${a.ok ? `${a.durationMs}ms` : a.error}`)
        .join(' → ');
      debug.logOp(`SPARQL ${metric.ok ? 'OK' : 'FAIL'} ${metric.durationMs}ms [${att}]`);
    } else if (metric.type === 'slot') {
      const bits = [
        metric.name,
        metric.status,
        typeof metric.durationMs === 'number' ? `${metric.durationMs}ms` : '',
        metric.endpoints || metric.detail || '',
      ].filter(Boolean).join(' · ');
      debug.logOp(`SLOT ${bits}`);
    } else if (metric.type === 'error' || metric.type === 'unhandledrejection') {
      debug.logOp(`ERR ${metric.detail || ''}`);
    }
  }
  try {
    const raw = localStorage.getItem(METRICS_KEY);
    const arr = raw ? JSON.parse(raw) : [];
    arr.push(entry);
    if (arr.length > 100) arr.splice(0, arr.length - 100);
    localStorage.setItem(METRICS_KEY, JSON.stringify(arr));
  } catch {}
  if (config.telemetryEndpoint && typeof navigator !== 'undefined' && navigator.sendBeacon) {
    try {
      navigator.sendBeacon(config.telemetryEndpoint, JSON.stringify(entry));
    } catch {}
  }
}

const config = getConfig();
const transport = createTransport();
const sparql = createSparqlClient({
  endpoints: config.sparqlEndpoints,
  hedgeDelayMs: config.hedgeDelayMs,
  transport,
  onMetric: recordMetric,
});
const cache = typeof indexedDB !== 'undefined'
  ? createIndexedDBSwrCache({
      freshMs: config.cache.swrFreshMs,
      maxStaleMs: config.cache.swrMaxStaleMs,
    })
  : null;

const hierarchyService = createHierarchyService({
  sparql,
  transport,
  cache,
  getEdgeBase: () => getConfig().edgeApiBase,
});
const magic = createMagicResolver({
  sparql,
  transport,
  cache,
  getEdgeBase: () => getConfig().edgeApiBase,
});
const coverArt = createCoverArtService({
  transport,
  cache,
  getTvdbKey: () => {
    try {
      if (localStorage.getItem('ueue.tvdbDisabled') === '1') return '';
      return localStorage.getItem('ueue.tvdbKey') || '';
    } catch { return ''; }
  },
});
debug = initDebugHud({ sparql, onEvent: recordMetric });

if (typeof window !== 'undefined') {
  window.addEventListener('error', (e) => {
    recordMetric({ type: 'error', detail: e.message || String(e.error), url: location.href });
  });
  window.addEventListener('unhandledrejection', (e) => {
    recordMetric({ type: 'unhandledrejection', detail: e.reason?.message || String(e.reason), url: location.href });
  });
}

window.yew = {
  config,
  getConfig,
  setVersionOverride,
  sparql,
  hierarchyV2: hierarchyService,
  coverArt,
  pickLabel,
  debug,
  wisp,
  githubAuth,
  settingsSync,
  repos,
  repoClient,
  session,
  boot,
  router,
  render,
  magic,
  classifyMagicQuery,
  normalizeMagicInput,
  nukeAllCaches,
};

if (typeof window !== 'undefined') {
  window.waitForYew = boot.waitForYew;
  session.installShareNavigationCarry();
  window.__resolveYewReady?.(window.yew);
  window.dispatchEvent(new Event('ueue:yewReady'));
}

// Boot SharedWorker repo coordinator automatically when signed in or viewing a URL share
try {
  if (typeof window !== 'undefined' && (session.getActiveSession().kind === 'share' || localStorage.getItem('ueue.hasLogin') === '1')) {
    repoClient.initRepoClient();
  }
} catch {}
