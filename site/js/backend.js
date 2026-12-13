/* js/backend.js */

/**
 * Loads the backend JSON data from the Git repo cloned into LightningFS.
 * The file used is "ueue-media-tracking.json" located at the root of the repo.
 * We now expect a structure with "media" and "meta" keys.
 * This version does not wait for the Git clone/fetch operation, so Wikidata fetches
 * can start immediately. If the file does not exist, it is created with the default structure,
 * and a commit/push is triggered asynchronously.
 */
let backendData = null;

async function loadBackendData() {
  const login = typeof getLogin === 'function' ? await getLogin() : window.currentLogin;
  if (!login || !login.token) {
    backendData = { media: {}, meta: { queues: [] } };
    window.backendData = backendData;
    return backendData;
  }
  window.currentLogin = login;
  const filePath = gitSync.repoDir + '/ueue-media-tracking.json';
  let fileContent;
  try {
    fileContent = await gitSync.pfs.readFile(filePath, 'utf8');
  } catch (err) {
    if (err && err.code && err.code !== 'ENOENT') {
      console.error("Error reading ueue-media-tracking.json:", err);
      backendData = backendData || { media: {}, meta: { queues: [] } };
      window.backendData = backendData;
      return backendData;
    }
    // Check if the git repo has even been cloned yet — NEVER create an empty stub before initial clone!
    let hasGit = false;
    try { await gitSync.pfs.stat(gitSync.repoDir + '/.git'); hasGit = true; } catch {}
    if (!hasGit) {
      backendData = { media: {}, meta: { queues: [] } };
      window.backendData = backendData;
      return backendData;
    }
    console.warn("ueue-media-tracking.json not found in cloned repo – initializing new file.");
    backendData = { media: {}, meta: { queues: [] } };
    window.backendData = backendData;
    await gitSync.pfs.writeFile(filePath, JSON.stringify(backendData, null, 2) + "\n", 'utf8');
    if (window.gitSync?.commitAndSync) {
      window.gitSync.commitAndSync("Initial commit: Created ueue-media-tracking.json")
        .catch(e => console.error("Error during initial commit/push:", e));
    }
    return backendData;
  }
  try {
    backendData = JSON.parse(fileContent);
  } catch (parseErr) {
    // NEVER overwrite a corrupt JSON file with an empty init!
    console.error("ueue-media-tracking.json has invalid JSON — refusing to overwrite:", parseErr);
    if (typeof updateGitSyncStatus === 'function') {
      updateGitSyncStatus("Error: ueue-media-tracking.json has invalid JSON (not overwritten).", true);
    }
    backendData = backendData || { media: {}, meta: { queues: [] } };
  }
  window.backendData = backendData;
  return backendData;
}

/**
 * Atomic cross-tab read-modify-write transaction on /repo/ueue-media-tracking.json.
 * Acquires the exclusive cross-tab navigator.locks lock, ensures the repo is cloned,
 * re-reads the latest JSON fresh from LightningFS (NEVER commits stale per-tab RAM!),
 * applies `mutator(freshData)`, writes, commits, notifies other tabs, and syncs.
 */
async function mutateBackend(mutator, commitMessage) {
  const login = typeof getLogin === 'function' ? await getLogin() : window.currentLogin;
  if (!login || !login.token) {
    throw new Error("Not signed in");
  }
  return gitSync.withGitLock(async () => {
    // Ensure local repo exists before mutating (never write into an uncloned directory)
    let hasGit = false;
    try { await gitSync.pfs.stat(gitSync.repoDir + '/.git'); hasGit = true; } catch {}
    if (!hasGit) {
      await gitSync.cloneOrFetchUpdates();
    }

    const filePath = gitSync.repoDir + '/ueue-media-tracking.json';
    let freshData;
    try {
      const raw = await gitSync.pfs.readFile(filePath, 'utf8');
      freshData = JSON.parse(raw);
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        freshData = { media: {}, meta: { queues: [] } };
      } else {
        throw new Error("Refusing to mutate invalid ueue-media-tracking.json: " + (err?.message || err));
      }
    }
    if (!freshData.media) freshData.media = {};
    if (!freshData.meta) freshData.meta = { queues: [] };

    const changed = mutator(freshData);
    if (changed === false) {
      backendData = freshData;
      window.backendData = freshData;
      return false;
    }

    backendData = freshData;
    window.backendData = freshData;
    await gitSync.pfs.writeFile(filePath, JSON.stringify(freshData, null, 2) + "\n", 'utf8');
    document.dispatchEvent(new Event('backendUpdated'));
    gitSync.broadcastRepoUpdated?.("mutation");
    await gitSync.commitChanges(commitMessage);
    await gitSync.syncRepoUnlocked();
    return true;
  });
}

