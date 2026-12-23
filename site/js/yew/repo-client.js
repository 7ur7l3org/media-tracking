// site/js/yew/repo-client.js
// Thin tab-side client for the shared repo-worker.js coordinator.
// Falls back cleanly if SharedWorker is unavailable (e.g. older Android WebViews / iOS < 16).

let worker = null;
let port = null;
let ready = false;
let initError = null;
let nextReqId = 1;
const pending = new Map(); // id -> { resolve, reject, timer }

let lastKnownRev = 0;
let lastTabCount = 0;
let workerVerTag = '';
let cachedState = null;

function readTabConfigSnapshot() {
  let gitTransport = 'cors';
  let wispUrl = '';
  let mountedReposCache = null;
  let localImports = null;
  let loginFallback = null;
  try {
    gitTransport = localStorage.getItem('ueue.gitTransport') === 'wisp' ? 'wisp' : 'cors';
    wispUrl = (localStorage.getItem('ueue.wispUrl') || '').trim();
    const mr = localStorage.getItem('ueue.mountedRepos');
    if (mr) mountedReposCache = JSON.parse(mr);
    const li = localStorage.getItem('ueue.localImports');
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
    const el = document.querySelector('link[href*="/js/yew/bridge.js?v="], script[src*="/js/yew/bridge.js?v="], script[src*="/js/main.js?v="]');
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

function getWorkerScriptUrl() {
  const tag = getPageBuildTag();
  return tag ? `/js/yew/repo-worker.js?v=${tag}` : '/js/yew/repo-worker.js';
}

function rpc(method, payload = {}, timeoutMs = 30000) {
  if (!port) return Promise.reject(new Error('SharedWorker not connected'));
  return new Promise((resolve, reject) => {
    const id = nextReqId++;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`Repo worker RPC ${method} timed out`));
    }, timeoutMs);
    pending.set(id, { resolve, reject, timer });
    port.postMessage({ id, method, payload });
  });
}

