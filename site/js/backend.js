/* js/backend.js */

/**
 * Multi-Repo Tracking Backend & Unified Roll-up.
 *
 * - Reads `ueue-media-tracking.json` (or configured `file`) from every mounted
 *   content repository in LightningFS (`/repos/<slug>/<file>`).
 * - Builds a unified in-memory roll-up via `window.yew.repos.mergeContentRepos`,
 *   tagging each consumption & queue vote with `_repo`, `_repoLabel`, `_repoMode`,
 *   and `_rawIndex` (in-memory only, never written to disk).
 * - All mutations use `mutateRepo(slug, mutator, commitMessage)` which acquires
 *   that repo's independent cross-tab lock (`ueue-git-lock:<slug>`), re-reads
 *   fresh JSON from disk, stamps `by` from GitHub login (or repo `authorName`),
 *   writes, rebuilds roll-up, notifies other tabs, commits, and syncs.
 */

const CONTENT_SCHEMA_URL = 'https://ueue.7ur.it/schemas/ueue-content.schema.json';
const LAST_WRITE_REPO_KEY = 'ueue.lastWriteRepo';

let backendData = { media: {}, meta: { queues: [], queueOwners: {}, repos: [] } };
window.backendData = backendData;
let activeEntitySlice = null; // { qid, record, queueChoices, mediaCount, queueCount, rev }
window._entitySlice = null;

async function loadEntityTrackingSlice(qid) {
  if (!qid) return null;
  window._backendLoadState = 'loading';
  window._lastBackendLoadError = null;
  const login = typeof getLogin === 'function' ? await getLogin({ skipRefresh: true }) : window.currentLogin;
  if (!login || !login.token) {
    activeEntitySlice = null;
    window._entitySlice = null;
    window._backendLoadState = 'done';
    return null;
  }
  window.currentLogin = login;
  const rc = window.yew?.repoClient;
  if (rc) {
    if (!rc.isSharedWorkerReady()) await rc.initRepoClient().catch(() => false);
    if (rc.isSharedWorkerReady()) {
      try {
        const slice = await rc.getEntitySlice(qid);
        if (slice) {
          activeEntitySlice = slice;
          window._entitySlice = slice;
          window._lastBackendLoadError = slice.loadError || null;
          window._backendLoadState = 'done';
          window.yew?.debug?.recordSlot?.('backend', {
            status: slice.loadError ? 'degraded' : 'ok',
            detail: `slice(${qid}) rev=${slice.rev} · ${slice.mediaCount} items`,
          });
          return slice;
        }
      } catch (err) {
        console.warn('SharedWorker getEntitySlice failed, falling back:', err);
      }
    }
  }
  await loadBackendData();
  return null;
}
window.loadEntityTrackingSlice = loadEntityTrackingSlice;

function getWritableRepos() {
  const repos = window.gitSync?.getMountedRepos?.() || [];
  return repos.filter(r => r.mode !== 'ro');
}

function getDefaultWriteRepo() {
  const writable = getWritableRepos();
  if (writable.length === 0) return null;
  try {
    const saved = localStorage.getItem(LAST_WRITE_REPO_KEY);
    if (saved) {
      const match = writable.find(r => r.slug === saved);
      if (match) return match;
    }
  } catch {}
  return writable[0];
}

function setLastWriteRepo(slug) {
  if (!slug) return;
  try { localStorage.setItem(LAST_WRITE_REPO_KEY, slug); } catch {}
}

function getAuthorHandle(repoDesc, login) {
  return (repoDesc?.authorName || login?.user?.login || '').trim();
}

function fallbackMergeRepos(repoDocs) {
  if (window.yew?.repos?.mergeContentRepos) {
    return window.yew.repos.mergeContentRepos(repoDocs);
  }
  // Minimal inline fallback if bridge.js hasn't loaded yet
  const first = repoDocs[0]?.doc;
  if (first) {
    return {
      media: first.media || {},
      meta: {
        queues: Array.isArray(first.meta?.queues) ? first.meta.queues : [],
        queueOwners: {},
        repos: repoDocs.map(x => x.repo),
      },
    };
  }
  return { media: {}, meta: { queues: [], queueOwners: {}, repos: [] } };
}

