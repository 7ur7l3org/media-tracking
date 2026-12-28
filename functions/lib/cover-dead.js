// functions/lib/cover-dead.js
// Thin compatibility re-export of functions/lib/upstream-cache.js.
export {
  UPSTREAM_CACHE_KV_KEY,
  COVER_PROBE_KV_KEY,
  DEAD_COVER_KV_KEY,
  UPSTREAM_TTL_MS,
  PROBE_OK_TTL_MS,
  DEAD_COVER_TTL_MS,
  UPSTREAM_L1_TTL_SEC as COVER_PROBE_L1_TTL_SEC,
  ALLOWED_COVER_HOSTS,
  isAllowedCoverUrl,
  compactWikidataEntity,
  createUpstreamCache,
  createUpstreamCache as createCoverProbeCache,
  loadDeadCoverUrls,
  recordDeadCoverUrls,
} from './upstream-cache.js';
