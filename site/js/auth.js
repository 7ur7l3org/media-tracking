/* js/auth.js */

/**
 * Authentication & Repository Selection Module
 *
 * This module handles:
 *  - Saving and retrieving a GitHub token and repository pair.
 *  - Letting the user choose where to persist their login: IndexedDB, localStorage, or sessionStorage.
 *
 * Exposes:
 *  - updateAuthUI() to refresh the displayed login info.
 *  - getToken() to retrieve the current token.
 */

// ---------- Storage Functions for Login Info ----------
let _loginDbPromise = null;

async function openLoginDatabase() {
  if (_loginDbPromise) return _loginDbPromise;
  _loginDbPromise = new Promise((resolve, reject) => {
    const request = indexedDB.open("GitHubEditorDB", 4);
    request.onupgradeneeded = (event) => {
      const db = event.target.result;
      if (!db.objectStoreNames.contains("repo_permissions")) {
        db.createObjectStore("repo_permissions");
      }
      if (!db.objectStoreNames.contains("login_info")) {
        db.createObjectStore("login_info");
      }
    };
    request.onblocked = () => {
      _loginDbPromise = null;
      reject(new Error("IndexedDB GitHubEditorDB is blocked by another tab"));
    };
    request.onsuccess = (event) => {
      const db = event.target.result;
      db.onversionchange = () => { db.close(); _loginDbPromise = null; };
      resolve(db);
    };
    request.onerror = (event) => {
      _loginDbPromise = null;
      reject(new Error("IndexedDB error in openLoginDatabase: " + (event?.target?.error?.message || "unknown")));
    };
  });
  return _loginDbPromise;
}

async function saveLoginIndexedDB(loginData) {
  try {
    const db = await openLoginDatabase();
    const tx = db.transaction("login_info", "readwrite");
    const store = tx.objectStore("login_info");
    store.put(loginData, "login");
  } catch (err) {
    console.error("Error saving login info to IndexedDB:", err);
  }
}

async function getLoginIndexedDB() {
  try {
    const db = await openLoginDatabase();
    return await new Promise((resolve) => {
      const tx = db.transaction("login_info", "readonly");
      const store = tx.objectStore("login_info");
      const req = store.get("login");
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => resolve(null);
    });
  } catch (err) {
    window._lastLoginError = err?.message || String(err);
    console.error("Error getting login info from IndexedDB:", err);
    return null;
  }
}

function saveLoginLocal(loginData) {
  localStorage.setItem("login_info", JSON.stringify(loginData));
}

function getLoginLocal() {
  try {
    const str = localStorage.getItem("login_info");
    return str ? JSON.parse(str) : null;
  } catch { return null; }
}

function saveLoginSession(loginData) {
  sessionStorage.setItem("login_info", JSON.stringify(loginData));
}

function getLoginSession() {
  try {
    const str = sessionStorage.getItem("login_info");
    return str ? JSON.parse(str) : null;
  } catch { return null; }
}