async function loadBackendData() {
  window._backendLoadState = 'loading';
  window._lastBackendLoadError = null;
  // Local LightningFS reads must NEVER block on network GitHub App OAuth token refresh
  const login = typeof getLogin === 'function' ? await getLogin({ skipRefresh: true }) : window.currentLogin;
  if (!login || !login.token) {
    backendData = { media: {}, meta: { queues: [], queueOwners: {}, repos: [] } };
    window.backendData = backendData;
    window._backendLoadState = 'done';
    return backendData;
  }
  window.currentLogin = login;

  // Fast path: read authoritative merged snapshot from SharedWorker (0 LightningFS reads in tab!)
  const rc = window.yew?.repoClient;
  if (rc) {
    if (!rc.isSharedWorkerReady()) {
      await rc.initRepoClient().catch(() => false);
    }
    if (rc.isSharedWorkerReady()) {
      try {
        const res = await rc.getWorkerState();
        if (res && res.data) {
          backendData = res.data;
          window.backendData = backendData;
          window._lastBackendLoadError = res.loadError || null;
          window._backendLoadState = 'done';
          const itemCount = Object.keys(backendData?.media || {}).length;
          const repoCount = (res.mountedRepos || []).length;
          window.yew?.debug?.recordSlot?.('backend', {
            status: res.loadError ? 'degraded' : 'ok',
            detail: `worker rev=${res.rev} · ${repoCount} repos · ${itemCount} items`,
          });
          return backendData;
        }
      } catch (err) {
        console.warn('SharedWorker getWorkerState failed, falling back to in-tab read:', err);
      }
    }
  }

  const repos = window.gitSync?.getMountedRepos?.() || [];
  const repoDocs = [];
  const loadErrors = [];

  for (const repoDesc of repos) {
    const dir = gitSync.getRepoDir(repoDesc);
    const filePath = `${dir}/${repoDesc.file || 'ueue-media-tracking.json'}`;
    let fileContent = null;
    try {
      fileContent = await gitSync.pfs.readFile(filePath, 'utf8');
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        // Check if cloned; never create stub before initial clone, and never write to ro repos
        let hasGit = false;
        try { await gitSync.pfs.stat(dir + '/.git'); hasGit = true; } catch {}
        if (hasGit && repoDesc.mode !== 'ro') {
          const emptyDoc = { $schema: CONTENT_SCHEMA_URL, media: {}, meta: { queues: [] } };
          repoDocs.push({ repo: repoDesc, doc: emptyDoc });
        }
        continue;
      }
      const msg = `${repoDesc.label || repoDesc.repo}: ${err?.message || err}`;
      loadErrors.push(msg);
      console.error(`Error reading ${filePath}:`, err);
      continue;
    }
    try {
      const parsed = JSON.parse(fileContent);
      repoDocs.push({ repo: repoDesc, doc: parsed });
    } catch (parseErr) {
      // NEVER overwrite a corrupt JSON file with an empty init!
      const msg = `${repoDesc.label || repoDesc.repo} has invalid JSON (not overwritten): ${parseErr?.message || parseErr}`;
      loadErrors.push(msg);
      console.error(`${filePath} has invalid JSON — refusing to overwrite:`, parseErr);
      if (typeof updateGitSyncStatus === 'function') {
        updateGitSyncStatus(`Error: ${repoDesc.label} has invalid JSON (not overwritten).`, true);
      }
    }
  }

  if (loadErrors.length) {
    window._lastBackendLoadError = loadErrors.join(' · ');
  }
  backendData = fallbackMergeRepos(repoDocs);
  window.backendData = backendData;
  window._backendLoadState = 'done';
  const itemCount = Object.keys(backendData?.media || {}).length;
  window.yew?.debug?.recordSlot?.('backend', {
    status: loadErrors.length ? 'degraded' : 'ok',
    detail: `${repoDocs.length}/${repos.length} repos · ${itemCount} items${loadErrors.length ? ` · ERR: ${window._lastBackendLoadError}` : ''}`,
  });
  return backendData;
}

/**
 * Atomic cross-tab read-modify-write transaction on a single writable content repo.
 * Acquires `ueue-git-lock:<slug>`, re-reads fresh JSON from LightningFS, applies
 * `mutator(freshDoc, repoDesc, authorHandle)`, writes, rebuilds roll-up, notifies
 * other tabs, commits, and syncs just that repo.
 */
async function mutateRepo(repoSlug, mutator, commitMessage) {
  const login = typeof getLogin === 'function' ? await getLogin() : window.currentLogin;
  if (!login || !login.token) {
    throw new Error('Not signed in');
  }
  window.currentLogin = login;

  const repoDesc = (repoSlug ? gitSync.getMountedRepo(repoSlug) : null) || getDefaultWriteRepo();
  if (!repoDesc) {
    throw new Error('No writable content repository mounted');
  }
  if (repoDesc.mode === 'ro') {
    throw new Error(`Repository "${repoDesc.label}" is read-only`);
  }

  return gitSync.withRepoLock(repoDesc.slug, async () => {
    const dir = gitSync.getRepoDir(repoDesc);
    const filePath = `${dir}/${repoDesc.file || 'ueue-media-tracking.json'}`;

    let hasHead = false;
    try {
      await gitSync.pfs.stat(dir + '/.git');
      const headOid = await git.resolveRef({ fs: gitSync.pfs, dir, ref: 'HEAD' });
      hasHead = Boolean(headOid);
    } catch {}
    if (!hasHead) {
      await gitSync.cloneOrFetchRepo(repoDesc, login);
      try {
        const headOid = await git.resolveRef({ fs: gitSync.pfs, dir, ref: 'HEAD' });
        hasHead = Boolean(headOid);
      } catch {}
    }
    if (!hasHead) {
      throw new Error(`Local clone of ${repoDesc.label || repoDesc.repo} is incomplete (no HEAD) — refusing to create an orphan commit.`);
    }

    let freshData;
    try {
      const raw = await gitSync.pfs.readFile(filePath, 'utf8');
      freshData = JSON.parse(raw);
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        freshData = { $schema: CONTENT_SCHEMA_URL, media: {}, meta: { queues: [] } };
      } else {
        throw new Error(`Refusing to mutate invalid ${repoDesc.file}: ` + (err?.message || err));
      }
    }
    if (!freshData.media) freshData.media = {};
    if (!freshData.meta) freshData.meta = { queues: [] };

    const author = getAuthorHandle(repoDesc, login);
    const changed = mutator(freshData, repoDesc, author);
    if (changed === false) {
      return false;
    }

    await gitSync.pfs.writeFile(filePath, JSON.stringify(freshData, null, 2) + '\n', 'utf8');
    await loadBackendData();
    document.dispatchEvent(new Event('backendUpdated'));
    gitSync.broadcastRepoUpdated?.('mutation', repoDesc.slug);
    await gitSync.commitChangesInRepo(repoDesc, commitMessage, login);
    await gitSync.syncSingleRepoUnlocked(repoDesc, login);
    return true;
  });
}

