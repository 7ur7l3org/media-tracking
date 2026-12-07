// site/js/yew/debug-hud.js
// Lightweight mobile-friendly Debug HUD: slot timings, endpoint health, cache nuke, Eruda toggle.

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

  let open = readBool(DEBUG_KEY, 'debug');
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
  let buildTime = '';
  let buildCommit = '';

  async function refreshCacheStats() {
    const [wd, swr] = await Promise.all([
      inspectObjectStore('wikidataCache', 'cache'),
      inspectObjectStore('yewSwrCache', 'entries'),
    ]);
    cacheStats = { wd, swr };
    render();
  }

  async function computeCodeFingerprint() {
    // Load build-info.json (commit + timestamp + expected JS fingerprint)
    try {
      const biRes = await fetch('build-info.json', { cache: 'no-store' });
      if (biRes.ok) {
        const bi = await biRes.json();
        buildTime = (bi.time || '').replace('T', ' ').slice(0, 16);
        buildCommit = bi.commit || '';
        expectedFingerprint = bi.fingerprint || '';
      }
    } catch {}

    if (!crypto?.subtle) { codeFingerprint = 'n/a'; render(); return; }
    try {
      const yewFiles = [
        'js/yew/bridge.js',
        'js/yew/config.js',
        'js/yew/debug-hud.js',
        'js/yew/hierarchy.js',
        'js/yew/sparql.js',
        'js/yew/transport.js',
      ];
      const scriptSrcs = Array.from(document.querySelectorAll('script[src]'))
        .map(s => s.getAttribute('src'))
        .filter(s => s && s.startsWith('js/'));
      const files = Array.from(new Set([...scriptSrcs, ...yewFiles])).sort();
      const parts = await Promise.all(files.map(async (f) => {
        const res = await fetch(f, { cache: 'force-cache' });
        const txt = res.ok ? await res.text() : `ERR:${res.status}`;
        return `${f}\n${txt}\n`;
      }));
      const bytes = new TextEncoder().encode(parts.join(''));
      const digest = await crypto.subtle.digest('SHA-256', bytes);
      const hex = Array.from(new Uint8Array(digest)).map(b => b.toString(16).padStart(2, '0')).join('');
      codeFingerprint = hex.slice(0, 8);
      render();
    } catch {
      codeFingerprint = 'err';
      render();
    }
  }

  function tsNow() {
    return new Date().toLocaleTimeString();
  }

  const container = document.createElement('div');
  container.id = 'yewDebugHud';
  container.style.cssText = 'margin:12px 0;padding:8px;border:1px solid #666;border-radius:6px;font-family:monospace;font-size:12px;';

  const hudTop = document.createElement('div');
  const hudExtra = document.createElement('div');
  hudExtra.style.cssText = 'margin-top:8px;';
  container.append(hudTop, hudExtra);

  function mount() {
    const footer = document.querySelector('footer.git-info') || document.body;
    if (!container.parentNode) footer.append(container);
    // Tuck existing #gitLog and #authFooter into the static hudExtra slot (never wiped on re-render)
    const gitLog = document.getElementById('gitLog');
    const authFooter = document.getElementById('authFooter');
    if (gitLog && gitLog.parentNode !== hudExtra) hudExtra.append(gitLog);
    if (authFooter && authFooter.parentNode !== hudExtra) hudExtra.append(authFooter);
    render();
    computeCodeFingerprint();
    if (open) refreshCacheStats();
  }

  function render() {
    const ver = window.yew?.getConfig?.().versions?.hierarchy || 'v2';
    const isStale = Boolean(expectedFingerprint && codeFingerprint.length === 8 && codeFingerprint !== expectedFingerprint);
    const versionParts = [
      buildTime ? `version: ${buildTime}` : '',
      `sha: ${codeFingerprint}`,
      buildCommit ? `commit: ${buildCommit}` : '',
    ].filter(Boolean).join(' · ');
    const staleWarn = isStale
      ? ` <span style="color:#e67e22;font-weight:bold;">(stale! expected ${expectedFingerprint})</span> <button type="button" data-act="reload-assets">↻ Reload</button>`
      : '';
    const headerBar = `
      <div style="display:flex;flex-wrap:wrap;gap:6px;align-items:center;">
        <button type="button" data-act="toggle">${open ? '▼ Settings' : '▶ Settings'}</button>
        <span class="small-id" title="Build timestamp, live JS SHA-256 roll-up, and git commit">${versionParts}${staleWarn}</span>
        <button type="button" data-act="copy-code" title="Copy version info">Copy</button>
      </div>
    `;

    hudExtra.style.display = open ? 'block' : 'none';

    if (!open) {
      hudTop.innerHTML = headerBar + (lastNotice ? `<div style="margin-top:4px;opacity:0.8;">${lastNotice}</div>` : '');
      bindEvents();
      return;
    }

    const edgeOn = Boolean(window.yew?.getConfig?.().useEdgeCache);
    const toolsBar = `
      <div style="display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin-top:8px;">
        <label style="cursor:pointer;"><input type="checkbox" data-act="edge-cache" ${edgeOn ? 'checked' : ''}> Cloudflare edge cache</label>
        <label style="cursor:pointer;"><input type="checkbox" data-act="inline-debug" ${inlineDebug ? 'checked' : ''}> Show inline debug info</label>
        <label style="cursor:pointer;"><input type="checkbox" data-act="eruda" ${erudaOn ? 'checked' : ''}> Eruda on load</label>
        <button type="button" data-act="reload-assets" title="Force browser to re-fetch all JS/HTML assets">↻ Reload Assets</button>
        <a href="test.html" style="margin-left:auto;">[test.html]</a>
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

    hudTop.innerHTML = `
      ${headerBar}
      ${toolsBar}
      ${lastNotice ? `<div style="margin-top:6px;color:#0a0;">${lastNotice}</div>` : ''}
      ${cacheSection}
      <div style="margin-top:8px;">
        <strong>Config:</strong> hierarchy=${ver} · online=${navigator.onLine}
      </div>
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
    container.querySelector('[data-act="toggle"]')?.addEventListener('click', () => {
      open = !open;
      writeBool(DEBUG_KEY, open);
      if (open) refreshCacheStats();
      // Clear ?debug=... from URL so refreshing respects the saved toggle
      try {
        const u = new URL(location.href);
        if (u.searchParams.has('debug')) {
          u.searchParams.delete('debug');
          history.replaceState({}, '', u.pathname + u.search + u.hash);
        }
      } catch {}
      render();
    });
    container.querySelector('[data-act="eruda"]')?.addEventListener('change', (e) => {
      erudaOn = e.target.checked;
      writeBool(ERUDA_KEY, erudaOn);
      if (erudaOn) loadEruda();
      lastNotice = erudaOn ? 'Eruda enabled (loaded)' : 'Eruda disabled (applies on reload)';
      render();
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
    container.querySelector('[data-act="copy-code"]')?.addEventListener('click', async () => {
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
    container.querySelector('[data-act="reload-assets"]')?.addEventListener('click', async () => {
      lastNotice = 'Reloading all assets from network…';
      render();
      try {
        const yewFiles = [
          'js/yew/bridge.js', 'js/yew/config.js', 'js/yew/debug-hud.js',
          'js/yew/hierarchy.js', 'js/yew/sparql.js', 'js/yew/transport.js',
        ];
        const scriptSrcs = Array.from(document.querySelectorAll('script[src]'))
          .map(s => s.getAttribute('src'))
          .filter(s => s && s.startsWith('js/'));
        const targets = Array.from(new Set([location.pathname || '/', 'styles.css', 'build-info.json', ...scriptSrcs, ...yewFiles]));
        await Promise.all(targets.map(u => fetch(u, { cache: 'reload' }).catch(() => {})));
      } catch {}
      location.reload();
    });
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
