// site/js/yew/repo-client.js
// Single tab-side RPC client for repo-core.js.
// Transport:
//   1. SharedWorker (repo-worker.js) on Chrome / Firefox / Edge (default, single thread across all tabs).
//   2. Direct in-tab host of the EXACT same repo-core.js ONLY if SharedWorker is absent (e.g. iOS Safari).
// Zero parallel git/data implementations anywhere.

let worker = null;
let port = null;
let localCore = null;
let transportMode = 'uninitialized'; // 'shared-worker' | 'in-tab-core'
let ready = false;
let initError = null;
let nextReqId = 1;
const pending = new Map();       // id -> { resolve, reject, method, startedAt }
const workerWispFlight = new Map(); // reqId -> { method, target, startedAt }

let lastKnownRev = 0;
let lastTabCount = 0;
let workerVerTag = '';
let cachedState = null;
let cachedMountedRepos = [];
let cachedRepoStatuses = {};
let cachedDag = { repos: [], edges: [], cycles: [] };

function readUrlReadOnlyShare() {
  if (typeof location === 'undefined') return null;
  try {
    const sp = new URLSearchParams(location.search || '');
    const hp = new URLSearchParams((location.hash || '').replace(/^#/, ''));
    const pat = (hp.get('pat') || hp.get('token') || '').trim();
    const rawRepos = (sp.get('repos') || sp.get('repo') || '').trim();
    const shareRepos = rawRepos
      ? Array.from(new Set(rawRepos.split(',').map((raw) => {
          const s = String(raw || '').trim().replace(/\/+$/, '').replace(/\.git$/i, '');
          if (!s) return '';
          if (/^https?:\/\//i.test(s)) return s;
          if (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(s)) return `https://github.com/${s}`;
          return '';
        }).filter(Boolean)))
      : [];
    if (!pat && shareRepos.length === 0) return null;
    return {
      token: pat,
      authType: 'pat',
      storage: 'url',
      readOnlyShare: true,
      repo: shareRepos[0] || '',
      shareRepos,
    };
  } catch {
    return null;
  }
}

function readTabConfigSnapshot() {
  let gitTransport = 'cors';
  let wispUrl = '';
  let mountedReposCache = null;
  let localImports = null;
  let loginFallback = null;
  try {
    const urlShare = readUrlReadOnlyShare();
    wispUrl = (localStorage.getItem('ueue.wispUrl') || '').trim();
    if (urlShare) {
      loginFallback = urlShare;
      gitTransport = localStorage.getItem('ueue.gitTransport') === 'cors' ? 'cors' : 'wisp';
      return { gitTransport, wispUrl, mountedReposCache: null, localImports: null, loginFallback };
    }
    gitTransport = localStorage.getItem('ueue.gitTransport') === 'wisp' ? 'wisp' : 'cors';
    const mr = localStorage.getItem('ueue.mountedRepos');
    if (mr) mountedReposCache = JSON.parse(mr);
    const li = localStorage.getItem('ueue.imports') || localStorage.getItem('ueue.localImports');
    if (li) localImports = JSON.parse(li);
    if (!Array.isArray(localImports) || localImports.length === 0) {
      const cachedCfg = window.yew?.settingsSync?.getCachedAccountConfig?.();
      if (Array.isArray(cachedCfg?.imports) && cachedCfg.imports.length > 0) {
        localImports = cachedCfg.imports;
      }
    }
    const lsLogin = localStorage.getItem('login_info') || sessionStorage.getItem('login_info');
    if (lsLogin) loginFallback = JSON.parse(lsLogin);
  } catch {}
  return { gitTransport, wispUrl, mountedReposCache, localImports, loginFallback };
}

function getPageBuildTag() {
  try {
    const el = document.querySelector('link[href*="js/yew/bridge.js?v="], script[src*="js/yew/bridge.js?v="], script[src*="js/main.js?v="]');
    const raw = el?.getAttribute('href') || el?.getAttribute('src') || '';
    const m = raw.match(/[?&]v=([A-Za-z0-9_-]+)/);
    if (m && m[1]) return m[1];
  } catch {}
  try {
    const m = (new URL(import.meta.url).search || '').match(/[?&]v=([A-Za-z0-9_-]+)/);
    if (m && m[1]) return m[1];
  } catch {}
  return '';
}

function getWorkerScriptUrl(isShare = false) {
  const tag = getPageBuildTag();
  const params = [];
  if (tag) params.push(`v=${tag}`);
  if (isShare) params.push('share=1');
  return params.length ? `/js/yew/repo-worker.js?${params.join('&')}` : '/js/yew/repo-worker.js';
}

function loadClassicScript(src) {
  return new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = src;
    s.onload = () => resolve();
    s.onerror = () => reject(new Error(`Failed to load ${src}`));
    document.head.appendChild(s);
  });
}

function rpc(method, payload = {}) {
  if (localCore) {
    return localCore.handleCommand(method, payload);
  }
  if (!port) return Promise.reject(new Error('Repo coordinator not connected'));
  return new Promise((resolve, reject) => {
    const id = nextReqId++;
    pending.set(id, { resolve, reject, method, startedAt: Date.now() });
    port.postMessage({ id, method, payload });
  });
}

function renderDivergedBanner() {
  if (typeof document === 'undefined') return;
  const header = document.querySelector('header.site-header');
  if (!header) return;
  let branchIndicator = document.getElementById('branchIndicator');
  if (!branchIndicator) {
    branchIndicator = document.createElement('span');
    branchIndicator.id = 'branchIndicator';
    header.appendChild(branchIndicator);
  }
  const esc = (s) => String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const warnings = [];
  for (const [slug, st] of Object.entries(cachedRepoStatuses || {})) {
    if (!st || st.state !== 'diverged' || !st.branch) continue;
    const repoDesc = (cachedMountedRepos || []).find(r => r.slug === slug);
    const label = repoDesc?.label || repoDesc?.repo || slug;
    const base = st.primary || 'mistress';
    let linkHtml = '';
    if (st.prUrl) {
      linkHtml = ` - <a href="${esc(st.prUrl)}" target="_blank" rel="noopener" class="branch-warning-link">Resolve Conflicts</a>`;
    } else if (st.prError) {
      linkHtml = ` - PR error: ${esc(st.prError)}`;
    }
    warnings.push(`[WARNING ${esc(label)}: diverged branch ${esc(st.branch)} (base: ${esc(base)})${linkHtml}]`);
  }
  if (warnings.length === 0) {
    branchIndicator.textContent = '';
    branchIndicator.className = '';
  } else {
    branchIndicator.innerHTML = ' ' + warnings.join(' ');
  }

  const failedStatuses = Object.values(cachedRepoStatuses || {}).filter(st => st?.syncFailed || st?.state === 'error');
  const anyAuthFailed = failedStatuses.some(st => /\b401\b|Unauthorized|client_secret/i.test(st?.error || st?.message || ''));
  const anySyncFailed = failedStatuses.some(st => st?.syncFailed);
  let failEl = document.getElementById('syncFailureIndicator');
  if (anyAuthFailed || anySyncFailed) {
    if (!failEl) {
      failEl = document.createElement('span');
      failEl.id = 'syncFailureIndicator';
      failEl.className = 'sync-failure-indicator';
      header.appendChild(failEl);
    }
    if (anyAuthFailed) {
      failEl.innerHTML = ' AUTH EXPIRED (401) · <a href="/settings.html" style="color:inherit;text-decoration:underline;">Sign in again</a>';
    } else {
      failEl.textContent = ' SYNC FAILED! LOCAL ONLY!';
    }
  } else if (failEl) {
    failEl.remove();
  }
}

function handleWorkerMessage(msg) {
  if (!msg || typeof msg !== 'object') return;
  if (msg.id != null && pending.has(msg.id)) {
    const p = pending.get(msg.id);
    pending.delete(msg.id);
    if (msg.ok) p.resolve(msg.data);
    else p.reject(new Error(msg.error || 'Worker RPC failed'));
    return;
  }

  if (msg.type === 'wisp-flight') {
    if (msg.phase === 'start') {
      workerWispFlight.set(msg.reqId, { method: msg.method, target: msg.target, startedAt: msg.startedAt || Date.now() });
    } else {
      workerWispFlight.delete(msg.reqId);
    }
    return;
  }

  if (msg.type === 'diag' && msg.line) {
    window.yew?.debug?.logOp?.(msg.line, msg.ts ? `${msg.ts} +${Math.round(performance.now())}ms` : null);
    return;
  }

  if (msg.type === 'log' && msg.line) {
    const logEl = document.getElementById('gitLogContent');
    if (logEl) {
      const prev = logEl.textContent.replace(/\n$/, '');
      logEl.textContent = (prev ? `${prev}\n${msg.line}` : msg.line) + '\n';
    }
    window.yew?.debug?.logOp?.(`GIT(worker) ${msg.rawMessage || msg.line}`, msg.ts ? `${msg.ts} +${Math.round(performance.now())}ms` : null);
    return;
  }

  if (msg.type === 'status' && msg.status) {
    window._lastGitSyncStatus = { message: msg.status.message, cls: msg.status.cls };
    for (const id of ['gitSyncStatus', 'trackingSyncStatus']) {
      const el = document.getElementById(id);
      if (!el) continue;
      el.innerHTML = msg.status.message;
      el.title = msg.status.title || msg.status.message;
      el.classList.remove('error', 'warning', 'success');
      el.classList.add(msg.status.cls);
    }
    return;
  }

  if (msg.type === 'repos-status') {
    if (msg.statuses) cachedRepoStatuses = msg.statuses;
    if (msg.dag) cachedDag = msg.dag;
    if (Array.isArray(msg.mountedRepos)) {
      cachedMountedRepos = msg.mountedRepos;
      if (!readUrlReadOnlyShare()) {
        try {
          if (msg.mountedRepos.length > 0) localStorage.setItem('ueue.mountedRepos', JSON.stringify(msg.mountedRepos));
          else localStorage.removeItem('ueue.mountedRepos');
        } catch {}
      }
    }
    renderDivergedBanner();
    window.dispatchEvent(new CustomEvent('ueue:reposStatus', {
      detail: { statuses: cachedRepoStatuses, dag: cachedDag },
    }));
    return;
  }

  if (msg.type === 'login-updated' && msg.login) {
    window.currentLogin = msg.login;
    try {
      if (msg.login.storage === 'localStorage') localStorage.setItem('login_info', JSON.stringify(msg.login));
      else if (msg.login.storage === 'sessionStorage') sessionStorage.setItem('login_info', JSON.stringify(msg.login));
    } catch {}
    return;
  }

  if (msg.type === 'state-updated') {
    lastKnownRev = msg.rev || lastKnownRev;
    cachedState = null;
    if (Array.isArray(msg.mountedRepos)) {
      cachedMountedRepos = msg.mountedRepos;
      if (!readUrlReadOnlyShare()) {
        try {
          if (msg.mountedRepos.length > 0) localStorage.setItem('ueue.mountedRepos', JSON.stringify(msg.mountedRepos));
        } catch {}
      }
    }
    const activeQid = window.currentEntity?.id || window._pendingEntityQid || '';
    if (activeQid && typeof window.loadEntityTrackingSlice === 'function') {
      window.loadEntityTrackingSlice(activeQid).then(() => {
        document.dispatchEvent(new Event('backendUpdated'));
      }).catch(() => {});
    } else if (typeof window.loadBackendData === 'function') {
      window.loadBackendData().then(() => {
        document.dispatchEvent(new Event('backendUpdated'));
      }).catch(() => {});
    } else {
      document.dispatchEvent(new Event('backendUpdated'));
    }
  }
}

async function bootInTabCore() {
  if (!window.LightningFS) {
    await loadClassicScript('/external/@isomorphic-git_lightning-fs@4.10.5_dist_lightning-fs.min.js');
  }
  const { createRepoCore } = await import('./repo-core.js');
  let gitScriptsLoaded = false;
  const bc = typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel('ueue-repo-core-sync') : null;
  if (bc) {
    bc.onmessage = (ev) => {
      if (ev?.data?.type === 'state-updated') {
        cachedState = null;
        localCore?.handleCommand('getState', { forceReload: true }).then(() => {
          handleWorkerMessage({ type: 'state-updated', rev: lastKnownRev + 1 });
        }).catch(() => {});
      }
    };
  }
  const isShare = Boolean(readUrlReadOnlyShare());
  localCore = createRepoCore({
    LightningFS: window.LightningFS,
    fsName: isShare ? 'ueue-share-fs' : 'repoFS',
    ensureGitLoaded: async () => {
      if (gitScriptsLoaded && window.git) return;
      await loadClassicScript('/external/isomorphic-git@1.45.16_index.umd.min.js');
      await loadClassicScript('/external/isomorphic-git@1.45.16_http_web_index.umd.js');
      gitScriptsLoaded = true;
    },
    getGit: () => window.git,
    getGitHttp: () => window.GitHttp,
    emit: (msg) => {
      handleWorkerMessage(msg);
      if (bc && msg?.type === 'state-updated') {
        try { bc.postMessage({ type: 'state-updated' }); } catch {}
      }
    },
    getTabCount: () => 1,
  });
  transportMode = 'in-tab-core';
  workerVerTag = getPageBuildTag() || 'in-tab';
  const info = await localCore.handleCommand('hello', readTabConfigSnapshot());
  ready = true;
  applyHelloInfo(info);
  window.yew?.debug?.logOp?.(`WORKER in-tab repo-core ready (SharedWorker unavailable, rev=${lastKnownRev})`);
  return true;
}

function applyHelloInfo(info) {
  lastKnownRev = info.rev || 0;
  lastTabCount = info.tabCount || 1;
  if (Array.isArray(info.mountedRepos)) cachedMountedRepos = info.mountedRepos;
  if (info.repoStatuses) cachedRepoStatuses = info.repoStatuses;
  if (info.dag) cachedDag = info.dag;
  renderDivergedBanner();
  if (Array.isArray(info.gitLog) && info.gitLog.length > 0) {
    const logEl = document.getElementById('gitLogContent');
    if (logEl && !logEl.textContent.trim()) {
      logEl.textContent = info.gitLog.join('\n') + '\n';
    }
  }
  if (info.lastStatus) {
    handleWorkerMessage({ type: 'status', status: info.lastStatus });
  }
}

let initPromise = null;
export function initRepoClient() {
  if (initPromise) return initPromise;
  initPromise = (async () => {
    if (typeof SharedWorker === 'undefined') {
      return bootInTabCore();
    }
    try {
      const tSpawn = Date.now();
      const isShare = Boolean(readUrlReadOnlyShare());
      const url = getWorkerScriptUrl(isShare);
      const verTag = getPageBuildTag() || 'dev';
      workerVerTag = isShare ? `${verTag}-share` : verTag;
      const workerName = isShare ? `ueue-repo-worker-share-${verTag}` : `ueue-repo-worker-${verTag}`;
      worker = new SharedWorker(url, { name: workerName });
      port = worker.port;
      port.onmessage = (ev) => handleWorkerMessage(ev.data);
      port.onmessageerror = () => {};
      worker.onerror = (ev) => {
        initError = ev?.message || 'SharedWorker error';
        ready = false;
        for (const [id, p] of pending.entries()) {
          pending.delete(id);
          p.reject(new Error(initError));
        }
      };
      port.start();

      const info = await rpc('hello', readTabConfigSnapshot(), 5000);
      const helloMs = Date.now() - tSpawn;
      transportMode = 'shared-worker';
      ready = true;
      applyHelloInfo(info);
      window.addEventListener('pagehide', () => {
        try { port?.postMessage({ method: 'disconnect' }); } catch {}
      });
      window.yew?.debug?.logOp?.(`WORKER connected (${lastTabCount} tab(s), rev=${lastKnownRev}, hello=${helloMs}ms, workerAge=${info.workerAgeMs ?? '?'}ms)`);
      return true;
    } catch (err) {
      initError = err?.message || String(err);
      port = null;
      worker = null;
      window.yew?.debug?.logOp?.(`WORKER SharedWorker failed (${initError}), hosting repo-core in-tab`);
      return bootInTabCore();
    }
  })();
  return initPromise;
}

export function isSharedWorkerReady() {
  return Boolean(ready && (port || localCore));
}

export function getWorkerInfo() {
  return {
    active: Boolean(ready && (port || localCore)),
    mode: transportMode,
    ver: workerVerTag || 'none',
    tabCount: lastTabCount,
    rev: lastKnownRev,
    error: initError,
  };
}

export function getInFlight() {
  const now = Date.now();
  const rpcs = Array.from(pending.values()).map(p => `${p.method}(${((now - p.startedAt) / 1000).toFixed(1)}s)`);
  const wisp = Array.from(workerWispFlight.values()).map(w => `${w.method} ${w.target}(${((now - w.startedAt) / 1000).toFixed(1)}s)`);
  return { rpcs, wisp };
}

export function getMountedRepos() {
  if (cachedMountedRepos.length > 0) return cachedMountedRepos;
  if (readUrlReadOnlyShare()) return [];
  try {
    const raw = localStorage.getItem('ueue.mountedRepos');
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) return parsed;
    }
  } catch {}
  return [];
}