function ensureMediaEntryIn(doc, qid) {
  if (!doc.media) doc.media = {};
  const key = "http://www.wikidata.org/entity/" + qid;
  if (!doc.media[key]) {
    doc.media[key] = {
      meta: {},
      notes: "",
      consumptions: [],
      "queue-votes": {}
    };
  }
  return key;
}

function sanitizeMediaRecordIn(doc, qid, entity) {
  const key = "http://www.wikidata.org/entity/" + qid;
  if (!doc.media || !doc.media[key]) return;
  const record = doc.media[key];
  if (entity) {
    record.meta.title = (entity.labels && entity.labels.en) ? entity.labels.en.value : qid;
    record.meta.description = (entity.descriptions && entity.descriptions.en) ? entity.descriptions.en.value : "";
  }
  for (const queue in record["queue-votes"]) {
    if (!Array.isArray(record["queue-votes"][queue]) || record["queue-votes"][queue].length === 0) {
      delete record["queue-votes"][queue];
    }
  }
}

/**
 * Legacy helpers kept for compatibility; all mutations should use mutateBackend().
 */
async function saveBackendData() {
  const filePath = gitSync.repoDir + '/ueue-media-tracking.json';
  await gitSync.pfs.writeFile(filePath, JSON.stringify(backendData, null, 2) + "\n", 'utf8');
  window.backendData = backendData;
  document.dispatchEvent(new Event('backendUpdated'));
  gitSync.broadcastRepoUpdated?.("save");
}

function ensureMediaEntry(qid) {
  if (!backendData) backendData = { media: {}, meta: { queues: [] } };
  return ensureMediaEntryIn(backendData, qid);
}

function sanitizeMediaRecord(qid, entity) {
  if (backendData) sanitizeMediaRecordIn(backendData, qid, entity);
}

/**
 * Records viewed entity metadata safely inside the cross-tab lock (no-op if title already saved).
 */
async function recordViewedEntity(qid, title, description) {
  return mutateBackend((doc) => {
    const key = "http://www.wikidata.org/entity/" + qid;
    if (doc.media[key]?.meta?.title) return false;
    ensureMediaEntryIn(doc, qid);
    doc.media[key].meta.title = title;
    doc.media[key].meta.description = description || "";
    return true;
  }, `Viewed ${qid} (${title})`);
}

/**
 * Adds a new consumption entry for the given QID (clobber-proof read-modify-write).
 */
async function addNewConsumption(qid, note) {
  await mutateBackend((doc) => {
    const key = ensureMediaEntryIn(doc, qid);
    doc.media[key].consumptions.push({
      when: new Date().toISOString(),
      note: note || "",
      rating: null
    });
    sanitizeMediaRecordIn(doc, qid);
    return true;
  }, "Added new consumption for " + qid);
}

/**
 * Removes a consumption entry (by index) for the given QID (clobber-proof read-modify-write).
 */
async function removeConsumption(qid, index) {
  await mutateBackend((doc) => {
    const key = "http://www.wikidata.org/entity/" + qid;
    if (!doc.media?.[key]?.consumptions || index < 0 || index >= doc.media[key].consumptions.length) return false;
    doc.media[key].consumptions.splice(index, 1);
    sanitizeMediaRecordIn(doc, qid);
    return true;
  }, "Removed consumption #" + index + " for " + qid);
}

/**
 * Adds a new queue vote for the given QID into the specified queue (clobber-proof read-modify-write).
 */
async function addNewQueueVote(qid, queueName, note) {
  await mutateBackend((doc) => {
    const key = ensureMediaEntryIn(doc, qid);
    if (!doc.media[key]["queue-votes"][queueName]) {
      doc.media[key]["queue-votes"][queueName] = [];
    }
    doc.media[key]["queue-votes"][queueName].push({
      when: new Date().toISOString(),
      note: note || ""
    });
    sanitizeMediaRecordIn(doc, qid);
    return true;
  }, "Added new queue vote (" + queueName + ") for " + qid);
}

