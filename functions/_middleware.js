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
  fetchPublicEntityBundle,
  buildHeadTags,
  renderSsrBody,
  fetchAndRenderSsrSearch,
} from '../site/js/yew/ssr.js';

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

async function getBundleWithEdgeSwr(qid, context, { forceRefresh = false } = {}) {
  const cache = typeof caches !== 'undefined' ? caches.default : null;
  const cacheKey = new Request(`https://yew-edge-cache.internal/ssr-bundle/v3/${qid}`, { method: 'GET' });

  const schemaTypeCache = cache
    ? {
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
      }
    : null;

  const fetchAndStore = async () => {
    const { transport, sparql, hierarchyService } = makeServices();
    const bundle = await fetchPublicEntityBundle(qid, { transport, sparql, hierarchyService, schemaTypeCache });
    if (cache && bundle && bundle.status === 'ok') {
      const stored = { ...bundle, _edgeStoredAt: Date.now() };
      const resp = new Response(JSON.stringify(stored), {
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': `public, max-age=${EDGE_TTL_SECONDS}`,
        },
      });
      await cache.put(cacheKey, resp);
    }
    return bundle;
  };

  if (cache && !forceRefresh) {
    const cached = await cache.match(cacheKey);
    if (cached) {
      try {
        const bundle = await cached.json();
        const ageMs = bundle._edgeStoredAt ? Date.now() - bundle._edgeStoredAt : 0;
        // Always refresh in background so even No-JS traffic keeps the edge cache fresh
        context.waitUntil(fetchAndStore().catch(() => {}));
        return { bundle, cacheStatus: 'HIT', ageMs };
      } catch {
        // fall through to live fetch
      }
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

  // Reserved static pages & home page
  if (route.kind === 'reserved') {
    return context.next();
  }

  const noJsPreview = url.searchParams.get('nojs') === '1';

  if (route.kind === 'home') {
    const res = await context.next();
    let rw = new HTMLRewriter()
      .on('head', {
        element(el) {
          el.append(
            `<meta name="description" content="ueue — Wikidata-powered media tracker for movies, TV shows, anime, books, and more.">
  <link rel="canonical" href="${url.origin}/">
  <meta property="og:site_name" content="ueue🫵">
  <meta property="og:type" content="website">
  <meta property="og:title" content="ueue🫵 — Wikidata Media Tracker">
  <meta property="og:description" content="Wikidata-powered media tracker for movies, TV shows, anime, books, and more.">
  <meta property="og:url" content="${url.origin}/">`,
            { html: true }
          );
        },
      });
    if (noJsPreview) {
      rw = rw
        .on('#searchForm', { element(el) { el.append('<input type="hidden" name="nojs" value="1">', { html: true }); } })
        .on('script', { element(el) { if (el.getAttribute('type') !== 'application/ld+json') el.remove(); } });
    }
    return rw.transform(res);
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

    const { bundle, cacheStatus, ageMs } = await getBundleWithEdgeSwr(targetQid, context, { forceRefresh });

    // Nonexistent QID -> fall through cleanly to magic/search (200 OK + noindex, no dead ends)
    if (!bundle || bundle.status === 'missing') {
      const res = await fetchIndexShell(context, url);
      return injectNoIndex(res);
    }

    // Merged/redirected Wikidata QID -> 301 to surviving QID
    if (bundle.status === 'redirect' && bundle.qid) {
      return redirect301(`/${bundle.qid}`, url);
    }

    // Flat entity URL: 301 legacy /?id=, bare /Q..., or stale/wrong slug to canonical /<slug>.Q<id>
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
      .on('title', {
        element(el) {
          el.setInnerContent(head.title);
        },
      })
      .on('head', {
        element(el) {
          el.append(`\n  ${head.headHtml}\n`, { html: true });
        },
      })
      .on('#heroSlot', {
        element(el) {
          el.setInnerContent(body.heroHtml, { html: true });
        },
      })
      .on('#infoDisplay', {
        element(el) {
          el.setInnerContent(body.infoHtml, { html: true });
        },
      })
      .on('footer.git-info', {
        element(el) {
          el.prepend(body.footerHtml, { html: true });
        },
      });
    if (noJsPreview) {
      rewriter = rewriter
        .on('#searchForm', {
          element(el) {
            el.append('<input type="hidden" name="nojs" value="1">', { html: true });
          },
        })
        .on('script', {
          element(el) {
            if (el.getAttribute('type') !== 'application/ld+json') {
              el.remove();
            }
          },
        });
    }
    const rewritten = rewriter.transform(shell);

    const headers = new Headers(rewritten.headers);
    headers.set('X-Yew-Ssr-Cache', cacheStatus);
    headers.set('Cache-Control', 'no-store');
    return new Response(rewritten.body, {
      status: 200,
      headers,
    });
  } catch (err) {
    // Graceful fallback: never break the page if upstream Wikidata hiccups
    const shell = await fetchIndexShell(context, url);
    const headers = new Headers(shell.headers);
    headers.set('X-Yew-Ssr-Error', String(err?.message || err).slice(0, 120));
    return new Response(shell.body, { status: shell.status, headers });
  }
}
