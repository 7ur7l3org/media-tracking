/* js/git-sync.js */

/**
 * Multi-Repo Git Sync Engine using isomorphic-git and LightningFS.
 *
 * - Supports 1..N content repositories resolved via a cycle-safe recursive DAG
 *   starting from `ueue-account-settings/ueue-config.json` (`imports`).
 * - Each repository lives in `/repos/<owner>__<repo>` with its own independent
 *   cross-tab `navigator.locks` lock (`ueue-git-lock:<slug>`), never nested.
 * - Preserves classic git diverged session branches (`<branch>-session-<ts>`)
 *   + automatic GitHub PR creation on non-fast-forward push.
 * - Read-only (`mode: "ro"`) repositories only ever clone/fetch/reset and never push.
 */

// Lazy LightningFS instance: NEVER instantiate at script boot, because `new LightningFS('repoFS')`
// immediately grabs navigator.locks('repoFS_lock') for 500ms — blocking our own SharedWorker!
let _lazyFs = null;
function getLazyFs() {
  if (!_lazyFs) _lazyFs = new LightningFS('repoFS');
  return _lazyFs;
}
const pfs = new Proxy({}, {
  get(_target, prop) {
    const real = getLazyFs().promises;
    const val = real[prop];
    return typeof val === 'function' ? val.bind(real) : val;
  },
});
const REPOS_ROOT = '/repos';
const MOUNTED_REPOS_LS_KEY = 'ueue.mountedRepos';

const gitOperationsLog = [];
const repoLocks = new Map();       // slug -> Promise chain
const clonePromises = new Map();   // slug -> in-flight Promise
const repoStatuses = {};           // slug -> { state, message, branch, commit, updatedAt, error }
let mountedRepos = [];             // resolved repo descriptors from last DAG walk
let lastDag = { repos: [], edges: [], cycles: [] };

// ----- Fallback pure helpers (in case bridge.js hasn't executed yet) -----
function fallbackParseRepoUrl(rawUrl) {
  if (window.yew?.repos?.parseRepoUrl) return window.yew.repos.parseRepoUrl(rawUrl);
  const clean = String(rawUrl || '').trim().replace(/\/+$/, '').replace(/\.git$/i, '');
  const u = new URL(clean);
  const parts = u.pathname.split('/').filter(Boolean);
  if (parts.length < 2) throw new Error('Invalid repo URL: ' + rawUrl);
  const owner = parts[0];
  const repo = parts[1];
  return {
    host: u.host.toLowerCase(),
    owner,
    repo,
    slug: `${owner}__${repo}`.replace(/[^a-zA-Z0-9._-]/g, '_'),
    url: `${u.protocol}//${u.host}/${owner}/${repo}`,
  };
}

function getRepoDir(repoOrSlug) {
  const slug = typeof repoOrSlug === 'string' ? repoOrSlug : repoOrSlug?.slug;
  if (!slug) throw new Error('Missing repo slug');
  return `${REPOS_ROOT}/${slug}`;
}

async function ensureReposRoot() {
  try { await pfs.mkdir(REPOS_ROOT); } catch {}
}

// ----- Logging & Status Helpers -----
async function getBranchAndCommitForDir(dir) {
  let branch = await git.currentBranch({ fs: pfs, dir, fullname: false });
  if (!branch) branch = 'unknown';
  let commit = await git.resolveRef({ fs: pfs, dir, ref: 'HEAD' });
  return `${branch} ${commit.slice(0, 7)}`;
}

async function logGitOperation(message, repoDesc = null) {
  const d = new Date();
  const p = (n, w = 2) => String(n).padStart(w, '0');
  const timestamp = `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}`;
  const prefix = repoDesc ? `[${repoDesc.label || repoDesc.repo}] ` : '';
  try {
    const dir = repoDesc ? getRepoDir(repoDesc) : (mountedRepos[0] ? getRepoDir(mountedRepos[0]) : null);
    const info = dir ? await getBranchAndCommitForDir(dir) : '';
    const fullMessage = info ? `[${timestamp} ${info}] ${prefix}${message}` : `[${timestamp}] ${prefix}${message}`;
    gitOperationsLog.push(fullMessage);
  } catch {
    gitOperationsLog.push(`[${timestamp}] ${prefix}${message}`);
  }
  window.yew?.debug?.logOp?.(`GIT ${prefix}${message}`, `${timestamp} +${Math.round(performance.now())}ms`);
  updateGitLogDisplay();
}

function updateGitLogDisplay() {
  const logElem = document.getElementById('gitLogContent');
  if (logElem) logElem.textContent = gitOperationsLog.join('\n');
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
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('ueue:reposStatus', { detail: { statuses: repoStatuses, dag: lastDag } }));
  }
}

