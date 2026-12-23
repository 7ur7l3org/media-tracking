// site/js/yew/repo-worker.js
// Single-owner SharedWorker coordinator for LightningFS + isomorphic-git + Wisp+TLS.
// Architecture: tab intents -> local IndexedDB git clone (instant commit) -> async git remote sync.
// Classic SharedWorker so importScripts loads local UMD bundles cleanly while dynamic import() loads ES modules.

/* global LightningFS, git, GitHttp, importScripts */

importScripts(
  '/external/@isomorphic-git_lightning-fs@4.10.5_dist_lightning-fs.min.js'
);

let gitLoaded = false;
function ensureGitLoaded() {
  if (gitLoaded) return;
  importScripts(
    '/external/isomorphic-git@1.45.16_index.umd.min.js',
    '/external/isomorphic-git@1.45.16_http_web_index.umd.js'
  );
  gitLoaded = true;
}

// Fast 0-dependency git ref reader (avoids parsing 326KB isomorphic-git on read-only / up-to-date loads!)
async function readGitHeadFast(dir) {
  try {
    const raw = (await pfs.readFile(`${dir}/.git/HEAD`, 'utf8')).trim();
    if (raw.startsWith('ref:')) {
      const refPath = raw.slice(4).trim();
      const branch = refPath.startsWith('refs/heads/') ? refPath.slice('refs/heads/'.length) : refPath;
      const oid = await readGitRefFast(dir, refPath);
      return { branch, oid };
    }
    if (/^[0-9a-f]{40}$/i.test(raw)) return { branch: 'detached', oid: raw };
  } catch {}
  return null;
}

async function readGitRefFast(dir, refPath) {
  try {
    const raw = (await pfs.readFile(`${dir}/.git/${refPath}`, 'utf8')).trim();
    if (/^[0-9a-f]{40}$/i.test(raw)) return raw;
    if (raw.startsWith('ref:')) return readGitRefFast(dir, raw.slice(4).trim());
  } catch {}
  // Check packed-refs if loose ref file doesn't exist
  try {
    const packed = await pfs.readFile(`${dir}/.git/packed-refs`, 'utf8');
    for (const line of packed.split('\n')) {
      if (!line || line[0] === '#' || line[0] === '^') continue;
      const [oid, name] = line.trim().split(/\s+/);
      if (name === refPath && /^[0-9a-f]{40}$/i.test(oid)) return oid;
    }
  } catch {}
  return null;
}

const CONTENT_SCHEMA_URL = 'https://ueue.7ur.it/schemas/ueue-content.schema.json';
const REPOS_ROOT = '/repos';

const fs = new LightningFS('repoFS');
const pfs = fs.promises;
const workerBootAt = Date.now();

// Lazy-loaded ES modules (shared once across the entire browser)
let modsPromise = null;
function loadMods() {
  if (!modsPromise) {
    modsPromise = Promise.all([
      import('./repos.js'),
      import('./wisp-http.js'),
      import('./github-auth.js'),
    ]).then(([reposMod, wispMod, githubAuthMod]) => ({ reposMod, wispMod, githubAuthMod }));
  }
  return modsPromise;
}

// Worker-owned authoritative state
const ports = new Set();
const gitLog = [];
const repoQueues = new Map();     // slug -> Promise chain (serialized inside worker)
const syncInFlight = new Map();   // slug -> Promise
const repoStatuses = {};          // slug -> status object
const infoRefsCache = new Map();  // `${repoUrl}#${branch}` -> { etag, oid }
let allSyncPromise = null;
let lastAllSyncAt = 0;
let settingsSyncPromise = null;
let lastSettingsSyncAt = 0;
let mountedRepos = [];
let lastDag = { repos: [], edges: [], cycles: [] };
let mergedData = { media: {}, meta: { queues: [], queueOwners: {}, repos: [] } };
let cachedQueueChoices = [];      // pre-sorted [{ value, label, lastUsed }] computed once in worker
let stateRev = 0;
let lastStatus = null;
let lastLoadError = null;
let workerConfig = {
  gitTransport: 'wisp',
  wispUrl: '',
  loginFallback: null,
  localImports: null,
  mountedReposCache: null,
};

// ---------- Derived Raw-IndexedDB Snapshot Cache (5ms cold boot, zero repoFS_lock wait!) ----------
let snapDbPromise = null;
function openSnapDB() {
  if (snapDbPromise) return snapDbPromise;
  snapDbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open('ueueWorkerSnap', 1);
    req.onupgradeneeded = (e) => {
      const db = e.target.result;
      if (!db.objectStoreNames.contains('snap')) db.createObjectStore('snap');
    };
    req.onsuccess = (e) => {
      const db = e.target.result;
      db.onversionchange = () => { db.close(); snapDbPromise = null; };
      resolve(db);
    };
    req.onerror = (e) => { snapDbPromise = null; reject(e?.target?.error || new Error('snap DB err')); };
  });
  return snapDbPromise;
}

async function readWorkerSnapshot() {
  try {
    const db = await openSnapDB();
    return await new Promise((resolve) => {
      const req = db.transaction('snap', 'readonly').objectStore('snap').get('latest');
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => resolve(null);
    });
  } catch { return null; }
}

async function writeWorkerSnapshot(snap) {
  try {
    const db = await openSnapDB();
    await new Promise((resolve) => {
      const tx = db.transaction('snap', 'readwrite');
      tx.objectStore('snap').put(snap, 'latest');
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    });
  } catch {}
}

// ---------- IndexedDB Login Access (same GitHubEditorDB as auth.js) ----------
let loginDbPromise = null;
function openLoginDB() {
  if (loginDbPromise) return loginDbPromise;
  loginDbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open('GitHubEditorDB', 4);
    req.onupgradeneeded = (e) => {
      const db = e.target.result;
      if (!db.objectStoreNames.contains('repo_permissions')) db.createObjectStore('repo_permissions');
      if (!db.objectStoreNames.contains('login_info')) db.createObjectStore('login_info');
    };
    req.onblocked = () => { loginDbPromise = null; reject(new Error('GitHubEditorDB blocked')); };
    req.onsuccess = (e) => {
      const db = e.target.result;
      db.onversionchange = () => { db.close(); loginDbPromise = null; };
      resolve(db);
    };
    req.onerror = (e) => { loginDbPromise = null; reject(e?.target?.error || new Error('GitHubEditorDB error')); };
  });
  return loginDbPromise;
}

async function readStoredLogin() {
  if (workerConfig.loginFallback?.token) return workerConfig.loginFallback;
  try {
    const db = await openLoginDB();
    const res = await new Promise((resolve) => {
      const tx = db.transaction('login_info', 'readonly');
      const req = tx.objectStore('login_info').get('login');
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => resolve(null);
    });
    return res || null;
  } catch {
    return workerConfig.loginFallback || null;
  }
}

