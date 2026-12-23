// site/js/yew/hierarchy.js
// Pure, DOM-free v2 hierarchy & property-closure data module.
// Uses portable SPARQL 1.1 (no wikibase:label) so it runs on QLever (query-next, qlever.dev) and WDQS.

import { findCollidingSiblingQids, fetchDisambigMap } from './router.js';

const qidOf = (uri) => uri ? uri.split('/').pop() : null;

/**
 * Picks en -> mul -> all available labels (deduplicated by text, e.g. "Title (ja, ko)") -> fallbackQid.
 */
export function pickLabel(labelsObj, fallbackQid = '') {
  if (!labelsObj || typeof labelsObj !== 'object') return fallbackQid;
  if (labelsObj.en?.value) return labelsObj.en.value;
  if (labelsObj.mul?.value) return labelsObj.mul.value;
  const byValue = new Map();
  for (const [lang, entry] of Object.entries(labelsObj)) {
    const val = entry?.value;
    if (!val) continue;
    if (!byValue.has(val)) byValue.set(val, []);
    byValue.get(val).push(lang);
  }
  if (byValue.size === 0) return fallbackQid;
  return Array.from(byValue.entries())
    .map(([val, langs]) => `${val} (${langs.join(', ')})`)
    .join(' / ');
}

export function createHierarchyService({ sparql, transport = null, cache = null, getEdgeBase = null } = {}) {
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
        OPTIONAL { ?item rdfs:label ?itemLabel . FILTER(LANG(?itemLabel) = "en") }
        OPTIONAL { ?item rdfs:label ?itemLabel . FILTER(LANG(?itemLabel) = "mul") }
      }
    `;
    const { bindings, meta } = await sparql.select(query);
    const out = {};
    for (const row of bindings) {
      const itemId = qidOf(row.item?.value);
      if (!itemId) continue;
      out[row.rel.value] = {
        id: itemId,
        label: row.itemLabel?.value || itemId,
      };
    }
    return { data: out, meta };
  }

  async function getAncestry(id) {
    const query = `
      SELECT DISTINCT ?ancestor ?ancestorLabel WHERE {
        wd:${id} (wdt:P361|wdt:P179)* ?ancestor .
        FILTER(?ancestor != wd:${id})
        OPTIONAL { ?ancestor rdfs:label ?ancestorLabel . FILTER(LANG(?ancestorLabel) = "en") }
        OPTIONAL { ?ancestor rdfs:label ?ancestorLabel . FILTER(LANG(?ancestorLabel) = "mul") }
      }
    `;
    const { bindings, meta } = await sparql.select(query);
    const seen = new Set();
    const out = [];
    for (const r of bindings) {
      const aid = qidOf(r.ancestor?.value);
      if (!aid || seen.has(aid)) continue;
      seen.add(aid);
      out.push({ id: aid, label: r.ancestorLabel?.value || aid });
    }
    return { data: out, meta };
  }

  // Single-query root finder (replaces serial while-loop in v1)
  async function getP527Roots(id) {
    const query = `
      SELECT DISTINCT ?root WHERE {
        ?root wdt:P527* wd:${id} .
        FILTER NOT EXISTS { ?super wdt:P527 ?root . }
      }
    `;
    const { bindings, meta } = await sparql.select(query);
    const roots = bindings.map(r => qidOf(r.root?.value)).filter(Boolean);
    return { data: roots.length > 0 ? roots : [id], meta };
  }

  async function getP527Tree(rootId) {
    const query = `
      SELECT ?parent ?parentLabel ?child ?childLabel ?ordinal WHERE {
        wd:${rootId} wdt:P527* ?parent .
        ?parent p:P527 ?stmt .
        ?stmt ps:P527 ?child .
        OPTIONAL { ?stmt pq:P1545 ?ordinal . }
        OPTIONAL { ?parent rdfs:label ?parentLabel . FILTER(LANG(?parentLabel) = "en") }
        OPTIONAL { ?parent rdfs:label ?parentLabel . FILTER(LANG(?parentLabel) = "mul") }
        OPTIONAL { ?child rdfs:label ?childLabel . FILTER(LANG(?childLabel) = "en") }
        OPTIONAL { ?child rdfs:label ?childLabel . FILTER(LANG(?childLabel) = "mul") }
      }
      ORDER BY ?parent (xsd:integer(?ordinal)) ?childLabel
    `;
    const { bindings, meta } = await sparql.select(query);
    // Deduplicate identical (parentId, childId) edges (fixes duped entries like Q662)
    const seen = new Set();
    const edges = [];
    for (const r of bindings) {
      const parentId = qidOf(r.parent?.value);
      const childId = qidOf(r.child?.value);
      if (!parentId || !childId) continue;
      const edgeKey = `${parentId}->${childId}`;
      if (seen.has(edgeKey)) continue;
      seen.add(edgeKey);
      edges.push({
        parent: r.parentLabel?.value || parentId,
        child: r.childLabel?.value || childId,
        ordinal: r.ordinal?.value || null,
        parentId,
        childId,
      });
    }
    return { data: edges, meta };
  }

  async function fetchFlatMembers(container) {
    const membersQuery = `
      SELECT ?item ?itemLabel ?ordinal WHERE {
        { ?item wdt:P361 wd:${container} . }
        UNION
        { ?item wdt:P179 wd:${container} . }
        OPTIONAL {
          {
            ?item p:P361 ?stmt .
            ?stmt ps:P361 wd:${container} ; pq:P1545 ?ordinal .
          } UNION {
            ?item p:P179 ?stmt .
            ?stmt ps:P179 wd:${container} ; pq:P1545 ?ordinal .
          }
        }
        OPTIONAL { ?item rdfs:label ?itemLabel . FILTER(LANG(?itemLabel) = "en") }
        OPTIONAL { ?item rdfs:label ?itemLabel . FILTER(LANG(?itemLabel) = "mul") }
      }
      ORDER BY (xsd:integer(?ordinal)) ?itemLabel
    `;
    const mRes = await sparql.select(membersQuery);
    const seen = new Set();
    const members = [];
    for (const r of mRes.bindings) {
      const itemId = qidOf(r.item?.value);
      if (!itemId || seen.has(itemId)) continue;
      seen.add(itemId);
      members.push({
        id: itemId,
        label: r.itemLabel?.value || itemId,
        ordinal: r.ordinal?.value || null,
      });
    }
    return { members, meta: mRes.meta };
  }

  async function getFlatGroups(id) {
    // Prefer P179 (part of the series) over P361 (part of) so e.g. Jaws picks Jaws franchise over National Film Registry
    const containerQuery = `
      SELECT DISTINCT ?container ?containerLabel ?prio WHERE {
        { wd:${id} wdt:P179 ?container . BIND(1 AS ?prio) }
        UNION
        { wd:${id} wdt:P361 ?container . BIND(2 AS ?prio) }
        OPTIONAL { ?container rdfs:label ?containerLabel . FILTER(LANG(?containerLabel) = "en") }
        OPTIONAL { ?container rdfs:label ?containerLabel . FILTER(LANG(?containerLabel) = "mul") }
      }
      ORDER BY ?prio
    `;
    const [cRes, hasIncomingRes] = await Promise.all([
      sparql.select(containerQuery),
      sparql.ask(`ASK { { ?x wdt:P179 wd:${id} . } UNION { ?x wdt:P361 wd:${id} . } }`),
    ]);

    const groups = [];
    let lastMeta = cRes.meta || hasIncomingRes.meta;

    // 1. Upward: check if `id` belongs to a parent's P179/P361 flat group (when not already in parent's P527+ tree)
    if (cRes.bindings.length > 0) {
      const container = qidOf(cRes.bindings[0].container?.value);
      const containerLabel = cRes.bindings[0].containerLabel?.value || container;
      if (container && container !== id) {
        const askRes = await sparql.ask(`ASK { wd:${container} wdt:P527+ wd:${id} . }`);
        lastMeta = askRes.meta || lastMeta;
        if (!askRes.boolean) {
          const m = await fetchFlatMembers(container);
          lastMeta = m.meta || lastMeta;
          if (m.members.length > 0) {
            groups.push({ container, containerLabel, members: m.members });
          }
        }
      }
    }

    // 2. Downward: check if `id` ITSELF has incoming P179/P361 members (e.g. flat collections or orphan story arcs)
    if (hasIncomingRes.boolean) {
      const [lblRes, m] = await Promise.all([
        sparql.select(`
          SELECT ?lbl WHERE {
            OPTIONAL { wd:${id} rdfs:label ?en . FILTER(LANG(?en) = "en") }
            OPTIONAL { wd:${id} rdfs:label ?mul . FILTER(LANG(?mul) = "mul") }
            BIND(COALESCE(?en, ?mul) AS ?lbl)
          } LIMIT 1
        `),
        fetchFlatMembers(id),
      ]);
      lastMeta = m.meta || lastMeta;
      const containerLabel = lblRes.bindings[0]?.lbl?.value || id;
      if (m.members.length > 0) {
        groups.push({ container: id, containerLabel, members: m.members });
      }
    }

    return { data: groups, meta: lastMeta };
  }

  async function fetchFreshHierarchy(entityId, { forceRefresh = false } = {}) {
    const t0 = Date.now();
    const edgeBase = typeof getEdgeBase === 'function' ? getEdgeBase() : null;
    if (edgeBase && transport) {
      try {
        const qs = `id=${encodeURIComponent(entityId)}${forceRefresh ? '&refresh=1' : '&nobg=1'}`;
        const res = await transport(`${edgeBase}/hierarchy?${qs}`, { timeoutMs: 15000 });
        if (res.ok) {
          const data = await res.json();
          if (data && data.entity === entityId && data.structure) {
            const edgeStatus = (res.headers.get('X-Yew-Edge-Cache') || data._meta?.edgeCache || 'hit').toLowerCase();
            data._meta = {
              ...(data._meta || {}),
              version: 'v2',
              source: edgeStatus === 'hit' ? 'edge-stale' : 'live',
              via: 'cf-edge',
              edgeCache: edgeStatus,
              endpoints: [`cf-edge(${edgeStatus})`, ...(data._meta?.endpoints || [])],
              durationMs: Date.now() - t0,
            };
            return data;
          }
        }
      } catch {
        // Automatic fallback to direct browser SPARQL
      }
    }

    const [seqRes, ancRes, rootsRes, flatRes] = await Promise.all([
      getSequence(entityId),
      getAncestry(entityId),
      getP527Roots(entityId),
      getFlatGroups(entityId),
    ]);

    let roots = rootsRes.data;
    // If entityId isn't directly inside a P527 tree (e.g. an uncollected chapter linked via P179/P361
    // to a series that IS inside a P527 hierarchy), resolve the P527 roots of its primary upward container
    // so the entity renders the exact same hierarchy tree as its parent series instead of a flat dump!
    if (roots.length === 1 && roots[0] === entityId) {
      const upwardContainers = (flatRes.data || [])
        .map(fg => fg.container)
        .filter(c => c && c !== entityId);
      if (upwardContainers.length > 0) {
        const parentRootsResults = await Promise.all(upwardContainers.map(c => getP527Roots(c)));
        const mergedRoots = new Set(roots);
        for (const pr of parentRootsResults) {
          for (const r of (pr.data || [])) mergedRoots.add(r);
        }
        roots = Array.from(mergedRoots);
      }
    }

    const treeResults = await Promise.all(roots.map(root => getP527Tree(root)));
    const structure = { trees: [] };
    const p527CoveredIds = new Set();
    roots.forEach((root, idx) => {
      const edges = treeResults[idx].data;
      if (edges.length > 0) {
        structure.trees.push({ type: 'hierarchy', root, edges });
        for (const e of edges) {
          if (e.childId) p527CoveredIds.add(e.childId);
        }
      }
    });

    for (const fg of (flatRes.data || [])) {
      // Exclude members already covered by P527 trees to avoid duplicating seasons/episodes
      const members = p527CoveredIds.size > 0
        ? fg.members.filter(m => !p527CoveredIds.has(m.id))
        : fg.members;
      if (members.length > 0) {
        structure.trees.push({
          type: 'flat-collection',
          container: fg.container,
          containerLabel: fg.containerLabel,
          members,
        });
      }
    }

    // Enrich & cache P31 type + year for colliding siblings, all ancestor QIDs, P527 roots, and entityId itself
    // so every canonical alternate ref path and partonomy root slug includes the exact -YYYY year!
    const collidingQids = findCollidingSiblingQids({ structure, ancestry: ancRes.data });
    const ancQids = (ancRes.data || []).map(a => a?.id).filter(Boolean);
    const treeRoots = structure.trees.map(t => t.root || t.container).filter(Boolean);
    const enrichQids = Array.from(new Set([...collidingQids, ...ancQids, ...treeRoots, entityId]));
    if (enrichQids.length > 0) {
      const fetchFn = transport
        ? (url) => transport(url, { timeoutMs: 10000 })
        : (typeof fetch === 'function' ? fetch : null);
      structure.disambig = await fetchDisambigMap(enrichQids, fetchFn);
    }

    const endpointsUsed = new Set([
      seqRes.meta?.endpoint,
      ancRes.meta?.endpoint,
      rootsRes.meta?.endpoint,
      flatRes.meta?.endpoint,
      ...treeResults.map(t => t.meta?.endpoint),
    ].filter(Boolean));

    const result = {
      entity: entityId,
      sequence: seqRes.data,
      ancestry: ancRes.data,
      structure,
      _meta: {
        version: 'v2',
        source: 'live',
        endpoints: Array.from(endpointsUsed),
        durationMs: Date.now() - t0,
      },
    };

    // If any QIDs lacked both en and mul labels, batch-fetch all their language labels once
    if (transport) {
      await fillMissingLabelsAllLangs(result, transport);
    }

    return result;
  }

  async function fillMissingLabelsAllLangs(h, transportFn) {
    const missing = new Set();
    for (const rel of Object.values(h.sequence || {})) {
      if (rel?.id && (!rel.label || rel.label === rel.id)) missing.add(rel.id);
    }
    for (const a of h.ancestry || []) {
      if (a?.id && (!a.label || a.label === a.id)) missing.add(a.id);
    }
    for (const t of h.structure?.trees || []) {
      if (t.type === 'hierarchy') {
        for (const e of t.edges) {
          if (e.parentId && (!e.parent || e.parent === e.parentId)) missing.add(e.parentId);
          if (e.childId && (!e.child || e.child === e.childId)) missing.add(e.childId);
        }
      } else if (t.type === 'flat-collection') {
        if (t.container && (!t.containerLabel || t.containerLabel === t.container)) missing.add(t.container);
        for (const m of t.members) {
          if (m.id && (!m.label || m.label === m.id)) missing.add(m.id);
        }
      }
    }
    if (missing.size === 0) return;

    const ids = Array.from(missing);
    const resolved = {};
    for (let i = 0; i < ids.length; i += 50) {
      const chunk = ids.slice(i, i + 50);
      const url = `https://www.wikidata.org/w/api.php?action=wbgetentities&ids=${chunk.join('|')}&props=labels&format=json&origin=*`;
      try {
        const res = await transportFn(url, { timeoutMs: 8000 });
        if (!res.ok) continue;
        const data = await res.json();
        for (const [id, ent] of Object.entries(data.entities || {})) {
          resolved[id] = pickLabel(ent.labels, id);
        }
      } catch {
        // best-effort fallback
      }
    }

    for (const rel of Object.values(h.sequence || {})) {
      if (rel?.id && resolved[rel.id]) rel.label = resolved[rel.id];
    }
    for (const a of h.ancestry || []) {
      if (a?.id && resolved[a.id]) a.label = resolved[a.id];
    }
    for (const t of h.structure?.trees || []) {
      if (t.type === 'hierarchy') {
        for (const e of t.edges) {
          if (resolved[e.parentId]) e.parent = resolved[e.parentId];
          if (resolved[e.childId]) e.child = resolved[e.childId];
        }
      } else if (t.type === 'flat-collection') {
        if (resolved[t.container]) t.containerLabel = resolved[t.container];
        for (const m of t.members) {
          if (resolved[m.id]) m.label = resolved[m.id];
        }
      }
    }
  }

  async function indexTreeMembers(cacheObj, data) {
    if (!cacheObj || !data?.structure?.trees?.length) return;
    // Store each tree once by its root/container ID, and point every member node to its tree keys
    const nodeToTrees = new Map(); // qid -> Set<treeKey>
    const writes = [];
    for (const t of data.structure.trees) {
      const treeId = t.type === 'hierarchy' ? t.root : t.container;
      if (!treeId) continue;
      const treeKey = `yew:tree:v3:${treeId}`;
      writes.push(cacheObj.set(treeKey, t));
      const members = new Set([treeId]);
      if (t.type === 'hierarchy') {
        for (const e of t.edges || []) {
          if (e.parentId) members.add(e.parentId);
          if (e.childId) members.add(e.childId);
        }
      } else if (t.type === 'flat-collection') {
        for (const m of t.members || []) {
          if (m.id) members.add(m.id);
        }
      }
      for (const id of members) {
        if (!nodeToTrees.has(id)) nodeToTrees.set(id, new Set());
        nodeToTrees.get(id).add(treeKey);
      }
    }
    for (const [id, keys] of nodeToTrees.entries()) {
      writes.push(cacheObj.set(`yew:member:v3:${id}`, Array.from(keys)));
    }
    await Promise.all(writes);
  }

  async function lookupSharedTreeHit(cacheObj, entityId) {
    if (!cacheObj) return null;
    const ptr = await cacheObj.get(`yew:member:v3:${entityId}`);
    if (!ptr?.data?.length) return null;
    const trees = [];
    for (const treeKey of ptr.data) {
      const tHit = await cacheObj.get(treeKey);
      if (tHit?.data) trees.push(tHit.data);
    }
    if (trees.length === 0) return null;
    return {
      ageMs: ptr.ageMs || 0,
      data: {
        entity: entityId,
        sequence: {},
        ancestry: [],
        structure: { trees },
        _meta: { version: 'v2', source: 'cache-stale', endpoints: ['shared-tree'], ageMs: ptr.ageMs || 0, cold: false },
      },
    };
  }

  function scheduleLiveRevalidate(entityId, cacheKey, prevData, onRevalidate, onRevalidateError) {
    const prevSig = JSON.stringify({
      sequence: prevData.sequence,
      ancestry: prevData.ancestry,
      structure: prevData.structure,
    });
    fetchFreshHierarchy(entityId, { forceRefresh: true })
      .then(fresh => {
        if (cache) {
          cache.set(cacheKey, fresh);
          indexTreeMembers(cache, fresh).catch(() => {});
        }
        const nextSig = JSON.stringify({
          sequence: fresh.sequence,
          ancestry: fresh.ancestry,
          structure: fresh.structure,
        });
        fresh._meta = {
          ...(fresh._meta || {}),
          source: nextSig === prevSig ? 'revalidated-same' : 'revalidated-updated',
          cold: false,
        };
        if (onRevalidate) onRevalidate(fresh);
      })
      .catch(err => {
        if (onRevalidateError) onRevalidateError(err);
      });
  }

  async function exploreHierarchy(entityId, { onRevalidate = null, onRevalidateError = null } = {}) {
    const cacheKey = `yew:hierarchy:v5:${entityId}`;
    if (cache) {
      const hit = await cache.get(cacheKey);
      if (hit && hit.fresh) {
        return {
          ...hit.data,
          _meta: { ...(hit.data._meta || {}), source: 'cache-fresh', ageMs: hit.ageMs, cold: false },
        };
      }
      if (hit && hit.stale) {
        // Browser SWR: return IndexedDB copy immediately, force-refresh live in background
        scheduleLiveRevalidate(entityId, cacheKey, hit.data, onRevalidate, onRevalidateError);
        return {
          ...hit.data,
          _meta: { ...(hit.data._meta || {}), source: 'cache-stale', ageMs: hit.ageMs, cold: false },
        };
      }

      // Shared-tree cache hit: another episode/sequel in this same tree was already loaded!
      const sharedHit = await lookupSharedTreeHit(cache, entityId);
      if (sharedHit) {
        scheduleLiveRevalidate(entityId, cacheKey, sharedHit.data, onRevalidate, onRevalidateError);
        return sharedHit.data;
      }
    }

    const fresh = await fetchFreshHierarchy(entityId, { forceRefresh: false });
    if (cache) {
      await cache.set(cacheKey, fresh);
      await indexTreeMembers(cache, fresh);
    }

    // If this came from Cloudflare Edge cache (HIT), immediately revalidate live via ?refresh=1
    // so the user never gets stuck with silently-stale edge data!
    if (fresh._meta?.source === 'edge-stale') {
      fresh._meta = { ...fresh._meta, ageMs: fresh._meta.edgeAgeMs, cold: false };
      scheduleLiveRevalidate(entityId, cacheKey, fresh, onRevalidate, onRevalidateError);
      return fresh;
    }

    fresh._meta = { ...(fresh._meta || {}), cold: true };
    return fresh;
  }

  async function getPropertyClosure(propertyIds) {
    if (!propertyIds || propertyIds.length === 0) return {};
    const sorted = [...new Set(propertyIds)].sort();
    const cacheKey = `yew:propclosure:v2:${sorted.join(',')}`;
    if (cache) {
      const hit = await cache.get(cacheKey);
      if (hit && (hit.fresh || hit.stale)) {
        if (hit.stale) {
          fetchPropertyClosure(sorted).then(fresh => cache.set(cacheKey, fresh)).catch(() => {});
        }
        return hit.data;
      }
    }
    const fresh = await fetchPropertyClosure(sorted);
    if (cache) await cache.set(cacheKey, fresh);
    return fresh;
  }

  async function fetchPropertyClosure(propertyIds) {
    const edgeBase = typeof getEdgeBase === 'function' ? getEdgeBase() : null;
    if (edgeBase && transport) {
      try {
        const res = await transport(`${edgeBase}/property-closure?ids=${encodeURIComponent(propertyIds.join(','))}`, { timeoutMs: 10000 });
        if (res.ok) {
          const data = await res.json();
          if (data && typeof data === 'object' && !data.error) return data;
        }
      } catch {
        // Fallback to direct SPARQL
      }
    }
    const valuesStr = propertyIds.map(id => `wd:${id}`).join(' ');
    const query = `
      SELECT DISTINCT ?property ?parent WHERE {
        VALUES ?property { ${valuesStr} }
        ?property wdt:P31/wdt:P279* ?parent .
      }
    `;
    const { bindings } = await sparql.select(query);
    const closure = {};
    for (const b of bindings) {
      const propId = qidOf(b.property?.value);
      const parentId = qidOf(b.parent?.value);
      if (!propId || !parentId) continue;
      if (!closure[propId]) closure[propId] = new Set();
      closure[propId].add(parentId);
    }
    for (const prop of Object.keys(closure)) {
      closure[prop] = Array.from(closure[prop]);
    }
    return closure;
  }

  return { exploreHierarchy, getPropertyClosure };
}
