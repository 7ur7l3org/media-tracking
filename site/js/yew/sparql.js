// site/js/yew/sparql.js
// Portable SPARQL 1.1 client with hedged multi-endpoint racing, health tracking & perf telemetry.
// Works across query-next.wikidata.org (QLever), query.wikidata.org (WDQS), and qlever.dev.

import { DEFAULT_CONFIG } from './config.js';
import { createTransport } from './transport.js';

export const SPARQL_PREFIXES = `
PREFIX wd: <http://www.wikidata.org/entity/>
PREFIX wdt: <http://www.wikidata.org/prop/direct/>
PREFIX p: <http://www.wikidata.org/prop/>
PREFIX ps: <http://www.wikidata.org/prop/statement/>
PREFIX pq: <http://www.wikidata.org/prop/qualifier/>
PREFIX rdfs: <http://www.w3.org/2000/01/rdf-schema#>
PREFIX xsd: <http://www.w3.org/2001/XMLSchema#>
`.trim();

const UNHEALTHY_COOLDOWN_MS = 60 * 1000;
const COOLDOWN_STORAGE_KEY = 'yew.endpointCooldown.v1';

function readPersistedCooldowns() {
  const map = new Map();
  try {
    if (typeof localStorage === 'undefined') return map;
    const raw = localStorage.getItem(COOLDOWN_STORAGE_KEY);
    if (!raw) return map;
    const now = Date.now();
    for (const [k, v] of Object.entries(JSON.parse(raw))) {
      if (typeof v === 'number' && v > now) map.set(k, v);
    }
  } catch {}
  return map;
}

function writePersistedCooldowns(map) {
  try {
    if (typeof localStorage === 'undefined') return;
    const now = Date.now();
    const obj = {};
    for (const [k, v] of map.entries()) {
      if (v > now) obj[k] = v;
    }
    localStorage.setItem(COOLDOWN_STORAGE_KEY, JSON.stringify(obj));
  } catch {}
}

