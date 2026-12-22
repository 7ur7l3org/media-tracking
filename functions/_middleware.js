// functions/_middleware.js
// Thin Cloudflare Pages adapter wrapping portable site/js/yew/ssr.js.
// Static assets (/js/*, /styles.css, etc.) are excluded via site/_routes.json and never invoke this.

import { createTransport } from '../site/js/yew/transport.js';
import { createSparqlClient } from '../site/js/yew/sparql.js';
import { createHierarchyService } from '../site/js/yew/hierarchy.js';
import { createMagicResolver } from '../site/js/yew/magic.js';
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

function makeSchemaTypeCache(cache, context, { forceRefresh = false } = {}) {
  if (!cache) return null;
  return {
    async get(key) {
      if (forceRefresh) return null;
      const req = new Request(`https://yew-edge-cache.internal/schema-type/v1/${encodeURIComponent(key)}`, { method: 'GET' });
      const hit = await cache.match(req);
      return hit ? hit.json() : null;
    },
    async set(key, val) {
      const req = new Request(`https://yew-edge-cache.internal/schema-type/v1/${encodeURIComponent(key)}`, { method: 'GET' });
      const resp = new Response(JSON.stringify(val), {
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'public, max-age=2592000', // 30 days
        },
      });
      const p = cache.put(req, resp);
      if (context?.waitUntil) context.waitUntil(p);
      else await p;
    },
  };
}

async function storeBundleInEdgeCache(cache, qid, bundle) {
  if (!cache || !bundle || bundle.status !== 'ok') return;
  const cacheKey = new Request(`https://yew-edge-cache.internal/ssr-bundle/v3/${qid}`, { method: 'GET' });
  const stored = { ...bundle, _edgeStoredAt: Date.now() };
  const resp = new Response(JSON.stringify(stored), {
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': `public, max-age=${EDGE_TTL_SECONDS}`,
    },
  });
  await cache.put(cacheKey, resp);
}

async function matchEdgeBundle(qid) {
  const cache = typeof caches !== 'undefined' ? caches.default : null;
  if (!cache) return null;
  const cacheKey = new Request(`https://yew-edge-cache.internal/ssr-bundle/v3/${qid}`, { method: 'GET' });
  const cached = await cache.match(cacheKey);
  if (!cached) return null;
  try {
    const bundle = await cached.json();
    const ageMs = bundle._edgeStoredAt ? Date.now() - bundle._edgeStoredAt : 0;
    return { bundle, ageMs };
  } catch {
    return null;
  }
}

