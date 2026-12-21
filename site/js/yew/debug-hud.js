// site/js/yew/debug-hud.js
// Lightweight mobile-friendly Debug HUD: slot timings, endpoint health, cache nuke, Eruda toggle.

import { renderVersionColophonHtml } from './render.js';

const DEBUG_KEY = 'ueue.debug';
const INLINE_DEBUG_KEY = 'ueue.debug.inline';
const EDGE_CACHE_KEY = 'ueue.edgeCache';
const WDLOG_KEY = 'ueue.debug.wdlog';
const ERUDA_KEY = 'ueue.eruda';

function readBool(key, paramName) {
  try {
    const params = new URLSearchParams(location.search);
    if (params.has(paramName)) return params.get(paramName) !== '0' && params.get(paramName) !== 'false';
    return localStorage.getItem(key) === '1';
  } catch {
    return false;
  }
}

function writeBool(key, val) {
  try { localStorage.setItem(key, val ? '1' : '0'); } catch {}
}

let erudaLoaded = false;
export function loadEruda() {
  if (erudaLoaded || typeof document === 'undefined') return;
  erudaLoaded = true;
  const s = document.createElement('script');
  s.src = 'https://cdn.jsdelivr.net/npm/eruda';
  s.onload = () => { if (window.eruda) window.eruda.init(); };
  document.head.appendChild(s);
}

function inspectObjectStore(dbName, storeName) {
  return new Promise((resolve) => {
    if (typeof indexedDB === 'undefined') return resolve({ dbName, count: 0, bytes: 0 });
    const req = indexedDB.open(dbName);
    req.onerror = () => resolve({ dbName, count: 0, bytes: 0, err: true });
    req.onsuccess = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(storeName)) {
        db.close();
        return resolve({ dbName, count: 0, bytes: 0 });
      }
      const tx = db.transaction(storeName, 'readonly');
      const getAll = tx.objectStore(storeName).getAll();
      getAll.onsuccess = () => {
        const rows = getAll.result || [];
        let bytes = 0;
        for (const r of rows) {
          try { bytes += JSON.stringify(r).length; } catch {}
        }
        db.close();
        resolve({ dbName, count: rows.length, bytes });
      };
      getAll.onerror = () => { db.close(); resolve({ dbName, count: 0, bytes: 0, err: true }); };
    };
  });
}

function formatBytes(b) {
  if (!b) return '0 B';
  if (b < 1024) return `${b} B`;
  if (b < 1024 * 1024) return `${(b / 1024).toFixed(1)} KB`;
  return `${(b / (1024 * 1024)).toFixed(2)} MB`;
}

function clearObjectStore(dbName, storeName) {
  return new Promise((resolve) => {
    const req = indexedDB.open(dbName);
    req.onerror = () => resolve(`${dbName}:err`);
    req.onsuccess = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(storeName)) {
        db.close();
        return resolve(`${dbName}:empty`);
      }
      const tx = db.transaction(storeName, 'readwrite');
      tx.objectStore(storeName).clear();
      tx.oncomplete = () => { db.close(); resolve(`${dbName}:cleared`); };
      tx.onerror = () => { db.close(); resolve(`${dbName}:err`); };
    };
  });
}

export async function nukeAllCaches() {
  const results = [];
  if (typeof indexedDB !== 'undefined') {
    results.push(await clearObjectStore('wikidataCache', 'cache'));
    results.push(await clearObjectStore('yewSwrCache', 'entries'));
  }
  if (window.SeriesDataAPI?.clearHierarchyCache) {
    window.SeriesDataAPI.clearHierarchyCache();
    results.push('mem:cleared');
  }
  return results;
}

