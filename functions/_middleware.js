// functions/_middleware.js
// Thin Cloudflare Pages adapter wrapping portable site/js/yew/ssr.js.
// Static assets (/js/*, /styles.css, etc.) are excluded via site/_routes.json and never invoke this.

import { createTransport } from '../site/js/yew/transport.js';
import { createSparqlClient } from '../site/js/yew/sparql.js';
import { createHierarchyService } from '../site/js/yew/hierarchy.js';
import { createMagicResolver } from '../site/js/yew/magic.js';
import { createEdgeStore } from './lib/edge-store.js';
import { createUpstreamCache } from './lib/upstream-cache.js';
import { installServerInhibitor } from './lib/server-inhibitor.js';
import { onRequest as handleWisp } from './api/wisp.js';
import {
  parseRoute,
  resolvePartonomyPath,
  buildEntitySlug,
  formatEntityPath,
} from '../site/js/yew/router.js';
import {
  startStagedEntityBundle,
  fetchPublicEntityBundle,
  buildHeadTags,
  renderSsrBody,
  renderSsrPropertiesSlotHtml,
  renderSsrSeriesSlotHtml,
  renderSsrFooterHtml,
  fetchAndRenderSsrSearch,
} from '../site/js/yew/ssr.js';
import {
  fetchHomeBundle,
  fetchFullOntologyTree,
  buildOntologySummaryFromFullTree,
  fetchQidLabels,
  fetchRecentlyReleased,
  fetchWikipediaTrendingTimeline,
  fetchNewlyAdded,
  pickRandomQid,
  resolveCalendarWindow,
  renderHomeShellOpenHtml,
  renderTrendingSectionHtml,
  renderReleasedSectionHtml,
  renderNewlyAddedSectionHtml,
  renderHomeFooterHtml,
  renderHomeHtml,
} from '../site/js/yew/home.js';

const EDGE_TTL_SECONDS = 7 * 24 * 3600; // 7 days in edge cache, always revalidated via waitUntil
let _cachedBuildInfo = null;

async function getBuildInfo(context, url) {
  if (_cachedBuildInfo) return _cachedBuildInfo;
  try {
    if (context.env?.ASSETS?.fetch) {
      const res = await context.env.ASSETS.fetch(new Request(new URL('/build-info.json', url.origin)));
      if (res.ok) {
        _cachedBuildInfo = await res.json();
        return _cachedBuildInfo;
      }
    }
  } catch {}
  return null;
}

function makeServices() {
  const transport = createTransport({
    defaultHeaders: {
      'User-Agent': 'ueue-edge-ssr/0.1 (https://ueue.7ur.it; https://github.com/7ur7l3org/media-tracking)',
    },
  });
  const sparql = createSparqlClient({ transport });
  const hierarchyService = createHierarchyService({ sparql, transport });
  const magicResolver = createMagicResolver({ sparql, transport });
  return { transport, sparql, hierarchyService, magicResolver };
}

function makeSchemaTypeCache(store, context, { forceRefresh = false } = {}) {
  if (!store) return null;
  return {
    async get(key) {
      if (forceRefresh) return null;
      const { value } = await store.getJson(`schema-type:v1:${key}`, { l1TtlSec: 2592000 });
      return value;
    },
    async set(key, val) {
      const p = store.putJson(`schema-type:v1:${key}`, val, { l1TtlSec: 2592000, kvTtlSec: 2592000 });
      if (context?.waitUntil) context.waitUntil(p);
      else await p;
    },
  };
}

// Bump whenever entity SSR bundle shape or public art providers change so stale KV entries auto-refresh.
const ENTITY_SSR_SCHEMA_VERSION = 14;

async function storeBundleInEdgeCache(store, qid, bundle) {
  if (!store || !bundle || bundle.status !== 'ok') return;
  const stored = { ...bundle, _schemaVersion: ENTITY_SSR_SCHEMA_VERSION, _edgeStoredAt: Date.now() };
  await store.putJson(`ssr-bundle:v${ENTITY_SSR_SCHEMA_VERSION}:${qid}`, stored, { l1TtlSec: EDGE_TTL_SECONDS, kvTtlSec: EDGE_TTL_SECONDS });
}