async function saveStoredLogin(loginData) {
  if (loginData?.storage === 'localStorage' || loginData?.storage === 'sessionStorage') {
    workerConfig.loginFallback = loginData;
    broadcast({ type: 'login-updated', login: loginData });
    return;
  }
  try {
    const db = await openLoginDB();
    await new Promise((resolve) => {
      const tx = db.transaction('login_info', 'readwrite');
      tx.objectStore('login_info').put(loginData, 'login');
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    });
  } catch {}
  broadcast({ type: 'login-updated', login: loginData });
}

let refreshInFlight = null;
async function getValidLogin({ skipRefresh = false } = {}) {
  const login = await readStoredLogin();
  if (!login || !login.token) return null;
  if (
    !skipRefresh &&
    login.authType === 'github-app' &&
    login.refreshToken &&
    login.expiresAt &&
    Date.now() > login.expiresAt - 5 * 60_000
  ) {
    try {
      const { githubAuthMod } = await loadMods();
      if (!refreshInFlight) {
        refreshInFlight = Promise.race([
          githubAuthMod.refreshAccessToken(login.refreshToken),
          new Promise((_, rej) => setTimeout(() => rej(new Error('GitHub token refresh timed out after 12s')), 12000)),
        ]).finally(() => { refreshInFlight = null; });
      }
      const fresh = await refreshInFlight;
      const updated = {
        ...login,
        token: fresh.token,
        expiresAt: fresh.expiresAt,
        refreshToken: fresh.refreshToken,
        refreshExpiresAt: fresh.refreshExpiresAt,
      };
      await saveStoredLogin(updated);
      return updated;
    } catch (err) {
      pushStatus(`GitHub token refresh failed (${err?.message || err})`, true);
    }
  }
  return login;
}

// ---------- Broadcast & Logging ----------
function broadcast(msg) {
  for (const port of Array.from(ports)) {
    try {
      port.postMessage(msg);
    } catch {
      ports.delete(port);
    }
  }
}

function emitDiag(line) {
  broadcast({ type: 'diag', line, ts: tsMs() });
}
self.__ueueWorkerDiag = emitDiag;

function getRepoDir(repoOrSlug) {
  const slug = typeof repoOrSlug === 'string' ? repoOrSlug : repoOrSlug?.slug;
  if (!slug) throw new Error('Missing repo slug');
  return `${REPOS_ROOT}/${slug}`;
}

async function ensureReposRoot() {
  try { await pfs.mkdir(REPOS_ROOT); } catch {}
}

async function getBranchAndCommitForDir(dir) {
  const fast = await readGitHeadFast(dir);
  if (fast?.oid) return `${fast.branch || 'unknown'} ${fast.oid.slice(0, 7)}`;
  ensureGitLoaded();
  let branch = await git.currentBranch({ fs: pfs, dir, fullname: false });
  if (!branch) branch = 'unknown';
  let commit = await git.resolveRef({ fs: pfs, dir, ref: 'HEAD' });
  return `${branch} ${commit.slice(0, 7)}`;
}

function tsMs() {
  const d = new Date();
  const p = (n, w = 2) => String(n).padStart(w, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}`;
}

async function appendLog(message, repoDesc = null) {
  const ts = tsMs();
  const prefix = repoDesc ? `[${repoDesc.label || repoDesc.repo}] ` : '';
  let line;
  try {
    const dir = repoDesc ? getRepoDir(repoDesc) : (mountedRepos[0] ? getRepoDir(mountedRepos[0]) : null);
    const info = dir ? await getBranchAndCommitForDir(dir) : '';
    line = info ? `[${ts} ${info}] ${prefix}${message}` : `[${ts}] ${prefix}${message}`;
  } catch {
    line = `[${ts}] ${prefix}${message}`;
  }
  gitLog.push(line);
  if (gitLog.length > 250) gitLog.shift();
  broadcast({ type: 'log', line, ts, rawMessage: `${prefix}${message}` });
}

function setRepoStatus(repoDesc, patch) {
  if (!repoDesc?.slug) return;
  repoStatuses[repoDesc.slug] = {
    ...(repoStatuses[repoDesc.slug] || {}),
    slug: repoDesc.slug,
    label: repoDesc.label || repoDesc.repo,
    mode: repoDesc.mode || 'rw',
    updatedAt: Date.now(),
    ...patch,
  };
  broadcast({ type: 'repos-status', statuses: repoStatuses, dag: lastDag });
}

function pushStatus(message, isError = false, color = null, logMessage = null, repoDesc = null) {
  let cls = 'warning';
  if (color === 'green' || (!color && !isError)) cls = 'success';
  else if (color === 'red' || isError) cls = 'error';
  const fullLog = logMessage || message;
  lastStatus = { message, cls, title: fullLog };
  broadcast({ type: 'status', status: lastStatus });
  if (repoDesc) {
    setRepoStatus(repoDesc, {
      state: isError ? 'error' : (cls === 'success' ? 'ok' : 'syncing'),
      message: fullLog,
      error: isError ? fullLog : null,
    });
  }
  appendLog(fullLog, repoDesc);
}

// ---------- Serialization (single-threaded queue + navigator.locks compatibility with any legacy tab) ----------
function enqueueRepo(slug, fn) {
  const key = String(slug || 'default');
  const prev = repoQueues.get(key) || Promise.resolve();
  const run = async () => {
    if (typeof navigator !== 'undefined' && navigator.locks?.request) {
      return navigator.locks.request(`ueue-git-lock:${key}`, () => fn());
    }
    return fn();
  };
  const next = prev.then(run, run);
  repoQueues.set(key, next.catch(() => {}));
  return next;
}

// ---------- Transport Helpers ----------
async function getGitHttpOptions(login) {
  const { wispMod } = await loadMods();
  if (workerConfig.gitTransport === 'wisp') {
    const url = workerConfig.wispUrl || wispMod.getDefaultWispUrl();
    return { http: wispMod.createWispGitHttp(url), corsProxy: '' };
  }
  return { http: GitHttp, corsProxy: login?.corsProxy || '' };
}

function getPipeLabels(login) {
  const authTag = login?.authType === 'github-app' ? 'github-app' : 'pat';
  if (workerConfig.gitTransport === 'wisp') {
    const url = workerConfig.wispUrl || `${self.location.protocol === 'https:' ? 'wss:' : 'ws:'}//${self.location.host}/api/wisp`;
    return { short: 'wisp+tls', full: `wisp+tls (${url}) [${authTag}]` };
  }
  return { short: 'cors', full: `cors (${login?.corsProxy || 'none'}) [${authTag}]` };
}