async function getBundleWithEdgeSwr(qid, context, { forceRefresh = false } = {}) {
  const cache = typeof caches !== 'undefined' ? caches.default : null;
  const schemaTypeCache = makeSchemaTypeCache(cache, context, { forceRefresh });

  const fetchAndStore = async () => {
    const { transport, sparql, hierarchyService } = makeServices();
    const bundle = await fetchPublicEntityBundle(qid, { transport, sparql, hierarchyService, schemaTypeCache });
    await storeBundleInEdgeCache(cache, qid, bundle);
    return bundle;
  };

  if (cache && !forceRefresh) {
    const hit = await matchEdgeBundle(qid);
    if (hit) {
      context.waitUntil(fetchAndStore().catch(() => {}));
      return { bundle: hit.bundle, cacheStatus: 'HIT', ageMs: hit.ageMs };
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
    status: 301,
    headers: {
      Location: location,
      'Cache-Control': 'public, max-age=3600',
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
  const { request } = context;
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return context.next();
  }

  const url = new URL(request.url);
  // Never intercept /api/* routes (handled by functions/api/*)
  if (url.pathname.startsWith('/api/')) {
    return context.next();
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
    const relPeriod = url.searchParams.get('relPeriod') || 'feed';
    const relVal = url.searchParams.get('relVal') || '';
    const relLimit = Math.max(8, Math.min(250, Number(url.searchParams.get('relLimit')) || 24));
    const newBefore = url.searchParams.get('newBefore') || '';
    const isDefaultHome = trendPeriod === 'month' && !trendVal && trendLimit === 12 && relPeriod === 'feed' && !relVal && relLimit === 24 && !newBefore;

    const cache = typeof caches !== 'undefined' ? caches.default : null;
    const homeCacheKey = new Request('https://yew-edge-cache.internal/home-bundle/v10', { method: 'GET' });

    const storeHome = async (bundle) => {
      if (!cache || !bundle || !isDefaultHome) return bundle;
      const stored = { ...bundle, _edgeStoredAt: Date.now() };
      await cache.put(homeCacheKey, new Response(JSON.stringify(stored), {
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': `public, max-age=${EDGE_TTL_SECONDS}`,
        },
      }));
      return stored;
    };

    const fetchAndStoreHome = async () => {
      const { transport, sparql } = makeServices();
      const bundle = await fetchHomeBundle({
        transport,
        sparql,
        trendingPeriod: trendPeriod,
        trendingVal: trendVal,
        trendingLimit: trendLimit,
        relPeriod,
        relVal,
        relLimit,
        newBefore,
      });
      return storeHome(bundle);
    };

    let homeBundle = null;
    let homeCacheStatus = 'MISS';
    if (cache && isDefaultHome && !forceRefresh) {
      const hit = await cache.match(homeCacheKey);
      if (hit) {
        try {
          homeBundle = await hit.json();
          homeCacheStatus = 'HIT';
          if (refreshNewOnly) {
            const { transport, sparql } = makeServices();
            const fetchJson = async (u, timeoutMs = 10000) => {
              const r = await transport(u, { timeoutMs });
              if (!r.ok) throw new Error(`HTTP ${r.status}`);
              return r.json();
            };
            const freshNew = await fetchNewlyAdded({ sparql, fetchJson }).catch(() => null);
            if (freshNew) {
              homeBundle = await storeHome({ ...homeBundle, newlyAdded: freshNew });
              homeCacheStatus = 'REFRESH-NEW';
            }
          } else {
            const ageMs = homeBundle._edgeStoredAt ? Date.now() - homeBundle._edgeStoredAt : 0;
            if (ageMs > 10 * 60_000) {
              context.waitUntil(fetchAndStoreHome().catch(() => {}));
            }
          }
        } catch {}
      }
    }
    const homeMetaHead = `<meta name="description" content="ueue — Wikidata-powered media tracker and discovery feed for movies, TV shows, anime, books, games, and more.">
  <link rel="canonical" href="${url.origin}/">
  <meta property="og:site_name" content="ueue🫵">
  <meta property="og:type" content="website">
  <meta property="og:title" content="ueue🫵 — Wikidata Media Tracker">
  <meta property="og:description" content="Wikidata-powered media tracker and live discovery feed for movies, TV shows, anime, books, and more.">
  <meta property="og:url" content="${url.origin}/">`;

    // Cold MISS / REFRESH / CUSTOM: stream HTML progressively (~50ms TTFB shell, then sections as ready!)
    if (!homeBundle) {
      homeCacheStatus = forceRefresh ? 'STREAM-REFRESH' : (isDefaultHome ? 'STREAM-MISS' : 'STREAM-CUSTOM');
      const [shellRes, buildInfo] = await Promise.all([
        fetchIndexShell(context, url),
        getBuildInfo(context, url),
      ]);
      const shellRaw = await shellRes.text();
      const { transport, sparql } = makeServices();
      const fetchJson = async (u, timeoutMs = 10000) => {
        const r = await transport(u, { timeoutMs });
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        return r.json();
      };

      // Fire all 3 section fetches in parallel immediately
      const pTrending = fetchWikipediaTrendingTimeline({
        sparql, fetchJson, period: trendPeriod, val: trendVal, limit: trendLimit, count: 2,
      }).catch(() => ({ period: trendPeriod, limit: trendLimit, blocks: [], nextVal: '', nextLabel: '', creative: [], all: [] }));
      const pReleased = fetchRecentlyReleased({
        sparql, fetchJson, period: relPeriod, val: relVal, limit: relLimit,
      }).catch(() => ({ items: [], window: resolveCalendarWindow(relPeriod, relVal), nextOffset: 0, hasMore: false }));
      const pNew = fetchNewlyAdded({
        sparql, fetchJson, beforeTs: newBefore,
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

      if (infoIdx !== -1 && footerIdx !== -1) {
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
        };
        const { readable, writable } = new TransformStream();
        const writer = writable.getWriter();
        const enc = new TextEncoder();

        const streamWork = (async () => {
          try {
            // Flush 1 (~50ms): <head> + header + search bar + Home utility bar
            await writer.write(enc.encode(beforeInfo + renderHomeShellOpenHtml(renderOpts)));

            // Flush 2: All Releases first (faster & leads the page)
            const releasedRes = await pReleased;
            await writer.write(enc.encode('\n' + renderReleasedSectionHtml({
              items: releasedRes.items,
              window: releasedRes.window,
              limit: relLimit,
              nextOffset: releasedRes.nextOffset,
              hasMore: releasedRes.hasMore,
            }, renderOpts)));

            // Flush 3: Trending on Wikipedia timeline
            const trending = await pTrending;
            await writer.write(enc.encode('\n' + renderTrendingSectionHtml(trending, renderOpts)));

            // Flush 4: Newly Added + footer + closing HTML
            const newlyAdded = await pNew;
            const assembled = {
              recentlyReleased: releasedRes.items || [],
              releasedWindow: releasedRes.window || resolveCalendarWindow(relPeriod, relVal),
              releasedLimit: relLimit,
              recentlyReleasedNextOffset: releasedRes.nextOffset || 0,
              recentlyReleasedHasMore: Boolean(releasedRes.hasMore),
              trending,
              newlyAdded,
              fetchedAt: Date.now(),
            };
            await writer.write(enc.encode(
              '\n' + renderNewlyAddedSectionHtml(newlyAdded, renderOpts) +
              '\n</div>' + betweenInfoAndFooter +
              renderHomeFooterHtml(assembled, renderOpts) +
              afterFooter
            ));
            if (isDefaultHome) {
              context.waitUntil(storeHome(assembled).catch(() => {}));
            }
          } catch {} finally {
            try { await writer.close(); } catch {}
          }
        })();
        context.waitUntil(streamWork);

        return new Response(readable, {
          status: 200,
          headers: {
            'Content-Type': 'text/html; charset=utf-8',
            'X-Yew-Home-Cache': homeCacheStatus,
            'Cache-Control': 'private, no-cache',
          },
        });
      }

      // Fallback if shell markers ever change
      try { homeBundle = await fetchAndStoreHome(); } catch {}
    }

    const [res, buildInfo] = await Promise.all([
      context.next(),
      getBuildInfo(context, url),
    ]);
    const homeRendered = homeBundle
      ? renderHomeHtml(homeBundle, {
          trendingScope,
          newScope,
          viewMode,
          cardSize,
          noJs: noJsPreview,
          timeZone: request.cf?.timezone || 'UTC',
          buildInfo,
        })
      : null;

    let rw = new HTMLRewriter()
      .on('html', {
        element(el) {
          el.setAttribute('data-inline-ids', 'off');
          el.setAttribute('data-sqid', 'off');
        },
      })
      .on('head', {
        element(el) {
          el.append(homeMetaHead, { html: true });
        },
      });
    if (homeRendered) {
      rw = rw
        .on('#infoDisplay', { element(el) { el.setInnerContent(homeRendered.mainHtml, { html: true }); } })
        .on('footer.git-info', { element(el) { el.prepend(homeRendered.footerHtml, { html: true }); } });
    }
    if (noJsPreview) {
      rw = rw
        .on('#searchForm', { element(el) { el.append('<input type="hidden" name="nojs" value="1">', { html: true }); } })
        .on('script', { element(el) { if (el.getAttribute('type') !== 'application/ld+json') el.remove(); } });
    }
    const transformed = rw.transform(res);
    const headers = new Headers(transformed.headers);
    headers.set('X-Yew-Home-Cache', homeCacheStatus);
    headers.set('Cache-Control', 'private, no-cache');
    return new Response(transformed.body, { status: 200, headers });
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
      const rootSlug = resolved.rootLabel ? buildEntitySlug(resolved.rootLabel) : (rootBundle.canonicalSlug || route.slug);
      const normPartPath = formatEntityPath(route.rootQid, { slug: rootSlug, ordinals: bestSegs });
      if (url.pathname !== normPartPath) {
        return redirect301(normPartPath, url);
      }
      targetQid = resolved.qid;
      activePath = normPartPath;
    }

    // Fast path: Edge Cache HIT (instant ~100ms full HTML + background SWR refresh)
    const cache = typeof caches !== 'undefined' ? caches.default : null;
    const cachedHit = (!forceRefresh && cache) ? await matchEdgeBundle(targetQid) : null;

    if (cachedHit) {
      const { bundle, ageMs } = cachedHit;
      const schemaTypeCache = makeSchemaTypeCache(cache, context, { forceRefresh: false });
      context.waitUntil((async () => {
        const { transport, sparql, hierarchyService } = makeServices();
        const fresh = await fetchPublicEntityBundle(targetQid, { transport, sparql, hierarchyService, schemaTypeCache });
        await storeBundleInEdgeCache(cache, targetQid, fresh);
      })().catch(() => {}));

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
    const schemaTypeCache = makeSchemaTypeCache(cache, context, { forceRefresh });
    const staged = await startStagedEntityBundle(targetQid, {
      transport,
      sparql,
      hierarchyService,
      schemaTypeCache,
    });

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
        .then(full => storeBundleInEdgeCache(cache, targetQid, full))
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
