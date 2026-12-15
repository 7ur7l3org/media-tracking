/* js/search.js */

function getQueryParams() {
  return new URLSearchParams(window.location.search);
}

function enableEnterSubmit(inputId, buttonId) {
  document.getElementById(inputId).addEventListener("keydown", function(e) {
    if (e.key === "Enter") {
      e.preventDefault();
      e.stopPropagation();
      document.getElementById(buttonId).click();
      this.blur();
    }
  });
}
enableEnterSubmit("searchInput", "searchButton");

// Mapping for creative type priority: lower numbers are higher priority.
// Note these priorities only apply to per-page result rendering, overall paginated search results are still in main result order
const creativeTypePriority = {
  // movies and tv
  "Q11424":      1, // film – sequence of images that give the impression of movement, stored on film stock
  "Q24856":      2, // film series – collection of related films in succession
  "Q117467246":  3, // animated television series – TV series done in the animation medium
  "Q202866":     4, // animated film – film for the cinema, television or computer screen that is made by using drawings, stop motion or computer animation
  "Q5398426":    5, // television series – connected set of television program episodes under the same title
  "Q1259759":    6, // miniseries – TV shows or series that have a predetermined number of episodes
  "Q24862":      7, // short film – any film not long enough to be considered a feature film
  "Q506240":     8, // television film – film format that is broadcast and distributed specifically for television networks.
  "Q1261214":    9, // television special – type of television program
  "Q21191270":  10, // television series episode – single installment of a television series

  // other media
  "Q58483083":  21, // dramatico-musical work – opera, musical play or show, revue or pantomime for which music has been specially written; for ballet use "choreographic work" (Q58483088)
  "Q7725634":   22, // literary work – written work read for enjoyment or edification
  "Q1279564":   23, // short story collection – book containing several short stories by a single author
  "Q1004":      24, // comics – creative work in which images and text convey information such as narratives
  "Q7889":      25, // video game – electronic game with user interface and visual feedback
  "Q47461344":  26, // written work – any work expressed in writing, such as inscriptions, manuscripts, documents or maps

  // music
  "Q482994":    41, // album – grouping of album releases by an artist usually released at the same time with the same title and tracks but in different formats for consumption (digital, CD, LP)
  "Q105543609": 42, // musical work/composition – Wikidata metaclass; legal concept of uniquely identifiable piece or work of music, either vocal or instrumental; NOT applicable to recordings, broadcasts, or individual publications of music in printed or digital form or on physical media
  "Q55850593":  43, // music track with vocals – track on a music release that features vocals
};

const searchLimit = 20;
let currentSearchTerm = "";
let searchSeq = 0;
let magicAbortCtrl = null;