// Back-compat alias targeting the default writable repo
async function mutateBackend(mutator, commitMessage) {
  const def = getDefaultWriteRepo();
  return mutateRepo(def?.slug || null, mutator, commitMessage);
}

function ensureMediaEntryIn(doc, qid) {
  if (!doc.media) doc.media = {};
  const key = 'http://www.wikidata.org/entity/' + qid;
  if (!doc.media[key]) {
    doc.media[key] = {
      meta: {},
      notes: '',
      consumptions: [],
      'queue-votes': {},
    };
  }
  return key;
}

function sanitizeMediaRecordIn(doc, qid, entity) {
  const key = 'http://www.wikidata.org/entity/' + qid;
  if (!doc.media || !doc.media[key]) return;
  const record = doc.media[key];
  if (entity) {
    record.meta.title = (entity.labels && entity.labels.en) ? entity.labels.en.value : qid;
    record.meta.description = (entity.descriptions && entity.descriptions.en) ? entity.descriptions.en.value : '';
  }
  for (const queue in record['queue-votes']) {
    if (!Array.isArray(record['queue-votes'][queue]) || record['queue-votes'][queue].length === 0) {
      delete record['queue-votes'][queue];
    }
  }
}

/**
 * Records viewed entity metadata safely inside the lock (no-op if title already saved
 * in any mounted repo or if no writable repo is mounted).
 */
async function recordViewedEntity(qid, title, description) {
  const key = 'http://www.wikidata.org/entity/' + qid;
  if (backendData?.media?.[key]?.meta?.title) return false;
  const def = getDefaultWriteRepo();
  if (!def) return false;
  if (window.yew?.repoClient?.isSharedWorkerReady?.()) {
    const res = await window.yew.repoClient.dispatchIntent('recordViewed', { repoSlug: def.slug, qid, title, description });
    return Boolean(res?.changed);
  }
  return mutateRepo(def.slug, (doc) => {
    if (doc.media[key]?.meta?.title) return false;
    ensureMediaEntryIn(doc, qid);
    doc.media[key].meta.title = title;
    doc.media[key].meta.description = description || '';
    return true;
  }, `Viewed ${qid} (${title})`);
}

async function addNewConsumption(qid, note, repoSlug = null) {
  const target = (repoSlug ? gitSync.getMountedRepo(repoSlug) : null) || getDefaultWriteRepo();
  if (!target) throw new Error('No writable content repository mounted');
  setLastWriteRepo(target.slug);
  if (window.yew?.repoClient?.isSharedWorkerReady?.()) {
    const ent = window.currentEntity?.id === qid ? window.currentEntity : null;
    const meta = ent ? {
      title: ent.labels?.en?.value || qid,
      description: ent.descriptions?.en?.value || '',
    } : null;
    await window.yew.repoClient.dispatchIntent('addConsumption', { repoSlug: target.slug, qid, note: note || '', meta });
    await loadEntityTrackingSlice(qid);
    document.dispatchEvent(new Event('backendUpdated'));
    return;
  }
  await mutateRepo(target.slug, (doc, _repo, author) => {
    const key = ensureMediaEntryIn(doc, qid);
    const entry = {
      when: new Date().toISOString(),
      note: note || '',
      rating: null,
    };
    if (author) entry.by = author;
    doc.media[key].consumptions.push(entry);
    sanitizeMediaRecordIn(doc, qid, window.currentEntity?.id === qid ? window.currentEntity : null);
    return true;
  }, 'Added new consumption for ' + qid);
}