function updateGitSyncStatus(message, isError = false, color = null, logMessage = null, repoDesc = null) {
  let cls = 'warning';
  if (color === 'green' || (!color && !isError)) cls = 'success';
  else if (color === 'red' || isError) cls = 'error';

  const fullLog = logMessage || message;
  window._lastGitSyncStatus = { message, cls };
  for (const id of ['gitSyncStatus', 'trackingSyncStatus']) {
    const el = document.getElementById(id);
    if (!el) continue;
    el.innerHTML = message;
    el.title = fullLog;
    el.classList.remove('error', 'warning', 'success');
    el.classList.add(cls);
  }
  if (repoDesc) {
    setRepoStatus(repoDesc, {
      state: isError ? 'error' : (cls === 'success' ? 'ok' : 'syncing'),
      message: fullLog,
      error: isError ? fullLog : null,
    });
  }
  console.log('GitSyncStatus:', repoDesc ? `[${repoDesc.label}]` : '', fullLog);
  logGitOperation(fullLog, repoDesc);
}

function setSyncFailedHeader() {
  const header = document.querySelector('header.site-header');
  if (header && !document.getElementById('syncFailureIndicator')) {
    const indicator = document.createElement('span');
    indicator.id = 'syncFailureIndicator';
    indicator.textContent = ' SYNC FAILED! LOCAL ONLY!';
    indicator.classList.add('sync-failure-indicator');
    header.appendChild(indicator);
  }
}

// ----- Transport Helpers -----
function getShortPipeLabel() {
  return window.yew?.wisp?.getGitTransportMode?.() === 'wisp' ? 'wisp+tls' : 'cors';
}

function getGitPipeLabel(login) {
  const authTag = login?.authType === 'github-app' ? 'github-app' : 'pat';
  if (window.yew?.wisp?.getGitTransportMode?.() === 'wisp') {
    return `wisp+tls (${window.yew.wisp.getWispUrl()}) [${authTag}]`;
  }
  return `cors (${login?.corsProxy || 'none'}) [${authTag}]`;
}

function getGitHttpOptions(login) {
  if (window.yew?.wisp?.getGitTransportMode?.() === 'wisp') {
    return { http: window.yew.wisp.createWispGitHttp(), corsProxy: '' };
  }
  return { http: window.GitHttp, corsProxy: login?.corsProxy || '' };
}

function getAuthObj(login) {
  if (!login?.token) return undefined;
  return { username: 'x-access-token', password: login.token, oauth2format: 'github' };
}

// ----- Per-Repo Exclusive Cross-Tab Lock (never nested) -----
function withRepoLock(slug, fn) {
  const key = String(slug || 'default');
  const lockName = `ueue-git-lock:${key}`;
  const prev = repoLocks.get(key) || Promise.resolve();
  const run = async () => {
    if (typeof navigator === 'undefined' || !navigator.locks || typeof navigator.locks.request !== 'function') {
      return fn();
    }
    // Fast path: acquire immediately if no other tab holds it
    let ran = false;
    let result;
    await navigator.locks.request(lockName, { ifAvailable: true }, async (lock) => {
      if (!lock) return;
      ran = true;
      result = await fn();
    });
    if (ran) return result;

    // Another tab holds the lock: log transparently and wait cleanly until it finishes
    updateGitSyncStatus(`waiting on another tab (${key})…`, false, null, `waiting on cross-tab lock ${lockName}…`);
    return await navigator.locks.request(lockName, () => fn());
  };
  const next = prev.then(run, run);
  repoLocks.set(key, next.catch(() => {}));
  return next;
}

// ----- Cross-Tab Live Notification -----
const _repoChannel = (typeof BroadcastChannel !== 'undefined') ? new BroadcastChannel('ueue-repo-sync') : null;
const _tabId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

function broadcastRepoUpdated(reason = 'update', slug = null) {
  const payload = { type: 'repo-updated', reason, slug, tabId: _tabId, at: Date.now() };
  try { _repoChannel?.postMessage(payload); } catch {}
  try { localStorage.setItem('ueue.repoUpdatedPing', JSON.stringify(payload)); } catch {}
}

function onRemoteTabRepoUpdated(payload) {
  if (!payload || payload.tabId === _tabId) return;
  if (typeof loadBackendData === 'function') {
    loadBackendData().then(() => {
      document.dispatchEvent(new Event('backendUpdated'));
    }).catch(() => {});
  }
}
if (_repoChannel) {
  _repoChannel.onmessage = (e) => onRemoteTabRepoUpdated(e.data);
}
if (typeof window !== 'undefined') {
  window.addEventListener('storage', (e) => {
    if (e.key === 'ueue.repoUpdatedPing' && e.newValue) {
      try { onRemoteTabRepoUpdated(JSON.parse(e.newValue)); } catch {}
    }
  });
}

// ----- Mounted Repos Registry (works offline via localStorage cache) -----
function saveMountedReposCache(repos) {
  mountedRepos = Array.isArray(repos) ? repos : [];
  try {
    localStorage.setItem(MOUNTED_REPOS_LS_KEY, JSON.stringify(mountedRepos));
  } catch {}
}

