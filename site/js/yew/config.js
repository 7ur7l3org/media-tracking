// site/js/yew/config.js
// Layered configuration: defaults -> localStorage -> URL query params (?v.hierarchy=v1)
// Pure ES module: works in browser, Node/Termux, or Cloudflare Workers.

export const DEFAULT_CONFIG = {
  versions: {
    hierarchy: 'v2',       // 'v1' (legacy WDQS) | 'v2' (portable QLever failover + SWR)
    propertyClosure: 'v2', // 'v1' (legacy WDQS) | 'v2' (portable QLever failover)
  },
  sparqlEndpoints: [
    { id: 'query-next', url: 'https://query-next.wikidata.org/sparql', timeoutMs: 12000 },
    { id: 'wdqs',       url: 'https://query.wikidata.org/sparql',      timeoutMs: 12000 },
    { id: 'qlever',     url: 'https://qlever.dev/api/wikidata',        timeoutMs: 12000 },
  ],
  hedgeDelayMs: 1500, // if primary hasn't answered in 1.5s, race the next endpoint in parallel
  cache: {
    swrFreshMs: 0,                       // always-revalidate: instant cached paint + live refresh
    swrMaxStaleMs: 7 * 24 * 3600 * 1000, // 7 days stale-while-revalidate
  },
  telemetryEndpoint: '', // optional opt-in URL to POST perf metrics (e.g. Cloudflare Worker)
};

const STORAGE_KEY = 'ueue.config.v1';

function readStorageOverrides() {
  try {
    if (typeof localStorage === 'undefined') return {};
    const raw = localStorage.getItem(STORAGE_KEY);
    return raw ? JSON.parse(raw) : {};
  } catch {
    return {};
  }
}

function readUrlOverrides(searchStr) {
  const out = { versions: {} };
  try {
    const raw = searchStr ?? (typeof location !== 'undefined' ? location.search : '');
    if (!raw) return out;
    const params = new URLSearchParams(raw);
    for (const [k, v] of params.entries()) {
      if (k.startsWith('v.') && v) {
        out.versions[k.slice(2)] = v;
      }
    }
    const ep = params.get('sparql');
    if (ep) out.preferEndpoint = ep;
  } catch {
    // ignore
  }
  return out;
}

export function getConfig(searchStr) {
  const stored = readStorageOverrides();
  const url = readUrlOverrides(searchStr);

  const merged = {
    ...DEFAULT_CONFIG,
    ...stored,
    versions: {
      ...DEFAULT_CONFIG.versions,
      ...(stored.versions || {}),
      ...(url.versions || {}),
    },
    cache: {
      ...DEFAULT_CONFIG.cache,
      ...(stored.cache || {}),
    },
    sparqlEndpoints: stored.sparqlEndpoints || DEFAULT_CONFIG.sparqlEndpoints,
  };

  if (url.preferEndpoint) {
    const preferred = merged.sparqlEndpoints.filter(e => e.id === url.preferEndpoint);
    const rest = merged.sparqlEndpoints.filter(e => e.id !== url.preferEndpoint);
    if (preferred.length) merged.sparqlEndpoints = [...preferred, ...rest];
  }

  const isLocal = typeof location !== 'undefined' &&
    (location.hostname === '127.0.0.1' || location.hostname === 'localhost');

  // Auto-enable local dev telemetry when served from localhost/127.0.0.1
  if (!merged.telemetryEndpoint && isLocal) {
    merged.telemetryEndpoint = '/__telemetry';
  }

  // Cloudflare Pages Function edge SWR cache: on by default in prod, off on localhost
  if (typeof merged.useEdgeCache !== 'boolean') {
    merged.useEdgeCache = !isLocal;
  }
  try {
    if (typeof localStorage !== 'undefined') {
      const savedEdge = localStorage.getItem('ueue.edgeCache');
      if (savedEdge === '0') merged.useEdgeCache = false;
      else if (savedEdge === '1') merged.useEdgeCache = true;
    }
    const raw = searchStr ?? (typeof location !== 'undefined' ? location.search : '');
    if (raw) {
      const p = new URLSearchParams(raw);
      if (p.has('edge')) merged.useEdgeCache = p.get('edge') !== '0' && p.get('edge') !== 'false';
    }
  } catch {}
  merged.edgeApiBase = merged.useEdgeCache ? '/api/yew' : null;

  return merged;
}

export function setVersionOverride(slot, version) {
  try {
    if (typeof localStorage === 'undefined') return;
    const stored = readStorageOverrides();
    stored.versions = { ...(stored.versions || {}), [slot]: version };
    localStorage.setItem(STORAGE_KEY, JSON.stringify(stored));
  } catch {
    // ignore
  }
}