async function removeConsumption(qid, rawIndex, repoSlug = null, match = null) {
  if (window.yew?.repoClient?.isSharedWorkerReady?.()) {
    await window.yew.repoClient.dispatchIntent('removeConsumption', {
      repoSlug,
      qid,
      rawIndex,
      when: match?.when || '',
      note: match?.note || '',
      by: match?.by || '',
    });
    await loadEntityTrackingSlice(qid);
    document.dispatchEvent(new Event('backendUpdated'));
    return;
  }
  await mutateRepo(repoSlug, (doc) => {
    const key = 'http://www.wikidata.org/entity/' + qid;
    const arr = doc.media?.[key]?.consumptions;
    if (!Array.isArray(arr)) return false;
    let idx = rawIndex;
    if (match?.when) {
      const exact = arr.findIndex(e => e?.when === match.when && String(e?.note || '') === String(match.note || ''));
      if (exact !== -1) idx = exact;
    }
    if (idx < 0 || idx >= arr.length) return false;
    arr.splice(idx, 1);
    sanitizeMediaRecordIn(doc, qid);
    return true;
  }, 'Removed consumption #' + rawIndex + ' for ' + qid);
}

async function addNewQueueVote(qid, queueName, note, repoSlug = null) {
  const target = (repoSlug ? gitSync.getMountedRepo(repoSlug) : null) || getDefaultWriteRepo();
  if (!target) throw new Error('No writable content repository mounted');
  if (window.yew?.repoClient?.isSharedWorkerReady?.()) {
    const ent = window.currentEntity?.id === qid ? window.currentEntity : null;
    const meta = ent ? {
      title: ent.labels?.en?.value || qid,
      description: ent.descriptions?.en?.value || '',
    } : null;
    await window.yew.repoClient.dispatchIntent('addQueueVote', { repoSlug: target.slug, qid, queueName, note: note || '', meta });
    await loadEntityTrackingSlice(qid);
    document.dispatchEvent(new Event('backendUpdated'));
    return;
  }
  await mutateRepo(target.slug, (doc, _repo, author) => {
    const key = ensureMediaEntryIn(doc, qid);
    if (!doc.media[key]['queue-votes'][queueName]) {
      doc.media[key]['queue-votes'][queueName] = [];
    }
    const entry = {
      when: new Date().toISOString(),
      note: note || '',
    };
    if (author) entry.by = author;
    doc.media[key]['queue-votes'][queueName].push(entry);
    sanitizeMediaRecordIn(doc, qid, window.currentEntity?.id === qid ? window.currentEntity : null);
    return true;
  }, 'Added new queue vote (' + queueName + ') for ' + qid);
}

async function removeQueueVote(qid, queueName, rawIndex, repoSlug = null, match = null) {
  if (window.yew?.repoClient?.isSharedWorkerReady?.()) {
    await window.yew.repoClient.dispatchIntent('removeQueueVote', {
      repoSlug,
      qid,
      queueName,
      rawIndex,
      when: match?.when || '',
      note: match?.note || '',
      by: match?.by || '',
    });
    await loadEntityTrackingSlice(qid);
    document.dispatchEvent(new Event('backendUpdated'));
    return;
  }
  await mutateRepo(repoSlug, (doc) => {
    const key = 'http://www.wikidata.org/entity/' + qid;
    const arr = doc.media?.[key]?.['queue-votes']?.[queueName];
    if (!Array.isArray(arr)) return false;
    let idx = rawIndex;
    if (match?.when) {
      const exact = arr.findIndex(e => e?.when === match.when && String(e?.note || '') === String(match.note || ''));
      if (exact !== -1) idx = exact;
    }
    if (idx < 0 || idx >= arr.length) return false;
    arr.splice(idx, 1);
    sanitizeMediaRecordIn(doc, qid);
    return true;
  }, 'Removed queue vote #' + rawIndex + ' from (' + queueName + ') for ' + qid);
}

async function addNewQueue(queueName, repoSlug = null) {
  const clean = (queueName || '').trim();
  if (!clean) return;
  if (window.yew?.repoClient?.isSharedWorkerReady?.()) {
    await window.yew.repoClient.dispatchIntent('addQueue', { repoSlug, queueName: clean });
    await loadBackendData();
    document.dispatchEvent(new Event('backendUpdated'));
    return;
  }
  await mutateRepo(repoSlug, (doc) => {
    if (!doc.meta) doc.meta = { queues: [] };
    if (!Array.isArray(doc.meta.queues)) doc.meta.queues = [];
    if (doc.meta.queues.includes(clean)) return false;
    doc.meta.queues.push(clean);
    return true;
  }, 'Added new queue: ' + clean);
}

