// site/js/yew/settings-sync.js
// Tab-side settings state helpers (localStorage config/imports/tvdb-covers cache) +
// thin RPC forwarding to repo-core.js via window.yew.repoClient.
// Zero LightningFS, zero isomorphic-git, zero duplicated git sync logic in this file.

import { getGitTransportMode, getWispUrl, setGitTransportMode, setWispUrl } from './wisp-http.js';

export const SETTINGS_REPO_DIR = '/settings-repo';
const SETTINGS_DIRTY_KEY = 'ueue.settingsDirty';
const LOCAL_IMPORTS_KEY = 'ueue.imports';
const LOCAL_SHARES_KEY = 'ueue.shares';
const TVDB_COVERS_LS_KEY = 'ueue.tvdbCovers.v1';
const CONFIG_SCHEMA_URL = 'https://ueue.7ur.it/schemas/ueue-config.schema.json';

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
let lastSyncStatus = '';

function mirrorTvdbCoversToLocalStorage() {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(TVDB_COVERS_LS_KEY, JSON.stringify(cachedTvdbCovers));
    }
  } catch {}
}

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

export function getLocalShares() {
  try {
    const raw = localStorage.getItem(LOCAL_SHARES_KEY);
    if (raw) {
      const arr = JSON.parse(raw);
      if (Array.isArray(arr)) return arr;
    }
  } catch {}
  if (Array.isArray(cachedConfig?.shares)) return cachedConfig.shares;
  return [];
}

export function setLocalShares(sharesArr) {
  try {
    if (Array.isArray(sharesArr)) {
      localStorage.setItem(LOCAL_SHARES_KEY, JSON.stringify(sharesArr));
    } else {
      localStorage.removeItem(LOCAL_SHARES_KEY);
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

export function getCachedAccountConfig() {
  return cachedConfig;
}

export function getSettingsDiff() {
  const remote = cachedConfig;
  const local = snapshotLocalSettings(remote || {});
  if (!remote || typeof remote !== 'object') {
    return { ready: false, changes: [] };
  }
  const changes = [];
  const checkSection = (key, label) => {
    const a = JSON.stringify(remote[key] ?? null);
    const b = JSON.stringify(local[key] ?? null);
    if (a !== b) {
      changes.push({ key, label, remote: remote[key], local: local[key] });
    }
  };
  checkSection('ui', 'UI preferences');
  checkSection('pipe', 'Git transport / Wisp');
  checkSection('tokens', 'API tokens');
  checkSection('repos', 'Default tracking repo');
  checkSection('imports', 'Mounted repositories');
  checkSection('shares', 'Share links');
  checkSection('favoriteArt', 'Favorite art');
  checkSection('extensions', 'Extensions');
  return { ready: true, changes };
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
  mirrorTvdbCoversToLocalStorage();
  window.yew?.repoClient?.writeTvdbCovers?.(cachedTvdbCovers).catch(() => {});
}

export async function loadLocalTvdbCovers() {
  return cachedTvdbCovers;
}

export function getSettingsSyncStatus() {
  return lastSyncStatus;
}

function setStatus(msg, { silent = false } = {}) {
  lastSyncStatus = msg;
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('ueue:settingsStatus', { detail: { msg, silent } }));
  }
}

export async function getLastSettingsCommitInfo() {
  const rc = window.yew?.repoClient;
  if (!rc) return null;
  try {
    return await rc.getLastSettingsCommitInfo();
  } catch {
    return null;
  }
}

export function snapshotLocalSettings(base = {}) {
  const ls = (k) => { try { return localStorage.getItem(k); } catch { return null; } };
  const localImports = getLocalImports();
  const baseImports = Array.isArray(base.imports) ? base.imports : [];
  let imports = Array.isArray(localImports) ? localImports : baseImports;
  if (imports.length === 0 && window.currentLogin?.repo) {
    imports = [{ url: window.currentLogin.repo, mode: 'rw' }];
  }
  const localShares = getLocalShares();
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
    shares: Array.isArray(localShares) ? localShares : (Array.isArray(base.shares) ? base.shares : []),
    favoriteArt: base.favoriteArt || {},
    extensions: Array.isArray(base.extensions) ? base.extensions : [],
  };
}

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
      if (!prev && cfg.tokens.tvdb && window.currentEntity && typeof window.renderEntity === 'function') {
        window.renderEntity(window.currentEntity, window.currentEntity.id, false);
      }
    }
    if (Array.isArray(cfg.imports)) {
      setLocalImports(cfg.imports);
    }
    setLocalShares(Array.isArray(cfg.shares) ? cfg.shares : []);
  } catch (err) {
    console.warn('Error applying synced ueue-config.json:', err);
  }
  window.yew?.debug?.render?.();
}

export async function loadLocalSettingsConfig() {
  return cachedConfig;
}

export async function syncSettingsRepo(login, { force = false, silent = false } = {}) {
  const settingsRepo = login?.settingsRepo;
  if (!settingsRepo || !login?.token) return null;
  const rc = window.yew?.repoClient;
  if (!rc) return null;
  const preserveLocal = isSettingsDirty() && !force;
  const res = await rc.syncSettings({ force }).catch((err) => ({ error: err?.message || String(err) }));
  if (!res) return null;
  if (res.tvdbCovers && typeof res.tvdbCovers === 'object') {
    cachedTvdbCovers = { ...res.tvdbCovers, ...cachedTvdbCovers };
    mirrorTvdbCoversToLocalStorage();
  }
  if (res.config) {
    cachedConfig = res.config;
    if (!preserveLocal) {
      applyConfigToLocal(res.config);
      setSettingsDirty(false);
    }
    await rc.pushConfigUpdate();
    setStatus(preserveLocal ? 'Unpushed local changes (remote not applied)' : 'Settings synced', { silent });
  } else if (res.error) {
    setStatus(`Settings sync error: ${res.error}`, { silent: false });
  } else {
    setStatus('Settings repo connected (no ueue-config.json yet)', { silent });
  }
  return res.config || null;
}

export async function pushLocalSettings(message = 'Update ueue-config.json') {
  const rc = window.yew?.repoClient;
  if (!rc) {
    setStatus('Repo coordinator unavailable');
    return false;
  }
  const nextCfg = snapshotLocalSettings(cachedConfig || {});
  const res = await rc.pushSettings({
    config: nextCfg,
    tvdbCovers: cachedTvdbCovers,
    message,
  }).catch((err) => ({ ok: false, status: `Settings push error: ${err?.message || err}` }));
  if (res?.ok) {
    cachedConfig = res.config || nextCfg;
    if (res.tvdbCovers) {
      cachedTvdbCovers = res.tvdbCovers;
      mirrorTvdbCoversToLocalStorage();
    }
    setSettingsDirty(false);
    await rc.pushConfigUpdate();
  }
  if (res?.status) setStatus(res.status);
  return Boolean(res?.ok);
}

export async function clearSettingsRepo() {
  cachedConfig = null;
  cachedTvdbCovers = {};
  lastSyncStatus = '';
  setSettingsDirty(false);
  setLocalImports(null);
  setLocalShares(null);
  try { localStorage.removeItem(TVDB_COVERS_LS_KEY); } catch {}
  await window.yew?.repoClient?.clearLocalRepo?.({ includeSettings: true }).catch(() => {});
}
