/* js/main.js */
window.__ueueMark?.('main', document.readyState);

// Register lightweight read-only Wikimedia cover-image Service Worker (browser-local CacheStorage)
if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator) {
  navigator.serviceWorker.register('/cover-sw.js', { scope: '/' }).catch(() => {});
}

// Event/Promise gate for bridge.js (type="module") — replaces polling setTimeout loops!
function waitForYew() {
  if (window.yew?.router && window.yew?.wisp) return Promise.resolve(window.yew);
  if (!window.__yewReadyPromise) {
    window.__yewReadyPromise = new Promise((resolve) => {
      window.__resolveYewReady = resolve;
      window.addEventListener('ueue:yewReady', () => resolve(window.yew), { once: true });
    });
  }
  return window.__yewReadyPromise;
}

// Trigger a full sync on page load ONLY when logged in (keeps core yew 100% auth-free).
async function syncOnPageLoad() {
  try {
    const login = typeof getLogin === 'function' ? await getLogin() : null;
    if (!login || !login.token) return;
    window.currentLogin = login;
    await waitForYew();
    const prevImportsJson = JSON.stringify(window.yew?.settingsSync?.getLocalImports?.() || []);
    const settingsTask = (login.settingsRepo && window.yew?.settingsSync?.syncSettingsRepo)
      ? window.yew.settingsSync.syncSettingsRepo(login).catch(err => {
          console.warn("Settings repo sync failed:", err);
          return null;
        })
      : Promise.resolve(null);
    const reposTask = (window.gitSync && typeof window.gitSync.syncRepo === 'function')
      ? window.gitSync.syncRepo()
      : Promise.resolve();
    const [freshCfg] = await Promise.all([settingsTask, reposTask]);
    // If remote settings added/changed imports, run one follow-up sync to pick up the new repo list
    const nextImportsJson = JSON.stringify(freshCfg?.imports || window.yew?.settingsSync?.getLocalImports?.() || []);
    if (freshCfg && nextImportsJson !== prevImportsJson && window.gitSync?.syncRepo) {
      await window.gitSync.syncRepo({ force: true });
    }
  } catch (error) {
    console.error("Sync failed:", error);
  }
}
// Wait until #infoDisplay is in the DOM (arrives in Flush 1 right after #heroSlot/#entityHero, ~500ms, never waits for </html>!)
function whenDocumentBodyReady(fn) {
  if (document.getElementById('infoDisplay') || document.readyState !== 'loading') {
    fn();
    return;
  }
  let fired = false;
  const run = () => {
    if (fired) return;
    fired = true;
    obs.disconnect();
    fn();
  };
  const obs = new MutationObserver(() => {
    if (document.getElementById('infoDisplay')) run();
  });
  obs.observe(document.documentElement, { childList: true, subtree: true });
  document.addEventListener('DOMContentLoaded', run, { once: true });
}

whenDocumentBodyReady(() => queueMicrotask(syncOnPageLoad));

function getParsedCurrentRoute() {
  if (window.yew?.router?.parseRoute) {
    return window.yew.router.parseRoute(window.location.pathname, window.location.search);
  }
  const params = new URLSearchParams(window.location.search);
  if (params.has('id')) {
    return { kind: 'entity', rootQid: params.get('id'), slug: '', ordinals: [], legacy: true };
  }
  if (params.has('q')) {
    return { kind: 'search', query: params.get('q') };
  }
  return { kind: 'home' };
}

function renderPartonomyNoticeBanner(kind, res, route) {
  const esc = (s) => String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const formatPath = window.yew?.router?.formatEntityPath || ((q) => `/${q}`);
  const buildSlug = window.yew?.router?.buildEntitySlug || (() => '');
  let bannerHtml = '';
  if (kind === 'ambiguous') {
    const items = (res.candidates || []).map(c => {
      const href = formatPath(c.qid, { slug: buildSlug(c.label) });
      return `<a class="ref-pill" href="${esc(href)}">${esc(c.label)} <span class="small-id">(${esc(c.qid)})</span></a>`;
    }).join(' ');
    bannerHtml = `<div class="route-notice-banner">
      <strong>Ambiguous partonomy ref</strong> <code>/${esc(route.ordinals.join('/'))}</code> — multiple items match <code>${esc(res.segment)}</code> under <strong>${esc(res.parentLabel)}</strong>:
      <div class="route-notice-choices">${items}</div>
    </div>`;
  } else if (kind === 'missing') {
    const sample = (res.children || []).slice(0, 12).map(c => {
      const href = c.ordinal
        ? formatPath(res.parentQid, { slug: buildSlug(res.parentLabel), ordinals: [c.ordinal] })
        : formatPath(c.qid, { slug: buildSlug(c.label) });
      const label = c.ordinal ? `${c.ordinal}. ${c.label}` : c.label;
      return `<a class="ref-pill" href="${esc(href)}">${esc(label)}</a>`;
    }).join(' ');
    bannerHtml = `<div class="route-notice-banner">
      <strong>Partonomy ref <code>${esc(res.segment)}</code> not found</strong> under <strong>${esc(res.parentLabel)}</strong> — showing nearest parent:
      ${sample ? `<div class="route-notice-choices">${sample}${(res.children || []).length > 12 ? ' <span class="small-id">…</span>' : ''}</div>` : ''}
    </div>`;
  }
  const slot = document.getElementById('routeNoticeSlot') || (() => {
    const el = document.createElement('div');
    el.id = 'routeNoticeSlot';
    const info = document.getElementById('infoDisplay');
    info?.parentNode?.insertBefore(el, info);
    return el;
  })();
  slot.innerHTML = bannerHtml;
}

function clearRouteNoticeBanner() {
  const slot = document.getElementById('routeNoticeSlot');
  if (slot) slot.innerHTML = '';
}

function getRouteNoticeSlot() {
  return document.getElementById('routeNoticeSlot') || (() => {
    const el = document.createElement('div');
    el.id = 'routeNoticeSlot';
    const info = document.getElementById('infoDisplay');
    info?.parentNode?.insertBefore(el, info);
    return el;
  })();
}