function getAuthObj(login) {
  if (!login?.token) return undefined;
  return { username: 'x-access-token', password: login.token, oauth2format: 'github' };
}

/**
 * Universal Git Smart HTTP fast-check: 1 pre-authenticated GET /info/refs?service=git-upload-pack
 * with If-None-Match ETag. Works on every Git host (GitHub, GitLab, Codeberg, Forgejo, self-hosted)
 * and avoids isomorphic-git's wasted 401 probe + redundant POST /git-upload-pack when remote hasn't moved.
 */
async function fastCheckRemoteHead(repoUrl, branch, login) {
  if (!repoUrl || !branch) return null;
  const cleanUrl = String(repoUrl).replace(/\/+$/, '').replace(/\.git$/i, '');
  const infoUrl = `${cleanUrl}.git/info/refs?service=git-upload-pack`;
  const cacheKey = `${cleanUrl}#${branch}`;
  const cached = infoRefsCache.get(cacheKey);

  const headers = {
    'User-Agent': 'git/isomorphic-git',
    'Accept': 'application/x-git-upload-pack-advertisement',
  };
  if (login?.token) {
    headers['Authorization'] = `Basic ${btoa(`x-access-token:${login.token}`)}`;
  }
  if (cached?.etag) {
    headers['If-None-Match'] = cached.etag;
  }

  try {
    const t0 = Date.now();
    const { wispMod } = await loadMods();
    let res;
    if (workerConfig.gitTransport === 'wisp') {
      const wUrl = workerConfig.wispUrl || wispMod.getDefaultWispUrl();
      res = await wispMod.wispFetch(infoUrl, { method: 'GET', headers }, wUrl, 12000);
    } else {
      const proxy = (login?.corsProxy || '').replace(/\/+$/, '');
      const target = proxy ? `${proxy}/${infoUrl.replace(/^https?:\/\//, '')}` : infoUrl;
      res = await fetch(target, { method: 'GET', headers });
    }
    const netMs = Date.now() - t0;
    const shortName = cleanUrl.split('/').slice(-1)[0];
    if (res.status === 304 && cached?.oid) {
      emitDiag(`WORKER fast-check ${shortName}: 304 (${netMs}ms)`);
      return { oid: cached.oid, notModified: true };
    }
    if (res.status !== 200) {
      appendLog(`fast-check HTTP ${res.status} for ${shortName} (${netMs}ms)`);
      return null;
    }
    const text = await res.text();
    const refTarget = `refs/heads/${branch}`;
    let oid = null;
    for (const rawLine of text.split('\n')) {
      const line = rawLine.split('\0')[0].trim();
      // pkt-line format: <4-hex-len><40-hex-oid> <refname>
      const m = line.match(/([0-9a-f]{40})\s+(\S+)$/);
      if (m && m[2] === refTarget) {
        oid = m[1];
        break;
      }
    }
    if (!oid) return null;
    const etag = res.headers?.get?.('etag') || res.headers?.get?.('ETag') || '';
    infoRefsCache.set(cacheKey, { etag, oid });
    emitDiag(`WORKER fast-check ${shortName}: 200 (${netMs}ms, ${text.length}B)`);
    return { oid, notModified: false };
  } catch (err) {
    appendLog(`fast-check err (${cleanUrl.split('/').slice(-1)[0]}): ${err?.message || err}`);
    return null;
  }
}

// ---------- Mounted Repos & Merged State ----------
async function readAccountSettingsImports() {
  try {
    const raw = await pfs.readFile('/settings-repo/ueue-config.json', 'utf8');
    const cfg = JSON.parse(raw);
    if (Array.isArray(cfg?.imports) && cfg.imports.length > 0) return cfg.imports;
  } catch {}
  return [];
}

async function getEffectiveMountedRepos(login = null) {
  if (mountedRepos.length > 0) return mountedRepos;
  if (Array.isArray(workerConfig.mountedReposCache) && workerConfig.mountedReposCache.length > 0) {
    mountedRepos = workerConfig.mountedReposCache;
    return mountedRepos;
  }
  const { reposMod } = await loadMods();
  const cfgImports = (Array.isArray(workerConfig.localImports) && workerConfig.localImports.length > 0)
    ? workerConfig.localImports
    : await readAccountSettingsImports();
  if (cfgImports.length > 0) {
    return cfgImports
      .map(e => { try { return reposMod.normalizeImportEntry(e); } catch { return null; } })
      .filter(Boolean);
  }
  const l = login || await readStoredLogin();
  if (l?.repo) {
    try {
      const p = reposMod.parseRepoUrl(l.repo);
      return [{
        ...p,
        key: p.url.toLowerCase(),
        branch: '',
        label: p.repo,
        mode: 'rw',
        file: 'ueue-media-tracking.json',
        authorName: '',
        enabled: true,
        depth: 0,
        importedBy: 'root',
      }];
    } catch {}
  }
  return [];
}

