/* js/series.js */

/**
 * Formats a Date object as a short string: "YYYY-MM-DD"
 */
function formatDateShort(date) {
  return date.toISOString().split("T")[0];
}

/**
 * Formats a Date object as a long string: "YYYY-MM-DD HH:MM:SS AM/PM TZ"
 */
function formatDateLong(date) {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  let hour = date.getHours();
  const minute = String(date.getMinutes()).padStart(2, '0');
  const second = String(date.getSeconds()).padStart(2, '0');
  const ampm = hour >= 12 ? 'PM' : 'AM';
  hour = hour % 12;
  if (hour === 0) hour = 12;
  const hourStr = String(hour).padStart(2, '0');
  // Extract a short timezone string (this may vary by browser)
  const tz = date.toLocaleTimeString('en-US', { timeZoneName: "short" }).split(' ').pop();
  return `${year}-${month}-${day} ${hourStr}:${minute}:${second} ${ampm} ${tz}`;
}

/**
 * Toggles a date element between its short and long formats.
 */
function toggleDate(el) {
  const current = el.innerText;
  const short = el.getAttribute("data-short");
  const long = el.getAttribute("data-long");
  el.innerText = (current === short ? long : short);
}

function safeLabel(edgeOrMember, fallbackId) {
  return edgeOrMember.child     // edge object from P527 tree
      ?? edgeOrMember.label     // flat-collection member
      ?? edgeOrMember.childLabel // older code path
      ?? fallbackId;            // always have *something*
}

// =============================================
// EFFICIENT DATA API IMPLEMENTATION
// =============================================
async function fetchSPARQL(query) {
  const endpoint = 'https://query.wikidata.org/sparql';
  const url = endpoint + '?query=' + encodeURIComponent(query);
  const headers = { 'Accept': 'application/sparql-results+json' };
  const res = await fetch(url, { headers });
  if (!res.ok) throw new Error(`SPARQL request failed: ${res.status}`);
  const data = await res.json();
  return data.results.bindings;
}

async function fetchASK(query) {
  const endpoint = 'https://query.wikidata.org/sparql';
  const url = endpoint + '?query=' + encodeURIComponent(query);
  const headers = { 'Accept': 'application/sparql-results+json' };
  const res = await fetch(url, { headers });
  if (!res.ok) throw new Error(`SPARQL ASK failed: ${res.status}`);
  const data = await res.json();
  return data.boolean;
}

async function getSequence(id) {
  const query = `
    SELECT ?rel ?item ?itemLabel WHERE {
      VALUES ?id { wd:${id} }
      {
        ?id wdt:P155 ?item .
        BIND("previous" AS ?rel)
      } UNION {
        ?id wdt:P156 ?item .
        BIND("next" AS ?rel)
      }
      SERVICE wikibase:label { bd:serviceParam wikibase:language "en". }
    }
  `;
  const results = await fetchSPARQL(query);
  const out = {};
  for (const row of results) {
    out[row.rel.value] = {
      id: row.item.value.split('/').pop(),
      label: row.itemLabel?.value,
    };
  }
  return out;
}

async function getAncestry(id) {
  const query = `
    SELECT ?ancestor ?ancestorLabel WHERE {
      wd:${id} (wdt:P361|wdt:P179)* ?ancestor .
      FILTER(?ancestor != wd:${id})
      SERVICE wikibase:label { bd:serviceParam wikibase:language "en". }
    }
  `;
  const results = await fetchSPARQL(query);
  return results.map(r => ({
    id: r.ancestor.value.split('/').pop(),
    label: r.ancestorLabel?.value,
  }));
}

async function getP527Roots(id) {
  const query = `
    SELECT ?parent WHERE {
      ?parent p:P527 ?stmt .
      ?stmt ps:P527 wd:${id} .
    }
  `;
  const results = await fetchSPARQL(query);

  if (results.length === 0) return [id]; // Treat self as root if no parent

  const roots = new Set();
  const visited = new Set();
  const queue = results.map(r => r.parent.value.split('/').pop());

  while (queue.length > 0) {
    const current = queue.pop();
    if (visited.has(current)) continue;
    visited.add(current);

    const parents = await fetchSPARQL(`
      SELECT ?parent WHERE {
        ?parent p:P527 ?stmt .
        ?stmt ps:P527 wd:${current} .
      }
    `);

    if (parents.length === 0) {
      roots.add(current);
    } else {
      queue.push(...parents.map(p => p.parent.value.split('/').pop()));
    }
  }

  return Array.from(roots);
}