function formatMagicHash(raw) {
  const safe = String(raw || '').trim().replace(/#/g, '%23').replace(/\s+/g, '%20');
  return safe ? `#magic-from=${safe}` : '';
}

function renderMagicNoticeBanner(normInput, hit, meta) {
  const esc = (s) => String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const viaBits = [];
  if (hit?.propertyLabel) viaBits.push(`<strong>${esc(hit.propertyLabel)}</strong>${hit.id && hit.id !== hit.qid ? ` (<code>${esc(hit.id)}</code>)` : ''}`);
  const trace = [hit?.strategy, ...(meta?.endpoints || []).slice(0, 1), typeof meta?.durationMs === 'number' ? `${meta.durationMs}ms` : ''].filter(Boolean).join(' · ');
  const slot = getRouteNoticeSlot();
  slot.innerHTML = `<div class="route-notice-banner magic-notice-banner">
    <span>✨ resolved from <code>${esc(normInput)}</code>${viaBits.length ? ` via ${viaBits.join(' ')}` : ''}${trace ? ` · ${esc(trace)}` : ''}</span>
  </div>`;
}

async function resolveMagicRoute(rawInput) {
  const esc = (s) => String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const info = document.getElementById('infoDisplay');
  const heroSlot = document.getElementById('heroSlot');
  if (heroSlot) heroSlot.innerHTML = '';
  document.body.classList.remove('has-entity');
  document.documentElement.removeAttribute('data-has-entity');

  // Wait for bridge.js if window.yew.magic isn't attached yet
  if (!window.yew?.magic) {
    await waitForYew();
  }
  const magic = window.yew?.magic;
  const norm = magic?.normalizeMagicInput ? magic.normalizeMagicInput(rawInput) : String(rawInput || '').trim();
  if (!norm || !magic) {
    if (info) info.innerHTML = `<div class="magic-route-card"><p>Unable to resolve <code>${esc(rawInput)}</code>.</p></div>`;
    return;
  }

  if (info) {
    info.innerHTML = `<div class="magic-route-card"><p class="small-id">✨ Magic resolving <code>${esc(norm)}</code>…</p></div>`;
  }

  try {
    const res = await magic.resolve(norm);
    const hits = Array.isArray(res?.hits) ? res.hits : [];
    const uniqueQids = [...new Set(hits.map(h => h.qid).filter(Boolean))];
    const formatPath = window.yew?.router?.formatEntityPath || ((q) => `/${q}`);
    const buildSlug = window.yew?.router?.buildEntitySlug || (() => '');

    if (uniqueQids.length === 1) {
      const hit = hits[0];
      const slug = buildSlug(hit.itemLabel);
      const canonicalPath = formatPath(hit.qid, { slug });
      const magicHash = formatMagicHash(norm);
      window.location.replace(canonicalPath + magicHash);
      return;
    }

    if (uniqueQids.length > 1) {
      // Deduplicate by QID keeping highest-scored hit per entity
      const byQid = new Map();
      for (const h of hits) {
        if (!h.qid || byQid.has(h.qid)) continue;
        byQid.set(h.qid, h);
      }
      const trace = [res.strategy, ...(res._meta?.endpoints || []).slice(0, 1), typeof res._meta?.durationMs === 'number' ? `${res._meta.durationMs}ms` : ''].filter(Boolean).join(' · ');
      const itemsHtml = Array.from(byQid.values()).slice(0, 30).map(h => {
        const slug = buildSlug(h.itemLabel);
        const href = `${formatPath(h.qid, { slug })}${formatMagicHash(norm)}`;
        return `<li class="magic-hit-row">
          <a href="${esc(href)}" class="magic-hit-link">
            <span class="magic-hit-title">${esc(h.itemLabel || h.qid)}</span>
            <span class="small-id">${esc(h.qid)}</span>
          </a>
          <span class="magic-hit-prop">${esc(h.propertyLabel || h.propertyId)}${h.id && h.id !== h.qid ? `: <code>${esc(h.id)}</code>` : ''}</span>
        </li>`;
      }).join('');
      if (info) {
        info.innerHTML = `<div class="magic-route-card">
          <h3>✨ Magic resolver found ${byQid.size} matches for <code>${esc(norm)}</code></h3>
          <p class="small-id">Source: ${esc(trace || 'magic')}</p>
          <ul class="magic-hit-list">${itemsHtml}</ul>
        </div>`;
      }
      return;
    }

    // 0 hits: show unresolved card + any local tracking history stored under this exact URL/key
    let localHtml = '';
    try {
      const backend = typeof loadBackendData === 'function' ? await loadBackendData() : null;
      const rec = backend?.media?.[norm];
      if (rec && ((rec.consumptions?.length || 0) > 0 || (rec.queueVotes?.length || 0) > 0)) {
        const cCount = rec.consumptions?.length || 0;
        const vCount = rec.queueVotes?.length || 0;
        localHtml = `<div class="magic-local-record">
          <strong>Found in your tracking repos:</strong> ${cCount} consumption(s), ${vCount} queue vote(s) under this external URL.
        </div>`;
      }
    } catch {}
    const isHttp = /^https?:\/\//i.test(norm);
    const searchHint = norm.replace(/^https?:\/\/[^/]+\/?/i, '').replace(/[/?#=&_-]+/g, ' ').trim();
    const trace = [...(res?._meta?.endpoints || []).slice(0, 1), typeof res?._meta?.durationMs === 'number' ? `${res._meta.durationMs}ms` : ''].filter(Boolean).join(' · ');
    if (info) {
      info.innerHTML = `<div class="magic-route-card">
        <h3>✨ No Wikidata match for <code>${esc(norm)}</code></h3>
        <p class="small-id">Checked P8966 URL patterns &amp; external IDs${trace ? ` (${esc(trace)})` : ''}.</p>
        ${localHtml}
        <div class="magic-route-actions">
          ${searchHint ? `<a class="ref-pill" href="/?q=${encodeURIComponent(searchHint)}">Search "${esc(searchHint.slice(0, 40))}" in ueue</a>` : ''}
          ${isHttp ? `<a class="ref-pill" href="${esc(norm)}" target="_blank" rel="noopener">Open original URL ↗</a>` : ''}
          <a class="ref-pill" href="https://www.wikidata.org/wiki/Special:NewItem" target="_blank" rel="noopener">Create on Wikidata ↗</a>
        </div>
      </div>`;
    }
  } catch (err) {
    console.error('Magic route resolution failed:', err);
    if (info) {
      info.innerHTML = `<div class="magic-route-card"><p>Magic resolution failed for <code>${esc(norm)}</code>: ${esc(err?.message || String(err))}</p></div>`;
    }
  }
}

async function navigateFromUrl() {
  window.__ueueMark?.('nav', document.readyState);
  if (!window.yew?.router) {
    await waitForYew();
  }
  clearRouteNoticeBanner();
  const route = getParsedCurrentRoute();
  const details = document.getElementById('searchDetails');

  if (route.kind === 'search') {
    window._activeRouteRef = null;
    if (details) details.setAttribute('open', '');
    const inp = document.getElementById('searchInput');
    if (inp) inp.value = route.query;
    performSearch(route.query, 0, { pushHistory: false });
    return;
  }

  if (route.kind === 'entity') {
    if (details) details.removeAttribute('open');
    // If the URL carries a #magic-from=... provenance hash (e.g. after reload or shared link), show the subtle whisper
    const hash = window.location.hash || '';
    const magicFromMatch = hash.match(/^#magic-from=(.+)$/);
    if (magicFromMatch) {
      let src = magicFromMatch[1];
      try { src = decodeURIComponent(src); } catch {}
      renderMagicNoticeBanner(src, null, null);
    }
    if (route.ordinals && route.ordinals.length > 0 && window.yew?.router?.resolvePartonomyPath) {
      window._activeRouteRef = { rootQid: route.rootQid, slug: route.slug, ordinals: route.ordinals };
      const info = document.getElementById('infoDisplay');
      if (info && !window.currentEntity) {
        info.innerHTML = `<p class="small-id" style="padding:1rem;">Resolving ${route.rootQid}/${route.ordinals.join('/')}…</p>`;
      }
      try {
        const hierarchy = await SeriesDataAPI.getHierarchyForEntity(route.rootQid);
        let disambigMap = hierarchy?.structure?.disambig ? { ...hierarchy.structure.disambig } : null;
        if (!disambigMap || !disambigMap[route.rootQid]) {
          const colliding = window.yew.router.findCollidingSiblingQids?.(hierarchy) || [];
          const need = Array.from(new Set([...colliding, route.rootQid])).filter(q => !disambigMap?.[q]);
          const fetched = need.length > 0 ? await window.yew.router.fetchDisambigMap(need) : {};
          disambigMap = { ...(disambigMap || {}), ...fetched };
        }
        const res = window.yew.router.resolvePartonomyPath(hierarchy, route.rootQid, route.ordinals, disambigMap);
        if (res.status === 'ok') {
          // Normalize root slug (including canonical -YYYY year) & upgrade any slug segments to cleaner P1545 ordinals when available!
          const bestSegs = (Array.isArray(res.canonicalSegments) && res.canonicalSegments.length === route.ordinals.length)
            ? res.canonicalSegments
            : route.ordinals;
          const rootYear = disambigMap?.[route.rootQid]?.year || '';
          const rootSlug = res.rootLabel ? window.yew.router.buildEntitySlug(res.rootLabel, rootYear) : route.slug;
          const normPath = window.yew.router.formatEntityPath(route.rootQid, { slug: rootSlug || route.slug, ordinals: bestSegs });
          if (normPath !== window.location.pathname) {
            const keepParams = new URLSearchParams(window.location.search);
            keepParams.delete('id');
            const qs = keepParams.toString();
            history.replaceState({}, '', normPath + (qs ? '?' + qs : '') + window.location.hash);
            window._activeRouteRef.slug = rootSlug || route.slug;
            window._activeRouteRef.ordinals = bestSegs;
          }
          fetchEntity(res.qid, false);
        } else {
          // Keep window._activeRouteRef set so renderEntity preserves what the user punched into the URL bar!
          renderPartonomyNoticeBanner(res.status, res, route);
          fetchEntity(res.parentQid, false);
        }
      } catch (err) {
        console.error('Partonomy route resolution failed:', err);
        window._activeRouteRef = null;
        fetchEntity(route.rootQid, false);
      }
    } else {
      window._activeRouteRef = null;
      fetchEntity(route.rootQid, false);
    }
    return;
  }

  if (route.kind === 'external' || route.kind === 'magic' || (route.kind === 'unknown' && route.raw)) {
    window._activeRouteRef = null;
    if (details) details.removeAttribute('open');
    resolveMagicRoute(route.raw);
    return;
  }

  // Home page — preserve Edge-SSR #homeContent when already rendered!
  window._activeRouteRef = null;
  if (details) details.removeAttribute('open');
  const heroSlot = document.getElementById('heroSlot');
  if (heroSlot) heroSlot.innerHTML = '';
  document.body.classList.remove('has-entity');
  document.documentElement.removeAttribute('data-has-entity');
  const info = document.getElementById('infoDisplay');
  const homeEl = info?.querySelector('#homeContent[data-ssr="1"]');
  if (homeEl) {
    const HOME_SNAP_KEY = 'ueue.homeSnap.v1';
    const saveHomeSnapshot = () => {
      try {
        if (!document.body.contains(homeEl)) return;
        const clone = homeEl.cloneNode(true);
        const cloneSync = clone.querySelector('#homeSyncSlot');
        if (cloneSync) cloneSync.innerHTML = '';
        sessionStorage.setItem(HOME_SNAP_KEY, JSON.stringify({
          url: location.pathname + location.search,
          ts: Date.now(),
          scrollY: Math.round(window.scrollY || 0),
          html: clone.innerHTML,
        }));
      } catch {}
    };

    // On Back/Forward navigation, restore full loaded-more DOM + scroll if bfcache missed
    try {
      const navEntry = performance.getEntriesByType?.('navigation')?.[0];
      if (navEntry?.type === 'back_forward' && !new URLSearchParams(location.search).has('refresh')) {
        const raw = sessionStorage.getItem(HOME_SNAP_KEY);
        if (raw) {
          const snap = JSON.parse(raw);
          if (snap && snap.url === (location.pathname + location.search) && snap.html && (Date.now() - (snap.ts || 0)) < 30 * 60 * 1000) {
            homeEl.innerHTML = snap.html;
            const y = Number(snap.scrollY) || 0;
            if (y > 0) {
              requestAnimationFrame(() => window.scrollTo(0, y));
              setTimeout(() => { if (Math.abs(window.scrollY - y) > 20) window.scrollTo(0, y); }, 80);
            }
          }
        }
      }
    } catch {}

    // Dock #gitSyncStatus cleanly onto the right side of the Home utility bar so it never pushes results down
    const syncEl = document.getElementById('gitSyncStatus');
    const syncSlot = document.getElementById('homeSyncSlot');
    if (syncEl && syncSlot && syncEl.parentNode !== syncSlot) {
      syncSlot.innerHTML = '';
      syncSlot.appendChild(syncEl);
    }

    // Report any 404 cover URLs (collected during HTML parse or late onerror) to /api/yew/cover-dead
    // so Cloudflare verifies with HEAD and skips them at SSR time on future loads (zero broken-icon flash).
    const flushDeadCoverReports = () => {
      try {
        const queued = Array.isArray(window.__ueueDeadImgs) ? window.__ueueDeadImgs.splice(0) : [];
        if (!queued.length) return;
        const reported = window.__ueueReportedDeadImgs || (window.__ueueReportedDeadImgs = new Set());
        const fresh = Array.from(new Set(queued)).filter(u => u && /^https:\/\//i.test(u) && !reported.has(u));
        if (!fresh.length) return;
        fresh.forEach(u => reported.add(u));
        fetch('/api/yew/cover-dead', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ urls: fresh }),
          keepalive: true,
        }).catch(() => {});
      } catch {}
    };

    // Track Home card image load / error / fallback-swap timings for Copy ALL Diagnostics
    const attachHomeImgDiag = () => {
      try {
        flushDeadCoverReports();
        const imgDiag = { total: 0, loaded: 0, errored: 0, events: [] };
        window._homeImgDiag = imgDiag;
        const imgs = Array.from(homeEl.querySelectorAll('.home-card[data-qid] .home-card-poster img'));
        imgDiag.total = imgs.length;
        for (const img of imgs) {
          const qid = img.closest('.home-card')?.getAttribute('data-qid') || '?';
          const origSrc = img.getAttribute('src') || '';
          const host = (() => { try { return new URL(origSrc).host; } catch { return '?'; } })();
          const record = (ev) => {
            const curUrl = img.currentSrc || img.src || origSrc;
            const perfEntries = performance.getEntriesByName?.(curUrl) || [];
            const lastPerf = perfEntries.length ? perfEntries[perfEntries.length - 1] : null;
            imgDiag.events.push({
              qid,
              ev,
              t: Math.round(performance.now()),
              host,
              curHost: (() => { try { return new URL(curUrl).host; } catch { return '?'; } })(),
              loading: img.getAttribute('loading') || '',
              natW: img.naturalWidth || 0,
              xfer: lastPerf ? (typeof lastPerf.transferSize === 'number' ? lastPerf.transferSize : -1) : -1,
            });
          };
          if (img.complete) {
            if (img.naturalWidth > 0) { imgDiag.loaded++; record('complete-ok'); }
            else { imgDiag.errored++; record('complete-err'); }
          } else {
            img.addEventListener('load', () => { imgDiag.loaded++; record('load'); });
            img.addEventListener('error', () => {
              imgDiag.errored++;
              record('error');
              setTimeout(flushDeadCoverReports, 150);
            });
          }
        }
        setTimeout(flushDeadCoverReports, 500);
      } catch {}
    };
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', attachHomeImgDiag, { once: true });
    } else {
      attachHomeImgDiag();
    }

    // Upgrade Home cards from local yewSwrCache so any entity visited locally shows its exact verified cover immediately
    waitForYew().then(async () => {
      const getCached = window.yew?.coverArt?.getCachedCoverUrl;
      if (!getCached) return;
      const cards = Array.from(homeEl.querySelectorAll('.home-card[data-qid]'));
      await Promise.all(cards.map(async (card) => {
        const qid = card.getAttribute('data-qid');
        if (!qid) return;
        const poster = card.querySelector('.home-card-poster');
        if (!poster) return;
        const hit = await getCached(qid).catch(() => null);
        if (!hit?.url) return;
        const existingImg = poster.querySelector('img');
        // Never jarringly overwrite an already-rendered poster image on Home; only fill imageless cards!
        if (existingImg) return;
        const typo = poster.querySelector('.home-typo-cover');
        const img = document.createElement('img');
        img.src = hit.url;
        img.alt = card.querySelector('.home-card-title')?.textContent || qid;
        img.loading = 'lazy';
        img.onerror = () => { img.remove(); if (typo) typo.style.display = ''; };
        img.onload = () => { if (typo) typo.style.display = 'none'; };
        poster.insertBefore(img, poster.querySelector('.home-card-badge') || null);
      }));
    }).catch(() => {});

    const applyViewAndSize = (view, size) => {
      const v = view === 'list' ? 'list' : 'cards';
      const s = (size === 's' || size === 'l') ? size : 'm';
      homeEl.classList.remove('home-view-cards', 'home-view-list', 'home-size-s', 'home-size-m', 'home-size-l');
      homeEl.classList.add(`home-view-${v}`, `home-size-${s}`);
      document.documentElement.setAttribute('data-home-size', s);
      homeEl.setAttribute('data-view', v);
      homeEl.setAttribute('data-size', s);
      homeEl.querySelectorAll('a[data-home-view]').forEach(a => a.classList.toggle('active', a.getAttribute('data-home-view') === v));
      homeEl.querySelectorAll('a[data-home-size]').forEach(a => a.classList.toggle('active', a.getAttribute('data-home-size') === s));
    };

    // Restore saved view/size preferences unless explicitly overridden by URL params
    try {
      const u = new URL(location.href);
      const savedView = u.searchParams.get('view') || localStorage.getItem('ueue.homeView') || homeEl.getAttribute('data-view') || 'cards';
      const savedSize = u.searchParams.get('size') || localStorage.getItem('ueue.homeSize') || homeEl.getAttribute('data-size') || 'm';
      applyViewAndSize(savedView, savedSize);
    } catch {}

    if (!homeEl._togglesBound) {
      homeEl._togglesBound = true;

      // 0 checked = show everything; checking 1+ boxes filters to just those checked types
      const applyFacetFilter = (sectionKey) => {
        const sec = homeEl.querySelector(`[data-home-section="${sectionKey}"]`);
        if (!sec) return;
        const bar = sec.querySelector(`[data-facet-bar="${sectionKey}"]`);
        if (!bar) return;
        const boxes = Array.from(bar.querySelectorAll(`input[type="checkbox"][data-facet-section="${sectionKey}"]`));
        const checked = new Set(boxes.filter(b => b.checked).map(b => b.getAttribute('data-facet-type') || ''));
        const hasFilter = checked.size > 0;
        let visibleCount = 0;
        let totalCount = 0;
        const grids = sectionKey === 'released'
          ? [sec.querySelector('[data-grid="released"]')]
          : Array.from(sec.querySelectorAll('.home-card-grid'));
        grids.forEach(g => {
          if (!g) return;
          const isVisiblePane = !g.hidden;
          g.querySelectorAll('a.home-card').forEach(card => {
            const t = (card.getAttribute('data-item-type') || '').trim();
            const hide = hasFilter && !checked.has(t);
            card.hidden = hide;
            if (isVisiblePane) {
              totalCount++;
              if (!hide) visibleCount++;
            }
          });
        });
        const note = bar.querySelector('[data-facet-note]');
        if (note) note.textContent = hasFilter ? ` · ${checked.size} active (${visibleCount} of ${totalCount} shown)` : '';
        if (sectionKey === 'released') {
          const countEl = sec.querySelector('[data-rel-count]');
          if (countEl && hasFilter) countEl.textContent = `showing ${visibleCount} of ${totalCount} loaded`;
        }
      };

      const rebuildFacetBar = (sectionKey) => {
        const sec = homeEl.querySelector(`[data-home-section="${sectionKey}"]`);
        if (!sec) return;
        // If All Releases uses the hierarchical Wikidata ontology bars, don't overwrite them with flat P31 facets!
        if (sectionKey === 'released' && sec.querySelector('[data-ont-bar]')) return;
        const anchor = sectionKey === 'released'
          ? sec.querySelector('[data-grid="released"]')
          : sec.querySelector('[data-trending-blocks]');
        if (!anchor) return;
        const cards = sectionKey === 'released'
          ? Array.from(anchor.querySelectorAll('a.home-card'))
          : Array.from(anchor.querySelectorAll('[data-toggle-pane="trending:creative"] a.home-card'));
        const counts = new Map();
        for (const c of cards) {
          const t = (c.getAttribute('data-item-type') || '').trim();
          if (t) counts.set(t, (counts.get(t) || 0) + 1);
        }
        const top = Array.from(counts.entries()).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 14);
        let bar = sec.querySelector(`[data-facet-bar="${sectionKey}"]`);
        if (top.length < 2) {
          if (bar) bar.remove();
          sec.querySelectorAll('a.home-card').forEach(c => { c.hidden = false; });
          return;
        }
        const wasOpen = bar ? bar.hasAttribute('open') : false;
        // Track POSITIVE selected set so newly loaded types stay unchecked!
        const prevSelected = new Set(
          bar ? Array.from(bar.querySelectorAll('input[type="checkbox"]:checked')).map(b => b.getAttribute('data-facet-type')) : []
        );
        if (!bar) {
          bar = document.createElement('details');
          bar.className = 'home-facets-details';
          bar.setAttribute('data-facet-bar', sectionKey);
          anchor.insertAdjacentElement('beforebegin', bar);
        }
        if (wasOpen) bar.setAttribute('open', '');
        const esc = (s) => String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
        const paramName = sectionKey === 'released' ? 'relType' : 'trendType';
        const checks = top.map(([t, n]) =>
          `<label class="home-facet-check"><input type="checkbox" name="${paramName}" value="${esc(t)}"${prevSelected.has(t) ? ' checked' : ''} data-facet-section="${sectionKey}" data-facet-type="${esc(t)}"><span>${esc(t)} <span class="small-id">(${n})</span></span></label>`
        ).join('');
        bar.innerHTML = `<summary class="home-facets-summary"><span>filter by type (${top.length} in view)<span class="home-facets-active-note" data-facet-note></span></span><span class="chevron">▼</span></summary>
          <form class="home-facets-form" method="GET" action="/" data-facet-form="${sectionKey}">
            <div class="home-facets-actions">
              <span class="small-id">tick any to filter (none = all)</span>
              <button type="button" class="home-facet-action-btn" data-facet-section="${sectionKey}" data-facet-action="clear">clear</button>
            </div>
            <div class="home-facets-checks">${checks}</div>
          </form>`;
        applyFacetFilter(sectionKey);
      };

      const applyTrendingRank = (algo) => {
        const sec = homeEl.querySelector('[data-home-section="trending"]');
        if (!sec) return;
        const a = (algo === 'breakout' || algo === 'hot' || algo === 'reddit') ? algo : 'views';
        sec.setAttribute('data-trend-rank', a);
        sec.querySelectorAll('a[data-trend-rank]').forEach(el => el.classList.toggle('active', el.getAttribute('data-trend-rank') === a));
        const nowMs = Date.now();
        const scoreCard = (card) => {
          const v = Math.max(1, Number(card.getAttribute('data-base-views')) || 0);
          if (a === 'breakout') {
            const prev = Math.max(0, Number(card.getAttribute('data-prev-views')) || 0);
            return v / (prev + 50_000);
          }
          if (a === 'hot') {
            const relStr = card.getAttribute('data-release-date') || '';
            const relTs = relStr ? Date.parse(relStr) : NaN;
            const days = !isNaN(relTs) ? Math.max(0, (nowMs - relTs) / 86400_000) : 365;
            return v / Math.pow(days + 2, 1.5);
          }
          if (a === 'reddit') {
            const relStr = card.getAttribute('data-release-date') || '';
            const relTs = relStr ? Date.parse(relStr) : (nowMs - 365 * 86400_000);
            const epochDays = (isNaN(relTs) ? (nowMs - 365 * 86400_000) : relTs) / 86400_000;
            return Math.log10(v) + (epochDays / 14);
          }
          return v;
        };
        const formatScore = (s) => {
          if (!isFinite(s) || a === 'views') return '';
          if (a === 'breakout') return `${s >= 10 ? s.toFixed(1) : s.toFixed(2)}×`;
          if (a === 'hot') {
            const txt = s >= 1e6 ? `${(s / 1e6).toFixed(1)}M`
              : s >= 1e3 ? `${(s / 1e3).toFixed(1)}k`
              : s >= 10 ? String(Math.round(s))
              : s.toFixed(1);
            return `hot ${txt}`;
          }
          if (a === 'reddit') return `score ${s.toFixed(1)}`;
          return '';
        };
        sec.querySelectorAll('[data-trending-blocks] .home-card-grid').forEach(grid => {
          const cards = Array.from(grid.querySelectorAll('a.home-card'));
          const scored = cards.map(c => ({ card: c, score: scoreCard(c) }));
          scored.sort((x, y) => y.score - x.score);
          scored.forEach(({ card, score }) => {
            grid.appendChild(card);
            const scoreStr = formatScore(score);
            const baseBadge = card.getAttribute('data-base-badge')
              || card.querySelector('.home-card-badge')?.firstChild?.textContent?.trim()
              || '';
            if (baseBadge) {
              const relDate = card.getAttribute('data-release-date') || '';
              card.querySelectorAll('.home-card-badge, .home-card-list-badge').forEach(el => {
                el.textContent = baseBadge;
                if (scoreStr) {
                  el.appendChild(document.createTextNode(' '));
                  const sp = document.createElement('span');
                  sp.className = 'home-card-score';
                  sp.textContent = `· ${scoreStr}`;
                  el.appendChild(sp);
                }
                if (relDate) {
                  const sub = document.createElement('span');
                  sub.className = 'home-card-badge-sub';
                  sub.textContent = relDate;
                  el.appendChild(sub);
                }
              });
            }
          });
        });
      };

      // Restore saved Trending ranking preference (if URL didn't override)
      try {
        const u = new URL(location.href);
        const savedRank = u.searchParams.get('trendRank') || localStorage.getItem('ueue.trendRank') || '';
        if (savedRank && savedRank !== 'views') applyTrendingRank(savedRank);
      } catch {}

      // Self-heal if SSR Trending came back empty on a cold subrequest spike
      setTimeout(() => {
        const tSec = homeEl.querySelector('[data-home-section="trending"]');
        if (tSec && tSec.querySelectorAll('a.home-card').length === 0) {
          loadTrendingTimeline(tSec.getAttribute('data-trend-period') || 'month', '', { count: 2 });
        }
      }, 50);

      const setSectionLoading = (sec, beforeEl, msg, { isError = false } = {}) => {
        if (!sec || !beforeEl) return;
        let banner = sec.querySelector('.home-loading-status');
        if (!banner) {
          banner = document.createElement('div');
          banner.className = 'home-loading-status';
          banner.setAttribute('role', 'status');
          banner.setAttribute('aria-live', 'polite');
          beforeEl.parentNode?.insertBefore(banner, beforeEl);
        }
        banner.classList.toggle('is-error', Boolean(isError));
        if (msg) {
          banner.textContent = msg;
          banner.hidden = false;
        } else {
          banner.hidden = true;
          banner.textContent = '';
        }
      };

      const loadTrendingTimeline = async (period, val, { append = false, limit = null, count = null } = {}) => {
        const sec = homeEl.querySelector('[data-home-section="trending"]');
        if (!sec) return;
        const cap = Number(limit || sec.getAttribute('data-trend-limit')) || 12;
        const blocksWrap = sec.querySelector('[data-trending-blocks]');
        const activeScope = sec.querySelector('a[data-toggle-group="trending"].active')?.getAttribute('data-toggle-val') || 'creative';
        const cnt = count || (append ? 1 : 2);
        const scopeWord = activeScope === 'all' ? 'everything' : 'creative works';
        const trendMsg = append
          ? `Loading top ${cap} trending ${scopeWord} for ${val || period || 'older period'}…`
          : `Loading top ${cap} trending ${scopeWord} (${val || period || 'month'})…`;
        setSectionLoading(sec, blocksWrap, trendMsg);
        if (!append && blocksWrap) {
          blocksWrap.style.opacity = '0.55';
        }
        try {
          const qs = new URLSearchParams({
            section: 'trending',
            period: period || 'month',
            limit: String(cap),
            count: String(cnt),
            scope: activeScope,
          });
          if (val) qs.set('val', val);
          if (append && blocksWrap) {
            const shownQids = Array.from(new Set(
              Array.from(blocksWrap.querySelectorAll('a.home-card[data-qid]'))
                .map(c => c.getAttribute('data-qid'))
                .filter(Boolean)
            )).slice(0, 200);
            if (shownQids.length) qs.set('exclude', shownQids.join(','));
          }
          const res = await fetch(`/api/yew/home?${qs.toString()}`, { cache: 'no-store' });
          if (!res.ok) {
            let errDetail = `HTTP ${res.status}`;
            try { const ej = await res.json(); if (ej?.error) errDetail = ej.error; } catch {}
            setSectionLoading(sec, blocksWrap, `Failed: ${trendMsg.replace(/…$/, '')} (${errDetail})`, { isError: true });
            return;
          }
          const data = await res.json();
          if (blocksWrap && data.blocksHtml != null) {
            if (append) {
              blocksWrap.insertAdjacentHTML('beforeend', data.blocksHtml);
              // Roll cumulative views & "since <period>" onto existing newer cards that were deduped!
              const fmtV = (n) => n >= 1e6 ? `${(n / 1e6).toFixed(1).replace(/\.0$/, '')}M` : n >= 1e3 ? `${Math.round(n / 1e3)}K` : String(n);
              if (data.carryover && data.sinceLabel) {
                for (const [qid, addViews] of Object.entries(data.carryover)) {
                  blocksWrap.querySelectorAll(`a.home-card[data-qid="${qid}"]`).forEach(card => {
                    const prevCum = Number(card.getAttribute('data-cum-views') || card.getAttribute('data-base-views')) || 0;
                    const prevV = Number(card.getAttribute('data-prev-views')) || 0;
                    const baseText = card.getAttribute('data-base-views-text') || '';
                    const nextCum = prevCum + (Number(addViews) || 0);
                    card.setAttribute('data-cum-views', String(nextCum));
                    card.setAttribute('data-prev-views', String(prevV + (Number(addViews) || 0)));
                    const label = `${baseText} views (${fmtV(nextCum)} since ${data.sinceLabel})`;
                    const relDate = card.getAttribute('data-release-date') || '';
                    card.setAttribute('data-base-badge', label);
                    card.querySelectorAll('.home-card-badge, .home-card-list-badge').forEach(el => {
                      el.textContent = label;
                      if (relDate) {
                        const sub = document.createElement('span');
                        sub.className = 'home-card-badge-sub';
                        sub.textContent = relDate;
                        el.appendChild(sub);
                      }
                    });
                  });
                }
              }
            } else {
              blocksWrap.innerHTML = data.blocksHtml || '<p class="small-id" style="opacity:0.65;">No matching Wikipedia pageviews for this period.</p>';
            }
          }
          sec.setAttribute('data-trend-period', data.period || period || 'month');
          sec.setAttribute('data-trend-limit', String(cap));
          sec.querySelectorAll('a[data-trend-period]').forEach(a => a.classList.toggle('active', a.getAttribute('data-trend-period') === (data.period || period || 'month')));
          sec.querySelectorAll('a[data-trend-limit]').forEach(a => a.classList.toggle('active', Number(a.getAttribute('data-trend-limit')) === cap));
          const moreRow = sec.querySelector('.home-load-more-row');
          const moreBtn = sec.querySelector('[data-home-more="trending"]');
          if (moreRow) moreRow.hidden = !data.nextVal;
          if (moreBtn && data.nextVal) {
            moreBtn.setAttribute('data-next-val', data.nextVal);
            moreBtn.textContent = `Load ${data.nextLabel || data.nextVal} ↓`;
          }
          rebuildFacetBar('trending');
          const curRank = sec.getAttribute('data-trend-rank') || 'views';
          if (curRank !== 'views') applyTrendingRank(curRank);
          if (!append) {
            try {
              const u = new URL(location.href);
              const pFinal = data.period || period || 'month';
              if (pFinal !== 'month') u.searchParams.set('trendPeriod', pFinal); else u.searchParams.delete('trendPeriod');
              if (cap !== 12) u.searchParams.set('trendLimit', String(cap)); else u.searchParams.delete('trendLimit');
              u.searchParams.delete('trendVal');
              u.searchParams.delete('trendingDate');
              history.replaceState({}, '', u.pathname + (u.search || ''));
            } catch {}
          }
          setSectionLoading(sec, blocksWrap, '');
        } catch (err) {
          setSectionLoading(sec, blocksWrap, `Failed: ${trendMsg.replace(/…$/, '')} (${err?.message || 'network error / timeout'})`, { isError: true });
        } finally {
          if (blocksWrap) blocksWrap.style.opacity = '';
        }
      };

      const getSelectedOnt = (axis) => {
        const sec = homeEl.querySelector('[data-home-section="released"]');
        if (!sec) return [];
        const boxes = sec.querySelectorAll(`input[type="checkbox"][data-ont-axis="${axis}"]:checked`);
        return Array.from(new Set(Array.from(boxes).map(b => b.getAttribute('data-ont-check')).filter(Boolean)));
      };

      const refreshOntShownCounts = () => {
        const sec = homeEl.querySelector('[data-home-section="released"]');
        const grid = sec?.querySelector('[data-grid="released"]');
        if (!sec || !grid) return;
        const typeCounts = new Map();
        const genreCounts = new Map();
        grid.querySelectorAll('a.home-card').forEach(card => {
          const t = (card.getAttribute('data-item-type') || '').trim().toLowerCase();
          if (t) typeCounts.set(t, (typeCounts.get(t) || 0) + 1);
          const gTxt = card.querySelector('.home-card-genres')?.textContent || '';
          gTxt.split(',').forEach(g => {
            const k = g.trim().toLowerCase();
            if (k) genreCounts.set(k, (genreCounts.get(k) || 0) + 1);
          });
        });
        sec.querySelectorAll('[data-ont-cnt-label]').forEach(sp => {
          const ax = sp.getAttribute('data-ont-cnt-axis');
          const lbl = sp.getAttribute('data-ont-cnt-label') || '';
          const n = (ax === 'genre' ? genreCounts.get(lbl) : typeCounts.get(lbl)) || 0;
          sp.textContent = n > 0 ? `(${n} shown)` : '';
        });
      };

      const fullOntCache = { type: null, genre: null };
      const fullOntPending = { type: null, genre: null };
      const fmtOntTot = (n) => n >= 1e6 ? `${(n / 1e6).toFixed(1).replace(/\.0$/, '')}M`
        : n >= 1e3 ? `${(n / 1e3).toFixed(1).replace(/\.0$/, '')}K`
        : String(n);

      const ensureFullOntTree = async (axis) => {
        const ax = axis === 'genre' ? 'genre' : 'type';
        if (fullOntCache[ax]) return fullOntCache[ax];
        if (!fullOntPending[ax]) {
          fullOntPending[ax] = fetch(`/api/yew/home?section=ontology-tree&axis=${ax}`)
            .then(r => r.ok ? r.json() : null)
            .then(d => {
              if (!d || !Array.isArray(d.nodes)) return null;
              const byId = new Map();
              const childrenOf = new Map();
              const roots = [];
              for (const row of d.nodes) {
                const [id, label, parentId, count, total, kidCount, desc] = row;
                const node = { id, label, parentId: parentId || '', count, total, kidCount, desc, labelLower: String(label || '').toLowerCase() };
                byId.set(id, node);
                if (!node.parentId) {
                  roots.push(node);
                } else {
                  if (!childrenOf.has(node.parentId)) childrenOf.set(node.parentId, []);
                  childrenOf.get(node.parentId).push(node);
                }
              }
              const built = { axis: ax, totalNodes: d.totalNodes || d.nodes.length, rootCount: roots.length, byId, childrenOf, roots };
              fullOntCache[ax] = built;
              return built;
            })
            .catch(() => null)
            .finally(() => { fullOntPending[ax] = null; });
        }
        return fullOntPending[ax];
      };

      const appendMoreOntRoots = async (listEl, chunk = 80) => {
        if (!listEl || listEl.getAttribute('data-ont-exhausted') === '1' || listEl.getAttribute('data-ont-appending') === '1') return;
        const axis = listEl.getAttribute('data-ont-list') || 'type';
        const paramName = listEl.getAttribute('data-ont-param') || (axis === 'genre' ? 'relGenre' : 'relClass');
        const off = Number(listEl.getAttribute('data-ont-offset')) || 24;
        listEl.setAttribute('data-ont-appending', '1');
        try {
          const tree = await ensureFullOntTree(axis);
          if (!tree || !tree.roots.length) return;
          const selectedSet = new Set(getSelectedOnt(axis));
          const existing = new Set(Array.from(listEl.querySelectorAll(':scope > [data-ont-node]')).map(el => el.getAttribute('data-ont-node')));
          const slice = tree.roots.slice(off, off + chunk).filter(n => !existing.has(n.id));
          if (slice.length) {
            listEl.insertAdjacentHTML('beforeend', slice.map(n =>
              renderLazyOntRowHtml(n, axis, paramName, { checked: selectedSet.has(n.id) })
            ).join(''));
          }
          const nextOff = off + chunk;
          listEl.setAttribute('data-ont-offset', String(nextOff));
          if (nextOff >= tree.roots.length) listEl.setAttribute('data-ont-exhausted', '1');
          refreshOntShownCounts();
        } finally {
          listEl.removeAttribute('data-ont-appending');
        }
      };

      const revealOntNodeInTree = async (qid, axis, paramName, listEl, { check = true, scroll = true, highlight = true } = {}) => {
        if (!listEl || !qid) return null;
        const tree = await ensureFullOntTree(axis);
        const targetNode = tree?.byId?.get(qid);
        let box = listEl.querySelector(`input[data-ont-check="${qid}"][data-ont-axis="${axis}"]`);
        if (targetNode) {
          // If it was pinned at top-level by SSR even though it has a parent, remove the flat top-level chip first
          if (targetNode.parentId) {
            const topFlat = listEl.querySelector(`:scope > [data-ont-node="${qid}"]`);
            if (topFlat) { topFlat.remove(); box = null; }
          }
          if (!box) {
            const chain = [];
            let cur = targetNode;
            const guard = new Set();
            while (cur && !guard.has(cur.id)) {
              guard.add(cur.id);
              chain.unshift(cur);
              cur = cur.parentId ? tree.byId.get(cur.parentId) : null;
            }
            const rootNode = chain[0];
            let rootRow = listEl.querySelector(`:scope > [data-ont-node="${rootNode.id}"]`);
            if (!rootRow) {
              listEl.insertAdjacentHTML('beforeend', renderLazyOntRowHtml(rootNode, axis, paramName, { checked: check && rootNode.id === qid }));
              rootRow = listEl.querySelector(`:scope > [data-ont-node="${rootNode.id}"]`);
            }
            const selectedSet = new Set(getSelectedOnt(axis));
            if (check) selectedSet.add(qid);
            let parentRow = rootRow;
            for (let i = 0; i < chain.length - 1; i++) {
              const anc = chain[i];
              const nextChild = chain[i + 1];
              const kidsEl = parentRow?.querySelector(`:scope > [data-ont-kids-for="${anc.id}"]`);
              const expBtn = parentRow?.querySelector(`:scope > .home-ont-row-head > [data-ont-expand="${anc.id}"]`);
              if (!kidsEl) break;
              kidsEl.hidden = false;
              if (expBtn) {
                expBtn.textContent = expBtn.textContent.replace(/^▸/, '▾');
                expBtn.classList.add('is-open');
              }
              const allKids = tree.childrenOf.get(anc.id) || [];
              const targetIdx = allKids.findIndex(k => k.id === nextChild.id);
              const needCount = Math.max(40, targetIdx + 10);
              if (kidsEl.getAttribute('data-ont-loaded') !== '1' || !kidsEl.querySelector(`:scope > [data-ont-node="${nextChild.id}"]`)) {
                const esc = (s) => String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
                const slice = allKids.slice(0, needCount);
                const hasMore = slice.length < allKids.length;
                const rowsHtml = slice.map(k =>
                  renderLazyOntRowHtml(k, axis, paramName, { checked: selectedSet.has(k.id) })
                ).join('');
                const moreHtml = hasMore
                  ? `<button type="button" class="home-ont-more-btn" data-ont-more="${esc(anc.id)}" data-ont-axis="${esc(axis)}" data-ont-param="${esc(paramName)}" data-ont-offset="${slice.length}">Load more (${slice.length} of ${allKids.length}) ↓</button>`
                  : '';
                kidsEl.innerHTML = rowsHtml + moreHtml;
                kidsEl.setAttribute('data-ont-loaded', '1');
              }
              parentRow = kidsEl.querySelector(`:scope > [data-ont-node="${nextChild.id}"]`);
            }
            box = listEl.querySelector(`input[data-ont-check="${qid}"][data-ont-axis="${axis}"]`);
          }
        }
        if (box) {
          if (check) box.checked = true;
          const rowHead = box.closest('.home-ont-row-head');
          if (rowHead) {
            if (highlight) {
              rowHead.classList.add('is-highlighted');
              setTimeout(() => rowHead.classList.remove('is-highlighted'), 1600);
            }
            if (scroll) rowHead.scrollIntoView({ block: 'center', behavior: 'smooth' });
          }
        }
        return box;
      };

      // Pre-warm the full rolled-up tree (~55KB gzipped), fill scrollable pane, and relocate any SSR-pinned child selections into their real parent/sibling spot
      homeEl.addEventListener('toggle', (e) => {
        const det = e.target;
        if (det && det.matches && det.matches('details[data-ont-bar]') && det.open) {
          const ax = det.getAttribute('data-ont-bar');
          const paramName = det.getAttribute('data-ont-param') || (ax === 'genre' ? 'relGenre' : 'relClass');
          if (ax) {
            const listEl = det.querySelector(`[data-ont-list="${ax}"]`);
            if (listEl && !listEl.getAttribute('data-ont-scroll-wired')) {
              listEl.setAttribute('data-ont-scroll-wired', '1');
              listEl.addEventListener('scroll', () => {
                if (listEl.scrollTop + listEl.clientHeight >= listEl.scrollHeight - 180) {
                  appendMoreOntRoots(listEl, 80);
                }
              }, { passive: true });
            }
            (async () => {
              await appendMoreOntRoots(listEl, 60);
              const tree = await ensureFullOntTree(ax);
              if (!tree || !listEl) return;
              const topChecked = Array.from(listEl.querySelectorAll(`:scope > [data-ont-node] > .home-ont-row-head input[data-ont-check][data-ont-axis="${ax}"]:checked`))
                .map(b => b.getAttribute('data-ont-check'))
                .filter(q => q && tree.byId.get(q)?.parentId);
              for (let i = 0; i < topChecked.length; i++) {
                await revealOntNodeInTree(topChecked[i], ax, paramName, listEl, { check: true, scroll: i === 0, highlight: true });
              }
              if (topChecked.length) refreshOntShownCounts();
            })();
          }
        }
      }, true);

      const renderLazyOntRowHtml = (node, axis, paramName, { checked = false, showQid = false } = {}) => {
        const esc = (s) => String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
        const kidCnt = Number(node.kidCount) || 0;
        const canExp = kidCnt > 0 || node.kidCount === undefined;
        const expLabel = kidCnt > 0 ? `▸ ${kidCnt}` : '▸';
        const lblKey = String(node.label || '').trim().toLowerCase();
        const totalNum = Number(node.total) || Number(node.count) || 0;
        const totBadge = totalNum > 0 ? ` <span class="home-ont-tot" title="${totalNum.toLocaleString()} total works in this branch">${fmtOntTot(totalNum)}</span>` : '';
        const expBtn = canExp
          ? `<button type="button" class="home-ont-exp" data-ont-expand="${esc(node.id)}" data-ont-axis="${esc(axis)}" data-ont-param="${esc(paramName)}" title="Expand ${kidCnt || ''} subclasses of ${esc(node.label || node.id)}">${expLabel}</button>`
          : `<span class="home-ont-leaf">·</span>`;
        return `<div class="home-ont-row" data-ont-node="${esc(node.id)}">
          <div class="home-ont-row-head">
            ${expBtn}
            <label class="home-facet-check"><input type="checkbox" name="${esc(paramName)}" value="${esc(node.id)}"${checked ? ' checked' : ''} data-ont-check="${esc(node.id)}" data-ont-axis="${esc(axis)}"><span>${esc(node.label || node.id)}${showQid ? ` <span class="small-id">(${esc(node.id)})</span>` : ''}${totBadge} <span class="home-ont-cnt" data-ont-cnt-axis="${esc(axis)}" data-ont-cnt-label="${esc(lblKey)}"></span></span></label>
          </div>
          ${canExp ? `<div class="home-ont-kids" data-ont-kids-for="${esc(node.id)}" hidden></div>` : ''}
        </div>`;
      };

      const loadOntSubclasses = async (qid, axis, paramName, kidsEl, { offset = 0, append = false } = {}) => {
        if (!kidsEl) return;
        const esc = (s) => String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
        const selectedSet = new Set(getSelectedOnt(axis));

        // 0ms fast path: serve directly from the KV-cached full rolled-up tree!
        const tree = await ensureFullOntTree(axis);
        const localKids = tree?.childrenOf?.get(qid);
        if (localKids && localKids.length) {
          const pageSize = 40;
          const slice = localKids.slice(offset, offset + pageSize);
          const hasMore = (offset + slice.length) < localKids.length;
          const rowsHtml = slice.map(it =>
            renderLazyOntRowHtml(it, axis, paramName, { checked: selectedSet.has(it.id) })
          ).join('');
          const moreHtml = hasMore
            ? `<button type="button" class="home-ont-more-btn" data-ont-more="${esc(qid)}" data-ont-axis="${esc(axis)}" data-ont-param="${esc(paramName)}" data-ont-offset="${offset + slice.length}">Load more (${offset + slice.length} of ${localKids.length}) ↓</button>`
            : '';
          if (append) {
            kidsEl.querySelector('[data-ont-more]')?.remove();
            kidsEl.insertAdjacentHTML('beforeend', rowsHtml + moreHtml);
          } else {
            kidsEl.innerHTML = rowsHtml + moreHtml;
          }
          kidsEl.setAttribute('data-ont-loaded', '1');
          refreshOntShownCounts();
          return;
        }

        // Fallback for custom QIDs not in the rolled-up tree: query live Wikidata P279 subclasses
        if (!append) kidsEl.innerHTML = '<span class="small-id" style="opacity:0.65;">loading subclasses…</span>';
        try {
          const qs = new URLSearchParams({ section: 'subclasses', qid, offset: String(offset), limit: '30' });
          const r = await fetch(`/api/yew/home?${qs.toString()}`);
          if (!r.ok) { if (!append) kidsEl.innerHTML = '<span class="small-id">failed to load</span>'; return; }
          const d = await r.json();
          const items = d?.items || [];
          const rowsHtml = items.map(it =>
            renderLazyOntRowHtml(it, axis, paramName, { checked: selectedSet.has(it.id) })
          ).join('');
          const moreHtml = d?.hasMore
            ? `<button type="button" class="home-ont-more-btn" data-ont-more="${esc(qid)}" data-ont-axis="${esc(axis)}" data-ont-param="${esc(paramName)}" data-ont-offset="${esc(String(d.nextOffset || offset + items.length))}">Load more subclasses ↓</button>`
            : '';
          if (append) {
            kidsEl.querySelector('[data-ont-more]')?.remove();
            kidsEl.insertAdjacentHTML('beforeend', rowsHtml + moreHtml);
          } else {
            kidsEl.innerHTML = rowsHtml ? (rowsHtml + moreHtml) : '<span class="small-id" style="opacity:0.6;">No direct subclasses in Wikidata.</span>';
          }
          kidsEl.setAttribute('data-ont-loaded', '1');
          refreshOntShownCounts();
        } catch {
          if (!append) kidsEl.innerHTML = '<span class="small-id">failed to load</span>';
        }
      };

      const slugifyQidParam = (qid, label) => {
        const slug = String(label || '')
          .normalize('NFKD')
          .replace(/[\u0300-\u036f]/g, '')
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, '-')
          .replace(/^-+|-+$/g, '')
          .slice(0, 64);
        return (slug && slug !== qid.toLowerCase()) ? `${slug}.${qid}` : qid;
      };

      const labelForOntQid = (axis, qid) => {
        const treeLbl = fullOntCache[axis]?.byId?.get(qid)?.label;
        if (treeLbl) return treeLbl;
        const box = homeEl.querySelector(`input[data-ont-check="${qid}"][data-ont-axis="${axis}"]`);
        const raw = box?.closest('label')?.querySelector('span')?.firstChild?.textContent?.trim() || '';
        return raw || '';
      };

      const getSelectedOntLabels = (axis) => {
        const sec = homeEl.querySelector('[data-home-section="released"]');
        if (!sec) return [];
        const boxes = sec.querySelectorAll(`input[type="checkbox"][data-ont-axis="${axis}"]:checked`);
        const names = [];
        boxes.forEach(b => {
          const span = b.closest('label')?.querySelector('span');
          const raw = span?.firstChild?.textContent?.trim() || b.getAttribute('data-ont-check') || '';
          if (raw && !names.includes(raw)) names.push(raw);
        });
        return names;
      };

      const loadReleasedWindow = async (period, val, { append = false, offset = 0, limit = null, classes = null, genres = null, pushHistory = true } = {}) => {
        const sec = homeEl.querySelector('[data-home-section="released"]');
        if (!sec) return;
        const cap = Number(limit || sec.getAttribute('data-rel-limit')) || 50;
        const clsList = Array.isArray(classes) ? classes : getSelectedOnt('type');
        const genreList = Array.isArray(genres) ? genres : getSelectedOnt('genre');
        const prevMonth = append ? (sec.getAttribute('data-last-month') || '') : '';
        const bucketMode = append ? (sec.getAttribute('data-bucket-mode') || '') : '';
        const lbl = sec.querySelector('[data-rel-label]');
        const grid = sec.querySelector('[data-grid="released"]');
        const typeNames = Array.isArray(classes) && !classes.length ? [] : getSelectedOntLabels('type');
        const genreNames = Array.isArray(genres) && !genres.length ? [] : getSelectedOntLabels('genre');
        const fmtList = (arr) => arr.length <= 2 ? arr.join(' / ') : `${arr.slice(0, 2).join(', ')} +${arr.length - 2}`;
        const subjectParts = [];
        if (genreNames.length) subjectParts.push(fmtList(genreNames));
        if (typeNames.length) subjectParts.push(fmtList(typeNames));
        const subject = subjectParts.length ? `${subjectParts.join(' ')} releases` : 'creative works';
        const pNorm = period || 'feed';
        const whereTxt = pNorm === 'feed' ? (append ? 'older' : 'most recent') : `in ${val || pNorm}`;
        const relMsg = append
          ? `Loading next ${cap} ${whereTxt} ${subject}…`
          : (pNorm === 'feed' ? `Loading ${cap} most recent ${subject}…` : `Loading ${cap} ${subject} ${whereTxt}…`);
        const prevLabel = lbl?.textContent || '';
        setSectionLoading(sec, grid, relMsg);
        if (!append && lbl) lbl.textContent = 'loading…';
        if (!append && grid) grid.style.opacity = '0.55';
        try {
          const qs = new URLSearchParams({ section: 'released', period: period || 'feed', offset: String(offset), limit: String(cap) });
          if (val) qs.set('val', val);
          if (clsList.length) qs.set('classes', clsList.join(','));
          if (genreList.length) qs.set('genres', genreList.join(','));
          if (prevMonth) qs.set('prevMonth', prevMonth);
          if (bucketMode) qs.set('bucketMode', bucketMode);
          const res = await fetch(`/api/yew/home?${qs.toString()}`, { cache: 'no-store' });
          if (!res.ok) {
            let errDetail = `HTTP ${res.status}`;
            try { const ej = await res.json(); if (ej?.error) errDetail = ej.error; } catch {}
            if (!append && lbl) lbl.textContent = prevLabel;
            setSectionLoading(sec, grid, `Failed: ${relMsg.replace(/…$/, '')} (${errDetail})`, { isError: true });
            return;
          }
          const data = await res.json();
          const win = data.window || { period: period || 'feed', val, label: val || period, prevVal: '', nextVal: '' };
          if (grid) {
            if (append) {
              if (data.html) grid.insertAdjacentHTML('beforeend', data.html);
            } else {
              grid.innerHTML = data.html || '<p class="small-id" style="grid-column:1/-1;opacity:0.65;">No matching releases recorded for this filter/window yet.</p>';
            }
          }
          sec.setAttribute('data-rel-period', win.period);
          sec.setAttribute('data-rel-val', win.val || '');
          sec.setAttribute('data-rel-limit', String(cap));
          sec.setAttribute('data-rel-classes', clsList.join(','));
          sec.setAttribute('data-rel-genres', genreList.join(','));
          if (data.lastMonth) sec.setAttribute('data-last-month', data.lastMonth);
          else if (!append) sec.setAttribute('data-last-month', '');
          if (data.bucketMode) sec.setAttribute('data-bucket-mode', data.bucketMode);
          else if (!append) sec.setAttribute('data-bucket-mode', '');
          const fmtNote = (names) => names.length
            ? ` · ${names.length <= 3 ? names.join(', ') : `${names.slice(0, 3).join(', ')} +${names.length - 3}`}`
            : '';
          const typeNote = sec.querySelector('[data-ont-note="type"]');
          if (typeNote) typeNote.textContent = fmtNote(typeNames);
          const otherNote = sec.querySelector('[data-other-filters-note]');
          if (otherNote) otherNote.textContent = fmtNote(typeNames);
          const genreNote = sec.querySelector('[data-ont-note="genre"]');
          if (genreNote) genreNote.textContent = fmtNote(genreNames);
          sec.querySelectorAll('a[data-rel-period]').forEach(a => a.classList.toggle('active', a.getAttribute('data-rel-period') === win.period));
          sec.querySelectorAll('a[data-rel-limit]').forEach(a => a.classList.toggle('active', Number(a.getAttribute('data-rel-limit')) === cap));
          const navWrap = sec.querySelector('.home-date-nav');
          if (navWrap) {
            navWrap.innerHTML =
              (win.prevVal ? `<a href="/?relPeriod=${win.period}&relVal=${win.prevVal}" data-rel-nav="${win.prevVal}" title="Previous ${win.period}">‹</a>` : '') +
              `<span class="home-date-label" data-rel-label>${win.label}</span>` +
              (win.nextVal ? `<a href="/?relPeriod=${win.period}&relVal=${win.nextVal}" data-rel-nav="${win.nextVal}" title="Next ${win.period}">›</a>` : '');
          }
          const countEl = sec.querySelector('[data-rel-count]');
          const shownCount = grid ? grid.querySelectorAll('a.home-card').length : (data.count || 0);
          if (countEl) countEl.textContent = `showing ${shownCount}${data.hasMore ? '+' : ''}`;
          const moreRow = sec.querySelector('.home-load-more-row');
          const moreBtn = sec.querySelector('[data-home-more="released"]');
          if (moreRow) moreRow.hidden = !data.hasMore;
          if (moreBtn) {
            moreBtn.setAttribute('data-offset', String(data.nextOffset || shownCount));
            moreBtn.textContent = win.period === 'feed'
              ? `Load older ${cap} ↓`
              : `Load next ${cap} in ${win.label} ↓`;
          }
          rebuildFacetBar('released');
          refreshOntShownCounts();
          setTimeout(flushDeadCoverReports, 600);
          if (!append && pushHistory) {
            try {
              const u = new URL(location.href);
              if (win.period !== 'feed') u.searchParams.set('relPeriod', win.period); else u.searchParams.delete('relPeriod');
              if (!win.isCurrent && win.val) u.searchParams.set('relVal', win.val); else u.searchParams.delete('relVal');
              if (cap !== 50) u.searchParams.set('relLimit', String(cap)); else u.searchParams.delete('relLimit');
              u.searchParams.delete('relClass');
              clsList.forEach(q => u.searchParams.append('relClass', slugifyQidParam(q, labelForOntQid('type', q))));
              u.searchParams.delete('relGenre');
              genreList.forEach(q => u.searchParams.append('relGenre', slugifyQidParam(q, labelForOntQid('genre', q))));
              const nextUrl = u.pathname + (u.search || '');
              const curUrl = location.pathname + (location.search || '');
              if (nextUrl !== curUrl) history.pushState({ ueueHome: true }, '', nextUrl);
            } catch {}
          }
          setSectionLoading(sec, grid, '');
        } catch (err) {
          if (!append && lbl) lbl.textContent = prevLabel;
          setSectionLoading(sec, grid, `Failed: ${relMsg.replace(/…$/, '')} (${err?.message || 'network error / timeout'})`, { isError: true });
        } finally {
          if (grid) grid.style.opacity = '';
        }
      };

      // Sync browser Back / Forward navigation across Home filter & period history entries
      if (!window._ueueHomePopstateBound) {
        window._ueueHomePopstateBound = true;
        window.addEventListener('popstate', () => {
          const curHome = document.getElementById('homeContent');
          if (!curHome || !document.body.contains(curHome)) return;
          const sec = curHome.querySelector('[data-home-section="released"]');
          if (!sec) return;
          try {
            const u = new URL(location.href);
            if (u.pathname !== '/' && u.pathname !== '/index.html') return;
            const p = u.searchParams.get('relPeriod') || 'feed';
            const v = u.searchParams.get('relVal') || '';
            const lim = Number(u.searchParams.get('relLimit')) || 50;
            const parseQidList = (arr) => arr
              .flatMap(s => s.split(','))
              .map(s => { const m = s.trim().match(/(?:^|\.)(Q\d+)$/i); return m ? m[1].toUpperCase() : ''; })
              .filter(Boolean);
            const cls = parseQidList(u.searchParams.getAll('relClass'));
            const gen = parseQidList(u.searchParams.getAll('relGenre'));
            const clsSet = new Set(cls);
            const genSet = new Set(gen);
            sec.querySelectorAll('input[data-ont-axis="type"]').forEach(b => { b.checked = clsSet.has(b.getAttribute('data-ont-check')); });
            sec.querySelectorAll('input[data-ont-axis="genre"]').forEach(b => { b.checked = genSet.has(b.getAttribute('data-ont-check')); });
            loadReleasedWindow(p, v, { limit: lim, classes: cls, genres: gen, pushHistory: false });
          } catch {}
        });
      }

      // Date picker, hierarchical Wikidata type/genre checkboxes (All Releases), & type facet checkboxes (Trending)
      homeEl.addEventListener('change', (e) => {
        const ontBox = e.target.closest('input[type="checkbox"][data-ont-check]');
        if (ontBox) {
          const sec = homeEl.querySelector('[data-home-section="released"]');
          loadReleasedWindow(sec?.getAttribute('data-rel-period') || 'feed', sec?.getAttribute('data-rel-val') || '');
          return;
        }
        const facetBox = e.target.closest('input[type="checkbox"][data-facet-section]');
        if (facetBox) {
          applyFacetFilter(facetBox.getAttribute('data-facet-section'));
          return;
        }
        const tPicker = e.target.closest('[data-trending-date-input]');
        if (tPicker && tPicker.value) { loadTrendingTimeline('day', tPicker.value, { count: 2 }); return; }
      });

      // Live 0ms local search across the full rolled-up tree (falls back to API for raw QIDs)
      let ontSearchTimer = null;
      homeEl.addEventListener('input', (e) => {
        const inp = e.target.closest('[data-ont-search]');
        if (!inp) return;
        const axis = inp.getAttribute('data-ont-search') || 'type';
        const paramName = inp.getAttribute('data-ont-param') || (axis === 'genre' ? 'relGenre' : 'relClass');
        const resBox = homeEl.querySelector(`[data-ont-results="${axis}"]`);
        if (!resBox) return;
        const q = inp.value.trim();
        if (ontSearchTimer) clearTimeout(ontSearchTimer);
        if (q.length < 2) { resBox.hidden = true; resBox.innerHTML = ''; return; }
        ontSearchTimer = setTimeout(async () => {
          const esc = (s) => String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
          const ql = q.toLowerCase();
          const isRawQid = /^Q\d+$/i.test(q);
          const tree = await ensureFullOntTree(axis);

          if (tree && tree.byId.size) {
            const matches = [];
            if (isRawQid) {
              const exact = tree.byId.get(q.toUpperCase());
              if (exact) matches.push({ node: exact, rank: 0 });
            } else {
              for (const node of tree.byId.values()) {
                const idx = node.labelLower.indexOf(ql);
                if (idx === -1) continue;
                const rank = node.labelLower === ql ? 0 : (idx === 0 ? 1 : 2);
                matches.push({ node, rank });
              }
            }
            if (matches.length) {
              matches.sort((a, b) => a.rank - b.rank || b.node.total - a.node.total);
              const top = matches.slice(0, 18);
              resBox.innerHTML = top.map(({ node }) => {
                const parent = node.parentId ? tree.byId.get(node.parentId) : null;
                const crumb = parent ? `in ${parent.label} · ` : '';
                const subTxt = node.kidCount > 0 ? ` · ${node.kidCount} sub` : '';
                return `<button type="button" class="home-ont-pick" data-ont-pick="${esc(node.id)}" data-ont-label="${esc(node.label)}" data-ont-axis="${esc(axis)}" data-ont-param="${esc(paramName)}" data-ont-kids="${esc(String(node.kidCount || 0))}" data-ont-total="${esc(String(node.total || 0))}"><strong>${esc(node.label)}</strong> <span class="home-ont-tot">${fmtOntTot(node.total)}</span> <span class="small-id">${esc(crumb)}${esc(node.id)}${subTxt}</span></button>`;
              }).join('');
              resBox.hidden = false;
              return;
            }
            if (!isRawQid) {
              resBox.innerHTML = `<div class="small-id" style="padding:0.3rem 0.4rem;opacity:0.7;">No matching ${axis === 'genre' ? 'genres' : 'creative-work types'} in the ${tree.totalNodes.toLocaleString()}-node tree (you can also paste a Wikidata QID).</div>`;
              resBox.hidden = false;
              return;
            }
          }

          // Fallback for raw QID not in tree (or if tree fetch failed)
          try {
            const qs = new URLSearchParams({ section: 'class-search', axis, q, limit: '15' });
            const r = await fetch(`/api/yew/home?${qs.toString()}`);
            if (!r.ok) return;
            const d = await r.json();
            const hits = d?.items || [];
            if (!hits.length) {
              resBox.innerHTML = `<div class="small-id" style="padding:0.3rem 0.4rem;opacity:0.7;">No matching ${axis === 'genre' ? 'genres' : 'creative-work types'} found.</div>`;
              resBox.hidden = false;
              return;
            }
            resBox.innerHTML = hits.map(h => {
              const badge = h.inAxis ? `<span class="home-ont-tag">${axis === 'genre' ? 'genre' : 'work'}</span>` : '';
              const subTxt = h.kidCount > 0 ? ` · ${h.kidCount} sub` : '';
              return `<button type="button" class="home-ont-pick" data-ont-pick="${esc(h.id)}" data-ont-label="${esc(h.label || h.id)}" data-ont-axis="${esc(axis)}" data-ont-param="${esc(paramName)}" data-ont-kids="${esc(String(h.kidCount || 0))}"><strong>${esc(h.label || h.id)}</strong> ${badge} <span class="small-id">${esc(h.id)}${subTxt}${h.description ? ' · ' + esc(h.description) : ''}</span></button>`;
            }).join('');
            resBox.hidden = false;
          } catch {}
        }, 80);
      });

      // Live Wikimedia EventStreams SSE firehose for Newly Added to Wikidata (ON by default!)
      let liveEnabled = true;
      let eventSource = null;
      let pendingQids = new Map(); // qid -> timestamp
      let flushTimer = null;

      const setLiveUi = () => {
        const btn = homeEl.querySelector('[data-home-live-toggle]');
        if (!btn) return;
        btn.classList.toggle('is-paused', !liveEnabled);
        btn.innerHTML = liveEnabled
          ? '<span class="home-live-dot"></span> live'
          : '❚❚ paused';
      };

      const flushPendingLiveQids = async () => {
        flushTimer = null;
        if (!pendingQids.size || !document.body.contains(homeEl)) return;
        const batch = Array.from(pendingQids.entries()).slice(0, 20);
        pendingQids.clear();
        const qids = batch.map(([q]) => q);
        try {
          const entRes = await fetch(`https://www.wikidata.org/w/api.php?action=wbgetentities&ids=${encodeURIComponent(qids.join('|'))}&props=labels|descriptions|claims&format=json&origin=*`);
          if (!entRes.ok) return;
          const ents = (await entRes.json())?.entities || {};
          const esc = (s) => String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
          const pickLbl = (obj) => obj?.en?.value || obj?.mul?.value || Object.values(obj || {}).find(v => v?.value)?.value || '';
          const sec = homeEl.querySelector('[data-home-section="new"]');
          const allPane = sec?.querySelector('[data-toggle-pane="new:all"]');
          const cwPane = sec?.querySelector('[data-toggle-pane="new:creative"]');
          if (!allPane) return;

          // Check which of these new QIDs are creative works via QLever (optional fast check)
          let cwSet = new Set();
          if (window.yew?.sparql?.select && qids.length) {
            try {
              const vals = qids.map(q => `wd:${q}`).join(' ');
              const { bindings } = await window.yew.sparql.select(`
SELECT DISTINCT ?item WHERE {
  VALUES ?item { ${vals} }
  ?item wdt:P31/wdt:P279* wd:Q17537576 .
  FILTER NOT EXISTS { ?item wdt:P31/wdt:P279* wd:Q14204246 . }
  FILTER NOT EXISTS { ?item wdt:P31/wdt:P279* wd:Q13406463 . }
  FILTER NOT EXISTS { ?item wdt:P31/wdt:P279* wd:Q13442814 . }
}`);
              (bindings || []).forEach(b => { const q = b.item?.value?.split('/').pop(); if (q) cwSet.add(q); });
            } catch {}
          }

          for (const [qid] of batch) {
            const e = ents[qid];
            if (!e || e.missing !== undefined) continue;
            const label = pickLbl(e.labels);
            if (!label) continue;
            const desc = pickLbl(e.descriptions);
            const slug = window.yew?.router?.buildEntitySlug?.(label) || '';
            const href = window.yew?.router?.formatEntityPath ? window.yew.router.formatEntityPath(qid, { slug }) : `/${qid}`;
            let h = 0;
            for (let i = 0; i < qid.length; i++) h = (h * 31 + qid.charCodeAt(i)) % 360;
            const cardHtml = `<a class="home-card home-card-live-in" href="${esc(href)}" title="${esc(desc || label)}">
              <div class="home-card-poster">
                <div class="home-typo-cover" style="--typo-hue:${h};">
                  <span class="home-typo-type">${esc(qid)}</span>
                  <span class="home-typo-title">${esc(label)}</span>
                  ${desc ? `<span class="home-typo-desc">${esc(desc)}</span>` : ''}
                </div>
                <span class="home-card-badge">just now</span>
              </div>
              <div class="home-card-body">
                <div class="home-card-title">${esc(label)}</div>
                ${desc ? `<div class="home-card-sub">${esc(desc)}</div>` : `<div class="home-card-sub">${esc(qid)}</div>`}
              </div>
              <span class="home-card-list-badge">just now</span>
            </a>`;
            if (!allPane.querySelector(`a[href$=".${qid}"], a[href="/${qid}"]`)) {
              allPane.insertAdjacentHTML('afterbegin', cardHtml);
              while (allPane.children.length > 48) allPane.lastElementChild?.remove();
            }
            if (cwPane && cwSet.has(qid) && !cwPane.querySelector(`a[href$=".${qid}"], a[href="/${qid}"]`)) {
              cwPane.insertAdjacentHTML('afterbegin', cardHtml);
              while (cwPane.children.length > 48) cwPane.lastElementChild?.remove();
            }
          }
        } catch {}
      };

      const startLiveStream = () => {
        if (eventSource || typeof EventSource === 'undefined') return;
        try {
          eventSource = new EventSource('https://stream.wikimedia.org/v2/stream/recentchange');
          eventSource.onmessage = (ev) => {
            if (!liveEnabled) return;
            try {
              const d = JSON.parse(ev.data);
              if (d?.wiki === 'wikidatawiki' && d?.type === 'new' && d?.namespace === 0 && /^Q\d+$/.test(d?.title || '')) {
                pendingQids.set(d.title, d.timestamp || Date.now());
                if (!flushTimer) flushTimer = setTimeout(flushPendingLiveQids, 2500);
              }
            } catch {}
          };
        } catch {}
      };
      const stopLiveStream = () => {
        if (eventSource) { eventSource.close(); eventSource = null; }
        if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
      };
      startLiveStream();
      window.addEventListener('pagehide', () => {
        saveHomeSnapshot();
        stopLiveStream();
      });
      window.addEventListener('pageshow', (ev) => {
        if (ev.persisted && liveEnabled) startLiveStream();
      });

      homeEl.addEventListener('click', async (e) => {
        // View mode toggle (cards / list)
        const viewLink = e.target.closest('a[data-home-view]');
        if (viewLink) {
          e.preventDefault();
          const v = viewLink.getAttribute('data-home-view');
          try { localStorage.setItem('ueue.homeView', v); } catch {}
          applyViewAndSize(v, homeEl.getAttribute('data-size') || 'm');
          return;
        }
        // Card size toggle (S / M / L)
        const sizeLink = e.target.closest('a[data-home-size]');
        if (sizeLink) {
          e.preventDefault();
          const s = sizeLink.getAttribute('data-home-size');
          try { localStorage.setItem('ueue.homeSize', s); } catch {}
          applyViewAndSize(homeEl.getAttribute('data-view') || 'cards', s);
          return;
        }
        // Live SSE toggle
        const liveBtn = e.target.closest('[data-home-live-toggle]');
        if (liveBtn) {
          e.preventDefault();
          e.stopPropagation();
          liveEnabled = !liveEnabled;
          if (liveEnabled) startLiveStream();
          else stopLiveStream();
          setLiveUi();
          return;
        }
        // Lazy-expand any node in the Type or Genre Wikidata P279 tree:
        // tapping the checkbox ticks/unticks; tapping anywhere else on an expandable row toggles expand!
        const ontHead = e.target.closest('.home-ont-row-head');
        const expBtn = e.target.closest('[data-ont-expand]')
          || (ontHead && !e.target.closest('input[type="checkbox"]') ? ontHead.querySelector(':scope > [data-ont-expand]') : null);
        if (expBtn) {
          e.preventDefault();
          const qid = expBtn.getAttribute('data-ont-expand');
          const axis = expBtn.getAttribute('data-ont-axis') || 'type';
          const paramName = expBtn.getAttribute('data-ont-param') || (axis === 'genre' ? 'relGenre' : 'relClass');
          const row = expBtn.closest('[data-ont-node]');
          const kidsEl = row?.querySelector(`:scope > [data-ont-kids-for="${qid}"]`);
          if (!kidsEl) return;
          const isOpen = !kidsEl.hidden;
          if (isOpen) {
            kidsEl.hidden = true;
            expBtn.textContent = expBtn.textContent.replace(/^▾/, '▸');
            expBtn.classList.remove('is-open');
          } else {
            kidsEl.hidden = false;
            expBtn.textContent = expBtn.textContent.replace(/^▸/, '▾');
            expBtn.classList.add('is-open');
            if (kidsEl.getAttribute('data-ont-loaded') !== '1') {
              loadOntSubclasses(qid, axis, paramName, kidsEl, { offset: 0, append: false });
            }
          }
          return;
        }
        // Load next page of top-level roots from the KV-cached full rolled-up tree (0ms!)
        const moreRootsBtn = e.target.closest('[data-ont-more-roots]');
        if (moreRootsBtn) {
          e.preventDefault();
          const axis = moreRootsBtn.getAttribute('data-ont-more-roots') || 'type';
          const paramName = moreRootsBtn.getAttribute('data-ont-param') || (axis === 'genre' ? 'relGenre' : 'relClass');
          const off = Number(moreRootsBtn.getAttribute('data-ont-offset')) || 24;
          const list = homeEl.querySelector(`[data-ont-list="${axis}"]`);
          moreRootsBtn.disabled = true;
          moreRootsBtn.textContent = 'loading tree…';
          ensureFullOntTree(axis).then(tree => {
            if (!tree || !list) { moreRootsBtn.disabled = false; return; }
            const selectedSet = new Set(getSelectedOnt(axis));
            const existing = new Set(Array.from(list.querySelectorAll(':scope > [data-ont-node]')).map(el => el.getAttribute('data-ont-node')));
            const slice = tree.roots.slice(off, off + 50).filter(n => !existing.has(n.id));
            list.insertAdjacentHTML('beforeend', slice.map(n =>
              renderLazyOntRowHtml(n, axis, paramName, { checked: selectedSet.has(n.id) })
            ).join(''));
            const nextOff = off + 50;
            if (nextOff < tree.roots.length) {
              moreRootsBtn.disabled = false;
              moreRootsBtn.setAttribute('data-ont-offset', String(nextOff));
              moreRootsBtn.textContent = `Load more (${Math.min(nextOff, tree.roots.length)} of ${tree.roots.length.toLocaleString()} roots · ${tree.totalNodes.toLocaleString()} total) ↓`;
            } else {
              moreRootsBtn.closest('.home-ont-roots-more')?.remove();
            }
            refreshOntShownCounts();
          });
          return;
        }
        // Load next page of direct subclasses inside an expanded node
        const moreSubBtn = e.target.closest('[data-ont-more]');
        if (moreSubBtn) {
          e.preventDefault();
          const qid = moreSubBtn.getAttribute('data-ont-more');
          const axis = moreSubBtn.getAttribute('data-ont-axis') || 'type';
          const paramName = moreSubBtn.getAttribute('data-ont-param') || (axis === 'genre' ? 'relGenre' : 'relClass');
          const off = Number(moreSubBtn.getAttribute('data-ont-offset')) || 0;
          const kidsEl = moreSubBtn.closest('[data-ont-kids-for]');
          moreSubBtn.disabled = true;
          moreSubBtn.textContent = 'loading…';
          loadOntSubclasses(qid, axis, paramName, kidsEl, { offset: off, append: true });
          return;
        }
        // Clear All Releases hierarchical type or genre filter
        const clearOntBtn = e.target.closest('[data-ont-clear]');
        if (clearOntBtn) {
          e.preventDefault();
          const axis = clearOntBtn.getAttribute('data-ont-clear') || 'type';
          const sec = homeEl.querySelector('[data-home-section="released"]');
          sec?.querySelectorAll(`input[type="checkbox"][data-ont-axis="${axis}"]`).forEach(b => { b.checked = false; });
          loadReleasedWindow(
            sec?.getAttribute('data-rel-period') || 'feed',
            sec?.getAttribute('data-rel-val') || '',
            axis === 'genre' ? { genres: [] } : { classes: [] },
          );
          return;
        }
        // Pick a Wikidata class / genre from search suggestions:
        // auto-expand its real ancestor path in the tree so you see its parent & siblings, check it in place, and scroll to it!
        const pickBtn = e.target.closest('[data-ont-pick]');
        if (pickBtn) {
          e.preventDefault();
          const qid = pickBtn.getAttribute('data-ont-pick');
          const lbl = pickBtn.getAttribute('data-ont-label') || qid;
          const axis = pickBtn.getAttribute('data-ont-axis') || 'type';
          const paramName = pickBtn.getAttribute('data-ont-param') || (axis === 'genre' ? 'relGenre' : 'relClass');
          const kidCount = Number(pickBtn.getAttribute('data-ont-kids')) || 0;
          const total = Number(pickBtn.getAttribute('data-ont-total')) || 0;
          const sec = homeEl.querySelector('[data-home-section="released"]');
          const list = sec?.querySelector(`[data-ont-list="${axis}"]`);
          const inp = sec?.querySelector(`[data-ont-search="${axis}"]`);
          const resBox = sec?.querySelector(`[data-ont-results="${axis}"]`);
          if (resBox) { resBox.hidden = true; resBox.innerHTML = ''; }
          if (inp) inp.value = '';
          if (list && qid) {
            (async () => {
              const box = await revealOntNodeInTree(qid, axis, paramName, list, { check: true, scroll: true, highlight: true });
              if (!box) {
                // Fallback for custom raw QID not present in the rolled-up tree
                list.insertAdjacentHTML('afterbegin', renderLazyOntRowHtml({ id: qid, label: lbl, kidCount, total }, axis, paramName, { checked: true, showQid: true }));
              }
              refreshOntShownCounts();
              loadReleasedWindow(sec?.getAttribute('data-rel-period') || 'feed', sec?.getAttribute('data-rel-val') || '');
            })();
          }
          return;
        }
        // Clear Trending type facet filter (uncheck all -> show everything)
        const facetAction = e.target.closest('button[data-facet-action]');
        if (facetAction) {
          e.preventDefault();
          const secKey = facetAction.getAttribute('data-facet-section');
          const bar = homeEl.querySelector(`[data-facet-bar="${secKey}"]`);
          if (bar) {
            bar.querySelectorAll(`input[type="checkbox"][data-facet-section="${secKey}"]`).forEach(box => {
              box.checked = false;
            });
            applyFacetFilter(secKey);
          }
          return;
        }
        // All Releases period / prev-next / batch-size knob
        const relPeriodLink = e.target.closest('a[data-rel-period]');
        if (relPeriodLink) {
          e.preventDefault();
          e.stopPropagation();
          loadReleasedWindow(relPeriodLink.getAttribute('data-rel-period'), '');
          return;
        }
        const relNavLink = e.target.closest('a[data-rel-nav]');
        if (relNavLink) {
          e.preventDefault();
          e.stopPropagation();
          const sec = homeEl.querySelector('[data-home-section="released"]');
          loadReleasedWindow(sec?.getAttribute('data-rel-period') || 'feed', relNavLink.getAttribute('data-rel-nav'));
          return;
        }
        const relLimitLink = e.target.closest('a[data-rel-limit]');
        if (relLimitLink) {
          e.preventDefault();
          e.stopPropagation();
          const sec = homeEl.querySelector('[data-home-section="released"]');
          const cap = Number(relLimitLink.getAttribute('data-rel-limit')) || 50;
          if (sec) {
            loadReleasedWindow(
              sec.getAttribute('data-rel-period') || 'feed',
              sec.getAttribute('data-rel-val') || '',
              { limit: cap },
            );
          }
          return;
        }
        // Trending ranking algorithm toggle (0ms client re-sort: views / breakout / hot / reddit)
        const trendRankLink = e.target.closest('a[data-trend-rank]');
        if (trendRankLink) {
          e.preventDefault();
          e.stopPropagation();
          const algo = trendRankLink.getAttribute('data-trend-rank') || 'views';
          try { localStorage.setItem('ueue.trendRank', algo); } catch {}
          applyTrendingRank(algo);
          try {
            const u = new URL(location.href);
            if (algo !== 'views') u.searchParams.set('trendRank', algo); else u.searchParams.delete('trendRank');
            history.replaceState({}, '', u.pathname + (u.search || ''));
          } catch {}
          return;
        }
        // Trending timeline cadence / top-N count knob
        const trendPeriodLink = e.target.closest('a[data-trend-period]');
        if (trendPeriodLink) {
          e.preventDefault();
          e.stopPropagation();
          loadTrendingTimeline(trendPeriodLink.getAttribute('data-trend-period'), '', { count: 2 });
          return;
        }
        const trendLimitLink = e.target.closest('a[data-trend-limit]');
        if (trendLimitLink) {
          e.preventDefault();
          e.stopPropagation();
          const sec = homeEl.querySelector('[data-home-section="trending"]');
          const cap = Number(trendLimitLink.getAttribute('data-trend-limit')) || 12;
          loadTrendingTimeline(sec?.getAttribute('data-trend-period') || 'month', '', { limit: cap, count: 2 });
          return;
        }
        // Load more / Load older pagination
        const moreBtn = e.target.closest('[data-home-more]');
        if (moreBtn) {
          e.preventDefault();
          if (moreBtn.getAttribute('data-busy') === '1') return;
          moreBtn.setAttribute('data-busy', '1');
          const orig = moreBtn.textContent;
          moreBtn.textContent = 'Loading…';
          const secName = moreBtn.getAttribute('data-home-more');
          try {
            if (secName === 'released') {
              const sec = homeEl.querySelector('[data-home-section="released"]');
              const offset = Number(moreBtn.getAttribute('data-offset')) || 0;
              await loadReleasedWindow(
                sec?.getAttribute('data-rel-period') || 'feed',
                sec?.getAttribute('data-rel-val') || '',
                { append: true, offset }
              );
              moreBtn.removeAttribute('data-busy');
              return;
            } else if (secName === 'trending') {
              const sec = homeEl.querySelector('[data-home-section="trending"]');
              const nextVal = moreBtn.getAttribute('data-next-val') || '';
              if (nextVal) {
                await loadTrendingTimeline(
                  sec?.getAttribute('data-trend-period') || 'month',
                  nextVal,
                  { append: true, count: 1 }
                );
              }
              moreBtn.removeAttribute('data-busy');
              return;
            } else if (secName === 'new') {
              const cursor = moreBtn.getAttribute('data-cursor') || '';
              const res = await fetch(`/api/yew/home?section=new&beforeTs=${encodeURIComponent(cursor)}`);
              if (res.ok) {
                const data = await res.json();
                const sec = homeEl.querySelector('[data-home-section="new"]');
                const cPane = sec?.querySelector('[data-toggle-pane="new:creative"]');
                const aPane = sec?.querySelector('[data-toggle-pane="new:all"]');
                if (cPane && data.creativeHtml) cPane.insertAdjacentHTML('beforeend', data.creativeHtml);
                if (aPane && data.allHtml) aPane.insertAdjacentHTML('beforeend', data.allHtml);
                if (data.nextBeforeTs) moreBtn.setAttribute('data-cursor', data.nextBeforeTs);
                else moreBtn.hidden = true;
              }
            }
          } catch {}
          moreBtn.textContent = orig;
          moreBtn.removeAttribute('data-busy');
          return;
        }
        // In-place Newly Added refresh
        const refreshLink = e.target.closest('a[data-home-refresh="new"]');
        if (refreshLink) {
          e.preventDefault();
          e.stopPropagation();
          if (refreshLink.getAttribute('data-busy') === '1') return;
          refreshLink.setAttribute('data-busy', '1');
          const origText = refreshLink.textContent;
          refreshLink.textContent = '↻…';
          try {
            const res = await fetch(refreshLink.href, { cache: 'no-store' });
            if (res.ok) {
              const doc = new DOMParser().parseFromString(await res.text(), 'text/html');
              const curSec = homeEl.querySelector('[data-home-toggle-group="new"]');
              const nextSec = doc.querySelector('[data-home-toggle-group="new"]');
              if (curSec && nextSec) {
                for (const paneKey of ['new:creative', 'new:all']) {
                  const curPane = curSec.querySelector(`[data-toggle-pane="${paneKey}"]`);
                  const nextPane = nextSec.querySelector(`[data-toggle-pane="${paneKey}"]`);
                  if (curPane && nextPane) curPane.innerHTML = nextPane.innerHTML;
                }
              }
            }
          } catch {}
          refreshLink.textContent = origText;
          refreshLink.removeAttribute('data-busy');
          return;
        }
        // Scope toggle (creative works / everything)
        const link = e.target.closest('a[data-toggle-group]');
        if (!link) {
          // Any outgoing card/entity link: snapshot DOM + scroll and close SSE before navigation so bfcache works cleanly too
          if (e.target.closest('a[href]')) {
            saveHomeSnapshot();
            stopLiveStream();
          }
          return;
        }
        e.preventDefault();
        e.stopPropagation();
        const grp = link.getAttribute('data-toggle-group');
        const val = link.getAttribute('data-toggle-val');
        const section = homeEl.querySelector(`[data-home-toggle-group="${grp}"]`);
        if (!section) return;
        section.querySelectorAll(`a[data-toggle-group="${grp}"]`).forEach(a => {
          a.classList.toggle('active', a.getAttribute('data-toggle-val') === val);
        });
        section.querySelectorAll(`[data-toggle-pane^="${grp}:"]`).forEach(pane => {
          pane.hidden = pane.getAttribute('data-toggle-pane') !== `${grp}:${val}`;
        });
        try {
          const u = new URL(location.href);
          if (val === 'all') u.searchParams.set(grp, 'all');
          else u.searchParams.delete(grp);
          history.replaceState({}, '', u.pathname + (u.search || ''));
        } catch {}
      });
    }
  } else if (info) {
    info.innerHTML = '';
    document.getElementById('searchInput')?.focus();
  }
}

