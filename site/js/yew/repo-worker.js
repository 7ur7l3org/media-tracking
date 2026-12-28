// site/js/yew/repo-worker.js
// Thin SharedWorker transport shell hosting site/js/yew/repo-core.js.
// Classic SharedWorker so importScripts loads local UMD bundles cleanly while dynamic import() loads repo-core.js.

/* global LightningFS, git, GitHttp, importScripts */

importScripts('/js/yew/storage-inhibitor.js');
importScripts('/external/@isomorphic-git_lightning-fs@4.10.5_dist_lightning-fs.min.js');

let gitLoaded = false;
function ensureGitLoaded() {
  if (gitLoaded) return;
  importScripts(
    '/external/isomorphic-git@1.45.16_index.umd.min.js',
    '/external/isomorphic-git@1.45.16_http_web_index.umd.js'
  );
  gitLoaded = true;
}

const ports = new Set();
function broadcast(msg) {
  for (const port of Array.from(ports)) {
    try {
      port.postMessage(msg);
    } catch {
      ports.delete(port);
    }
  }
}

const isShareWorker = (() => {
  try { return new URL(self.location.href).searchParams.get('share') === '1'; } catch { return false; }
})();

let corePromise = null;
function getCore() {
  if (!corePromise) {
    corePromise = import('./repo-core.js').then(({ createRepoCore }) =>
      createRepoCore({
        LightningFS,
        fsName: isShareWorker ? 'ueue-share-fs' : 'repoFS',
        ensureGitLoaded,
        getGit: () => git,
        getGitHttp: () => GitHttp,
        emit: broadcast,
        getTabCount: () => ports.size,
      })
    );
  }
  return corePromise;
}

let deactivateTimer = null;

self.onconnect = (event) => {
  const port = event.ports[0];
  ports.add(port);
  if (deactivateTimer) {
    clearTimeout(deactivateTimer);
    deactivateTimer = null;
  }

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
      const core = await getCore();
      if (method === 'disconnect') {
        ports.delete(port);
        if (ports.size === 0) {
          // Debounce deactivateFs so same-tab navigations (which reconnect in ~50-150ms)
          // never tear down LightningFS while an in-flight push or commit is running.
          if (deactivateTimer) clearTimeout(deactivateTimer);
          deactivateTimer = setTimeout(async () => {
            deactivateTimer = null;
            if (ports.size === 0) {
              try { await core.handleCommand('deactivateFs'); } catch {}
            }
          }, 2500);
        }
        reply(true, { ok: true });
        return;
      }
      const data = await core.handleCommand(method, payload || {});
      reply(true, data);
    } catch (err) {
      reply(false, err?.message || String(err));
    }
  };

  port.start();
};