export function createSparqlClient({
  endpoints = DEFAULT_CONFIG.sparqlEndpoints,
  hedgeDelayMs = DEFAULT_CONFIG.hedgeDelayMs,
  transport = createTransport(),
  onMetric = null,
} = {}) {
  const unhealthyUntil = readPersistedCooldowns(); // endpoint.id -> timestamp
  const lastStatus = new Map();     // endpoint.id -> { ok, durationMs, error, at }

  function markUnhealthy(id, reason, durationMs) {
    unhealthyUntil.set(id, Date.now() + UNHEALTHY_COOLDOWN_MS);
    writePersistedCooldowns(unhealthyUntil);
    lastStatus.set(id, { ok: false, durationMs, error: reason, at: Date.now() });
  }

  function markHealthy(id, durationMs) {
    if (unhealthyUntil.delete(id)) writePersistedCooldowns(unhealthyUntil);
    lastStatus.set(id, { ok: true, durationMs, error: null, at: Date.now() });
  }

  function orderedEndpoints() {
    const now = Date.now();
    const healthy = [];
    const cooling = [];
    for (const ep of endpoints) {
      const until = unhealthyUntil.get(ep.id) || 0;
      if (until > now) cooling.push(ep);
      else healthy.push(ep);
    }
    return [...healthy, ...cooling];
  }

  // Hedged race: start endpoint 0; if it errors immediately OR doesn't respond within hedgeDelayMs,
  // launch the next endpoint in parallel. First 200 OK wins and aborts all remaining in-flight requests.
  async function executeHedged(query, pass = 0) {
    const fullQuery = query.includes('PREFIX wd:') ? query : `${SPARQL_PREFIXES}\n${query}`;
    const list = orderedEndpoints();
    const attempts = [];
    const raceT0 = Date.now();

    return new Promise((resolve, reject) => {
      let settled = false;
      let nextIdx = 0;
      let completed = 0;
      let hedgeTimer = null;
      const controllers = [];

      function cleanup(winnerCtrl, winnerId) {
        if (hedgeTimer) { clearTimeout(hedgeTimer); hedgeTimer = null; }
        for (const { ctrl, epId, startedAt } of controllers) {
          if (ctrl !== winnerCtrl && !ctrl.signal.aborted) {
            // If an endpoint was beaten by a faster hedge, cool it down so subsequent pages don't stall on it
            if (winnerId && epId !== winnerId) {
              markUnhealthy(epId, `Beaten by ${winnerId} after ${Date.now() - startedAt}ms`, Date.now() - startedAt);
            }
            ctrl.abort(new Error('Superseded by faster endpoint'));
          }
        }
      }

      function scheduleNext() {
        if (settled || nextIdx >= list.length) return;
        if (hedgeTimer) clearTimeout(hedgeTimer);
        hedgeTimer = setTimeout(() => {
          launchNext();
        }, hedgeDelayMs);
      }

      function launchNext() {
        if (settled || nextIdx >= list.length) return;
        const ep = list[nextIdx++];
        const ctrl = new AbortController();
        const t0 = Date.now();
        controllers.push({ ctrl, epId: ep.id, startedAt: t0 });

        // Schedule the next hedge in case this one is slow
        if (nextIdx < list.length) scheduleNext();

        const url = `${ep.url}?query=${encodeURIComponent(fullQuery)}`;

        transport(url, {
          method: 'GET',
          headers: { Accept: 'application/sparql-results+json' },
          timeoutMs: ep.timeoutMs || 12000,
          signal: ctrl.signal,
        })
          .then(async (res) => {
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            const data = await res.json();
            const durationMs = Date.now() - t0;
            markHealthy(ep.id, durationMs);
            attempts.push({ endpoint: ep.id, ok: true, durationMs });

            if (!settled) {
              settled = true;
              cleanup(ctrl, ep.id);
              const meta = { endpoint: ep.id, durationMs: Date.now() - raceT0, endpointMs: durationMs, attempts };
              if (onMetric) onMetric({ type: 'sparql', ok: true, ...meta });
              resolve({ data, meta });
            }
          })
          .catch((err) => {
            const durationMs = Date.now() - t0;
            const message = err?.message || String(err);
            const superseded = settled || message === 'Superseded by faster endpoint';

            if (!superseded) {
              markUnhealthy(ep.id, message, durationMs);
              attempts.push({ endpoint: ep.id, ok: false, durationMs, error: message });
            }

            completed++;
            if (!settled) {
              // Fast-fail: immediately launch next endpoint instead of waiting for hedgeDelayMs
              if (nextIdx < list.length) {
                if (hedgeTimer) { clearTimeout(hedgeTimer); hedgeTimer = null; }
                launchNext();
              } else if (completed >= list.length) {
                settled = true;
                cleanup(null);
                // One short retry pass on transient 502/503/504 bursts
                if (pass === 0 && attempts.some(a => /HTTP 50[234]/.test(a.error || ''))) {
                  setTimeout(() => {
                    executeHedged(query, 1).then(resolve, reject);
                  }, 400);
                  return;
                }
                const combined = new Error(
                  `All SPARQL endpoints failed: ${attempts.map(a => `${a.endpoint}:${a.error}`).join(', ')}`
                );
                combined.attempts = attempts;
                if (onMetric) onMetric({ type: 'sparql', ok: false, durationMs: Date.now() - raceT0, attempts });
                reject(combined);
              }
            }
          });
      }

      launchNext();
    });
  }

  return {
    async select(query) {
      const { data, meta } = await executeHedged(query);
      return { bindings: data?.results?.bindings || [], meta };
    },
    async ask(query) {
      const { data, meta } = await executeHedged(query);
      return { boolean: Boolean(data?.boolean), meta };
    },
    getHealth() {
      const now = Date.now();
      return endpoints.map(ep => {
        const until = unhealthyUntil.get(ep.id) || 0;
        const st = lastStatus.get(ep.id) || null;
        return {
          id: ep.id,
          url: ep.url,
          coolingMs: Math.max(0, until - now),
          last: st,
        };
      });
    },
  };
}