/**
 * Removes a queue vote entry for the given QID (clobber-proof read-modify-write).
 */
async function removeQueueVote(qid, queueName, index) {
  await mutateBackend((doc) => {
    const key = "http://www.wikidata.org/entity/" + qid;
    const arr = doc.media?.[key]?.["queue-votes"]?.[queueName];
    if (!Array.isArray(arr) || index < 0 || index >= arr.length) return false;
    arr.splice(index, 1);
    sanitizeMediaRecordIn(doc, qid);
    return true;
  }, "Removed queue vote #" + index + " from (" + queueName + ") for " + qid);
}

/**
 * Adds a new named queue to the global meta.queues (clobber-proof read-modify-write).
 */
async function addNewQueue(queueName) {
  const clean = (queueName || "").trim();
  if (!clean) return;
  await mutateBackend((doc) => {
    if (!doc.meta) doc.meta = { queues: [] };
    if (!Array.isArray(doc.meta.queues)) doc.meta.queues = [];
    if (doc.meta.queues.includes(clean)) return false;
    doc.meta.queues.push(clean);
    return true;
  }, "Added new queue: " + clean);
}

/**
 * Renders the backend details for the given QID.
 * The "Add new consumption" form and the "Add new queue vote" form are each rendered in a single-row div.
 */
function renderBackendDetails(qid) {
  // Core yew mode (logged out): keep the entity page 100% clean without tracking chrome.
  if (!window.currentLogin || !window.currentLogin.token) {
    return "";
  }
  const key = "http://www.wikidata.org/entity/" + qid;
  const data = (backendData.media && backendData.media[key])
    ? backendData.media[key]
    : { meta: {}, consumptions: [], "queue-votes": {} };

  const consumptionCount = Array.isArray(data.consumptions) ? data.consumptions.length : 0;
  const qVotesObj = data["queue-votes"] || {};
  const queueVoteCount = Object.values(qVotesObj).reduce((acc, arr) => acc + (Array.isArray(arr) ? arr.length : 0), 0);

  const pills = [];
  if (consumptionCount > 0) {
    pills.push(`<span class="pill-consumed">${consumptionCount} consumed</span>`);
  }
  if (queueVoteCount > 0) {
    pills.push(`<span class="pill-queued">${queueVoteCount} queued</span>`);
  }
  if (pills.length === 0) {
    pills.push(`<span class="section-count">not tracked</span>`);
  }

  // Keep history open if user already had it expanded on this entity (e.g. after deleting an entry)
  const wasOpen = document.getElementById('trackingDetails')?.open && window._lastTrackingQid === qid;
  window._lastTrackingQid = qid;

  let queueOptions = "";
  if (backendData.meta && Array.isArray(backendData.meta.queues)) {
    backendData.meta.queues.forEach(qName => {
      queueOptions += `<option value="${qName}">${qName}</option>`;
    });
  }
  queueOptions += `<option value="new">-- new queue --</option>`;

  let html = `<div id="backendDetails">
    <div class="properties-toolbar">
      <span class="section-label">Tracking</span>
    </div>
    <div class="tracking-panel">
    <div class="quick-log-bar">
      <div class="quick-log-row">
        <span class="quick-log-label">Consume</span>
        <input type="text" id="newConsumptionInput" placeholder="optional note…">
        <button type="button" id="addConsumptionBtn">+ Log</button>
      </div>
      <div class="quick-log-row">
        <span class="quick-log-label">Queue</span>
        <select id="newQueueSelector">${queueOptions}</select>
        <span id="newQueueNameContainer" class="hidden">
          <input type="text" id="newQueueName" placeholder="new queue name">
          <button type="button" id="addNewQueueBtn">Add Queue</button>
        </span>
        <input type="text" id="newQueueNote" placeholder="optional note…">
        <button type="button" id="addQueueVoteBtn">+ Vote</button>
      </div>
    </div>
    <details id="trackingDetails" class="tracking-history-details"${wasOpen ? " open" : ""}>
      <summary>
        <span class="summary-left">
          <span class="section-label">History</span>
          ${pills.join(' ')}
        </span>
        <span id="trackingSyncStatus" class="tracking-sync-status ${window._lastGitSyncStatus?.cls || ''}">${window._lastGitSyncStatus?.message || ''}</span>
        <span class="chevron">▼</span>
      </summary>
      <div class="tracking-body">`;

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

  if (data.consumptions && data.consumptions.length > 0) {
    data.consumptions.forEach((consumption, idx) => {
      const d = new Date(consumption.when);
      const aligned = formatAlignedTimestamp(consumption.when);
      const longDate = d.toLocaleString('en-US', { timeZoneName: 'short' });
      html += `<tr class="consumptionRow">
                 <td class="consumption-date-cell"><span class="pill-consumed" title="${longDate}">${aligned}</span></td>
                 <td>${consumption.note}</td>
                 <td>
                   <span class="delete-guard">
                     <input type="checkbox" class="delete-unlock" title="Check to unlock delete">
                     <button type="button" class="deleteConsumptionBtn delete-confirm-btn" data-index="${idx}" disabled>Delete</button>
                   </span>
                 </td>
               </tr>`;
    });
  } else {
    html += `<tr class="consumptionRow"><td colspan="3"><em>No consumptions recorded.</em></td></tr>`;
  }
  html += "</tbody></table>";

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
  const qVotes = data["queue-votes"];
  if (qVotes && Object.keys(qVotes).length > 0) {
    Object.keys(qVotes).forEach(queueName => {
      html += `<tr class="queueHeaderRow">
                 <td colspan="3" class="queue-header">${queueName}</td>
               </tr>`;
      if (qVotes[queueName].length > 0) {
        qVotes[queueName].forEach((vote, idx) => {
          const d = new Date(vote.when);
          const aligned = formatAlignedTimestamp(vote.when);
          const longDate = d.toLocaleString('en-US', { timeZoneName: 'short' });
          html += `<tr class="queueVoteRow">
                     <td class="consumption-date-cell"><span class="pill-queued" title="${longDate}">${aligned}</span></td>
                     <td>${vote.note}</td>
                     <td>
                       <span class="delete-guard">
                         <input type="checkbox" class="delete-unlock" title="Check to unlock delete">
                         <button type="button" class="deleteQueueVoteBtn delete-confirm-btn" data-queue="${queueName}" data-index="${idx}" disabled>Delete</button>
                       </span>
                     </td>
                   </tr>`;
        });
      } else {
        html += `<tr class="queueVoteRow"><td colspan="3"><em>No votes recorded in this queue.</em></td></tr>`;
      }
    });
  } else {
    html += `<tr class="queueVoteRow"><td colspan="3"><em>No queue votes recorded.</em></td></tr>`;
  }
  html += "</tbody></table>";

  html += "</div></details></div></div>";
  return html;
}