async function rebuildMergedData(reason = 'load', changedSlug = null, changedQid = null) {
  const tStart = Date.now();
  const login = await getValidLogin({ skipRefresh: true });
  const tLogin = Date.now();
  if (!login || !login.token) {
    mergedData = { media: {}, meta: { queues: [], queueOwners: {}, repos: [] } };
    lastLoadError = null;
    stateRev++;
    return mergedData;
  }
  const repos = await getEffectiveMountedRepos(login);
  const { reposMod } = await loadMods();
  const tMods = Date.now();
  const repoDocs = [];
  const errors = [];
  let readMsTotal = 0;
  let parseMsTotal = 0;
  let totalBytes = 0;

  for (const repoDesc of repos) {
    const dir = getRepoDir(repoDesc);
    const filePath = `${dir}/${repoDesc.file || 'ueue-media-tracking.json'}`;
    let raw = null;
    const tr0 = Date.now();
    try {
      raw = await pfs.readFile(filePath, 'utf8');
      readMsTotal += Date.now() - tr0;
      totalBytes += raw.length;
    } catch (err) {
      readMsTotal += Date.now() - tr0;
      if (err && err.code === 'ENOENT') {
        let hasGit = false;
        try { await pfs.stat(dir + '/.git'); hasGit = true; } catch {}
        if (hasGit && repoDesc.mode !== 'ro') {
          repoDocs.push({ repo: repoDesc, doc: { $schema: CONTENT_SCHEMA_URL, media: {}, meta: { queues: [] } } });
        }
        continue;
      }
      errors.push(`${repoDesc.label || repoDesc.repo}: ${err?.message || err}`);
      continue;
    }
    const tp0 = Date.now();
    try {
      repoDocs.push({ repo: repoDesc, doc: JSON.parse(raw) });
      parseMsTotal += Date.now() - tp0;
    } catch (parseErr) {
      parseMsTotal += Date.now() - tp0;
      errors.push(`${repoDesc.label || repoDesc.repo} has invalid JSON (not overwritten): ${parseErr?.message || parseErr}`);
    }
  }

  lastLoadError = errors.length ? errors.join(' · ') : null;
  const tm0 = Date.now();
  mergedData = reposMod.mergeContentRepos(repoDocs);
  const mergeMs = Date.now() - tm0;

  // Pre-compute sorted writable queue choices once in the worker (avoids scanning 7,567 items in every tab!)
  const tq0 = Date.now();
  const myLogin = (login?.user?.login || '').toLowerCase();
  const lastUsedPerRepoQueue = new Map();
  for (const rec of Object.values(mergedData?.media || {})) {
    const qv = rec?.['queue-votes'];
    if (!qv || typeof qv !== 'object') continue;
    for (const [qName, arr] of Object.entries(qv)) {
      if (!Array.isArray(arr)) continue;
      for (const v of arr) {
        if (!v?.when) continue;
        if (v.by && myLogin && String(v.by).toLowerCase() !== myLogin) continue;
        const ts = Date.parse(v.when);
        if (isNaN(ts)) continue;
        const k = `${v._repo || ''}::${qName}`;
        if (ts > (lastUsedPerRepoQueue.get(k) || 0)) lastUsedPerRepoQueue.set(k, ts);
      }
    }
  }
  const writableRepos = repos.filter(r => r.mode !== 'ro');
  const writableSlugSet = new Set(writableRepos.map(r => r.slug));
  const queueOwners = mergedData?.meta?.queueOwners || {};
  const choices = [];
  for (const [qName, ownerSlugs] of Object.entries(queueOwners)) {
    const rwOwners = ownerSlugs.filter(s => writableSlugSet.has(s));
    for (const slug of rwOwners) {
      const r = repos.find(x => x.slug === slug);
      const disambig = rwOwners.length > 1 || (writableRepos.length > 1 && r);
      const val = `${slug}::${qName}`;
      choices.push({
        value: val,
        label: disambig ? `${qName} (${r?.label || slug})` : qName,
        lastUsed: lastUsedPerRepoQueue.get(val) || 0,
      });
    }
  }
  choices.sort((a, b) => (b.lastUsed - a.lastUsed) || a.label.localeCompare(b.label));
  cachedQueueChoices = choices;
  const queuesMs = Date.now() - tq0;
  const totalMs = Date.now() - tStart;
  let rootEntries = '';
  try { rootEntries = (await pfs.readdir('/')).join(','); } catch {}
  emitDiag(`WORKER rebuild(${reason}): total=${totalMs}ms (login=${tLogin - tStart}ms, mods=${tMods - tLogin}ms, read=${readMsTotal}ms [${Math.round(totalBytes / 1024)}KB], parse=${parseMsTotal}ms, merge=${mergeMs}ms, queues=${queuesMs}ms) root=[${rootEntries}]`);

  stateRev++;
  // Persist derived snapshot to raw IndexedDB in background (5ms cold boot on next worker spawn, zero repoFS_lock!)
  writeWorkerSnapshot({
    mergedData,
    queueChoices: cachedQueueChoices,
    mountedRepos: repos,
    loadError: lastLoadError,
    savedAt: Date.now(),
  });
  if (reason !== 'init') {
    broadcast({
      type: 'state-updated',
      rev: stateRev,
      reason,
      slug: changedSlug,
      qid: changedQid,
      loadError: lastLoadError,
      mountedRepos,
    });
  }
  return mergedData;
}

// ---------- Git Operations (all Phase 3b invariants preserved) ----------
async function detectPrimaryBranch(repoDesc) {
  if (repoDesc.branch) return repoDesc.branch;
  const dir = getRepoDir(repoDesc);
  try {
    const rawSym = (await pfs.readFile(`${dir}/.git/refs/remotes/origin/HEAD`, 'utf8')).trim();
    const m = rawSym.match(/^ref:\s*refs\/remotes\/origin\/(.+)$/);
    if (m && m[1]) return m[1].trim();
  } catch {}
  for (const cand of ['mistress', 'main', 'master']) {
    if (await readGitRefFast(dir, `refs/remotes/origin/${cand}`)) return cand;
  }
  const fastHead = await readGitHeadFast(dir);
  if (fastHead?.branch && !fastHead.branch.includes('-session-')) return fastHead.branch;
  return 'mistress';
}

async function commitRepoUnlocked(repoDesc, commitMessage, login) {
  if (repoDesc.mode === 'ro') return false;
  ensureGitLoaded();
  const dir = getRepoDir(repoDesc);
  const fileName = repoDesc.file || 'ueue-media-tracking.json';
  try {
    await pfs.stat(`${dir}/${fileName}`);
    await git.add({ fs: pfs, dir, filepath: fileName });
  } catch {
    return false;
  }
  const statusMatrix = await git.statusMatrix({ fs: pfs, dir });
  const hasStaged = statusMatrix.some(([, head, workdir, stage]) => head !== stage || head !== workdir);
  if (!hasStaged) return false;

  const authorName = (repoDesc.authorName || login?.user?.login || 'ueue').trim();
  const authorEmail = `${authorName}@users.noreply.github.com`;
  await git.commit({
    fs: pfs,
    dir,
    message: commitMessage,
    author: { name: authorName, email: authorEmail },
  });
  pushStatus(`committed: ${commitMessage}`, false, null, `committed: ${commitMessage}`, repoDesc);
  return true;
}