function getMountedRepos() {
  if (mountedRepos.length > 0) return mountedRepos;
  try {
    const raw = localStorage.getItem(MOUNTED_REPOS_LS_KEY);
    if (raw) {
      const arr = JSON.parse(raw);
      if (Array.isArray(arr) && arr.length > 0) {
        mountedRepos = arr;
        return mountedRepos;
      }
    }
  } catch {}
  // Fallback from local imports or login.repo before first DAG sync
  const localImports = window.yew?.settingsSync?.getLocalImports?.();
  if (Array.isArray(localImports) && localImports.length > 0 && window.yew?.repos?.normalizeImportEntry) {
    return localImports
      .map(e => { try { return window.yew.repos.normalizeImportEntry(e); } catch { return null; } })
      .filter(Boolean);
  }
  const fallbackUrl = window.currentLogin?.repo;
  if (fallbackUrl) {
    try {
      const p = fallbackParseRepoUrl(fallbackUrl);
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

function getMountedRepo(slug) {
  return getMountedRepos().find(r => r.slug === slug) || null;
}

// ----- Primary Branch Detection -----
async function detectPrimaryBranch(repoDesc) {
  if (repoDesc.branch) return repoDesc.branch;
  const dir = getRepoDir(repoDesc);
  try {
    const sym = await git.resolveRef({ fs: pfs, dir, ref: 'refs/remotes/origin/HEAD', depth: 1 });
    if (typeof sym === 'string' && sym.startsWith('refs/remotes/origin/')) {
      return sym.replace('refs/remotes/origin/', '');
    }
  } catch {}
  for (const candidate of ['mistress', 'main', 'master']) {
    try {
      await git.resolveRef({ fs: pfs, dir, ref: `origin/${candidate}` });
      return candidate;
    } catch {}
  }
  try {
    const cur = await git.currentBranch({ fs: pfs, dir, fullname: false });
    if (cur && !cur.includes('-session-')) return cur;
  } catch {}
  return 'mistress';
}

// ----- Per-Repo Git Operations -----
async function cloneOrFetchRepo(repoDesc, login) {
  const slug = repoDesc.slug;
  if (clonePromises.has(slug)) return clonePromises.get(slug);

  const p = (async () => {
    await ensureReposRoot();
    const dir = getRepoDir(repoDesc);
    const authObj = getAuthObj(login);
    const onAuth = authObj ? () => authObj : undefined;
    let updated = false;

    let repoExists = false;
    try {
      await pfs.stat(dir + '/.git');
      repoExists = true;
    } catch {
      repoExists = false;
    }

    if (repoExists) {
      const repoName = repoDesc.label || repoDesc.repo || 'repo';
      try {
        const currentOrigin = await git.getConfig({ fs: pfs, dir, path: 'remote.origin.url' }).catch(() => '');
        if (currentOrigin && currentOrigin.replace(/\.git$/, '') !== repoDesc.url.replace(/\.git$/, '')) {
          await git.setConfig({ fs: pfs, dir, path: 'remote.origin.url', value: repoDesc.url });
          logGitOperation(`Updated local origin URL to ${repoDesc.url}`, repoDesc);
        }
        updateGitSyncStatus(
          `fetching ${repoName} via ${getShortPipeLabel()}…`,
          false,
          null,
          `fetching ${repoDesc.url} via ${getGitPipeLabel(login)}…`,
          repoDesc
        );
        await git.fetch({
          fs: pfs,
          ...getGitHttpOptions(login),
          dir,
          singleBranch: true,
          // Never pass depth on rw fetch: isomorphic-git sends `deepen 1`, which truncates
          // .git/shallow and creates disconnected islands with no ancestry to local HEAD.
          // Omitting depth sends `want` + `have` + existing `shallow` for true incremental fetch.
          ...(repoDesc.mode === 'ro' ? { depth: 1 } : {}),
          ...(repoDesc.branch ? { ref: repoDesc.branch } : {}),
          ...(onAuth ? { onAuth } : {}),
        });
        updated = await updateLocalWorkingTreeFromRemote(repoDesc);
        const branch = await git.currentBranch({ fs: pfs, dir, fullname: false }).catch(() => '');
        const oid = await git.resolveRef({ fs: pfs, dir, ref: 'HEAD' }).catch(() => '');
        setRepoStatus(repoDesc, { state: 'ok', branch, commit: oid ? oid.slice(0, 7) : '', message: 'fetched' });
      } catch (fetchErr) {
        console.error(`cloneOrFetchRepo(${slug}) fetch error:`, fetchErr);
        updateGitSyncStatus(`fetch error (${repoName}): ${fetchErr.message}`, true, null, null, repoDesc);
      }
    } else {
      const repoName = repoDesc.label || repoDesc.repo || 'repo';
      updateGitSyncStatus(
        `cloning ${repoName} via ${getShortPipeLabel()}…`,
        false,
        null,
        `cloning ${repoDesc.url} via ${getGitPipeLabel(login)}…`,
        repoDesc
      );
      try {
        try { await pfs.mkdir(dir); } catch {}
        await git.clone({
          fs: pfs,
          ...getGitHttpOptions(login),
          dir,
          url: repoDesc.url,
          singleBranch: true,
          depth: 1,
          ...(repoDesc.branch ? { ref: repoDesc.branch } : {}),
          ...(onAuth ? { onAuth } : {}),
        });
        const branch = await git.currentBranch({ fs: pfs, dir, fullname: false }).catch(() => '');
        const oid = await git.resolveRef({ fs: pfs, dir, ref: 'HEAD' }).catch(() => '');
        setRepoStatus(repoDesc, { state: 'ok', branch, commit: oid ? oid.slice(0, 7) : '', message: 'cloned' });
        updateGitSyncStatus(`cloned ${repoName}`, false, 'green', null, repoDesc);
        updated = true;
      } catch (cloneErr) {
        console.error(`cloneOrFetchRepo(${slug}) clone error:`, cloneErr);
        updateGitSyncStatus(`clone error (${repoName}): ${cloneErr.message}`, true, null, null, repoDesc);
      }
    }
    return updated;
  })().finally(() => {
    clonePromises.delete(slug);
  });

  clonePromises.set(slug, p);
  return p;
}

async function updateLocalWorkingTreeFromRemote(repoDesc) {
  const dir = getRepoDir(repoDesc);
  const branch = await git.currentBranch({ fs: pfs, dir, fullname: false });
  if (!branch) return false;
  const localHead = await git.resolveRef({ fs: pfs, dir, ref: branch });
  let remoteHead = null;
  try { remoteHead = await git.resolveRef({ fs: pfs, dir, ref: `origin/${branch}` }); } catch {}
  if (!remoteHead || localHead === remoteHead) return false;

  // For read-only repos, always reset cleanly to origin
  if (repoDesc.mode === 'ro') {
    await git.writeRef({ fs: pfs, dir, ref: `refs/heads/${branch}`, value: remoteHead, force: true });
    await git.checkout({ fs: pfs, dir, ref: branch, force: true });
    logGitOperation(`ro reset ${branch} -> ${remoteHead.slice(0, 7)}`, repoDesc);
    return true;
  }

  const isAncestor = await git.isDescendent({ fs: pfs, dir, oid: remoteHead, ancestor: localHead }).catch(() => false);
  if (isAncestor) {
    await git.deleteRef({ fs: pfs, dir, ref: `refs/heads/${branch}` }).catch(() => {});
    await git.writeRef({ fs: pfs, dir, ref: `refs/heads/${branch}`, value: remoteHead, overwrite: true });
    await git.checkout({ fs: pfs, dir, ref: branch, force: true });
    logGitOperation(`fast-forwarded ${branch} ${localHead.slice(0, 7)} -> ${remoteHead.slice(0, 7)}`, repoDesc);
    return true;
  }
  logGitOperation(`local HEAD (${localHead.slice(0, 7)}) has extra commits`, repoDesc);
  return false;
}

async function deleteUndivergedSessionBranch(repoDesc, branchName, login) {
  if (!login?.token) return;
  const apiUrl = `https://api.github.com/repos/${repoDesc.owner}/${repoDesc.repo}/git/refs/heads/${branchName}`;
  try {
    const response = await fetch(apiUrl, {
      method: 'DELETE',
      headers: {
        Authorization: `token ${login.token}`,
        Accept: 'application/vnd.github.v3+json',
      },
    });
    if (response.ok) {
      logGitOperation(`Deleted remote branch ${branchName}`, repoDesc);
    } else {
      const errorData = await response.json().catch(() => ({}));
      logGitOperation(`Error deleting remote branch ${branchName}: ${response.status} ${errorData.message || ''}`, repoDesc);
      return;
    }
  } catch (err) {
    logGitOperation(`Error deleting remote branch ${branchName}: ${err.message}`, repoDesc);
    return;
  }
  try {
    await git.deleteBranch({ fs: pfs, dir: getRepoDir(repoDesc), ref: branchName });
    logGitOperation(`Deleted local branch ${branchName}`, repoDesc);
  } catch (err) {
    logGitOperation(`Error deleting local branch ${branchName}: ${err.message}`, repoDesc);
  }
}

async function updateLocalToOriginPrimaryIfPossible(repoDesc, login) {
  const dir = getRepoDir(repoDesc);
  try {
    const primary = await detectPrimaryBranch(repoDesc);
    const fetchedOrigin = await git.resolveRef({ fs: pfs, dir, ref: `origin/${primary}` });
    const localHead = await git.resolveRef({ fs: pfs, dir, ref: 'HEAD' });
    if (localHead === fetchedOrigin) return false;

    if (repoDesc.mode === 'ro') {
      await git.writeRef({ fs: pfs, dir, ref: `refs/heads/${primary}`, value: fetchedOrigin, force: true });
      await git.checkout({ fs: pfs, dir, ref: primary, force: true });
      return true;
    }

    const isAncestor = await git.isDescendent({ fs: pfs, dir, oid: fetchedOrigin, ancestor: localHead }).catch(() => false);
    if (isAncestor) {
      await git.deleteRef({ fs: pfs, dir, ref: `refs/heads/${primary}` }).catch(() => {});
      await git.writeRef({ fs: pfs, dir, ref: `refs/heads/${primary}`, value: fetchedOrigin, overwrite: true });
      const currentBranch = await git.currentBranch({ fs: pfs, dir, fullname: false });
      if (currentBranch && currentBranch !== primary) {
        await deleteUndivergedSessionBranch(repoDesc, currentBranch, login);
      }
      await git.checkout({ fs: pfs, dir, ref: primary, force: true });
      logGitOperation(`reset to origin/${primary} (${fetchedOrigin.slice(0, 7)})`, repoDesc);
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

async function commitChangesInRepo(repoDesc, message = 'Auto-commit', login = null) {
  if (!repoDesc || repoDesc.mode === 'ro') return false;
  const dir = getRepoDir(repoDesc);
  try { await pfs.stat(dir + '/.git'); } catch { return false; }

  const matrix = await git.statusMatrix({ fs: pfs, dir });
  const changes = matrix.filter(row => !(row[1] === row[2] && row[2] === row[3]));
  if (changes.length === 0) return false;

  for (const row of changes) {
    await git.add({ fs: pfs, dir, filepath: row[0] });
  }

  const resolvedLogin = login || (typeof getLogin === 'function' ? await getLogin() : window.currentLogin);
  const authorName = repoDesc.authorName || resolvedLogin?.user?.login || 'ueue sync';
  const authorEmail = resolvedLogin?.user?.login
    ? `${resolvedLogin.user.login}@users.noreply.github.com`
    : 'ueue@7ur.it';

  try {
    const oid = await git.commit({
      fs: pfs,
      dir,
      message,
      author: { name: authorName, email: authorEmail },
    });
    setRepoStatus(repoDesc, { commit: oid ? oid.slice(0, 7) : '' });
    logGitOperation(`committed: ${message}`, repoDesc);
    return true;
  } catch (err) {
    console.error(`Error committing changes in ${repoDesc.slug}:`, err);
    updateGitSyncStatus(`commit error (${repoDesc.label}): ${err.message}`, true, null, null, repoDesc);
    return false;
  }
}

async function getOrCreatePRForBranch(repoDesc, branch, primaryBranch, login) {
  const { owner, repo } = repoDesc;
  const timestamp = Date.now();
  const prListUrl = `https://api.github.com/repos/${owner}/${repo}/pulls?head=${owner}:${branch}&base=${primaryBranch}&state=open&_=${timestamp}`;
  const prListResponse = await fetch(prListUrl, {
    headers: {
      Authorization: `Bearer ${login.token}`,
      Accept: 'application/vnd.github+json',
    },
  });
  if (!prListResponse.ok) {
    throw new Error('Failed to list PRs: ' + await prListResponse.text());
  }
  const prList = await prListResponse.json();
  if (prList.length > 0) return prList[0];

  const prCreateResponse = await fetch(`https://api.github.com/repos/${owner}/${repo}/pulls`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${login.token}`,
      Accept: 'application/vnd.github+json',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      title: `Merge diverged changes from ${branch} into ${primaryBranch}`,
      head: branch,
      base: primaryBranch,
      body: 'Automatically created PR to merge diverged changes.',
    }),
  });
  if (!prCreateResponse.ok) {
    const errorText = await prCreateResponse.text();
    if (errorText.includes('already exists')) {
      return getOrCreatePRForBranch(repoDesc, branch, primaryBranch, login);
    }
    throw new Error('Failed to create PR: ' + errorText);
  }
  return prCreateResponse.json();
}

async function pushOrDivergeAndPushRepo(repoDesc, login) {
  if (!repoDesc || repoDesc.mode === 'ro') return;
  if (!login?.token) return;

  const dir = getRepoDir(repoDesc);
  const authObj = getAuthObj(login);
  const primary = await detectPrimaryBranch(repoDesc);
  let branch = await git.currentBranch({ fs: pfs, dir, fullname: false });
  if (!branch) branch = primary;

  try {
    const localHead = await git.resolveRef({ fs: pfs, dir, ref: branch });
    let remoteHead = null;
    try { remoteHead = await git.resolveRef({ fs: pfs, dir, ref: `origin/${branch}` }); } catch {}
    if (remoteHead === localHead) {
      setRepoStatus(repoDesc, { state: 'ok', branch, commit: localHead.slice(0, 7), message: 'up to date' });
      return;
    }
  } catch (e) {
    console.error('pushOrDivergeAndPushRepo check error:', e);
  }

  const repoName = repoDesc.label || repoDesc.repo || 'repo';
  try {
    updateGitSyncStatus(
      `pushing ${repoName} via ${getShortPipeLabel()}…`,
      false,
      null,
      `pushing ${repoDesc.url} (${branch}) via ${getGitPipeLabel(login)}…`,
      repoDesc
    );
    await git.push({
      fs: pfs,
      ...getGitHttpOptions(login),
      dir,
      ref: branch,
      onAuth: () => authObj,
    });
    const oid = await git.resolveRef({ fs: pfs, dir, ref: branch }).catch(() => '');
    setRepoStatus(repoDesc, { state: 'ok', branch, commit: oid ? oid.slice(0, 7) : '', message: 'pushed' });
    updateGitSyncStatus(`pushed ${repoName}`, false, 'green', null, repoDesc);
    broadcastRepoUpdated('push', repoDesc.slug);
  } catch (err) {
    console.error(`pushOrDivergeAndPushRepo(${repoDesc.slug}) error:`, err);
    if (err.message && err.message.includes('not a simple fast-forward')) {
      const sessionBranch = `${branch}-session-${Date.now()}`;
      updateGitSyncStatus(`diverged (${repoName}): creating ${sessionBranch}…`, true, null, null, repoDesc);
      try {
        await git.branch({ fs: pfs, dir, ref: sessionBranch, checkout: true });
        await git.push({
          fs: pfs,
          ...getGitHttpOptions(login),
          dir,
          ref: sessionBranch,
          remoteRef: sessionBranch,
          setUpstream: true,
          onAuth: () => authObj,
        });
        setRepoStatus(repoDesc, { state: 'diverged', branch: sessionBranch, message: `diverged -> ${sessionBranch}` });
        updateGitSyncStatus(`diverged changes pushed to ${sessionBranch}`, false, 'orange', null, repoDesc);
        getOrCreatePRForBranch(repoDesc, sessionBranch, primary, login).catch(e => {
          logGitOperation(`PR creation failed: ${e.message}`, repoDesc);
        });
      } catch (sessionErr) {
        updateGitSyncStatus(`session branch failed (${repoName}): ${sessionErr.message}`, true, null, null, repoDesc);
        setSyncFailedHeader();
      }
    } else {
      updateGitSyncStatus(`push error (${repoName}): ${err.message}`, true, null, null, repoDesc);
    }
  }
}

async function updateDivergedBranchNotice() {
  const header = document.querySelector('header.site-header');
  if (!header) return;
  let branchIndicator = document.getElementById('branchIndicator');
  if (!branchIndicator) {
    branchIndicator = document.createElement('span');
    branchIndicator.id = 'branchIndicator';
    header.appendChild(branchIndicator);
  }

  const login = typeof getLogin === 'function' ? await getLogin() : window.currentLogin;
  const warnings = [];
  for (const repoDesc of getMountedRepos()) {
    if (repoDesc.mode === 'ro') continue;
    const dir = getRepoDir(repoDesc);
    try {
      await pfs.stat(dir + '/.git');
      const branch = await git.currentBranch({ fs: pfs, dir, fullname: false });
      const primary = await detectPrimaryBranch(repoDesc);
      if (branch && branch !== primary) {
        let linkHtml = '';
        if (login?.token) {
          try {
            const pr = await getOrCreatePRForBranch(repoDesc, branch, primary, login);
            const prUrl = `https://github.com/${repoDesc.owner}/${repoDesc.repo}/pull/${pr.number}/conflicts`;
            linkHtml = ` - <a href="${prUrl}" target="_blank" class="branch-warning-link">Resolve Conflicts</a>`;
          } catch (e) {
            linkHtml = ` - PR error: ${e.message}`;
          }
        }
        warnings.push(`[WARNING ${repoDesc.label || repoDesc.repo || 'repo'}: diverged branch ${branch} (base: ${primary})${linkHtml}]`);
      }
    } catch {}
  }

  if (warnings.length === 0) {
    branchIndicator.textContent = '';
    branchIndicator.className = '';
  } else {
    branchIndicator.innerHTML = ' ' + warnings.join(' ');
  }
}

function isMissingGitObjectError(err) {
  return err?.code === 'NotFoundError' || /Could not find [0-9a-f]{40}/i.test(err?.message || '');
}

// ----- Single-Repo Sync (unlocked & locked) -----
async function syncSingleRepoUnlocked(repoDesc, login) {
  const repoName = repoDesc.label || repoDesc.repo || 'repo';
  try {
    if (repoDesc.mode !== 'ro') {
      await commitChangesInRepo(repoDesc, 'Auto-commit pre-sync', login);
    }
    const updatedFromFetch = await cloneOrFetchRepo(repoDesc, login);
    const updatedFromPrimary = await updateLocalToOriginPrimaryIfPossible(repoDesc, login);
    if (repoDesc.mode !== 'ro') {
      await pushOrDivergeAndPushRepo(repoDesc, login);
    }
    return updatedFromFetch || updatedFromPrimary;
  } catch (err) {
    if (isMissingGitObjectError(err)) {
      console.warn(`syncSingleRepoUnlocked(${repoDesc.slug}): missing git object, auto-recovering via clean re-clone`, err);
      updateGitSyncStatus(
        `recovering ${repoName} (missing git object)…`,
        false,
        'orange',
        `missing local git object (${err?.message || err}) — wiping & re-cloning ${repoName}…`,
        repoDesc
      );
      try {
        const dir = getRepoDir(repoDesc);
        await rmRecursive(dir);
        try { await pfs.rmdir(dir); } catch {}
        await cloneOrFetchRepo(repoDesc, login);
        return true;
      } catch (recErr) {
        console.error(`syncSingleRepoUnlocked(${repoDesc.slug}) recovery failed:`, recErr);
        updateGitSyncStatus(`sync recovery error (${repoName}): ${recErr?.message || recErr}`, true, null, null, repoDesc);
        return false;
      }
    }
    console.error(`syncSingleRepoUnlocked(${repoDesc.slug}) error:`, err);
    updateGitSyncStatus(`sync error (${repoName}): ${err?.message || err}`, true, null, null, repoDesc);
    return false;
  }
}

async function syncSingleRepo(repoDesc, login = null) {
  const resolvedLogin = login || (typeof getLogin === 'function' ? await getLogin() : window.currentLogin);
  return withRepoLock(repoDesc.slug, () => syncSingleRepoUnlocked(repoDesc, resolvedLogin));
}

// ----- Recursive DAG Sync Across All Mounted Content Repos -----
async function readLocalRepoConfig(repoDesc) {
  try {
    const raw = await pfs.readFile(`${getRepoDir(repoDesc)}/ueue-config.json`, 'utf8');
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

async function getRootImports(login) {
  // 1. Local pending or synced imports from settings-sync
  const localImports = window.yew?.settingsSync?.getLocalImports?.();
  if (Array.isArray(localImports) && localImports.length > 0) return localImports;

  // 2. Cached or on-disk account settings config
  let cfg = window.yew?.settingsSync?.getCachedAccountConfig?.();
  if (!cfg && window.yew?.settingsSync?.loadLocalSettingsConfig) {
    cfg = await window.yew.settingsSync.loadLocalSettingsConfig();
  }
  if (Array.isArray(cfg?.imports) && cfg.imports.length > 0) return cfg.imports;

  // 3. Seed from login.repo if account settings hasn't declared imports yet
  if (login?.repo) {
    return [{ url: login.repo, mode: 'rw' }];
  }
  return [];
}

async function syncAllRepos(opts = {}) {
  const login = typeof getLogin === 'function' ? await getLogin() : window.currentLogin;
  if (!login || !login.token) return [];
  window.currentLogin = login;

  // Delegate to SharedWorker coordinator when active (coalesces sync across all 100+ open tabs!)
  const rc = window.yew?.repoClient;
  if (rc) {
    if (!rc.isSharedWorkerReady()) {
      await rc.initRepoClient().catch(() => false);
    }
    if (rc.isSharedWorkerReady()) {
      await rc.pushConfigUpdate();
      const res = await rc.syncAll({ force: Boolean(opts?.force) });
      if (Array.isArray(res?.repos) && res.repos.length > 0) {
        saveMountedReposCache(res.repos);
      }
      if (typeof loadBackendData === 'function') {
        await loadBackendData();
        document.dispatchEvent(new Event('backendUpdated'));
      }
      return res?.repos || [];
    }
  }

  updateGitSyncStatus('resolving repos…');
  const rootImports = await getRootImports(login);
  const rootKey = login.settingsRepo
    ? (window.yew?.repos?.canonicalRepoKey?.(login.settingsRepo) || login.settingsRepo.toLowerCase())
    : '';

  let anyUpdated = false;
  const resolveFn = window.yew?.repos?.resolveRepoDag;
  let dagResult;

  if (typeof resolveFn === 'function') {
    dagResult = await resolveFn({
      rootImports,
      rootKey,
      readRepoConfig: async (repoDesc) => {
        const updated = await syncSingleRepo(repoDesc, login);
        if (updated) anyUpdated = true;
        return readLocalRepoConfig(repoDesc);
      },
    });
  } else {
    // Minimal fallback if bridge.js hasn't loaded yet
    const repos = rootImports.map(e => {
      const p = fallbackParseRepoUrl(typeof e === 'string' ? e : e.url);
      return {
        ...p,
        key: p.url.toLowerCase(),
        branch: e.branch || '',
        label: e.label || p.repo,
        mode: e.mode === 'ro' ? 'ro' : 'rw',
        file: e.file || 'ueue-media-tracking.json',
        authorName: e.authorName || '',
        enabled: true,
        depth: 0,
        importedBy: 'root',
      };
    });
    for (const r of repos) {
      const updated = await syncSingleRepo(r, login);
      if (updated) anyUpdated = true;
    }
    dagResult = { repos, edges: [], cycles: [] };
  }

  lastDag = dagResult;
  saveMountedReposCache(dagResult.repos);

  if (typeof loadBackendData === 'function') {
    await loadBackendData();
    document.dispatchEvent(new Event('backendUpdated'));
    if (anyUpdated) broadcastRepoUpdated('fetch');
  }
  await updateDivergedBranchNotice();

  const count = dagResult.repos.length;
  const summary = count > 0 ? 'tracking synced' : 'no tracking repos';
  updateGitSyncStatus(summary, false, 'green', `${count} tracking repo(s) synced`);
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('ueue:reposStatus', { detail: { statuses: repoStatuses, dag: lastDag } }));
  }
  return dagResult.repos;
}

// ----- Cleanup on Logout -----
async function rmRecursive(dirPath) {
  let entries;
  try { entries = await pfs.readdir(dirPath); } catch { return; }
  for (const name of entries) {
    const full = `${dirPath}/${name}`;
    try {
      const st = await pfs.lstat(full);
      if (st.isDirectory()) {
        await rmRecursive(full);
        await pfs.rmdir(full);
      } else {
        await pfs.unlink(full);
      }
    } catch {}
  }
}

async function verifyAllBranchesOnRemote(login = null) {
  const resolvedLogin = login || (typeof getLogin === 'function' ? await getLogin() : window.currentLogin);
  const authObj = getAuthObj(resolvedLogin);
  const onAuth = authObj ? () => authObj : undefined;
  const blockers = [];
  const verified = [];

  for (const repoDesc of getMountedRepos()) {
    if (repoDesc.mode === 'ro') continue;
    const repoName = repoDesc.label || repoDesc.repo || repoDesc.slug;
    const dir = getRepoDir(repoDesc);
    try { await pfs.stat(dir + '/.git'); } catch { continue; }

    // 1. Check for uncommitted working-tree changes
    try {
      const matrix = await git.statusMatrix({ fs: pfs, dir });
      const dirtyFiles = matrix.filter(row => !(row[1] === row[2] && row[2] === row[3])).map(row => row[0]);
      if (dirtyFiles.length) {
        blockers.push(`${repoName}: uncommitted changes in ${dirtyFiles.join(', ')}`);
      }
    } catch (err) {
      blockers.push(`${repoName}: could not inspect working tree (${err?.message || err})`);
    }

    // 2. Fetch live remote branch refs directly from GitHub
    let serverRefs = [];
    try {
      serverRefs = await git.listServerRefs({
        ...getGitHttpOptions(resolvedLogin),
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

    // 3. Verify every local branch tip exists on remote (exact tip match or ancestor of remote tip)
    let localBranches = [];
    try {
      localBranches = await git.listBranches({ fs: pfs, dir });
    } catch (err) {
      blockers.push(`${repoName}: could not list local branches (${err?.message || err})`);
      continue;
    }

    for (const br of localBranches) {
      let localOid = '';
      try {
        localOid = await git.resolveRef({ fs: pfs, dir, ref: br });
      } catch {
        // Unborn / dangling ref with no commit
        continue;
      }
      let onRemote = allRemoteOids.has(localOid);
      if (!onRemote && remoteByBranch.has(br)) {
        const remoteTip = remoteByBranch.get(br);
        onRemote = await git.isDescendent({ fs: pfs, dir, oid: remoteTip, ancestor: localOid }).catch(() => false);
      }
      if (onRemote) {
        verified.push(`${repoName}/${br}@${localOid.slice(0, 7)}`);
      } else {
        blockers.push(`${repoName}/${br}@${localOid.slice(0, 7)} is NOT on GitHub`);
      }
    }
  }

  return { ok: blockers.length === 0, blockers, verified };
}

async function clearLocalRepo() {
  clonePromises.clear();
  mountedRepos = [];
  lastDag = { repos: [], edges: [], cycles: [] };
  for (const k of Object.keys(repoStatuses)) delete repoStatuses[k];
  try { localStorage.removeItem(MOUNTED_REPOS_LS_KEY); } catch {}
  await rmRecursive(REPOS_ROOT);
  try { await pfs.rmdir(REPOS_ROOT); } catch {}
  // Also remove legacy /repo directory if present
  await rmRecursive('/repo');
  try { await pfs.rmdir('/repo'); } catch {}
  logGitOperation('Cleared all local LightningFS content repos on logout.');
}

// ----- Unified Sync Export -----
window.gitSync = {
  syncRepo: syncAllRepos,
  syncAllRepos,
  syncSingleRepo,
  syncSingleRepoUnlocked,
  withRepoLock,
  commitChangesInRepo,
  cloneOrFetchRepo,
  pushOrDivergeAndPushRepo,
  getMountedRepos,
  getMountedRepo,
  getRepoDir,
  getRepoStatuses: () => ({ ...repoStatuses }),
  getLastDag: () => lastDag,
  broadcastRepoUpdated,
  verifyAllBranchesOnRemote,
  clearLocalRepo,
  logOp: logGitOperation,
  get fs() { return getLazyFs(); },
  pfs,
  REPOS_ROOT,
};