function escSearchHtml(s) {
  return String(s || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

async function runMagicSearchSlot(term, seq, { skipTextSearch = false } = {}) {
  const slot = document.getElementById('magicSearchResults');
  if (!slot || !window.yew?.magic) return;
  if (magicAbortCtrl) {
    try { magicAbortCtrl.abort(); } catch {}
  }
  const ctrl = new AbortController();
  magicAbortCtrl = ctrl;

  slot.innerHTML = `<div class="magic-search-box">
    <div class="search-provider-head"><span>✨ Magic Resolver</span><span class="small-id">resolving URL / external ID…</span></div>
  </div>`;

  try {
    const res = await window.yew.magic.resolve(term, { signal: ctrl.signal });
    if (seq !== searchSeq || ctrl.signal.aborted) return;

    const hits = Array.isArray(res?.hits) ? res.hits : [];
    const byQid = new Map();
    for (const h of hits) {
      if (!h.qid || byQid.has(h.qid)) continue;
      byQid.set(h.qid, h);
    }
    const norm = res?.query || term;
    const trace = [
      res?.strategy && res.strategy !== 'none' ? res.strategy : '',
      ...(res?._meta?.endpoints || []).slice(0, 1),
      typeof res?._meta?.durationMs === 'number' ? `${res._meta.durationMs}ms` : '',
    ].filter(Boolean).join(' · ');

    if (byQid.size === 0) {
      const magicPageHref = `/magic/${encodeURIComponent(norm)}`;
      slot.innerHTML = `<div class="magic-search-box magic-search-empty">
        <div class="search-provider-head">
          <span>✨ Magic Resolver</span>
          <span class="small-id">no exact URL/ID match${trace ? ` · ${escSearchHtml(trace)}` : ''}</span>
        </div>
        ${skipTextSearch ? `<div class="magic-search-actions">
          <button type="button" id="magicFallbackTextBtn">Search as text</button>
          <a class="ref-pill" href="${escSearchHtml(magicPageHref)}">Open unresolved URL view</a>
        </div>` : ''}
      </div>`;
      document.getElementById('magicFallbackTextBtn')?.addEventListener('click', () => {
        performSearch(term, 0, { forceTextSearch: true });
      });
      return;
    }

    const formatPath = window.yew?.router?.formatEntityPath || ((q) => `/${q}`);
    const buildSlug = window.yew?.router?.buildEntitySlug || (() => '');
    const itemsHtml = Array.from(byQid.values()).slice(0, 8).map((h) => {
      const slug = buildSlug(h.itemLabel);
      const href = `${formatPath(h.qid, { slug })}#magic=${encodeURIComponent(norm)}`;
      const badge = getQuickTrackingBadge(h.qid);
      const qSup = `<sup class="id-sup"><a href="https://www.wikidata.org/wiki/${h.qid}" target="_blank" rel="noopener">${h.qid}</a></sup>`;
      const propNote = h.propertyLabel
        ? `${escSearchHtml(h.propertyLabel)}${h.id && h.id !== h.qid ? `: <code>${escSearchHtml(h.id)}</code>` : ''}`
        : escSearchHtml(h.propertyId || '');
      return `<li class="magic-search-item">
        <div class="magic-search-main">
          <a href="${escSearchHtml(href)}"><strong>${escSearchHtml(h.itemLabel || h.qid)}</strong></a>${qSup}
          ${badge ? ` ${badge}` : ''}
        </div>
        <div class="magic-search-sub">${propNote}${h.description ? ` · ${escSearchHtml(h.description)}` : ''}</div>
      </li>`;
    }).join('');
    const moreHtml = byQid.size > 8
      ? `<div class="magic-search-more"><a href="/magic/${encodeURIComponent(norm)}">View all ${byQid.size} magic matches →</a></div>`
      : '';

    slot.innerHTML = `<div class="magic-search-box">
      <div class="search-provider-head">
        <span>✨ Magic Resolver (${byQid.size})</span>
        <span class="small-id">${escSearchHtml(trace)}</span>
      </div>
      <ul class="magic-search-list">${itemsHtml}</ul>
      ${moreHtml}
    </div>`;
  } catch (err) {
    if (ctrl.signal.aborted || seq !== searchSeq) return;
    slot.innerHTML = `<div class="magic-search-box magic-search-empty">
      <div class="search-provider-head"><span>✨ Magic Resolver</span><span class="small-id">lookup failed</span></div>
    </div>`;
  }
}

function paintSearchThumb(qid, url, seq, upgrade = false) {
  if (seq !== searchSeq || !url) return;
  const el = document.querySelector(`#searchResults .search-thumb[data-thumb-qid="${qid}"]`);
  if (!el) return;
  const existing = el.querySelector('img');
  if (existing && !upgrade) return;
  if (existing && existing.src === url) return;
  const img = document.createElement('img');
  img.loading = 'lazy';
  img.decoding = 'async';
  img.alt = '';
  img.addEventListener('load', () => {
    if (seq !== searchSeq) return;
    if (existing && existing.parentNode === el) existing.remove();
    el.classList.remove('no-thumb');
    img.classList.add('loaded');
  }, { once: true });
  img.addEventListener('error', () => {
    img.remove();
    if (!el.querySelector('img')) el.classList.add('no-thumb');
  }, { once: true });
  img.src = url;
  el.appendChild(img);
}

async function hydrateSearchThumbs(qids, claimsData, seq) {
  if (!qids.length) return;
  const missingEdge = [];
  const tvdbCandidates = [];

  // 1. Instant local yewSwrCache hits (includes client-side TVDB posters for visited items)
  if (window.yew?.coverArt?.getCachedCoverUrl) {
    const cached = await Promise.all(qids.map(async (q) => [q, await window.yew.coverArt.getCachedCoverUrl(q)]));
    if (seq !== searchSeq) return;
    for (const [q, hit] of cached) {
      if (hit?.url) {
        paintSearchThumb(q, hit.url, seq);
        if (!hit.isTvdb) tvdbCandidates.push(q);
      } else {
        missingEdge.push(q);
        tvdbCandidates.push(q);
      }
    }
  } else {
    missingEdge.push(...qids);
    tvdbCandidates.push(...qids);
  }

  // 2. Single batched Cloudflare Edge-cached request for public enwiki/Commons thumbnails
  const edgePromise = (async () => {
    if (!missingEdge.length) return;
    try {
      const edgeBase = window.yew?.getConfig?.().edgeApiBase || '/api/yew';
      const res = await fetch(`${edgeBase}/covers?ids=${encodeURIComponent(missingEdge.join(','))}`);
      if (seq !== searchSeq) return;
      if (res.ok) {
        const data = await res.json();
        const covers = data?.covers || {};
        for (const q of missingEdge) {
          if (covers[q]?.url) {
            paintSearchThumb(q, covers[q].url, seq);
          } else {
            const el = document.querySelector(`#searchResults .search-thumb[data-thumb-qid="${q}"]`);
            if (el && !el.querySelector('img')) el.classList.add('no-thumb');
          }
        }
        return;
      }
    } catch {}
    for (const q of missingEdge) {
      const el = document.querySelector(`#searchResults .search-thumb[data-thumb-qid="${q}"]`);
      if (el && !el.querySelector('img')) el.classList.add('no-thumb');
    }
  })();

  // 3. Progressive client-side TVDB v4 upgrade (only if user has a local TVDB key & item has P12196/P4835)
  const tvdbPromise = (async () => {
    if (!window.yew?.coverArt?.resolveTvdbThumb || !claimsData) return;
    const hasTvdbKey = (() => { try { return Boolean((localStorage.getItem('ueue.tvdbKey') || '').trim()); } catch { return false; } })();
    if (!hasTvdbKey) return;
    const queue = tvdbCandidates.filter(q => {
      const c = claimsData[q]?.claims;
      return Boolean(c?.P12196?.length || c?.P4835?.length);
    });
    if (!queue.length) return;
    const CONCURRENCY = 4;
    let idx = 0;
    const worker = async () => {
      while (idx < queue.length && seq === searchSeq) {
        const q = queue[idx++];
        const url = await window.yew.coverArt.resolveTvdbThumb(q, claimsData[q]?.claims);
        if (url && seq === searchSeq) {
          paintSearchThumb(q, url, seq, true);
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, queue.length) }, worker));
  })();

  await Promise.all([edgePromise, tvdbPromise]);
}

function extractSearchMeta(claims) {
  if (!claims) return {};
  const firstClaim = (prop) => {
    const arr = claims[prop];
    if (!Array.isArray(arr) || !arr.length) return null;
    return arr.find(c => c?.rank === 'preferred') || arr.find(c => c?.rank !== 'deprecated') || arr[0];
  };
  // Year from P577 (publication date) or P580 (start time)
  let year = "";
  for (const p of ['P577', 'P580']) {
    const t = firstClaim(p)?.mainsnak?.datavalue?.value?.time;
    if (typeof t === 'string') {
      const m = t.match(/^[+-]?0*(\d{4})-/);
      if (m) { year = m[1]; break; }
    }
  }
  // Duration from P2047 (normalized to minutes)
  let runtime = "";
  const durVal = firstClaim('P2047')?.mainsnak?.datavalue?.value;
  if (durVal && durVal.amount != null) {
    const num = Math.abs(parseFloat(durVal.amount));
    const unit = String(durVal.unit || '');
    if (!isNaN(num) && num > 0) {
      let mins = null;
      if (unit.endsWith('Q7727') || unit === '1') mins = Math.round(num);
      else if (unit.endsWith('Q25235')) mins = Math.round(num * 60);
      else if (unit.endsWith('Q11574')) mins = Math.max(1, Math.round(num / 60));
      if (mins != null) runtime = `${mins}m`;
    }
  }
  // Seasons (P2437) / Episodes (P1113)
  let seasons = "";
  const sAmt = firstClaim('P2437')?.mainsnak?.datavalue?.value?.amount;
  if (sAmt != null) {
    const n = Math.round(Math.abs(parseFloat(sAmt)));
    if (n > 0) seasons = n === 1 ? '1 season' : `${n} seasons`;
  }
  let episodes = "";
  const eAmt = firstClaim('P1113')?.mainsnak?.datavalue?.value?.amount;
  if (eAmt != null) {
    const n = Math.round(Math.abs(parseFloat(eAmt)));
    if (n > 0) episodes = n === 1 ? '1 ep' : `${n} eps`;
  }
  return { year, runtime, seasons, episodes };
}

function getQuickTrackingBadge(qid) {
  const b = window.backendData;
  if (!b || !window.currentLogin?.token) return "";
  const rec = b[qid];
  if (!rec) return "";
  const cons = Array.isArray(rec.consumptions) ? rec.consumptions : [];
  if (cons.length > 0) {
    const last = cons[cons.length - 1];
    const dt = String(last?.datetime || "").slice(0, 10);
    return `<span class="backend-stat consumed">${dt || `${cons.length}×`}</span>`;
  }
  const queues = rec.queues && typeof rec.queues === 'object' ? Object.keys(rec.queues).filter(k => Array.isArray(rec.queues[k]) && rec.queues[k].length > 0) : [];
  if (queues.length > 0) {
    return `<span class="backend-stat queue">${queues[0]}</span>`;
  }
  return "";
}

function performSearch(term, cont, { forceTextSearch = false } = {}) {
  if (!term) return;
  // Expand the search section (push a lightweight history entry once so mobile Back collapses it)
  const det = document.getElementById("searchDetails");
  const wasOpen = Boolean(det?.open);
  if (det) det.setAttribute("open", "");
  if (!wasOpen && !history.state?.ueueSearchOpen) {
    try {
      history.pushState({ ...(history.state || {}), ueueSearchOpen: true }, "", location.href);
    } catch {}
  }
  currentSearchTerm = term;
  const mySeq = ++searchSeq;
  const offset = Math.max(0, Number(cont) || 0);
  const limit = searchLimit;

  // Cancel any previous in-flight Magic lookup
  if (magicAbortCtrl) {
    try { magicAbortCtrl.abort(); } catch {}
    magicAbortCtrl = null;
  }
  const magicSlot = document.getElementById('magicSearchResults');
  const magicClass = (offset === 0 && window.yew?.classifyMagicQuery)
    ? window.yew.classifyMagicQuery(term)
    : { shouldRun: false, skipTextSearch: false };

  if (magicClass.shouldRun && window.yew?.magic) {
    runMagicSearchSlot(term, mySeq, { skipTextSearch: magicClass.skipTextSearch && !forceTextSearch });
    if (magicClass.skipTextSearch && !forceTextSearch) {
      document.getElementById('paginationControls').innerHTML = '';
      document.getElementById('pageInfo').innerHTML = '';
      document.getElementById('searchResults').innerHTML = '';
      return;
    }
  } else if (magicSlot && offset === 0) {
    magicSlot.innerHTML = '';
  }

  // Call Wikidata's MediaWiki Search API directly (faster, real sroffset + totalhits, no Blazegraph dependency)
  const url = "https://www.wikidata.org/w/api.php?action=query&list=search&srnamespace=0" +
    "&srsearch=" + encodeURIComponent(term) +
    "&srlimit=" + limit +
    "&sroffset=" + offset +
    "&format=json&origin=*";
  const resultsEl = document.getElementById('searchResults');
  if (resultsEl.querySelector('ul')) {
    resultsEl.style.opacity = '0.45';
    resultsEl.style.pointerEvents = 'none';
    const prev = document.getElementById('searchPrevBtn');
    const next = document.getElementById('searchNextBtn');
    if (prev) prev.disabled = true;
    if (next) next.disabled = true;
  } else {
    resultsEl.innerHTML = "<p>Loading search results...</p>";
  }

  let totalHits = null;
  let lastClaimsData = null;

  persistentCachedJSONFetch(url)
    .then(data => {
      totalHits = data?.query?.searchinfo?.totalhits ?? null;
      const items = data?.query?.search || [];
      if (items.length === 0) {
        resultsEl.style.opacity = '';
        resultsEl.style.pointerEvents = '';
        resultsEl.innerHTML = "<p>No results found.</p>";
        const prevBtn = offset > 0
          ? `<button type="button" id="searchPrevBtn">Previous</button>`
          : `<button type="button" disabled>Previous</button>`;
        document.getElementById('paginationControls').innerHTML = `${prevBtn} <button type="button" disabled>Next</button>`;
        document.getElementById('searchPrevBtn')?.addEventListener('click', () => performSearch(term, Math.max(0, offset - limit)));
        document.getElementById('pageInfo').innerHTML = totalHits != null ? `<span>0 results (${totalHits} total)</span>` : '';
        return null;
      }
      // Extract QIDs from search results
      const qids = items.map(it => it.title).filter(t => /^Q\d+$/.test(t));
      
      // Now fetch labels/descriptions and claims (for P31) using the Wikidata API.
      return Promise.all([
        fetchWikidataEntities(qids),
        fetchEntitiesClaims(qids)
      ]).then(([entities, claimsData]) => {
        lastClaimsData = claimsData;
        // Build search results with computed priority and P31 claims.
        const searchResults = qids.map(qid => {
          const ent = entities[qid] || {};
          let priority = Infinity;
          const p31 = [];
          if (claimsData[qid] && claimsData[qid].claims && claimsData[qid].claims.P31) {
            claimsData[qid].claims.P31.forEach(claim => {
              if (
                claim.mainsnak &&
                claim.mainsnak.datavalue &&
                claim.mainsnak.datavalue.value &&
                claim.mainsnak.datavalue.value.id
              ) {
                const typeId = claim.mainsnak.datavalue.value.id;
                p31.push(typeId);
                if (creativeTypePriority[typeId] && creativeTypePriority[typeId] < priority) {
                  priority = creativeTypePriority[typeId];
                }
              }
            });
          }
          const isCreative = p31.some(typeId => creativeTypePriority.hasOwnProperty(typeId));
          const meta = extractSearchMeta(claimsData[qid]?.claims);
          return {
            id: qid,
            label: ent.label || qid,
            description: ent.description || "",
            priority: priority,
            p31: p31,
            isCreative: isCreative,
            meta: meta
          };
        });
        // Sort results by priority (lower value comes first)
        searchResults.sort((a, b) => a.priority - b.priority);
        return searchResults;
      });
    })
    .then(searchResults => {
      if (!searchResults) return { searchResults: [], p31Labels: {} };
      // Gather all P31 IDs from search results.
      const allP31IDs = new Set();
      searchResults.forEach(item => {
        item.p31.forEach(pid => allP31IDs.add(pid));
      });
      return (allP31IDs.size > 0 ? fetchWikidataItemLabels(Array.from(allP31IDs)) : Promise.resolve({}))
        .then(p31Labels => {
          return { searchResults, p31Labels };
        });
    })
    .then(({ searchResults, p31Labels }) => {
      if (!searchResults || searchResults.length === 0) return;
      let html = "<ul>";
      searchResults.forEach(item => {
        // Pick primary P31 type (prefer creative type if present)
        const primaryPid = item.p31.find(pid => creativeTypePriority.hasOwnProperty(pid)) || item.p31[0];
        const primaryTypeLabel = primaryPid ? (p31Labels[primaryPid] || "") : "";
        const metaParts = [];
        if (item.meta?.year) metaParts.push(item.meta.year);
        if (item.meta?.seasons) metaParts.push(item.meta.seasons);
        else if (item.meta?.episodes) metaParts.push(item.meta.episodes);
        if (item.meta?.runtime) metaParts.push(item.meta.runtime);
        if (primaryTypeLabel) metaParts.push(`<span class="search-type-tag">${primaryTypeLabel}</span>`);
        const trackingBadge = getQuickTrackingBadge(item.id);
        const metaHtml = (metaParts.length || trackingBadge)
          ? `<span class="search-meta">${metaParts.join(" · ")}${trackingBadge ? ` ${trackingBadge}` : ""}</span>`
          : "";

        const qSup = `<sup class="id-sup"><a href="https://www.wikidata.org/wiki/${item.id}" target="_blank" rel="noopener">${item.id}</a><span class="sqid-link">·<a href="https://sqid.toolforge.org/#/view?id=${item.id}" target="_blank" rel="noopener">sqid</a></span></sup>`;
        const itemSlug = window.yew?.router?.buildEntitySlug?.(item.label, item.meta?.year || '') || '';
        const itemHref = window.yew?.router?.formatEntityPath ? window.yew.router.formatEntityPath(item.id, { slug: itemSlug }) : `/${item.id}`;
        const labelHtml = item.isCreative ? `<strong>${item.label}</strong>` : item.label;
        const descHtml = item.description ? `<div class="search-desc">${item.description}</div>` : "";
        html += `<li class="search-result-item">
                    <a class="search-thumb" href="${itemHref}" data-thumb-qid="${item.id}" tabindex="-1" aria-hidden="true"></a>
                    <div class="search-body">
                      <div class="search-row-head">
                        <span class="search-title-wrap"><a href="${itemHref}">${labelHtml}</a>${qSup}</span>
                        ${metaHtml}
                      </div>
                      ${descHtml}
                    </div>
                 </li>`;
      });
      html += "</ul>";
      if (mySeq !== searchSeq) return;
      resultsEl.style.opacity = '';
      resultsEl.style.pointerEvents = '';
      resultsEl.innerHTML = html;
      hydrateSearchThumbs(searchResults.map(r => r.id), lastClaimsData, mySeq);
      
      const prevDisabled = offset <= 0 ? "disabled" : "";
      const nextDisabled = (searchResults.length < limit || (totalHits != null && offset + searchResults.length >= totalHits)) ? "disabled" : "";
      document.getElementById('paginationControls').innerHTML =
        `<button type="button" id="searchPrevBtn" ${prevDisabled}>Previous</button> ` +
        `<button type="button" id="searchNextBtn" ${nextDisabled}>Next</button>`;
      document.getElementById('searchPrevBtn')?.addEventListener('click', () => performSearch(term, Math.max(0, offset - limit)));
      document.getElementById('searchNextBtn')?.addEventListener('click', () => performSearch(term, offset + limit));
      
      const start = offset + 1;
      const end = offset + searchResults.length;
      const ofTotal = totalHits != null ? ` of ${totalHits}` : "";
      document.getElementById('pageInfo').innerHTML = `<span>Wikidata Search (mwapi) · Results ${start}–${end}${ofTotal}</span>`;
    })
    .catch(error => {
      resultsEl.style.opacity = '';
      resultsEl.style.pointerEvents = '';
      resultsEl.innerHTML = "<p>Error searching data.</p>";
      console.error("Search error:", error);
    });
}

document.getElementById('searchButton').addEventListener('click', function(e) {
  e.preventDefault();
  e.stopPropagation();
  const inp = document.getElementById('searchInput');
  const q = inp ? inp.value.trim() : '';
  if (!q) {
    inp?.focus();
    return;
  }
  performSearch(q, 0);
});

document.getElementById('searchClearButton')?.addEventListener('click', function(e) {
  e.preventDefault();
  e.stopPropagation();
  const inp = document.getElementById('searchInput');
  if (inp) {
    inp.value = '';
    inp.focus();
  }
});

document.getElementById('searchCloseButton')?.addEventListener('click', function(e) {
  e.preventDefault();
  e.stopPropagation();
  const det = document.getElementById('searchDetails');
  if (det) {
    det.open = false;
    det.removeAttribute('open');
  }
  document.getElementById('searchInput')?.blur();
  if (history.state?.ueueSearchOpen) {
    try { history.back(); } catch {}
  }
});

// Keep #searchInput always editable without clicks or spacebar toggling <details>
const _searchSummaryEl = document.querySelector('#searchDetails > summary');
if (_searchSummaryEl) {
  _searchSummaryEl.addEventListener('click', (e) => {
    const det = document.getElementById('searchDetails');
    if (det && !det.open) {
      e.preventDefault();
      document.getElementById('searchInput')?.focus();
    }
  });
}
const _searchInputEl = document.getElementById('searchInput');
if (_searchInputEl) {
  const reopenIfHasResults = () => {
    const det = document.getElementById('searchDetails');
    const results = document.getElementById('searchResults');
    if (det && !det.open && _searchInputEl.value.trim() && results && results.children.length > 0) {
      det.open = true;
    }
  };
  _searchInputEl.addEventListener('click', (e) => {
    e.stopPropagation();
    reopenIfHasResults();
  });
  _searchInputEl.addEventListener('focus', reopenIfHasResults);
  _searchInputEl.addEventListener('keyup', (e) => {
    if (e.key === ' ') e.preventDefault();
  });
}

// Collapse open search dropdown when clicking outside #searchDetails (when an entity is behind it)
document.addEventListener('click', (e) => {
  const det = document.getElementById('searchDetails');
  if (!det || !det.open) return;
  if (det.contains(e.target)) return;
  // On the bare home page with no entity behind the results, keep results open
  const routeKind = window.yew?.router?.parseRoute?.(window.location.pathname, window.location.search)?.kind;
  if (!window.currentEntity && routeKind !== 'entity') return;
  det.open = false;
  det.removeAttribute('open');
  document.getElementById('searchInput')?.blur();
});
