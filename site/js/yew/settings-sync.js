// site/js/yew/settings-sync.js
// Offline-first, zero-trust Git sync for private `ueue-account-settings` (`ueue-config.json`).
// Clones into `/settings-repo` in LightningFS (completely isolated from `/repo` tracking data),
// works 100% offline, and syncs over Wisp+TLS (or legacy CORS proxy fallback).

import { createWispGitHttp, getGitTransportMode, getWispUrl, setGitTransportMode, setWispUrl } from './wisp-http.js';

export const SETTINGS_REPO_DIR = '/settings-repo';
const CONFIG_FILENAME = 'ueue-config.json';
const TVDB_COVERS_FILENAME = 'tvdb-covers.json';
const SETTINGS_DIRTY_KEY = 'ueue.settingsDirty';
const LOCAL_IMPORTS_KEY = 'ueue.imports';
const CONFIG_SCHEMA_URL = 'https://ueue.7ur.it/schemas/ueue-config.schema.json';

export function getLocalImports() {
  try {
    const raw = localStorage.getItem(LOCAL_IMPORTS_KEY);
    if (raw) {
      const arr = JSON.parse(raw);
      if (Array.isArray(arr)) return arr;
    }
  } catch {}
  if (Array.isArray(cachedConfig?.imports)) return cachedConfig.imports;
  return null;
}

export function setLocalImports(importsArr) {
  try {
    if (Array.isArray(importsArr)) {
      localStorage.setItem(LOCAL_IMPORTS_KEY, JSON.stringify(importsArr));
    } else {
      localStorage.removeItem(LOCAL_IMPORTS_KEY);
    }
  } catch {}
}

export function isSettingsDirty() {
  try { return localStorage.getItem(SETTINGS_DIRTY_KEY) === '1'; } catch { return false; }
}

export function setSettingsDirty(dirty) {
  try {
    if (dirty) localStorage.setItem(SETTINGS_DIRTY_KEY, '1');
    else localStorage.removeItem(SETTINGS_DIRTY_KEY);
  } catch {}
}

let settingsQueue = Promise.resolve();
function withSettingsLock(fn) {
  const next = settingsQueue.then(fn, fn);
  settingsQueue = next.catch(() => {});
  return next;
}

const TVDB_COVERS_LS_KEY = 'ueue.tvdbCovers.v1';

let cachedConfig = null;
let cachedTvdbCovers = (() => {
  try {
    if (typeof localStorage !== 'undefined') {
      const raw = localStorage.getItem(TVDB_COVERS_LS_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object') return parsed;
      }
    }
  } catch {}
  return {};
})();
let tvdbCoversDirty = false;
let lastSyncStatus = '';

function mirrorTvdbCoversToLocalStorage() {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(TVDB_COVERS_LS_KEY, JSON.stringify(cachedTvdbCovers));
    }
  } catch {}
}

export function getCachedAccountConfig() {
  return cachedConfig;
}

export function getSyncedTvdbCover(qid) {
  return qid ? (cachedTvdbCovers[qid] || null) : null;
}

export function getSyncedTvdbCoverCount() {
  return Object.keys(cachedTvdbCovers).length;
}

export function recordTvdbCover(qid, cover) {
  if (!qid || !cover || !String(cover.source || '').startsWith('tvdb')) return;
  const entry = {
    thumbUrl: cover.thumbUrl || null,
    fullUrl: cover.fullUrl || null,
    backgroundUrl: cover.backgroundUrl || null,
    source: cover.source,
  };
  const prev = cachedTvdbCovers[qid];
  if (
    prev &&
    prev.thumbUrl === entry.thumbUrl &&
    prev.fullUrl === entry.fullUrl &&
    prev.backgroundUrl === entry.backgroundUrl &&
    prev.source === entry.source
  ) {
    return;
  }
  cachedTvdbCovers[qid] = entry;
  tvdbCoversDirty = true;
  mirrorTvdbCoversToLocalStorage();
  // Persist quietly into local LightningFS /settings-repo so it's included on next Settings push
  const pfs = window.gitSync?.pfs;
  if (pfs) {
    withSettingsLock(async () => {
      try {
        await pfs.stat(`${SETTINGS_REPO_DIR}/.git`);
        const sorted = Object.fromEntries(Object.keys(cachedTvdbCovers).sort().map(k => [k, cachedTvdbCovers[k]]));
        await pfs.writeFile(`${SETTINGS_REPO_DIR}/${TVDB_COVERS_FILENAME}`, JSON.stringify(sorted, null, 2) + '\n', 'utf8');
      } catch {}
    });
  }
}