async function cloneOrFetchRepoUnlocked(repoDesc, login) {
  await ensureReposRoot();
  const dir = getRepoDir(repoDesc);
  const authObj = getAuthObj(login);
  const onAuth = authObj ? () => authObj : undefined;
  const httpOpts = await getGitHttpOptions(login);
  const pipe = getPipeLabels(login);
  const repoName = repoDesc.label || repoDesc.repo || 'repo';

  let exists = false;
  try { await pfs.stat(dir + '/.git'); exists = true; } catch {}

  if (exists) {
    const primary = await detectPrimaryBranch(repoDesc);
    const knownRemoteHead = await readGitRefFast(dir, `refs/remotes/origin/${primary}`);
    if (knownRemoteHead) {
      const fast = await fastCheckRemoteHead(repoDesc.url, primary, login);
      if (fast?.oid && fast.oid === knownRemoteHead) {
        setRepoStatus(repoDesc, { state: 'ok', message: 'up to date', error: null });
        appendLog(`up to date (${knownRemoteHead.slice(0, 7)}${fast.notModified ? ', 304' : ', fast'})`, repoDesc);
        return false;
      }
    }
    ensureGitLoaded();
    const currentOrigin = await git.getConfig({ fs: pfs, dir, path: 'remote.origin.url' }).catch(() => '');
    if (currentOrigin && currentOrigin.replace(/\.git$/, '') !== repoDesc.url.replace(/\.git$/, '')) {
      await git.setConfig({ fs: pfs, dir, path: 'remote.origin.url', value: repoDesc.url });
    }
    pushStatus(`fetching ${repoName} via ${pipe.short}…`, false, null, `fetching ${repoDesc.url} via ${pipe.full}…`, repoDesc);
    await git.fetch({
      fs: pfs,
      ...httpOpts,
      dir,
      singleBranch: true,
      tags: false,
      onAuth,
      ...(repoDesc.branch ? { ref: repoDesc.branch } : {}),
    });
    const localHead = await git.resolveRef({ fs: pfs, dir, ref: 'HEAD' }).catch(() => null);
    const remoteHead = await git.resolveRef({ fs: pfs, dir, ref: `origin/${primary}` }).catch(() => null);
    if (remoteHead && localHead !== remoteHead) {
      let localHasRemote = false;
      if (localHead) {
        try { localHasRemote = await git.isDescendent({ fs: pfs, dir, oid: localHead, ancestor: remoteHead }); } catch {}
      }
      if (!localHasRemote) {
        let remoteHasLocal = false;
        if (localHead) {
          try { remoteHasLocal = await git.isDescendent({ fs: pfs, dir, oid: remoteHead, ancestor: localHead }); } catch {}
        }
        if (remoteHasLocal || repoDesc.mode === 'ro') {
          await git.checkout({ fs: pfs, dir, ref: primary, force: true }).catch(() => {});
          await git.writeRef({ fs: pfs, dir, ref: `refs/heads/${primary}`, value: remoteHead, force: true });
          await git.checkout({ fs: pfs, dir, ref: primary, force: true });
          pushStatus(`updated ${repoName}`, false, 'green', `fast-forwarded ${repoName} to ${remoteHead.slice(0, 7)}`, repoDesc);
          return true;
        }
      }
    }
    setRepoStatus(repoDesc, { state: 'ok', message: repoDesc.mode === 'ro' ? 'fetched' : 'up to date', error: null });
    return false;
  }

  ensureGitLoaded();
  pushStatus(`cloning ${repoName} via ${pipe.short}…`, false, null, `cloning ${repoDesc.url} via ${pipe.full}…`, repoDesc);
  try { await pfs.mkdir(dir); } catch {}
  await git.clone({
    fs: pfs,
    ...httpOpts,
    dir,
    url: repoDesc.url,
    singleBranch: true,
    depth: repoDesc.mode === 'ro' ? 1 : 20,
    noTags: true,
    onAuth,
    ...(repoDesc.branch ? { ref: repoDesc.branch } : {}),
  });
  pushStatus(`cloned ${repoName}`, false, 'green', `cloned ${repoDesc.url}`, repoDesc);
  return true;
}

async function pushOrDivergeRepoUnlocked(repoDesc, login) {
  if (repoDesc.mode === 'ro') return;
  const dir = getRepoDir(repoDesc);
  const primary = await detectPrimaryBranch(repoDesc);
  const fastHead = await readGitHeadFast(dir);
  const fastRemote = await readGitRefFast(dir, `refs/remotes/origin/${primary}`);
  if (fastHead?.oid && fastRemote && fastHead.branch === primary && fastHead.oid === fastRemote) return;
  ensureGitLoaded();
  const currentBranch = await git.currentBranch({ fs: pfs, dir, fullname: false }) || primary;
  const localHead = await git.resolveRef({ fs: pfs, dir, ref: 'HEAD' }).catch(() => null);
  const remoteHead = await git.resolveRef({ fs: pfs, dir, ref: `origin/${primary}` }).catch(() => null);
  if (!localHead) return;
  if (currentBranch === primary && localHead === remoteHead) return;

  // If on a diverged session branch that is now merged into origin/primary, auto-undiverge!
  if (currentBranch.includes('-session-') && remoteHead) {
    let merged = false;
    try { merged = await git.isDescendent({ fs: pfs, dir, oid: remoteHead, ancestor: localHead }); } catch {}
    if (merged) {
      await git.writeRef({ fs: pfs, dir, ref: `refs/heads/${primary}`, value: remoteHead, force: true });
      await git.checkout({ fs: pfs, dir, ref: primary, force: true });
      pushStatus(`re-aligned ${repoDesc.label || repoDesc.repo} to ${primary}`, false, 'green', `merged session branch ${currentBranch} -> ${primary}`, repoDesc);
      return;
    }
  }

  const authObj = getAuthObj(login);
  const onAuth = authObj ? () => authObj : undefined;
  const httpOpts = await getGitHttpOptions(login);
  const pipe = getPipeLabels(login);
  const repoName = repoDesc.label || repoDesc.repo || 'repo';

  pushStatus(`pushing ${repoName}…`, false, null, `pushing ${repoDesc.url} (${currentBranch}) via ${pipe.full}…`, repoDesc);
  try {
    await git.push({
      fs: pfs,
      ...httpOpts,
      dir,
      remote: 'origin',
      ref: currentBranch,
      onAuth,
    });
    pushStatus(`pushed ${repoName}`, false, 'green', `pushed ${repoName}`, repoDesc);
  } catch (err) {
    const msg = err?.message || String(err);
    const isNonFF = /non-fast-forward|rejected|cannot lock ref|Updates were rejected/i.test(msg);
    if (!isNonFF || currentBranch.includes('-session-')) {
      throw err;
    }
    // Diverged: create session branch & push (Phase 3b clobber-proof invariant!)
    const sessionBranch = `${primary}-session-${Date.now()}`;
    await git.branch({ fs: pfs, dir, ref: sessionBranch, checkout: true });
    pushStatus(`diverged: pushing ${sessionBranch}…`, false, 'orange', `non-ff push on ${primary}, diverged to ${sessionBranch}`, repoDesc);
    await git.push({
      fs: pfs,
      ...httpOpts,
      dir,
      remote: 'origin',
      ref: sessionBranch,
      onAuth,
    });
    pushStatus(`pushed diverged branch ${sessionBranch}`, false, 'orange', `pushed ${sessionBranch} (open PR on GitHub to merge)`, repoDesc);
  }
}

