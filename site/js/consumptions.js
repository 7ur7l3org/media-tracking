/* js/consumptions.js */
document.addEventListener("DOMContentLoaded", function() {
  let selectedRepoFilter = new URLSearchParams(window.location.search).get("repo") || "";

  function escapeHtml(s) {
    return String(s || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  }

  function formatFullDate(date) {
    if (isNaN(date)) return "";
    const datePart = date.toLocaleDateString('en-CA');
    const timePart = date.toLocaleTimeString('en-US', { hour12: true, timeZoneName: 'shortGeneric' });
    return `${datePart} ${timePart}`;
  }

  function renderConsumptions() {
    loadBackendData().then(data => {
      const repos = data.meta?.repos || [];
      const multiRepo = repos.length > 1;
      const myLogin = (window.currentLogin?.user?.login || '').toLowerCase();
      const events = [];

      for (const key in data.media) {
        const entry = data.media[key];
        if (!Array.isArray(entry.consumptions) || entry.consumptions.length === 0) continue;
        const qid = key.split("/").pop();
        const isQid = /^Q\d+$/.test(qid);
        const title = (entry.meta && entry.meta.title) || key;
        const description = (entry.meta && entry.meta.description) || "";
        entry.consumptions.forEach(consumption => {
          if (selectedRepoFilter && consumption._repo !== selectedRepoFilter) return;
          events.push({
            date: new Date(consumption.when),
            note: consumption.note || "",
            by: consumption.by || "",
            repoLabel: consumption._repoLabel || "",
            repoMode: consumption._repoMode || "rw",
            key,
            qid,
            isQid,
            title,
            description,
          });
        });
      }

      events.sort((a, b) => b.date - a.date);
      document.getElementById("consumptionsHeader").textContent = `All Consumptions (${events.length})`;

      let repoBarHtml = "";
      if (multiRepo) {
        const pills = [
          `<button type="button" class="repo-filter-btn${!selectedRepoFilter ? ' active' : ''}" data-repo-filter="">All repos</button>`
        ];
        repos.forEach(r => {
          pills.push(`<button type="button" class="repo-filter-btn${selectedRepoFilter === r.slug ? ' active' : ''}" data-repo-filter="${escapeHtml(r.slug)}">${escapeHtml(r.label)} <span class="small-id">(${r.consumptionCount})</span></button>`);
        });
        repoBarHtml = `<div class="repo-filter-bar">${pills.join('')}</div>`;
      }

      let html = "<table class='backend-table'><thead><tr><th>Consumption</th><th>Media</th></tr></thead><tbody>";
      events.forEach(event => {
        const dateStr = formatFullDate(event.date);
        const badges = [];
        if (multiRepo && event.repoLabel) {
          badges.push(`<span class="repo-badge${event.repoMode === 'ro' ? ' repo-badge-ro' : ''}">${escapeHtml(event.repoLabel)}</span>`);
        }
        if (event.by && (!myLogin || String(event.by).toLowerCase() !== myLogin)) {
          badges.push(`<span class="by-badge">@${escapeHtml(event.by)}</span>`);
        }
        const consumptionCell = `<span title="${escapeHtml(event.note)}">${dateStr}</span>${badges.length ? ' ' + badges.join(' ') : ''}`;
        const cSlug = window.yew?.router?.buildEntitySlug?.(event.title) || '';
        const cHref = window.yew?.router?.formatEntityPath ? window.yew.router.formatEntityPath(event.qid, { slug: cSlug }) : `/${event.qid}`;
        const mediaCell = event.isQid
          ? `<a href="${escapeHtml(cHref)}">${escapeHtml(event.title)}</a> <span class="small-id">(${escapeHtml(event.qid)})</span>${event.description ? ' - ' + escapeHtml(event.description) : ''}`
          : `<a href="${escapeHtml(event.key)}" target="_blank" rel="noopener">${escapeHtml(event.title)}</a>${event.description ? ' - ' + escapeHtml(event.description) : ''}`;

        html += `<tr>
                   <td>${consumptionCell}</td>
                   <td>${mediaCell}</td>
                 </tr>`;
      });
      html += "</tbody></table>";

      const display = document.getElementById("consumptionsDisplay");
      display.innerHTML = repoBarHtml + html;
      display.querySelectorAll("[data-repo-filter]").forEach(btn => {
        btn.addEventListener("click", () => {
          selectedRepoFilter = btn.getAttribute("data-repo-filter") || "";
          renderConsumptions();
        });
      });
    }).catch(err => {
      console.error(err);
      document.getElementById("consumptionsDisplay").innerHTML = "<p>Error loading consumptions.</p>";
    });
  }

  renderConsumptions();
  document.addEventListener("backendUpdated", () => renderConsumptions());

  queueMicrotask(async () => {
    try {
      const login = typeof getLogin === 'function' ? await getLogin() : null;
      if (!login?.token && !(login?.readOnlyShare && login?.shareRepos?.length)) return;
      window.currentLogin = login;
      if (login.settingsRepo && window.yew?.settingsSync?.syncSettingsRepo) {
        await window.yew.settingsSync.syncSettingsRepo(login).catch(() => {});
      }
      await window.gitSync?.syncRepo?.();
    } catch (err) {
      console.error('consumptions background sync failed:', err);
      window.yew?.debug?.logOp?.(`CONSUMPTIONS sync ERR: ${err?.message || err}`);
    }
  });
});
