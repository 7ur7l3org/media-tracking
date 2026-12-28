// site/js/yew/debug-hud.js
// Lightweight mobile-friendly Debug HUD: slot timings, endpoint health, cache nuke, Eruda toggle.

import { renderVersionColophonHtml } from './render.js';

const DEBUG_KEY = 'ueue.debug';
const INLINE_DEBUG_KEY = 'ueue.debug.inline';
const EDGE_CACHE_KEY = 'ueue.edgeCache';
const WDLOG_KEY = 'ueue.debug.wdlog';
const ERUDA_KEY = 'ueue.eruda';
const AUTO_DIAG_DIR_KEY = 'ueue.debug.autoSaveDir';

function buildDiagFilename(urlStr, startedAt = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  const ts = `${startedAt.getFullYear()}-${pad(startedAt.getMonth() + 1)}-${pad(startedAt.getDate())}T${pad(startedAt.getHours())}-${pad(startedAt.getMinutes())}-${pad(startedAt.getSeconds())}`;
  let slug = 'page';
  try {
    const u = new URL(urlStr, typeof location !== 'undefined' ? location.origin : 'https://ueue.7ur.it');
    const cleanPath = (u.pathname || '/').replace(/^\/+|\/+$/g, '') || 'home';
    const cleanSearch = (u.search || '').replace(/^\?/, '');
    const raw = [u.host, cleanPath, cleanSearch].filter(Boolean).join('__');
    slug = raw.replace(/[^a-zA-Z0-9._-]+/g, '_').replace(/_+/g, '_').replace(/^_+|_+$/g, '').slice(0, 120) || 'page';
  } catch {}
  return `${ts}_${slug}.txt`;
}

function openDiagDirDb() {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') return reject(new Error('no indexedDB'));
    const req = indexedDB.open('ueueDiagFolder', 1);
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains('handles')) {
        req.result.createObjectStore('handles');
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('idb open failed'));
  });
}

async function loadSavedDiagDirHandle() {
  try {
    const db = await openDiagDirDb();
    return await new Promise((resolve) => {
      const tx = db.transaction('handles', 'readonly');
      const req = tx.objectStore('handles').get('dir');
      req.onsuccess = () => { db.close(); resolve(req.result || null); };
      req.onerror = () => { db.close(); resolve(null); };
    });
  } catch {
    return null;
  }
}