function escapeHtmlAttr(s) {
  return String(s || '').replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/**
 * Renders the backend tracking details for the given QID across all mounted content repos.
 */
function renderBackendDetails(qid) {
  let expectsLogin = false;
  try { expectsLogin = localStorage.getItem('ueue.hasLogin') === '1'; } catch {}
  if (!window.currentLogin || !window.currentLogin.token) {
    if (!expectsLogin) return '';
    const errMsg = window._lastBackendLoadError || window._lastLoginError || '';
    const state = window._backendLoadState || 'loading';
    if (errMsg) {
      return `<div id="backendDetails">
        <div class="properties-toolbar"><span class="section-label">Tracking</span></div>
        <div class="tracking-panel">
          <p class="small-id" style="color:var(--error-color, #e06c75);margin:0;">
            Failed to load tracking: ${escapeHtmlAttr(errMsg)}
            · <button type="button" class="btn-ghost" onclick="loadBackendData().then(() => document.dispatchEvent(new Event('backendUpdated')))">retry</button>
            · <a href="/settings.html">settings</a>
          </p>
        </div>
      </div>`;
    }
    if (state === 'done') {
      return `<div id="backendDetails">
        <div class="properties-toolbar"><span class="section-label">Tracking</span></div>
        <div class="tracking-panel">
          <p class="small-id" style="color:var(--error-color, #e06c75);margin:0;">
            Not signed in (no login found in browser storage). <a href="/settings.html">Open Settings to sign in</a>.
          </p>
        </div>
      </div>`;
    }
    return `<div id="backendDetails">
      <div class="properties-toolbar"><span class="section-label">Tracking</span></div>
      <div class="tracking-panel">
        <p class="small-id" style="margin:0;">Loading tracking data…</p>
      </div>
    </div>`;
  }
  const sliceMatch = (activeEntitySlice && activeEntitySlice.qid === qid) ? activeEntitySlice : null;
  const hasLoadedAnyData =
    window._backendLoadState === 'done' ||
    Boolean(sliceMatch) ||
    Object.keys(backendData?.media || {}).length > 0 ||
    (backendData?.meta?.queues || []).length > 0;
  const key = 'http://www.wikidata.org/entity/' + qid;
  const data = sliceMatch
    ? (sliceMatch.record || { meta: {}, consumptions: [], 'queue-votes': {} })
    : ((backendData?.media && backendData.media[key])
        ? backendData.media[key]
        : { meta: {}, consumptions: [], 'queue-votes': {} });

  const allRepos = gitSync.getMountedRepos();
  const writableRepos = getWritableRepos();
  const multiRepo = allRepos.length > 1;
  const defaultWrite = getDefaultWriteRepo();

  const consumptionCount = Array.isArray(data.consumptions) ? data.consumptions.length : 0;
  const qVotesObj = data['queue-votes'] || {};
  const queueVoteCount = Object.values(qVotesObj).reduce((acc, arr) => acc + (Array.isArray(arr) ? arr.length : 0), 0);

  const pills = [];
  if (consumptionCount > 0) pills.push(`<span class="pill-consumed">${consumptionCount} consumed</span>`);
  if (queueVoteCount > 0) pills.push(`<span class="pill-queued">${queueVoteCount} queued</span>`);
  if (pills.length === 0) pills.push(`<span class="section-count">not tracked</span>`);

  const wasOpen = document.getElementById('trackingDetails')?.open && window._lastTrackingQid === qid;
  window._lastTrackingQid = qid;

  let queueChoices;
  if (sliceMatch && Array.isArray(sliceMatch.queueChoices)) {
    queueChoices = sliceMatch.queueChoices;
  } else {
    // Fallback when running in-tab without SharedWorker: compute queue recency locally
    const myLogin = (window.currentLogin?.user?.login || '').toLowerCase();
    const lastUsedPerRepoQueue = new Map();
    for (const rec of Object.values(backendData?.media || {})) {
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
          if (ts > (lastUsedPerRepoQueue.get(k) || 0)) {
            lastUsedPerRepoQueue.set(k, ts);
          }
        }
      }
    }
    const queueOwners = backendData?.meta?.queueOwners || {};
    const writableSlugSet = new Set(writableRepos.map(r => r.slug));
    queueChoices = [];
    for (const [qName, ownerSlugs] of Object.entries(queueOwners)) {
      const rwOwners = ownerSlugs.filter(s => writableSlugSet.has(s));
      for (const slug of rwOwners) {
        const r = allRepos.find(x => x.slug === slug);
        const disambig = rwOwners.length > 1 || (writableRepos.length > 1 && r);
        const val = `${slug}::${qName}`;
        queueChoices.push({
          value: val,
          label: disambig ? `${qName} (${r?.label || slug})` : qName,
          lastUsed: lastUsedPerRepoQueue.get(val) || 0,
        });
      }
    }
    queueChoices.sort((a, b) => (b.lastUsed - a.lastUsed) || a.label.localeCompare(b.label));
  }
  const myLogin = (window.currentLogin?.user?.login || '').toLowerCase();

  let queueOptions = '';
  if (!hasLoadedAnyData && queueChoices.length === 0) {
    queueOptions = `<option value="" disabled selected>loading queues…</option>`;
  } else {
    queueOptions = queueChoices
      .map(c => `<option value="${escapeHtmlAttr(c.value)}">${escapeHtmlAttr(c.label)}</option>`)
      .join('');
    if (writableRepos.length > 0) {
      queueOptions += `<option value="new">-- new queue --</option>`;
    }
  }

  const consumeRepoSelect = writableRepos.length > 1
    ? `<select id="consumeRepoSelector" title="Target repository">${writableRepos.map(r => `<option value="${escapeHtmlAttr(r.slug)}"${r.slug === defaultWrite?.slug ? ' selected' : ''}>${escapeHtmlAttr(r.label)}</option>`).join('')}</select>`
    : '';
  const newQueueRepoSelect = writableRepos.length > 1
    ? `<select id="newQueueRepoSelector" title="Repository for new queue">${writableRepos.map(r => `<option value="${escapeHtmlAttr(r.slug)}"${r.slug === defaultWrite?.slug ? ' selected' : ''}>${escapeHtmlAttr(r.label)}</option>`).join('')}</select>`
    : '';

  const quickLogHtml = writableRepos.length > 0 ? `
    <div class="quick-log-bar">
      <div class="quick-log-row">
        <span class="quick-log-label">Consume</span>
        ${consumeRepoSelect}
        <input type="text" id="newConsumptionInput" placeholder="optional note…">
        <button type="button" id="addConsumptionBtn">+ Log</button>
      </div>
      <div class="quick-log-row">
        <span class="quick-log-label">Queue</span>
        <select id="newQueueSelector">${queueOptions}</select>
        <span id="newQueueNameContainer" class="hidden">
          ${newQueueRepoSelect}
          <input type="text" id="newQueueName" placeholder="new queue name">
          <button type="button" id="addNewQueueBtn">Add Queue</button>
        </span>
        <input type="text" id="newQueueNote" placeholder="optional note…">
        <button type="button" id="addQueueVoteBtn">+ Vote</button>
      </div>
    </div>` : `<div class="quick-log-bar"><span class="small-id">All mounted repositories are read-only.</span></div>`;

  const loadErrBanner = window._lastBackendLoadError
    ? `<p class="small-id" style="color:var(--error-color, #e06c75);margin:0 0 0.5rem;">Tracking load error: ${escapeHtmlAttr(window._lastBackendLoadError)} · <button type="button" class="btn-ghost" onclick="loadBackendData().then(() => document.dispatchEvent(new Event('backendUpdated')))">retry</button></p>`
    : '';

  let html = `<div id="backendDetails">
    <div class="properties-toolbar">
      <span class="section-label">Tracking</span>
    </div>
    <div class="tracking-panel">
    ${loadErrBanner}
    ${quickLogHtml}
    <details id="trackingDetails" class="tracking-history-details"${wasOpen ? ' open' : ''}>
      <summary>
        <span class="summary-left">
          <span class="section-label">History</span>
          ${pills.join(' ')}
        </span>
        <span id="trackingSyncStatus" class="tracking-sync-status ${window._lastGitSyncStatus?.cls || ''}">${window._lastGitSyncStatus?.message || ''}</span>
        <span class="chevron">▼</span>
      </summary>
      <div class="tracking-body">`;

  const formatAlignedTimestamp = (iso) => {
    const d = new Date(iso);
    if (isNaN(d)) return String(iso || '');
    const p = (n) => String(n).padStart(2, '0');
    const h24 = d.getHours();
    const ampm = h24 >= 12 ? 'PM' : 'AM';
    const h12 = h24 % 12 || 12;
    const tz = Intl.DateTimeFormat('en-US', { timeZoneName: 'short' })
      .formatToParts(d)
      .find(part => part.type === 'timeZoneName')?.value || '';
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(h12)}:${p(d.getMinutes())}:${p(d.getSeconds())} ${ampm}${tz ? ' ' + tz : ''}`;
  };

  const renderBadges = (entry) => {
    const parts = [];
    if (multiRepo && entry._repoLabel) {
      parts.push(`<span class="repo-badge${entry._repoMode === 'ro' ? ' repo-badge-ro' : ''}">${escapeHtmlAttr(entry._repoLabel)}</span>`);
    }
    if (entry.by && (!myLogin || String(entry.by).toLowerCase() !== myLogin)) {
      parts.push(`<span class="by-badge">@${escapeHtmlAttr(entry.by)}</span>`);
    }
    return parts.length ? ' ' + parts.join(' ') : '';
  };

  // Consumptions Table
  html += `<table class="backend-table consumptions-table">
              <thead>
                <tr>
                  <th>Consumptions</th>
                  <th>Note</th>
                  <th>Delete</th>
                </tr>
              </thead>
              <tbody>`;
  if (data.consumptions && data.consumptions.length > 0) {
    data.consumptions.forEach((consumption, idx) => {
      const d = new Date(consumption.when);
      const aligned = formatAlignedTimestamp(consumption.when);
      const longDate = isNaN(d) ? '' : d.toLocaleString('en-US', { timeZoneName: 'short' });
      const rawIdx = typeof consumption._rawIndex === 'number' ? consumption._rawIndex : idx;
      const isRo = consumption._repoMode === 'ro';
      const deleteCell = isRo
        ? `<span class="small-id">read-only</span>`
        : `<span class="delete-guard">
             <input type="checkbox" class="delete-unlock" title="Check to unlock delete">
             <button type="button" class="deleteConsumptionBtn delete-confirm-btn" data-repo="${escapeHtmlAttr(consumption._repo || '')}" data-index="${rawIdx}" data-when="${escapeHtmlAttr(consumption.when || '')}" data-note="${escapeHtmlAttr(consumption.note || '')}" data-by="${escapeHtmlAttr(consumption.by || '')}" disabled>Delete</button>
           </span>`;
      html += `<tr class="consumptionRow">
                 <td class="consumption-date-cell"><span class="pill-consumed" title="${escapeHtmlAttr(longDate)}">${aligned}</span>${renderBadges(consumption)}</td>
                 <td>${escapeHtmlAttr(consumption.note || '')}</td>
                 <td>${deleteCell}</td>
               </tr>`;
    });
  } else {
    html += `<tr class="consumptionRow"><td colspan="3"><em>No consumptions recorded.</em></td></tr>`;
  }
  html += '</tbody></table>';

  // Queue Votes Table
  html += `<table class="backend-table queue-votes-table">
              <thead>
                <tr>
                  <th>Queue Votes</th>
                  <th>Note</th>
                  <th>Delete</th>
                </tr>
              </thead>
              <tbody>`;
  const qVotes = data['queue-votes'];
  if (qVotes && Object.keys(qVotes).length > 0) {
    Object.keys(qVotes).forEach(queueName => {
      html += `<tr class="queueHeaderRow">
                 <td colspan="3" class="queue-header">${escapeHtmlAttr(queueName)}</td>
               </tr>`;
      if (qVotes[queueName].length > 0) {
        qVotes[queueName].forEach((vote, idx) => {
          const d = new Date(vote.when);
          const aligned = formatAlignedTimestamp(vote.when);
          const longDate = isNaN(d) ? '' : d.toLocaleString('en-US', { timeZoneName: 'short' });
          const rawIdx = typeof vote._rawIndex === 'number' ? vote._rawIndex : idx;
          const isRo = vote._repoMode === 'ro';
          const deleteCell = isRo
            ? `<span class="small-id">read-only</span>`
            : `<span class="delete-guard">
                 <input type="checkbox" class="delete-unlock" title="Check to unlock delete">
                 <button type="button" class="deleteQueueVoteBtn delete-confirm-btn" data-repo="${escapeHtmlAttr(vote._repo || '')}" data-queue="${escapeHtmlAttr(queueName)}" data-index="${rawIdx}" data-when="${escapeHtmlAttr(vote.when || '')}" data-note="${escapeHtmlAttr(vote.note || '')}" data-by="${escapeHtmlAttr(vote.by || '')}" disabled>Delete</button>
               </span>`;
          html += `<tr class="queueVoteRow">
                     <td class="consumption-date-cell"><span class="pill-queued" title="${escapeHtmlAttr(longDate)}">${aligned}</span>${renderBadges(vote)}</td>
                     <td>${escapeHtmlAttr(vote.note || '')}</td>
                     <td>${deleteCell}</td>
                   </tr>`;
        });
      } else {
        html += `<tr class="queueVoteRow"><td colspan="3"><em>No votes recorded in this queue.</em></td></tr>`;
      }
    });
  } else {
    html += `<tr class="queueVoteRow"><td colspan="3"><em>No queue votes recorded.</em></td></tr>`;
  }
  html += '</tbody></table>';

  html += '</div></details></div></div>';
  return html;
}

function parseQueueSelection(val) {
  const idx = String(val || '').indexOf('::');
  if (idx === -1) return { repoSlug: null, queueName: val };
  return { repoSlug: val.slice(0, idx), queueName: val.slice(idx + 2) };
}

function attachAddEntryHandlers(qid) {
  document.querySelectorAll('.delete-unlock').forEach(cb => {
    cb.addEventListener('change', function() {
      const btn = this.closest('.delete-guard')?.querySelector('.delete-confirm-btn');
      if (btn) btn.disabled = !this.checked;
    });
  });

  const consumptionBtn = document.getElementById('addConsumptionBtn');
  if (consumptionBtn) {
    consumptionBtn.addEventListener('click', async function() {
      const input = document.getElementById('newConsumptionInput');
      const note = input ? input.value.trim() : '';
      const repoSlug = document.getElementById('consumeRepoSelector')?.value || null;
      consumptionBtn.disabled = true;
      consumptionBtn.textContent = 'Saving…';
      updateGitSyncStatus('New consumption: committing & pushing…');
      try {
        await addNewConsumption(qid, note, repoSlug);
        updateGitSyncStatus('New consumption added and synced.', false, 'green');
        window.refreshEntity(qid);
      } catch (e) {
        console.error(e);
        consumptionBtn.disabled = false;
        consumptionBtn.textContent = '+ Log';
        updateGitSyncStatus('Error adding consumption: ' + e.message, true);
      }
    });
  }

  document.querySelectorAll('.deleteConsumptionBtn').forEach(btn => {
    btn.addEventListener('click', async function() {
      const index = parseInt(this.getAttribute('data-index'), 10);
      const repoSlug = this.getAttribute('data-repo') || null;
      const match = {
        when: this.getAttribute('data-when') || '',
        note: this.getAttribute('data-note') || '',
        by: this.getAttribute('data-by') || '',
      };
      const row = this.closest('tr');
      row.innerHTML = `<td colspan="3"><em>Removing consumption: committing…</em></td>`;
      try {
        await removeConsumption(qid, index, repoSlug, match);
        updateGitSyncStatus('Consumption removed.', false, 'green');
        window.refreshEntity(qid);
      } catch (e) {
        console.error(e);
        row.innerHTML = `<td colspan="3"><em>Error removing consumption.</em></td>`;
        updateGitSyncStatus('Error removing consumption: ' + e.message, true);
      }
    });
  });

  const queueSelector = document.getElementById('newQueueSelector');
  if (queueSelector) {
    const toggleNewQueue = () => {
      const box = document.getElementById('newQueueNameContainer');
      if (!box) return;
      if (queueSelector.value === 'new') box.classList.remove('hidden');
      else box.classList.add('hidden');
    };
    queueSelector.addEventListener('change', toggleNewQueue);
    toggleNewQueue();
  }

  const newQueueBtn = document.getElementById('addNewQueueBtn');
  if (newQueueBtn) {
    newQueueBtn.addEventListener('click', async function() {
      const newQueueName = document.getElementById('newQueueName').value.trim();
      const repoSlug = document.getElementById('newQueueRepoSelector')?.value || null;
      if (!newQueueName) {
        updateGitSyncStatus('Please enter a new queue name.', true);
        return;
      }
      updateGitSyncStatus('Adding new queue…');
      try {
        await addNewQueue(newQueueName, repoSlug);
        updateGitSyncStatus('New queue added.', false, 'green');
        document.getElementById('newQueueName').value = '';
        document.getElementById('newQueueNameContainer').classList.add('hidden');
        window.refreshEntity(qid);
      } catch (e) {
        console.error(e);
        updateGitSyncStatus('Error adding new queue: ' + e.message, true);
      }
    });
  }

  const queueVoteBtn = document.getElementById('addQueueVoteBtn');
  if (queueVoteBtn) {
    queueVoteBtn.addEventListener('click', async function() {
      const rawVal = document.getElementById('newQueueSelector')?.value;
      if (!rawVal || rawVal === 'new') {
        updateGitSyncStatus('Please add the new queue first.', true);
        return;
      }
      const { repoSlug, queueName } = parseQueueSelection(rawVal);
      const note = document.getElementById('newQueueNote').value.trim();
      queueVoteBtn.disabled = true;
      queueVoteBtn.textContent = 'Saving…';
      updateGitSyncStatus('New queue vote: committing & pushing…');
      try {
        await addNewQueueVote(qid, queueName, note, repoSlug);
        updateGitSyncStatus('New queue vote added and synced.', false, 'green');
        window.refreshEntity(qid);
      } catch (e) {
        console.error(e);
        queueVoteBtn.disabled = false;
        queueVoteBtn.textContent = '+ Vote';
        updateGitSyncStatus('Error adding queue vote: ' + e.message, true);
      }
    });
  }

  document.querySelectorAll('.deleteQueueVoteBtn').forEach(btn => {
    btn.addEventListener('click', async function() {
      const queueName = this.getAttribute('data-queue');
      const index = parseInt(this.getAttribute('data-index'), 10);
      const repoSlug = this.getAttribute('data-repo') || null;
      const match = {
        when: this.getAttribute('data-when') || '',
        note: this.getAttribute('data-note') || '',
        by: this.getAttribute('data-by') || '',
      };
      const row = this.closest('tr');
      row.innerHTML = `<td colspan="3"><em>Removing queue vote: committing…</em></td>`;
      try {
        await removeQueueVote(qid, queueName, index, repoSlug, match);
        updateGitSyncStatus('Queue vote removed.', false, 'green');
        window.refreshEntity(qid);
      } catch (e) {
        console.error(e);
        row.innerHTML = `<td colspan="3"><em>Error removing queue vote.</em></td>`;
        updateGitSyncStatus('Error removing queue vote: ' + e.message, true);
      }
    });
  });
}

function refreshEntity(qid) {
  const container = document.getElementById('backendDetailsContainer');
  if (container && window.currentEntity && window.currentEntity.id === qid && typeof renderBackendDetails === 'function') {
    const historyWasOpen = Boolean(container.querySelector('.tracking-history-details')?.open);
    container.innerHTML = renderBackendDetails(qid);
    if (historyWasOpen) {
      container.querySelector('.tracking-history-details')?.setAttribute('open', '');
    }
    attachAddEntryHandlers(qid);
    return;
  }
  if (window.currentEntity) {
    renderEntity(window.currentEntity, qid, false);
  } else {
    fetchEntity(qid, false);
  }
}

window.refreshEntity = refreshEntity;
function refreshBackendSection(qid) { refreshEntity(qid); }

window.backendModule = {
  renderBackendDetails,
  attachAddEntryHandlers,
  refreshBackendSection,
  mutateRepo,
  getWritableRepos,
};
