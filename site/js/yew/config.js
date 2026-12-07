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

  // Auto-enable local dev telemetry when served from localhost/127.0.0.1
  if (!merged.telemetryEndpoint && typeof location !== 'undefined') {
    if (location.hostname === '127.0.0.1' || location.hostname === 'localhost') {
      merged.telemetryEndpoint = '/__telemetry';
    }
  }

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