async function rmRecursive(dirPath) {
  let entries;
  try { entries = await pfs.readdir(dirPath); } catch { return; }
  for (const name of entries) {
    const full = `${dirPath}/${name}`;
    try {
      const st = await pfs.lstat(full);
      if (st.isDirectory()) { await rmRecursive(full); await pfs.rmdir(full); }
      else { await pfs.unlink(full); }
    } catch {}
  }
}

function isMissingGitObjectError(err) {
  return err?.code === 'NotFoundError' || /Could not find [0-9a-f]{40}/i.test(err?.message || '');
}

async function syncSingleRepoUnlocked(repoDesc, login) {
  const repoName = repoDesc.label || repoDesc.repo || 'repo';
  try {
    if (repoDesc.mode !== 'ro' && gitLoaded) {
      await commitRepoUnlocked(repoDesc, 'Auto-commit pre-sync', login);
    }
    const updated = await cloneOrFetchRepoUnlocked(repoDesc, login);
    if (repoDesc.mode !== 'ro') {
      await pushOrDivergeRepoUnlocked(repoDesc, login);
    }
    return updated;
  } catch (err) {
    if (isMissingGitObjectError(err)) {
      pushStatus(`recovering ${repoName} (missing git object)…`, false, 'orange', `missing git object (${err?.message || err}) — re-cloning ${repoName}…`, repoDesc);
      const dir = getRepoDir(repoDesc);
      await rmRecursive(dir);
      try { await pfs.rmdir(dir); } catch {}
      await cloneOrFetchRepoUnlocked(repoDesc, login);
      return true;
    }
    pushStatus(`sync error (${repoName}): ${err?.message || err}`, true, null, null, repoDesc);
    return false;
  }
}

function scheduleBackgroundSync(repoDesc) {
  if (!repoDesc?.slug) return;
  if (syncInFlight.has(repoDesc.slug)) return;
  const p = enqueueRepo(repoDesc.slug, async () => {
    const login = await getValidLogin();
    if (!login?.token) return;
    const updated = await syncSingleRepoUnlocked(repoDesc, login);
    if (updated) await rebuildMergedData('sync', repoDesc.slug);
  }).finally(() => { syncInFlight.delete(repoDesc.slug); });
  syncInFlight.set(repoDesc.slug, p);
}

async function readLocalRepoConfig(repoDesc) {
  try {
    const raw = await pfs.readFile(`${getRepoDir(repoDesc)}/ueue-config.json`, 'utf8');
    return JSON.parse(raw);
  } catch { return null; }
}

async function syncSettingsRepoInWorker({ force = false } = {}) {
  if (settingsSyncPromise) return settingsSyncPromise;
  if (!force && lastSettingsSyncAt && (Date.now() - lastSettingsSyncAt < 15_000)) {
    let config = null, tvdbCovers = null;
    try { config = JSON.parse(await pfs.readFile('/settings-repo/ueue-config.json', 'utf8')); } catch {}
    try { tvdbCovers = JSON.parse(await pfs.readFile('/settings-repo/tvdb-covers.json', 'utf8')); } catch {}
    return { config, tvdbCovers, skipped: true };
  }
  settingsSyncPromise = enqueueRepo('__settings__', async () => {
    const login = await getValidLogin();
    const settingsRepo = login?.settingsRepo;
    if (!settingsRepo || !login?.token) return { config: null, tvdbCovers: null };

    const dir = '/settings-repo';
    const httpOpts = await getGitHttpOptions(login);
    const authObj = getAuthObj(login);
    const onAuth = authObj ? () => authObj : undefined;

    let exists = false;
    try { await pfs.stat(`${dir}/.git`); exists = true; } catch {}
    try {
      if (!exists) {
        ensureGitLoaded();
        pushStatus('cloning settings repo…', false, null, '[settings] Cloning settings repo…');
        try { await pfs.mkdir(dir); } catch {}
        await git.clone({
          fs: pfs,
          ...httpOpts,
          dir,
          url: settingsRepo,
          singleBranch: true,
          depth: 1,
          onAuth,
        });
      } else {
        const fastHead = await readGitHeadFast(dir);
        const branch = fastHead?.branch || 'main';
        const localOid = fastHead?.oid || null;
        const fast = localOid ? await fastCheckRemoteHead(settingsRepo, branch, login) : null;
        if (fast?.oid && fast.oid === localOid) {
          appendLog(`[settings] up to date (${localOid.slice(0, 7)}${fast.notModified ? ', 304' : ', fast'})`);
        } else {
          ensureGitLoaded();
          pushStatus('fetching settings…', false, null, '[settings] Fetching settings…');
          await git.fetch({
            fs: pfs,
            ...httpOpts,
            dir,
            singleBranch: true,
            onAuth,
          });
          const remoteOid = await git.resolveRef({ fs: pfs, dir, ref: `origin/${branch}` }).catch(() => null);
          if (remoteOid && localOid && remoteOid !== localOid) {
            const isAnc = await git.isDescendent({ fs: pfs, dir, oid: remoteOid, ancestor: localOid }).catch(() => false);
            if (isAnc) {
              await git.writeRef({ fs: pfs, dir, ref: `refs/heads/${branch}`, value: remoteOid, force: true });
              await git.checkout({ fs: pfs, dir, ref: branch, force: true });
            }
          }
        }
      }
      lastSettingsSyncAt = Date.now();
      let config = null, tvdbCovers = null;
      try { config = JSON.parse(await pfs.readFile(`${dir}/ueue-config.json`, 'utf8')); } catch {}
      try { tvdbCovers = JSON.parse(await pfs.readFile(`${dir}/tvdb-covers.json`, 'utf8')); } catch {}
      if (config) {
        pushStatus('settings synced', false, 'green', '[settings] Settings synced');
      } else {
        pushStatus('settings repo connected', false, 'green', '[settings] Settings repo connected (no ueue-config.json yet)');
      }
      return { config, tvdbCovers };
    } catch (err) {
      pushStatus(`settings sync error: ${err?.message || err}`, true, null, `[settings] Settings sync error: ${err?.message || err}`);
      let config = null, tvdbCovers = null;
      try { config = JSON.parse(await pfs.readFile(`${dir}/ueue-config.json`, 'utf8')); } catch {}
      try { tvdbCovers = JSON.parse(await pfs.readFile(`${dir}/tvdb-covers.json`, 'utf8')); } catch {}
      return { config, tvdbCovers, error: err?.message || String(err) };
    }
  }).finally(() => { settingsSyncPromise = null; });
  return settingsSyncPromise;
}

