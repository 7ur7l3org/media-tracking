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
        if (propDef && propDef.formatter) {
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
async function buildSeriesTableHtml(entity, qid, hierarchy) {
  const sequencing = {
    follows: hierarchy.sequence.previous ? [hierarchy.sequence.previous.id] : [],
    followedBy: hierarchy.sequence.next ? [hierarchy.sequence.next.id] : [],
    hasParts: hierarchy.structure.trees.flatMap(tree =>
      tree.type === "hierarchy" ?
        tree.edges.filter(e => e.parentId === qid).map(e => e.childId) :
        []
    )
  };

  const hasAnyTrees = Array.isArray(hierarchy?.structure?.trees) && hierarchy.structure.trees.length > 0;
  const hasAnySeq = sequencing.follows.length > 0 || sequencing.followedBy.length > 0;
  if (!hasAnyTrees && !hasAnySeq) {
    const metaBar = renderHierarchyMetaBar(hierarchy._meta, qid);
    if (window.yew?.render?.renderStandalonePartonomyHtml) {
      return window.yew.render.renderStandalonePartonomyHtml(metaBar);
    }
    return `<div id="seriesContainer" class="series-sections">
      <div class="series-toolbar"><span class="section-label">Series / Sequencing / Parts</span></div>
      <p class="small-id partonomy-empty-note">Standalone on Wikidata (no parts, parent series, or sequence)</p>
      ${metaBar}
    </div>`;
  }

  let seriesQids = [];
  // Prefer the full enclosing tree root when this entity has a parent (so intermediate nodes like seasons
  // still show their parent show & sibling seasons instead of being decapitated!)
  const parentTrees = hierarchy.structure.trees.filter(tree =>
    tree.type === "hierarchy" && tree.edges.some(e => e.childId === qid)
  );
  if (parentTrees.length > 0) {
    seriesQids = [...new Set(parentTrees.map(tree => tree.root))];
  } else {
    const hasHierarchy = hierarchy.structure.trees.some(tree =>
      tree.type === "hierarchy" && tree.edges.some(e => e.parentId === qid)
    );
    if (hasHierarchy) seriesQids.push(qid);
  }

  if (seriesQids.length === 0) {
    const fc = hierarchy.structure.trees.find(
      t => t.type === "flat-collection" && t.members.some(m => m.id === qid)
    );
    if (fc) seriesQids.push(fc.container);
  }

  if (seriesQids.length === 0 && entity.claims && entity.claims.P31) {
    const instanceIds = entity.claims.P31
      .map(claim => claim.mainsnak.datavalue?.value.id)
      .filter(Boolean);
    if (instanceIds.includes("Q7725310") || instanceIds.includes("Q24856")) {
      seriesQids.push(qid);
    }
  }

  if (seriesQids.length === 0) {
    const parentTrees = hierarchy.structure.trees.filter(tree =>
      tree.type === "hierarchy" && tree.edges.some(e => e.childId === qid)
    );
    seriesQids = parentTrees.length > 0 ? [parentTrees[0].root] : [qid];
  }

  const seriesRows = await Promise.all(seriesQids.map(async seriesQid => {
    const seriesData = await fetchWikidataEntities([seriesQid]).then(data => data[seriesQid] || { label: seriesQid });

    const leftText = `Part of the series<sup class="id-sup"><a href="https://www.wikidata.org/wiki/Property:P179" target="_blank" rel="noopener">P179</a><span class="sqid-link">·<a href="https://sqid.toolforge.org/#/view?id=P179" target="_blank" rel="noopener">sqid</a></span></sup>`;
    const sSlug = window.yew?.router?.buildEntitySlug?.(seriesData.label) || '';
    const sHref = window.yew?.router?.formatEntityPath ? window.yew.router.formatEntityPath(seriesQid, { slug: sSlug }) : `/${seriesQid}`;
    const rightText = `<a href="${sHref}">${seriesData.label}</a><sup class="id-sup"><a href="https://www.wikidata.org/wiki/${seriesQid}" target="_blank" rel="noopener">${seriesQid}</a><span class="sqid-link">·<a href="https://sqid.toolforge.org/#/view?id=${seriesQid}" target="_blank" rel="noopener">sqid</a></span></sup>`;

    const agg = await aggregateDescendantConsumptionStats(
      seriesQid,
      new Set(), new Set(),
      null,
      hierarchy,
      hierarchy._adjacency
    );
    let aggText = "";
    if (agg.total > 0) {
      const pct = ((agg.consumed / agg.total) * 100).toFixed(1);
      aggText = `<span class="consumption-agg">consumed ${agg.consumed}/${agg.total} (${pct}%)</span>`;
    }

    const summaryText = `<span class="summary-left">${leftText} : ${rightText}</span>${aggText}`;
    const partsTreeHtml = await renderPartsTree(seriesQid, qid, hierarchy);

    let partsContent = partsTreeHtml;
    if (!partsTreeHtml.trim()) {
      const targetHierarchy = seriesQid === qid ? hierarchy : await SeriesDataAPI.getHierarchyForEntity(seriesQid);
      const children = targetHierarchy.structure.trees.flatMap(tree => {
        if (tree.type === "hierarchy" && tree.root === seriesQid) {
          return tree.edges.filter(e => e.parentId === seriesQid);
        }
        if (tree.type === "flat-collection" && (tree.container === qid || tree.members.some(m => m.id === qid))) {
          return tree.members;
        }
        return [];
      });

      if (children.length > 0) {
        partsContent = "<ul class='parts-tree'>";
        children.forEach(child => {
          const childId = child.childId || child.id;
          const childLabel = safeLabel(child, child.id);
          const ordinal = child.ordinal ? `${child.ordinal}. ` : '';
          const qSup = `<sup class="id-sup"><a href="https://www.wikidata.org/wiki/${childId}" target="_blank" rel="noopener">${childId}</a><span class="sqid-link">·<a href="https://sqid.toolforge.org/#/view?id=${childId}" target="_blank" rel="noopener">sqid</a></span></sup>`;
          const cSlug = window.yew?.router?.buildEntitySlug?.(childLabel) || '';
          const cHref = window.yew?.router?.formatEntityPath ? window.yew.router.formatEntityPath(childId, { slug: cSlug }) : `/${childId}`;
          partsContent += `<li>${ordinal}<a href="${cHref}">${childLabel}</a>${qSup}</li>`;
        });
        partsContent += "</ul>";
      }
    }

    const directIds = [...sequencing.follows, ...sequencing.followedBy, ...sequencing.hasParts];
    const seqEntities = await fetchWikidataEntities(directIds);

    let directSeqHtml = "";
    if (sequencing.follows.length > 0) {
      directSeqHtml += `<p>Follows: ${sequencing.follows.map(id => {
        const ent = seqEntities[id] || { label: id };
        const qSup = `<sup class="id-sup"><a href="https://www.wikidata.org/wiki/${id}" target="_blank" rel="noopener">${id}</a><span class="sqid-link">·<a href="https://sqid.toolforge.org/#/view?id=${id}" target="_blank" rel="noopener">sqid</a></span></sup>`;
        const qSlug = window.yew?.router?.buildEntitySlug?.(ent.label) || '';
        const qHref = window.yew?.router?.formatEntityPath ? window.yew.router.formatEntityPath(id, { slug: qSlug }) : `/${id}`;
        return `<a href="${qHref}">${ent.label}</a>${qSup}`;
      }).join(", ")}</p>`;
    }
    if (sequencing.followedBy.length > 0) {
      directSeqHtml += `<p>Followed by: ${sequencing.followedBy.map(id => {
        const ent = seqEntities[id] || { label: id };
        const qSup = `<sup class="id-sup"><a href="https://www.wikidata.org/wiki/${id}" target="_blank" rel="noopener">${id}</a><span class="sqid-link">·<a href="https://sqid.toolforge.org/#/view?id=${id}" target="_blank" rel="noopener">sqid</a></span></sup>`;
        const qSlug = window.yew?.router?.buildEntitySlug?.(ent.label) || '';
        const qHref = window.yew?.router?.formatEntityPath ? window.yew.router.formatEntityPath(id, { slug: qSlug }) : `/${id}`;
        return `<a href="${qHref}">${ent.label}</a>${qSup}`;
      }).join(", ")}</p>`;
    }

    const detailsContent = partsContent + directSeqHtml;
    return `<div class="prop-section">
              <details class="series-details" open>
                <summary>${summaryText}<span class="chevron">▼</span></summary>
                <div class="series-body">${detailsContent}</div>
              </details>
            </div>`;
  }));

  const metaBar = renderHierarchyMetaBar(hierarchy._meta, qid);
  return `<div class="series-sections" id="seriesContainer">
    <div class="properties-toolbar">
      <span class="section-label">Series / Sequencing / Parts${metaBar}</span>
      <button type="button" class="btn-ghost" onclick="toggleDetails('seriesContainer', this)">collapse all</button>
    </div>
    ${seriesRows.join('')}
  </div>`;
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
    const html = await buildSeriesTableHtml(entity, qid, hierarchy);
    if (token !== activeRenderToken) return;
    slot.innerHTML = html;
    updateEntityRefsBar(entity, qid, hierarchy);
    window.yew?.debug?.recordSlot('hierarchy', {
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
    const altVer = ver === 'v2' ? 'v1' : 'v2';
    slot.innerHTML = `<p>Series/sequencing failed (${ver}): <span class="small-id">${err.message || err}</span> ` +
      `<button type="button" onclick="window.reloadSeriesSlot('${qid}', true)">Retry</button> ` +
      `<button type="button" onclick="window.switchHierarchyVersion('${qid}', '${altVer}')">Try ${altVer}</button></p>`;
  }
}

async function updateEntityRefsBar(entity, qid, hierarchy) {
  const bar = document.getElementById('entityRefsBar');
  if (!bar || !window.yew?.router?.computePartonomyRefs) return;
  const esc = (s) => String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const label = (entity?.labels?.en?.value || entity?.labels?.mul?.value || qid);
  const year = window.yew.router.extractEntityYear(entity);
  const canonSlug = window.yew.router.buildEntitySlug(label, year);
  const canonPath = window.yew.router.formatEntityPath(qid, { slug: canonSlug });
  const currentPath = decodeURIComponent(window.location.pathname || '') || canonPath;

  let disambigMap = hierarchy?.structure?.disambig || null;
  if (!disambigMap) {
    const colliding = window.yew.router.findCollidingSiblingQids?.(hierarchy) || [];
    disambigMap = colliding.length > 0 ? await window.yew.router.fetchDisambigMap(colliding) : {};
  }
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

/**
 * Renders the full entity view with non-blocking independent slots.
 * Header + local user tracking paint immediately; properties and series/hierarchy load asynchronously.
 */
async function renderEntity(entity, qid, updateHistory = true) {
  const token = ++activeRenderToken;
  const backend = await loadBackendData();
  if (token !== activeRenderToken) return;

  const key = "http://www.wikidata.org/entity/" + qid;
  const pick = window.yew?.pickLabel || ((obj, fb) => obj?.en?.value || obj?.mul?.value || fb);
  const label = pick(entity.labels, qid);
  const description = pick(entity.descriptions, "");

  // Record viewed entity metadata ONLY when logged in via atomic cross-tab read-modify-write lock
  if (window.currentLogin?.token && (!backend.media[key] || !backend.media[key].meta?.title)) {
    if (typeof recordViewedEntity === "function") {
      recordViewedEntity(qid, label, description).catch(err => {
        console.warn("Background view sync failed:", err);
      });
    }
  }

  window.currentEntity = entity;
  const backendSection = renderBackendDetails(qid);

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

  let headerHtml = window.yew?.render?.renderEntityHeroHtml
    ? window.yew.render.renderEntityHeroHtml({
        qid,
        label,
        description,
        aliases: aliasList,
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
  const heroSlot = document.getElementById('heroSlot');
  if (heroSlot) {
    heroSlot.innerHTML = headerHtml + refsBarHtml;
    document.body.classList.add('has-entity');
    document.getElementById('infoDisplay').innerHTML =
      `<div id="backendDetailsContainer">${backendSection}</div>` +
      `<div id="propertiesSlot"></div>` +
      `<div id="seriesSlot"></div>`;
  } else {
    document.getElementById('infoDisplay').innerHTML =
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
    window.yew.coverArt.resolveCover(entity)
      .then(cover => {
        if (token !== activeRenderToken) return;
        const hero = document.getElementById('entityHero');
        const bg = document.getElementById('entityHeroBg');
        const slot = document.getElementById('coverArtSlot');
        if (!hero || !bg || !slot) return;
        if (!cover?.thumbUrl && !cover?.backgroundUrl) {
          slot.innerHTML = `<div class="poster-placeholder">no art</div>`;
          window.yew?.debug?.recordSlot('coverArt', { status: 'empty', qid, durationMs: Date.now() - artT0 });
          return;
        }
        const bgUrl = cover.backgroundUrl || cover.thumbUrl;
        bg.style.backgroundImage = `url("${bgUrl.replace(/"/g, '\\"')}")`;
        hero.classList.add('has-cover');
        if (!cover.backgroundUrl) hero.classList.add('poster-only-bg');
        if (cover.thumbUrl) {
          slot.innerHTML = `<div class="entity-hero-poster-wrap"><a href="${cover.fullUrl || cover.thumbUrl}" target="_blank" rel="noopener" title="Cover art (${cover.source})">` +
            `<img class="entity-hero-poster" src="${cover.thumbUrl}" alt="${escHtml(label)}" loading="eager"></a></div>`;
        } else {
          slot.innerHTML = `<div class="poster-placeholder">no poster</div>`;
        }
        const rawSrc = String(cover.source || '');
        const viaParent = /parent/i.test(rawSrc);
        const prettySrc = rawSrc.startsWith('tvdb') ? 'tvdb'
          : rawSrc.includes('wiki') ? 'wikipedia'
          : rawSrc.includes('commons') ? 'wikimedia'
          : rawSrc.replace(/\s*\(.*\)/, '');
        if (prettySrc) {
          hero.querySelector('.hero-art-source')?.remove();
          const badge = document.createElement('a');
          badge.className = 'hero-art-source';
          badge.href = bgUrl;
          badge.target = '_blank';
          badge.rel = 'noopener';
          badge.title = `Open raw cover art (${rawSrc})`;
          badge.textContent = viaParent ? `art: ${prettySrc} · parent ↗` : `art: ${prettySrc} ↗`;
          hero.appendChild(badge);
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
        if (token === activeRenderToken && slot) slot.innerHTML = `<div class="poster-placeholder">no art</div>`;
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
        slot.innerHTML = propertiesHtml;
        window.yew?.debug?.recordSlot('properties', { status: 'ok', durationMs: Date.now() - propsT0 });
      }
    })
    .catch(err => {
      propsDone = true;
      clearTimeout(propsLoadTimer);
      console.error("Error rendering properties:", err);
      const slot = document.getElementById('propertiesSlot');
      if (token === activeRenderToken && slot) {
        slot.innerHTML = `<p>Error loading properties: <span class="small-id">${err.message || err}</span></p>`;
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
      document.getElementById('infoDisplay').innerHTML = "<p>Error fetching entity data.</p>";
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