async function getP527Tree(rootId) {
  const query = `
    SELECT ?parent ?parentLabel ?child ?childLabel ?ordinal WHERE {
      wd:${rootId} wdt:P527* ?parent .
      ?parent p:P527 ?stmt .
      ?stmt ps:P527 ?child .
      OPTIONAL { ?stmt pq:P1545 ?ordinal. }
      SERVICE wikibase:label { bd:serviceParam wikibase:language "en". }
    }
    ORDER BY ?parent (xsd:integer(?ordinal)) ?childLabel
  `;
  const results = await fetchSPARQL(query);
  return results.map(r => ({
    parent: r.parentLabel?.value,
    child: r.childLabel?.value,
    ordinal: r.ordinal?.value || null,
    parentId: r.parent.value.split('/').pop(),
    childId: r.child.value.split('/').pop(),
  }));
}

async function getFlatGroup(id) {
  const containerQuery = `
    SELECT ?container ?containerLabel WHERE {
      {
        wd:${id} wdt:P361 ?container .
      } UNION {
        wd:${id} wdt:P179 ?container .
      }
      SERVICE wikibase:label { bd:serviceParam wikibase:language "en". }
    }
  `;
  const containers = await fetchSPARQL(containerQuery);
  if (containers.length === 0) return null;

  const container = containers[0].container.value.split('/').pop();

  const hasParts = await fetchASK(`ASK { wd:${container} wdt:P527 ?x }`);
  if (hasParts) return null;

  const membersQuery = `
    SELECT ?item ?itemLabel ?ordinal WHERE {
      {
        ?item wdt:P361 wd:${container} .
      } UNION {
        ?item wdt:P179 wd:${container} .
      }
      OPTIONAL {
        {
          ?item p:P361 ?stmt .
          ?stmt ps:P361 wd:${container} ;
                 pq:P1545 ?ordinal.
        } UNION {
          ?item p:P179 ?stmt .
          ?stmt ps:P179 wd:${container} ;
                 pq:P1545 ?ordinal.
        }
      }
      SERVICE wikibase:label { bd:serviceParam wikibase:language "en". }
    }
    ORDER BY (xsd:integer(?ordinal)) ?itemLabel
  `;
  const results = await fetchSPARQL(membersQuery);
  return {
    container,
    containerLabel: containers[0].containerLabel?.value,
    members: results.map(r => ({
      id: r.item.value.split('/').pop(),
      label: r.itemLabel?.value,
      ordinal: r.ordinal?.value || null,
    })),
  };
}

async function exploreWikidataHierarchy(entityId) {
  console.log("calling exploreWikidataHierarchy for", entityId);
  const [sequence, ancestry, roots, flatGroup] = await Promise.all([
    getSequence(entityId),
    getAncestry(entityId),
    getP527Roots(entityId),
    getFlatGroup(entityId),
  ]);

  const structure = { trees: [] };

  for (const root of roots) {
    const tree = await getP527Tree(root);
    if (tree.length > 0) {
      structure.trees.push({
        type: "hierarchy",
        root,
        edges: tree,
      });
    }
  }

  if (flatGroup) {
    structure.trees.push({
      type: "flat-collection",
      container: flatGroup.container,
      containerLabel: flatGroup.containerLabel,
      members: flatGroup.members,
    });
  }

  const result = {
    entity: entityId,
    sequence,
    ancestry,
    structure,
  };

  console.log("exploreWikidataHierarchy for", entityId, "returning", result);
  return result;
}

/**
 * Build an adjacency map from a hierarchy object so look-ups are O(1)
 * {
 *   parents: { parentId → [childId, …] },
 *   children: { childId  → [parentId, …] }   // (rarely used but handy)
 * }
 */
