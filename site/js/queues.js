/* js/queues.js */
document.addEventListener("DOMContentLoaded", function() {
  let selectedRepoFilter = new URLSearchParams(window.location.search).get("repo") || "";
  const selectedQueueFilter = new URLSearchParams(window.location.search).get("queue") || "";

  function escapeHtml(s) {
    return String(s || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  }

  function formatFullDate(date) {
    if (isNaN(date)) return "";
    const datePart = date.toLocaleDateString('en-CA');
    const timePart = date.toLocaleTimeString('en-US', {
      hour12: true,
      timeZoneName: 'shortGeneric'
    });
    return `${datePart} ${timePart}`;
  }

  function renderQueues() {
    loadBackendData().then(data => {
      const repos = data.meta?.repos || [];
      const multiRepo = repos.length > 1;
      const myLogin = (window.currentLogin?.user?.login || '').toLowerCase();
      const categoryMap = {};

      for (const key in data.media) {
        const entry = data.media[key];
        if (!entry["queue-votes"]) continue;
        const qid = key.split("/").pop();
        const title = (entry.meta && entry.meta.title) || key;
        const description = (entry.meta && entry.meta.description) || "";
        const isQid = /^Q\d+$/.test(qid);

        for (const cat in entry["queue-votes"]) {
          if (selectedQueueFilter && cat !== selectedQueueFilter) continue;
          const allVotes = entry["queue-votes"][cat];
          if (!Array.isArray(allVotes) || allVotes.length === 0) continue;
          const votes = selectedRepoFilter
            ? allVotes.filter(v => v._repo === selectedRepoFilter)
            : allVotes;
          if (votes.length === 0) continue;

          const latestVote = votes.reduce((acc, vote) => {
            const d = new Date(vote.when);
            return d > acc ? d : acc;
          }, new Date(0));

          const voteSpans = votes.map(vote => {
            const badges = [];
            if (multiRepo && vote._repoLabel) {
              badges.push(`<span class="repo-badge${vote._repoMode === 'ro' ? ' repo-badge-ro' : ''}">${escapeHtml(vote._repoLabel)}</span>`);
            }
            if (vote.by && (!myLogin || String(vote.by).toLowerCase() !== myLogin)) {
              badges.push(`<span class="by-badge">@${escapeHtml(vote.by)}</span>`);
            }
            const noteAttr = escapeHtml(vote.note || "");
            return `<span title="${noteAttr}">${formatFullDate(new Date(vote.when))}</span>${badges.length ? ' ' + badges.join(' ') : ''}`;
          }).join(", ");

          const voteRepr = `${escapeHtml(cat)} ${votes.length > 1 ? "x" + votes.length : ""} (${voteSpans})`;
          const qSlug = window.yew?.router?.buildEntitySlug?.(title) || '';
          const qHref = window.yew?.router?.formatEntityPath ? window.yew.router.formatEntityPath(qid, { slug: qSlug }) : `/${qid}`;
          const mediaInfo = isQid
            ? `<a href="${escapeHtml(qHref)}">${escapeHtml(title)}</a> <span class="small-id">(${escapeHtml(qid)})</span>${description ? ' - ' + escapeHtml(description) : ''}`
            : `<a href="${escapeHtml(key)}" target="_blank" rel="noopener">${escapeHtml(title)}</a>${description ? ' - ' + escapeHtml(description) : ''}`;

          if (!categoryMap[cat]) categoryMap[cat] = [];
          categoryMap[cat].push({ voteRepr, mediaInfo, latestVote });
        }
      }

      let repoBarHtml = "";
      if (multiRepo) {
        const pills = [
          `<button type="button" class="repo-filter-btn${!selectedRepoFilter ? ' active' : ''}" data-repo-filter="">All repos</button>`
        ];
        repos.forEach(r => {
          pills.push(`<button type="button" class="repo-filter-btn${selectedRepoFilter === r.slug ? ' active' : ''}" data-repo-filter="${escapeHtml(r.slug)}">${escapeHtml(r.label)} <span class="small-id">(${r.voteCount})</span></button>`);
        });
        repoBarHtml = `<div class="repo-filter-bar">${pills.join('')}</div>`;
      }

      let html = "";
      const categories = Object.keys(categoryMap).sort();
      categories.forEach(cat => {
        if (!categoryMap[cat] || categoryMap[cat].length === 0) return;
        categoryMap[cat].sort((a, b) => b.latestVote - a.latestVote);
        html += `<details class="queue-category" open>
                   <summary>${escapeHtml(cat)} (${categoryMap[cat].length} entries)</summary>
                   <table class="backend-table"><thead><tr><th>Queue Votes</th><th>Media</th></tr></thead><tbody>`;
        categoryMap[cat].forEach(entryObj => {
          html += `<tr>
                     <td>${entryObj.voteRepr}</td>
                     <td>${entryObj.mediaInfo}</td>
                   </tr>`;
        });
        html += "</tbody></table></details>";
      });

      if (html === "") {
        html = "<p>No queue votes found.</p>";
      }

      const repoParam = selectedRepoFilter ? `&repo=${encodeURIComponent(selectedRepoFilter)}` : "";
      let navHtml = `<p><a href="queues.html${selectedRepoFilter ? '?repo=' + encodeURIComponent(selectedRepoFilter) : ''}">All Queues</a>`;
      const availableCategories = Object.keys(categoryMap).filter(cat => categoryMap[cat].length > 0).sort();
      availableCategories.forEach(cat => {
        navHtml += ` | <a href="queues.html?queue=${encodeURIComponent(cat)}${repoParam}">${escapeHtml(cat)}</a>`;
      });
      navHtml += "</p>";

      const display = document.getElementById("queuesDisplay");
      display.innerHTML = repoBarHtml + navHtml + html;
      display.querySelectorAll("[data-repo-filter]").forEach(btn => {
        btn.addEventListener("click", () => {
          selectedRepoFilter = btn.getAttribute("data-repo-filter") || "";
          renderQueues();
        });
      });
    }).catch(err => {
      console.error(err);
      document.getElementById("queuesDisplay").innerHTML = "<p>Error loading queue votes.</p>";
    });
  }

  renderQueues();
  document.addEventListener("backendUpdated", () => renderQueues());

  // Sync settings + all content repos in background on direct page load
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
      console.error('queues background sync failed:', err);
      window.yew?.debug?.logOp?.(`QUEUES sync ERR: ${err?.message || err}`);
    }
  });
});