async function matchEdgeBundle(store, qid) {
  if (!store) return null;
  const { value: bundle, tier } = await store.getJson(`ssr-bundle:v${ENTITY_SSR_SCHEMA_VERSION}:${qid}`, { l1TtlSec: EDGE_TTL_SECONDS });
  if (!bundle) return null;
  const ageMs = bundle._edgeStoredAt ? Date.now() - bundle._edgeStoredAt : 0;
  return { bundle, ageMs, tier };
}

async function getBundleWithEdgeSwr(qid, context, { forceRefresh = false } = {}) {
  const store = createEdgeStore(context);
  const schemaTypeCache = makeSchemaTypeCache(store, context, { forceRefresh });

  const fetchAndStore = async () => {
    const { transport, sparql, hierarchyService } = makeServices();
    const upstreamCache = await createUpstreamCache(store, { maxProbes: 12 });
    const bundle = await fetchPublicEntityBundle(qid, { transport, sparql, hierarchyService, schemaTypeCache, probeUrl: upstreamCache.probeUrl, upstreamCache });
    await Promise.all([
      storeBundleInEdgeCache(store, qid, bundle),
      upstreamCache.flush(),
    ]);
    return bundle;
  };

  if (!forceRefresh) {
    const hit = await matchEdgeBundle(store, qid);
    if (hit) {
      // Background refresh only when >1h old to stay comfortably inside KV write budget
      if (hit.ageMs > 60 * 60_000) {
        context.waitUntil(fetchAndStore().catch(() => {}));
      }
      return { bundle: hit.bundle, cacheStatus: hit.tier, ageMs: hit.ageMs };
    }
  }

  const bundle = await fetchAndStore();
  return { bundle, cacheStatus: forceRefresh ? 'REFRESH' : 'MISS', ageMs: null };
}

function redirect301(targetPath, url) {
  const keep = new URLSearchParams(url.search);
  keep.delete('id');
  const qs = keep.toString();
  const location = `${url.origin}${targetPath}${qs ? '?' + qs : ''}`;
  return new Response(null, {
    status: 302,
    headers: {
      Location: location,
      // Never cache dynamic Wikidata slug redirects in CF edge or browser (prevents 1-year stale redirect loops!)
      'Cache-Control': 'private, no-store',
    },
  });
}

async function fetchIndexShell(context, url) {
  if (context.env?.ASSETS?.fetch) {
    return context.env.ASSETS.fetch(new Request(new URL('/index.html', url.origin)));
  }
  return context.next();
}

function injectNoIndex(response) {
  return new HTMLRewriter()
    .on('head', {
      element(el) {
        el.append('<meta name="robots" content="noindex, follow">', { html: true });
      },
    })
    .transform(response);
}

export async function onRequest(context) {
  const res = await handleRequest(context);
  const ct = res?.headers?.get?.('content-type') || '';
  const path = new URL(context.request.url).pathname;
  if (res && ct.includes('text/html') && path !== '/api/yew/telemetry' && typeof HTMLRewriter !== 'undefined') {
    return new HTMLRewriter()
      .on('head', {
        element(el) {
          el.prepend('<script src="/js/yew/storage-inhibitor.js"></script>\n', { html: true });
        },
      })
      .transform(res);
  }
  return res;
}

