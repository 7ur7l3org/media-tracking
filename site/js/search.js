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

function formatSearchMagicHash(raw) {
  const safe = String(raw || '').trim().replace(/#/g, '%23').replace(/\s+/g, '%20');
  return safe ? `#magic-from=${safe}` : '';
}

async function hydrateSearchItemRecords(qids) {
  const clean = [...new Set((qids || []).filter(q => /^Q\d+$/.test(q)))];
  if (!clean.length) return { records: [], claimsData: {}, p31Labels: {} };
  const [entities, claimsData] = await Promise.all([
    fetchWikidataEntities(clean),
    fetchEntitiesClaims(clean),
  ]);
  const allP31IDs = new Set();
  const records = clean.map(qid => {
    const ent = entities[qid] || {};
    let priority = Infinity;
    const p31 = [];
    if (claimsData[qid]?.claims?.P31) {
      claimsData[qid].claims.P31.forEach(claim => {
        const typeId = claim?.mainsnak?.datavalue?.value?.id;
        if (typeId) {
          p31.push(typeId);
          allP31IDs.add(typeId);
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
      priority,
      p31,
      isCreative,
      meta,
    };
  });
  const p31Labels = allP31IDs.size > 0 ? await fetchWikidataItemLabels(Array.from(allP31IDs)) : {};
  return { records, claimsData, p31Labels };
}

function renderUnifiedSearchState(state) {
  if (state.seq !== searchSeq) return;
  const providerBar = document.getElementById('searchProviderBar');
  const resultsEl = document.getElementById('searchResults');
  const pageInfoEl = document.getElementById('pageInfo');
  const pagEl = document.getElementById('paginationControls');

  // 1. Render compact provider status strip
  if (providerBar) {
    const pills = [];
    if (state.providers.magic.active) {
      const m = state.providers.magic;
      if (m.status === 'loading') {
        pills.push(`<span class="provider-pill magic loading">✨ Magic: resolving…</span>`);
      } else if (m.status === 'done') {
        const trace = [m.strategy && m.strategy !== 'none' ? m.strategy : '', m.endpoint, typeof m.ms === 'number' ? `${m.ms}ms` : ''].filter(Boolean).join(' · ');
        pills.push(`<span class="provider-pill magic">✨ Magic (${m.count}${trace ? ` · ${escSearchHtml(trace)}` : ''})</span>`);
      } else if (m.status === 'error') {
        pills.push(`<span class="provider-pill magic error">✨ Magic: failed</span>`);
      }
    }
    if (state.providers.mwapi.active) {
      const w = state.providers.mwapi;
      if (w.status === 'loading') {
        pills.push(`<span class="provider-pill mwapi loading">Wikidata mwapi: searching…</span>`);
      } else if (w.status === 'done') {
        const tot = w.totalHits != null ? ` of ${w.totalHits}` : '';
        pills.push(`<span class="provider-pill mwapi">Wikidata mwapi (${w.count}${tot})</span>`);
      } else if (w.status === 'error') {
        pills.push(`<span class="provider-pill mwapi error">Wikidata mwapi: failed</span>`);
      }
    }
    providerBar.innerHTML = pills.length ? `<div class="search-provider-bar">${pills.join('')}</div>` : '';
  }

  // 2. Merge & deduplicate by QID
  const merged = [];
  const allQids = new Set([
    ...state.magicOrder,
    ...state.mwapiOrder,
  ]);
  for (const qid of allQids) {
    const rec = state.recordsByQid.get(qid);
    const magicHit = state.magicByQid.get(qid) || null;
    const inMwapi = state.mwapiSet.has(qid);
    if (!rec && !magicHit) continue;
    merged.push({
      id: qid,
      label: rec?.label || magicHit?.itemLabel || qid,
      description: rec?.description || magicHit?.description || '',
      priority: rec ? rec.priority : Infinity,
      p31: rec ? rec.p31 : [],
      isCreative: rec ? rec.isCreative : false,
      meta: rec ? rec.meta : {},
      magicHit,
      inMwapi,
      both: Boolean(magicHit && inMwapi),
      magicScore: magicHit?.score?.total ?? 0,
    });
  }

  // Boost dual-matches (both Magic + mwapi), then Magic-only, then mwapi-only
  merged.sort((a, b) => {
    const tierA = a.both ? 0 : (a.magicHit ? 1 : 2);
    const tierB = b.both ? 0 : (b.magicHit ? 1 : 2);
    if (tierA !== tierB) return tierA - tierB;
    if (tierA < 2 && b.magicScore !== a.magicScore) return b.magicScore - a.magicScore;
    if (a.priority !== b.priority) return a.priority - b.priority;
    return 0;
  });

  const anyLoading =
    (state.providers.magic.active && state.providers.magic.status === 'loading') ||
    (state.providers.mwapi.active && state.providers.mwapi.status === 'loading');

  if (merged.length === 0) {
    if (anyLoading) {
      if (!resultsEl.querySelector('ul')) {
        resultsEl.innerHTML = '<p>Loading search results...</p>';
      }
      return;
    }
    resultsEl.style.opacity = '';
    resultsEl.style.pointerEvents = '';
    const skipHint = state.providers.magic.active && !state.providers.mwapi.active
      ? `<div class="magic-search-actions">
           <button type="button" id="magicFallbackTextBtn">Search as text</button>
           <a class="ref-pill" href="/magic/${encodeURIComponent(state.magicNorm || state.term)}">Open unresolved URL view</a>
         </div>`
      : '';
    resultsEl.innerHTML = `<p>No results found.</p>${skipHint}`;
    document.getElementById('magicFallbackTextBtn')?.addEventListener('click', () => {
      performSearch(state.term, 0, { forceTextSearch: true });
    });
    if (pagEl) {
      const prevBtn = state.offset > 0
        ? `<button type="button" id="searchPrevBtn">Previous</button>`
        : `<button type="button" disabled>Previous</button>`;
      pagEl.innerHTML = state.providers.mwapi.active ? `${prevBtn} <button type="button" disabled>Next</button>` : '';
      document.getElementById('searchPrevBtn')?.addEventListener('click', () => performSearch(state.term, Math.max(0, state.offset - state.limit)));
    }
    if (pageInfoEl) pageInfoEl.innerHTML = '';
    return;
  }

  const showProviderBadges = state.providers.magic.active;
  const magicHash = formatSearchMagicHash(state.magicNorm || state.term);
  let html = "<ul>";
  merged.forEach(item => {
    const primaryPid = item.p31.find(pid => creativeTypePriority.hasOwnProperty(pid)) || item.p31[0];
    const primaryTypeLabel = primaryPid ? (state.p31Labels[primaryPid] || "") : "";
    const metaParts = [];
    if (item.meta?.year) metaParts.push(item.meta.year);
    if (item.meta?.seasons) metaParts.push(item.meta.seasons);
    else if (item.meta?.episodes) metaParts.push(item.meta.episodes);
    if (item.meta?.runtime) metaParts.push(item.meta.runtime);
    if (primaryTypeLabel) metaParts.push(`<span class="search-type-tag">${escSearchHtml(primaryTypeLabel)}</span>`);
    // Always show subtle muted QID for disambiguation (even when inline superscripts are off)
    metaParts.push(`<span class="search-qid">${item.id}</span>`);

    const trackingBadge = getQuickTrackingBadge(item.id);
    const metaHtml = `<span class="search-meta">${metaParts.join(" · ")}${trackingBadge ? ` ${trackingBadge}` : ""}</span>`;

    // Source attribution badges when Magic participated
    let srcBadgesHtml = "";
    if (showProviderBadges) {
      const chips = [];
      if (item.magicHit) {
        const h = item.magicHit;
        const propText = h.propertyLabel
          ? `${escSearchHtml(h.propertyLabel)}${h.id && h.id !== h.qid ? `: ${escSearchHtml(h.id)}` : ''}`
          : escSearchHtml(h.propertyId || 'Magic');
        chips.push(`<span class="search-src-pill magic">✨ ${propText}</span>`);
      }
      if (item.inMwapi) {
        chips.push(`<span class="search-src-pill mwapi">mwapi</span>`);
      }
      if (chips.length) {
        srcBadgesHtml = `<div class="search-src-row">${chips.join('')}</div>`;
      }
    }

    const qSup = `<sup class="id-sup"><a href="https://www.wikidata.org/wiki/${item.id}" target="_blank" rel="noopener">${item.id}</a><span class="sqid-link">·<a href="https://sqid.toolforge.org/#/view?id=${item.id}" target="_blank" rel="noopener">sqid</a></span></sup>`;
    const itemSlug = window.yew?.router?.buildEntitySlug?.(item.label, item.meta?.year || '') || '';
    const baseHref = window.yew?.router?.formatEntityPath ? window.yew.router.formatEntityPath(item.id, { slug: itemSlug }) : `/${item.id}`;
    const itemHref = item.magicHit ? `${baseHref}${magicHash}` : baseHref;
    const labelHtml = item.isCreative ? `<strong>${escSearchHtml(item.label)}</strong>` : escSearchHtml(item.label);
    const descHtml = item.description ? `<div class="search-desc">${escSearchHtml(item.description)}</div>` : "";
    html += `<li class="search-result-item">
                <a class="search-thumb" href="${escSearchHtml(itemHref)}" data-thumb-qid="${item.id}" tabindex="-1" aria-hidden="true"></a>
                <div class="search-body">
                  <div class="search-row-head">
                    <span class="search-title-wrap"><a href="${escSearchHtml(itemHref)}">${labelHtml}</a>${qSup}</span>
                    ${metaHtml}
                  </div>
                  ${descHtml}
                  ${srcBadgesHtml}
                </div>
             </li>`;
  });
  html += "</ul>";

  if (state.providers.magic.active && state.magicOrder.length > 12) {
    html += `<div class="magic-search-more"><a href="/magic/${encodeURIComponent(state.magicNorm || state.term)}">View all ${state.magicOrder.length} magic matches →</a></div>`;
  }

  resultsEl.style.opacity = '';
  resultsEl.style.pointerEvents = '';
  resultsEl.innerHTML = html;
  hydrateSearchThumbs(merged.map(r => r.id), state.claimsData, state.seq);

  // Auto-open when search settles on a single unique match (keeping the search result inside #searchDetails
  // so clicking back into the search box reveals the provider/match details at any time!)
  if (!anyLoading && merged.length === 1 && state.offset === 0 && state.allowAutoOpen && !state.autoOpened && typeof fetchEntity === 'function') {
    state.autoOpened = true;
    const sole = merged[0];
    const itemSlug = window.yew?.router?.buildEntitySlug?.(sole.label, sole.meta?.year || '') || '';
    const baseHref = window.yew?.router?.formatEntityPath ? window.yew.router.formatEntityPath(sole.id, { slug: itemSlug }) : `/${sole.id}`;
    const targetUrl = sole.magicHit ? `${baseHref}${magicHash}` : baseHref;
    const det = document.getElementById('searchDetails');
    if (det) {
      det.open = false;
      det.removeAttribute('open');
    }
    document.getElementById('searchInput')?.blur();
    window._activeRouteRef = null;
    try {
      history.replaceState({}, '', targetUrl);
    } catch {}
    if (sole.magicHit && typeof renderMagicNoticeBanner === 'function') {
      renderMagicNoticeBanner(state.magicNorm || state.term, sole.magicHit, {
        endpoints: state.providers.magic.endpoint ? [state.providers.magic.endpoint] : [],
        durationMs: state.providers.magic.ms,
      });
    }
    fetchEntity(sole.id, false);
  }

  // Pagination (for mwapi results)
  if (state.providers.mwapi.active && state.providers.mwapi.status === 'done') {
    const mwCount = state.mwapiOrder.length;
    const totalHits = state.providers.mwapi.totalHits;
    const prevDisabled = state.offset <= 0 ? "disabled" : "";
    const nextDisabled = (mwCount < state.limit || (totalHits != null && state.offset + mwCount >= totalHits)) ? "disabled" : "";
    pagEl.innerHTML =
      `<button type="button" id="searchPrevBtn" ${prevDisabled}>Previous</button> ` +
      `<button type="button" id="searchNextBtn" ${nextDisabled}>Next</button>`;
    document.getElementById('searchPrevBtn')?.addEventListener('click', () => performSearch(state.term, Math.max(0, state.offset - state.limit)));
    document.getElementById('searchNextBtn')?.addEventListener('click', () => performSearch(state.term, state.offset + state.limit));

    if (mwCount > 0) {
      const start = state.offset + 1;
      const end = state.offset + mwCount;
      const ofTotal = totalHits != null ? ` of ${totalHits}` : "";
      pageInfoEl.innerHTML = `<span>Results ${start}–${end}${ofTotal}</span>`;
    } else {
      pageInfoEl.innerHTML = '';
    }
  } else if (!state.providers.mwapi.active) {
    pagEl.innerHTML = '';
    pageInfoEl.innerHTML = '';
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

function performSearch(term, cont, { forceTextSearch = false, pushHistory = true } = {}) {
  if (!term) return;
  const det = document.getElementById("searchDetails");
  const wasOpen = Boolean(det?.open);
  if (det) det.setAttribute("open", "");

  // On home/search routes, reflect the query in /?q=... so searches are bookmarkable & real browser history.
  // On entity pages, push a lightweight state once so mobile Back collapses the search dropdown without leaving the entity.
  const routeKind = window.yew?.router?.parseRoute?.(window.location.pathname, window.location.search)?.kind;
  if (routeKind === 'home' || routeKind === 'search') {
    if (pushHistory) {
      const encodedQ = encodeURIComponent(term).replace(/%3A/gi, ':').replace(/%2F/gi, '/');
      const nextUrl = `/?q=${encodedQ}`;
      const curQ = new URLSearchParams(window.location.search).get('q');
      try {
        if (curQ !== term) {
          history.pushState({ ueueSearchQuery: term }, "", nextUrl);
        } else if (window.location.pathname + window.location.search !== nextUrl) {
          history.replaceState({ ueueSearchQuery: term }, "", nextUrl);
        }
      } catch {}
    }
  } else if (!wasOpen && !history.state?.ueueSearchOpen) {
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

  const magicClass = (offset === 0 && window.yew?.classifyMagicQuery)
    ? window.yew.classifyMagicQuery(term)
    : { shouldRun: false, skipTextSearch: false, magicQuery: '', textQuery: term };
  const magicQuery = magicClass.magicQuery || term;
  const mwapiQuery = magicClass.textQuery || term;
  const runMagic = Boolean(magicClass.shouldRun && window.yew?.magic);
  const runMwapi = !(runMagic && magicClass.skipTextSearch && !forceTextSearch);

  const state = {
    seq: mySeq,
    term,
    offset,
    limit,
    allowAutoOpen: pushHistory && offset === 0,
    autoOpened: false,
    magicNorm: term,
    recordsByQid: new Map(),
    claimsData: {},
    p31Labels: {},
    magicByQid: new Map(),
    magicOrder: [],
    mwapiSet: new Set(),
    mwapiOrder: [],
    providers: {
      magic: { active: runMagic, status: runMagic ? 'loading' : 'idle', count: 0, ms: null, strategy: '', endpoint: '' },
      mwapi: { active: runMwapi, status: runMwapi ? 'loading' : 'idle', count: 0, totalHits: null },
    },
  };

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
  renderUnifiedSearchState(state);

  // Provider 1: Magic Resolver (URLs & external IDs)
  if (runMagic) {
    const ctrl = new AbortController();
    magicAbortCtrl = ctrl;
    window.yew.magic.resolve(magicQuery, { signal: ctrl.signal })
      .then(async (res) => {
        if (mySeq !== searchSeq || ctrl.signal.aborted) return;
        const hits = Array.isArray(res?.hits) ? res.hits : [];
        state.magicNorm = res?.query || term;
        for (const h of hits) {
          if (!h.qid || state.magicByQid.has(h.qid)) continue;
          state.magicByQid.set(h.qid, h);
          state.magicOrder.push(h.qid);
        }
        state.providers.magic = {
          active: true,
          status: 'done',
          count: state.magicOrder.length,
          ms: res?._meta?.durationMs ?? null,
          strategy: res?.strategy || '',
          endpoint: (res?._meta?.endpoints || [])[0] || '',
        };
        // Hydrate rich editorial metadata (year, runtime, seasons/eps, P31, covers) for top Magic QIDs
        const topMagicQids = state.magicOrder.slice(0, 12).filter(q => !state.recordsByQid.has(q));
        if (topMagicQids.length > 0) {
          try {
            const { records, claimsData, p31Labels } = await hydrateSearchItemRecords(topMagicQids);
            if (mySeq !== searchSeq || ctrl.signal.aborted) return;
            records.forEach(r => state.recordsByQid.set(r.id, r));
            Object.assign(state.claimsData, claimsData);
            Object.assign(state.p31Labels, p31Labels);
          } catch {}
        }
        renderUnifiedSearchState(state);
      })
      .catch(() => {
        if (mySeq !== searchSeq || ctrl.signal.aborted) return;
        state.providers.magic.status = 'error';
        renderUnifiedSearchState(state);
      });
  }

  // Provider 2: Wikidata MediaWiki Search API (mwapi)
  if (runMwapi) {
    const url = "https://www.wikidata.org/w/api.php?action=query&list=search&srnamespace=0" +
      "&srsearch=" + encodeURIComponent(mwapiQuery) +
      "&srlimit=" + limit +
      "&sroffset=" + offset +
      "&format=json&origin=*";

    persistentCachedJSONFetch(url)
      .then(async (data) => {
        if (mySeq !== searchSeq) return;
        const totalHits = data?.query?.searchinfo?.totalhits ?? null;
        const items = data?.query?.search || [];
        const qids = items.map(it => it.title).filter(t => /^Q\d+$/.test(t));
        state.mwapiOrder = qids;
        state.mwapiSet = new Set(qids);
        state.providers.mwapi = { active: true, status: 'done', count: qids.length, totalHits };

        const missing = qids.filter(q => !state.recordsByQid.has(q));
        if (missing.length > 0) {
          const { records, claimsData, p31Labels } = await hydrateSearchItemRecords(missing);
          if (mySeq !== searchSeq) return;
          records.forEach(r => state.recordsByQid.set(r.id, r));
          Object.assign(state.claimsData, claimsData);
          Object.assign(state.p31Labels, p31Labels);
        }
        renderUnifiedSearchState(state);
      })
      .catch(error => {
        if (mySeq !== searchSeq) return;
        state.providers.mwapi.status = 'error';
        console.error("Search error:", error);
        renderUnifiedSearchState(state);
      });
  }
}

function initSearchHandlers() {
  const form = document.getElementById('searchForm');
  const btn = document.getElementById('searchButton');
  if (!btn || btn._ueueBound) return;
  btn._ueueBound = true;

  form?.addEventListener('submit', function(e) {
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

  btn.addEventListener('click', function(e) {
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
}

if (document.getElementById('searchButton')) {
  initSearchHandlers();
} else {
  const _sObs = new MutationObserver(() => {
    if (document.getElementById('searchButton')) {
      _sObs.disconnect();
      initSearchHandlers();
    }
  });
  _sObs.observe(document.documentElement, { childList: true, subtree: true });
  document.addEventListener('DOMContentLoaded', () => { _sObs.disconnect(); initSearchHandlers(); }, { once: true });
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
