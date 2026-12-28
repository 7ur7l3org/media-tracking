// site/js/yew/boot.js
// Single shared page-boot and sync orchestrator used by all pages
// (index/entity, queues, consumptions, settings). Eliminates duplicated boot glue,
// waitForYew races, and global getRepoClient() collisions.

import { getActiveSession } from './session.js';
import * as repoClient from './repo-client.js';
import * as settingsSync from './settings-sync.js';

/**
 * Resolves once window.yew is initialized. Safe to call from any page.
 */
export function waitForYew() {
  if (typeof window !== 'undefined' && window.yew?.repoClient) {
    return Promise.resolve(window.yew);
  }
  return new Promise((resolve) => {
    if (typeof window === 'undefined') return resolve(null);
    if (window.yew?.repoClient) return resolve(window.yew);
    window.addEventListener('ueue:yewReady', () => resolve(window.yew), { once: true });
  });
}

/**
 * Single canonical accessor for the initialized SharedWorker / in-tab repo client.
 */
export async function getReadyRepoClient() {
  if (!repoClient.isSharedWorkerReady()) {
    await repoClient.initRepoClient();
  }
  return repoClient;
}

/**
 * Unified page-load sync for all pages.
 * - In read-only share mode: uses URL session directly (no settings repo, no personal storage).
 * - In user mode: resolves login, syncs settings + content repos in parallel, and re-syncs if
 *   remote settings changed the mounted repo list.
 */
export async function syncOnPageLoad({ syncSettings = true, syncRepos = true } = {}) {
  try {
    const session = getActiveSession();
    const login = session.kind === 'share'
      ? session.login
      : (typeof window.getLogin === 'function' ? await window.getLogin() : null);

    if (!login?.token && !(login?.readOnlyShare && login?.shareRepos?.length)) {
      return null;
    }
    window.currentLogin = login;

    const prevImportsJson = session.allowLocalStorageFallback
      ? JSON.stringify(settingsSync.getLocalImports() || [])
      : '[]';

    const settingsTask = (syncSettings && session.writable && login.settingsRepo)
      ? settingsSync.syncSettingsRepo(login).catch((err) => {
          console.warn('Settings repo sync failed:', err);
          return null;
        })
      : Promise.resolve(null);

    const reposTask = (syncRepos && window.gitSync && typeof window.gitSync.syncRepo === 'function')
      ? window.gitSync.syncRepo()
      : Promise.resolve(null);

    const [freshCfg] = await Promise.all([settingsTask, reposTask]);

    if (syncRepos && session.writable && freshCfg) {
      const nextImportsJson = JSON.stringify(freshCfg?.imports || settingsSync.getLocalImports() || []);
      if (nextImportsJson !== prevImportsJson && window.gitSync?.syncRepo) {
        await window.gitSync.syncRepo({ force: true });
      }
    }
    return { session, login, config: freshCfg };
  } catch (err) {
    console.error('Page sync failed:', err);
    window.yew?.debug?.logOp?.(`BOOT sync ERR: ${err?.message || err}`);
    return null;
  }
}