async function handleRequest(context) {
  const { request } = context;
  const url = new URL(request.url);
  // Handle /api/wisp directly without context.next(): Cloudflare Pages context.next() breaks 101 WebSocket message delivery!
  if (url.pathname === '/api/wisp') {
    return handleWisp(context);
  }
  // Telemetry sink never touches storage/cache
  if (url.pathname === '/api/yew/telemetry') {
    return context.next();
  }

  // Zero-authorization server storage & cache inhibitor: blocks globalThis.caches + env.YEW_CACHE
  // and emits structured STORAGE_VIOLATION JSON with exact stack provenance for every attempted access.
  installServerInhibitor(context);

  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return context.next();
  }
  // Never intercept other /api/* routes or static app pages (handled by CF Pages assets + HTMLRewriter above)
  if (
    url.pathname.startsWith('/api/') ||
    /^\/(settings|queues|consumptions|test)(\.html)?$/i.test(url.pathname)
  ) {
    return context.next();
  }

  // Per-queue nested routes: /queues/<owner>/<repo>/<queue-name> (or /queues/<queue-name>)
  if (url.pathname.startsWith('/queues/')) {
    const assetRes = await context.env.ASSETS.fetch(new Request(new URL('/queues.html', url.origin)));
    const headers = new Headers(assetRes.headers);
    headers.set('Content-Type', 'text/html; charset=utf-8');
    return new Response(assetRes.body, { status: assetRes.status, headers });
  }

  const route = parseRoute(url.pathname, url.search);

  // Random / "I'm Feeling Lucky" route: /random (unscoped) or /random?scope=creative
  if (url.pathname === '/random') {
    const scope = url.searchParams.get('scope') === 'creative' ? 'creative' : 'any';
    const noJs = url.searchParams.get('nojs') === '1';
    try {
      const { transport, sparql } = makeServices();
      const qid = await pickRandomQid({ scope, transport, sparql });
      const target = `${url.origin}/${qid}${noJs ? '?nojs=1' : ''}`;
      return new Response(null, {
        status: 302,
        headers: {
          Location: target,
          'Cache-Control': 'no-store',
        },
      });
    } catch {
      return new Response(null, {
        status: 302,
        headers: { Location: `${url.origin}/Q17537576${noJs ? '?nojs=1' : ''}`, 'Cache-Control': 'no-store' },
      });
    }
  }

  // Reserved static pages
  if (route.kind === 'reserved') {
    return context.next();
  }

  const noJsPreview = url.searchParams.get('nojs') === '1';

  if (route.kind === 'home') {
    const refreshParam = url.searchParams.get('refresh') || '';
    const forceRefresh = refreshParam === '1';
    const refreshNewOnly = refreshParam === 'new';
    const trendingScope = url.searchParams.get('trending') === 'all' ? 'all' : 'creative';
    const newScope = url.searchParams.get('new') === 'all' ? 'all' : 'creative';
    const viewMode = url.searchParams.get('view') === 'list' ? 'list' : 'cards';
    const rawSize = url.searchParams.get('size') || 'm';
    const cardSize = (rawSize === 's' || rawSize === 'l') ? rawSize : 'm';
    const trendPeriod = url.searchParams.get('trendPeriod') || 'month';
    const trendVal = url.searchParams.get('trendVal') || url.searchParams.get('trendingDate') || '';
    const trendLimit = Math.max(8, Math.min(100, Number(url.searchParams.get('trendLimit')) || 12));
    const trendRank = url.searchParams.get('trendRank') || 'views';
    const relPeriod = url.searchParams.get('relPeriod') || 'feed';
    const relVal = url.searchParams.get('relVal') || '';
    const relLimit = Math.max(8, Math.min(250, Number(url.searchParams.get('relLimit')) || 50));
    const newBefore = url.searchParams.get('newBefore') || '';
    const relTypesList = url.searchParams.getAll('relType').map(s => s.trim().toLowerCase()).filter(Boolean);
    const trendTypesList = url.searchParams.getAll('trendType').map(s => s.trim().toLowerCase()).filter(Boolean);
    const parseQidParam = (vals) => vals
      .flatMap(s => s.split(','))
      .map(s => { const m = s.trim().match(/(?:^|\.)(Q\d+)$/i); return m ? m[1].toUpperCase() : ''; })
      .filter(Boolean);
    const relClasses = parseQidParam(url.searchParams.getAll('relClass'));
    const relGenres = parseQidParam(url.searchParams.getAll('relGenre'));
    const relTypes = relTypesList.length ? new Set(relTypesList) : null;
    const trendTypes = trendTypesList.length ? new Set(trendTypesList) : null;

    const store = createEdgeStore(context);
    const sliceCache = {
      get: (k, opts) => store.getJson(k, opts),
      put: (k, v, opts) => store.putJson(k, v, opts),
      waitUntil: (p) => context.waitUntil(p),
    };

    const homeMetaHead = `<meta name="description" content="ueue — Wikidata-powered media tracker and discovery feed for movies, TV shows, anime, books, games, and more.">
  <link rel="canonical" href="${url.origin}/">
  <meta property="og:site_name" content="ueue🫵">
  <meta property="og:type" content="website">
  <meta property="og:title" content="ueue🫵 — Wikidata Media Tracker">
  <meta property="og:description" content="Wikidata-powered media tracker and live discovery feed for movies, TV shows, anime, books, and more.">
  <meta property="og:url" content="${url.origin}/">`;

    // Stream HTML progressively while every upstream slice (Releases, Trending periods, Newly Added)
    // is independently cached in L1 + durable KV! Warm slices resolve in ~15-50ms; cold slices stream cleanly.
    const [shellRes, buildInfo, probeCache] = await Promise.all([
      fetchIndexShell(context, url),
      getBuildInfo(context, url),
      createUpstreamCache(store, { maxProbes: 22 }),
    ]);
    const { deadUrls, probeUrl } = probeCache;
    const shellRaw = await shellRes.text();
    const { transport, sparql } = makeServices();
    const fetchJson = async (u) => {
      const r = await transport(u);
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return r.json();
    };

    const pOntology = fetchFullOntologyTree({ sparql, axis: 'type', sliceCache, forceRefresh })
      .then(t => buildOntologySummaryFromFullTree(t, { maxRoots: 24, selectedQids: relClasses }))
      .catch(() => ({ roots: [], byId: {}, expandedIds: [], totalNodes: 0, rootCount: 0 }));
    const pGenreOntology = fetchFullOntologyTree({ sparql, axis: 'genre', sliceCache, forceRefresh })
      .then(t => buildOntologySummaryFromFullTree(t, { maxRoots: 24, selectedQids: relGenres }))
      .catch(() => ({ roots: [], byId: {}, expandedIds: [], totalNodes: 0, rootCount: 0 }));
    const pReleased = fetchRecentlyReleased({
      sparql, fetchJson, period: relPeriod, val: relVal, limit: relLimit, classQids: relClasses, genreQids: relGenres, sliceCache, forceRefresh, deadUrls, probeUrl, upstreamCache: probeCache,
    }).catch(() => ({ items: [], window: resolveCalendarWindow(relPeriod, relVal), nextOffset: 0, hasMore: false, classQids: relClasses, genreQids: relGenres }));
    const pTrending = fetchWikipediaTrendingTimeline({
      sparql, fetchJson, period: trendPeriod, val: trendVal, limit: trendLimit, count: 2, sliceCache, forceRefresh, deadUrls, probeUrl, upstreamCache: probeCache,
    }).catch(() => ({ period: trendPeriod, limit: trendLimit, blocks: [], nextVal: '', nextLabel: '', creative: [], all: [] }));
    const pNew = fetchNewlyAdded({
      sparql, fetchJson, beforeTs: newBefore, sliceCache, forceRefresh: forceRefresh || refreshNewOnly, deadUrls, probeUrl, upstreamCache: probeCache,
    }).catch(() => ({ creative: [], all: [], nextBeforeTs: '' }));

    let shell = shellRaw
      .replace('<html ', '<html data-inline-ids="off" data-sqid="off" ')
      .replace('</head>', `${homeMetaHead}\n</head>`);
    if (noJsPreview) {
      shell = shell
        .replace(/<form([^>]*id="searchForm"[^>]*)>/i, '<form$1><input type="hidden" name="nojs" value="1">')
        .replace(/<script\b(?![^>]*application\/ld\+json)[^>]*>[\s\S]*?<\/script>/gi, '');
    }
    const infoMarker = '<section id="infoDisplay" class="result">';
    const footerMarker = '<footer class="git-info">';
    const infoIdx = shell.indexOf(infoMarker);
    const footerIdx = shell.indexOf(footerMarker);

    const beforeInfo = shell.slice(0, infoIdx + infoMarker.length);
    const betweenInfoAndFooter = shell.slice(infoIdx + infoMarker.length, footerIdx + footerMarker.length);
    const afterFooter = shell.slice(footerIdx + footerMarker.length);
    const renderOpts = {
      trendingScope,
      newScope,
      viewMode,
      cardSize,
      noJs: noJsPreview,
      timeZone: request.cf?.timezone || 'UTC',
      buildInfo,
      relTypes,
      trendTypes,
      trendRank,
    };
    const { readable, writable } = new TransformStream();
    const writer = writable.getWriter();
    const enc = new TextEncoder();

    const streamWork = (async () => {
      try {
        // Flush 1 (~45ms): <head> + header + search bar + Home utility bar
        await writer.write(enc.encode(beforeInfo + renderHomeShellOpenHtml(renderOpts)));

        // Flush 2: All Releases first (leads the page)
        let releasedRes = { items: [], window: resolveCalendarWindow(relPeriod, relVal), nextOffset: 0, hasMore: false, classQids: relClasses, genreQids: relGenres };
        try {
          const [relOut, ontology, genreOntology] = await Promise.all([pReleased, pOntology, pGenreOntology]);
          releasedRes = relOut || releasedRes;
          const missingFilterQids = [
            ...relClasses.filter(q => !ontology?.byId?.[q]?.label),
            ...relGenres.filter(q => !genreOntology?.byId?.[q]?.label),
          ];
          const extraLabels = missingFilterQids.length
            ? await fetchQidLabels(missingFilterQids, fetchJson).catch(() => ({}))
            : {};
          await writer.write(enc.encode('\n' + renderReleasedSectionHtml({
            items: releasedRes.items,
            window: releasedRes.window,
            limit: relLimit,
            classQids: releasedRes.classQids || relClasses,
            genreQids: releasedRes.genreQids || relGenres,
            nextOffset: releasedRes.nextOffset,
            hasMore: releasedRes.hasMore,
          }, { ...renderOpts, relClasses, relGenres, ontology, genreOntology, extraLabels })));
        } catch (err) {
          await writer.write(enc.encode(`\n<p class="small-id" style="color:#ffb4a9;">All Releases stream error: ${String(err?.message || err).replace(/</g, '&lt;')}</p>`));
        }

        // Flush 3: Trending on Wikipedia timeline
        let trending = { period: trendPeriod, limit: trendLimit, blocks: [], nextVal: '', nextLabel: '', creative: [], all: [] };
        try {
          trending = (await pTrending) || trending;
          await writer.write(enc.encode('\n' + renderTrendingSectionHtml(trending, renderOpts)));
        } catch (err) {
          await writer.write(enc.encode('\n' + renderTrendingSectionHtml(trending, renderOpts)));
        }

        // Flush 4: Newly Added + footer + closing HTML (always closes DOM & scripts cleanly)
        let newlyAdded = { creative: [], all: [], nextBeforeTs: '' };
        try {
          newlyAdded = (await pNew) || newlyAdded;
        } catch {}
        const assembled = {
          recentlyReleased: releasedRes.items || [],
          releasedWindow: releasedRes.window || resolveCalendarWindow(relPeriod, relVal),
          releasedLimit: relLimit,
          recentlyReleasedNextOffset: releasedRes.nextOffset || 0,
          recentlyReleasedHasMore: Boolean(releasedRes.hasMore),
          trending,
          newlyAdded,
          fetchedAt: releasedRes._cachedAt || Date.now(),
        };
        const pStats = probeCache.stats();
        const probeNoteHtml = pStats.deferred > 0
          ? `<div class="small-id" style="opacity:0.75;margin-top:0.25rem;">${pStats.deferred} cover(s) pending verification (Cloudflare Workers 50-subrequest limit; refresh to check up to ${pStats.maxProbes} more)</div>`
          : '';
        await writer.write(enc.encode(
          '\n' + renderNewlyAddedSectionHtml(newlyAdded, renderOpts) +
          '\n</div>' + betweenInfoAndFooter +
          renderHomeFooterHtml(assembled, renderOpts) +
          probeNoteHtml +
          afterFooter
        ));
      } catch (err) {
        try {
          await writer.write(enc.encode(`\n</div>` + betweenInfoAndFooter + afterFooter));
        } catch {}
      } finally {
        try { await probeCache.flush(); } catch {}
        try { await writer.close(); } catch {}
      }
    })();
    context.waitUntil(streamWork);

    return new Response(readable, {
      status: 200,
      headers: {
        'Content-Type': 'text/html; charset=utf-8',
        'X-Yew-Home-Store': store.hasKv ? 'L1+KV-SLICE-STREAM' : 'L1-SLICE-STREAM',
        'Cache-Control': 'private, no-cache',
      },
    });
  }

  // SSR Search route: /?q=... (works natively in pure No-JS via <form action="/" method="GET">)
  if (route.kind === 'search') {
    const shell = await fetchIndexShell(context, url);
    const offset = Math.max(0, Number(url.searchParams.get('offset')) || 0);
    try {
      const { transport, magicResolver } = makeServices();
      const sr = await fetchAndRenderSsrSearch(route.query, {
        offset,
        noJs: noJsPreview,
        transport,
        magicResolver,
      });
      let rw = new HTMLRewriter()
        .on('html', { element(el) { el.setAttribute('data-inline-ids', 'off'); el.setAttribute('data-sqid', 'off'); } })
        .on('head', { element(el) { el.append('<meta name="robots" content="noindex, follow">', { html: true }); } })
        .on('title', { element(el) { el.setInnerContent(`Search: ${route.query} — ueue`); } })
        .on('#searchDetails', { element(el) { el.setAttribute('open', ''); } })
        .on('#searchInput', { element(el) { el.setAttribute('value', route.query); } })
        .on('#searchProviderBar', { element(el) { el.setInnerContent(sr.providerBarHtml, { html: true }); } })
        .on('#paginationControls', { element(el) { el.setInnerContent(sr.paginationHtml, { html: true }); } })
        .on('#pageInfo', { element(el) { el.setInnerContent(sr.pageInfoHtml, { html: true }); } })
        .on('#searchResults', { element(el) { el.setInnerContent(sr.resultsHtml, { html: true }); } });
      if (noJsPreview) {
        rw = rw
          .on('#searchForm', { element(el) { el.append('<input type="hidden" name="nojs" value="1">', { html: true }); } })
          .on('script', { element(el) { if (el.getAttribute('type') !== 'application/ld+json') el.remove(); } });
      }
      return rw.transform(shell);
    } catch {
      return injectNoIndex(shell);
    }
  }

  // Magic, external, unknown -> 200 OK with noindex, follow
  if (route.kind !== 'entity') {
    const res = await fetchIndexShell(context, url);
    return injectNoIndex(res);
  }

  const forceRefresh = url.searchParams.get('refresh') === '1';
  const rawExpand = url.searchParams.get('expand');
  const expandMode = (rawExpand === 'all' || rawExpand === 'none') ? rawExpand : '';

  try {
    let targetQid = route.rootQid;
    let activePath = url.pathname;

    // Partonomy ref route: /<root-slug>.Q<id>/<ord1>/<ord2>
    if (route.ordinals && route.ordinals.length > 0) {
      const { bundle: rootBundle } = await getBundleWithEdgeSwr(route.rootQid, context, { forceRefresh });
      if (!rootBundle || rootBundle.status !== 'ok' || !rootBundle.hierarchy) {
        const res = await fetchIndexShell(context, url);
        return injectNoIndex(res);
      }
      const disambig = rootBundle.hierarchy?.structure?.disambig || {};
      const resolved = resolvePartonomyPath(rootBundle.hierarchy, route.rootQid, route.ordinals, disambig);
      if (resolved.status !== 'ok' || !resolved.qid) {
        const res = await fetchIndexShell(context, url);
        return injectNoIndex(res);
      }
      const bestSegs = (Array.isArray(resolved.canonicalSegments) && resolved.canonicalSegments.length === route.ordinals.length)
        ? resolved.canonicalSegments
        : route.ordinals;
      const rootYear = disambig?.[route.rootQid]?.year || '';
      const rootSlug = rootBundle.canonicalSlug || (resolved.rootLabel ? buildEntitySlug(resolved.rootLabel, rootYear) : route.slug);
      const normPartPath = formatEntityPath(route.rootQid, { slug: rootSlug, ordinals: bestSegs });
      if (url.pathname !== normPartPath) {
        return redirect301(normPartPath, url);
      }
      targetQid = resolved.qid;
      activePath = normPartPath;
    }

    // Fast path: L1 + durable L2 KV Edge Store HIT (instant ~50-100ms full HTML + background SWR refresh)
    const store = createEdgeStore(context);
    const cachedHit = !forceRefresh ? await matchEdgeBundle(store, targetQid) : null;

    if (cachedHit) {
      const { bundle, ageMs } = cachedHit;
      if (ageMs > 60 * 60_000) {
        const schemaTypeCache = makeSchemaTypeCache(store, context, { forceRefresh: false });
        context.waitUntil((async () => {
          const { transport, sparql, hierarchyService } = makeServices();
          const upstreamCache = await createUpstreamCache(store, { maxProbes: 12 });
          const fresh = await fetchPublicEntityBundle(targetQid, { transport, sparql, hierarchyService, schemaTypeCache, probeUrl: upstreamCache.probeUrl, upstreamCache });
          await Promise.all([
            storeBundleInEdgeCache(store, targetQid, fresh),
            upstreamCache.flush(),
          ]);
        })().catch(() => {}));
      }

      // Nonexistent QID -> fall through cleanly to magic/search (200 OK + noindex, no dead ends)
      if (!bundle || bundle.status === 'missing') {
        const res = await fetchIndexShell(context, url);
        return injectNoIndex(res);
      }
      if (bundle.status === 'redirect' && bundle.qid) {
        return redirect301(`/${bundle.qid}`, url);
      }
      if (!route.ordinals || route.ordinals.length === 0) {
        if (route.legacy || url.pathname !== bundle.canonicalPath) {
          return redirect301(bundle.canonicalPath, url);
        }
        activePath = bundle.canonicalPath;
      }

      const head = buildHeadTags(bundle, {
        origin: url.origin,
        currentPath: activePath,
        noIndex: noJsPreview || Boolean(expandMode),
      });
      const buildInfo = await getBuildInfo(context, url);
      const body = renderSsrBody(bundle, {
        origin: url.origin,
        currentPath: activePath,
        cachedAgeMs: ageMs,
        preserveParams: url.search,
        timeZone: request.cf?.timezone || 'UTC',
        expandMode,
        buildInfo,
      });

      const shell = await fetchIndexShell(context, url);
      let rewriter = new HTMLRewriter()
        .on('html', {
          element(el) {
            el.setAttribute('data-has-entity', '1');
            el.setAttribute('data-inline-ids', 'off');
            el.setAttribute('data-sqid', 'off');
          },
        })
        .on('body', {
          element(el) {
            const cls = el.getAttribute('class') || '';
            if (!cls.split(/\s+/).includes('has-entity')) {
              el.setAttribute('class', (cls ? cls + ' ' : '') + 'has-entity');
            }
          },
        })
        .on('title', { element(el) { el.setInnerContent(head.title); } })
        .on('head', { element(el) { el.append(`\n  ${head.headHtml}\n`, { html: true }); } })
        .on('#heroSlot', { element(el) { el.setInnerContent(body.heroHtml, { html: true }); } })
        .on('#infoDisplay', { element(el) { el.setInnerContent(body.infoHtml, { html: true }); } })
        .on('footer.git-info', { element(el) { el.prepend(body.footerHtml, { html: true }); } });
      if (noJsPreview) {
        rewriter = rewriter
          .on('#searchForm', { element(el) { el.append('<input type="hidden" name="nojs" value="1">', { html: true }); } })
          .on('script', { element(el) { if (el.getAttribute('type') !== 'application/ld+json') el.remove(); } });
      }
      const rewritten = rewriter.transform(shell);
      const headers = new Headers(rewritten.headers);
      headers.set('X-Yew-Ssr-Cache', 'HIT');
      headers.set('Cache-Control', 'private, no-cache');
      return new Response(rewritten.body, { status: 200, headers });
    }

    // Cold MISS or ?refresh=1 -> 3-stage progressive HTML streaming!
    // Flush 1 (~250-350ms): <head> + <header> + Hero & poster
    // Flush 2 (~600-800ms): #propertiesSlot
    // Flush 3 (when ready): #seriesSlot + footer + </html> (and stores complete bundle in Edge Cache!)
    const { transport, sparql, hierarchyService } = makeServices();
    const schemaTypeCache = makeSchemaTypeCache(store, context, { forceRefresh });
    const entityUpstreamCache = await createUpstreamCache(store, { maxProbes: 12 });
    const staged = await startStagedEntityBundle(targetQid, {
      transport,
      sparql,
      hierarchyService,
      schemaTypeCache,
      probeUrl: entityUpstreamCache.probeUrl,
      upstreamCache: entityUpstreamCache,
    });
    context.waitUntil(entityUpstreamCache.flush());

    if (!staged || staged.status === 'missing') {
      const res = await fetchIndexShell(context, url);
      return injectNoIndex(res);
    }
    if (staged.status === 'redirect' && staged.qid) {
      return redirect301(`/${staged.qid}`, url);
    }

    const s1 = staged.stage1Bundle;
    if (!route.ordinals || route.ordinals.length === 0) {
      if (route.legacy || url.pathname !== s1.canonicalPath) {
        return redirect301(s1.canonicalPath, url);
      }
      activePath = s1.canonicalPath;
    }

    const head = buildHeadTags(s1, {
      origin: url.origin,
      currentPath: activePath,
      noIndex: noJsPreview || Boolean(expandMode),
    });
    const [shell, buildInfo] = await Promise.all([
      fetchIndexShell(context, url),
      getBuildInfo(context, url),
    ]);
    const bodyS1 = renderSsrBody(s1, {
      origin: url.origin,
      currentPath: activePath,
      cachedAgeMs: null,
      preserveParams: url.search,
      timeZone: request.cf?.timezone || 'UTC',
      expandMode,
      buildInfo,
    });

    let rewriterS1 = new HTMLRewriter()
      .on('html', {
        element(el) {
          el.setAttribute('data-has-entity', '1');
          el.setAttribute('data-inline-ids', 'off');
          el.setAttribute('data-sqid', 'off');
        },
      })
      .on('body', {
        element(el) {
          const cls = el.getAttribute('class') || '';
          if (!cls.split(/\s+/).includes('has-entity')) {
            el.setAttribute('class', (cls ? cls + ' ' : '') + 'has-entity');
          }
        },
      })
      .on('title', { element(el) { el.setInnerContent(head.title); } })
      .on('head', { element(el) { el.append(`\n  ${head.headHtml}\n`, { html: true }); } })
      .on('#heroSlot', { element(el) { el.setInnerContent(bodyS1.heroHtml, { html: true }); } });
    if (noJsPreview) {
      rewriterS1 = rewriterS1
        .on('#searchForm', { element(el) { el.append('<input type="hidden" name="nojs" value="1">', { html: true }); } })
        .on('script', { element(el) { if (el.getAttribute('type') !== 'application/ld+json') el.remove(); } });
    }

    const shellHtml = await rewriterS1.transform(shell).text();
    const infoMarker = '<section id="infoDisplay" class="result"></section>';
    const splitIdx = shellHtml.indexOf(infoMarker);
    const prefixHtml = splitIdx !== -1
      ? shellHtml.slice(0, splitIdx) + '<section id="infoDisplay" class="result"><div class="ssr-content" data-ssr="1">\n'
      : shellHtml;
    const suffixHtml = splitIdx !== -1
      ? '\n</div></section>' + shellHtml.slice(splitIdx + infoMarker.length)
      : '';

    const timeZone = request.cf?.timezone || 'UTC';
    const preserveParams = url.search;
    const encoder = new TextEncoder();

    const stream = new ReadableStream({
      async start(controller) {
        try {
          // Flush 1: Complete <head> + <header> + Entity Hero + poster immediately!
          controller.enqueue(encoder.encode(prefixHtml));

          // Flush 2: #propertiesSlot as soon as property labels + closure finish
          try {
            const props = await staged.propertiesPromise;
            const propsSlotHtml = renderSsrPropertiesSlotHtml({ ...s1, ...props }, {
              currentPath: activePath,
              preserveParams,
              expandMode,
            });
            if (propsSlotHtml) {
              controller.enqueue(encoder.encode(propsSlotHtml + '\n'));
            }
          } catch {}

          // Flush 3: #seriesSlot + footer + </html> as soon as partonomy finishes
          try {
            const hierarchy = await staged.hierarchyPromise;
            const seriesSlotHtml = renderSsrSeriesSlotHtml({ ...s1, hierarchy }, {
              currentPath: activePath,
              preserveParams,
              expandMode,
            });
            if (seriesSlotHtml) {
              controller.enqueue(encoder.encode(seriesSlotHtml + '\n'));
            }
          } catch {}

          const footerHtml = renderSsrFooterHtml(s1, {
            currentPath: activePath,
            cachedAgeMs: null,
            preserveParams,
            timeZone,
            buildInfo,
          });
          const footerMarker = '<footer class="git-info">';
          const finalSuffix = suffixHtml.includes(footerMarker)
            ? suffixHtml.replace(footerMarker, `${footerMarker}\n${footerHtml}`)
            : suffixHtml;
          controller.enqueue(encoder.encode(finalSuffix));
          controller.close();
        } catch (err) {
          controller.error(err);
        }
      },
    });

    // Store the complete assembled bundle in Cloudflare Edge Cache once all 3 stages finish
    context.waitUntil(
      staged.fullBundlePromise
        .then(full => storeBundleInEdgeCache(store, targetQid, full))
        .catch(() => {})
    );

    const headers = new Headers({
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'private, no-cache',
      'X-Yew-Ssr-Cache': forceRefresh ? 'REFRESH-STREAM' : 'MISS-STREAM',
    });
    return new Response(stream, { status: 200, headers });
  } catch (err) {
    // Graceful fallback: never break the page if upstream Wikidata hiccups
    const shell = await fetchIndexShell(context, url);
    const headers = new Headers(shell.headers);
    headers.set('X-Yew-Ssr-Error', String(err?.message || err).slice(0, 120));
    return new Response(shell.body, { status: shell.status, headers });
  }
}