export async function loadLocalTvdbCovers() {
  const pfs = window.gitSync?.pfs;
  if (!pfs) return {};
  try {
    const raw = await pfs.readFile(`${SETTINGS_REPO_DIR}/${TVDB_COVERS_FILENAME}`, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object') {
      // Merge (preserve any newly discovered local entries not yet pushed)
      cachedTvdbCovers = { ...parsed, ...cachedTvdbCovers };
      mirrorTvdbCoversToLocalStorage();
      return cachedTvdbCovers;
    }
  } catch {}
  return cachedTvdbCovers;
}

export function getSettingsSyncStatus() {
  return lastSyncStatus;
}

function setStatus(msg) {
  lastSyncStatus = msg;
  if (typeof window !== 'undefined') {
    const raw = String(msg || '');
    const isErr = /error|failed/i.test(raw);
    const whisper = raw ? (raw[0].toLowerCase() + raw.slice(1)) : '';
    if (typeof window.updateGitSyncStatus === 'function') {
      window.updateGitSyncStatus(whisper, isErr, null, `[settings] ${raw}`);
    } else {
      window.gitSync?.logOp?.(`[settings] ${raw}`);
    }
    window.dispatchEvent(new CustomEvent('ueue:settingsStatus', { detail: { msg } }));
  }
}