function buildAdjacency(hierarchy) {
  const parents = Object.create(null);
  const children = Object.create(null);

  for (const tree of hierarchy.structure.trees) {
    if (tree.type !== "hierarchy") continue;
    for (const e of tree.edges) {
      (parents[e.parentId]  ??= []).push(e.childId);
      (children[e.childId]  ??= []).push(e.parentId);
    }
  }
  return { parents, children };
}

// ── simple in-memory cache ──────────────────────────────────────────────
const hierarchyCache = new Map();               // `${ver}:${QID}` → Promise<Hierarchy>

function getActiveHierarchyVersion(explicitVersion) {
  if (explicitVersion) return explicitVersion;
  return (window.yew && window.yew.getConfig().versions.hierarchy) || 'v1';
}

function getHierarchyMemoised(qid, opts = {}) {
  const ver = getActiveHierarchyVersion(opts.version);
  const cacheKey = `${ver}:${qid}`;
  if (!opts.forceRefresh && hierarchyCache.has(cacheKey)) {
    return hierarchyCache.get(cacheKey);
  }

  let fetchPromise;
  if (ver === 'v2' && window.yew && window.yew.hierarchyV2) {
    fetchPromise = window.yew.hierarchyV2.exploreHierarchy(qid, {
      onRevalidate: opts.onRevalidate ? (fresh) => {
        fresh._adjacency ??= buildAdjacency(fresh);
        hierarchyCache.set(cacheKey, Promise.resolve(fresh));
        opts.onRevalidate(fresh);
      } : null,
      onRevalidateError: opts.onRevalidateError || null,
    });
  } else {
    const t0 = Date.now();
    fetchPromise = exploreWikidataHierarchy(qid).then(h => {
      h._meta = {
        version: 'v1',
        source: 'live',
        endpoints: ['wdqs'],
        durationMs: Date.now() - t0,
      };
      return h;
    });
  }

  const p = fetchPromise.then(h => {
    // Build adjacency once and stick it on the object
    h._adjacency ??= buildAdjacency(h);
    return h;
  }).catch(err => {
    hierarchyCache.delete(cacheKey);
    throw err;
  });
  hierarchyCache.set(cacheKey, p);
  return p;
}


// =============================================
// DATA API IMPLEMENTATION
// =============================================
const SeriesDataAPI = {
  /**
   * Get hierarchical structure for an entity
   */
  async getHierarchyForEntity(qid, opts = {}) {
    return getHierarchyMemoised(qid, opts);
  },

  clearHierarchyCache(qid) {
    for (const key of Array.from(hierarchyCache.keys())) {
      if (!qid || key.endsWith(`:${qid}`)) hierarchyCache.delete(key);
    }
  },

  /**
   * Get backend consumption/stats for an entity (accepts pre-loaded backendData to avoid N redundant reads)
   */
  async getBackendStatsForQid(qid, preloadedBackend = null) {
    const p = preloadedBackend ? Promise.resolve(preloadedBackend) : loadBackendData();
    return p.then(backendData => {
      const key = "http://www.wikidata.org/entity/" + qid;
      const entry = backendData.media ? backendData.media[key] : null;
      let consumptionHTML = "";
      let queueHTML = "";
      let isQueued = false;
      const formatDateSummary = (label, rawItems) => {
        const sorted = [...rawItems].sort((a, b) => a.short.localeCompare(b.short));
        if (sorted.length === 1) {
          const d = sorted[0];
          return `${label} <span class="toggle-date" data-short="${d.short}" data-long="${d.long}" title="${d.long}" onclick="toggleDate(this)">${d.short}</span>`;
        }
        const first = sorted[0].short;
        const last = sorted[sorted.length - 1].short;
        let range;
        if (first === last) {
          range = first;
        } else if (first.slice(0, 7) === last.slice(0, 7)) {
          range = first.slice(0, 7);
        } else if (first.slice(0, 4) === last.slice(0, 4)) {
          range = `${first.slice(0, 7)}–${last.slice(5, 7)}`;
        } else {
          range = `${first.slice(0, 4)}–${last.slice(0, 4)}`;
        }
        const counts = new Map();
        for (const item of sorted) {
          counts.set(item.short, (counts.get(item.short) || 0) + 1);
        }
        const grouped = Array.from(counts.entries())
          .map(([dt, n]) => (n > 1 ? `${dt} ×${n}` : dt))
          .join(", ");
        const compactText = `${label}×${sorted.length} · ${range}`;
        const expandedText = `${label}×${sorted.length} (${grouped})`;
        return `<span class="toggle-date" data-short="${compactText}" data-long="${expandedText}" title="${grouped}" onclick="toggleDate(this)">${compactText}</span>`;
      };

      if (entry) {
        if (entry.consumptions && entry.consumptions.length > 0) {
          const consumptions = entry.consumptions.map(c => {
            const d = new Date(c.when);
            return { short: formatDateShort(d), long: formatDateLong(d) };
          });
          consumptionHTML = formatDateSummary("", consumptions).trim();
        }
        if (entry["queue-votes"] && Object.keys(entry["queue-votes"]).length > 0) {
          isQueued = true;
          let categoriesHTML = [];
          for (const category in entry["queue-votes"]) {
            const votes = entry["queue-votes"][category];
            if (votes.length > 0) {
              const voteDates = votes.map(v => {
                const d = new Date(v.when);
                return { short: formatDateShort(d), long: formatDateLong(d) };
              });
              categoriesHTML.push(formatDateSummary(`${category} `, voteDates));
            }
          }
          if (categoriesHTML.length > 0) {
            queueHTML = categoriesHTML.join(" ");
          }
        }
      }
      let finalHTML = "";
      if (consumptionHTML) {
        finalHTML += `<span class="backend-stat consumed">${consumptionHTML}</span>`;
      }
      if (queueHTML) {
        finalHTML += ` <span class="backend-stat queued">${queueHTML}</span>`;
      }
      return { statsHTML: finalHTML, isQueued };
    }).catch(err => {
      console.error(err);
      return { statsHTML: "", isQueued: false };
    });
  }
};