/**
 * Attaches event handlers to the "Add" and "Delete" buttons in the backend details section.
 * For each operation, a pending status row or update is inserted before refreshing the full view.
 */
function attachAddEntryHandlers(qid) {
  // 2-step delete unlock tickboxes
  document.querySelectorAll(".delete-unlock").forEach(cb => {
    cb.addEventListener("change", function() {
      const btn = this.closest(".delete-guard")?.querySelector(".delete-confirm-btn");
      if (btn) btn.disabled = !this.checked;
    });
  });

  // Add consumption handler.
  const consumptionBtn = document.getElementById("addConsumptionBtn");
  if (consumptionBtn) {
    consumptionBtn.addEventListener("click", async function() {
      const input = document.getElementById("newConsumptionInput");
      const note = input ? input.value.trim() : "";
      consumptionBtn.disabled = true;
      consumptionBtn.textContent = "Saving…";
      updateGitSyncStatus("New consumption: committing & pushing…");
      try {
        await addNewConsumption(qid, note);
        updateGitSyncStatus("New consumption added and synced.", false, "green");
        window.refreshEntity(qid);
      } catch (e) {
        console.error(e);
        consumptionBtn.disabled = false;
        consumptionBtn.textContent = "+ Log";
        updateGitSyncStatus("Error adding consumption: " + e.message, true);
      }
    });
  }

  // Delete consumption handler.
  document.querySelectorAll(".deleteConsumptionBtn").forEach(btn => {
    btn.addEventListener("click", async function() {
      const index = parseInt(this.getAttribute("data-index"), 10);
      const row = this.closest("tr");
      row.innerHTML = `<td colspan="3"><em>Removing consumption: committing...</em></td>`;
      try {
        await removeConsumption(qid, index);
        row.innerHTML = `<td colspan="3"><em>Removing consumption: pushing...</em></td>`;
        updateGitSyncStatus("Consumption removed and synced.", false, "green");
        window.refreshEntity(qid);
      } catch (e) {
        console.error(e);
        row.innerHTML = `<td colspan="3"><em>Error removing consumption.</em></td>`;
        updateGitSyncStatus("Error removing consumption: " + e.message, true);
      }
    });
  });

  // Queue Vote Form handlers.
  const queueSelector = document.getElementById("newQueueSelector");
  if (queueSelector) {
    queueSelector.addEventListener("change", function() {
      if (this.value === "new") {
        document.getElementById("newQueueNameContainer").classList.remove("hidden");
      } else {
        document.getElementById("newQueueNameContainer").classList.add("hidden");
      }
    });
  }
  const newQueueBtn = document.getElementById("addNewQueueBtn");
  if (newQueueBtn) {
    newQueueBtn.addEventListener("click", async function() {
      const newQueueName = document.getElementById("newQueueName").value.trim();
      if (!newQueueName) {
        updateGitSyncStatus("Please enter a new queue name.", true);
        return;
      }
      updateGitSyncStatus("Adding new queue...");
      try {
        await addNewQueue(newQueueName);
        updateGitSyncStatus("New queue added.", false, "green");
        document.getElementById("newQueueSelector").value = newQueueName;
        document.getElementById("newQueueName").value = "";
        document.getElementById("newQueueNameContainer").classList.add("hidden");
        window.refreshEntity(qid);
      } catch (e) {
        console.error(e);
        updateGitSyncStatus("Error adding new queue: " + e.message, true);
      }
    });
  }
  const queueVoteBtn = document.getElementById("addQueueVoteBtn");
  if (queueVoteBtn) {
    queueVoteBtn.addEventListener("click", async function() {
      const selectedQueue = document.getElementById("newQueueSelector").value;
      if (selectedQueue === "new") {
        updateGitSyncStatus("Please add the new queue first.", true);
        return;
      }
      const note = document.getElementById("newQueueNote").value.trim();
      queueVoteBtn.disabled = true;
      queueVoteBtn.textContent = "Saving…";
      updateGitSyncStatus("New queue vote: committing & pushing…");
      try {
        await addNewQueueVote(qid, selectedQueue, note);
        updateGitSyncStatus("New queue vote added and synced.", false, "green");
        window.refreshEntity(qid);
      } catch (e) {
        console.error(e);
        queueVoteBtn.disabled = false;
        queueVoteBtn.textContent = "+ Vote";
        updateGitSyncStatus("Error adding queue vote: " + e.message, true);
      }
    });
  }
  // Delete queue vote handler.
  document.querySelectorAll(".deleteQueueVoteBtn").forEach(btn => {
    btn.addEventListener("click", async function() {
      const queueName = this.getAttribute("data-queue");
      const index = parseInt(this.getAttribute("data-index"), 10);
      const row = this.closest("tr");
      row.innerHTML = `<td colspan="3"><em>Removing queue vote: committing...</em></td>`;
      try {
        await removeQueueVote(qid, queueName, index);
        row.innerHTML = `<td colspan="3"><em>Removing queue vote: pushing...</em></td>`;
        updateGitSyncStatus("Queue vote removed and synced.", false, "green");
        window.refreshEntity(qid);
      } catch (e) {
        console.error(e);
        row.innerHTML = `<td colspan="3"><em>Error removing queue vote.</em></td>`;
        updateGitSyncStatus("Error removing queue vote: " + e.message, true);
      }
    });
  });
}

/**
 * Surgically refreshes only the user tracking section (#backendDetailsContainer)
 * in-place without redrawing the hero, properties, or series tree.
 */
function refreshEntity(qid) {
  const container = document.getElementById("backendDetailsContainer");
  if (container && window.currentEntity && window.currentEntity.id === qid && typeof renderBackendDetails === "function") {
    const historyWasOpen = Boolean(container.querySelector(".tracking-history-details")?.open);
    container.innerHTML = renderBackendDetails(qid);
    if (historyWasOpen) {
      container.querySelector(".tracking-history-details")?.setAttribute("open", "");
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

/**
 * Alias for refreshEntity.
 */
function refreshBackendSection(qid) {
  refreshEntity(qid);
}

window.backendModule = {
  renderBackendDetails,
  attachAddEntryHandlers,
  refreshBackendSection
};
