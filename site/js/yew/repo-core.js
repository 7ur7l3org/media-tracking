// site/js/yew/repo-core.js
// Single authoritative Git + LightningFS + Wisp+TLS + Settings + Data Merge engine.
// Pure ES module with ZERO SharedWorker/window globals:
//   - Hosted inside SharedWorker by repo-worker.js (Chrome / Firefox / Edge)
//   - Hosted in-tab via the exact same RPC interface by repo-client.js ONLY if SharedWorker is absent (iOS Safari)
// Architecture: tab intents -> local IndexedDB git clone (instant commit) -> async git remote sync.

import * as reposMod from './repos.js';
import * as wispMod from './wisp-http.js';
import * as githubAuthMod from './github-auth.js';

const CONTENT_SCHEMA_URL = 'https://ueue.7ur.it/schemas/ueue-content.schema.json';
const REPOS_ROOT = '/repos';
const SETTINGS_REPO_DIR = '/settings-repo';
const CONFIG_FILENAME = 'ueue-config.json';
const TVDB_COVERS_FILENAME = 'tvdb-covers.json';

export function createRepoCore({
  LightningFS,
  fsName = 'repoFS',
  ensureGitLoaded,
  getGit,
  getGitHttp,
  emit = () => {},
  getTabCount = () => 1,
}) {
  const fs = new LightningFS(fsName);
  const pfs = fs.promises;
  const workerBootAt = Date.now();
  let gitLoadedFlag = false;

  async function loadGit() {
    if (!gitLoadedFlag) {
      const t0 = Date.now();
      if (typeof globalThis.Buffer === 'undefined') {
        const bufMod = await import('../../external/buffer@6.0.3.mjs');
        globalThis.Buffer = bufMod.Buffer;
      }
      await ensureGitLoaded();
      gitLoadedFlag = true;
      const g = getGit();
      emitDiag(`WORKER loadGit: isomorphic-git@${g?.version?.() || '?'} (Buffer=${typeof globalThis.Buffer}, ${Date.now() - t0}ms)`);
    }
    return getGit();
  }

  // ---------- Authoritative State ----------
  const gitLog = [];
  const repoQueues = new Map();     // slug -> Promise chain
  const syncInFlight = new Map();   // slug -> Promise
  const syncPending = new Set();    // slug -> needs one follow-up sync after current in-flight finishes
  const divergedPrCache = new Map(); // `${slug}:${branch}` -> { number, url }
  const repoStatuses = {};          // slug -> status object
  const infoRefsCache = new Map();  // `${repoUrl}#${branch}` -> { etag, oid }
  let allSyncPromise = null;
  let lastAllSyncAt = 0;
  let settingsSyncPromise = null;
  let lastSettingsSyncAt = 0;
  let mountedRepos = [];
  let lastDag = { repos: [], edges: [], cycles: [] };
  let mergedData = { media: {}, meta: { queues: [], queueOwners: {}, repos: [] } };
  let cachedQueueChoices = [];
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

  function tsMs() {
    const d = new Date();
    const p = (n, w = 2) => String(n).padStart(w, '0');
    return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}`;
  }

  let lastWispErr = '';
  function emitDiag(line) {
    if (typeof line === 'string' && line.startsWith('WISP ERR ')) lastWispErr = line;
    emit({ type: 'diag', line, ts: tsMs() });
  }
  if (typeof globalThis !== 'undefined') {
    globalThis.__ueueWorkerDiag = emitDiag;
    globalThis.__ueueWorkerEmit = emit;
  }

  // ---------- Fast 0-dependency git ref reader (avoids parsing isomorphic-git on read-only / up-to-date loads) ----------
  async function readGitRefFast(dir, refPath) {
    try {
      const raw = (await pfs.readFile(`${dir}/.git/${refPath}`, 'utf8')).trim();
      if (/^[0-9a-f]{40}$/i.test(raw)) return raw;
      if (raw.startsWith('ref:')) return readGitRefFast(dir, raw.slice(4).trim());
    } catch {}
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
    if (loginData?.readOnlyShare) return;
    if (loginData?.storage === 'localStorage' || loginData?.storage === 'sessionStorage') {
      workerConfig.loginFallback = loginData;
      emit({ type: 'login-updated', login: loginData });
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
    emit({ type: 'login-updated', login: loginData });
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
        const doRefresh = async () => {
          // Re-read IndexedDB inside cross-context lock in case a tab already rotated the single-use refresh_token!
          const latest = await readStoredLogin();
          if (latest?.token && latest.expiresAt && Date.now() <= latest.expiresAt - 5 * 60_000) {
            return latest;
          }
          const cur = latest?.refreshToken ? latest : login;
          emitDiag('AUTH refreshing GitHub App token…');
          const tr0 = Date.now();
          const fresh = await githubAuthMod.refreshAccessToken(cur.refreshToken);
          emitDiag(`AUTH GitHub App token refreshed (${Date.now() - tr0}ms)`);
          const updated = {
            ...cur,
            token: fresh.token,
            expiresAt: fresh.expiresAt,
            refreshToken: fresh.refreshToken,
            refreshExpiresAt: fresh.refreshExpiresAt,
          };
          await saveStoredLogin(updated);
          return updated;
        };
        if (!refreshInFlight) {
          refreshInFlight = (
            typeof navigator !== 'undefined' && navigator.locks?.request
              ? navigator.locks.request('ueue-github-auth-refresh', doRefresh)
              : doRefresh()
          ).finally(() => { refreshInFlight = null; });
        }
        return await refreshInFlight;
      } catch (err) {
        pushStatus(`GitHub token refresh failed (${err?.message || err})`, true);
      }
    }
    return login;
  }

  // ---------- Logging & Status ----------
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
    const git = await loadGit();
    let branch = await git.currentBranch({ fs: pfs, dir, fullname: false });
    if (!branch) branch = 'unknown';
    let commit = await git.resolveRef({ fs: pfs, dir, ref: 'HEAD' });
    return `${branch} ${commit.slice(0, 7)}`;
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
    emit({ type: 'log', line, ts, rawMessage: `${prefix}${message}` });
  }

  function setRepoStatus(repoDesc, patch) {
    if (!repoDesc?.slug) return;
    const normalizedPatch = { ...patch };
    if (normalizedPatch.state === 'ok') {
      if (normalizedPatch.syncFailed === undefined) normalizedPatch.syncFailed = false;
      if (normalizedPatch.error === undefined) normalizedPatch.error = null;
    }
    repoStatuses[repoDesc.slug] = {
      ...(repoStatuses[repoDesc.slug] || {}),
      slug: repoDesc.slug,
      label: repoDesc.label || repoDesc.repo,
      mode: repoDesc.mode || 'rw',
      updatedAt: Date.now(),
      ...normalizedPatch,
    };
    emit({ type: 'repos-status', statuses: repoStatuses, dag: lastDag, mountedRepos });
  }

  function pushStatus(message, isError = false, color = null, logMessage = null, repoDesc = null) {
    let cls = 'warning';
    if (color === 'green' || (!color && !isError)) cls = 'success';
    else if (color === 'red' || isError) cls = 'error';
    const fullLog = logMessage || message;
    lastStatus = { message, cls, title: fullLog };
    emit({ type: 'status', status: lastStatus });
    if (repoDesc) {
      const prevState = repoStatuses[repoDesc.slug]?.state;
      const nextState = isError
        ? 'error'
        : (cls === 'success' ? (prevState === 'diverged' ? 'diverged' : 'ok') : (prevState === 'diverged' ? 'diverged' : 'syncing'));
      setRepoStatus(repoDesc, {
        state: nextState,
        message: fullLog,
        error: isError ? fullLog : null,
      });
    }
    appendLog(fullLog, repoDesc);
  }

  // ---------- Serialization (per-repo queue + navigator.locks for cross-context safety) ----------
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
  function getGitHttpOptions(login) {
    if (workerConfig.gitTransport === 'wisp') {
      const url = workerConfig.wispUrl || wispMod.getDefaultWispUrl();
      return { http: wispMod.createWispGitHttp(url), corsProxy: '' };
    }
    return { http: getGitHttp(), corsProxy: login?.corsProxy || '' };
  }

  function getPipeLabels(login) {
    const authTag = login?.authType === 'github-app' ? 'github-app' : 'pat';
    if (workerConfig.gitTransport === 'wisp') {
      const loc = globalThis.location || { protocol: 'https:', host: 'ueue.7ur.it' };
      const url = workerConfig.wispUrl || `${loc.protocol === 'https:' ? 'wss:' : 'ws:'}//${loc.host}/api/wisp`;
      return { short: 'wisp+tls', full: `wisp+tls (${url}) [${authTag}]` };
    }
    return { short: 'cors', full: `cors (${login?.corsProxy || 'none'}) [${authTag}]` };
  }

  function getAuthObj(login) {
    if (!login?.token) return undefined;
    return { username: 'x-access-token', password: login.token, oauth2format: 'github' };
  }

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
      let res;
      if (workerConfig.gitTransport === 'wisp') {
        const wUrl = workerConfig.wispUrl || wispMod.getDefaultWispUrl();
        res = await wispMod.wispFetch(infoUrl, { method: 'GET', headers }, wUrl);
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
      const raw = await pfs.readFile(`${SETTINGS_REPO_DIR}/${CONFIG_FILENAME}`, 'utf8');
      const cfg = JSON.parse(raw);
      if (Array.isArray(cfg?.imports) && cfg.imports.length > 0) return cfg.imports;
    } catch {}
    return [];
  }

  async function getEffectiveMountedRepos(login = null) {
    const l = login || await readStoredLogin();
    if (l?.readOnlyShare && Array.isArray(l.shareRepos) && l.shareRepos.length > 0) {
      return l.shareRepos.map((u) => {
        try {
          const p = reposMod.parseRepoUrl(u);
          return {
            ...p,
            key: p.url.toLowerCase(),
            branch: '',
            label: p.repo,
            mode: 'ro',
            file: 'ueue-media-tracking.json',
            authorName: '',
            enabled: true,
            depth: 0,
            importedBy: 'share',
          };
        } catch { return null; }
      }).filter(Boolean);
    }
    if (mountedRepos.length > 0) return mountedRepos;
    if (Array.isArray(workerConfig.mountedReposCache) && workerConfig.mountedReposCache.length > 0) {
      mountedRepos = workerConfig.mountedReposCache;
      return mountedRepos;
    }
    const cfgImports = (Array.isArray(workerConfig.localImports) && workerConfig.localImports.length > 0)
      ? workerConfig.localImports
      : await readAccountSettingsImports();
    if (cfgImports.length > 0) {
      return cfgImports
        .map(e => { try { return reposMod.normalizeImportEntry(e); } catch { return null; } })
        .filter(Boolean);
    }
    if (l?.repo) {
      try {
        const p = reposMod.parseRepoUrl(l.repo);
        return [{
          ...p,
          key: p.url.toLowerCase(),
          branch: '',
          label: p.repo,
          mode: l.readOnlyShare ? 'ro' : 'rw',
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
    const repoDocs = [];
    const errors = [];
    let readMsTotal = 0;
    let parseMsTotal = 0;
    let totalBytes = 0;

    if (reason === 'init') {
      let preLocks = 'n/a';
      try {
        const q = await navigator.locks?.query?.();
        if (q) preLocks = `held=[${(q.held || []).map(l => l.name).join(',')}] pending=[${(q.pending || []).map(l => l.name).join(',')}]`;
      } catch {}
      const ta0 = Date.now();
      try { await pfs._activate?.(); } catch {}
      const actMs = Date.now() - ta0;
      let postLocks = 'n/a';
      try {
        const q2 = await navigator.locks?.query?.();
        if (q2) postLocks = `held=[${(q2.held || []).map(l => l.name).join(',')}]`;
      } catch {}
      emitDiag(`WORKER lfs-probe: pre(${preLocks}) -> _activate=${actMs}ms -> post(${postLocks})`);
    }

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
    emitDiag(`WORKER rebuild(${reason}): total=${totalMs}ms (login=${tLogin - tStart}ms, read=${readMsTotal}ms [${Math.round(totalBytes / 1024)}KB], parse=${parseMsTotal}ms, merge=${mergeMs}ms, queues=${queuesMs}ms) root=[${rootEntries}]`);

    stateRev++;
    if (reason !== 'init') {
      emit({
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

  async function commitRepoUnlocked(repoDesc, commitMessage, login, { requireCommit = false } = {}) {
    if (repoDesc.mode === 'ro') return { committed: false, oid: null };
    const git = await loadGit();
    const dir = getRepoDir(repoDesc);
    const fileName = repoDesc.file || 'ueue-media-tracking.json';
    try {
      await pfs.stat(`${dir}/${fileName}`);
    } catch (statErr) {
      if (requireCommit) throw new Error(`Cannot commit ${fileName}: file missing (${statErr?.message || statErr})`);
      return { committed: false, oid: null };
    }
    const tAdd0 = Date.now();
    try {
      await git.add({ fs: pfs, dir, filepath: fileName });
    } catch (addErr) {
      const frame = String(addErr?.stack || '').split('\n').slice(0, 3).map(s => s.trim()).join(' | ');
      emitDiag(`WORKER commit ERR git.add(${fileName}): ${addErr?.message || addErr}${frame ? ` [${frame}]` : ''}`);
      throw addErr;
    }
    const statusMatrix = await git.statusMatrix({ fs: pfs, dir });
    const fileRows = statusMatrix.filter(r => r[0] === fileName);
    const hasStaged = statusMatrix.some(([, head, workdir, stage]) => head !== stage || head !== workdir);
    if (!hasStaged) {
      emitDiag(`WORKER commit skipped: no staged changes for ${fileName} (add=${Date.now() - tAdd0}ms, rows=${JSON.stringify(fileRows)})`);
      if (requireCommit) {
        throw new Error(`git.add(${fileName}) produced no staged diff (HEAD unchanged, rows=${JSON.stringify(fileRows)})`);
      }
      return { committed: false, oid: null };
    }

    const authorName = (repoDesc.authorName || login?.user?.login || 'ueue').trim();
    const authorEmail = `${authorName}@users.noreply.github.com`;
    const tCommit0 = Date.now();
    const oid = await git.commit({
      fs: pfs,
      dir,
      message: commitMessage,
      author: { name: authorName, email: authorEmail },
    });
    const shortOid = (oid || '').slice(0, 7);
    const verifiedHead = await readGitHeadFast(dir);
    emitDiag(`WORKER commit OK: ${repoDesc.slug} ${shortOid} (add=${tCommit0 - tAdd0}ms, commit=${Date.now() - tCommit0}ms, verifiedHead=${verifiedHead?.oid?.slice(0, 7) || 'null'})`);
    if (requireCommit && verifiedHead?.oid && oid && verifiedHead.oid !== oid) {
      throw new Error(`Post-commit HEAD verification mismatch: expected ${shortOid}, got ${verifiedHead.oid.slice(0, 7)}`);
    }
    pushStatus(`committed (${shortOid}), pushing…`, false, null, `committed ${shortOid}: ${commitMessage}`, repoDesc);
    return { committed: true, oid };
  }

  async function cloneOrFetchRepo(repoDesc, login) {
    await ensureReposRoot();
    const dir = getRepoDir(repoDesc);
    const authObj = getAuthObj(login);
    const onAuth = authObj ? () => authObj : undefined;
    const httpOpts = getGitHttpOptions(login);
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
      const git = await loadGit();
      const currentOrigin = await git.getConfig({ fs: pfs, dir, path: 'remote.origin.url' }).catch(() => '');
      if (currentOrigin && currentOrigin.replace(/\.git$/, '') !== repoDesc.url.replace(/\.git$/, '')) {
        await enqueueRepo(repoDesc.slug, () => git.setConfig({ fs: pfs, dir, path: 'remote.origin.url', value: repoDesc.url }));
      }
      // Network fetch runs OUTSIDE ueue-git-lock so a slow/hung Wisp socket NEVER blocks local commits!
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
      // Short local-only critical section (~5ms) to fast-forward HEAD & working tree safely
      const updated = await enqueueRepo(repoDesc.slug, async () => {
        const localHead = await git.resolveRef({ fs: pfs, dir, ref: 'HEAD' }).catch(() => null);
        const remoteHead = await git.resolveRef({ fs: pfs, dir, ref: `origin/${primary}` }).catch(() => null);
        emitDiag(`WORKER fetch-result ${repoName}: branch=${primary} local=${localHead?.slice(0, 7) || 'null'} origin=${remoteHead?.slice(0, 7) || 'null'}`);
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
            emitDiag(`WORKER fetch-ff-check ${repoName}: localHasRemote=${localHasRemote} remoteHasLocal=${remoteHasLocal} mode=${repoDesc.mode}`);
            if (remoteHasLocal || repoDesc.mode === 'ro') {
              await git.checkout({ fs: pfs, dir, ref: primary, force: true }).catch(() => {});
              await git.writeRef({ fs: pfs, dir, ref: `refs/heads/${primary}`, value: remoteHead, force: true });
              await git.checkout({ fs: pfs, dir, ref: primary, force: true });
              pushStatus(`updated ${repoName}`, false, 'green', `fast-forwarded ${repoName} to ${remoteHead.slice(0, 7)}`, repoDesc);
              return true;
            }
          }
        }
        return false;
      });
      if (!updated) {
        setRepoStatus(repoDesc, { state: 'ok', message: repoDesc.mode === 'ro' ? 'fetched' : 'up to date', error: null });
      }
      return updated;
    }

    const git = await loadGit();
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

  async function deleteUndivergedSessionBranch(repoDesc, branchName, login) {
    if (!login?.token || !branchName || !branchName.includes('-session-')) return;
    const apiUrl = `https://api.github.com/repos/${repoDesc.owner}/${repoDesc.repo}/git/refs/heads/${encodeURIComponent(branchName)}`;
    try {
      const res = await fetch(apiUrl, {
        method: 'DELETE',
        headers: { Authorization: `token ${login.token}`, Accept: 'application/vnd.github.v3+json' },
      });
      if (res.ok || res.status === 404) {
        emitDiag(`WORKER deleted remote session branch ${repoDesc.owner}/${repoDesc.repo}:${branchName} (${res.status})`);
        try {
          const git = await loadGit();
          await enqueueRepo(repoDesc.slug, () => git.deleteBranch({ fs: pfs, dir: getRepoDir(repoDesc), ref: branchName }));
          emitDiag(`WORKER deleted local session branch ${branchName}`);
        } catch {}
      }
    } catch {}
  }

  async function getOrCreatePRForBranch(repoDesc, branch, primaryBranch, login) {
    const cacheKey = `${repoDesc.slug}:${branch}`;
    if (divergedPrCache.has(cacheKey)) return divergedPrCache.get(cacheKey);
    if (!login?.token) return null;
    const { owner, repo } = repoDesc;
    const headers = {
      Authorization: `token ${login.token}`,
      Accept: 'application/vnd.github.v3+json',
    };
    const prListUrl = `https://api.github.com/repos/${owner}/${repo}/pulls?head=${encodeURIComponent(`${owner}:${branch}`)}&base=${encodeURIComponent(primaryBranch)}&state=open&_=${Date.now()}`;
    const listRes = await fetch(prListUrl, { headers });
    if (!listRes.ok) throw new Error(`Failed to list PRs (${listRes.status})`);
    const list = await listRes.json();
    let pr = Array.isArray(list) && list.length > 0 ? list[0] : null;
    if (!pr) {
      const createRes = await fetch(`https://api.github.com/repos/${owner}/${repo}/pulls`, {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: `Merge diverged changes from ${branch} into ${primaryBranch}`,
          head: branch,
          base: primaryBranch,
          body: 'Automatically created PR to merge diverged changes.',
        }),
      });
      if (!createRes.ok) {
        const errTxt = await createRes.text().catch(() => '');
        if (errTxt.includes('already exists')) {
          const retry = await fetch(prListUrl, { headers }).then(r => r.ok ? r.json() : []);
          pr = Array.isArray(retry) && retry.length > 0 ? retry[0] : null;
        } else {
          throw new Error(`Failed to create PR (${createRes.status}): ${errTxt.slice(0, 160)}`);
        }
      } else {
        pr = await createRes.json();
      }
    }
    if (pr?.number) {
      const info = {
        number: pr.number,
        url: `https://github.com/${owner}/${repo}/pull/${pr.number}/conflicts`,
      };
      divergedPrCache.set(cacheKey, info);
      return info;
    }
    return null;
  }

  async function reportDivergedBranch(repoDesc, branch, primary, login) {
    let pr = null;
    let prError = '';
    try {
      pr = await getOrCreatePRForBranch(repoDesc, branch, primary, login);
    } catch (e) {
      prError = e?.message || String(e);
    }
    setRepoStatus(repoDesc, {
      state: 'diverged',
      branch,
      primary,
      prNumber: pr?.number || null,
      prUrl: pr?.url || `https://github.com/${repoDesc.owner}/${repoDesc.repo}/compare/${encodeURIComponent(primary)}...${encodeURIComponent(branch)}`,
      prError,
      message: `diverged -> ${branch}`,
    });
  }

  async function pushOrDivergeRepo(repoDesc, login) {
    if (repoDesc.mode === 'ro') return;
    const dir = getRepoDir(repoDesc);
    const primary = await detectPrimaryBranch(repoDesc);
    const repoName = repoDesc.label || repoDesc.repo || 'repo';
    const fastHead = await readGitHeadFast(dir);
    const fastRemotePrimary = await readGitRefFast(dir, `refs/remotes/origin/${primary}`);
    const fastRemoteCur = fastHead?.branch
      ? await readGitRefFast(dir, `refs/remotes/origin/${fastHead.branch}`)
      : null;
    if (fastHead?.oid && fastRemotePrimary && fastHead.branch === primary && fastHead.oid === fastRemotePrimary) {
      emitDiag(`WORKER push-check ${repoName}: clean (${primary}@${fastHead.oid.slice(0, 7)} == origin/${primary})`);
      if (repoStatuses[repoDesc.slug]?.state === 'diverged' || repoStatuses[repoDesc.slug]?.syncFailed) {
        setRepoStatus(repoDesc, { state: 'ok', syncFailed: false, branch: primary, primary, prNumber: null, prUrl: '', prError: '', message: 'up to date' });
      }
      return;
    }
    emitDiag(`WORKER push-check ${repoName}: ahead/diverged (head=${fastHead?.branch || '?'}@${fastHead?.oid?.slice(0, 7) || 'null'}, origin/${fastHead?.branch || '?'}=${fastRemoteCur?.slice(0, 7) || 'none'}, origin/${primary}=${fastRemotePrimary?.slice(0, 7) || 'none'})`);
    const git = await loadGit();
    let currentBranch = await git.currentBranch({ fs: pfs, dir, fullname: false }) || primary;
    const localHead = await git.resolveRef({ fs: pfs, dir, ref: 'HEAD' }).catch(() => null);
    const remoteHead = await git.resolveRef({ fs: pfs, dir, ref: `origin/${primary}` }).catch(() => null);
    const remoteCurHead = await git.resolveRef({ fs: pfs, dir, ref: `origin/${currentBranch}` }).catch(() => null);
    if (!localHead) {
      emitDiag(`WORKER push-check ${repoName}: no local HEAD, aborting push`);
      return;
    }
    if (currentBranch === primary && localHead === remoteHead) return;

    if (currentBranch.includes('-session-') && remoteHead) {
      let merged = false;
      try { merged = await git.isDescendent({ fs: pfs, dir, oid: remoteHead, ancestor: localHead }); } catch {}
      if (merged) {
        const oldSession = currentBranch;
        await enqueueRepo(repoDesc.slug, async () => {
          await git.writeRef({ fs: pfs, dir, ref: `refs/heads/${primary}`, value: remoteHead, force: true });
          await git.checkout({ fs: pfs, dir, ref: primary, force: true });
        });
        await deleteUndivergedSessionBranch(repoDesc, oldSession, login).catch(() => {});
        setRepoStatus(repoDesc, { state: 'ok', branch: primary, primary, prNumber: null, prUrl: '', prError: '', message: 'up to date' });
        pushStatus(`re-aligned ${repoName} to ${primary}`, false, 'green', `merged session branch ${oldSession} -> ${primary}@${remoteHead.slice(0, 7)}`, repoDesc);
        return;
      }
      // If our session branch is strictly ahead of origin/<primary> (e.g. after a transient push race),
      // fast-forward <primary> back to localHead so we heal off the session branch automatically!
      let aheadOfPrimary = false;
      try { aheadOfPrimary = await git.isDescendent({ fs: pfs, dir, oid: localHead, ancestor: remoteHead }); } catch {}
      if (aheadOfPrimary) {
        const oldSession = currentBranch;
        await enqueueRepo(repoDesc.slug, async () => {
          await git.writeRef({ fs: pfs, dir, ref: `refs/heads/${primary}`, value: localHead, force: true });
          await git.checkout({ fs: pfs, dir, ref: primary, force: true });
        });
        currentBranch = primary;
        await deleteUndivergedSessionBranch(repoDesc, oldSession, login).catch(() => {});
        pushStatus(`re-aligning ${repoName} to ${primary}…`, false, null, `fast-forwarding ${oldSession} -> ${primary}@${localHead.slice(0, 7)} (ahead of origin/${primary}@${remoteHead.slice(0, 7)})`, repoDesc);
      } else if (remoteCurHead && localHead === remoteCurHead) {
        // Truly diverged session branch that is already pushed to origin/<sessionBranch> — ensure PR + banner exist, do NOT re-push forever!
        emitDiag(`WORKER push-check ${repoName}: session branch already pushed (${currentBranch}@${localHead.slice(0, 7)} == origin/${currentBranch}, origin/${primary}=${remoteHead.slice(0, 7)})`);
        await reportDivergedBranch(repoDesc, currentBranch, primary, login);
        return;
      }
    }

    let headSubject = '';
    try {
      const c = await git.readCommit({ fs: pfs, dir, oid: localHead });
      headSubject = String(c?.commit?.message || '').split('\n')[0].trim();
    } catch {}

    const authObj = getAuthObj(login);
    const onAuth = authObj ? () => authObj : undefined;
    const httpOpts = getGitHttpOptions(login);
    const pipe = getPipeLabels(login);
    const why = `origin/${currentBranch}=${(currentBranch === primary ? remoteHead : remoteCurHead)?.slice(0, 7) || 'none'}${currentBranch !== primary ? `, origin/${primary}=${remoteHead?.slice(0, 7) || 'none'}` : ''}`;

    // Network push runs OUTSIDE ueue-git-lock so local commits never block on a slow/hung push!
    const markPushSucceeded = async () => {
      await enqueueRepo(repoDesc.slug, () =>
        git.writeRef({ fs: pfs, dir, ref: `refs/remotes/origin/${currentBranch}`, value: localHead, force: true })
      ).catch(() => {});
      if (currentBranch.includes('-session-')) {
        await reportDivergedBranch(repoDesc, currentBranch, primary, login);
      } else {
        setRepoStatus(repoDesc, { state: 'ok', syncFailed: false, branch: currentBranch, primary, prNumber: null, prUrl: '', prError: '', message: 'pushed' });
      }
      pushStatus(`pushed ${repoName} (${localHead.slice(0, 7)})`, false, 'green', `pushed ${repoName} (${currentBranch}@${localHead.slice(0, 7)}${headSubject ? ` "${headSubject}"` : ''})`, repoDesc);
    };

    const runPushOnce = async () => {
      const tPush0 = Date.now();
      const pushRes = await git.push({
        fs: pfs,
        ...httpOpts,
        dir,
        remote: 'origin',
        ref: currentBranch,
        onAuth,
      });
      emitDiag(`WORKER push-res ${repoName}: ok=${pushRes?.ok} err=${pushRes?.error || 'none'} refs=${JSON.stringify(pushRes?.refs || {})} (${Date.now() - tPush0}ms)`);
      if (pushRes && pushRes.ok === false) {
        throw new Error(pushRes.error || `git.push rejected: ${JSON.stringify(pushRes.refs || pushRes)}`);
      }
    };

    const isAuthOrPermError = (m) => /\b(401|403|404)\b|Unauthorized|Forbidden|Authentication/i.test(m);
    const isNonFFError = (m) => /non-fast-forward|not a simple fast-forward|Updates were rejected/i.test(m);

    pushStatus(`pushing ${repoName} (${localHead.slice(0, 7)})…`, false, null, `pushing ${repoDesc.url} (${currentBranch}@${localHead.slice(0, 7)}${headSubject ? ` "${headSubject}"` : ''}; ${why}) via ${pipe.full}…`, repoDesc);
    try {
      await runPushOnce();
      await markPushSucceeded();
    } catch (err) {
      let activeErr = err;
      let msg = activeErr?.message || String(activeErr);
      // If GitHub says "cannot lock ref ... is at <localHead>", our exact commit already landed on origin!
      if (localHead && msg.includes(`is at ${localHead}`)) {
        emitDiag(`WORKER push already landed on origin (${currentBranch}@${localHead.slice(0, 7)})`);
        await markPushSucceeded();
        return;
      }

      // On transient transport/stream error (NOT non-FF and NOT auth/404):
      // 1. Check origin first — if the commit already landed (e.g. response tail dropped), finish cleanly!
      // 2. Otherwise reset the Wisp client and retry the push once cleanly before ever surfacing an error.
      if (!isNonFFError(msg) && !isAuthOrPermError(msg)) {
        emitDiag(`WORKER push transient ERR ${repoName}: ${msg}${lastWispErr ? ` [${lastWispErr}]` : ''} — verifying remote head…`);
        const remoteNow = await fastCheckRemoteHead(repoDesc.url, currentBranch, login).catch(() => null);
        if (remoteNow?.oid && remoteNow.oid === localHead) {
          emitDiag(`WORKER push verified landed on origin (${currentBranch}@${localHead.slice(0, 7)}) after transient error`);
          await markPushSucceeded();
          return;
        }
        try {
          if (workerConfig.gitTransport === 'wisp') wispMod.resetClient();
          emitDiag(`WORKER push retry ${repoName} (${currentBranch}@${localHead.slice(0, 7)}) after transient error`);
          await runPushOnce();
          await markPushSucceeded();
          return;
        } catch (retryErr) {
          activeErr = retryErr;
          msg = activeErr?.message || String(activeErr);
          if (localHead && msg.includes(`is at ${localHead}`)) {
            emitDiag(`WORKER push retry already landed on origin (${currentBranch}@${localHead.slice(0, 7)})`);
            await markPushSucceeded();
            return;
          }
          // One final remote check in case the retry landed right before a response-tail drop
          const remoteAfterRetry = await fastCheckRemoteHead(repoDesc.url, currentBranch, login).catch(() => null);
          if (remoteAfterRetry?.oid && remoteAfterRetry.oid === localHead) {
            emitDiag(`WORKER push retry verified landed on origin (${currentBranch}@${localHead.slice(0, 7)})`);
            await markPushSucceeded();
            return;
          }
        }
      }

      emitDiag(`WORKER push ERR ${repoName}: ${msg}${lastWispErr ? ` [${lastWispErr}]` : ''}`);
      // Only diverge to a -session- branch on genuine non-fast-forward rejection (never on transient cannot-lock-ref / network blips)
      if (!isNonFFError(msg) || currentBranch.includes('-session-')) {
        if (lastWispErr && !msg.includes('WISP ERR')) {
          const wrapped = new Error(`${msg} (${lastWispErr})`);
          wrapped.cause = activeErr;
          throw wrapped;
        }
        throw activeErr;
      }
      const sessionBranch = `${primary}-session-${Date.now()}`;
      await enqueueRepo(repoDesc.slug, () => git.branch({ fs: pfs, dir, ref: sessionBranch, checkout: true }));
      pushStatus(`diverged: pushing ${sessionBranch}…`, false, 'orange', `non-ff push on ${primary} (${msg}), diverged to ${sessionBranch}`, repoDesc);
      const pushRes2 = await git.push({
        fs: pfs,
        ...httpOpts,
        dir,
        remote: 'origin',
        ref: sessionBranch,
        onAuth,
      });
      emitDiag(`WORKER push-res(diverged) ${repoName}: ok=${pushRes2?.ok} err=${pushRes2?.error || 'none'}`);
      if (pushRes2 && pushRes2.ok === false) {
        setRepoStatus(repoDesc, { state: 'error', syncFailed: true, error: pushRes2.error || 'diverged push rejected', message: 'SYNC FAILED! LOCAL ONLY!' });
        throw new Error(pushRes2.error || `diverged git.push rejected`);
      }
      await enqueueRepo(repoDesc.slug, () =>
        git.writeRef({ fs: pfs, dir, ref: `refs/remotes/origin/${sessionBranch}`, value: localHead, force: true })
      ).catch(() => {});
      await reportDivergedBranch(repoDesc, sessionBranch, primary, login);
      pushStatus(`pushed diverged branch ${sessionBranch}`, false, 'orange', `pushed ${sessionBranch}@${localHead.slice(0, 7)} (PR opened on GitHub)`, repoDesc);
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

  async function isWorktreeDirtyFast(repoDesc) {
    if (repoDesc.mode === 'ro') return { dirty: false, reason: 'ro' };
    const dir = getRepoDir(repoDesc);
    try {
      await pfs.stat(`${dir}/.ueue-dirty`);
      return { dirty: true, reason: 'dirty-marker' };
    } catch {}
    const fileName = repoDesc.file || 'ueue-media-tracking.json';
    try {
      const [fStat, idxStat] = await Promise.all([
        pfs.stat(`${dir}/${fileName}`),
        pfs.stat(`${dir}/.git/index`),
      ]);
      if ((fStat.mtimeMs || 0) > (idxStat.mtimeMs || 0)) {
        return { dirty: true, reason: `mtime(${fStat.mtimeMs}>${idxStat.mtimeMs})` };
      }
      return { dirty: false, reason: 'clean-mtime' };
    } catch {
      return { dirty: false, reason: 'no-index' };
    }
  }

  async function syncSingleRepo(repoDesc, login) {
    if (syncInFlight.has(repoDesc.slug)) return syncInFlight.get(repoDesc.slug);
    const repoName = repoDesc.label || repoDesc.repo || 'repo';
    const p = (async () => {
      try {
        if (repoDesc.mode !== 'ro') {
          const dirtyCheck = await isWorktreeDirtyFast(repoDesc);
          if (dirtyCheck.dirty || gitLoadedFlag) {
            emitDiag(`WORKER dirty-check ${repoName}: ${dirtyCheck.dirty ? `DIRTY (${dirtyCheck.reason})` : 'checking (git loaded)'}`);
            const res = await enqueueRepo(repoDesc.slug, () => commitRepoUnlocked(repoDesc, 'Auto-commit local changes', login));
            if (res?.committed) {
              try { await pfs.unlink(`${getRepoDir(repoDesc)}/.ueue-dirty`); } catch {}
            }
          }
        }
        const updated = await cloneOrFetchRepo(repoDesc, login);
        if (repoDesc.mode !== 'ro') {
          await pushOrDivergeRepo(repoDesc, login);
        }
        return updated;
      } catch (err) {
        if (isMissingGitObjectError(err)) {
          pushStatus(`recovering ${repoName} (missing git object)…`, false, 'orange', `missing git object (${err?.message || err}) — re-cloning ${repoName}…`, repoDesc);
          const dir = getRepoDir(repoDesc);
          await enqueueRepo(repoDesc.slug, async () => {
            await rmRecursive(dir);
            try { await pfs.rmdir(dir); } catch {}
          });
          await cloneOrFetchRepo(repoDesc, login);
          return true;
        }
        setRepoStatus(repoDesc, { state: 'error', syncFailed: repoDesc.mode !== 'ro', error: err?.message || String(err), message: `sync error: ${err?.message || err}` });
        pushStatus(`sync error (${repoName}): ${err?.message || err}`, true, null, null, repoDesc);
        return false;
      }
    })().finally(() => { syncInFlight.delete(repoDesc.slug); });
    syncInFlight.set(repoDesc.slug, p);
    return p;
  }

  function scheduleBackgroundSync(repoDesc) {
    if (!repoDesc?.slug) return;
    if (syncInFlight.has(repoDesc.slug)) {
      if (!syncPending.has(repoDesc.slug)) {
        syncPending.add(repoDesc.slug);
        emitDiag(`WORKER bg-sync ${repoDesc.slug}: already in-flight, queued 1 follow-up sync`);
        syncInFlight.get(repoDesc.slug).finally(() => {
          if (syncPending.delete(repoDesc.slug)) scheduleBackgroundSync(repoDesc);
        });
      }
      return;
    }
    emitDiag(`WORKER bg-sync ${repoDesc.slug}: starting async remote push/sync`);
    const bgPromise = (async () => {
      const login = await getValidLogin();
      if (!login?.token) {
        emitDiag(`WORKER bg-sync ${repoDesc.slug}: aborted (no login token)`);
        return false;
      }
      // Run sync body directly inside syncInFlight slot so no second bg-sync can race during getValidLogin()!
      syncInFlight.delete(repoDesc.slug);
      const updated = await syncSingleRepo(repoDesc, login);
      if (updated) await rebuildMergedData('sync', repoDesc.slug);
      return updated;
    })().catch((err) => {
      emitDiag(`WORKER bg-sync ERR ${repoDesc.slug}: ${err?.message || err}`);
      pushStatus(`push error (${repoDesc.label || repoDesc.repo}): ${err?.message || err}`, true, null, null, repoDesc);
      return false;
    }).finally(() => {
      if (syncInFlight.get(repoDesc.slug) === bgPromise) syncInFlight.delete(repoDesc.slug);
    });
    syncInFlight.set(repoDesc.slug, bgPromise);
  }

  async function readLocalRepoConfig(repoDesc) {
    try {
      const raw = await pfs.readFile(`${getRepoDir(repoDesc)}/${CONFIG_FILENAME}`, 'utf8');
      return JSON.parse(raw);
    } catch { return null; }
  }

  // ---------- Account Settings Repo Operations ----------
  async function syncSettingsRepo({ force = false } = {}) {
    if (settingsSyncPromise) {
      emitDiag('WORKER syncSettings: joining already in-flight sync');
      return settingsSyncPromise;
    }
    settingsSyncPromise = (async () => {
      const login = await getValidLogin();
      const settingsRepo = login?.settingsRepo;
      if (!settingsRepo || !login?.token) return { config: null, tvdbCovers: null };

      const dir = SETTINGS_REPO_DIR;
      const httpOpts = getGitHttpOptions(login);
      const authObj = getAuthObj(login);
      const onAuth = authObj ? () => authObj : undefined;

      let exists = false;
      try { await pfs.stat(`${dir}/.git`); exists = true; } catch {}
      try {
        if (!exists) {
          const git = await loadGit();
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
            const git = await loadGit();
            pushStatus('fetching settings…', false, null, '[settings] Fetching settings…');
            await git.fetch({
              fs: pfs,
              ...httpOpts,
              dir,
              singleBranch: true,
              onAuth,
            });
            await enqueueRepo('__settings__', async () => {
              const remoteOid = await git.resolveRef({ fs: pfs, dir, ref: `origin/${branch}` }).catch(() => null);
              if (remoteOid && localOid && remoteOid !== localOid) {
                const isAnc = await git.isDescendent({ fs: pfs, dir, oid: remoteOid, ancestor: localOid }).catch(() => false);
                if (isAnc) {
                  await git.writeRef({ fs: pfs, dir, ref: `refs/heads/${branch}`, value: remoteOid, force: true });
                  await git.checkout({ fs: pfs, dir, ref: branch, force: true });
                }
              }
            });
          }
        }
        lastSettingsSyncAt = Date.now();
        let config = null, tvdbCovers = null;
        try { config = JSON.parse(await pfs.readFile(`${dir}/${CONFIG_FILENAME}`, 'utf8')); } catch {}
        try { tvdbCovers = JSON.parse(await pfs.readFile(`${dir}/${TVDB_COVERS_FILENAME}`, 'utf8')); } catch {}
        if (config) {
          if (allSyncPromise) appendLog('[settings] Settings synced');
          else pushStatus('synced', false, 'green', '[settings] Settings synced');
        } else {
          if (allSyncPromise) appendLog('[settings] Settings repo connected (no ueue-config.json yet)');
          else pushStatus('synced', false, 'green', '[settings] Settings repo connected (no ueue-config.json yet)');
        }
        return { config, tvdbCovers };
      } catch (err) {
        pushStatus(`settings sync error: ${err?.message || err}`, true, null, `[settings] Settings sync error: ${err?.message || err}`);
        let config = null, tvdbCovers = null;
        try { config = JSON.parse(await pfs.readFile(`${dir}/${CONFIG_FILENAME}`, 'utf8')); } catch {}
        try { tvdbCovers = JSON.parse(await pfs.readFile(`${dir}/${TVDB_COVERS_FILENAME}`, 'utf8')); } catch {}
        return { config, tvdbCovers, error: err?.message || String(err) };
      }
    })().finally(() => { settingsSyncPromise = null; });
    return settingsSyncPromise;
  }

  async function pushSettingsRepo({ config, tvdbCovers, message = 'Update ueue-config.json' } = {}) {
    return enqueueRepo('__settings__', async () => {
      const login = await getValidLogin();
      const settingsRepo = login?.settingsRepo;
      if (!settingsRepo || !login?.token) {
        return { ok: false, status: 'No settings repo configured' };
      }
      const dir = SETTINGS_REPO_DIR;
      const httpOpts = getGitHttpOptions(login);
      const authObj = getAuthObj(login);
      const onAuth = authObj ? () => authObj : undefined;
      const git = await loadGit();

      try {
        let exists = false;
        try { await pfs.stat(`${dir}/.git`); exists = true; } catch {}
        if (!exists) {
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
        }

        const nextText = JSON.stringify(config, null, 2) + '\n';
        let prevText = '';
        try { prevText = await pfs.readFile(`${dir}/${CONFIG_FILENAME}`, 'utf8'); } catch {}

        let prevCovers = {};
        try { prevCovers = JSON.parse(await pfs.readFile(`${dir}/${TVDB_COVERS_FILENAME}`, 'utf8')) || {}; } catch {}
        const mergedCovers = (tvdbCovers && typeof tvdbCovers === 'object') ? { ...prevCovers, ...tvdbCovers } : prevCovers;
        const sortedCovers = Object.fromEntries(Object.keys(mergedCovers).sort().map(k => [k, mergedCovers[k]]));
        const hasCovers = Object.keys(sortedCovers).length > 0;
        const nextCoversText = hasCovers ? JSON.stringify(sortedCovers, null, 2) + '\n' : '';
        let prevCoversText = '';
        try { prevCoversText = await pfs.readFile(`${dir}/${TVDB_COVERS_FILENAME}`, 'utf8'); } catch {}

        const configChanged = prevText !== nextText;
        const coversChanged = hasCovers && prevCoversText !== nextCoversText;
        if (!configChanged && !coversChanged) {
          pushStatus('settings already up to date', false, 'green', '[settings] Settings already up to date');
          return { ok: true, status: 'Settings already up to date', config, tvdbCovers: sortedCovers };
        }

        pushStatus('committing settings…', false, null, '[settings] Committing settings…');
        if (configChanged || !prevText) {
          await pfs.writeFile(`${dir}/${CONFIG_FILENAME}`, nextText, 'utf8');
          await git.add({ fs: pfs, dir, filepath: CONFIG_FILENAME });
        }
        if (coversChanged) {
          await pfs.writeFile(`${dir}/${TVDB_COVERS_FILENAME}`, nextCoversText, 'utf8');
          await git.add({ fs: pfs, dir, filepath: TVDB_COVERS_FILENAME });
        }
        const newOid = await git.commit({
          fs: pfs,
          dir,
          message,
          author: { name: 'ueue', email: 'ueue@7ur.it' },
        });
        const shortOid = (newOid || '').slice(0, 7);
        const branch = await git.currentBranch({ fs: pfs, dir }) || 'main';
        const pipe = getPipeLabels(login);
        pushStatus(`pushing settings (${shortOid})…`, false, null, `[settings] Pushing ${shortOid} to ${branch} via ${pipe.full}…`);
        const tPush0 = Date.now();
        const pushRes = await git.push({
          fs: pfs,
          ...httpOpts,
          dir,
          ref: branch,
          onAuth,
        });
        emitDiag(`WORKER settings-push-res: ok=${pushRes?.ok} err=${pushRes?.error || 'none'} refs=${JSON.stringify(pushRes?.refs || {})} (${Date.now() - tPush0}ms)`);
        if (pushRes && pushRes.ok === false) {
          throw new Error(pushRes.error || `git.push rejected: ${JSON.stringify(pushRes.refs || pushRes)}`);
        }
        lastSettingsSyncAt = Date.now();
        pushStatus(`settings pushed (${shortOid})`, false, 'green', `[settings] Settings pushed (${shortOid})`);
        return { ok: true, oid: shortOid, status: `Settings pushed (${shortOid})`, config, tvdbCovers: sortedCovers };
      } catch (err) {
        const msg = `Settings push error: ${err?.message || err}`;
        pushStatus(msg.toLowerCase(), true, null, `[settings] ${msg}`);
        return { ok: false, status: msg, error: err?.message || String(err) };
      }
    });
  }

  async function getLastSettingsCommitInfo() {
    try {
      await pfs.stat(`${SETTINGS_REPO_DIR}/.git`);
      const git = await loadGit();
      const commits = await git.log({ fs: pfs, dir: SETTINGS_REPO_DIR, depth: 1 });
      const top = commits?.[0];
      if (!top) return null;
      const tsSec = top.commit?.committer?.timestamp || top.commit?.author?.timestamp || 0;
      return {
        oid: top.oid.slice(0, 7),
        fullOid: top.oid,
        timestamp: tsSec ? tsSec * 1000 : null,
        message: (top.commit?.message || '').split('\n')[0],
      };
    } catch {
      return null;
    }
  }

  async function writeTvdbCoversLocal(covers) {
    if (!covers || typeof covers !== 'object') return { ok: false };
    return enqueueRepo('__settings__', async () => {
      try {
        await pfs.stat(`${SETTINGS_REPO_DIR}/.git`);
        const sorted = Object.fromEntries(Object.keys(covers).sort().map(k => [k, covers[k]]));
        await pfs.writeFile(`${SETTINGS_REPO_DIR}/${TVDB_COVERS_FILENAME}`, JSON.stringify(sorted, null, 2) + '\n', 'utf8');
        return { ok: true };
      } catch {
        return { ok: false };
      }
    });
  }

  const patDiscoveredRepos = new Map(); // token -> string[]
  async function discoverGithubPatRepos(token) {
    if (!token) return [];
    if (patDiscoveredRepos.has(token)) return patDiscoveredRepos.get(token);
    try {
      const res = await fetch('https://api.github.com/user/repos?visibility=private&per_page=100&affiliation=owner,collaborator,organization_member', {
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/vnd.github+json',
        },
      });
      if (!res.ok) return [];
      const arr = await res.json();
      if (!Array.isArray(arr)) return [];
      const urls = arr
        .filter(r => r && r.private !== false && typeof r.html_url === 'string' && r.html_url.startsWith('https://'))
        .map(r => r.html_url);
      if (urls.length > 0) patDiscoveredRepos.set(token, urls);
      return urls;
    } catch {
      return [];
    }
  }

  // ---------- Content Repo Sync & Verification ----------
  async function syncAllRepos({ force = false } = {}) {
    if (allSyncPromise) {
      emitDiag('WORKER syncAll: joining already in-flight sync');
      return allSyncPromise;
    }
    allSyncPromise = (async () => {
      let login = await getValidLogin();
      if (!login?.token && !(login?.readOnlyShare && login?.shareRepos?.length)) return [];
      pushStatus('resolving repos…');

      let rootImports = [];
      if (login.readOnlyShare) {
        let shareRepos = Array.isArray(login.shareRepos) ? login.shareRepos.filter(Boolean) : [];
        if (shareRepos.length === 0 && login.token) {
          emitDiag('WORKER readOnlyShare: auto-discovering repos accessible to GitHub PAT…');
          shareRepos = await discoverGithubPatRepos(login.token);
          if (shareRepos.length > 0) {
            login = { ...login, repo: shareRepos[0], shareRepos };
            await saveStoredLogin(login);
          }
        }
        rootImports = shareRepos.map(url => ({ url, mode: 'ro' }));
      } else if (Array.isArray(workerConfig.localImports) && workerConfig.localImports.length > 0) {
        rootImports = workerConfig.localImports;
      } else {
        const settingsImports = await readAccountSettingsImports();
        if (settingsImports.length > 0) {
          rootImports = settingsImports;
        } else if (mountedRepos.length > 0) {
          rootImports = mountedRepos.map(r => ({ url: r.url, mode: r.mode, branch: r.branch, label: r.label, file: r.file, authorName: r.authorName }));
        } else if (login.repo) {
          rootImports = [{ url: login.repo, mode: login.readOnlyShare ? 'ro' : 'rw' }];
        }
      }

      const rootKey = login.settingsRepo ? reposMod.canonicalRepoKey(login.settingsRepo) : '';
      // Local-first pre-mount: when init had 0 mounted repos (e.g. #pat=-only share link before
      // PAT repo discovery), hydrate immediately from already-cloned LightningFS before awaiting
      // the ~500ms network fast-check round-trips.
      if (mountedRepos.length === 0 && rootImports.length > 0) {
        try {
          const localDag = await reposMod.resolveRepoDag({
            rootImports,
            rootKey,
            readRepoConfig: async (repoDesc) => readLocalRepoConfig(repoDesc),
          });
          if (localDag.repos.length > 0) {
            lastDag = localDag;
            mountedRepos = localDag.repos;
            await rebuildMergedData('premount');
          }
        } catch {}
      }
      let anyUpdated = false;
      const dagResult = await reposMod.resolveRepoDag({
        rootImports,
        rootKey,
        readRepoConfig: async (repoDesc) => {
          const updated = await syncSingleRepo(repoDesc, login);
          if (updated) anyUpdated = true;
          return readLocalRepoConfig(repoDesc);
        },
      });
      const prevSlugs = mountedRepos.map(r => r.slug).join(',');
      lastDag = dagResult;
      mountedRepos = dagResult.repos;
      const nextSlugs = mountedRepos.map(r => r.slug).join(',');
      lastAllSyncAt = Date.now();
      if (anyUpdated || stateRev === 0 || prevSlugs !== nextSlugs) {
        await rebuildMergedData(anyUpdated || prevSlugs !== nextSlugs ? 'sync' : 'init');
      }
      const count = mountedRepos.length;
      const erroredRepos = mountedRepos
        .map(r => repoStatuses[r.slug])
        .filter(st => st && st.state === 'error');
      const hasAuthErr = erroredRepos.some(st => /\b401\b|Unauthorized|client_secret/i.test(st.error || st.message || ''));
      if (hasAuthErr) {
        pushStatus('auth expired — sign in again', true, 'red', `sync failed (${erroredRepos.length}/${count} repo(s) returned 401 Unauthorized)`);
      } else if (erroredRepos.length > 0) {
        pushStatus(`sync failed (${erroredRepos.length}/${count} repo error${erroredRepos.length > 1 ? 's' : ''})`, true, 'red', `${erroredRepos.length}/${count} tracking repo(s) failed to sync`);
      } else {
        const finalMsg = count > 0 ? 'synced' : 'no tracking repos';
        if (settingsSyncPromise && count > 0) {
          appendLog(`${count} tracking repo(s) synced`);
        } else {
          pushStatus(finalMsg, false, 'green', `${count} tracking repo(s) synced`);
        }
      }
      emit({ type: 'repos-status', statuses: repoStatuses, dag: lastDag, mountedRepos });
      return mountedRepos;
    })().finally(() => { allSyncPromise = null; });
    return allSyncPromise;
  }

  async function verifyAllBranchesOnRemote() {
    const login = await getValidLogin();
    if (!login?.token) return { ok: false, blockers: ['Not signed in'], verified: [] };
    const git = await loadGit();
    const authObj = getAuthObj(login);
    const onAuth = authObj ? () => authObj : undefined;
    const httpOpts = getGitHttpOptions(login);
    const repos = await getEffectiveMountedRepos(login);
    const blockers = [];
    const verified = [];

    for (const repoDesc of repos) {
      if (repoDesc.mode === 'ro') continue;
      const repoName = repoDesc.label || repoDesc.repo || repoDesc.slug;
      const dir = getRepoDir(repoDesc);
      try { await pfs.stat(dir + '/.git'); } catch { continue; }

      try {
        const matrix = await git.statusMatrix({ fs: pfs, dir });
        const dirtyFiles = matrix.filter(row => !(row[1] === row[2] && row[2] === row[3])).map(row => row[0]);
        if (dirtyFiles.length) blockers.push(`${repoName}: uncommitted changes in ${dirtyFiles.join(', ')}`);
      } catch (err) {
        blockers.push(`${repoName}: could not inspect working tree (${err?.message || err})`);
      }

      let serverRefs = [];
      try {
        serverRefs = await git.listServerRefs({
          ...httpOpts,
          url: repoDesc.url,
          prefix: 'refs/heads/',
          ...(onAuth ? { onAuth } : {}),
        });
      } catch (err) {
        blockers.push(`${repoName}: could not verify remote refs on GitHub (${err?.message || err})`);
        continue;
      }

      const remoteByBranch = new Map();
      const allRemoteOids = new Set();
      for (const r of (serverRefs || [])) {
        if (!r?.ref || !r?.oid) continue;
        const bName = r.ref.replace(/^refs\/heads\//, '');
        remoteByBranch.set(bName, r.oid);
        allRemoteOids.add(r.oid);
      }

      let localBranches = [];
      try {
        localBranches = await git.listBranches({ fs: pfs, dir });
      } catch (err) {
        blockers.push(`${repoName}: could not list local branches (${err?.message || err})`);
        continue;
      }

      for (const br of localBranches) {
        let localOid = '';
        try { localOid = await git.resolveRef({ fs: pfs, dir, ref: br }); } catch { continue; }
        let onRemote = allRemoteOids.has(localOid);
        if (!onRemote && remoteByBranch.has(br)) {
          const remoteTip = remoteByBranch.get(br);
          onRemote = await git.isDescendent({ fs: pfs, dir, oid: remoteTip, ancestor: localOid }).catch(() => false);
        }
        if (onRemote) verified.push(`${repoName}/${br}@${localOid.slice(0, 7)}`);
        else blockers.push(`${repoName}/${br}@${localOid.slice(0, 7)} is NOT on GitHub`);
      }
    }
    return { ok: blockers.length === 0, blockers, verified };
  }

  async function clearLocalRepo({ includeSettings = false } = {}) {
    mountedRepos = [];
    lastDag = { repos: [], edges: [], cycles: [] };
    lastAllSyncAt = 0;
    for (const k of Object.keys(repoStatuses)) delete repoStatuses[k];
    infoRefsCache.clear();
    await rmRecursive(REPOS_ROOT);
    try { await pfs.rmdir(REPOS_ROOT); } catch {}
    await rmRecursive('/repo');
    try { await pfs.rmdir('/repo'); } catch {}
    if (includeSettings) {
      lastSettingsSyncAt = 0;
      await rmRecursive(SETTINGS_REPO_DIR);
      try { await pfs.rmdir(SETTINGS_REPO_DIR); } catch {}
    }
    mergedData = { media: {}, meta: { queues: [], queueOwners: {}, repos: [] } };
    cachedQueueChoices = [];
    stateRev++;
    appendLog(includeSettings ? 'Cleared local content & settings repos.' : 'Cleared local LightningFS content repos.');
    emit({ type: 'repos-status', statuses: repoStatuses, dag: lastDag, mountedRepos });
    emit({ type: 'state-updated', rev: stateRev, reason: 'clear', mountedRepos });
    return { ok: true };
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
    if (login.readOnlyShare) throw new Error('Read-only shared view');
    const repos = await getEffectiveMountedRepos(login);
    const writable = repos.filter(r => r.mode !== 'ro');
    const repoDesc = (payload.repoSlug ? repos.find(r => r.slug === payload.repoSlug) : null) || writable[0];
    if (!repoDesc) throw new Error('No writable content repository mounted');
    if (repoDesc.mode === 'ro') throw new Error(`Repository "${repoDesc.label}" is read-only`);

    emitDiag(`WORKER intent(${intentType}) start: qid=${payload.qid || '-'} repo=${repoDesc.slug} queue=${payload.queueName || '-'}`);
    const dir = getRepoDir(repoDesc);
    let hasHead = Boolean((await readGitHeadFast(dir))?.oid);
    if (!hasHead) {
      const git = await loadGit();
      const fullLogin = await getValidLogin();
      await cloneOrFetchRepo(repoDesc, fullLogin);
      try { hasHead = Boolean(await git.resolveRef({ fs: pfs, dir, ref: 'HEAD' })); } catch {}
    }
    if (!hasHead) {
      throw new Error(`Local clone of ${repoDesc.label || repoDesc.repo} is incomplete (no HEAD) — refusing to create an orphan commit.`);
    }

    let changed = false;
    let commitResult = null;
    await enqueueRepo(repoDesc.slug, async () => {
      const filePath = `${dir}/${repoDesc.file || 'ueue-media-tracking.json'}`;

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

      if (!changed) {
        emitDiag(`WORKER intent(${intentType}) no-op (changed=false)`);
        return;
      }
      const serialized = JSON.stringify(doc, null, 2) + '\n';
      try { await pfs.writeFile(`${dir}/.ueue-dirty`, String(Date.now()), 'utf8'); } catch {}
      await pfs.writeFile(filePath, serialized, 'utf8');
      emitDiag(`WORKER intent(${intentType}) wrote ${serialized.length}B to ${filePath}`);
      commitResult = await commitRepoUnlocked(repoDesc, commitMessage, login, { requireCommit: true });
      try { await pfs.unlink(`${dir}/.ueue-dirty`); } catch {}
      await rebuildMergedData('mutation', repoDesc.slug, qid || null);
    });

    if (changed) {
      scheduleBackgroundSync(repoDesc);
    }
    return { ok: true, changed, committed: Boolean(commitResult?.committed), oid: commitResult?.oid || null, rev: stateRev };
  }

  // ---------- Unified RPC Command Router ----------
  async function handleCommand(method, payload = {}) {
    if (method === 'hello' || method === 'setConfig') {
      if (payload && typeof payload === 'object') {
        if (payload.gitTransport) workerConfig.gitTransport = payload.gitTransport;
        if (payload.wispUrl !== undefined) workerConfig.wispUrl = payload.wispUrl;
        if (payload.loginFallback !== undefined) {
          const prevTok = workerConfig.loginFallback?.readOnlyShare ? workerConfig.loginFallback.token : null;
          const nextTok = payload.loginFallback?.readOnlyShare ? payload.loginFallback.token : null;
          if (prevTok !== nextTok) mountedRepos = [];
          workerConfig.loginFallback = payload.loginFallback;
        }
        if (Array.isArray(payload.localImports)) workerConfig.localImports = payload.localImports;
        if (Array.isArray(payload.mountedReposCache) && payload.mountedReposCache.length > 0 && mountedRepos.length === 0) {
          workerConfig.mountedReposCache = payload.mountedReposCache;
          mountedRepos = payload.mountedReposCache;
        }
      }
      if (stateRev === 0) {
        await rebuildMergedData('init');
      }
      return {
        rev: stateRev,
        tabCount: getTabCount(),
        workerAgeMs: Date.now() - workerBootAt,
        mountedRepos,
        repoStatuses,
        dag: lastDag,
        lastStatus,
        lastLoadError,
        gitLog: gitLog.slice(-100),
      };
    }

    if (method === 'getState') {
      if (stateRev === 0 || payload?.forceReload) {
        await rebuildMergedData('init');
      }
      return {
        rev: stateRev,
        tabCount: getTabCount(),
        data: mergedData,
        mountedRepos,
        loadError: lastLoadError,
      };
    }

    if (method === 'getEntitySlice') {
      if (stateRev === 0 || payload?.forceReload) {
        await rebuildMergedData('init');
      }
      const qid = payload?.qid || '';
      const key = qid ? ('http://www.wikidata.org/entity/' + qid) : '';
      const record = (key && mergedData?.media?.[key]) ? mergedData.media[key] : null;
      return {
        rev: stateRev,
        tabCount: getTabCount(),
        qid,
        record,
        queueChoices: cachedQueueChoices,
        mountedRepos,
        mediaCount: Object.keys(mergedData?.media || {}).length,
        queueCount: (mergedData?.meta?.queues || []).length,
        loadError: lastLoadError,
      };
    }

    if (method === 'syncSettings') {
      return await syncSettingsRepo({ force: Boolean(payload?.force) });
    }

    if (method === 'pushSettings') {
      return await pushSettingsRepo(payload || {});
    }

    if (method === 'getLastSettingsCommitInfo') {
      return await getLastSettingsCommitInfo();
    }

    if (method === 'writeTvdbCovers') {
      return await writeTvdbCoversLocal(payload?.covers);
    }

    if (method === 'intent') {
      return await handleIntent(payload?.intentType, payload?.args || {});
    }

    if (method === 'syncAll') {
      const repos = await syncAllRepos({ force: Boolean(payload?.force) });
      return { rev: stateRev, repos };
    }

    if (method === 'verifyAllBranchesOnRemote') {
      return await verifyAllBranchesOnRemote();
    }

    if (method === 'clearLocalRepo') {
      return await clearLocalRepo({ includeSettings: Boolean(payload?.includeSettings) });
    }

    if (method === 'deactivateFs') {
      if (syncInFlight.size > 0 || syncPending.size > 0) {
        emitDiag(`WORKER deactivateFs skipped (${syncInFlight.size} sync(s) in flight)`);
        return { ok: true, skipped: true };
      }
      try { await pfs._deactivate?.(); } catch {}
      return { ok: true };
    }

    throw new Error(`Unknown repo-core method: ${method}`);
  }

  return { handleCommand };
}