export function getRepoStatuses() {
  return { ...cachedRepoStatuses };
}

export function getLastDag() {
  return cachedDag;
}

async function ensureReady() {
  if (!isSharedWorkerReady()) {
    await initRepoClient();
  }
}

export async function getWorkerState({ forceReload = false } = {}) {
  await ensureReady();
  if (!forceReload && cachedState && cachedState.rev === lastKnownRev) {
    return cachedState;
  }
  const res = await rpc('getState', { forceReload }, 15000);
  lastKnownRev = res.rev || lastKnownRev;
  lastTabCount = res.tabCount || lastTabCount;
  if (Array.isArray(res.mountedRepos)) cachedMountedRepos = res.mountedRepos;
  cachedState = res;
  return res;
}

export async function getEntitySlice(qid, { forceReload = false } = {}) {
  if (!qid) return null;
  await ensureReady();
  const res = await rpc('getEntitySlice', { qid, forceReload }, 15000);
  lastKnownRev = res.rev || lastKnownRev;
  lastTabCount = res.tabCount || lastTabCount;
  if (Array.isArray(res.mountedRepos)) cachedMountedRepos = res.mountedRepos;
  return res;
}

export async function syncSettings({ force = false } = {}) {
  await ensureReady();
  return await rpc('syncSettings', { force }, 30000);
}

