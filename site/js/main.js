/* js/main.js */

// Trigger a full sync on page load ONLY when logged in (keeps core yew 100% auth-free).
async function syncOnPageLoad() {
  try {
    const login = typeof getLogin === 'function' ? await getLogin() : null;
    if (!login || !login.token) return;
    window.currentLogin = login;
    if (login.settingsRepo && window.yew?.settingsSync?.syncSettingsRepo) {
      await window.yew.settingsSync.syncSettingsRepo(login).catch(err => {
        console.warn("Settings repo sync failed:", err);
      });
    }
    if (window.gitSync && typeof window.gitSync.syncRepo === 'function') {
      await window.gitSync.syncRepo();
    }
  } catch (error) {
    console.error("Sync failed:", error);
  }
}
if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', () => queueMicrotask(syncOnPageLoad));
} else {
  queueMicrotask(syncOnPageLoad);
}

// Listen for history changes (Back button collapses expanded search results first).
window.addEventListener('popstate', function(event) {
  const det = document.getElementById("searchDetails");
  if (det && det.open && !event.state?.ueueSearchOpen) {
    det.open = false;
    det.removeAttribute("open");
    document.getElementById("searchInput")?.blur();
    const params = new URLSearchParams(window.location.search);
    if (params.has("id") && window.currentEntity?.id === params.get("id")) {
      return;
    }
    if (!params.has("id") && !params.has("q")) {
      return;
    }
  }
  const params = new URLSearchParams(window.location.search);
  if (params.has("id")) {
    const qid = params.get("id");
    fetchEntity(qid, false);
  } else if (params.has("q")) {
    const term = params.get("q");
    performSearch(term, 0);
  } else {
    document.getElementById('infoDisplay').innerHTML = "";
  }
});

function initFromUrl() {
  const params = new URLSearchParams(window.location.search);
  const details = document.getElementById("searchDetails");
  if (!params.has("id") && params.has("q")) {
    details.setAttribute("open", "");
  } else {
    details.removeAttribute("open");
    if (!params.has("id")) {
      document.getElementById("searchInput")?.focus();
    }
  }
  if (params.has("q")) {
    const term = params.get("q");
    document.getElementById('searchInput').value = term;
    performSearch(term, 0);
  }
  if (params.has("id")) {
    const qid = params.get("id");
    fetchEntity(qid, false);
  }
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', initFromUrl);
} else {
  initFromUrl();
}

// Listen for backend updates to refresh user tracking details without re-fetching Wikidata/SPARQL
document.addEventListener("backendUpdated", () => {
  const params = new URLSearchParams(window.location.search);
  if (params.has("id")) {
    const qid = params.get("id");
    const container = document.getElementById("backendDetailsContainer");
    if (container && window.currentEntity && window.currentEntity.id === qid && typeof renderBackendDetails === "function") {
      container.innerHTML = renderBackendDetails(qid);
      window.backendModule?.attachAddEntryHandlers?.(qid);
    } else if (!window.currentEntity || window.currentEntity.id !== qid) {
      fetchEntity(qid, false);
    }
  }
});