// =============================================
// RENDERING FUNCTIONS (unchanged)
// =============================================

/**
 * Recursively aggregates consumption statistics
 */
async function aggregateDescendantConsumptionStats(rootQid,
                                                   visited = new Set(),
                                                   counted = new Set(),
                                                   backend = null,
                                                   hierarchyObj = null,
                                                   adjacency = null) {
  if (!hierarchyObj) {
    // One trip for *this* root, never again inside the recursion
    console.log("aggregateDescendantConsumptionStats grabbing hierarchy of rootQid", rootQid)
    hierarchyObj = await SeriesDataAPI.getHierarchyForEntity(rootQid);
    adjacency    = hierarchyObj._adjacency
                ?? (hierarchyObj._adjacency = buildAdjacency(hierarchyObj));
  }

  if (!backend) backend = await loadBackendData();

  let total = 0;
  let consumed = 0;

  const stack = [rootQid];
  while (stack.length) {
    const parent = stack.pop();
    const kids   = adjacency.parents[parent] ?? [];

    if (adjacency.parents[parent] === undefined) {
      // parent has *no* P527 children; check if it's a flat collection container
      const fc = hierarchyObj.structure.trees.find(
                  t => t.type === "flat-collection" && t.container === parent);
      if (fc) {
        for (const m of fc.members) {
          if (!counted.has(m.id)) {
            total++;
            const key = `http://www.wikidata.org/entity/${m.id}`;
            if (backend.media?.[key]?.consumptions?.length > 0) consumed++;
            counted.add(m.id);
          }
        }
        continue;          // done with this branch
      }
    }

    for (const kid of kids) {
      if (visited.has(kid)) continue;
      visited.add(kid);

      const grandKids = adjacency.parents[kid] ?? [];
      if (grandKids.length === 0) {
        // leaf
        if (!counted.has(kid)) {
          total++;
          const key = `http://www.wikidata.org/entity/${kid}`;
          if (backend.media?.[key]?.consumptions?.length > 0) consumed++;
          counted.add(kid);
        }
      } else {
        // push once—NO network call
        stack.push(kid);
      }
    }
  }
  return { total, consumed };
}

/**
 * Renders a parts tree for a given series QID.
 * Fetches the hierarchy only once per root and re-uses it for all
 * descendant nodes (zero extra network traffic).
 *
 * @param {string} qid        – the node we’re rendering
 * @param {string} currentQid – the “current page” entity (for bolding)
 * @param {object|null} hierarchy – (internal) pre-fetched hierarchy
 */
