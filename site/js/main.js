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
    // Dock #gitSyncStatus cleanly onto the right side of the Home utility bar so it never pushes results down
    const syncEl = document.getElementById('gitSyncStatus');
    const syncSlot = document.getElementById('homeSyncSlot');
    if (syncEl && syncSlot && syncEl.parentNode !== syncSlot) {
      syncSlot.appendChild(syncEl);
    }
    // Wire zero-reload JS toggles for "creative works / everything" (No-JS still uses the real hrefs!)
    if (!homeEl._togglesBound) {
      homeEl._togglesBound = true;
      homeEl.addEventListener('click', async (e) => {
        const refreshLink = e.target.closest('a[data-home-refresh="new"]');
        if (refreshLink) {
          e.preventDefault();
          e.stopPropagation();
          if (refreshLink.getAttribute('data-busy') === '1') return;
          refreshLink.setAttribute('data-busy', '1');
          const origText = refreshLink.textContent;
          refreshLink.textContent = '↻ refreshing…';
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
        const link = e.target.closest('a[data-toggle-group]');
        if (!link) return;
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