function normalizeShareRepoUrl(raw) {
  const s = String(raw || "").trim().replace(/\/+$/, "").replace(/\.git$/i, "");
  if (!s) return "";
  if (/^https?:\/\//i.test(s)) return s;
  if (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(s)) return `https://github.com/${s}`;
  return "";
}

function bootstrapReadOnlyShareFromUrl() {
  if (typeof window === "undefined" || typeof location === "undefined") return;
  try {
    const searchParams = new URLSearchParams(location.search || "");
    const rawHash = (location.hash || "").replace(/^#/, "");
    const hashParams = new URLSearchParams(rawHash);
    const pat = (hashParams.get("pat") || hashParams.get("token") || "").trim();
    const rawRepos = (searchParams.get("repos") || searchParams.get("repo") || "").trim();
    const shareRepos = rawRepos
      ? Array.from(new Set(rawRepos.split(",").map(normalizeShareRepoUrl).filter(Boolean)))
      : [];

    if (pat || shareRepos.length > 0) {
      const shareLogin = {
        token: pat,
        authType: "pat",
        storage: "sessionStorage",
        readOnlyShare: true,
        repo: shareRepos[0] || "",
        shareRepos,
      };
      saveLoginSession(shareLogin);
      window.currentLogin = shareLogin;
      document.documentElement.setAttribute("data-logged-in", "1");
      document.documentElement.setAttribute("data-readonly-share", "1");
      return;
    }

    const existingShare = getLoginSession();
    if (existingShare?.readOnlyShare && existingShare?.token) {
      window.currentLogin = existingShare;
      document.documentElement.setAttribute("data-logged-in", "1");
      document.documentElement.setAttribute("data-readonly-share", "1");
      if (!location.hash) {
        try {
          history.replaceState(history.state, "", `${location.pathname}${location.search}#pat=${encodeURIComponent(existingShare.token)}`);
        } catch {}
      }
    }
  } catch {}
}

bootstrapReadOnlyShareFromUrl();

function renderReadOnlyShareBanner() {
  if (typeof document === "undefined") return;
  const share = getLoginSession();
  const existing = document.getElementById("readOnlyShareBanner");
  if (!share?.readOnlyShare) {
    if (existing) existing.remove();
    return;
  }
  const header = document.querySelector("header.site-header");
  if (!header || existing) return;
  const labels = (share.shareRepos || [share.repo]).filter(Boolean).map(u => u.replace(/^https?:\/\/github\.com\//i, ""));
  const labelText = labels.length ? ` (${labels.join(", ")})` : "";
  const banner = document.createElement("span");
  banner.id = "readOnlyShareBanner";
  banner.className = "small-id";
  banner.style.cssText = "margin-left:0.6rem;padding:0.15rem 0.45rem;border:1px solid var(--border,#444);border-radius:4px;font-size:0.75rem;";
  banner.innerHTML = `read-only share${labelText} · <a href="#" id="copyReadOnlyShareLink">Copy link</a> · <a href="#" id="exitReadOnlyShareLink">Exit</a>`;
  header.appendChild(banner);
  banner.querySelector("#copyReadOnlyShareLink")?.addEventListener("click", (ev) => {
    ev.preventDefault();
    const cur = getLoginSession();
    const base = `${location.origin}${location.pathname}${location.search}`;
    const url = cur?.token ? `${base}#pat=${encodeURIComponent(cur.token)}` : base;
    try {
      if (navigator.clipboard?.writeText) navigator.clipboard.writeText(url);
      else {
        const ta = document.createElement("textarea");
        ta.value = url;
        document.body.appendChild(ta);
        ta.select();
        document.execCommand("copy");
        ta.remove();
      }
      ev.target.textContent = "Copied!";
      setTimeout(() => { ev.target.textContent = "Copy link"; }, 1500);
    } catch {}
  });
  banner.querySelector("#exitReadOnlyShareLink")?.addEventListener("click", async (ev) => {
    ev.preventDefault();
    try { sessionStorage.removeItem("login_info"); } catch {}
    document.documentElement.removeAttribute("data-readonly-share");
    if (!getLoginLocal() && !(await getLoginIndexedDB())) {
      document.documentElement.removeAttribute("data-logged-in");
    }
    try { await window.yew?.repoClient?.clearLocalRepo?.({ includeSettings: false }); } catch {}
    location.href = location.pathname;
  });
}

if (typeof document !== "undefined") {
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", renderReadOnlyShareBanner, { once: true });
  } else {
    renderReadOnlyShareBanner();
  }
}

function clearAllLogin() {
  localStorage.removeItem("login_info");
  localStorage.removeItem("ueue.hasLogin");
  sessionStorage.removeItem("login_info");
  document.documentElement.removeAttribute("data-logged-in");
  openLoginDatabase().then(db => {
    const tx = db.transaction("login_info", "readwrite");
    tx.objectStore("login_info").delete("login");
  });
}

async function saveLogin(loginData) {
  if (loginData.storage === "localStorage") {
    saveLoginLocal(loginData);
  } else if (loginData.storage === "sessionStorage") {
    saveLoginSession(loginData);
  } else {
    await saveLoginIndexedDB(loginData);
  }
  try { localStorage.setItem("ueue.hasLogin", "1"); } catch {}
  document.documentElement.setAttribute("data-logged-in", "1");
  // Update the global login variable.
  window.currentLogin = loginData;
}

let _refreshInFlight = null;

async function getLogin(opts = {}) {
  const skipRefresh = Boolean(opts && opts.skipRefresh);
  window._lastLoginError = null;
  // Check tab-scoped read-only share session first so shared links stay isolated from any personal login
  const sessionLogin = getLoginSession();
  if (sessionLogin?.readOnlyShare && sessionLogin?.token) {
    return sessionLogin;
  }
  // Check synchronous storages first (0ms), then IndexedDB (3s timeout)
  let login = getLoginLocal();
  if (!login || login.token === undefined) login = sessionLogin;
  if (!login || login.token === undefined) login = await getLoginIndexedDB();
  if (!login || login.token === undefined) return null;

  // Auto-refresh expiring GitHub App user access tokens via 6-month sliding refresh token.
  // Skipped for local-only reads (loadBackendData) so local tracking NEVER blocks on network OAuth!
  // Serialized across all tabs + SharedWorker via navigator.locks so a single-use refresh_token is NEVER double-consumed!
  if (
    !skipRefresh &&
    login.authType === "github-app" &&
    login.refreshToken &&
    login.expiresAt &&
    Date.now() > login.expiresAt - 5 * 60_000 &&
    window.yew?.githubAuth?.refreshAccessToken
  ) {
    try {
      const doRefresh = async () => {
        // Re-read storage inside lock in case SharedWorker or another tab already rotated the token!
        const latest = getLoginLocal() || getLoginSession() || await getLoginIndexedDB();
        if (latest?.token && latest.expiresAt && Date.now() <= latest.expiresAt - 5 * 60_000) {
          window.currentLogin = latest;
          return latest;
        }
        const cur = latest?.refreshToken ? latest : login;
        const t0 = Date.now();
        window.yew?.debug?.logOp?.('AUTH refreshing GitHub App token…');
        const fresh = await Promise.race([
          window.yew.githubAuth.refreshAccessToken(cur.refreshToken),
          new Promise((_, rej) => setTimeout(() => rej(new Error("GitHub token refresh timed out after 12s")), 12000)),
        ]);
        const updated = {
          ...cur,
          token: fresh.token,
          expiresAt: fresh.expiresAt,
          refreshToken: fresh.refreshToken,
          refreshExpiresAt: fresh.refreshExpiresAt,
        };
        await saveLogin(updated);
        const ms = Date.now() - t0;
        window.yew?.debug?.logOp?.(`AUTH token refreshed (${ms}ms)`);
        window.yew?.debug?.recordSlot?.('auth', { status: 'refreshed', durationMs: ms, detail: updated.user?.login || updated.authType });
        return updated;
      };
      if (!_refreshInFlight) {
        _refreshInFlight = (
          typeof navigator !== 'undefined' && navigator.locks?.request
            ? navigator.locks.request('ueue-github-auth-refresh', doRefresh)
            : doRefresh()
        ).finally(() => { _refreshInFlight = null; });
      }
      return await _refreshInFlight;
    } catch (err) {
      const msg = err?.message || String(err);
      console.warn("GitHub App token refresh failed:", msg);
      window.yew?.debug?.logOp?.(`AUTH refresh ERR: ${msg}`);
      window.yew?.debug?.recordSlot?.('auth', { status: 'error', detail: msg });
      if (typeof updateGitSyncStatus === "function") {
        updateGitSyncStatus(`GitHub token refresh failed (${msg})`, true);
      }
    }
  }
  return login;
}

function getToken() {
  return getLoginSync()?.token || "";
}

function getLoginSync() {
  // Return the globally stored login info if available.
  return window.currentLogin || null;
}

// ---------- Helper: Parse Token for Optional CORS Proxy ----------
function parseToken(rawToken) {
  if (rawToken.includes("#")) {
    const parts = rawToken.split("#");
    return {
      token: parts[0],
      corsProxy: parts[1] || "https://cors.isomorphic-git.org/"
    };
  }
  return { token: rawToken, corsProxy: "https://cors.isomorphic-git.org/" };
}

// ---------- Debounce Helper ----------
function debounce(func, wait) {
  let timeout;
  return function(...args) {
    clearTimeout(timeout);
    timeout = setTimeout(() => func.apply(this, args), wait);
  };
}

// ---------- UI Update Functions ----------
async function updateAuthUI() {
  const container = document.getElementById("authFooter");
  if (!container) return;
  const login = await getLogin();
  const isSignedIn = Boolean(login && login.token && login.token.trim() !== "");
  if (isSignedIn) {
    document.documentElement.setAttribute("data-logged-in", "1");
    try { localStorage.setItem("ueue.hasLogin", "1"); } catch {}
  } else {
    document.documentElement.removeAttribute("data-logged-in");
    try { localStorage.removeItem("ueue.hasLogin"); } catch {}
  }
  document.querySelectorAll('.nav-user-link').forEach(el => {
    if (isSignedIn) {
      el.classList.add('signed-in');
      el.title = 'Account & Settings';
    } else {
      el.classList.remove('signed-in');
      el.title = 'Sign in / Settings';
    }
  });
  if (login && login.token && login.token.trim() !== "") {
    // Update the global login variable.
    window.currentLogin = login;
    const maskedTok = login.token.length > 18
      ? `${login.token.slice(0, 12)}…${login.token.slice(-4)}`
      : '••••••••';
    const isApp = login.authType === "github-app";
    const installUrl = window.yew?.githubAuth?.GITHUB_APP_INSTALL_URL || "https://github.com/apps/ueue-media-tracker/installations/new";
    const authLabel = isApp
      ? `GitHub App (auto-refresh · <a href="${installUrl}" target="_blank" rel="noopener">manage repo access ↗</a>)`
      : `Manual PAT (<a href="https://github.com/settings/personal-access-tokens" target="_blank" rel="noopener">Manage PATs</a>)`;
    const pipeLabel = window.yew?.wisp?.getGitTransportMode?.() === 'wisp'
      ? `Wisp+TLS (<code>${window.yew.wisp.getWispUrl()}</code>)`
      : `<a href="${login.corsProxy}" target="_blank" rel="noopener">${login.corsProxy}</a>`;
    const newSettingsRepoUrl = "https://github.com/new?name=ueue-account-settings&visibility=private&description=" + encodeURIComponent("Private account settings, API keys, and extensions for ueue");
    const newTrackingRepoUrl = "https://github.com/new?name=ueue-tracking-content&visibility=private&description=" + encodeURIComponent("Personal media consumptions and queues for ueue");
    const settingsRepoHtml = login.settingsRepo
      ? `<a href="${login.settingsRepo}" target="_blank" rel="noopener">${login.settingsRepo}</a> ` +
        `<button type="button" id="pullSettingsBtn" class="btn-ghost">pull</button> ` +
        `<button type="button" id="pushSettingsBtn" class="btn-ghost">push</button> ` +
        `<button type="button" id="changeSettingsRepoBtn" class="btn-ghost">change</button>`
      : (isApp
          ? `<select id="settingsRepoSelect" style="min-width:200px;"><option value="">Loading authorized repos…</option></select> ` +
            `<button type="button" id="connectSettingsRepoBtn">Connect</button> ` +
            `<button type="button" id="refreshSettingsReposBtn" class="btn-ghost" title="Refresh authorized repos">↻</button> ` +
            `<a href="${newSettingsRepoUrl}" target="_blank" rel="noopener" class="small-id">+ new private repo ↗</a>`
          : `<input type="text" id="settingsRepoInput" placeholder="https://github.com/owner/ueue-account-settings" style="min-width:220px;"> ` +
            `<button type="button" id="connectSettingsRepoBtn">Connect</button>`);
    const settingsStatus = window.yew?.settingsSync?.getSettingsSyncStatus?.() || '';
    const userHtml = login.user?.login ? `<b>Account:</b> @${login.user.login}<br/>` : '';
    container.innerHTML = `
      <p style="margin-top:0;">
        ${userHtml}
        <b>Account Settings Repo:</b> ${settingsRepoHtml}${settingsStatus ? ` <span id="settingsSyncMsg" class="small-id">(${settingsStatus})</span>` : ' <span id="settingsSyncMsg" class="small-id"></span>'}<br/>
        <b>Auth:</b> ${authLabel}<br/>
        <b>Token:</b> <span id="patDisplay">${maskedTok}</span> <button type="button" id="togglePatBtn" class="btn-ghost">show</button><br/>
        <b>Pipe:</b> ${pipeLabel}<br/>
        <b>Stored in:</b> ${login.storage}<br/>
      </p>
      <div style="display:flex;gap:0.5rem;flex-wrap:wrap;align-items:center;">
        ${isApp ? '<button type="button" id="reauthGithubBtn">↻ Re-authorize with GitHub</button>' : ''}
        <button id="logoutButton">Logout</button>
      </div>
      <div id="reauthBox" style="margin-top:0.6rem;"></div>
    `;

    document.getElementById("reauthGithubBtn")?.addEventListener("click", async () => {
      const btn = document.getElementById("reauthGithubBtn");
      const box = document.getElementById("reauthBox");
      if (!box || !window.yew?.githubAuth?.startDeviceFlow) return;
      if (btn) btn.disabled = true;
      box.innerHTML = `<p class="small-id">Requesting GitHub device code…</p>`;
      try {
        const flow = await window.yew.githubAuth.startDeviceFlow();
        box.innerHTML = `
          <div style="padding:0.65rem 0.8rem;border:1px solid var(--border,#444);border-radius:4px;">
            <div style="margin-bottom:0.35rem;">Enter code <strong style="font-size:1.15em;letter-spacing:0.1em;">${flow.userCode}</strong> at <a href="${flow.verificationUri}" target="_blank" rel="noopener">${flow.verificationUri} ↗</a>
              <button type="button" id="copyReauthCodeBtn" class="btn-ghost" style="margin-left:0.35rem;">copy</button>
            </div>
            <div id="reauthPollStatus" class="small-id">Waiting for approval on GitHub…</div>
          </div>`;
        document.getElementById("copyReauthCodeBtn")?.addEventListener("click", () => {
          navigator.clipboard?.writeText?.(flow.userCode).catch(() => {});
        });
        const tok = await window.yew.githubAuth.pollDeviceToken({
          deviceCode: flow.deviceCode,
          interval: flow.interval,
          expiresIn: flow.expiresIn,
          onStatus: (s) => {
            const st = document.getElementById("reauthPollStatus");
            if (st) st.textContent = s;
          },
        });
        const updated = {
          ...login,
          token: tok.token,
          expiresAt: tok.expiresAt,
          refreshToken: tok.refreshToken,
          refreshExpiresAt: tok.refreshExpiresAt,
        };
        await saveLogin(updated);
        try { await window.yew?.repoClient?.pushConfig?.(); } catch {}
        await updateAuthUI();
        if (window.gitSync?.syncRepo) window.gitSync.syncRepo();
      } catch (err) {
        box.innerHTML = `<p class="small-id" style="color:var(--sync-failure-color,#f07178);">Re-authorization failed: ${err?.message || err}</p>`;
        if (btn) btn.disabled = false;
      }
    });

    // Helper to populate a <select> with repos authorized on the GitHub App
    const populateAppRepoSelect = async (selEl, preferPattern = null) => {
      if (!selEl || !window.yew?.githubAuth?.listInstalledRepos) return;
      selEl.innerHTML = `<option value="">Loading authorized repos…</option>`;
      try {
        const repos = await window.yew.githubAuth.listInstalledRepos(login.token);
        if (!repos.length) {
          selEl.innerHTML = `<option value="">(no repos authorized yet — click manage repo access ↗)</option>`;
          return;
        }
        selEl.innerHTML = `<option value="">-- select repo --</option>` +
          repos.map(r => {
            const match = preferPattern && preferPattern.test(r.fullName);
            return `<option value="${r.htmlUrl}"${match ? ' selected' : ''}>${r.fullName}${r.private ? ' (private)' : ''}</option>`;
          }).join('');
      } catch (err) {
        selEl.innerHTML = `<option value="">Error loading repos (${err.message || err})</option>`;
      }
    };

    const settingsSel = document.getElementById("settingsRepoSelect");
    if (settingsSel) {
      populateAppRepoSelect(settingsSel, /account-settings|ueue-config/i);
    }
    document.getElementById("refreshSettingsReposBtn")?.addEventListener("click", () => {
      populateAppRepoSelect(document.getElementById("settingsRepoSelect"), /account-settings|ueue-config/i);
    });
    document.getElementById("changeSettingsRepoBtn")?.addEventListener("click", async () => {
      const updated = { ...login, settingsRepo: "" };
      await saveLogin(updated);
      updateAuthUI();
    });
    document.getElementById("changeTrackingRepoBtn")?.addEventListener("click", async () => {
      const span = document.getElementById("trackingRepoPicker");
      if (!span) return;
      span.innerHTML = ` <select id="trackingRepoSelect"></select> <button type="button" id="saveTrackingRepoBtn">Use</button> <a href="${newTrackingRepoUrl}" target="_blank" rel="noopener" class="small-id">+ new private repo ↗</a>`;
      const sel = document.getElementById("trackingRepoSelect");
      await populateAppRepoSelect(sel, /tracking/i);
      document.getElementById("saveTrackingRepoBtn")?.addEventListener("click", async () => {
        const val = sel?.value;
        if (!val) return;
        const updated = { ...login, repo: val };
        await saveLogin(updated);
        if (window.gitSync?.clearLocalRepo) { try { await window.gitSync.clearLocalRepo(); } catch {} }
        updateAuthUI();
        if (window.gitSync?.syncRepo) window.gitSync.syncRepo();
      });
    });
    document.getElementById("connectSettingsRepoBtn")?.addEventListener("click", async () => {
      const val = (document.getElementById("settingsRepoSelect")?.value || document.getElementById("settingsRepoInput")?.value || "").trim();
      if (!val) return;
      const updated = { ...login, settingsRepo: val };
      await saveLogin(updated);
      updateAuthUI();
      if (window.yew?.settingsSync?.syncSettingsRepo) {
        await window.yew.settingsSync.syncSettingsRepo(updated);
        updateAuthUI();
      }
    });
    document.getElementById("pullSettingsBtn")?.addEventListener("click", async () => {
      const msg = document.getElementById("settingsSyncMsg");
      if (msg) msg.textContent = "(pulling…)";
      await window.yew?.settingsSync?.syncSettingsRepo?.(login, { force: true });
      if (msg) msg.textContent = `(${window.yew?.settingsSync?.getSettingsSyncStatus?.() || 'done'})`;
    });
    document.getElementById("pushSettingsBtn")?.addEventListener("click", async () => {
      const msg = document.getElementById("settingsSyncMsg");
      if (msg) msg.textContent = "(pushing…)";
      await window.yew?.settingsSync?.pushLocalSettings?.("Update ueue-config.json from Settings");
      if (msg) msg.textContent = `(${window.yew?.settingsSync?.getSettingsSyncStatus?.() || 'done'})`;
    });
    let patShown = false;
    document.getElementById("togglePatBtn")?.addEventListener("click", (e) => {
      patShown = !patShown;
      const el = document.getElementById("patDisplay");
      if (el) el.textContent = patShown ? login.token : maskedTok;
      e.target.textContent = patShown ? "hide" : "show";
    });
    document.getElementById("logoutButton").addEventListener("click", async () => {
      clearAllLogin();
      window.currentLogin = null;
      if (window.gitSync?.clearLocalRepo) {
        try { await window.gitSync.clearLocalRepo(); } catch {}
      }
      if (window.yew?.settingsSync?.clearSettingsRepo) {
        try { await window.yew.settingsSync.clearSettingsRepo(); } catch {}
      }
      if (typeof loadBackendData === "function") await loadBackendData();
      updateAuthUI();
      document.dispatchEvent(new Event("backendUpdated"));
    });
  } else {
    const installUrl = window.yew?.githubAuth?.GITHUB_APP_INSTALL_URL || "https://github.com/apps/ueue-media-tracker/installations/new";
    container.innerHTML = `
      <div id="ghAppLoginBox" style="padding:0.75rem 0.9rem;border:1px solid var(--border);border-radius:4px;margin-bottom:0.75rem;background:var(--bg);">
        <div style="display:flex;flex-wrap:wrap;align-items:center;gap:0.6rem;">
          <button type="button" id="ghDeviceLoginBtn" style="border-color:var(--accent);color:var(--accent);">Sign in with GitHub</button>
          <a href="${installUrl}" target="_blank" rel="noopener" class="small-id">Grant / pick repo access ↗</a>
        </div>
        <p class="small-id" style="margin:0.45rem 0 0;">Zero-trust Device Flow over Wisp+TLS — scoped strictly to the repository you pick, stays signed in via sliding 6-month refresh tokens.</p>
        <div id="ghDeviceFlowArea" style="margin-top:0.5rem;"></div>
      </div>

      <details style="margin-top:0.5rem;">
        <summary class="small-id" style="cursor:pointer;">Manual PAT / Other Git Host (Advanced)</summary>
        <form id="login-form" style="margin-top:0.6rem;">
          <p class="small-id">
            Enter a Personal Access Token (GitHub, Codeberg, Forgejo, etc.) and repository URL.
            (<a href="https://github.com/settings/personal-access-tokens/new?name=ueue-tracking&description=ueue+media+tracker&expires_in=365&contents=write&pull_requests=write" target="_blank" rel="noopener">Create scoped GitHub PAT ↗</a>)
          </p>
          <label for="github-token">Git Token:</label>
          <input type="password" id="github-token" placeholder="github_pat_...[#https://your-cors-proxy]" class="input-wide" autocomplete="password" />
          <button type="button" id="toggle-token-input" class="hidden">Show</button><br/>
          <label for="repo-input">Repository URL:</label>
          <input type="text" id="repo-input" placeholder="https://github.com/owner/repo" class="input-wide" autocomplete="username" />
          <small>[<button type="button" id="load-repos"><small>Load by Token Write Access</small></button>:<span id="repo-status"></span><select id="repo-selector" class="hidden"></select>]</small><br/>
          <label for="storage-method">Credential Storage:</label>
          <select id="storage-method">
            <option value="indexeddb">IndexedDB (async, larger quota)</option>
            <option value="localStorage">Local Storage (sync, ~5 MB)</option>
            <option value="sessionStorage">Session Storage (cleared on tab close)</option>
          </select><br/><br />
          <button type="submit" id="save-login">Login with Token</button>
        </form>
      </details>
    `;

    // Wire GitHub App Device Flow button
    let activeAbort = null;
    document.getElementById("ghDeviceLoginBtn")?.addEventListener("click", async () => {
      const area = document.getElementById("ghDeviceFlowArea");
      const btn = document.getElementById("ghDeviceLoginBtn");
      if (!window.yew?.githubAuth) {
        area.innerHTML = `<span class="small-id" style="color:var(--git-sync-status-error-color);">github-auth module not loaded yet — reload assets.</span>`;
        return;
      }
      if (activeAbort) activeAbort.abort();
      activeAbort = new AbortController();
      btn.disabled = true;
      area.innerHTML = `<span class="small-id">Starting encrypted Device Flow over Wisp+TLS…</span>`;
      try {
        const dev = await window.yew.githubAuth.startDeviceFlow();
        area.innerHTML = `
          <div style="padding:0.6rem 0.75rem;border:1px solid var(--border);border-radius:4px;background:var(--surface);">
            <div>Enter code on GitHub: <strong style="font-size:1.15rem;letter-spacing:0.12em;color:var(--accent);">${dev.userCode}</strong>
              <button type="button" id="copyDeviceCodeBtn" class="btn-ghost" style="margin-left:4px;">copy</button>
            </div>
            <div style="margin-top:0.35rem;">
              <a href="${dev.verificationUri}" target="_blank" rel="noopener">Open ${dev.verificationUri} ↗</a>
              <button type="button" id="cancelDeviceBtn" class="btn-ghost" style="margin-left:0.75rem;">cancel</button>
            </div>
            <div id="ghDevicePollStatus" class="small-id" style="margin-top:0.35rem;">Waiting for approval on GitHub…</div>
          </div>
        `;
        document.getElementById("copyDeviceCodeBtn")?.addEventListener("click", async (e) => {
          try { await navigator.clipboard.writeText(dev.userCode); e.target.textContent = "copied!"; } catch {}
        });
        document.getElementById("cancelDeviceBtn")?.addEventListener("click", () => {
          activeAbort?.abort();
          btn.disabled = false;
          area.innerHTML = `<span class="small-id">Cancelled.</span>`;
        });

        const tok = await window.yew.githubAuth.pollDeviceToken({
          deviceCode: dev.deviceCode,
          interval: dev.interval,
          expiresIn: dev.expiresIn,
          signal: activeAbort.signal,
          onStatus: (msg) => {
            const st = document.getElementById("ghDevicePollStatus");
            if (st) st.textContent = msg;
          },
        });

        // Switch Git pipe to Wisp+TLS automatically for zero-trust sync
        window.yew?.wisp?.setGitTransportMode?.('wisp');

        const st = document.getElementById("ghDevicePollStatus");
        if (st) st.textContent = "Approved! Loading your authorized repositories…";
        const repos = await window.yew.githubAuth.listInstalledRepos(tok.token);

        const settingsCandidate = repos.find(r => /account-settings|ueue-config/i.test(r.fullName));
        const trackingCandidates = repos.filter(r => r !== settingsCandidate);

        const finishLogin = async (repoUrl, settingsRepoUrl = settingsCandidate?.htmlUrl || "") => {
          const loginData = {
            authType: "github-app",
            token: tok.token,
            expiresAt: tok.expiresAt,
            refreshToken: tok.refreshToken,
            refreshExpiresAt: tok.refreshExpiresAt,
            repo: repoUrl,
            settingsRepo: settingsRepoUrl,
            corsProxy: "",
            storage: "indexeddb",
          };
          await saveLogin(loginData);
          if (settingsRepoUrl && window.yew?.settingsSync?.syncSettingsRepo) {
            const cfg = await window.yew.settingsSync.syncSettingsRepo(loginData);
            if (!repoUrl && cfg?.repos?.tracking) {
              loginData.repo = cfg.repos.tracking;
              await saveLogin(loginData);
            }
          }
          updateAuthUI();
          if (window.gitSync?.syncRepo) window.gitSync.syncRepo();
        };

        if (trackingCandidates.length === 1) {
          await finishLogin(trackingCandidates[0].htmlUrl, settingsCandidate?.htmlUrl || "");
          return;
        }
        if (repos.length === 1) {
          await finishLogin(repos[0].htmlUrl, settingsCandidate?.htmlUrl || "");
          return;
        }
        if (repos.length === 0) {
          const newSetUrl = "https://github.com/new?name=ueue-account-settings&visibility=private&description=" + encodeURIComponent("Private account settings, API keys, and extensions for ueue");
          const newTrkUrl = "https://github.com/new?name=ueue-tracking-content&visibility=private&description=" + encodeURIComponent("Personal media consumptions and queues for ueue");
          area.innerHTML = `
            <div style="padding:0.6rem 0.75rem;border:1px solid var(--border);border-radius:4px;background:var(--surface);">
              <p style="margin:0 0 0.4rem;">Signed in, but no repository is authorized yet!</p>
              <div class="small-id" style="margin-bottom:0.4rem;">Need repos? Create private ones (pre-filled): <a href="${newSetUrl}" target="_blank" rel="noopener">+ account settings ↗</a> · <a href="${newTrkUrl}" target="_blank" rel="noopener">+ tracking content ↗</a></div>
              <a href="${installUrl}" target="_blank" rel="noopener" style="color:var(--accent);">1. Grant repo access on GitHub ↗</a>
              <button type="button" id="refreshInstalledReposBtn" style="margin-left:0.6rem;">2. Refresh repo list</button>
            </div>
          `;
          document.getElementById("refreshInstalledReposBtn")?.addEventListener("click", async () => {
            const r2 = await window.yew.githubAuth.listInstalledRepos(tok.token);
            if (r2.length === 1) await finishLogin(r2[0].htmlUrl);
            else if (r2.length > 1) {
              const opts = r2.map(r => `<option value="${r.htmlUrl}">${r.fullName}${r.private ? ' (private)' : ''}</option>`).join('');
              area.innerHTML = `Select tracking repo: <select id="ghPickRepoSel">${opts}</select> <button type="button" id="ghPickRepoBtn">Use Repo</button>`;
              document.getElementById("ghPickRepoBtn")?.addEventListener("click", () => finishLogin(document.getElementById("ghPickRepoSel").value));
            }
          });
          btn.disabled = false;
          return;
        }
        const opts = repos.map(r => `<option value="${r.htmlUrl}">${r.fullName}${r.private ? ' (private)' : ''}</option>`).join('');
        area.innerHTML = `
          <div style="display:flex;flex-wrap:wrap;align-items:center;gap:0.5rem;">
            <span class="small-id">Select tracking repo:</span>
            <select id="ghPickRepoSel">${opts}</select>
            <button type="button" id="ghPickRepoBtn" style="border-color:var(--accent);color:var(--accent);">Connect Repo</button>
          </div>
        `;
        document.getElementById("ghPickRepoBtn")?.addEventListener("click", () => {
          finishLogin(document.getElementById("ghPickRepoSel").value);
        });
      } catch (err) {
        btn.disabled = false;
        if (err?.message !== 'Login cancelled') {
          area.innerHTML = `<span class="small-id" style="color:var(--git-sync-status-error-color);">Error: ${err?.message || err}</span>`;
        }
      }
    });
    document.getElementById("toggle-token-input").addEventListener("click", () => {
      const tokenInput = document.getElementById("github-token");
      const btn = document.getElementById("toggle-token-input");
      if (tokenInput.type === "password") {
        tokenInput.type = "text";
        btn.textContent = "Hide";
      } else {
        tokenInput.type = "password";
        btn.textContent = "Show";
      }
    });
    setTimeout(() => {
      const tokenInput = document.getElementById("github-token");
      const toggleBtn = document.getElementById("toggle-token-input");
      if (tokenInput) {
        tokenInput.type = "text";
        toggleBtn.textContent = "Hide";
      }
    }, 100);
    const tokenInputField = document.getElementById("github-token");
    tokenInputField.addEventListener("input", debounce(() => {
      if (tokenInputField.value.trim() !== "") {
        refreshReposDOM();
      }
    }, 200));
    document.getElementById("login-form").addEventListener("submit", async (e) => {
      e.preventDefault();
      const rawToken = document.getElementById("github-token").value.trim();
      const repoInput = document.getElementById("repo-input").value.trim();
      const storageMethod = document.getElementById("storage-method").value;
      if (!repoInput) {
        document.getElementById("repo-status").textContent = " Error: Please enter a repository URL.";
        return;
      }
      const parsed = parseToken(rawToken);
      const loginData = { 
        token: parsed.token, 
        repo: repoInput, 
        storage: storageMethod,
        corsProxy: parsed.corsProxy
      };
      await saveLogin(loginData);
      updateAuthUI();
    });
    document.getElementById("load-repos").addEventListener("click", () => {
      refreshReposDOM();
    });
  }
}

async function refreshReposDOM() {
  const statusElem = document.getElementById("repo-status");
  statusElem.textContent = " Loading repositories...";
  const rawToken = document.getElementById("github-token").value.trim();
  const token = parseToken(rawToken).token;
  const repoInput = document.getElementById("repo-input");
  if (!token) {
    statusElem.textContent = " Error: Please enter a GitHub token to load repositories with write access.";
    return;
  }
  try {
    const userRes = await fetch("https://api.github.com/user", {
      headers: { Authorization: `Bearer ${token}` }
    });
    const user = await userRes.json();
    const username = user.login;
    if (!username) {
      statusElem.textContent = " Error: Failed to determine user login from token.";
      return;
    }
    const reposRes = await fetch("https://api.github.com/user/repos", {
      headers: { Authorization: `Bearer ${token}` }
    });
    const repos = await reposRes.json();
    if (!Array.isArray(repos)) {
      statusElem.textContent = " Error: Failed to fetch repositories.";
      return;
    }
    const validRepos = [];
    for (const repo of repos) {
      try {
        const permRes = await fetch(`https://api.github.com/repos/${repo.full_name}/collaborators/${username}/permission`, {
          headers: { Authorization: `Bearer ${token}` }
        });
        if (!permRes.ok) continue;
        const permData = await permRes.json();
        if (permData.user && permData.user.permissions && permData.user.permissions.push) {
          validRepos.push(repo.html_url);
        }
      } catch (e) { }
    }
    if (validRepos.length > 0) {
      populateRepoDropdown(validRepos);
      statusElem.textContent = " Loaded ";
    } else {
      statusElem.textContent = " No writable repositories found for the provided token.";
    }
  } catch (e) {
    console.error(e);
    statusElem.textContent = " Error loading repositories.";
  }
}

function populateRepoDropdown(repoNames) {
  const repoSelector = document.getElementById("repo-selector");
  repoSelector.innerHTML = "";
  repoNames.forEach(repoName => {
    const option = document.createElement("option");
    option.value = repoName;
    option.textContent = repoName;
    repoSelector.appendChild(option);
  });
  repoSelector.classList.remove("hidden");
  repoSelector.classList.add("inline-block");
  if (repoNames.length > 0) {
    repoSelector.selectedIndex = 0;
    document.getElementById("repo-input").value = repoNames[0];
  }
  repoSelector.addEventListener("change", () => {
    document.getElementById("repo-input").value = repoSelector.value;
  });
}

document.addEventListener("DOMContentLoaded", updateAuthUI);
window.authModule = {
  getToken,
  updateAuthUI,
};