async function renderPartsTree(
  qid,
  currentQid,
  hierarchy = null,
  backend = null,
  visited = new Set(),
  budget = { remaining: 1200, truncated: 0 },
  depth = 0,
  pathCtx = null
) {
  if (depth > 12 || visited.has(qid) || budget.remaining <= 0) return "";

  // Only the very first call for this root touches the API / backend store
  if (!hierarchy) {
    hierarchy = await SeriesDataAPI.getHierarchyForEntity(qid);
  }
  if (!backend) {
    backend = await loadBackendData();
  }

  const adjacency = hierarchy._adjacency;    // already built by memoiser
  const nextVisited = new Set(visited);
  nextVisited.add(qid);

  let html = "";
  const ordVal = (v) => (v == null || v === "" || isNaN(Number(v))) ? Infinity : Number(v);

  // Build a single deduplicated parent -> unique children Map across all hierarchy trees once
  // (prevents 39 overlapping ancestor trees from rendering 39x duplicate sibling subgraphs like Q59668787!)
  if (!hierarchy._allEdgesByParent) {
    const byParent = new Map();
    for (const tree of hierarchy.structure.trees) {
      if (tree.type !== "hierarchy") continue;
      for (const e of tree.edges) {
        let childMap = byParent.get(e.parentId);
        if (!childMap) { childMap = new Map(); byParent.set(e.parentId, childMap); }
        const prev = childMap.get(e.childId);
        if (!prev || (!prev.ordinal && e.ordinal)) {
          childMap.set(e.childId, e);
        }
      }
    }
    const flatByParent = new Map();
    for (const [pid, childMap] of byParent.entries()) {
      flatByParent.set(pid, Array.from(childMap.values()));
    }
    hierarchy._allEdgesByParent = flatByParent;
  }

  // ────────────────────────────────────────────────
  //   Hierarchical (P527*) branch (deduplicated)
  // ────────────────────────────────────────────────
  const rawChildren = hierarchy._allEdgesByParent.get(qid);
  let rootCtx = pathCtx;
  if (!rootCtx && rawChildren && rawChildren.length > 0) {
    const rootLabel = rawChildren[0]?.parent || "";
    const rootSlug = window.yew?.router?.buildEntitySlug?.(rootLabel) || "";
    rootCtx = { rootId: qid, rootSlug, ordinals: [] };
  }
  if (rawChildren && rawChildren.length > 0 && budget.remaining > 0) {
    const children = [...rawChildren].sort((a, b) => ordVal(a.ordinal) - ordVal(b.ordinal));

    html += "<ul class='parts-tree'>";
    const anyOrdinal = children.some(c => c.ordinal);
    let omittedHere = 0;
    for (const child of children) {
      if (nextVisited.has(child.childId)) continue;
      if (budget.remaining <= 0) {
        omittedHere++;
        budget.truncated++;
        continue;
      }
      budget.remaining--;

      const isCurrent = child.childId === currentQid;
      const ordinal   = child.ordinal
        ? `<span class="part-num">${child.ordinal}.</span>`
        : (anyOrdinal ? `<span class="part-num">·</span>` : "");

      const qSup      = `<sup class="id-sup"><a href="https://www.wikidata.org/wiki/${child.childId}" target="_blank" rel="noopener">${child.childId}</a><span class="sqid-link">·<a href="https://sqid.toolforge.org/#/view?id=${child.childId}" target="_blank" rel="noopener">sqid</a></span></sup>`;
      const seg = child.ordinal
        ? String(child.ordinal).trim()
        : (window.yew?.router?.slugify?.(child.child) || "");
      let childHref;
      let nextPathCtx = null;
      if (rootCtx && seg) {
        const nextOrds = [...rootCtx.ordinals, seg];
        nextPathCtx = { rootId: rootCtx.rootId, rootSlug: rootCtx.rootSlug, ordinals: nextOrds };
        childHref = window.yew?.router?.formatEntityPath
          ? window.yew.router.formatEntityPath(rootCtx.rootId, { slug: rootCtx.rootSlug, ordinals: nextOrds })
          : `/${rootCtx.rootSlug ? rootCtx.rootSlug + '.' : ''}${rootCtx.rootId}/${nextOrds.map(encodeURIComponent).join('/')}`;
      } else {
        const cSlug = window.yew?.router?.buildEntitySlug?.(child.child) || "";
        childHref = window.yew?.router?.formatEntityPath
          ? window.yew.router.formatEntityPath(child.childId, { slug: cSlug })
          : `/${cSlug ? cSlug + '.' : ''}${child.childId}`;
      }
      const mainLink  = `<a href="${childHref}">${child.child}</a>${qSup}`;

      const statsObj  = await SeriesDataAPI.getBackendStatsForQid(child.childId, backend);
      const titleHtml = `${ordinal}<span class="part-label">${isCurrent ? "<strong class='current-entry'>" : ""}${mainLink}${isCurrent ? "</strong>" : ""}</span>`;
      const statsHtml = statsObj.statsHTML || "";

      const childHtml = await renderPartsTree(child.childId, currentQid, hierarchy, backend, nextVisited, budget, depth + 1, nextPathCtx);

      let aggText = "";
      if (childHtml) {                     // node has descendants
        const openAttr = isCurrent || childHtml.includes("current-entry") ? " open" : "";
        const agg = await aggregateDescendantConsumptionStats(
                      child.childId,
                      new Set(), new Set(),
                      backend, hierarchy, adjacency);
        if (agg.total > 0) {
          const pct = ((agg.consumed / agg.total) * 100).toFixed(1);
          aggText = `<span class="consumption-agg">${agg.consumed}/${agg.total} (${pct}%)</span>`;
        }
        const rightSide = (statsHtml || aggText) ? `<span class="parts-row-badges">${statsHtml}${aggText}</span>` : "";
        html += `<details class="parts-tree"${openAttr}>
                  <summary><span class="tree-caret">▸</span><span class="parts-row-title">${titleHtml}</span>${rightSide}</summary>
                  <div class="tree-children">
                    <button type="button" class="tree-gutter" title="Collapse" aria-label="Collapse branch" onclick="this.closest('details').open = false"></button>
                    ${childHtml}
                  </div>
                </details>`;
      } else {
        const rightSide = statsHtml ? `<span class="parts-row-badges">${statsHtml}</span>` : "";
        html += `<li class="parts-row"><span class="parts-row-title">${titleHtml}</span>${rightSide}</li>`;
      }
    }
    if (omittedHere > 0) {
      html += `<li class="parts-row"><span class="small-id">… ${omittedHere} more parts omitted for performance</span></li>`;
    }
    html += "</ul>";
  }

  for (const tree of hierarchy.structure.trees) {
    if (budget.remaining <= 0) break;

    // ────────────────────────────────────────────────
    //   Flat collection branch
    // ────────────────────────────────────────────────
    if (tree.type === "flat-collection" && (tree.container === qid || tree.members.some(m => m.id === qid))) {
      html += `<div class="flat-collection"><ul>`;
      let omittedFlat = 0;
      for (const m of tree.members) {
        if (budget.remaining <= 0) { omittedFlat++; budget.truncated++; continue; }
        budget.remaining--;
        const isCurrent = m.id === currentQid;
        const ordinal   = m.ordinal ? `${m.ordinal}. ` : "";
        const mSlug     = window.yew?.router?.buildEntitySlug?.(safeLabel(m, m.id)) || "";
        const mHref     = window.yew?.router?.formatEntityPath
          ? window.yew.router.formatEntityPath(m.id, { slug: mSlug })
          : `/${mSlug ? mSlug + '.' : ''}${m.id}`;
        const link      = `<a href="${mHref}">${safeLabel(m, m.id)}</a>`;
        html += `<li>${isCurrent ? "<strong class='current-entry'>" : ""}${ordinal}${link}${isCurrent ? "</strong>" : ""}</li>`;
      }
      if (omittedFlat > 0) {
        html += `<li class="small-id">… ${omittedFlat} more items omitted for performance</li>`;
      }
      html += "</ul></div>";
    }
  }

  return html;
}
