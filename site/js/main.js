/* js/main.js */
window.__ueueMark?.('main', document.readyState);

// Trigger a full sync on page load ONLY when logged in (keeps core yew 100% auth-free).
async function syncOnPageLoad() {
  try {
    const login = typeof getLogin === 'function' ? await getLogin() : null;
    if (!login || !login.token) return;
    window.currentLogin = login;
    // Wait briefly if isomorphic-git (loaded after main.js so it never blocks first paint) is still parsing
    for (let i = 0; i < 40 && !window.git; i++) {
      await new Promise(r => setTimeout(r, 50));
    }
    if (login.settingsRepo && window.yew?.settingsSync?.syncSettingsRepo) {
      await window.yew.settingsSync.syncSettingsRepo(login).catch(err => {
        console.warn("Settings repo sync failed:", err);
      });
    }
    if (window.gitSync && typeof window.gitSync.syncRepo === 'function') {
      await window.gitSync.syncRepo();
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

  // Wait briefly if bridge.js hasn't attached window.yew.magic yet
  if (!window.yew?.magic) {
    for (let i = 0; i < 15 && !window.yew?.magic; i++) {
      await new Promise(r => setTimeout(r, 40));
    }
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
      window._activeRouteRef = null;
      history.replaceState({}, '', canonicalPath + magicHash);
      renderMagicNoticeBanner(norm, hit, res._meta);
      fetchEntity(hit.qid, false);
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
  // Wait briefly if bridge.js (type="module") hasn't attached window.yew.router yet
  for (let i = 0; i < 20 && !window.yew?.router; i++) {
    await new Promise(r => setTimeout(r, 20));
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
        let disambigMap = hierarchy?.structure?.disambig || null;
        if (!disambigMap) {
          const colliding = window.yew.router.findCollidingSiblingQids?.(hierarchy) || [];
          disambigMap = colliding.length > 0 ? await window.yew.router.fetchDisambigMap(colliding) : {};
        }
        const res = window.yew.router.resolvePartonomyPath(hierarchy, route.rootQid, route.ordinals, disambigMap);
        if (res.status === 'ok') {
          // Normalize root slug & upgrade any slug segments to cleaner P1545 ordinals when available!
          const bestSegs = (Array.isArray(res.canonicalSegments) && res.canonicalSegments.length === route.ordinals.length)
            ? res.canonicalSegments
            : route.ordinals;
          const rootSlug = res.rootLabel ? window.yew.router.buildEntitySlug(res.rootLabel) : route.slug;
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

    const applyViewAndSize = (view, size) => {
      const v = view === 'list' ? 'list' : 'cards';
      const s = (size === 's' || size === 'l') ? size : 'm';
      homeEl.classList.remove('home-view-cards', 'home-view-list', 'home-size-s', 'home-size-m', 'home-size-l');
      homeEl.classList.add(`home-view-${v}`, `home-size-${s}`);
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

      const rebuildFacetBar = (sectionKey) => {
        const sec = homeEl.querySelector(`[data-home-section="${sectionKey}"]`);
        if (!sec) return;
        const grid = sectionKey === 'released'
          ? sec.querySelector('[data-grid="released"]')
          : sec.querySelector('[data-toggle-pane="trending:creative"]');
        if (!grid) return;
        const cards = Array.from(grid.querySelectorAll('a.home-card'));
        const counts = new Map();
        for (const c of cards) {
          const t = (c.getAttribute('data-item-type') || '').trim();
          if (t) counts.set(t, (counts.get(t) || 0) + 1);
        }
        const top = Array.from(counts.entries()).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 10);
        let bar = sec.querySelector(`[data-facet-bar="${sectionKey}"]`);
        if (top.length < 2) {
          if (bar) bar.remove();
          cards.forEach(c => { c.hidden = false; });
          return;
        }
        if (!bar) {
          bar = document.createElement('div');
          bar.className = 'home-filter-bar';
          bar.setAttribute('data-facet-bar', sectionKey);
          grid.insertAdjacentElement('beforebegin', bar);
        }
        const esc = (s) => String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
        bar.innerHTML = `<span class="small-id">types in view:</span> ` + [
          `<button type="button" class="home-facet-btn active" data-facet-section="${sectionKey}" data-facet-type="">all (${cards.length})</button>`,
          ...top.map(([t, n]) => `<button type="button" class="home-facet-btn" data-facet-section="${sectionKey}" data-facet-type="${esc(t)}">${esc(t)} (${n})</button>`),
        ].join(' · ');
        cards.forEach(c => { c.hidden = false; });
      };

      const loadTrendingWindow = async (period, val, { append = false, offset = 0, limit = null } = {}) => {
        const sec = homeEl.querySelector('[data-home-section="trending"]');
        if (!sec) return;
        const cap = Number(limit || sec.getAttribute('data-trend-limit')) || 24;
        const lbl = sec.querySelector('[data-trend-label]');
        if (!append && lbl) lbl.textContent = 'loading…';
        try {
          const qs = new URLSearchParams({ section: 'trending', period: period || 'month', offset: String(offset), limit: String(cap) });
          if (val) qs.set('val', val);
          const res = await fetch(`/api/yew/home?${qs.toString()}`);
          if (!res.ok) return;
          const data = await res.json();
          const win = data.window || { period: period || 'month', val, label: val || period, prevVal: '', nextVal: '' };
          const cPane = sec.querySelector('[data-toggle-pane="trending:creative"]');
          const aPane = sec.querySelector('[data-toggle-pane="trending:all"]');
          if (cPane && data.creativeHtml != null) {
            if (append) cPane.insertAdjacentHTML('beforeend', data.creativeHtml);
            else cPane.innerHTML = data.creativeHtml || '<p class="small-id" style="grid-column:1/-1;opacity:0.65;">No matching Wikipedia pageviews for this period.</p>';
          }
          if (aPane && data.allHtml != null) {
            if (append) aPane.insertAdjacentHTML('beforeend', data.allHtml);
            else aPane.innerHTML = data.allHtml;
          }
          sec.setAttribute('data-trend-period', win.period);
          sec.setAttribute('data-trend-val', win.val || '');
          sec.setAttribute('data-trend-limit', String(cap));
          sec.querySelectorAll('a[data-trend-period]').forEach(a => a.classList.toggle('active', a.getAttribute('data-trend-period') === win.period));
          sec.querySelectorAll('a[data-trend-limit]').forEach(a => a.classList.toggle('active', Number(a.getAttribute('data-trend-limit')) === cap));
          const navWrap = sec.querySelector('.home-date-nav');
          const yesterdayIso = new Date(Date.now() - 86400_000).toISOString().slice(0, 10);
          if (navWrap) {
            navWrap.innerHTML =
              (win.prevVal ? `<a href="/?trendPeriod=${win.period}&trendVal=${win.prevVal}" data-trend-nav="${win.prevVal}" title="Previous ${win.period}">‹</a>` : '') +
              `<span class="home-date-label" data-trend-label>${win.label}</span>` +
              (win.period === 'day' ? `<input type="date" class="home-date-picker" value="${win.val}" min="2015-07-01" max="${yesterdayIso}" aria-label="Pick Wikipedia trending date" data-trending-date-input>` : '') +
              (win.nextVal ? `<a href="/?trendPeriod=${win.period}&trendVal=${win.nextVal}" data-trend-nav="${win.nextVal}" title="Next ${win.period}">›</a>` : '');
          }
          const totalPool = data.totalPool || 0;
          const scannedTo = data.scannedTo || 0;
          const scanSpan = data.scanSpan || Math.min(400, Math.max(120, cap * 4));
          const rankMeta = sec.querySelector('[data-trend-rank-meta]');
          if (rankMeta && totalPool) rankMeta.textContent = `ranks 1–${scannedTo} of ${totalPool}`;
          const moreRow = sec.querySelector('.home-load-more-row');
          const moreBtn = sec.querySelector('[data-home-more="trending"]');
          if (moreRow) moreRow.hidden = !data.hasMore;
          if (moreBtn) {
            const nextOff = data.nextOffset || scannedTo;
            const nextEnd = totalPool ? Math.min(totalPool, nextOff + scanSpan) : nextOff + scanSpan;
            moreBtn.setAttribute('data-offset', String(nextOff));
            moreBtn.setAttribute('data-total', String(totalPool));
            moreBtn.textContent = `Load next ${cap} (ranks ${nextOff + 1}–${nextEnd} of ${totalPool}) ↓`;
          }
          rebuildFacetBar('trending');
          if (!append) {
            try {
              const u = new URL(location.href);
              if (win.period !== 'month') u.searchParams.set('trendPeriod', win.period); else u.searchParams.delete('trendPeriod');
              if (!win.isCurrent && win.val) u.searchParams.set('trendVal', win.val); else u.searchParams.delete('trendVal');
              if (cap !== 24) u.searchParams.set('trendLimit', String(cap)); else u.searchParams.delete('trendLimit');
              u.searchParams.delete('trendingDate');
              history.replaceState({}, '', u.pathname + (u.search || ''));
            } catch {}
          }
        } catch {}
      };

      const loadReleasedWindow = async (period, val, { append = false, offset = 0, limit = null } = {}) => {
        const sec = homeEl.querySelector('[data-home-section="released"]');
        if (!sec) return;
        const cap = Number(limit || sec.getAttribute('data-rel-limit')) || 24;
        const lbl = sec.querySelector('[data-rel-label]');
        if (!append && lbl) lbl.textContent = 'loading…';
        try {
          const qs = new URLSearchParams({ section: 'released', period: period || 'feed', offset: String(offset), limit: String(cap) });
          if (val) qs.set('val', val);
          const res = await fetch(`/api/yew/home?${qs.toString()}`);
          if (!res.ok) return;
          const data = await res.json();
          const win = data.window || { period: period || 'feed', val, label: val || period, prevVal: '', nextVal: '' };
          const grid = sec.querySelector('[data-grid="released"]');
          if (grid) {
            if (append) {
              if (data.html) grid.insertAdjacentHTML('beforeend', data.html);
            } else {
              grid.innerHTML = data.html || '<p class="small-id" style="grid-column:1/-1;opacity:0.65;">No matching releases recorded for this window yet.</p>';
            }
          }
          sec.setAttribute('data-rel-period', win.period);
          sec.setAttribute('data-rel-val', win.val || '');
          sec.setAttribute('data-rel-limit', String(cap));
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
          if (!append) {
            try {
              const u = new URL(location.href);
              if (win.period !== 'feed') u.searchParams.set('relPeriod', win.period); else u.searchParams.delete('relPeriod');
              if (!win.isCurrent && win.val) u.searchParams.set('relVal', win.val); else u.searchParams.delete('relVal');
              if (cap !== 24) u.searchParams.set('relLimit', String(cap)); else u.searchParams.delete('relLimit');
              history.replaceState({}, '', u.pathname + (u.search || ''));
            } catch {}
          }
        } catch {}
      };

      // Date picker input change (Trending day mode)
      homeEl.addEventListener('change', (e) => {
        const tPicker = e.target.closest('[data-trending-date-input]');
        if (tPicker && tPicker.value) { loadTrendingWindow('day', tPicker.value); return; }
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
        // Dynamic data-driven "types in view" facet filter (0ms client filter, zero hardcoded types!)
        const facetBtn = e.target.closest('button[data-facet-section]');
        if (facetBtn) {
          e.preventDefault();
          const secKey = facetBtn.getAttribute('data-facet-section');
          const wanted = facetBtn.getAttribute('data-facet-type') || '';
          const sec = homeEl.querySelector(`[data-home-section="${secKey}"]`);
          if (!sec) return;
          sec.querySelectorAll(`button[data-facet-section="${secKey}"]`).forEach(b => {
            b.classList.toggle('active', b === facetBtn);
          });
          const grids = secKey === 'released'
            ? [sec.querySelector('[data-grid="released"]')]
            : Array.from(sec.querySelectorAll('.home-card-grid'));
          grids.forEach(g => {
            if (!g) return;
            g.querySelectorAll('a.home-card').forEach(card => {
              card.hidden = Boolean(wanted && (card.getAttribute('data-item-type') || '') !== wanted);
            });
          });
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
          const cap = Number(relLimitLink.getAttribute('data-rel-limit')) || 24;
          if (sec) {
            sec.setAttribute('data-rel-limit', String(cap));
            sec.querySelectorAll('a[data-rel-limit]').forEach(a => a.classList.toggle('active', Number(a.getAttribute('data-rel-limit')) === cap));
            const moreBtn = sec.querySelector('[data-home-more="released"]');
            const p = sec.getAttribute('data-rel-period') || 'feed';
            const lbl = sec.querySelector('[data-rel-label]')?.textContent || p;
            if (moreBtn) moreBtn.textContent = p === 'feed' ? `Load older ${cap} ↓` : `Load next ${cap} in ${lbl} ↓`;
          }
          return;
        }
        // Trending calendar period / prev-next / top-N count knob
        const trendPeriodLink = e.target.closest('a[data-trend-period]');
        if (trendPeriodLink) {
          e.preventDefault();
          e.stopPropagation();
          loadTrendingWindow(trendPeriodLink.getAttribute('data-trend-period'), '');
          return;
        }
        const trendNavLink = e.target.closest('a[data-trend-nav]');
        if (trendNavLink) {
          e.preventDefault();
          e.stopPropagation();
          const sec = homeEl.querySelector('[data-home-section="trending"]');
          loadTrendingWindow(sec?.getAttribute('data-trend-period') || 'month', trendNavLink.getAttribute('data-trend-nav'));
          return;
        }
        const trendLimitLink = e.target.closest('a[data-trend-limit]');
        if (trendLimitLink) {
          e.preventDefault();
          e.stopPropagation();
          const sec = homeEl.querySelector('[data-home-section="trending"]');
          const cap = Number(trendLimitLink.getAttribute('data-trend-limit')) || 24;
          loadTrendingWindow(sec?.getAttribute('data-trend-period') || 'month', sec?.getAttribute('data-trend-val') || '', { limit: cap });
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
              const offset = Number(moreBtn.getAttribute('data-offset')) || 120;
              await loadTrendingWindow(
                sec?.getAttribute('data-trend-period') || 'month',
                sec?.getAttribute('data-trend-val') || '',
                { append: true, offset }
              );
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
  const qid = window.currentEntity?.id;
  if (!qid) return;
  const container = document.getElementById('backendDetailsContainer');
  if (container && typeof renderBackendDetails === 'function') {
    container.innerHTML = renderBackendDetails(qid);
    window.backendModule?.attachAddEntryHandlers?.(qid);
  }
});