async function saveDiagDirHandle(handle) {
  try {
    const db = await openDiagDirDb();
    await new Promise((resolve) => {
      const tx = db.transaction('handles', 'readwrite');
      if (handle) tx.objectStore('handles').put(handle, 'dir');
      else tx.objectStore('handles').delete('dir');
      tx.oncomplete = () => { db.close(); resolve(); };
      tx.onerror = () => { db.close(); resolve(); };
    });
  } catch {}
}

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
  if (typeof caches !== 'undefined') {
    try {
      const names = await caches.keys();
      for (const n of names) {
        if (n.startsWith('ueue-')) {
          await caches.delete(n);
          results.push(`cache:${n}:deleted`);
        }
      }
    } catch {}
  }
  if (typeof navigator !== 'undefined' && navigator.serviceWorker?.getRegistrations) {
    try {
      const regs = await navigator.serviceWorker.getRegistrations();
      for (const reg of regs) {
        await reg.unregister();
        results.push('sw:unregistered');
      }
    } catch {}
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
  const errorsLog = [];    // [{ ts, kind, message, stack }]
  let locksSnapshot = null; // { held: [...], pending: [...] }
  let lastNotice = '';
  let diagDirHandle = null;
  let diagDirPendingHandle = null; // restored from IDB, awaiting one-tap permission
  let diagDirName = '';
  let autoDiagDir = (() => {
    try { return localStorage.getItem(AUTO_DIAG_DIR_KEY) !== '0'; } catch { return true; }
  })();
  let diagSessionUrlKey = '';
  let diagSessionFilename = '';
  let diagWriteInFlight = false;
  let diagWriteDirty = false;
  let diagRegrantInFlight = false;
  let diagTapArmed = false;
  const diagLedAnims = new WeakMap();
  let diagLedTick = 0;

  function syncDiagLedState() {
    if (typeof document === 'undefined') return;
    const links = document.querySelectorAll('.nav-user-link');
    const isPending = Boolean(autoDiagDir && diagDirPendingHandle && !diagDirHandle);
    const isActive = Boolean(autoDiagDir && diagDirHandle);
    for (const link of links) {
      link.style.borderRadius = '4px';
      link.style.transition = 'background-color 450ms ease';
      if (isPending) {
        link.style.backgroundColor = 'rgba(239, 68, 68, 0.18)';
      } else if (isActive) {
        link.style.backgroundColor = 'rgba(34, 211, 238, 0.14)';
      } else {
        link.style.backgroundColor = '';
      }
      const head = link.querySelector('svg circle');
      if (!head) continue;
      if (isPending) {
        try { diagLedAnims.get(head)?.cancel(); } catch {}
        head.style.stroke = '#ef4444';
        head.style.fill = 'rgba(239, 68, 68, 0.35)';
      } else {
        head.style.stroke = '';
        head.style.fill = '';
      }
    }
  }

  function disarmRegrantTap() {
    if (!diagTapArmed || typeof document === 'undefined') return;
    diagTapArmed = false;
    document.removeEventListener('click', onAnyTapRegrant, true);
  }

  async function onAnyTapRegrant() {
    if (!autoDiagDir || diagDirHandle || !diagDirPendingHandle || diagRegrantInFlight) {
      if (diagDirHandle || !diagDirPendingHandle || !autoDiagDir) disarmRegrantTap();
      return;
    }
    diagRegrantInFlight = true;
    try {
      const perm = await diagDirPendingHandle.requestPermission({ mode: 'readwrite' });
      if (perm === 'granted') {
        diagDirHandle = diagDirPendingHandle;
        diagDirPendingHandle = null;
        diagDirName = diagDirHandle.name || 'folder';
        disarmRegrantTap();
        syncDiagLedState();
        render();
        flushDiagToFolder({ manual: false });
      }
    } catch {}
    finally {
      diagRegrantInFlight = false;
    }
  }

  function armRegrantTap() {
    if (diagTapArmed || typeof document === 'undefined') return;
    if (!autoDiagDir || diagDirHandle || !diagDirPendingHandle) return;
    diagTapArmed = true;
    document.addEventListener('click', onAnyTapRegrant, true);
  }

  function pulseDiagWriteLed() {
    if (typeof document === 'undefined') return;
    const heads = document.querySelectorAll('.nav-user-link svg circle');
    if (!heads.length) return;
    diagLedTick++;
    const bright = diagLedTick % 2 === 0 ? '#67e8f9' : '#22d3ee';
    const fillPeak = diagLedTick % 2 === 0 ? 'rgba(103, 232, 249, 0.95)' : 'rgba(34, 211, 238, 0.65)';
    for (const head of heads) {
      if (typeof head.animate !== 'function') continue;
      if (head.ownerSVGElement) head.ownerSVGElement.style.overflow = 'visible';
      head.style.stroke = '';
      head.style.fill = '';
      const baseStroke = getComputedStyle(head).color || 'rgb(180, 180, 180)';
      try { diagLedAnims.get(head)?.cancel(); } catch {}
      const anim = head.animate([
        { stroke: bright, fill: fillPeak, filter: `drop-shadow(0 0 5px ${bright})`, offset: 0 },
        { stroke: '#06b6d4', fill: 'rgba(6, 182, 212, 0.3)', filter: 'drop-shadow(0 0 2px #22d3ee)', offset: 0.18 },
        { stroke: '#22d3ee', fill: 'rgba(34, 211, 238, 0.6)', filter: 'drop-shadow(0 0 4px #22d3ee)', offset: 0.32 },
        { stroke: baseStroke, fill: 'rgba(34, 211, 238, 0)', filter: 'drop-shadow(0 0 0px rgba(34, 211, 238, 0))', offset: 1 },
      ], {
        duration: 900,
        easing: 'ease-out',
      });
      diagLedAnims.set(head, anim);
    }
  }

  function getCurrentDiagFilename() {
    const urlKey = `${location.origin}${location.pathname}${location.search}`;
    if (!diagSessionFilename || diagSessionUrlKey !== urlKey) {
      diagSessionUrlKey = urlKey;
      diagSessionFilename = buildDiagFilename(urlKey, new Date());
    }
    return diagSessionFilename;
  }

  async function flushDiagToFolder({ manual = false } = {}) {
    if (!diagDirHandle) return false;
    if (diagWriteInFlight) {
      diagWriteDirty = true;
      return true;
    }
    diagWriteInFlight = true;
    try {
      do {
        diagWriteDirty = false;
        pulseDiagWriteLed();
        const filename = getCurrentDiagFilename();
        const text = await buildFullDiagnosticReport();
        const fh = await diagDirHandle.getFileHandle(filename, { create: true });
        const w = await fh.createWritable();
        await w.write(text);
        await w.close();
        pulseDiagWriteLed();
        if (manual) {
          lastNotice = `Saved ${filename} (${text.length} chars) to ${diagDirName}/`;
        }
      } while (diagWriteDirty && diagDirHandle && (autoDiagDir || manual));
      return true;
    } catch (err) {
      if (manual) {
        lastNotice = `Save to folder failed: ${err?.message || err}`;
      }
      if (err?.name === 'NotAllowedError' || err?.name === 'SecurityError') {
        diagDirPendingHandle = diagDirHandle;
        diagDirHandle = null;
        armRegrantTap();
        syncDiagLedState();
      }
      return false;
    } finally {
      diagWriteInFlight = false;
    }
  }

  function triggerAutoDiagWrite() {
    if (!autoDiagDir || !diagDirHandle) return;
    flushDiagToFolder({ manual: false });
  }

  async function pickOrRegrantDiagDir() {
    if (typeof window.showDirectoryPicker !== 'function') {
      lastNotice = 'File System Access API (showDirectoryPicker) is not supported in this browser.';
      return false;
    }
    if (!diagDirHandle && diagDirPendingHandle) {
      try {
        const perm = await diagDirPendingHandle.requestPermission({ mode: 'readwrite' });
        if (perm === 'granted') {
          diagDirHandle = diagDirPendingHandle;
          diagDirPendingHandle = null;
          diagDirName = diagDirHandle.name || 'folder';
          disarmRegrantTap();
          syncDiagLedState();
          return true;
        }
      } catch {}
    }
    if (!diagDirHandle) {
      diagDirHandle = await window.showDirectoryPicker({ mode: 'readwrite' });
      diagDirPendingHandle = null;
      diagDirName = diagDirHandle.name || 'folder';
      disarmRegrantTap();
      await saveDiagDirHandle(diagDirHandle);
      syncDiagLedState();
    }
    return Boolean(diagDirHandle);
  }

  async function restoreSavedDiagDir() {
    if (typeof window.showDirectoryPicker !== 'function') return;
    const saved = await loadSavedDiagDirHandle();
    if (!saved) return;
    try {
      const perm = await saved.queryPermission({ mode: 'readwrite' });
      diagDirName = saved.name || 'folder';
      if (perm === 'granted') {
        diagDirHandle = saved;
        diagDirPendingHandle = null;
        disarmRegrantTap();
        syncDiagLedState();
        render();
        if (autoDiagDir) triggerAutoDiagWrite();
      } else {
        diagDirPendingHandle = saved;
        if (autoDiagDir) armRegrantTap();
        syncDiagLedState();
        render();
      }
    } catch {}
  }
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

  function recordError(kind, errOrMsg, extra = '') {
    const msg = typeof errOrMsg === 'string'
      ? errOrMsg
      : (errOrMsg?.message || String(errOrMsg || 'unknown error'));
    const stack = (errOrMsg && typeof errOrMsg === 'object' && errOrMsg.stack)
      ? String(errOrMsg.stack).split('\n').slice(0, 4).join(' | ')
      : '';
    errorsLog.push({
      ts: tsNow(),
      kind,
      message: extra ? `${msg} (${extra})` : msg,
      stack,
    });
    if (errorsLog.length > 40) errorsLog.shift();
    if (open) render();
    triggerAutoDiagWrite();
  }

  if (typeof window !== 'undefined' && !window.__ueueErrHooked) {
    window.__ueueErrHooked = true;
    window.addEventListener('error', (ev) => {
      const loc = ev.filename ? `${ev.filename.split('/').pop()}:${ev.lineno}:${ev.colno}` : '';
      recordError('error', ev.error || ev.message || 'Script error', loc);
    });
    window.addEventListener('unhandledrejection', (ev) => {
      recordError('rejection', ev.reason || 'Unhandled promise rejection');
    });
  }

  async function refreshLocksSnapshot() {
    if (typeof navigator === 'undefined' || !navigator.locks?.query) {
      locksSnapshot = { supported: false, held: [], pending: [] };
      return locksSnapshot;
    }
    try {
      const q = await navigator.locks.query();
      locksSnapshot = {
        supported: true,
        held: (q.held || []).map(l => `${l.name} (${l.mode})`),
        pending: (q.pending || []).map(l => `${l.name} (${l.mode})`),
      };
    } catch (err) {
      locksSnapshot = { supported: true, error: err?.message || String(err), held: [], pending: [] };
    }
    return locksSnapshot;
  }

  async function copyText(text, btn = null, label = '') {
    let ok = false;
    try {
      await navigator.clipboard.writeText(text);
      ok = true;
    } catch {
      try {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.style.cssText = 'position:fixed;opacity:0;left:-9999px;';
        document.body.appendChild(ta);
        ta.select();
        ok = document.execCommand('copy');
        ta.remove();
      } catch {}
    }
    if (btn) {
      const prev = btn.textContent;
      btn.textContent = ok ? 'Copied ✓' : 'Copy failed';
      setTimeout(() => { btn.textContent = prev; }, 1200);
    }
    if (label) {
      lastNotice = ok ? `Copied ${label} (${text.length} chars)` : `Failed to copy ${label}`;
      render();
    }
    return ok;
  }

  function collectInfraLines() {
    const lines = [];
    const verLine = [
      buildTime ? `version: ${buildTime}` : '',
      `sha: ${codeFingerprint}${expectedFingerprint && codeFingerprint !== expectedFingerprint ? ` (STALE! expected ${expectedFingerprint})` : ''}`,
      buildCommit ? `commit: ${buildCommit}` : '',
      upstreamFingerprint && upstreamFingerprint !== expectedFingerprint ? `deploying: ${upstreamFingerprint}` : '',
    ].filter(Boolean).join(' · ');
    lines.push(`url: ${location.href}`);
    lines.push(`build: ${verLine}`);
    lines.push(`env: online=${navigator.onLine} · vis=${document.visibilityState} · viewport=${window.innerWidth}x${window.innerHeight}`);
    lines.push(`ua: ${navigator.userAgent}`);

    // SSR & DOM state
    const heroEl = document.getElementById('entityHero');
    const propsEl = document.getElementById('propertiesSlot');
    const seriesEl = document.getElementById('seriesSlot');
    const trackEl = document.getElementById('backendDetailsContainer');
    lines.push(`dom: hasEntity=${document.documentElement.getAttribute('data-has-entity') || '0'} · ssrHeroQid=${heroEl?.getAttribute('data-qid') || '-'} · currentEntity=${window.currentEntity?.id || '-'} · pendingQid=${window._pendingEntityQid || '-'}`);
    lines.push(`slots-dom: tracking=${trackEl ? trackEl.innerHTML.length + 'B' : 'missing'} · props=${propsEl ? propsEl.innerHTML.length + 'B' : 'missing'} · series=${seriesEl ? seriesEl.innerHTML.length + 'B' : 'missing'}`);

    // Auth & Pipe (redacted — never includes token values)
    let hasLogin = false, tvdbKeySet = false, tvdbDisabled = false;
    try {
      hasLogin = localStorage.getItem('ueue.hasLogin') === '1';
      tvdbKeySet = Boolean((localStorage.getItem('ueue.tvdbKey') || '').trim());
      tvdbDisabled = localStorage.getItem('ueue.tvdbDisabled') === '1';
    } catch {}
    const login = window.currentLogin;
    const expMin = login?.expiresAt ? Math.round((login.expiresAt - Date.now()) / 60000) : null;
    const pipeMode = window.yew?.wisp?.getGitTransportMode?.() || 'cors';
    const wispUrl = window.yew?.wisp?.getWispUrl?.() || '-';
    lines.push(`auth: hasLogin=${hasLogin} · loaded=${Boolean(login?.token)} · type=${login?.authType || '-'} · user=${login?.user?.login || '-'} · storage=${login?.storage || '-'} · expIn=${expMin != null ? expMin + 'm' : 'n/a'} · hasRefresh=${Boolean(login?.refreshToken)}${window._lastLoginError ? ` · ERR=${window._lastLoginError}` : ''}`);
    lines.push(`pipe: mode=${pipeMode} · wisp=${wispUrl} · tvdb=${tvdbKeySet ? (tvdbDisabled ? 'disabled' : 'on') : 'none'}`);

    // Backend & Repos
    const wInfo = window.yew?.repoClient?.getWorkerInfo?.();
    if (wInfo) {
      lines.push(`worker: ${wInfo.mode}${wInfo.active ? ` · v=${wInfo.ver}${wInfo.isShare ? ' (share)' : ''} · tabs=${wInfo.tabCount} · rev=${wInfo.rev}` : ''}${wInfo.error ? ` · note=${wInfo.error}` : ''}`);
    }
    const mediaCount = Object.keys(window.backendData?.media || {}).length;
    const queueCount = (window.backendData?.meta?.queues || []).length;
    lines.push(`backend: state=${window._backendLoadState || '-'} · media=${mediaCount} · queues=${queueCount}${window._lastBackendLoadError ? ` · ERR=${window._lastBackendLoadError}` : ''}`);
    const mounted = window.gitSync?.getMountedRepos?.() || [];
    const statuses = window.gitSync?.getRepoStatuses?.() || {};
    if (mounted.length) {
      for (const r of mounted) {
        const st = statuses[r.slug];
        lines.push(`repo[${r.slug}]: mode=${r.mode || 'rw'} · state=${st?.state || '-'} · msg=${st?.message || '-'}${st?.error ? ` · ERR=${st.error}` : ''}`);
      }
    } else {
      lines.push(`repos: (none mounted)`);
    }
    if (locksSnapshot) {
      lines.push(`locks: held=[${(locksSnapshot.held || []).join(', ')}] · pending=[${(locksSnapshot.pending || []).join(', ')}]${locksSnapshot.error ? ` · ERR=${locksSnapshot.error}` : ''}`);
    }
    const flight = window.yew?.repoClient?.getInFlight?.();
    if (flight) {
      lines.push(`in-flight: rpc=[${flight.rpcs.join(', ')}] · wisp=[${flight.wisp.join(', ')}]`);
    }
    const swCtrl = typeof navigator !== 'undefined' && navigator.serviceWorker?.controller;
    lines.push(`cover-sw: ${swCtrl ? `active (${swCtrl.state})` : ('serviceWorker' in navigator ? 'uncontrolled/registering' : 'unsupported')}`);
    const hid = window._homeImgDiag;
    if (hid && hid.total > 0) {
      const errs = hid.events.filter(e => e.ev === 'error' || e.ev === 'complete-err');
      const late = hid.events.filter(e => e.ev === 'load').sort((a, b) => b.t - a.t);
      const completeOk = hid.events.filter(e => e.ev === 'complete-ok').length;
      const hostCounts = {};
      for (const e of hid.events) {
        if (e.ev === 'load' || e.ev === 'complete-ok') {
          hostCounts[e.curHost] = (hostCounts[e.curHost] || 0) + 1;
        }
      }
      const hostStr = Object.entries(hostCounts).map(([h, n]) => `${h}=${n}`).join(',');
      const errStr = errs.length ? ` · errs=[${errs.map(e => `${e.qid}@${e.host}->${e.curHost}(+${e.t}ms)`).join(', ')}]` : '';
      const lateStr = late.length ? ` · loads=[${late.map(e => `${e.qid}@${e.curHost}(+${e.t}ms,${e.loading || 'default'}${e.xfer >= 0 ? `,${e.xfer}B` : ''})`).join(', ')}]` : '';
      lines.push(`home-imgs: total=${hid.total} · loaded=${hid.loaded}(pre=${completeOk}) · errored=${hid.errored} · hosts=[${hostStr}]${errStr}${lateStr}`);
    }
    if (cacheStats) {
      const rfs = cacheStats.repoFs;
      const rfsStr = rfs ? ` · repoFS=${rfs.count} keys (superblock=${formatBytes(rfs.sbBytes)}, stores=[${(rfs.stores || []).join(',')}])` : '';
      const estStr = cacheStats.storageEst ? ` · originStorage=${formatBytes(cacheStats.storageEst.usage)}/${formatBytes(cacheStats.storageEst.quota)} (persisted=${cacheStats.storageEst.persisted})` : '';
      lines.push(`caches: wikidataCache=${cacheStats.wd.count}(${formatBytes(cacheStats.wd.bytes)}) · yewSwrCache=${cacheStats.swr.count}(${formatBytes(cacheStats.swr.bytes)})${rfsStr}${estStr}`);
    }
    return lines;
  }

  function buildArtDiagnosticReport() {
    const out = [];
    out.push('=== UEUE ART DIAGNOSTICS ===');
    out.push(`url: ${location.href}`);
    const verLine = [
      buildTime ? `version: ${buildTime}` : '',
      `sha: ${codeFingerprint}`,
      buildCommit ? `commit: ${buildCommit}` : '',
    ].filter(Boolean).join(' · ');
    out.push(`build: ${verLine || 'unknown'}`);
    const swCtrl = typeof navigator !== 'undefined' && navigator.serviceWorker?.controller;
    out.push(`cover-sw: ${swCtrl ? `active (${swCtrl.state})` : ('serviceWorker' in navigator ? 'uncontrolled/registering' : 'unsupported')}`);

    // Entity hero poster (if on an entity page)
    const heroImg = document.querySelector('img.entity-hero-poster');
    const heroNoArt = document.querySelector('.entity-hero-no-art');
    if (heroImg || heroNoArt) {
      if (heroImg) {
        const src = heroImg.currentSrc || heroImg.src || '';
        const perf = (performance.getEntriesByName?.(src) || []).at(-1);
        const xfer = perf && typeof perf.transferSize === 'number' ? `${perf.transferSize}B` : '?';
        out.push(`entity-hero: ok=${heroImg.complete && heroImg.naturalWidth > 0} · ${heroImg.naturalWidth}x${heroImg.naturalHeight} · xfer=${xfer} · src=${src}`);
      } else {
        out.push('entity-hero: (no art)');
      }
      const coverSlot = slots.get('coverArt');
      if (coverSlot) {
        out.push(`coverArt-slot: ${[coverSlot.status, coverSlot.source, typeof coverSlot.durationMs === 'number' ? `${coverSlot.durationMs}ms` : '', coverSlot.detail].filter(Boolean).join(' · ')}`);
      }
    }

    // Live scan of ALL .home-card[data-qid] in DOM (including Load Next 50!)
    const cards = Array.from(document.querySelectorAll('.home-card[data-qid]'));
    if (cards.length) {
      const hosts = {};
      const noImgCards = [];
      const brokenCards = [];
      const pendingCards = [];
      let okCount = 0;
      for (const card of cards) {
        const qid = card.getAttribute('data-qid') || '?';
        const title = card.querySelector('.home-card-title')?.textContent?.trim() || '';
        const img = card.querySelector('.home-card-poster img');
        if (!img) {
          noImgCards.push(`${qid} (${title})`);
          continue;
        }
        const cur = img.currentSrc || img.src || '';
        const host = (() => { try { return new URL(cur).host; } catch { return '?'; } })();
        if (img.complete) {
          if (img.naturalWidth > 0) {
            okCount++;
            hosts[host] = (hosts[host] || 0) + 1;
          } else {
            brokenCards.push(`${qid} (${title}) -> ${cur}`);
          }
        } else {
          pendingCards.push(`${qid} (${title}) -> ${host}`);
        }
      }
      const hostStr = Object.entries(hosts).map(([h, n]) => `${h}=${n}`).join(', ');
      out.push(`home-cards: total=${cards.length} · ok=${okCount} · noImg=${noImgCards.length} · broken=${brokenCards.length} · pending=${pendingCards.length}`);
      out.push(`hosts: ${hostStr || '(none)'}`);
      if (noImgCards.length) out.push(`no-img (${noImgCards.length}):\n  ${noImgCards.join('\n  ')}`);
      if (brokenCards.length) out.push(`broken (${brokenCards.length}):\n  ${brokenCards.join('\n  ')}`);
      if (pendingCards.length) out.push(`pending (${pendingCards.length}):\n  ${pendingCards.join('\n  ')}`);
    }

    const deadRep = window.__ueueReportedDeadImgs ? Array.from(window.__ueueReportedDeadImgs) : [];
    const deadQ = Array.isArray(window.__ueueDeadImgs) ? window.__ueueDeadImgs : [];
    if (deadRep.length || deadQ.length) {
      out.push(`dead-reported (${deadRep.length + deadQ.length}):\n  ${[...deadRep, ...deadQ].join('\n  ')}`);
    }
    const hid = window._homeImgDiag;
    if (hid && hid.events?.length) {
      const late = hid.events.filter(e => e.ev === 'load').sort((a, b) => b.t - a.t);
      const errs = hid.events.filter(e => e.ev === 'error' || e.ev === 'complete-err');
      if (errs.length) out.push(`init-errors (${errs.length}): ${errs.map(e => `${e.qid}@${e.host}->${e.curHost}(+${e.t}ms)`).join(', ')}`);
      if (late.length) out.push(`init-loads (${late.length}): ${late.map(e => `${e.qid}@${e.curHost}(+${e.t}ms,${e.xfer >= 0 ? `${e.xfer}B` : '?'})`).join(', ')}`);
    }
    return out.join('\n');
  }

  async function buildFullDiagnosticReport() {
    await refreshLocksSnapshot();
    const infra = collectInfraLines();
    const navEntry = performance.getEntriesByType?.('navigation')?.[0];
    const ttfbMs = navEntry ? Math.round(navEntry.responseStart) : null;
    const bootMarks = Array.isArray(window.__ueueMarks) ? window.__ueueMarks : [];
    const bootLine = [
      ttfbMs != null ? `ttfb=${ttfbMs}ms` : '',
      ...bootMarks.map(([k, ms, d]) => `${k}=${ms}ms${d ? `(${d})` : ''}`),
    ].filter(Boolean).join(' -> ');
    const slotLines = Array.from(slots.entries()).map(([name, s]) => {
      const info = [s.status, s.source, s.endpoints, typeof s.durationMs === 'number' ? `${s.durationMs}ms` : '', s.detail]
        .filter(Boolean).join(' · ');
      return `  ${name}: ${info}`;
    });
    const healthLines = (sparql?.getHealth?.() || []).map(h => {
      const state = h.coolingMs > 0
        ? `COOLING (${Math.ceil(h.coolingMs / 1000)}s) — ${h.last?.error || ''}`
        : h.last ? (h.last.ok ? `OK (${h.last.durationMs}ms)` : `ERR (${h.last.error})`) : 'idle';
      return `  ${h.id}: ${state}`;
    });
    const errLines = errorsLog.map(e => `  [${e.ts}] (${e.kind}) ${e.message}${e.stack ? ` :: ${e.stack}` : ''}`);
    const opLines = opsLog.map(o => `  [${o.ts}] ${o.line}`);
    const gitText = (document.getElementById('gitLogContent')?.textContent || '').trim();
    const sections = [
      '=== UEUE DIAGNOSTICS ===',
      ...infra,
      '',
      `=== BOOT TIMELINE ===`,
      bootLine || '(none)',
      '',
      `=== PAGE SLOTS ===`,
      ...(slotLines.length ? slotLines : ['  (none)']),
      '',
      `=== SPARQL ENDPOINTS ===`,
      ...(healthLines.length ? healthLines : ['  (none)']),
      '',
      `=== JS ERRORS / REJECTIONS (${errLines.length}) ===`,
      ...(errLines.length ? errLines : ['  (none)']),
      '',
      `=== OPERATIONS LOG (${opLines.length}) ===`,
      ...(opLines.length ? opLines : ['  (none)']),
      '',
      `=== GIT OPERATIONS LOG ===`,
      gitText || '(empty)',
    ];
    return sections.join('\n');
  }

  async function refreshCacheStats() {
    const [wd, swr, repoFs] = await Promise.all([
      inspectObjectStore('wikidataCache', 'cache'),
      inspectObjectStore('yewSwrCache', 'entries'),
      inspectObjectStore('repoFS', 'repoFS_lock'),
    ]);
    // LightningFS stores entries in objectStore named "repoFS" (or first store in DB)
    const repoStore = await new Promise((resolve) => {
      if (typeof indexedDB === 'undefined') return resolve({ dbName: 'repoFS', count: 0, bytes: 0, stores: [] });
      const req = indexedDB.open('repoFS');
      req.onerror = () => resolve({ dbName: 'repoFS', count: 0, bytes: 0, stores: [], err: true });
      req.onsuccess = () => {
        const db = req.result;
        const names = Array.from(db.objectStoreNames || []);
        if (!names.length) { db.close(); return resolve({ dbName: 'repoFS', count: 0, bytes: 0, stores: [] }); }
        const storeName = names[0];
        const tx = db.transaction(storeName, 'readonly');
        const st = tx.objectStore(storeName);
        const cntReq = st.count();
        const sbReq = st.get('!root');
        let count = 0, sbBytes = 0;
        cntReq.onsuccess = () => { count = cntReq.result || 0; };
        sbReq.onsuccess = () => {
          const v = sbReq.result;
          if (typeof v === 'string') sbBytes = v.length;
          else if (v) { try { sbBytes = JSON.stringify(v).length; } catch {} }
        };
        tx.oncomplete = () => { db.close(); resolve({ dbName: 'repoFS', count, sbBytes, stores: names }); };
        tx.onerror = () => { db.close(); resolve({ dbName: 'repoFS', count, sbBytes, stores: names, err: true }); };
      };
    });
    let storageEst = null;
    try {
      if (navigator.storage?.estimate) {
        const est = await navigator.storage.estimate();
        const persisted = await navigator.storage.persisted?.().catch(() => null);
        storageEst = { usage: est.usage || 0, quota: est.quota || 0, persisted };
      }
    } catch {}
    cacheStats = { wd, swr, repoFs: repoStore, storageEst };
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
    const d = new Date();
    const p = (n, w = 2) => String(n).padStart(w, '0');
    return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}`;
  }

  function relMs() {
    try { return `+${Math.round(performance.now())}ms`; } catch { return ''; }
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
    if (open) { refreshCacheStats(); refreshLocksSnapshot().then(render); }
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

  function ensureGitLogCopyButton() {
    const gitLog = document.getElementById('gitLog');
    const sum = gitLog?.querySelector('summary');
    if (!sum || sum.querySelector('[data-act="copy-git-log"]')) return;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.setAttribute('data-act', 'copy-git-log');
    btn.textContent = 'Copy';
    btn.style.cssText = 'margin-left:8px;font-size:11px;padding:1px 6px;';
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const txt = (document.getElementById('gitLogContent')?.textContent || '').trim() || '(empty)';
      copyText(txt, btn);
    });
    sum.appendChild(btn);
  }

  function mount() {
    const footer = document.querySelector('footer.git-info') || document.body;
    footer.querySelector('.ssr-freshness-note')?.remove();
    // On dedicated settings.html, only mount the subtle version colophon (settings & git log live in the page cards).
    // On entity/list pages, mount the colophon first and the collapsed `debug` drawer cleanly beneath it.
    if (!colophonEl.parentNode) footer.append(colophonEl);
    ensureGitLogCopyButton();
    const showDrawer = !isSettingsPage;
    if (showDrawer && !container.parentNode) {
      footer.append(container);
      const gitLog = document.getElementById('gitLog');
      if (gitLog && gitLog.parentNode !== hudExtra) hudExtra.append(gitLog);
    }
    render();
    computeCodeFingerprint();
    restoreSavedDiagDir();
    if (showDrawer && open) { refreshCacheStats(); refreshLocksSnapshot().then(render); }
  }

  let verifiedReposCheck = null; // { ok, verified, blockers, checkedAt }

  function render() {
    syncContainerChrome();
    const ver = window.yew?.getConfig?.().versions?.hierarchy || 'v2';
    const wInfo = window.yew?.repoClient?.getWorkerInfo?.();
    const isWorkerStale = Boolean(expectedFingerprint && wInfo?.active && wInfo.ver && wInfo.ver !== 'dev' && wInfo.ver !== expectedFingerprint);
    const isStale = Boolean((expectedFingerprint && codeFingerprint.length === 8 && codeFingerprint !== expectedFingerprint) || isWorkerStale);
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
    const staleMsg = isWorkerStale && !(expectedFingerprint && codeFingerprint.length === 8 && codeFingerprint !== expectedFingerprint)
      ? `worker stale: ${wInfo.ver} → ${expectedFingerprint}`
      : `stale! expected ${expectedFingerprint}`;
    const staleWarn = isStale
      ? ` <span style="color:var(--git-sync-status-warning-color);font-weight:500;">(${staleMsg})</span> <button type="button" data-act="reload-assets">↻ Reload</button>`
      : '';
    const deployLine = isDeploying
      ? `<div style="margin-top:0.35rem;color:var(--accent);">deploying ${upstreamFingerprint}…</div>`
      : '';
    const staleLine = isStale
      ? `<div style="margin-top:0.35rem;"><span style="color:var(--git-sync-status-warning-color);font-weight:500;">(${staleMsg})</span> <button type="button" data-act="reload-assets">↻ Reload</button></div>`
      : '';
    const copyIcon = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="vertical-align:-2px;"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>';
    const diagIcon = '<span style="font-size:12px;line-height:1;">?</span>';
    const diagToggleHtml = !isSettingsPage
      ? `<span style="margin:0 4px;">//</span><button type="button" class="btn-ghost" data-act="toggle-debug" title="${open ? 'Hide diagnostics' : 'Show diagnostics'}" aria-label="Toggle diagnostics" style="padding:1px 4px;${open ? 'color:var(--accent);' : ''}">${diagIcon}</button>`
      : '';
    const supportsDirPicker = typeof window !== 'undefined' && typeof window.showDirectoryPicker === 'function';
    const localDiagLabel = diagDirHandle
      ? `Save to ${diagDirName}/`
      : diagDirPendingHandle
        ? `Re-grant ${diagDirName}/`
        : 'Save Diag to Folder';
    const localDiagBtn = supportsDirPicker
      ? `<button type="button" data-act="save-diag-dir" title="Write timestamped URL diagnostics directly to a local folder (readable from Termux without copy-paste)">📁 ${localDiagLabel}</button>`
      : '';
    const autoDiagToggle = supportsDirPicker
      ? `<label style="cursor:pointer;" title="Automatically write diagnostics to the linked local folder as events arrive"><input type="checkbox" data-act="auto-diag-dir" ${autoDiagDir ? 'checked' : ''}> Auto-save diag</label>`
      : '';
    summaryEl.innerHTML = `<span class="small-id" style="letter-spacing:0.06em;">debug</span>${staleWarn} <button type="button" data-act="copy-all-diag" style="margin-left:8px;font-weight:500;">Copy ALL Diagnostics</button> ${localDiagBtn} <button type="button" data-act="copy-art-diag" style="margin-left:4px;">Copy Art</button>`;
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
        <button type="button" data-act="copy-all-diag" style="font-weight:600;border-color:var(--accent);color:var(--accent);">📋 Copy ALL Diagnostics</button>
        ${localDiagBtn}
        ${autoDiagToggle}
        <button type="button" data-act="copy-art-diag" title="Copy cover art & image loading diagnostics only">🎨 Copy Art</button>
        <button type="button" data-act="refresh-diag" title="Refresh caches & cross-tab locks snapshot">↻ Refresh</button>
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

    const escHtml = (s) => String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const infraLines = collectInfraLines();
    const artReportText = buildArtDiagnosticReport();
    const errPreText = errorsLog.map(e => `[${e.ts}] (${e.kind}) ${e.message}${e.stack ? `\n  ${e.stack}` : ''}`).join('\n');

    hudTop.innerHTML = `
      ${toolsBar}
      ${lastNotice ? `<div style="margin-top:6px;color:#0a0;">${escHtml(lastNotice)}</div>` : ''}
      <div style="margin-top:8px;">
        <strong>Art / Covers</strong>
        <button type="button" data-act="copy-art-diag" style="margin-left:6px;font-size:11px;padding:1px 6px;">Copy Art</button>
        <pre style="max-height:160px;overflow:auto;margin:4px 0 0;white-space:pre-wrap;font-size:11px;opacity:0.9;">${escHtml(artReportText)}</pre>
      </div>
      <div style="margin-top:8px;">
        <strong>System / Auth / Pipe / Repos / Locks</strong>
        <button type="button" data-act="copy-sec" data-sec="infra" style="margin-left:6px;font-size:11px;padding:1px 6px;">Copy</button>
        <pre style="max-height:160px;overflow:auto;margin:4px 0 0;white-space:pre-wrap;font-size:11px;opacity:0.9;">${escHtml(infraLines.join('\n'))}</pre>
      </div>
      ${cacheSection}
      <div style="margin-top:8px;">
        <strong>Config:</strong> hierarchy=${ver} · online=${navigator.onLine}
      </div>
      ${bootLine ? `<div style="margin-top:6px;"><strong>Boot Timeline:</strong> <button type="button" data-act="copy-sec" data-sec="boot" style="margin-left:4px;font-size:11px;padding:1px 6px;">Copy</button><br><span class="small-id">${escHtml(bootLine)}</span></div>` : ''}
      <div style="margin-top:6px;">
        <strong>Page Slots:</strong> <button type="button" data-act="copy-sec" data-sec="slots" style="margin-left:4px;font-size:11px;padding:1px 6px;">Copy</button>
        <table style="width:100%;border-collapse:collapse;margin-top:2px;">${slotRows}</table>
      </div>
      <div style="margin-top:6px;">
        <strong>SPARQL Endpoints:</strong> <button type="button" data-act="copy-sec" data-sec="sparql" style="margin-left:4px;font-size:11px;padding:1px 6px;">Copy</button>
        <table style="width:100%;border-collapse:collapse;margin-top:2px;">${healthRows}</table>
      </div>
      <details data-act="errlog" style="margin-top:6px;" ${errorsLog.length ? 'open' : ''}>
        <summary><strong style="${errorsLog.length ? 'color:var(--error-color, #e06c75);' : ''}">JS Errors / Rejections (${errorsLog.length})</strong> <button type="button" data-act="copy-sec" data-sec="errors" style="margin-left:4px;font-size:11px;padding:1px 6px;">Copy</button> <button type="button" data-act="clear-errors" style="font-size:11px;padding:1px 6px;">Clear</button></summary>
        <pre style="max-height:150px;overflow:auto;margin:4px 0 0;white-space:pre-wrap;font-size:11px;color:var(--error-color, #e06c75);">${escHtml(errPreText || '(no JS errors captured)')}</pre>
      </details>
      <details data-act="wdlog" style="margin-top:6px;" ${wdLogOpen ? 'open' : ''}>
        <summary><strong>Operations Log (${opsLog.length})</strong> <button type="button" data-act="copy-sec" data-sec="ops" style="margin-left:4px;font-size:11px;padding:1px 6px;">Copy</button> <button type="button" data-act="clear-log" style="font-size:11px;padding:1px 6px;">Clear</button></summary>
        <pre style="max-height:180px;overflow:auto;margin:4px 0 0;white-space:pre-wrap;font-size:11px;">${escHtml(opsLog.map(o => `[${o.ts}] ${o.line}`).join('\n') || '(no ops yet)')}</pre>
      </details>
    `;
    ensureGitLogCopyButton();
    bindEvents();
  }

  function bindEvents() {
    container.querySelectorAll('[data-act="copy-all-diag"]').forEach(btn => btn.addEventListener('click', async (e) => {
      e.preventDefault();
      e.stopPropagation();
      const report = await buildFullDiagnosticReport();
      await copyText(report, btn, 'ALL diagnostics');
    }));
    container.querySelectorAll('[data-act="copy-art-diag"]').forEach(btn => btn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const report = buildArtDiagnosticReport();
      copyText(report, btn, 'Art diagnostics');
    }));
    container.querySelector('[data-act="refresh-diag"]')?.addEventListener('click', async () => {
      await Promise.all([refreshCacheStats(), refreshLocksSnapshot()]);
      render();
    });
    container.querySelectorAll('[data-act="copy-sec"]').forEach(btn => btn.addEventListener('click', async (e) => {
      e.preventDefault();
      e.stopPropagation();
      const sec = btn.getAttribute('data-sec');
      let txt = '';
      if (sec === 'infra') {
        await refreshLocksSnapshot();
        txt = collectInfraLines().join('\n');
      } else if (sec === 'boot') {
        const navEntry = performance.getEntriesByType?.('navigation')?.[0];
        const ttfbMs = navEntry ? Math.round(navEntry.responseStart) : null;
        const bootMarks = Array.isArray(window.__ueueMarks) ? window.__ueueMarks : [];
        txt = [ttfbMs != null ? `ttfb=${ttfbMs}ms` : '', ...bootMarks.map(([k, ms, d]) => `${k}=${ms}ms${d ? `(${d})` : ''}`)].filter(Boolean).join(' -> ');
      } else if (sec === 'slots') {
        txt = Array.from(slots.entries()).map(([n, s]) => `${n}: ${[s.status, s.source, s.endpoints, typeof s.durationMs === 'number' ? `${s.durationMs}ms` : '', s.detail].filter(Boolean).join(' · ')}`).join('\n') || '(none)';
      } else if (sec === 'sparql') {
        txt = (sparql?.getHealth?.() || []).map(h => `${h.id}: ${h.coolingMs > 0 ? `COOLING (${Math.ceil(h.coolingMs / 1000)}s)` : h.last ? (h.last.ok ? `OK (${h.last.durationMs}ms)` : `ERR (${h.last.error})`) : 'idle'}`).join('\n') || '(none)';
      } else if (sec === 'errors') {
        txt = errorsLog.map(er => `[${er.ts}] (${er.kind}) ${er.message}${er.stack ? ` :: ${er.stack}` : ''}`).join('\n') || '(none)';
      } else if (sec === 'ops') {
        txt = opsLog.map(o => `[${o.ts}] ${o.line}`).join('\n') || '(none)';
      }
      await copyText(txt, btn);
    }));
    container.querySelector('[data-act="clear-errors"]')?.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      errorsLog.length = 0;
      render();
    });
    container.querySelector('[data-act="wdlog"]')?.addEventListener('toggle', (e) => {
      wdLogOpen = e.target.open;
      writeBool(WDLOG_KEY, wdLogOpen);
    });
    container.querySelector('[data-act="clear-log"]')?.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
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
    container.querySelectorAll('[data-act="save-diag-dir"]').forEach((btn) => {
      btn.addEventListener('click', async (e) => {
        e.preventDefault();
        e.stopPropagation();
        try {
          const ok = await pickOrRegrantDiagDir();
          if (!ok) { render(); return; }
          await flushDiagToFolder({ manual: true });
        } catch (err) {
          if (err?.name === 'AbortError') return;
          diagDirHandle = null;
          diagDirPendingHandle = null;
          diagDirName = '';
          lastNotice = `Save to folder failed: ${err?.message || err}`;
        }
        render();
      });
    });
    container.querySelector('[data-act="auto-diag-dir"]')?.addEventListener('change', async (e) => {
      autoDiagDir = e.target.checked;
      writeBool(AUTO_DIAG_DIR_KEY, autoDiagDir);
      if (autoDiagDir) {
        try {
          if (!diagDirHandle) await pickOrRegrantDiagDir();
          if (diagDirHandle) {
            await flushDiagToFolder({ manual: true });
          } else {
            lastNotice = 'Auto-save diag enabled (pick a folder to start writing)';
          }
        } catch (err) {
          if (err?.name !== 'AbortError') {
            lastNotice = `Auto-save folder failed: ${err?.message || err}`;
          }
        }
      } else {
        disarmRegrantTap();
        syncDiagLedState();
        lastNotice = 'Auto-save diag disabled (manual Save button still works)';
      }
      syncDiagLedState();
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
          '/cover-sw.js',
          ...scriptSrcs.map(u => u.startsWith('/') ? u : '/' + u),
          ...yewFiles.map(u => u.startsWith('/') ? u : '/' + u),
          ...lastCanonicalFiles.map(u => u.startsWith('/') ? u : '/' + u),
        ]));
        await Promise.all(targets.map(u => fetch(u, { cache: 'reload' }).catch(() => {})));
        if (typeof navigator !== 'undefined' && navigator.serviceWorker?.getRegistrations) {
          const regs = await navigator.serviceWorker.getRegistrations();
          await Promise.all(regs.map(async (reg) => {
            await reg.update().catch(() => {});
            if (reg.waiting) reg.waiting.postMessage({ type: 'SKIP_WAITING' });
          }));
        }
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
      triggerAutoDiagWrite();
    },
    logOp(line, customTs = null) {
      opsLog.push({ ts: customTs || `${tsNow()} ${relMs()}`.trim(), line });
      if (opsLog.length > 200) opsLog.shift();
      render();
      triggerAutoDiagWrite();
    },
    recordError,
    isInlineDebugEnabled() {
      return inlineDebug;
    },
    render,
  };
}
