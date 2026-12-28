// functions/lib/edge-store.js
// Two-tier edge cache:
//   L1: Cloudflare `caches.default` (0ms per-colo RAM/disk, volatile LRU)
//   L2: Cloudflare KV binding `env.YEW_CACHE` (durable, globally replicated, never randomly evicted)
//
// Gracefully falls back to L1-only when `env.YEW_CACHE` is not bound (e.g. local dev or before binding).

import { makeBlockedBindingProxy } from './server-inhibitor.js';

const L1_ORIGIN = 'https://yew-edge-cache.internal/';

const BOT_UA_RE = /GPTBot|OAI-SearchBot|ClaudeBot|anthropic-ai|CCBot|Bytespider|Googlebot|bingbot|Applebot|PetalBot|SemrushBot|AhrefsBot|DataForSeoBot|Amazonbot|Meta-ExternalAgent|crawler|spider|\bbot\b/i;

function isCrawlerRequest(request) {
  if (!request) return false;
  if (request.cf?.verifiedBotCategory || request.cf?.botManagement?.verifiedBot) return true;
  const ua = request.headers?.get?.('user-agent') || '';
  return BOT_UA_RE.test(ua);
}

export function createEdgeStore(context) {
  const l1 = typeof caches !== 'undefined' ? caches.default : null;
  const rawKv = context?.env?.YEW_CACHE || null;
  const kv = rawKv
    ? makeBlockedBindingProxy('YEW_CACHE', { url: context?.request?.url || '', method: context?.request?.method || '' })
    : null;
  const crawlerReadOnlyKv = isCrawlerRequest(context?.request);

  const l1Req = (key) => new Request(`${L1_ORIGIN}${encodeURIComponent(key)}`, { method: 'GET' });

  /**
   * Read JSON value from L1 (caches.default) -> L2 (durable KV).
   * Returns `{ value, tier: 'L1' | 'L2' | 'MISS' }`.
   */
  async function getJson(key, { l1TtlSec = 3600 } = {}) {
    let l1Err = null;
    if (l1) {
      try {
        const hit = await l1.match(l1Req(key));
        if (hit) {
          return { value: await hit.json(), tier: 'L1' };
        }
      } catch (err) {
        l1Err = err?.message || String(err);
      }
    }
    let kvErr = null;
    if (kv) {
      try {
        const val = await kv.get(key, 'json');
        if (val !== null && val !== undefined) {
          // Backfill L1 in the background so subsequent requests in this POP are ~0ms
          if (l1 && context?.waitUntil) {
            const resp = new Response(JSON.stringify(val), {
              headers: {
                'Content-Type': 'application/json; charset=utf-8',
                'Cache-Control': `public, max-age=${l1TtlSec}`,
              },
            });
            context.waitUntil(l1.put(l1Req(key), resp).catch(() => {}));
          }
          return { value: val, tier: 'L2-KV' };
        }
      } catch (err) {
        kvErr = err?.message || String(err);
      }
    }
    return { value: null, tier: kvErr ? `KV-ERR:${kvErr}` : (l1Err ? `L1-ERR:${l1Err}` : 'MISS') };
  }

  /**
   * Write JSON value to both L1 (caches.default) and L2 (durable KV).
   * - `kvTtlSec`: omit or pass 0/null for immutable data that should never expire in KV;
   *   otherwise pass >= 60 seconds (Cloudflare KV minimum).
   */
  async function putJson(key, value, { l1TtlSec = 86400, kvTtlSec = null, l1Only = false } = {}) {
    const serialized = JSON.stringify(value);
    const result = { hasKv: Boolean(kv), bytes: serialized.length, l1Ok: false, l1Err: null, kvOk: false, kvErr: null };
    const ops = [];
    if (l1) {
      const resp = new Response(serialized, {
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': `public, max-age=${l1TtlSec}`,
        },
      });
      ops.push(
        l1.put(l1Req(key), resp)
          .then(() => { result.l1Ok = true; })
          .catch((err) => { result.l1Err = err?.message || String(err); })
      );
    }
    if (kv && !l1Only && !crawlerReadOnlyKv) {
      const opts = (kvTtlSec && kvTtlSec >= 60) ? { expirationTtl: kvTtlSec } : undefined;
      ops.push(
        kv.put(key, serialized, opts)
          .then(() => { result.kvOk = true; })
          .catch((err) => { result.kvErr = err?.message || String(err); })
      );
    } else if (crawlerReadOnlyKv) {
      result.kvSkipped = 'crawler';
    }
    await Promise.all(ops);
    return result;
  }

  return {
    hasKv: Boolean(kv),
    getJson,
    putJson,
  };
}