export async function getLastSettingsCommitInfo() {
  const pfs = window.gitSync?.pfs;
  if (!pfs || !window.git) return null;
  try {
    const commits = await window.git.log({ fs: pfs, dir: SETTINGS_REPO_DIR, depth: 1 });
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

function getHttpOpts(login) {
  if (getGitTransportMode() === 'wisp') {
    return { http: createWispGitHttp(), corsProxy: '' };
  }
  return { http: window.GitHttp, corsProxy: login?.corsProxy || '' };
}

function getAuthObj(login) {
  return { username: 'x-access-token', password: login.token, oauth2format: 'github' };
}

/**
 * Snapshot current browser settings into the canonical ueue-config.json shape,
 * preserving any existing favoriteArt / extensions / unknown fields.
 */
export function snapshotLocalSettings(base = {}) {
  const ls = (k) => { try { return localStorage.getItem(k); } catch { return null; } };
  const localImports = getLocalImports();
  const baseImports = Array.isArray(base.imports) ? base.imports : [];
  let imports = Array.isArray(localImports) ? localImports : baseImports;
  // Seed imports with current login.repo if empty so new configs automatically list the user's tracking repo
  if (imports.length === 0 && window.currentLogin?.repo) {
    imports = [{ url: window.currentLogin.repo, mode: 'rw' }];
  }
  return {
    $schema: CONFIG_SCHEMA_URL,
    ...base,
    version: 1,
    ui: {
      ...(base.ui || {}),
      theme: ls('theme') || '',
      inlineIds: ls('ueue.inlineIds') === 'sup' ? 'sup' : 'off',
      sqid: ls('ueue.sqid') === '1',
      edgeCache: ls('ueue.edgeCache') !== '0',
      inlineDebug: ls('ueue.debug.inline') === '1',
    },
    pipe: {
      ...(base.pipe || {}),
      gitTransport: getGitTransportMode(),
      wispUrl: getWispUrl(),
    },
    tokens: {
      ...(base.tokens || {}),
      tvdb: (ls('ueue.tvdbKey') || '').trim(),
    },
    repos: {
      ...(base.repos || {}),
      tracking: window.currentLogin?.repo || base.repos?.tracking || '',
    },
    imports,
    favoriteArt: base.favoriteArt || {},
    extensions: Array.isArray(base.extensions) ? base.extensions : [],
  };
}

/**
 * Applies a loaded ueue-config.json object into local browser state immediately.
 */
export function applyConfigToLocal(cfg) {
  if (!cfg || typeof cfg !== 'object') return;
  cachedConfig = cfg;
  try {
    if (cfg.ui) {
      if (typeof cfg.ui.theme === 'string' && typeof window.setTheme === 'function') {
        window.setTheme(cfg.ui.theme);
      }
      if (typeof cfg.ui.inlineIds === 'string' && typeof window.setInlineIdsMode === 'function') {
        window.setInlineIdsMode(cfg.ui.inlineIds);
      }
      if (typeof cfg.ui.sqid === 'boolean' && typeof window.setSqidMode === 'function') {
        window.setSqidMode(cfg.ui.sqid);
      }
      if (typeof cfg.ui.edgeCache === 'boolean') {
        localStorage.setItem('ueue.edgeCache', cfg.ui.edgeCache ? '1' : '0');
      }
      if (typeof cfg.ui.inlineDebug === 'boolean') {
        localStorage.setItem('ueue.debug.inline', cfg.ui.inlineDebug ? '1' : '0');
      }
    }
    if (cfg.pipe) {
      if (cfg.pipe.gitTransport === 'wisp' || cfg.pipe.gitTransport === 'cors') {
        setGitTransportMode(cfg.pipe.gitTransport);
      }
      if (typeof cfg.pipe.wispUrl === 'string' && cfg.pipe.wispUrl.trim()) {
        setWispUrl(cfg.pipe.wispUrl.trim());
      }
    }
    if (cfg.tokens && typeof cfg.tokens.tvdb === 'string') {
      const prev = localStorage.getItem('ueue.tvdbKey') || '';
      if (cfg.tokens.tvdb) localStorage.setItem('ueue.tvdbKey', cfg.tokens.tvdb);
      else localStorage.removeItem('ueue.tvdbKey');
      // If TVDB key just arrived on a fresh device and an entity is open, refresh hero artwork
      if (!prev && cfg.tokens.tvdb && window.currentEntity && typeof window.renderEntity === 'function') {
        window.renderEntity(window.currentEntity, window.currentEntity.id, false);
      }
    }
    if (Array.isArray(cfg.imports)) {
      setLocalImports(cfg.imports);
    }
  } catch (err) {
    console.warn('Error applying synced ueue-config.json:', err);
  }
  window.yew?.debug?.render?.();
}

/**
 * Reads ueue-config.json from the local LightningFS /settings-repo (works 100% offline).
 */
export async function loadLocalSettingsConfig() {
  const pfs = window.gitSync?.pfs;
  if (!pfs) return null;
  try {
    const raw = await pfs.readFile(`${SETTINGS_REPO_DIR}/${CONFIG_FILENAME}`, 'utf8');
    const parsed = JSON.parse(raw);
    cachedConfig = parsed;
    return parsed;
  } catch {
    return null;
  }
}

/**
 * Clones or fetches `/settings-repo` from GitHub, fast-forwards if remote is ahead,
 * and hydrates local settings immediately.
 */
export async function syncSettingsRepo(login, { force = false } = {}) {
  const settingsRepo = login?.settingsRepo;
  if (!settingsRepo || !login?.token) return null;

  // Delegate git clone/fetch to the SharedWorker (single Wisp+TLS pipe across the whole browser!)
  const rc = window.yew?.repoClient;
  if (rc) {
    if (!rc.isSharedWorkerReady()) {
      await rc.initRepoClient().catch(() => false);
    }
    if (rc.isSharedWorkerReady()) {
      const preserveLocal = isSettingsDirty() && !force;
      const res = await rc.syncSettings({ force }).catch(() => null);
      if (res) {
        if (res.tvdbCovers && typeof res.tvdbCovers === 'object') {
          cachedTvdbCovers = res.tvdbCovers;
          try { localStorage.setItem(TVDB_COVERS_LS_KEY, JSON.stringify(res.tvdbCovers)); } catch {}
        }
        if (res.config) {
          cachedConfig = res.config;
          if (!preserveLocal) {
            applyConfigToLocal(res.config);
            setSettingsDirty(false);
          }
          await rc.pushConfigUpdate();
        }
        return res.config || null;
      }
    }
  }

  if (!window.git || !window.gitSync?.pfs) return null;

  return withSettingsLock(async () => {
    const pfs = window.gitSync.pfs;
    const httpOpts = getHttpOpts(login);
    const authObj = getAuthObj(login);
    const preserveLocal = isSettingsDirty() && !force;

    // 1. Immediately hydrate from offline cache if already cloned (unless user has unpushed local edits)
    const offlineCfg = await loadLocalSettingsConfig();
    await loadLocalTvdbCovers();
    if (offlineCfg && !preserveLocal) applyConfigToLocal(offlineCfg);

    let exists = false;
    try {
      await pfs.stat(`${SETTINGS_REPO_DIR}/.git`);
      exists = true;
    } catch {}

    try {
      if (!exists) {
        setStatus('Cloning settings repo…');
        try { await pfs.mkdir(SETTINGS_REPO_DIR); } catch {}
        await window.git.clone({
          fs: pfs,
          ...httpOpts,
          dir: SETTINGS_REPO_DIR,
          url: settingsRepo,
          singleBranch: true,
          depth: 1,
          onAuth: () => authObj,
        });
      } else {
        setStatus('Fetching settings…');
        await window.git.fetch({
          fs: pfs,
          ...httpOpts,
          dir: SETTINGS_REPO_DIR,
          singleBranch: true,
          onAuth: () => authObj,
        });
        const branch = await window.git.currentBranch({ fs: pfs, dir: SETTINGS_REPO_DIR }) || 'main';
        const localOid = await window.git.resolveRef({ fs: pfs, dir: SETTINGS_REPO_DIR, ref: 'HEAD' }).catch(() => null);
        const remoteOid = await window.git.resolveRef({ fs: pfs, dir: SETTINGS_REPO_DIR, ref: `origin/${branch}` }).catch(() => null);
        if (remoteOid && localOid && remoteOid !== localOid) {
          const isAnc = await window.git.isDescendent({ fs: pfs, dir: SETTINGS_REPO_DIR, oid: remoteOid, ancestor: localOid }).catch(() => false);
          if (isAnc) {
            await window.git.writeRef({ fs: pfs, dir: SETTINGS_REPO_DIR, ref: `refs/heads/${branch}`, value: remoteOid, force: true });
            await window.git.checkout({ fs: pfs, dir: SETTINGS_REPO_DIR, ref: branch, force: true });
          }
        }
      }
      const freshCfg = await loadLocalSettingsConfig();
      await loadLocalTvdbCovers();
      if (preserveLocal) {
        setStatus('Unpushed local changes (remote not applied)');
      } else if (freshCfg) {
        applyConfigToLocal(freshCfg);
        setSettingsDirty(false);
        setStatus('Settings synced');
      } else {
        setStatus('Settings repo connected (no ueue-config.json yet)');
      }
      return freshCfg;
    } catch (err) {
      console.warn('Settings repo sync failed:', err);
      setStatus(`Settings sync error: ${err?.message || err}`);
      return offlineCfg;
    }
  });
}

/**
 * Writes the current local settings to `/settings-repo/ueue-config.json`, commits, and pushes.
 */
export async function pushLocalSettings(message = 'Update ueue-config.json') {
  const login = typeof window.getLogin === 'function' ? await window.getLogin() : window.currentLogin;
  if (!login?.settingsRepo || !login?.token || !window.git || !window.gitSync?.pfs) {
    setStatus('No settings repo configured');
    return false;
  }

  return withSettingsLock(async () => {
    const pfs = window.gitSync.pfs;
    const httpOpts = getHttpOpts(login);
    const authObj = getAuthObj(login);
    try {
      let exists = false;
      try { await pfs.stat(`${SETTINGS_REPO_DIR}/.git`); exists = true; } catch {}
      if (!exists) {
        try { await pfs.mkdir(SETTINGS_REPO_DIR); } catch {}
        await window.git.clone({
          fs: pfs,
          ...httpOpts,
          dir: SETTINGS_REPO_DIR,
          url: login.settingsRepo,
          singleBranch: true,
          depth: 1,
          onAuth: () => authObj,
        });
      }
      const existing = (await loadLocalSettingsConfig()) || cachedConfig || {};
      await loadLocalTvdbCovers();
      const nextCfg = snapshotLocalSettings(existing);
      const nextText = JSON.stringify(nextCfg, null, 2) + '\n';
      let prevText = '';
      try { prevText = await pfs.readFile(`${SETTINGS_REPO_DIR}/${CONFIG_FILENAME}`, 'utf8'); } catch {}

      const sortedCovers = Object.fromEntries(Object.keys(cachedTvdbCovers).sort().map(k => [k, cachedTvdbCovers[k]]));
      const hasCovers = Object.keys(sortedCovers).length > 0;
      const nextCoversText = hasCovers ? JSON.stringify(sortedCovers, null, 2) + '\n' : '';
      let prevCoversText = '';
      try { prevCoversText = await pfs.readFile(`${SETTINGS_REPO_DIR}/${TVDB_COVERS_FILENAME}`, 'utf8'); } catch {}

      const configChanged = prevText !== nextText;
      const coversChanged = hasCovers && prevCoversText !== nextCoversText;
      if (!configChanged && !coversChanged && !tvdbCoversDirty) {
        setSettingsDirty(false);
        setStatus('Settings already up to date');
        return true;
      }

      setStatus('Committing settings…');
      if (configChanged || !prevText) {
        await pfs.writeFile(`${SETTINGS_REPO_DIR}/${CONFIG_FILENAME}`, nextText, 'utf8');
        await window.git.add({ fs: pfs, dir: SETTINGS_REPO_DIR, filepath: CONFIG_FILENAME });
      }
      if (coversChanged || (hasCovers && tvdbCoversDirty)) {
        await pfs.writeFile(`${SETTINGS_REPO_DIR}/${TVDB_COVERS_FILENAME}`, nextCoversText, 'utf8');
        await window.git.add({ fs: pfs, dir: SETTINGS_REPO_DIR, filepath: TVDB_COVERS_FILENAME });
      }
      const newOid = await window.git.commit({
        fs: pfs,
        dir: SETTINGS_REPO_DIR,
        message,
        author: { name: 'ueue', email: 'ueue@7ur.it' },
      });
      const shortOid = (newOid || '').slice(0, 7);
      const branch = await window.git.currentBranch({ fs: pfs, dir: SETTINGS_REPO_DIR }) || 'main';
      const pipeTag = getGitTransportMode() === 'wisp' ? `wisp+tls (${getWispUrl()})` : 'cors';
      setStatus(`Pushing ${shortOid} to ${branch} via ${pipeTag}…`);
      await window.git.push({
        fs: pfs,
        ...httpOpts,
        dir: SETTINGS_REPO_DIR,
        ref: branch,
        onAuth: () => authObj,
      });
      cachedConfig = nextCfg;
      tvdbCoversDirty = false;
      setSettingsDirty(false);
      setStatus(`Settings pushed (${shortOid})`);
      return true;
    } catch (err) {
      console.error('Failed to push settings:', err);
      setStatus(`Settings push error: ${err?.message || err}`);
      return false;
    }
  });
}

async function rmDirRec(pfs, dirPath) {
  let entries;
  try { entries = await pfs.readdir(dirPath); } catch { return; }
  for (const name of entries) {
    const full = `${dirPath}/${name}`;
    try {
      const st = await pfs.lstat(full);
      if (st.isDirectory()) { await rmDirRec(pfs, full); await pfs.rmdir(full); }
      else { await pfs.unlink(full); }
    } catch {}
  }
}

export async function clearSettingsRepo() {
  const pfs = window.gitSync?.pfs;
  cachedConfig = null;
  cachedTvdbCovers = {};
  tvdbCoversDirty = false;
  lastSyncStatus = '';
  setSettingsDirty(false);
  setLocalImports(null);
  if (!pfs) return;
  return withSettingsLock(async () => {
    await rmDirRec(pfs, SETTINGS_REPO_DIR);
    try { await pfs.rmdir(SETTINGS_REPO_DIR); } catch {}
  });
}