function handleWorkerMessage(msg) {
  if (!msg || typeof msg !== 'object') return;
  if (msg.id != null && pending.has(msg.id)) {
    const p = pending.get(msg.id);
    pending.delete(msg.id);
    clearTimeout(p.timer);
    if (msg.ok) p.resolve(msg.data);
    else p.reject(new Error(msg.error || 'Worker RPC failed'));
    return;
  }

  if (msg.type === 'diag' && msg.line) {
    window.yew?.debug?.logOp?.(msg.line, msg.ts ? `${msg.ts} +${Math.round(performance.now())}ms` : null);
    return;
  }

  if (msg.type === 'log' && msg.line) {
    const logEl = document.getElementById('gitLogContent');
    if (logEl) {
      logEl.textContent = logEl.textContent ? `${logEl.textContent}\n${msg.line}` : msg.line;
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
    if (Array.isArray(msg.mountedRepos) && msg.mountedRepos.length > 0) {
      try { localStorage.setItem('ueue.mountedRepos', JSON.stringify(msg.mountedRepos)); } catch {}
    }
    window.dispatchEvent(new CustomEvent('ueue:reposStatus', {
      detail: { statuses: msg.statuses || {}, dag: msg.dag || { repos: [], edges: [], cycles: [] } },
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
    cachedState = null; // invalidate tab cache so next read fetches fresh rev
    if (Array.isArray(msg.mountedRepos) && msg.mountedRepos.length > 0) {
      try { localStorage.setItem('ueue.mountedRepos', JSON.stringify(msg.mountedRepos)); } catch {}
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

let initPromise = null;
export function initRepoClient() {
  if (initPromise) return initPromise;
  if (typeof SharedWorker === 'undefined') {
    initError = 'SharedWorker unsupported in this browser';
    initPromise = Promise.resolve(false);
    return initPromise;
  }
  initPromise = (async () => {
    try {
      const tSpawn = Date.now();
      const url = getWorkerScriptUrl();
      // Name includes ?v= fingerprint so deploys spin up a fresh worker with the new code!
      const verTag = getPageBuildTag() || 'dev';
      workerVerTag = verTag;
      worker = new SharedWorker(url, { name: `ueue-repo-worker-${verTag}` });
      port = worker.port;
      port.onmessage = (ev) => handleWorkerMessage(ev.data);
      port.onmessageerror = () => {};
      worker.onerror = (ev) => {
        initError = ev?.message || 'SharedWorker error';
        ready = false;
      };
      port.start();

      const info = await rpc('hello', readTabConfigSnapshot(), 5000);
      const helloMs = Date.now() - tSpawn;
      ready = true;
      lastKnownRev = info.rev || 0;
      lastTabCount = info.tabCount || 1;
      if (Array.isArray(info.gitLog) && info.gitLog.length > 0) {
        const logEl = document.getElementById('gitLogContent');
        if (logEl && !logEl.textContent.trim()) {
          logEl.textContent = info.gitLog.join('\n');
        }
      }
      if (info.lastStatus) {
        handleWorkerMessage({ type: 'status', status: info.lastStatus });
      }
      window.addEventListener('pagehide', () => {
        try { port?.postMessage({ method: 'disconnect' }); } catch {}
      });
      window.yew?.debug?.logOp?.(`WORKER connected (${lastTabCount} tab(s), rev=${lastKnownRev}, hello=${helloMs}ms, workerAge=${info.workerAgeMs ?? '?'}ms)`);
      return true;
    } catch (err) {
      initError = err?.message || String(err);
      ready = false;
      port = null;
      worker = null;
      window.yew?.debug?.logOp?.(`WORKER fallback to in-tab (${initError})`);
      return false;
    }
  })();
  return initPromise;
}

export function isSharedWorkerReady() {
  return Boolean(ready && port);
}

export function getWorkerInfo() {
  return {
    active: Boolean(ready && port),
    mode: (ready && port) ? 'shared-worker' : 'in-tab-fallback',
    ver: workerVerTag || 'none',
    tabCount: lastTabCount,
    rev: lastKnownRev,
    error: initError,
  };
}

export async function getWorkerState({ forceReload = false } = {}) {
  if (!isSharedWorkerReady()) return null;
  if (!forceReload && cachedState && cachedState.rev === lastKnownRev) {
    return cachedState;
  }
  const res = await rpc('getState', { forceReload }, 15000);
  lastKnownRev = res.rev || lastKnownRev;
  lastTabCount = res.tabCount || lastTabCount;
  cachedState = res;
  return res;
}

export async function getEntitySlice(qid, { forceReload = false } = {}) {
  if (!isSharedWorkerReady() || !qid) return null;
  const res = await rpc('getEntitySlice', { qid, forceReload }, 15000);
  lastKnownRev = res.rev || lastKnownRev;
  lastTabCount = res.tabCount || lastTabCount;
  return res;
}

export async function syncSettings({ force = false } = {}) {
  if (!isSharedWorkerReady()) throw new Error('SharedWorker not active');
  return await rpc('syncSettings', { force }, 30000);
}

export async function dispatchIntent(intentType, args = {}) {
  if (!isSharedWorkerReady()) throw new Error('SharedWorker not active');
  const res = await rpc('intent', { intentType, args }, 20000);
  if (res?.rev) {
    lastKnownRev = res.rev;
    cachedState = null;
  }
  return res;
}

export async function syncAll({ force = false } = {}) {
  if (!isSharedWorkerReady()) throw new Error('SharedWorker not active');
  const res = await rpc('syncAll', { force }, 60000);
  if (res?.rev) {
    lastKnownRev = res.rev;
    cachedState = null;
  }
  return res;
}

export async function pushConfigUpdate() {
  if (!isSharedWorkerReady()) return;
  try { await rpc('setConfig', readTabConfigSnapshot(), 5000); } catch {}
}
