/* js/rendering.js */

/**
 * Renders the identifiers (properties) table for a Wikidata entity.
 */
async function renderIdentifiers(entity, qid) {
  const propIDs = Object.keys(entity.claims || {});
  const wikidataItemIds = new Set();
  for (const prop of propIDs) {
    for (const claim of entity.claims[prop]) {
      const rawValue = claim.mainsnak?.datavalue?.value;
      if (typeof rawValue === "object" && rawValue?.["entity-type"] === "item" && rawValue.id) {
        wikidataItemIds.add(rawValue.id);
      }
    }
  }

  // Run all 3 independent network lookups in parallel instead of a 3-stage serial waterfall
  const [propDefinitions, closureMapping, itemLabels] = await Promise.all([
    fetchPropertyDefinitions(propIDs),
    getPropertyClosure(propIDs),
    fetchWikidataItemLabels(Array.from(wikidataItemIds)),
  ]);

  // If upstream label/closure lookups failed (e.g. network hiccup or crawler robots.txt blocking w/api.php),
  // signal degraded data so caller preserves already-rendered SSR #propertiesSlot instead of clobbering it with raw IDs.
  const degraded =
    (propIDs.length > 0 && Object.keys(propDefinitions).length === 0) ||
    (wikidataItemIds.size > 0 && Object.keys(itemLabels).length === 0) ||
    (propIDs.length > 0 && Object.keys(closureMapping).length === 0);
  if (degraded && document.getElementById('propertiesSlot')?.querySelector('#propertiesContainer')) {
    return null;
  }

  const propertyRows = [];
  for (const prop of propIDs) {
    const row = { prop, values: [] };
    for (const claim of entity.claims[prop]) {
      if (claim.mainsnak && claim.mainsnak.datavalue) {
        let rawValue = claim.mainsnak.datavalue.value;
        const valueData = {};
        if (typeof rawValue === "object" && rawValue["entity-type"] === "item" && rawValue.id) {
          valueData.type = "wikidata";
          valueData.qid = rawValue.id;
          valueData.display = rawValue.id;
          valueData.hyperlink = rawValue.id;
        } else {
          valueData.type = "text";
          valueData.display = (typeof rawValue === "string") ? rawValue : await formatWikidataValue(rawValue);
          valueData.hyperlink = null;
        }
        const propDef = propDefinitions[prop];
        if (propDef?.formatterRules?.length && window.yew?.render?.resolveFormatterUrl) {
          valueData.hyperlink = window.yew.render.resolveFormatterUrl(propDef.formatterRules, valueData.display);
        } else if (propDef && propDef.formatter) {
          valueData.hyperlink = propDef.formatter.replace("$1", valueData.display);
        }
        if (valueData.type === "text" && !valueData.hyperlink && typeof rawValue === "string" &&
            rawValue.match(/^https?:\/\//)) {
          valueData.hyperlink = rawValue;
        }
        row.values.push(valueData);
      }
    }
    if (row.values.length) {
      propertyRows.push(row);
    }
  }

  // Single source of truth: delegate to pure shared site/js/yew/render.js (shared 1:1 with Edge SSR)
  if (window.yew?.render?.renderPropertySectionsHtml) {
    // Note: formatWikidataValue may return HTML for dates/links, so mark text values with isHtml: true
    propertyRows.forEach(r => r.values.forEach(v => { if (v.type !== 'wikidata') v.isHtml = true; }));
    return window.yew.render.renderPropertySectionsHtml({
      propertyRows,
      propDefinitions,
      closureMapping,
      itemLabels,
      sitelinks: entity.sitelinks || {},
      interactive: true,
    });
  }

  const grouped = { creative: [], authority: [], misc: [] };
  propertyRows.forEach(row => {
    const closure = closureMapping[row.prop] || [];
    let group = "misc";
    if (closure.includes("Q18614948")) {
      group = "authority";
    } else if (closure.includes("Q18618644")) {
      group = "creative";
    }
    grouped[group].push(row);
  });

  // Prioritize key properties at the top of Creative Work & Authority Control so the default previews are high-signal
  const CREATIVE_PRIORITY = [
    'P31', 'P136', 'P57', 'P50', 'P170', 'P58', 'P577', 'P2047',
    'P495', 'P364', 'P161', 'P179', 'P361', 'P166',
  ];
  const AUTHORITY_PRIORITY = [
    'P345', 'P4947', 'P4983', 'P12196', 'P4835', 'P6127', 'P1258',
    'P1712', 'P2969', 'P4086', 'P4087', 'P1733', 'P436', 'P434', 'P214', 'P244',
  ];
  const sortByPriority = (arr, prio) => arr.sort((a, b) => {
    const ia = prio.indexOf(a.prop);
    const ib = prio.indexOf(b.prop);
    if (ia !== -1 && ib !== -1) return ia - ib;
    if (ia !== -1) return -1;
    if (ib !== -1) return 1;
    return 0;
  });
  sortByPriority(grouped.creative, CREATIVE_PRIORITY);
  sortByPriority(grouped.authority, AUTHORITY_PRIORITY);

  let html = `<div id="propertiesContainer" class="properties-sections">
      <div class="properties-toolbar">
        <span class="section-label">Properties</span>
        <button type="button" class="btn-ghost" onclick="toggleDetails('propertiesContainer', this)">expand all</button>
      </div>`;
  function renderGroup(groupId, groupTitle, refQid, defaultOpen = false, previewLimit = 0) {
    if (!grouped[groupId] || grouped[groupId].length === 0) return "";
    const rows = grouped[groupId];
    const count = rows.length;
    const hasMore = previewLimit > 0 && count > previewLimit;
    let refLinks = refQid
      ? `<sup class="id-sup"><a href="https://www.wikidata.org/wiki/${refQid}" target="_blank" rel="noopener">${refQid}</a><span class="sqid-link">·<a href="https://sqid.toolforge.org/#/view?id=${refQid}" target="_blank" rel="noopener">sqid</a></span></sup>`
      : "";
    let sec = `<div class="prop-section prop-section-${groupId}">
        <details class="group-details${hasMore ? "" : " is-expanded"}"${defaultOpen ? " open" : ""}>
          <summary>
            <span class="summary-left">
              <span class="section-label">${groupTitle}</span>
              <span class="section-count">${count}</span>${refLinks}
            </span>
            <span class="chevron">▼</span>
          </summary>
          <table>`;
    rows.forEach((row, idx) => {
      const propDef = propDefinitions[row.prop];
      const humanName = propDef ? propDef.label : row.prop;
      const propSup = `<sup class="id-sup"><a href="https://www.wikidata.org/wiki/Property:${row.prop}" target="_blank" rel="noopener">${row.prop}</a><span class="sqid-link">·<a href="https://sqid.toolforge.org/#/view?id=${row.prop}" target="_blank" rel="noopener">sqid</a></span></sup>`;
      let cellContent = "";
      const plainParts = [];
      row.values.forEach(val => {
        if (val.type === "wikidata") {
          const itemLabel = itemLabels[val.qid] || val.qid;
          const itemSup = `<sup class="id-sup"><a href="https://www.wikidata.org/wiki/${val.qid}" target="_blank" rel="noopener">${val.qid}</a><span class="sqid-link">·<a href="https://sqid.toolforge.org/#/view?id=${val.qid}" target="_blank" rel="noopener">sqid</a></span></sup>`;
          const itemSlug = window.yew?.router?.buildEntitySlug?.(itemLabel) || '';
          const itemHref = window.yew?.router?.formatEntityPath ? window.yew.router.formatEntityPath(val.qid, { slug: itemSlug }) : `/${val.qid}`;
          cellContent += `<a href="${itemHref}">${itemLabel}</a>${itemSup}, `;
          plainParts.push(itemLabel);
        } else {
          if (val.hyperlink) {
            cellContent += `<a href="${val.hyperlink}" target="_blank" rel="noopener">${val.display}</a>, `;
          } else {
            cellContent += `${val.display}, `;
          }
          plainParts.push(String(val.display || "").replace(/<[^>]+>/g, "").trim());
        }
      });
      cellContent = cellContent.replace(/, $/, "");
      const copyVal = plainParts.filter(Boolean).join(", ")
        .replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
      const copyBtn = copyVal
        ? `<button type="button" class="prop-copy-btn" data-copy="${copyVal}" title="Copy value" aria-label="Copy value" onclick="copyPropVal(this)"><svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg></button>`
        : "";
      const extraClass = (hasMore && idx >= previewLimit) ? ' class="prop-row-extra"' : '';
      sec += `<tr${extraClass}><td><a href="https://www.wikidata.org/wiki/Property:${row.prop}" target="_blank" rel="noopener" style="color:inherit;">${humanName}</a>${propSup}</td><td><div class="prop-val-wrap"><span class="prop-val-text">${cellContent}</span>${copyBtn}</div></td></tr>`;
    });
    if (hasMore) {
      const hiddenCount = count - previewLimit;
      sec += `<tr class="show-more-row"><td colspan="2">
        <button type="button" class="show-more-btn" data-total="${count}" data-hidden="${hiddenCount}" onclick="togglePropPreview(this)">Show all ${count} properties (+${hiddenCount}) ↓</button>
      </td></tr>`;
    }
    sec += `</table></details></div>`;
    return sec;
  }
  html += renderGroup("creative", "Creative work", "Q18618644", true, 6);
  html += renderGroup("authority", "Authority control", "Q18614948", true, 5);
  html += renderGroup("misc", "Other", null, false, 0);
  html += `</div>`;
  return html;
}

let activeRenderToken = 0;

function formatAge(ms) {
  if (typeof ms !== 'number' || ms < 0) return '';
  if (ms < 60_000) return `${Math.round(ms / 1000)}s ago`;
  if (ms < 3600_000) return `${Math.round(ms / 60_000)}m ago`;
  if (ms < 86400_000) return `${Math.round(ms / 3600_000)}h ago`;
  return `${Math.round(ms / 86400_000)}d ago`;
}

/**
 * Formats subtle hierarchy provenance metadata + v1/v2 version switch.
 */
function renderHierarchyMetaBar(meta, qid) {
  if (!window.yew?.debug?.isInlineDebugEnabled?.()) return '';
  const ver = meta?.version || ((window.yew && window.yew.getConfig().versions.hierarchy) || 'v1');
  const altVer = ver === 'v2' ? 'v1' : 'v2';
  const ep = meta?.endpoints?.length ? meta.endpoints.join(',') : (ver === 'v1' ? 'wdqs' : 'yew');
  const rawSrc = meta?.source || 'live';
  const age = formatAge(meta?.ageMs);
  let src;
  if (rawSrc === 'cache-stale') src = `cached${age ? ` ${age}` : ''} · checking live…`;
  else if (rawSrc === 'edge-stale') src = `edge-cached${age ? ` ${age}` : ''} · checking live…`;
  else if (rawSrc === 'cache-stale-err') src = `cached${age ? ` ${age}` : ''} · refresh failed`;
  else if (rawSrc === 'revalidated-same') src = 'live · up to date';
  else if (rawSrc === 'revalidated-updated') src = 'live · updated!';
  else if (rawSrc === 'live' && meta?.cold) src = 'live (cold)';
  else src = rawSrc;
  const dur = typeof meta?.durationMs === 'number' ? `${meta.durationMs}ms` : '';
  const info = [ver, ep, src, dur].filter(Boolean).join(' · ');
  return `<span id="seriesMetaBar" class="small-id" style="margin-left:0.5em;font-weight:normal;">(${info}) ` +
    `<button type="button" class="small-id" onclick="window.switchHierarchyVersion('${qid}', '${altVer}')">use ${altVer}</button> ` +
    `<button type="button" class="small-id" onclick="window.reloadSeriesSlot('${qid}', true)">↻</button></span>`;
}

/**
 * Builds the series/sequencing HTML table for a resolved hierarchy object.
 */
async function buildSeriesTableHtml(entity, qid, hierarchy, { backendOverride = null } = {}) {
  const metaBar = renderHierarchyMetaBar(hierarchy._meta, qid);
  const statsByQid = {};
  const aggByQid = {};
  if (window.currentLogin?.token && (backendOverride || typeof loadBackendData === 'function')) {
    try {
      const backend = backendOverride || await loadBackendData();
      const allIds = new Set([qid]);
      const parentIds = new Set();
      for (const t of (hierarchy?.structure?.trees || [])) {
        if (t.type === 'hierarchy') {
          if (t.root) { allIds.add(t.root); parentIds.add(t.root); }
          for (const e of (t.edges || [])) {
            if (e.parentId) { allIds.add(e.parentId); parentIds.add(e.parentId); }
            if (e.childId) allIds.add(e.childId);
          }
        } else if (t.type === 'flat-collection') {
          if (t.container) { allIds.add(t.container); parentIds.add(t.container); }
          for (const m of (t.members || [])) if (m.id) allIds.add(m.id);
        }
      }
      for (const id of allIds) {
        const st = await SeriesDataAPI.getBackendStatsForQid(id, backend);
        if (st?.statsHTML) statsByQid[id] = st.statsHTML;
      }
      if (hierarchy._adjacency && typeof aggregateDescendantConsumptionStats === 'function') {
        for (const pid of parentIds) {
          const agg = await aggregateDescendantConsumptionStats(pid, new Set(), new Set(), backend, hierarchy, hierarchy._adjacency);
          if (agg?.total > 0) aggByQid[pid] = agg;
        }
      }
    } catch {}
  }
  const canLogConsumption = Boolean(
    window.currentLogin?.token &&
    !window.currentLogin?.readOnlyShare &&
    window.gitSync?.getMountedRepos?.()?.some(r => r.mode !== 'ro')
  );
  return window.yew.render.renderPartonomyHtml({
    qid,
    hierarchy,
    metaBarHtml: metaBar,
    interactive: true,
    canLogConsumption,
    statsByQid,
    aggByQid,
  });
}

async function loadSeriesSlot(entity, qid, token, opts = {}) {
  const slot = document.getElementById('seriesSlot');
  if (!slot) return;
  const ver = opts.version || ((window.yew && window.yew.getConfig().versions.hierarchy) || 'v1');
  let seriesDone = false;
  const seriesLoadTimer = setTimeout(() => {
    if (!seriesDone && token === activeRenderToken && slot && !slot.innerHTML) {
      slot.innerHTML = `<p class="small-id">Loading series/sequencing (${ver})…</p>`;
    }
  }, 150);
  window.yew?.debug?.recordSlot('hierarchy', { status: 'loading', detail: ver });
  const t0 = Date.now();

  try {
    let lastHierarchy = null;
    const hierarchy = await SeriesDataAPI.getHierarchyForEntity(qid, {
      ...opts,
      onRevalidate: async (fresh) => {
        if (token !== activeRenderToken) return;
        window.yew?.debug?.recordSlot('hierarchy', {
          status: fresh._meta?.source || 'revalidated',
          qid,
          cold: false,
          source: fresh._meta?.source,
          endpoints: fresh._meta?.endpoints?.join(','),
          durationMs: fresh._meta?.durationMs,
        });
        if (fresh._meta?.source === 'revalidated-same') {
          // Data unchanged: just update the status badge in-place (preserves open/closed <details>!)
          const bar = document.getElementById('seriesMetaBar');
          if (bar) bar.outerHTML = renderHierarchyMetaBar(fresh._meta, qid);
        } else {
          window._lastRenderedHierarchy = { qid, entity, hierarchy: fresh };
          const freshHtml = await buildSeriesTableHtml(entity, qid, fresh);
          const currentSlot = document.getElementById('seriesSlot');
          if (token === activeRenderToken && currentSlot) {
            currentSlot.innerHTML = freshHtml;
          }
        }
      },
      onRevalidateError: (err) => {
        if (token !== activeRenderToken) return;
        window.yew?.debug?.recordSlot('hierarchy', {
          status: 'revalidate-error',
          qid,
          cold: false,
          detail: err?.message || String(err),
        });
        const bar = document.getElementById('seriesMetaBar');
        if (bar && lastHierarchy) {
          bar.outerHTML = renderHierarchyMetaBar({ ...(lastHierarchy._meta || {}), source: 'cache-stale-err' }, qid);
        }
      },
    });
    seriesDone = true;
    clearTimeout(seriesLoadTimer);
    lastHierarchy = hierarchy;
    if (token !== activeRenderToken) return;
    window._lastRenderedHierarchy = { qid, entity, hierarchy };
    const html = await buildSeriesTableHtml(entity, qid, hierarchy);
    if (token !== activeRenderToken) return;
    const currentSlot = document.getElementById('seriesSlot') || slot;
    currentSlot.innerHTML = html;
    currentSlot.setAttribute('data-js-ready', '1');
    attachPartonomyLogHandlers(currentSlot);
    updateEntityRefsBar(entity, qid, hierarchy);
  window.yew?.debug?.recordSlot?.('hierarchy', {
    status: 'ok',
    qid,
    cold: Boolean(hierarchy._meta?.cold),
    source: hierarchy._meta?.source || ver,
    endpoints: hierarchy._meta?.endpoints?.join(','),
    durationMs: Date.now() - t0,
  });
  } catch (err) {
    seriesDone = true;
    clearTimeout(seriesLoadTimer);
    console.error("Series/hierarchy load failed:", err);
    if (token !== activeRenderToken) return;
    window.yew?.debug?.recordSlot('hierarchy', { status: 'error', durationMs: Date.now() - t0, detail: err.message || String(err) });
    // Preserve already-rendered SSR partonomy if client hierarchy fetch fails (e.g. offline / robots.txt)
    const currentSlot = document.getElementById('seriesSlot') || slot;
    if (currentSlot.querySelector('#seriesContainer')) return;
    const altVer = ver === 'v2' ? 'v1' : 'v2';
    currentSlot.innerHTML = `<p>Series/sequencing failed (${ver}): <span class="small-id">${err.message || err}</span> ` +
      `<button type="button" onclick="window.reloadSeriesSlot('${qid}', true)">Retry</button> ` +
      `<button type="button" onclick="window.switchHierarchyVersion('${qid}', '${altVer}')">Try ${altVer}</button></p>`;
  }
}

function attachPartonomyLogHandlers(slot) {
  if (!slot || slot.dataset.partLogWired === '1') return;
  slot.dataset.partLogWired = '1';
  slot.addEventListener('click', async (ev) => {
    const btn = ev.target?.closest?.('.part-log-btn');
    if (!btn) return;
    ev.preventDefault();
    ev.stopPropagation();
    if (btn.disabled) return;
    const targetQid = btn.getAttribute('data-part-log-qid') || '';
    const targetLabel = btn.getAttribute('data-part-log-label') || targetQid;
    if (!targetQid || typeof addNewConsumption !== 'function') return;
    btn.disabled = true;
    btn.textContent = '…';
    try {
      await addNewConsumption(targetQid, '', null, { title: targetLabel, description: '' });
    } catch (err) {
      console.error('Quick consumption log from partonomy failed:', err);
      btn.disabled = false;
      btn.textContent = '+';
    }
  });
}

async function refreshSeriesTrackingBadges(qid) {
  const ctx = window._lastRenderedHierarchy;
  if (!ctx || ctx.qid !== qid || !ctx.hierarchy) return;
  const slot = document.getElementById('seriesSlot');
  if (!slot) return;
  // Snapshot open/closed state of <details> nodes so updating consumption badges never collapses user-opened branches
  const detailsKey = (el, idx) => {
    const a = el.querySelector(':scope > summary a[href]');
    return a ? a.getAttribute('href') : `#${idx}`;
  };
  const openState = new Map();
  slot.querySelectorAll('details').forEach((d, idx) => {
    openState.set(detailsKey(d, idx), d.open);
  });
  const hasInMemBackend = Boolean(window.backendData?.media && Object.keys(window.backendData.media).length > 0);
  const freshHtml = await buildSeriesTableHtml(ctx.entity, qid, ctx.hierarchy, {
    backendOverride: hasInMemBackend ? window.backendData : null,
  });
  if ((window.currentEntity?.id || window._pendingEntityQid) !== qid) return;
  slot.innerHTML = freshHtml;
  slot.setAttribute('data-js-ready', '1');
  attachPartonomyLogHandlers(slot);
  slot.querySelectorAll('details').forEach((d, idx) => {
    const k = detailsKey(d, idx);
    if (openState.has(k)) d.open = openState.get(k);
  });
}
window.refreshSeriesTrackingBadges = refreshSeriesTrackingBadges;

async function updateEntityRefsBar(entity, qid, hierarchy) {
  const bar = document.getElementById('entityRefsBar');
  if (!bar || !window.yew?.router?.computePartonomyRefs) return;
  const esc = (s) => String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const label = (entity?.labels?.en?.value || entity?.labels?.mul?.value || qid);
  const year = window.yew.router.extractEntityYear(entity);
  const canonSlug = window.yew.router.buildEntitySlug(label, year);
  const canonPath = window.yew.router.formatEntityPath(qid, { slug: canonSlug });
  const currentPath = decodeURIComponent(window.location.pathname || '') || canonPath;

  let disambigMap = hierarchy?.structure?.disambig ? { ...hierarchy.structure.disambig } : null;
  const colliding = window.yew.router.findCollidingSiblingQids?.(hierarchy) || [];
  const ancQids = (hierarchy?.ancestry || []).map(a => a?.id).filter(Boolean);
  const missingDisambig = Array.from(new Set([...colliding, ...ancQids])).filter(id => !disambigMap?.[id]);
  if (missingDisambig.length > 0) {
    const fetched = await window.yew.router.fetchDisambigMap(missingDisambig);
    disambigMap = { ...(disambigMap || {}), ...fetched };
  }
  disambigMap = disambigMap || {};
  const partRefs = window.yew.router.computePartonomyRefs(hierarchy, qid, disambigMap);
  const isActivePart = (r) => Boolean(
    window._activeRouteRef &&
    window._activeRouteRef.rootQid === r.rootQid &&
    window._activeRouteRef.ordinals.join('/').toLowerCase() === r.ordinals.join('/').toLowerCase()
  ) || currentPath.toLowerCase() === r.path.toLowerCase();

  // Unified list strictly ordered most-specific -> least-specific: canonical (depth 0), then partRefs (depth 1, 2, ...)
  const allRefs = [
    { path: canonPath, title: 'Canonical QID permalink', depth: 0, isPart: false, active: !partRefs.some(isActivePart) },
    ...partRefs.map(r => ({
      path: r.path,
      title: `Partonomy ref under ${r.rootLabel}`,
      depth: r.ordinals.length,
      isPart: true,
      ref: r,
      active: isActivePart(r),
    })),
  ];

  // Single source of truth: shared pure renderRefsBarInnerHtml (used by both Edge SSR and browser)
  if (window.yew?.render?.renderRefsBarInnerHtml) {
    bar.innerHTML = window.yew.render.renderRefsBarInnerHtml({
      allRefs,
      origin: window.location.origin,
      interactive: true,
    });
    const hasOthers = allRefs.length > 1;
    bar.classList.remove('refs-open');
    bar.style.cursor = hasOthers ? 'pointer' : '';
    bar.onclick = hasOthers
      ? (e) => {
          if (e.target.closest('a, .ref-copy-btn')) return;
          bar.classList.toggle('refs-open');
        }
      : null;
    return;
  }

  const renderRefGroup = (item, withAt = false) =>
    `<span class="ref-group">${withAt ? '<span class="ref-at">@</span> ' : ''}<a class="ref-pill${item.active ? ' active' : ''}" href="${esc(item.path)}" title="${esc(item.title)}">${esc(item.path)}</a><button type="button" class="ref-copy-btn" onclick="event.preventDefault();event.stopPropagation();window.copyPropVal(this, '${esc(window.location.origin + item.path)}')" title="Copy URL" aria-label="Copy URL">⎘</button></span>`;

  const activeItem = allRefs.find(x => x.active) || allRefs[0];
  const others = allRefs.filter(x => !x.active);

  if (others.length === 0) {
    bar.innerHTML = renderRefGroup(activeItem, true);
    return;
  }

  // 1+ other refs (2+ total): always 1-line collapsed summary '▸ @ /<active> ⎘' and full most->least specific list with '▾ @' on row 1
  const collapsedHtml = `<div class="refs-inline-single"><button type="button" class="refs-chevron-btn" data-refs-toggle title="Show all ${allRefs.length} refs" aria-label="Expand refs">▸</button>${renderRefGroup(activeItem, true)}</div>`;

  const expandedHtml = allRefs.map((item, idx) =>
    `<div class="refs-expanded-row">${idx === 0 ? `<button type="button" class="refs-chevron-btn" data-refs-toggle title="Collapse refs" aria-label="Collapse refs">▾</button>` : ''}${renderRefGroup(item, idx === 0)}</div>`
  ).join('');

  bar.innerHTML = `<div class="refs-view-collapsed">${collapsedHtml}</div><div class="refs-view-expanded">${expandedHtml}</div>`;
  bar.classList.remove('refs-open');
  bar.style.cursor = 'pointer';
  bar.onclick = (e) => {
    if (e.target.closest('a, .ref-copy-btn')) return;
    bar.classList.toggle('refs-open');
  };
}

window.reloadSeriesSlot = function(qid, forceRefresh = false) {
  if (!window.currentEntity) return;
  if (forceRefresh) SeriesDataAPI.clearHierarchyCache(qid);
  loadSeriesSlot(window.currentEntity, qid, activeRenderToken, { forceRefresh });
};

window.switchHierarchyVersion = function(qid, version) {
  if (window.yew && window.yew.setVersionOverride) {
    window.yew.setVersionOverride('hierarchy', version);
  }
  SeriesDataAPI.clearHierarchyCache(qid);
  if (window.currentEntity) {
    loadSeriesSlot(window.currentEntity, qid, activeRenderToken, { version, forceRefresh: true });
  }
};

function dedupeSsrSlots(ssrContent) {
  if (!ssrContent) return;
  for (const nid of ['propertiesSlot', 'seriesSlot']) {
    const matches = Array.from(ssrContent.querySelectorAll(`#${nid}`));
    if (matches.length <= 1) continue;
    // Prefer a JS-ready slot, else an SSR-populated slot, else the last non-placeholder slot
    const winner = matches.find(el => el.getAttribute('data-js-ready') === '1')
      || matches.find(el => !el.querySelector('[data-loading-placeholder="1"]') && el.innerHTML.trim())
      || matches[matches.length - 1];
    for (const el of matches) {
      if (el !== winner) el.remove();
    }
  }
}

function ensureStreamRaceObserver(ssrContent) {
  if (!ssrContent || ssrContent._streamRaceObserver) return;
  if (document.readyState !== 'loading') {
    dedupeSsrSlots(ssrContent);
    return;
  }
  const obs = new MutationObserver((mutations) => {
    for (const m of mutations) {
      for (const node of m.addedNodes) {
        if (!node || node.nodeType !== 1) continue;
        const nid = node.id;
        if (nid !== 'propertiesSlot' && nid !== 'seriesSlot') continue;
        const matches = ssrContent.querySelectorAll(`#${nid}`);
        if (matches.length <= 1) continue;
        const first = matches[0];
        if (first.getAttribute('data-js-ready') === '1') {
          node.remove();
        } else {
          first.replaceWith(node);
        }
      }
    }
  });
  obs.observe(ssrContent, { childList: true });
  ssrContent._streamRaceObserver = obs;
  document.addEventListener('DOMContentLoaded', () => {
    obs.disconnect();
    ssrContent._streamRaceObserver = null;
    dedupeSsrSlots(ssrContent);
  }, { once: true });
}

/**
 * Mounts local Tracking panel + subtle loading placeholders immediately from QID
 * BEFORE Special:EntityData returns from Wikidata (cuts Tracking paint by ~400-600ms
 * and ensures cold streamed pages never look blank under the Hero!).
 */
async function mountEarlyEntityShell(qid) {
  try {
    window._pendingEntityQid = qid;
    const infoDisplay = document.getElementById('infoDisplay');
    if (!infoDisplay) return;
    window.__ueueMark?.('earlyShell', document.readyState);

    // Attach stream-race observer BEFORE creating placeholders so incoming SSR Flush 2/3
    // cleanly replaces placeholders instead of leaving duplicate "Loading..." lines above SSR content!
    const ssrContent = infoDisplay.querySelector('.ssr-content[data-ssr="1"]');
    if (ssrContent) ensureStreamRaceObserver(ssrContent);

    // Immediately show subtle loading placeholders BEFORE awaiting LightningFS so the area under the Hero is never blank!
    const container = ssrContent || infoDisplay;
    let propsSlot = document.getElementById('propertiesSlot');
    if (!propsSlot) {
      propsSlot = document.createElement('div');
      propsSlot.id = 'propertiesSlot';
      container.appendChild(propsSlot);
    }
    if (!propsSlot.querySelector('#propertiesContainer') && !propsSlot.innerHTML.trim()) {
      propsSlot.innerHTML = `<p class="small-id" data-loading-placeholder="1">Loading properties…</p>`;
    }

    let seriesSlot = document.getElementById('seriesSlot');
    if (!seriesSlot) {
      seriesSlot = document.createElement('div');
      seriesSlot.id = 'seriesSlot';
      container.appendChild(seriesSlot);
    }
    if (!seriesSlot.querySelector('#seriesContainer') && !seriesSlot.innerHTML.trim()) {
      seriesSlot.innerHTML = `<p class="small-id" data-loading-placeholder="1">Loading series/sequencing…</p>`;
    }

    // Paint initial Tracking status ("Loading tracking data…" if signed in) BEFORE awaiting IndexedDB/LightningFS
    if (!window.currentLogin?.token && !window._backendLoadState) {
      window._backendLoadState = 'loading';
    }
    const initialBackendHtml = typeof renderBackendDetails === 'function' ? renderBackendDetails(qid) : '';
    if (initialBackendHtml) {
      let earlyBackendEl = document.getElementById('backendDetailsContainer');
      if (!earlyBackendEl) {
        earlyBackendEl = document.createElement('div');
        earlyBackendEl.id = 'backendDetailsContainer';
        infoDisplay.prepend(earlyBackendEl);
      }
      if (!earlyBackendEl.innerHTML.trim()) {
        earlyBackendEl.innerHTML = initialBackendHtml;
      }
    }

    if (typeof loadEntityTrackingSlice === 'function') {
      await loadEntityTrackingSlice(qid);
    } else {
      await loadBackendData();
    }
    // If renderEntity already ran while we awaited loadBackendData, don't overwrite it
    if (window.currentEntity?.id === qid && document.getElementById('backendDetailsContainer')?.querySelector('#backendDetails .quick-log-bar')) return;

    const backendSection = renderBackendDetails(qid);
    let backendEl = document.getElementById('backendDetailsContainer');
    if (!backendEl) {
      backendEl = document.createElement('div');
      backendEl.id = 'backendDetailsContainer';
      infoDisplay.prepend(backendEl);
    }
    backendEl.innerHTML = backendSection;
    window.backendModule?.attachAddEntryHandlers?.(qid);
    window.__ueueMark?.('earlyTrack', document.readyState);
  } catch (err) {
    console.error('mountEarlyEntityShell failed:', err);
    window._backendLoadState = 'error';
    window._lastBackendLoadError = err?.message || String(err);
    const infoDisplay = document.getElementById('infoDisplay');
    if (infoDisplay && typeof renderBackendDetails === 'function') {
      let backendEl = document.getElementById('backendDetailsContainer');
      if (!backendEl) {
        backendEl = document.createElement('div');
        backendEl.id = 'backendDetailsContainer';
        infoDisplay.prepend(backendEl);
      }
      backendEl.innerHTML = renderBackendDetails(qid);
    }
  }
}

/**
 * Renders the full entity view with non-blocking independent slots.
 * Header + local user tracking paint immediately; properties and series/hierarchy load asynchronously.
 */
async function renderEntity(entity, qid, updateHistory = true) {
  window.__ueueMark?.('render', document.readyState);
  const token = ++activeRenderToken;

  const key = "http://www.wikidata.org/entity/" + qid;
  const pick = window.yew?.pickLabel || ((obj, fb) => obj?.en?.value || obj?.mul?.value || fb);
  const label = pick(entity.labels, qid);
  const description = pick(entity.descriptions, "");

  window.currentEntity = entity;
  window._pendingEntityQid = qid;
  // Paint whatever local tracking data is already in memory (or a visible "Loading tracking data…" status
  // when signed in) immediately (0ms, non-blocking); refresh from LightningFS in the background and
  // surface any storage/auth errors visibly right inside #backendDetailsContainer!
  if (!window.currentLogin?.token && !window._backendLoadState) {
    window._backendLoadState = 'loading';
  }
  const backendSection = typeof renderBackendDetails === 'function' ? renderBackendDetails(qid) : '';
  const loadTracking = typeof loadEntityTrackingSlice === 'function'
    ? () => loadEntityTrackingSlice(qid)
    : () => loadBackendData();
  loadTracking()
    .then((res) => {
      if (token !== activeRenderToken) return;
      const el = document.getElementById('backendDetailsContainer');
      if (el && typeof renderBackendDetails === 'function') {
        el.innerHTML = renderBackendDetails(qid);
        window.backendModule?.attachAddEntryHandlers?.(qid);
      }
      const existingTitle = res?.record?.meta?.title || res?.media?.[key]?.meta?.title;
      if (window.currentLogin?.token && !existingTitle) {
        if (typeof recordViewedEntity === "function") {
          recordViewedEntity(qid, label, description).catch(err => {
            console.warn("Background view sync failed:", err);
          });
        }
      }
    })
    .catch(err => {
      console.error("Background loadBackendData failed:", err);
      window._backendLoadState = 'error';
      window._lastBackendLoadError = err?.message || String(err);
      if (token !== activeRenderToken) return;
      const el = document.getElementById('backendDetailsContainer');
      if (el && typeof renderBackendDetails === 'function') {
        el.innerHTML = renderBackendDetails(qid);
      }
    });

  const aliasList = [];
  const rawAliases = entity.aliases?.en || entity.aliases?.mul || [];
  for (const a of rawAliases) {
    if (a?.value && a.value.toLowerCase() !== label.toLowerCase() && !aliasList.includes(a.value)) {
      aliasList.push(a.value);
      if (aliasList.length >= 6) break;
    }
  }
  const escHtml = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

  const entityYear = window.yew?.router?.extractEntityYear?.(entity) || '';
  const canonicalSlug = window.yew?.router?.buildEntitySlug?.(label, entityYear) || '';
  const canonicalPath = window.yew?.router?.formatEntityPath
    ? window.yew.router.formatEntityPath(qid, { slug: canonicalSlug })
    : `/${canonicalSlug ? canonicalSlug + '.' : ''}${qid}`;

  // Update <link rel="canonical"> for crawlers/SEO
  try {
    let canonLink = document.querySelector('link[rel="canonical"]');
    if (!canonLink) {
      canonLink = document.createElement('link');
      canonLink.rel = 'canonical';
      document.head.appendChild(canonLink);
    }
    canonLink.href = `${window.location.origin}${canonicalPath}`;
  } catch {}

  // Git-ref preservation: keep active partonomy ref in URL bar, otherwise normalize flat/legacy URL to canonical /<slug>.Q<id>
  const keepParams = new URLSearchParams(window.location.search);
  keepParams.delete('id');
  const extraQs = keepParams.toString();
  const targetUrl = canonicalPath + (extraQs ? '?' + extraQs : '') + window.location.hash;
  if (updateHistory) {
    window._activeRouteRef = null;
    window.history.pushState({}, '', targetUrl);
  } else if (!window._activeRouteRef && (window.location.pathname + window.location.search) !== (canonicalPath + (extraQs ? '?' + extraQs : ''))) {
    window.history.replaceState({}, '', targetUrl);
  }

  const isCanonicalActive = !window._activeRouteRef;

  const dateBadge = window.yew?.router?.extractEntityDateBadge?.(entity) || null;
  let headerHtml = window.yew?.render?.renderEntityHeroHtml
    ? window.yew.render.renderEntityHeroHtml({
        qid,
        label,
        description,
        aliases: aliasList,
        dateBadge,
        canonicalPath,
        cover: null,
        isSsr: false,
      })
    : `<div id="entityHero" class="entity-hero">
    <div id="entityHeroBg" class="entity-hero-bg"></div>
    <div class="entity-hero-inner">
      <div id="coverArtSlot" class="entity-hero-poster-slot">
        <div class="poster-placeholder">…</div>
      </div>
      <div class="entity-hero-text">
        <span class="qid-badge">
          <a href="https://www.wikidata.org/wiki/${qid}" target="_blank" rel="noopener">${qid}</a>
          <span>·</span>
          <a class="qid-ext" href="https://www.wikidata.org/wiki/${qid}" target="_blank" rel="noopener">wikidata</a>
          <span class="sqid-link"><span>·</span> <a class="qid-ext" href="https://sqid.toolforge.org/#/view?id=${qid}" target="_blank" rel="noopener">sqid</a></span>
        </span>
        <h1><a href="${escHtml(canonicalPath)}">${escHtml(label)}</a></h1>
        ${description ? `<p class="entity-hero-desc">${escHtml(description)}</p>` : ''}
        ${aliasList.length ? `<p class="entity-hero-aliases">also known as: ${aliasList.map(escHtml).join(', ')}</p>` : ''}
      </div>
    </div>
  </div>`;

  const initialRefPath = window._activeRouteRef
    ? (decodeURIComponent(window.location.pathname || '') || canonicalPath)
    : canonicalPath;
  const refsBarHtml = `<div id="entityRefsBar" class="entity-refs-bar">
    <span class="ref-group"><span class="ref-at">@</span> <a class="ref-pill" href="${escHtml(initialRefPath)}" title="Current ref">${escHtml(initialRefPath)}</a><button type="button" class="ref-copy-btn" onclick="event.preventDefault();event.stopPropagation();window.copyPropVal(this, '${escHtml(window.location.origin + initialRefPath)}')" title="Copy URL" aria-label="Copy URL">⎘</button></span>
  </div>`;

  var pageTitle = (description ? `${label} - ${description}` : label) + " - ueue🫵";
  pageTitle = pageTitle.normalize('NFKD')                   // Decompose accented letters
                       .replace(/[\u0300-\u036f]/g, '');    // Remove diacritics
  document.title = pageTitle;

  document.getElementById("searchDetails").removeAttribute("open");

  // Paint full-bleed hero at y=0 (in #heroSlot if present) + user tracking immediately!
  // If Edge SSR already rendered this page (or is mid-stream!), preserve its #heroSlot poster and #propertiesSlot/#seriesSlot
  // in-place until async client slots finish so page height never collapses (fixes Back-button scroll jumps & flicker!).
  const heroSlot = document.getElementById('heroSlot');
  const infoDisplay = document.getElementById('infoDisplay');
  const ssrHero = heroSlot?.querySelector('#entityHero[data-ssr="1"]');
  const ssrContent = infoDisplay?.querySelector('.ssr-content[data-ssr="1"]');
  const ssrHeroQid = (ssrHero?.getAttribute('data-qid') || ssrHero?.querySelector('.qid-badge a')?.textContent || '').trim().toUpperCase();
  const isHydratingSameSsr = Boolean(ssrHero && ssrContent && !updateHistory && ssrHeroQid === String(qid || '').toUpperCase());

  if (heroSlot) {
    if (!isHydratingSameSsr) {
      heroSlot.innerHTML = headerHtml + refsBarHtml;
    } else {
      ssrHero.removeAttribute('data-ssr');
      // If an older KV-cached SSR hero lacked .hero-year, hydrate it cleanly in place
      if (dateBadge?.text && !ssrHero.querySelector('.hero-year')) {
        const h1 = ssrHero.querySelector('.entity-hero-text h1');
        if (h1) {
          const sp = document.createElement('span');
          sp.className = 'hero-year';
          if (dateBadge.title) sp.title = dateBadge.title;
          sp.textContent = dateBadge.text;
          h1.appendChild(sp);
        }
      }
    }
    document.body.classList.add('has-entity');
    if (isHydratingSameSsr && ssrContent) {
      // Mount Tracking panel at the top of #infoDisplay WITHOUT wiping .ssr-content!
      // Keeping .ssr-content intact lets a still-open SSR HTTP stream (Flush 2/3) race cleanly against JS/IndexedDB.
      let backendEl = document.getElementById('backendDetailsContainer');
      if (!backendEl) {
        backendEl = document.createElement('div');
        backendEl.id = 'backendDetailsContainer';
        infoDisplay.prepend(backendEl);
      }
      backendEl.innerHTML = backendSection;

      if (!infoDisplay.querySelector('#propertiesSlot')) {
        const p = document.createElement('div');
        p.id = 'propertiesSlot';
        ssrContent.appendChild(p);
      }
      if (!infoDisplay.querySelector('#seriesSlot')) {
        const s = document.createElement('div');
        s.id = 'seriesSlot';
        ssrContent.appendChild(s);
      }

      // Ensure stream-race observer & clean up any duplicate SSR/placeholder slots
      ensureStreamRaceObserver(ssrContent);
      dedupeSsrSlots(ssrContent);
      // Restore exact saved scrollY on Back/Forward navigation after Tracking panel mounts
      try {
        const navType = performance.getEntriesByType?.('navigation')?.[0]?.type;
        const scrollKey = `ueue.scroll:${window.location.pathname}${window.location.search}`;
        const savedY = sessionStorage.getItem(scrollKey);
        if (savedY !== null && navType === 'back_forward') {
          sessionStorage.removeItem(scrollKey);
          const y = Number(savedY);
          if (!isNaN(y) && y > 0) {
            requestAnimationFrame(() => window.scrollTo(0, y));
          }
        }
      } catch {}
    } else if (infoDisplay) {
      infoDisplay.innerHTML =
        `<div id="backendDetailsContainer">${backendSection}</div>` +
        `<div id="propertiesSlot"></div>` +
        `<div id="seriesSlot"></div>`;
    }
  } else if (infoDisplay) {
    infoDisplay.innerHTML =
      headerHtml +
      refsBarHtml +
      `<div id="backendDetailsContainer">${backendSection}</div>` +
      `<div id="propertiesSlot"></div>` +
      `<div id="seriesSlot"></div>`;
  }
  window.backendModule.attachAddEntryHandlers(qid);

  // Independent Slot 0: Cover art (optional TVDB v4 -> enwiki pageimages -> other wiki -> Commons P18/P154)
  if (window.yew?.coverArt) {
    const artT0 = Date.now();
    const preloadImg = (url) => {
      if (!url) return Promise.resolve();
      return new Promise((resolve) => {
        const img = new Image();
        const done = () => resolve();
        const timer = setTimeout(done, 4000);
        img.onload = () => {
          clearTimeout(timer);
          if (typeof img.decode === 'function') img.decode().then(done, done);
          else done();
        };
        img.onerror = () => { clearTimeout(timer); done(); };
        img.src = url;
      });
    };
    window.yew.coverArt.resolveCover(entity)
      .then(async cover => {
        if (token !== activeRenderToken) return;
        const hero = document.getElementById('entityHero');
        const bg = document.getElementById('entityHeroBg');
        const slot = document.getElementById('coverArtSlot');
        if (!hero || !bg || !slot) return;
        const existingImg = slot.querySelector('img.entity-hero-poster');
        if (!cover?.thumbUrl && !cover?.backgroundUrl) {
          // Never clobber an already-rendered SSR poster with "no art" when client art lookup is blocked/empty
          if (!existingImg) {
            slot.innerHTML = `<div class="poster-placeholder">no art</div>`;
          }
          window.yew?.debug?.recordSlot('coverArt', { status: 'empty', qid, durationMs: Date.now() - artT0 });
          return;
        }
        // If Edge SSR already rendered a poster, only replace it for a higher-priority private client source (tvdb-movie / tvdb-series).
        // Prevents blocked Wikipedia w/api.php on crawlers from downgrading an upload.wikimedia.org poster to Special:FilePath.
        if (isHydratingSameSsr && existingImg && !String(cover.source || '').startsWith('tvdb')) {
          window.yew?.debug?.recordSlot('coverArt', { status: 'ssr-kept', qid, source: cover.source, durationMs: Date.now() - artT0 });
          return;
        }
        const bgUrl = cover.backgroundUrl || cover.thumbUrl;
        // Already upgraded synchronously pre-paint from localStorage mirror? Skip redundant preload/swap!
        if (existingImg && cover.thumbUrl && existingImg.src === cover.thumbUrl && bgUrl && bg.style.backgroundImage.includes(bgUrl)) {
          window.yew?.debug?.recordSlot('coverArt', { status: 'prepaint-hit', qid, source: cover.source, durationMs: Date.now() - artT0 });
          return;
        }
        // When upgrading an already-painted SSR poster, preload & decode the new artwork in memory first
        // and crossfade smoothly over the existing poster & backdrop (zero blank flash, zero harsh cut!).
        if (existingImg) {
          await Promise.all([
            preloadImg(cover.thumbUrl),
            bgUrl && bgUrl !== cover.thumbUrl ? preloadImg(bgUrl) : Promise.resolve(),
          ]);
          if (token !== activeRenderToken) return;

          const posterWrap = existingImg.closest('.entity-hero-poster-wrap');
          const bgOverlay = bgUrl ? document.createElement('div') : null;
          if (bgOverlay) {
            bgOverlay.className = 'entity-hero-bg';
            bgOverlay.style.backgroundImage = `url("${bgUrl.replace(/"/g, '\\"')}")`;
            if (cover.backgroundUrl) {
              bgOverlay.style.inset = '0';
              bgOverlay.style.filter = 'brightness(0.35) saturate(0.7)';
            }
            bgOverlay.style.opacity = '0';
            bgOverlay.style.transition = 'opacity 0.24s ease';
            bg.insertAdjacentElement('afterend', bgOverlay);
          }
          const imgOverlay = (posterWrap && cover.thumbUrl) ? document.createElement('img') : null;
          if (imgOverlay) {
            posterWrap.style.position = 'relative';
            imgOverlay.src = cover.thumbUrl;
            imgOverlay.alt = '';
            imgOverlay.setAttribute('aria-hidden', 'true');
            imgOverlay.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;object-fit:cover;opacity:0;transition:opacity 0.24s ease;pointer-events:none;';
            posterWrap.appendChild(imgOverlay);
          }

          await new Promise(resolve => {
            requestAnimationFrame(() => {
              requestAnimationFrame(() => {
                if (bgOverlay) bgOverlay.style.opacity = '1';
                if (imgOverlay) imgOverlay.style.opacity = '1';
                setTimeout(resolve, 260);
              });
            });
          });
          if (token !== activeRenderToken) {
            bgOverlay?.remove();
            imgOverlay?.remove();
            return;
          }

          bg.style.backgroundImage = `url("${bgUrl.replace(/"/g, '\\"')}")`;
          hero.classList.add('has-cover');
          if (!cover.backgroundUrl) hero.classList.add('poster-only-bg');
          else hero.classList.remove('poster-only-bg');
          if (cover.thumbUrl) {
            existingImg.src = cover.thumbUrl;
            const existingLink = existingImg.closest('a');
            if (existingLink) {
              existingLink.href = cover.fullUrl || cover.thumbUrl;
              existingLink.title = `Cover art (${cover.source || 'cover'})`;
            }
          }
          requestAnimationFrame(() => {
            bgOverlay?.remove();
            imgOverlay?.remove();
          });
        } else {
          bg.style.backgroundImage = `url("${bgUrl.replace(/"/g, '\\"')}")`;
          hero.classList.add('has-cover');
          if (!cover.backgroundUrl) hero.classList.add('poster-only-bg');
          else hero.classList.remove('poster-only-bg');
          slot.innerHTML = cover.thumbUrl
            ? window.yew.render.renderCoverArtSlotHtml(cover, label, qid)
            : `<div class="poster-placeholder">no poster</div>`;
        }
        hero.querySelector('.hero-art-source')?.remove();
        const badgeHtml = window.yew?.render?.renderArtBadgeHtml?.(cover) || '';
        if (badgeHtml) {
          hero.insertAdjacentHTML('beforeend', badgeHtml);
        }
        window.yew?.debug?.recordSlot('coverArt', {
          status: 'ok',
          qid,
          source: cover.source,
          durationMs: Date.now() - artT0,
        });
      })
      .catch(err => {
        console.warn("Cover art fetch failed:", err);
        const slot = document.getElementById('coverArtSlot');
        if (token === activeRenderToken && slot && !slot.querySelector('img.entity-hero-poster')) {
          slot.innerHTML = `<div class="poster-placeholder">no art</div>`;
        }
      });
  }

  // Independent Slot A: entity properties table
  const propsT0 = Date.now();
  window.yew?.debug?.recordSlot('properties', { status: 'loading' });
  let propsDone = false;
  const propsLoadTimer = setTimeout(() => {
    const slot = document.getElementById('propertiesSlot');
    if (!propsDone && token === activeRenderToken && slot && !slot.innerHTML) {
      slot.innerHTML = `<p class="small-id">Loading properties…</p>`;
    }
  }, 150);
  renderIdentifiers(entity, qid)
    .then(propertiesHtml => {
      propsDone = true;
      clearTimeout(propsLoadTimer);
      const slot = document.getElementById('propertiesSlot');
      if (token === activeRenderToken && slot) {
        if (propertiesHtml === null) {
          window.yew?.debug?.recordSlot('properties', { status: 'ssr-kept', durationMs: Date.now() - propsT0 });
          return;
        }
        slot.innerHTML = propertiesHtml;
        slot.setAttribute('data-js-ready', '1');
        window.yew?.debug?.recordSlot('properties', { status: 'ok', durationMs: Date.now() - propsT0 });
      }
    })
    .catch(err => {
      propsDone = true;
      clearTimeout(propsLoadTimer);
      console.error("Error rendering properties:", err);
      const slot = document.getElementById('propertiesSlot');
      if (token === activeRenderToken && slot) {
        if (!slot.querySelector('#propertiesContainer')) {
          slot.innerHTML = `<p>Error loading properties: <span class="small-id">${err.message || err}</span></p>`;
        }
        window.yew?.debug?.recordSlot('properties', { status: 'error', durationMs: Date.now() - propsT0, detail: err.message || String(err) });
      }
    });

  // Independent Slot B: series/sequencing hierarchy (v2 QLever failover or v1 WDQS)
  loadSeriesSlot(entity, qid, token);
}

/**
 * Fetches an entity from Wikidata and renders it.
 */
function fetchEntity(qid, updateHistory = true) {
  if (!updateHistory) {
    mountEarlyEntityShell(qid);
  }
  const url = "https://www.wikidata.org/wiki/Special:EntityData/" + qid + ".json";
  const t0 = Date.now();
  window.yew?.debug?.recordSlot('entityData', { status: 'loading', detail: qid });
  // Only show a loading message if fetch takes >150ms (prevents ugly flash on cached ~10ms loads)
  let done = false;
  const loadTimer = setTimeout(() => {
    const infoEl = document.getElementById('infoDisplay');
    if (!done && infoEl && !infoEl.querySelector('[data-ssr="1"]')) {
      infoEl.innerHTML =
        `<p class="small-id" style="max-width:1100px;margin:0 auto;padding:0 var(--page-gutter);">Loading…</p>`;
    }
  }, 150);
  persistentCachedJSONFetch(url)
    .then(data => {
      done = true;
      clearTimeout(loadTimer);
      window.yew?.debug?.recordSlot('entityData', { status: 'ok', durationMs: Date.now() - t0, detail: qid });
      const keys = Object.keys(data.entities);
      if (keys.length === 0) {
        document.getElementById('infoDisplay').innerHTML = "<p>No entity found.</p>";
        return;
      }
      const actualQid = keys[0];
      const entity = data.entities[actualQid];
      if (!entity) {
        document.getElementById('infoDisplay').innerHTML = "<p>No entity found.</p>";
        return;
      }
      document.getElementById("searchDetails").removeAttribute("open");
      renderEntity(entity, actualQid, updateHistory);
    })
    .catch(error => {
      done = true;
      clearTimeout(loadTimer);
      console.error("Error in fetchEntity:", error);
      const infoEl = document.getElementById('infoDisplay');
      if (infoEl && !infoEl.querySelector('[data-ssr="1"]')) {
        infoEl.innerHTML = "<p>Error fetching entity data.</p>";
      }
    });
}

function togglePropPreview(btn) {
  const details = btn.closest('details.group-details');
  if (!details) return;
  const expanded = details.classList.toggle('is-expanded');
  const total = btn.getAttribute('data-total');
  const hidden = btn.getAttribute('data-hidden');
  btn.textContent = expanded ? 'Show fewer ↑' : `Show all ${total} properties (+${hidden}) ↓`;
}

/**
 * Toggles (expands/collapses) all <details> elements within the container.
 */
function toggleDetails(containerId, btn) {
  const container = document.getElementById(containerId);
  if (!container) return;
  const detailsElements = container.querySelectorAll("details");
  const shouldOpen = btn.textContent.trim().toLowerCase().startsWith("expand");
  detailsElements.forEach(detail => {
    detail.open = shouldOpen;
  });
  btn.textContent = shouldOpen ? "collapse all" : "expand all";
}

async function copyPropVal(btn) {
  const val = btn?.getAttribute("data-copy");
  if (!val) return;
  try {
    await navigator.clipboard.writeText(val);
  } catch {
    const ta = document.createElement("textarea");
    ta.value = val;
    ta.style.cssText = "position:fixed;opacity:0;";
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand("copy"); } catch {}
    ta.remove();
  }
  const prevHtml = btn.innerHTML;
  btn.classList.add("copied");
  btn.innerHTML = '<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>';
  clearTimeout(btn._copyTimer);
  btn._copyTimer = setTimeout(() => {
    btn.classList.remove("copied");
    btn.innerHTML = prevHtml;
  }, 1200);
}
window.copyPropVal = copyPropVal;

// Save scroll position per URL before leaving so Back/Forward restores the exact hydrated scrollY
window.addEventListener('pagehide', () => {
  try {
    sessionStorage.setItem(`ueue.scroll:${window.location.pathname}${window.location.search}`, String(Math.round(window.scrollY)));
  } catch {}
});