async function syncAllRepos({ force = false } = {}) {
  if (allSyncPromise) return allSyncPromise;
  if (!force && lastAllSyncAt && (Date.now() - lastAllSyncAt < 15_000) && mountedRepos.length > 0) {
    return mountedRepos;
  }
  allSyncPromise = (async () => {
    const login = await getValidLogin();
    if (!login?.token) return [];
    const { reposMod } = await loadMods();
    pushStatus('resolving repos…');

    let rootImports = [];
    if (Array.isArray(workerConfig.localImports) && workerConfig.localImports.length > 0) {
      rootImports = workerConfig.localImports;
    } else {
      const settingsImports = await readAccountSettingsImports();
      if (settingsImports.length > 0) {
        rootImports = settingsImports;
      } else if (mountedRepos.length > 0) {
        rootImports = mountedRepos.map(r => ({ url: r.url, mode: r.mode, branch: r.branch, label: r.label, file: r.file, authorName: r.authorName }));
      } else if (login.repo) {
        rootImports = [{ url: login.repo, mode: 'rw' }];
      }
    }

    const rootKey = login.settingsRepo ? reposMod.canonicalRepoKey(login.settingsRepo) : '';
    let anyUpdated = false;
    const dagResult = await reposMod.resolveRepoDag({
      rootImports,
      rootKey,
      readRepoConfig: async (repoDesc) => {
        const updated = await enqueueRepo(repoDesc.slug, () => syncSingleRepoUnlocked(repoDesc, login));
        if (updated) anyUpdated = true;
        return readLocalRepoConfig(repoDesc);
      },
    });
    lastDag = dagResult;
    mountedRepos = dagResult.repos;
    lastAllSyncAt = Date.now();
    if (anyUpdated || stateRev === 0) {
      await rebuildMergedData(anyUpdated ? 'sync' : 'init');
    }
    const count = mountedRepos.length;
    pushStatus(count > 0 ? 'tracking synced' : 'no tracking repos', false, 'green', `${count} tracking repo(s) synced`);
    broadcast({ type: 'repos-status', statuses: repoStatuses, dag: lastDag, mountedRepos });
    return mountedRepos;
  })().finally(() => { allSyncPromise = null; });
  return allSyncPromise;
}

// ---------- Intent Execution (Two-Phase: Instant Local Commit -> Async Remote Sync) ----------
function ensureMediaEntry(doc, qid) {
  if (!doc.media) doc.media = {};
  const key = 'http://www.wikidata.org/entity/' + qid;
  if (!doc.media[key]) {
    doc.media[key] = { meta: {}, notes: '', consumptions: [], 'queue-votes': {} };
  }
  return key;
}

function sanitizeMediaRecord(doc, qid, meta) {
  const key = 'http://www.wikidata.org/entity/' + qid;
  const rec = doc.media?.[key];
  if (!rec) return;
  if (meta?.title) rec.meta.title = meta.title;
  if (meta?.description != null) rec.meta.description = meta.description;
  for (const q in rec['queue-votes']) {
    if (!Array.isArray(rec['queue-votes'][q]) || rec['queue-votes'][q].length === 0) {
      delete rec['queue-votes'][q];
    }
  }
}

function findEntryIndex(arr, match) {
  if (!Array.isArray(arr) || arr.length === 0) return -1;
  // Prefer stable identity match (when + note + by) so stale background tabs can NEVER delete the wrong row!
  if (match?.when) {
    const exact = arr.findIndex(e =>
      e?.when === match.when &&
      String(e?.note || '') === String(match.note || '') &&
      (!match.by || String(e?.by || '') === String(match.by || ''))
    );
    if (exact !== -1) return exact;
    const byWhen = arr.findIndex(e => e?.when === match.when);
    if (byWhen !== -1) return byWhen;
  }
  if (typeof match?.rawIndex === 'number' && match.rawIndex >= 0 && match.rawIndex < arr.length) {
    return match.rawIndex;
  }
  return -1;
}

async function handleIntent(intentType, payload = {}) {
  const login = await getValidLogin({ skipRefresh: true });
  if (!login?.token) throw new Error('Not signed in');
  const repos = await getEffectiveMountedRepos(login);
  const writable = repos.filter(r => r.mode !== 'ro');
  const repoDesc = (payload.repoSlug ? repos.find(r => r.slug === payload.repoSlug) : null) || writable[0];
  if (!repoDesc) throw new Error('No writable content repository mounted');
  if (repoDesc.mode === 'ro') throw new Error(`Repository "${repoDesc.label}" is read-only`);

  let changed = false;
  await enqueueRepo(repoDesc.slug, async () => {
    const dir = getRepoDir(repoDesc);
    const filePath = `${dir}/${repoDesc.file || 'ueue-media-tracking.json'}`;

    let hasHead = Boolean((await readGitHeadFast(dir))?.oid);
    if (!hasHead) {
      ensureGitLoaded();
      const fullLogin = await getValidLogin();
      await cloneOrFetchRepoUnlocked(repoDesc, fullLogin);
      try { hasHead = Boolean(await git.resolveRef({ fs: pfs, dir, ref: 'HEAD' })); } catch {}
    }
    if (!hasHead) {
      throw new Error(`Local clone of ${repoDesc.label || repoDesc.repo} is incomplete (no HEAD) — refusing to create an orphan commit.`);
    }

    let doc;
    try {
      doc = JSON.parse(await pfs.readFile(filePath, 'utf8'));
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        doc = { $schema: CONTENT_SCHEMA_URL, media: {}, meta: { queues: [] } };
      } else {
        throw new Error(`Refusing to mutate invalid ${repoDesc.file}: ${err?.message || err}`);
      }
    }
    if (!doc.media) doc.media = {};
    if (!doc.meta) doc.meta = { queues: [] };

    const author = (repoDesc.authorName || login?.user?.login || '').trim();
    const qid = payload.qid;
    let commitMessage = '';

    if (intentType === 'recordViewed') {
      const key = 'http://www.wikidata.org/entity/' + qid;
      if (doc.media[key]?.meta?.title) return;
      ensureMediaEntry(doc, qid);
      doc.media[key].meta.title = payload.title || qid;
      doc.media[key].meta.description = payload.description || '';
      commitMessage = `Viewed ${qid} (${payload.title || qid})`;
      changed = true;
    } else if (intentType === 'addConsumption') {
      const key = ensureMediaEntry(doc, qid);
      const entry = { when: new Date().toISOString(), note: payload.note || '', rating: null };
      if (author) entry.by = author;
      doc.media[key].consumptions.push(entry);
      sanitizeMediaRecord(doc, qid, payload.meta);
      commitMessage = `Added new consumption for ${qid}`;
      changed = true;
    } else if (intentType === 'removeConsumption') {
      const key = 'http://www.wikidata.org/entity/' + qid;
      const arr = doc.media?.[key]?.consumptions;
      const idx = findEntryIndex(arr, payload);
      if (idx === -1) return;
      arr.splice(idx, 1);
      sanitizeMediaRecord(doc, qid);
      commitMessage = `Removed consumption #${idx} for ${qid}`;
      changed = true;
    } else if (intentType === 'addQueueVote') {
      const key = ensureMediaEntry(doc, qid);
      const qName = payload.queueName;
      if (!doc.media[key]['queue-votes'][qName]) doc.media[key]['queue-votes'][qName] = [];
      const entry = { when: new Date().toISOString(), note: payload.note || '' };
      if (author) entry.by = author;
      doc.media[key]['queue-votes'][qName].push(entry);
      sanitizeMediaRecord(doc, qid, payload.meta);
      commitMessage = `Added new queue vote (${qName}) for ${qid}`;
      changed = true;
    } else if (intentType === 'removeQueueVote') {
      const key = 'http://www.wikidata.org/entity/' + qid;
      const arr = doc.media?.[key]?.['queue-votes']?.[payload.queueName];
      const idx = findEntryIndex(arr, payload);
      if (idx === -1) return;
      arr.splice(idx, 1);
      sanitizeMediaRecord(doc, qid);
      commitMessage = `Removed queue vote #${idx} from (${payload.queueName}) for ${qid}`;
      changed = true;
    } else if (intentType === 'addQueue') {
      const clean = String(payload.queueName || '').trim();
      if (!clean) return;
      if (!Array.isArray(doc.meta.queues)) doc.meta.queues = [];
      if (doc.meta.queues.includes(clean)) return;
      doc.meta.queues.push(clean);
      commitMessage = `Added new queue: ${clean}`;
      changed = true;
    } else {
      throw new Error(`Unknown intent: ${intentType}`);
    }

    if (!changed) return;
    await pfs.writeFile(filePath, JSON.stringify(doc, null, 2) + '\n', 'utf8');
    await commitRepoUnlocked(repoDesc, commitMessage, login);
    await rebuildMergedData('mutation', repoDesc.slug, qid || null);
  });

  if (changed) {
    // Phase 2: async remote sync (never blocks local commit or tab UI!)
    scheduleBackgroundSync(repoDesc);
  }
  return { ok: true, changed, rev: stateRev };
}