// Listen for history changes (Back button collapses expanded search results first).
window.addEventListener('popstate', function(event) {
  const det = document.getElementById('searchDetails');
  if (det && det.open && !event.state?.ueueSearchOpen) {
    det.open = false;
    det.removeAttribute('open');
    document.getElementById('searchInput')?.blur();
    const route = getParsedCurrentRoute();
    if (route.kind === 'entity' && window.currentEntity?.id) {
      return;
    }
    if (route.kind === 'home') {
      return;
    }
  }
  navigateFromUrl();
});

whenDocumentBodyReady(navigateFromUrl);

// Listen for backend updates to refresh user tracking details without re-fetching Wikidata/SPARQL
document.addEventListener('backendUpdated', () => {
  const qid = window.currentEntity?.id || window._pendingEntityQid;
  if (!qid) return;
  const infoDisplay = document.getElementById('infoDisplay');
  if (!infoDisplay || typeof renderBackendDetails !== 'function') return;
  let container = document.getElementById('backendDetailsContainer');
  if (!container) {
    container = document.createElement('div');
    container.id = 'backendDetailsContainer';
    infoDisplay.prepend(container);
  }
  container.innerHTML = renderBackendDetails(qid);
  window.backendModule?.attachAddEntryHandlers?.(qid);
  window.refreshSeriesTrackingBadges?.(qid);
});