export async function pushSettings({ config, tvdbCovers, message } = {}) {
  await ensureReady();
  return await rpc('pushSettings', { config, tvdbCovers, message }, 30000);
}

export async function getLastSettingsCommitInfo() {
  await ensureReady();
  return await rpc('getLastSettingsCommitInfo', {}, 10000);
}

export async function writeTvdbCovers(covers) {
  await ensureReady();
  return await rpc('writeTvdbCovers', { covers }, 10000);
}

export async function dispatchIntent(intentType, args = {}) {
  await ensureReady();
  const res = await rpc('intent', { intentType, args }, 20000);
  if (res?.rev) {
    lastKnownRev = res.rev;
    cachedState = null;
  }
  return res;
}

export async function syncAll({ force = false } = {}) {
  await ensureReady();
  const res = await rpc('syncAll', { force }, 60000);
  if (res?.rev) {
    lastKnownRev = res.rev;
    cachedState = null;
  }
  if (Array.isArray(res?.repos)) cachedMountedRepos = res.repos;
  return res;
}

export async function verifyAllBranchesOnRemote() {
  await ensureReady();
  return await rpc('verifyAllBranchesOnRemote', {}, 30000);
}

export async function clearLocalRepo({ includeSettings = false } = {}) {
  await ensureReady();
  cachedState = null;
  cachedMountedRepos = [];
  cachedRepoStatuses = {};
  cachedDag = { repos: [], edges: [], cycles: [] };
  try { localStorage.removeItem('ueue.mountedRepos'); } catch {}
  return await rpc('clearLocalRepo', { includeSettings }, 15000);
}

export async function pushConfigUpdate() {
  if (!isSharedWorkerReady()) return;
  try { await rpc('setConfig', readTabConfigSnapshot(), 5000); } catch {}
}