export function initDebugHud({ sparql, onEvent = null }) {
  if (typeof document === 'undefined') return { recordSlot() {}, render() {} };

  let open = (() => {
    try { return new URLSearchParams(location.search).get('debug') === '1'; } catch { return false; }
  })();
  let inlineDebug = readBool(INLINE_DEBUG_KEY, 'inlineDebug');
  let wdLogOpen = localStorage.getItem(WDLOG_KEY) !== '0';
  let erudaOn = readBool(ERUDA_KEY, 'eruda');
  if (erudaOn) loadEruda();

  const slots = new Map(); // name -> { status, durationMs, source, endpoints, detail, at }
  const opsLog = [];       // [{ ts, line }]
  let lastNotice = '';
  let cacheStats = null;
  let codeFingerprint = '…';
  let expectedFingerprint = '';
  let upstreamFingerprint = '';
  let upstreamTimestamp = 0;
  let buildTimestamp = 0;
  let deployPollTimer = null;
  let buildTime = '';
  let buildCommit = '';
  let lastCanonicalFiles = [];

  async function refreshCacheStats() {
    const [wd, swr] = await Promise.all([
      inspectObjectStore('wikidataCache', 'cache'),
      inspectObjectStore('yewSwrCache', 'entries'),
    ]);
    cacheStats = { wd, swr };
    render();
  }

  async function computeCodeFingerprint() {
    // Load build-info.json (commit + timestamp + expected JS fingerprint + canonical file list)
    let canonicalFiles = null;
    try {
      const biRes = await fetch(`/build-info.json?_=${Date.now()}`, { cache: 'no-store' });
      if (biRes.ok) {
        const bi = await biRes.json();
        buildTime = (bi.time || '').replace('T', ' ').slice(0, 16);
        buildTimestamp = Number(bi.timestamp || 0);
        buildCommit = bi.commit || '';
        expectedFingerprint = bi.fingerprint || '';
        if (Array.isArray(bi.files) && bi.files.length > 0 && typeof bi.files[0] === 'string') {
          canonicalFiles = bi.files;
          lastCanonicalFiles = bi.files;
        }
      }
    } catch {}

    if (!crypto?.subtle) { codeFingerprint = 'n/a'; render(); return; }
    try {
      const yewFiles = [
        'js/yew/bridge.js',
        'js/yew/config.js',
        'js/yew/cover-art.js',
        'js/yew/debug-hud.js',
        'js/yew/hierarchy.js',
        'js/yew/sparql.js',
        'js/yew/transport.js',
        'js/yew/wisp-http.js',
        'js/yew/github-auth.js',
        'js/yew/settings-sync.js',
      ];
      const liveUrlsByPath = new Map();
      for (const el of document.querySelectorAll('script[src], link[rel="stylesheet"][href]')) {
        const raw = el.getAttribute('src') || el.getAttribute('href') || '';
        const clean = raw.replace(/^\//, '').replace(/\?.*$/, '');
        if (clean) liveUrlsByPath.set(clean, raw.startsWith('/') ? raw : '/' + raw);
      }
      const scriptSrcs = Array.from(document.querySelectorAll('script[src]'))
        .map(s => (s.getAttribute('src') || '').replace(/^\//, '').replace(/\?.*$/, ''))
        .filter(s => s && s.startsWith('js/'));
      const files = canonicalFiles
        ? [...canonicalFiles].sort()
        : Array.from(new Set([...scriptSrcs, ...yewFiles])).sort();
      const parts = await Promise.all(files.map(async (f) => {
        const url = liveUrlsByPath.get(f) || (f.startsWith('/') ? f : '/' + f);
        const res = await fetch(url, { cache: 'force-cache' });
        const txt = res.ok ? await res.text() : `ERR:${res.status}`;
        return `${f}\n${txt}\n`;
      }));
      const bytes = new TextEncoder().encode(parts.join(''));
      const digest = await crypto.subtle.digest('SHA-256', bytes);
      const hex = Array.from(new Uint8Array(digest)).map(b => b.toString(16).padStart(2, '0')).join('');
      codeFingerprint = hex.slice(0, 8);
      render();
      checkUpstreamDeploy();
    } catch {
      codeFingerprint = 'err';
      render();
    }
  }

  async function checkUpstreamDeploy() {
    if (deployPollTimer) { clearInterval(deployPollTimer); deployPollTimer = null; }
    try {
      const upRes = await fetch(`https://raw.githubusercontent.com/7ur7l3org/media-tracking/mistress/site/build-info.json?_=${Date.now()}`, { cache: 'no-store' });
      if (!upRes.ok) return;
      const up = await upRes.json();
      upstreamFingerprint = up?.fingerprint || '';
      upstreamTimestamp = Number(up?.timestamp || 0);
      const isNewerUpstream = Boolean(
        upstreamFingerprint &&
        expectedFingerprint &&
        upstreamFingerprint !== expectedFingerprint &&
        upstreamTimestamp > buildTimestamp
      );
      if (!isNewerUpstream) {
        upstreamFingerprint = '';
      }
      render();
      if (isNewerUpstream) {
        let tries = 0;
        deployPollTimer = setInterval(async () => {
          tries++;
          if (tries > 40) { clearInterval(deployPollTimer); deployPollTimer = null; return; }
          try {
            const biRes = await fetch(`/build-info.json?_=${Date.now()}`, { cache: 'no-store' });
            if (biRes.ok) {
              const bi = await biRes.json();
              if (bi?.fingerprint && bi.fingerprint !== expectedFingerprint) {
                expectedFingerprint = bi.fingerprint;
                buildTime = (bi.time || '').replace('T', ' ').slice(0, 16);
                buildTimestamp = Number(bi.timestamp || 0);
                buildCommit = bi.commit || buildCommit;
                if (expectedFingerprint === upstreamFingerprint || (buildTimestamp && upstreamTimestamp && buildTimestamp >= upstreamTimestamp)) {
                  upstreamFingerprint = '';
                  clearInterval(deployPollTimer);
                  deployPollTimer = null;
                }
                render();
              }
            }
          } catch {}
        }, 1500);
      }
    } catch {}
  }

  function tsNow() {
    return new Date().toLocaleTimeString();
  }

  const container = document.createElement('details');
  container.id = 'yewDebugHud';
  container.open = open;

  const summaryEl = document.createElement('summary');
  const hudTop = document.createElement('div');
  const hudExtra = document.createElement('div');
  hudExtra.style.cssText = 'margin-top:8px;';
  container.append(summaryEl, hudTop, hudExtra);

  function syncContainerChrome() {
    if (open) {
      container.style.cssText = 'display:block;margin:0.65rem 0;padding:0.65rem 0.85rem;border:1px solid var(--border);border-radius:4px;background:var(--surface);font-family:var(--font-family);font-size:11.5px;text-align:left;';
      summaryEl.style.cssText = 'cursor:pointer;opacity:0.9;';
    } else {
      container.style.cssText = 'display:none;';
    }
  }
  syncContainerChrome();

  const colophonEl = document.createElement('div');
  colophonEl.id = 'yewVersionColophon';
  colophonEl.className = 'small-id yew-colophon';

  container.addEventListener('toggle', () => {
    open = container.open;
    if (open) refreshCacheStats();
    try {
      const u = new URL(location.href);
      if (u.searchParams.has('debug')) {
        u.searchParams.delete('debug');
        history.replaceState({}, '', u.pathname + u.search + u.hash);
      }
    } catch {}
    render();
  });

  const isSettingsPage = typeof location !== 'undefined' && /\/settings\.html$/i.test(location.pathname);

  function mount() {
    const footer = document.querySelector('footer.git-info') || document.body;
    footer.querySelector('.ssr-freshness-note')?.remove();
    // On dedicated settings.html, only mount the subtle version colophon (settings & git log live in the page cards).
    // On entity/list pages, mount the colophon first and the collapsed `debug` drawer cleanly beneath it.
    if (!colophonEl.parentNode) footer.append(colophonEl);
    const showDrawer = !isSettingsPage;
    if (showDrawer && !container.parentNode) {
      footer.append(container);
      const gitLog = document.getElementById('gitLog');
      if (gitLog && gitLog.parentNode !== hudExtra) hudExtra.append(gitLog);
    }
    render();
    computeCodeFingerprint();
    if (showDrawer && open) refreshCacheStats();
  }

  let verifiedReposCheck = null; // { ok, verified, blockers, checkedAt }

  function render() {
    syncContainerChrome();
    const ver = window.yew?.getConfig?.().versions?.hierarchy || 'v2';
    const isStale = Boolean(expectedFingerprint && codeFingerprint.length === 8 && codeFingerprint !== expectedFingerprint);
    const isDeploying = Boolean(upstreamFingerprint && expectedFingerprint && upstreamFingerprint !== expectedFingerprint);
    const versionParts = [
      buildTime ? `version: ${buildTime}` : '',
      `sha: ${codeFingerprint}`,
      buildCommit ? `commit: ${buildCommit}` : '',
    ].filter(Boolean).join(' · ');
    const versionPartsHtml = renderVersionColophonHtml({
      time: buildTime,
      fingerprint: codeFingerprint,
      commit: buildCommit,
    });
    const staleWarn = isStale
      ? ` <span style="color:var(--git-sync-status-warning-color);font-weight:500;">(stale! expected ${expectedFingerprint})</span> <button type="button" data-act="reload-assets">↻ Reload</button>`
      : '';
    const deployLine = isDeploying
      ? `<div style="margin-top:0.35rem;color:var(--accent);">deploying ${upstreamFingerprint}…</div>`
      : '';
    const staleLine = isStale
      ? `<div style="margin-top:0.35rem;"><span style="color:var(--git-sync-status-warning-color);font-weight:500;">(stale! expected ${expectedFingerprint})</span> <button type="button" data-act="reload-assets">↻ Reload</button></div>`
      : '';
    const copyIcon = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="vertical-align:-2px;"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>';
    const diagIcon = '<span style="font-size:12px;line-height:1;">?</span>';
    const diagToggleHtml = !isSettingsPage
      ? `<span style="margin:0 4px;">//</span><button type="button" class="btn-ghost" data-act="toggle-debug" title="${open ? 'Hide diagnostics' : 'Show diagnostics'}" aria-label="Toggle diagnostics" style="padding:1px 4px;${open ? 'color:var(--accent);' : ''}">${diagIcon}</button>`
      : '';
    summaryEl.innerHTML = `<span class="small-id" style="letter-spacing:0.06em;">debug</span>${staleWarn}`;
    colophonEl.innerHTML = (codeFingerprint && codeFingerprint !== '…')
      ? `<span title="Build timestamp, live JS SHA-256 roll-up, and git commit">${versionPartsHtml}</span> <button type="button" class="btn-ghost" data-act="copy-code" title="Copy version info" aria-label="Copy version info" style="padding:1px 4px;margin-left:2px;">${copyIcon}</button>${diagToggleHtml}${deployLine}${staleLine}`
      : '';

    // Mirror stale/deploying notice on its own centered flex row directly under the search bar inside .site-header
    let topBanner = document.getElementById('topStaleBanner');
    if (isStale || isDeploying) {
      if (!topBanner) {
        topBanner = document.createElement('div');
        topBanner.id = 'topStaleBanner';
        topBanner.style.cssText = 'flex:0 0 100%;order:99;text-align:center;font-family:var(--font-mono);font-size:11px;padding:0;margin-top:-0.25rem;';
        const headerEl = document.querySelector('header.site-header');
        if (headerEl) headerEl.appendChild(topBanner);
        else document.body.prepend(topBanner);
      }
      topBanner.innerHTML = `${deployLine}${staleLine}`;
      topBanner.querySelectorAll('[data-act="reload-assets"]').forEach(btn => {
        btn.addEventListener('click', (e) => {
          e.preventDefault();
          colophonEl.querySelector('[data-act="reload-assets"]')?.click();
        });
      });
    } else if (topBanner) {
      topBanner.remove();
    }

    if (!open) {
      hudTop.innerHTML = lastNotice ? `<div style="margin-top:4px;opacity:0.8;">${lastNotice}</div>` : '';
      bindEvents();
      return;
    }

    const toolsBar = `
      <div style="display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin-top:8px;">
        <label style="cursor:pointer;"><input type="checkbox" data-act="inline-debug" ${inlineDebug ? 'checked' : ''}> Show inline debug info</label>
        <label style="cursor:pointer;"><input type="checkbox" data-act="eruda" ${erudaOn ? 'checked' : ''}> Eruda on load</label>
        <button type="button" data-act="reload-assets" title="Force browser to re-fetch all JS/HTML assets">↻ Reload Assets</button>
        <button type="button" data-act="verify-local-repos" title="Read-only check: verifies every local branch exists on GitHub and working trees are clean">✓ Verify Local Repos</button>
        ${verifiedReposCheck?.ok ? `<button type="button" data-act="reclone-local-repos" title="Verified safe: wipe local LightningFS clones and re-clone fresh from GitHub">↻ Re-clone Local Repos</button>` : ''}
        <a href="/settings.html" style="margin-left:auto;">Account &amp; Settings ↗</a>
        <a href="/test.html">[test.html]</a>
      </div>
    `;

    const cacheSection = cacheStats
      ? `<div style="margin-top:6px;">
          <strong>Caches</strong> <span class="small-id">(safe — does not touch login or git repo)</span>:
          <table style="width:100%;border-collapse:collapse;margin-top:2px;">
            <tr>
              <td>wikidataCache (EntityData &amp; API)</td>
              <td>${cacheStats.wd.count} entries (${formatBytes(cacheStats.wd.bytes)})</td>
              <td><button type="button" data-act="clear-wd">Clear</button></td>
            </tr>
            <tr>
              <td>yewSwrCache (hierarchy &amp; closures)</td>
              <td>${cacheStats.swr.count} entries (${formatBytes(cacheStats.swr.bytes)})</td>
              <td><button type="button" data-act="clear-swr">Clear</button></td>
            </tr>
          </table>
          <div style="margin-top:4px;display:flex;gap:6px;">
            <button type="button" data-act="nuke">Nuke All Caches</button>
            <button type="button" data-act="refresh-caches">↻ Refresh Stats</button>
          </div>
        </div>`
      : `<div style="margin-top:6px;"><strong>Caches:</strong> <span class="small-id">inspecting…</span></div>`;

    const healthRows = (sparql?.getHealth?.() || []).map(h => {
      const state = h.coolingMs > 0
        ? `COOLING (${Math.ceil(h.coolingMs / 1000)}s) — ${h.last?.error || ''}`
        : h.last
          ? (h.last.ok ? `OK (${h.last.durationMs}ms)` : `ERR (${h.last.error})`)
          : 'idle';
      return `<tr><td>${h.id}</td><td>${state}</td></tr>`;
    }).join('');

    const slotRows = Array.from(slots.entries()).map(([name, s]) => {
      const info = [s.status, s.source, s.endpoints, typeof s.durationMs === 'number' ? `${s.durationMs}ms` : '', s.detail]
        .filter(Boolean).join(' · ');
      return `<tr><td>${name}</td><td>${info}</td></tr>`;
    }).join('') || '<tr><td colspan="2">(no entity loaded yet)</td></tr>';

    const navEntry = performance.getEntriesByType?.('navigation')?.[0];
    const ttfbMs = navEntry ? Math.round(navEntry.responseStart) : null;
    const bootMarks = Array.isArray(window.__ueueMarks) ? window.__ueueMarks : [];
    const bootLine = [
      ttfbMs != null ? `ttfb=${ttfbMs}ms` : '',
      ...bootMarks.map(([k, ms, d]) => `${k}=${ms}ms${d ? `(${d})` : ''}`),
    ].filter(Boolean).join(' → ');

    hudTop.innerHTML = `
      ${toolsBar}
      ${lastNotice ? `<div style="margin-top:6px;color:#0a0;">${lastNotice}</div>` : ''}
      ${cacheSection}
      <div style="margin-top:8px;">
        <strong>Config:</strong> hierarchy=${ver} · online=${navigator.onLine}
      </div>
      ${bootLine ? `<div style="margin-top:6px;"><strong>Boot Timeline:</strong> <span class="small-id">${bootLine}</span></div>` : ''}
      <div style="margin-top:6px;">
        <strong>Page Slots:</strong>
        <table style="width:100%;border-collapse:collapse;margin-top:2px;">${slotRows}</table>
      </div>
      <div style="margin-top:6px;">
        <strong>SPARQL Endpoints:</strong>
        <table style="width:100%;border-collapse:collapse;margin-top:2px;">${healthRows}</table>
      </div>
      <details data-act="wdlog" style="margin-top:6px;" ${wdLogOpen ? 'open' : ''}>
        <summary><strong>Wikidata Operations Log (${opsLog.length})</strong> <button type="button" data-act="clear-log">Clear</button></summary>
        <pre style="max-height:180px;overflow:auto;margin:4px 0 0;white-space:pre-wrap;font-size:11px;">${opsLog.map(o => `[${o.ts}] ${o.line}`).join('\n') || '(no ops yet)'}</pre>
      </details>
    `;
    bindEvents();
  }

  function bindEvents() {
    container.querySelector('[data-act="wdlog"]')?.addEventListener('toggle', (e) => {
      wdLogOpen = e.target.open;
      writeBool(WDLOG_KEY, wdLogOpen);
    });
    container.querySelector('[data-act="clear-log"]')?.addEventListener('click', (e) => {
      e.preventDefault();
      opsLog.length = 0;
      render();
    });
    container.querySelector('[data-act="verify-local-repos"]')?.addEventListener('click', async () => {
      if (!window.gitSync?.verifyAllBranchesOnRemote) {
        lastNotice = 'gitSync not loaded on this page';
        render();
        return;
      }
      verifiedReposCheck = null;
      lastNotice = 'Verifying all local branches against GitHub (read-only)…';
      render();
      try {
        const check = await window.gitSync.verifyAllBranchesOnRemote();
        verifiedReposCheck = { ...check, checkedAt: Date.now() };
        if (check.ok) {
          const summary = check.verified.length ? check.verified.join(', ') : 'none';
          lastNotice = `Verified safe on GitHub (${check.verified.length} branch(es): ${summary}; 0 uncommitted changes). You can now click "↻ Re-clone Local Repos".`;
        } else {
          lastNotice = `NOT safe to re-clone — ${check.blockers.join(' | ')}`;
        }
      } catch (err) {
        lastNotice = `Verify failed: ${err?.message || err}`;
      }
      render();
    });
    container.querySelector('[data-act="reclone-local-repos"]')?.addEventListener('click', async () => {
      if (!verifiedReposCheck?.ok || !window.gitSync?.clearLocalRepo) return;
      verifiedReposCheck = null;
      lastNotice = 'Wiping local LightningFS clones & re-cloning fresh from GitHub…';
      render();
      try {
        await window.gitSync.clearLocalRepo();
        if (window.gitSync.syncAllRepos) await window.gitSync.syncAllRepos();
        if (window.loadBackendData) await window.loadBackendData();
        document.dispatchEvent(new Event('backendUpdated'));
        lastNotice = 'Local repos wiped and freshly re-cloned from GitHub!';
      } catch (err) {
        lastNotice = `Re-clone failed: ${err?.message || err}`;
      }
      render();
    });
    container.querySelector('[data-act="eruda"]')?.addEventListener('change', (e) => {
      erudaOn = e.target.checked;
      writeBool(ERUDA_KEY, erudaOn);
      if (erudaOn) loadEruda();
      lastNotice = erudaOn ? 'Eruda enabled (loaded)' : 'Eruda disabled (applies on reload)';
      render();
    });
    container.querySelectorAll('[data-act="theme"]').forEach(btn => btn.addEventListener('click', () => {
      const val = btn.getAttribute('data-val') || '';
      if (window.setTheme) window.setTheme(val);
      lastNotice = `Theme set to ${val || 'auto (system)'}`;
      render();
    }));
    container.querySelectorAll('[data-act="inline-ids"]').forEach(btn => btn.addEventListener('click', () => {
      const val = btn.getAttribute('data-val') || 'off';
      if (window.setInlineIdsMode) window.setInlineIdsMode(val);
      lastNotice = `Inline IDs set to ${val}`;
      render();
    }));
    container.querySelector('[data-act="sqid"]')?.addEventListener('change', (e) => {
      if (window.setSqidMode) window.setSqidMode(e.target.checked);
      lastNotice = `sqid links ${e.target.checked ? 'enabled' : 'hidden'}`;
      render();
    });
    container.querySelectorAll('[data-act="git-transport"]').forEach(btn => btn.addEventListener('click', () => {
      const val = btn.getAttribute('data-val') || 'cors';
      window.yew?.wisp?.setGitTransportMode?.(val);
      lastNotice = `Git pipe set to ${val === 'wisp' ? 'Wisp + Epoxy TLS (v2)' : 'CORS proxy (v1)'}`;
      render();
    }));
    container.querySelector('[data-act="wisp-save"]')?.addEventListener('click', () => {
      const inp = container.querySelector('[data-act="wisp-url"]');
      const val = (inp?.value || '').trim();
      window.yew?.wisp?.setWispUrl?.(val);
      lastNotice = val ? `Wisp relay URL saved: ${val}` : 'Wisp relay URL reset to default';
      render();
    });
    container.querySelector('[data-act="wisp-test"]')?.addEventListener('click', async () => {
      const inp = container.querySelector('[data-act="wisp-url"]');
      const url = (inp?.value || '').trim() || window.yew?.wisp?.getWispUrl?.();
      lastNotice = `Testing end-to-end TLS to github.com via ${url}…`;
      render();
      const t0 = Date.now();
      try {
        const res = await window.yew.wisp.wispFetch('https://api.github.com/zen', {
          headers: { 'User-Agent': 'ueue-wisp-test' },
        }, url);
        const text = (await res.text()).trim();
        lastNotice = `Wisp+TLS OK (${res.status} in ${Date.now() - t0}ms): rustls-WASM → ${url} → api.github.com:443/zen → "${text}"`;
      } catch (err) {
        lastNotice = `Wisp+TLS FAILED (${Date.now() - t0}ms): ${err?.message || err}`;
      }
      render();
    });
    container.querySelector('[data-act="tvdb-save"]')?.addEventListener('click', () => {
      const inp = container.querySelector('[data-act="tvdb-input"]');
      const val = (inp?.value || '').trim();
      try {
        if (val) localStorage.setItem('ueue.tvdbKey', val);
        else localStorage.removeItem('ueue.tvdbKey');
      } catch {}
      lastNotice = val ? 'TVDB v4 key saved locally (refreshing artwork…)' : 'TVDB key cleared';
      render();
      if (window.currentEntity && window.renderEntity) {
        window.renderEntity(window.currentEntity, window.currentEntity.id, false);
      }
    });
    container.querySelector('[data-act="tvdb-clear"]')?.addEventListener('click', () => {
      try { localStorage.removeItem('ueue.tvdbKey'); } catch {}
      lastNotice = 'TVDB key cleared (falling back to enwiki/Commons)';
      render();
      if (window.currentEntity && window.renderEntity) {
        window.renderEntity(window.currentEntity, window.currentEntity.id, false);
      }
    });
    container.querySelector('[data-act="edge-cache"]')?.addEventListener('change', (e) => {
      writeBool(EDGE_CACHE_KEY, e.target.checked);
      lastNotice = `Cloudflare edge cache ${e.target.checked ? 'enabled' : 'disabled (direct SPARQL)'}`;
      render();
    });
    container.querySelector('[data-act="inline-debug"]')?.addEventListener('change', (e) => {
      inlineDebug = e.target.checked;
      writeBool(INLINE_DEBUG_KEY, inlineDebug);
      const qid = new URLSearchParams(location.search).get('id');
      if (qid && window.reloadSeriesSlot) window.reloadSeriesSlot(qid, false);
      render();
    });
    colophonEl.querySelector('[data-act="toggle-debug"]')?.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      open = !open;
      container.open = open;
      if (open) refreshCacheStats();
      render();
    });
    colophonEl.querySelector('[data-act="copy-code"]')?.addEventListener('click', async (e) => {
      e.preventDefault();
      e.stopPropagation();
      const text = [
        buildTime ? `version: ${buildTime}` : '',
        `sha: ${codeFingerprint}`,
        buildCommit ? `commit: ${buildCommit}` : '',
      ].filter(Boolean).join(' · ');
      try {
        await navigator.clipboard.writeText(text);
        lastNotice = `Copied: ${text}`;
      } catch {
        lastNotice = text;
      }
      render();
    });
    document.querySelectorAll('[data-act="reload-assets"]').forEach(btn => btn.addEventListener('click', async (e) => {
      e.preventDefault();
      e.stopPropagation();
      lastNotice = 'Reloading all assets from network…';
      render();
      try {
        const yewFiles = [
          'js/yew/bridge.js', 'js/yew/config.js', 'js/yew/cover-art.js', 'js/yew/debug-hud.js',
          'js/yew/hierarchy.js', 'js/yew/sparql.js', 'js/yew/transport.js', 'js/yew/wisp-http.js',
          'js/yew/github-auth.js', 'js/yew/settings-sync.js',
        ];
        const scriptSrcs = Array.from(document.querySelectorAll('script[src]'))
          .map(s => s.getAttribute('src'))
          .filter(s => s && (s.startsWith('/js/') || s.startsWith('js/')));
        const cssHrefs = Array.from(document.querySelectorAll('link[rel="stylesheet"][href]'))
          .map(l => l.getAttribute('href'))
          .filter(h => h && !h.startsWith('http'));
        const targets = Array.from(new Set([
          location.href,
          location.pathname || '/',
          ...cssHrefs,
          '/build-info.json',
          ...scriptSrcs.map(u => u.startsWith('/') ? u : '/' + u),
          ...yewFiles.map(u => u.startsWith('/') ? u : '/' + u),
          ...lastCanonicalFiles.map(u => u.startsWith('/') ? u : '/' + u),
        ]));
        await Promise.all(targets.map(u => fetch(u, { cache: 'reload' }).catch(() => {})));
      } catch {}
      location.reload();
    }));
    container.querySelector('[data-act="clear-wd"]')?.addEventListener('click', async () => {
      const r = await clearObjectStore('wikidataCache', 'cache');
      lastNotice = `Cleared: ${r}`;
      await refreshCacheStats();
    });
    container.querySelector('[data-act="clear-swr"]')?.addEventListener('click', async () => {
      const r = await clearObjectStore('yewSwrCache', 'entries');
      if (window.SeriesDataAPI?.clearHierarchyCache) window.SeriesDataAPI.clearHierarchyCache();
      lastNotice = `Cleared: ${r}, mem:cleared`;
      await refreshCacheStats();
    });
    container.querySelector('[data-act="refresh-caches"]')?.addEventListener('click', () => {
      refreshCacheStats();
    });
    container.querySelector('[data-act="nuke"]')?.addEventListener('click', async () => {
      lastNotice = 'Nuking caches…';
      render();
      const res = await nukeAllCaches();
      lastNotice = `Caches cleared: ${res.join(', ')}`;
      await refreshCacheStats();
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', mount, { once: true });
  } else {
    mount();
  }

  return {
    recordSlot(name, info) {
      slots.set(name, { ...info, at: Date.now() });
      if (onEvent) onEvent({ type: 'slot', name, ...info, url: location.pathname + location.search });
      render();
    },
    logOp(line) {
      opsLog.push({ ts: tsNow(), line });
      if (opsLog.length > 60) opsLog.shift();
      render();
    },
    isInlineDebugEnabled() {
      return inlineDebug;
    },
    render,
  };
}
