/* js/backend.js */

/**
 * Tab-side Tracking Store & Panel Renderer.
 * All LightningFS reads, JSON merges, commits, and remote syncs are owned exclusively
 * by repo-core.js via window.yew.repoClient (zero duplicated git/FS logic here).
 */

const LAST_WRITE_REPO_KEY = 'ueue.lastWriteRepo';

let backendData = { media: {}, meta: { queues: [], queueOwners: {}, repos: [] } };
window.backendData = backendData;
let activeEntitySlice = null; // { qid, record, queueChoices, mediaCount, queueCount, rev }
window._entitySlice = null;

async function getRepoClient() {
  if (!window.yew?.repoClient) {
    if (typeof window.waitForYew === 'function') {
      await window.waitForYew();
    } else {
      await new Promise((resolve) => {
        if (window.yew?.repoClient) return resolve();
        window.addEventListener('ueue:yewReady', () => resolve(), { once: true });
      });
    }
  }
  const rc = window.yew?.repoClient;
  if (!rc) return null;
  if (!rc.isSharedWorkerReady()) await rc.initRepoClient();
  return rc;
}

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
  const rc = await getRepoClient();
  if (!rc) {
    window._backendLoadState = 'done';
    return null;
  }
  try {
    const slice = await rc.getEntitySlice(qid);
    if (slice) {
      const currentQid = window.currentEntity?.id || window._pendingEntityQid || '';
      if (!currentQid || currentQid === qid) {
        activeEntitySlice = slice;
        window._entitySlice = slice;
      }
      // Keep in-memory backendData patched for this QID so partonomy badges/aggregates update immediately!
      if (!backendData.media) backendData.media = {};
      const entKey = 'http://www.wikidata.org/entity/' + qid;
      if (slice.record) backendData.media[entKey] = slice.record;
      else delete backendData.media[entKey];
      window._lastBackendLoadError = slice.loadError || null;
      window._backendLoadState = 'done';
      window.yew?.debug?.recordSlot?.('backend', {
        status: slice.loadError ? 'degraded' : 'ok',
        detail: `slice(${qid}) rev=${slice.rev} · ${slice.mediaCount} items`,
      });
      return slice;
    }
  } catch (err) {
    window._lastBackendLoadError = err?.message || String(err);
    window._backendLoadState = 'done';
    window.yew?.debug?.recordSlot?.('backend', { status: 'error', detail: window._lastBackendLoadError });
  }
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

async function loadBackendData() {
  window._backendLoadState = 'loading';
  window._lastBackendLoadError = null;
  const login = typeof getLogin === 'function' ? await getLogin({ skipRefresh: true }) : window.currentLogin;
  if (!login || !login.token) {
    backendData = { media: {}, meta: { queues: [], queueOwners: {}, repos: [] } };
    window.backendData = backendData;
    window._backendLoadState = 'done';
    return backendData;
  }
  window.currentLogin = login;

  const rc = await getRepoClient();
  if (!rc) {
    window._backendLoadState = 'done';
    return backendData;
  }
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
    window._lastBackendLoadError = err?.message || String(err);
    window._backendLoadState = 'done';
    window.yew?.debug?.recordSlot?.('backend', { status: 'error', detail: window._lastBackendLoadError });
  }
  return backendData;
}

async function recordViewedEntity(qid, title, description) {
  if (window.currentLogin?.readOnlyShare) return false;
  const key = 'http://www.wikidata.org/entity/' + qid;
  if (backendData?.media?.[key]?.meta?.title) return false;
  if (activeEntitySlice?.qid === qid && activeEntitySlice?.record?.meta?.title) return false;
  const def = getDefaultWriteRepo();
  if (!def) return false;
  const rc = await getRepoClient();
  if (!rc) return false;
  const res = await rc.dispatchIntent('recordViewed', { repoSlug: def.slug, qid, title, description });
  return Boolean(res?.changed);
}

async function addNewConsumption(qid, note, repoSlug = null, metaOverride = null) {
  const target = (repoSlug ? window.gitSync?.getMountedRepo?.(repoSlug) : null) || getDefaultWriteRepo();
  if (!target) throw new Error('No writable content repository mounted');
  setLastWriteRepo(target.slug);
  const rc = await getRepoClient();
  if (!rc) throw new Error('Repo coordinator unavailable');
  const ent = window.currentEntity?.id === qid ? window.currentEntity : null;
  const meta = metaOverride || (ent ? {
    title: ent.labels?.en?.value || qid,
    description: ent.descriptions?.en?.value || '',
  } : null);
  await rc.dispatchIntent('addConsumption', { repoSlug: target.slug, qid, note: note || '', meta });
  await loadEntityTrackingSlice(qid);
  document.dispatchEvent(new Event('backendUpdated'));
}

async function removeConsumption(qid, rawIndex, repoSlug = null, match = null) {
  const rc = await getRepoClient();
  if (!rc) throw new Error('Repo coordinator unavailable');
  await rc.dispatchIntent('removeConsumption', {
    repoSlug,
    qid,
    rawIndex,
    when: match?.when || '',
    note: match?.note || '',
    by: match?.by || '',
  });
  await loadEntityTrackingSlice(qid);
  document.dispatchEvent(new Event('backendUpdated'));
}

async function addNewQueueVote(qid, queueName, note, repoSlug = null) {
  const target = (repoSlug ? window.gitSync?.getMountedRepo?.(repoSlug) : null) || getDefaultWriteRepo();
  if (!target) throw new Error('No writable content repository mounted');
  const rc = await getRepoClient();
  if (!rc) throw new Error('Repo coordinator unavailable');
  const ent = window.currentEntity?.id === qid ? window.currentEntity : null;
  const meta = ent ? {
    title: ent.labels?.en?.value || qid,
    description: ent.descriptions?.en?.value || '',
  } : null;
  await rc.dispatchIntent('addQueueVote', { repoSlug: target.slug, qid, queueName, note: note || '', meta });
  await loadEntityTrackingSlice(qid);
  document.dispatchEvent(new Event('backendUpdated'));
}

async function removeQueueVote(qid, queueName, rawIndex, repoSlug = null, match = null) {
  const rc = await getRepoClient();
  if (!rc) throw new Error('Repo coordinator unavailable');
  await rc.dispatchIntent('removeQueueVote', {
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
}

async function addNewQueue(queueName, repoSlug = null) {
  const clean = (queueName || '').trim();
  if (!clean) return;
  const rc = await getRepoClient();
  if (!rc) throw new Error('Repo coordinator unavailable');
  await rc.dispatchIntent('addQueue', { repoSlug, queueName: clean });
  await loadBackendData();
  document.dispatchEvent(new Event('backendUpdated'));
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
      updateGitSyncStatus('saving consumption…');
      try {
        await addNewConsumption(qid, note, repoSlug);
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
      updateGitSyncStatus('saving queue vote…');
      try {
        await addNewQueueVote(qid, queueName, note, repoSlug);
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
  getWritableRepos,
};
