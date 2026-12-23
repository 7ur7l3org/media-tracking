/* js/git-sync.js */
// Thin compatibility facade forwarding 100% of git/repo operations to window.yew.repoClient
// (which hosts the single repo-core.js engine in a SharedWorker, or in-tab if SharedWorker is absent).
// Zero LightningFS, zero isomorphic-git, zero duplicated git sync logic in this file.

const gitOperationsLog = [];

function tsMs() {
  const d = new Date();
  const p = (n, w = 2) => String(n).padStart(w, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}`;
}

function logGitOperation(message, repoDesc = null) {
  const ts = tsMs();
  const prefix = repoDesc ? `[${repoDesc.label || repoDesc.repo}] ` : '';
  const line = `[${ts}] ${prefix}${message}`;
  gitOperationsLog.push(line);
  if (gitOperationsLog.length > 250) gitOperationsLog.shift();
  const logElem = document.getElementById('gitLogContent');
  if (logElem) {
    logElem.textContent = logElem.textContent ? `${logElem.textContent}\n${line}` : line;
  }
  window.yew?.debug?.logOp?.(`GIT ${prefix}${message}`, `${ts} +${Math.round(performance.now())}ms`);
}

function updateGitSyncStatus(message, isError = false, color = null, logMessage = null) {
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
  logGitOperation(fullLog);
}

async function getRepoClient() {
  if (!window.yew?.repoClient) {
    if (typeof window.waitForYew === 'function') {
      await window.waitForYew();
    } else {
      await new Promise((resolve) => {
        const start = Date.now();
        const check = () => {
          if (window.yew?.repoClient || Date.now() - start > 5000) resolve();
          else setTimeout(check, 25);
        };
        check();
      });
    }
  }
  const rc = window.yew?.repoClient;
  if (!rc) throw new Error('repoClient not loaded');
  if (!rc.isSharedWorkerReady()) await rc.initRepoClient();
  return rc;
}

async function syncAllRepos(opts = {}) {
  const rc = await getRepoClient();
  await rc.pushConfigUpdate();
  const res = await rc.syncAll(opts);
  return res?.repos || [];
}

function getMountedRepos() {
  return window.yew?.repoClient?.getMountedRepos?.() || [];
}

function getMountedRepo(slug) {
  return getMountedRepos().find(r => r.slug === slug) || null;
}

function getRepoStatuses() {
  return window.yew?.repoClient?.getRepoStatuses?.() || {};
}

function getLastDag() {
  return window.yew?.repoClient?.getLastDag?.() || { repos: [], edges: [], cycles: [] };
}

async function verifyAllBranchesOnRemote() {
  const rc = await getRepoClient();
  return rc.verifyAllBranchesOnRemote();
}

async function clearLocalRepo(opts = {}) {
  const rc = await getRepoClient();
  return rc.clearLocalRepo(opts);
}

window.updateGitSyncStatus = updateGitSyncStatus;
window.gitSync = {
  syncRepo: syncAllRepos,
  syncAllRepos,
  getMountedRepos,
  getMountedRepo,
  getRepoStatuses,
  getLastDag,
  verifyAllBranchesOnRemote,
  clearLocalRepo,
  logOp: logGitOperation,
  REPOS_ROOT: '/repos',
};