// ---------- RPC Dispatcher ----------
self.onconnect = (event) => {
  const port = event.ports[0];
  ports.add(port);

  port.onmessage = async (ev) => {
    const msg = ev.data || {};
    const { id, method, payload } = msg;
    const reply = (ok, dataOrErr) => {
      if (id == null) return;
      try {
        port.postMessage(ok ? { id, ok: true, data: dataOrErr } : { id, ok: false, error: dataOrErr });
      } catch {
        ports.delete(port);
      }
    };

    try {
      if (method === 'hello' || method === 'setConfig') {
        if (payload && typeof payload === 'object') {
          if (payload.gitTransport) workerConfig.gitTransport = payload.gitTransport;
          if (payload.wispUrl !== undefined) workerConfig.wispUrl = payload.wispUrl;
          if (payload.loginFallback !== undefined) workerConfig.loginFallback = payload.loginFallback;
          if (Array.isArray(payload.localImports)) workerConfig.localImports = payload.localImports;
          if (Array.isArray(payload.mountedReposCache) && payload.mountedReposCache.length > 0 && mountedRepos.length === 0) {
            workerConfig.mountedReposCache = payload.mountedReposCache;
            mountedRepos = payload.mountedReposCache;
          }
        }
        if (stateRev === 0) {
          const ts0 = Date.now();
          const snap = await readWorkerSnapshot();
          if (snap && snap.mergedData && Array.isArray(snap.mountedRepos) && snap.mountedRepos.length > 0) {
            mergedData = snap.mergedData;
            cachedQueueChoices = Array.isArray(snap.queueChoices) ? snap.queueChoices : [];
            if (mountedRepos.length === 0) mountedRepos = snap.mountedRepos;
            lastLoadError = snap.loadError || null;
            stateRev = 1;
            emitDiag(`WORKER warm-snap: ${Date.now() - ts0}ms (${Object.keys(mergedData?.media || {}).length} items, ${mountedRepos.length} repos, 0ms LightningFS!)`);
          } else {
            await rebuildMergedData('init');
          }
        }
        reply(true, {
          rev: stateRev,
          tabCount: ports.size,
          workerAgeMs: Date.now() - workerBootAt,
          mountedRepos,
          repoStatuses,
          lastStatus,
          lastLoadError,
          gitLog: gitLog.slice(-100),
        });
        return;
      }

      if (method === 'getState') {
        if (stateRev === 0 || payload?.forceReload) {
          await rebuildMergedData('init');
        }
        reply(true, {
          rev: stateRev,
          tabCount: ports.size,
          data: mergedData,
          mountedRepos,
          loadError: lastLoadError,
        });
        return;
      }

      if (method === 'getEntitySlice') {
        if (stateRev === 0 || payload?.forceReload) {
          await rebuildMergedData('init');
        }
        const qid = payload?.qid || '';
        const key = qid ? ('http://www.wikidata.org/entity/' + qid) : '';
        const record = (key && mergedData?.media?.[key]) ? mergedData.media[key] : null;
        reply(true, {
          rev: stateRev,
          tabCount: ports.size,
          qid,
          record,
          queueChoices: cachedQueueChoices,
          mountedRepos,
          mediaCount: Object.keys(mergedData?.media || {}).length,
          queueCount: (mergedData?.meta?.queues || []).length,
          loadError: lastLoadError,
        });
        return;
      }

      if (method === 'syncSettings') {
        const res = await syncSettingsRepoInWorker({ force: Boolean(payload?.force) });
        reply(true, res);
        return;
      }

      if (method === 'intent') {
        const res = await handleIntent(payload?.intentType, payload?.args || {});
        reply(true, res);
        return;
      }

      if (method === 'syncAll') {
        const repos = await syncAllRepos({ force: Boolean(payload?.force) });
        reply(true, { rev: stateRev, repos });
        return;
      }

      if (method === 'disconnect') {
        ports.delete(port);
        if (ports.size === 0) {
          // Immediately release LightningFS's internal navigator.locks("repoFS_lock") so a reloading tab
          // never waits ~500ms for Chrome's worker teardown grace period!
          try { await pfs._deactivate?.(); } catch {}
        }
        reply(true, { ok: true });
        return;
      }

      reply(false, `Unknown worker method: ${method}`);
    } catch (err) {
      reply(false, err?.message || String(err));
    }
  };

  port.start();
};
