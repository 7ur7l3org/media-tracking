// site/js/yew/router.js
// Pure, DOM-free URL parser, slug builder, and partonomy ordinal ref resolver.
// Supports Git-ref-style confluence:
//   - Flat canonical entity:  /modern-family-2009.Q16756
//   - Partonomy ordinal ref:  /modern-family-2009.Q16756/1/1
//   - Legacy query param:     /?id=Q16756 (normalized via replaceState)

const RESERVED_TOP_SEGMENTS = new Set([
  'index.html',
  'queues.html',
  'consumptions.html',
  'settings.html',
  'test.html',
  'api',
  'js',
  'external',
  'schemas',
  'build-info.json',
  'styles.css',
  'opensearch.xml',
]);

export function slugify(text, maxLen = 60) {
  const raw = String(text || '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/['’]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (!raw) return '';
  if (raw.length <= maxLen) return raw;
  return raw.slice(0, maxLen).replace(/-+$/, '');
}

export function extractEntityYear(entity) {
  const claims = entity?.claims;
  if (!claims) return '';
  for (const prop of ['P577', 'P580']) {
    const arr = claims[prop];
    if (!Array.isArray(arr) || !arr.length) continue;
    const t = arr[0]?.mainsnak?.datavalue?.value?.time;
    const m = typeof t === 'string' && t.match(/^[+-]?(\d{4})-/);
    if (m) return m[1];
  }
  return '';
}

export function buildEntitySlug(label, year = '') {
  const base = slugify(label);
  if (!base) return '';
  const y = String(year || '').trim();
  if (y && /^\d{4}$/.test(y) && !base.endsWith(`-${y}`) && base !== y) {
    return `${base}-${y}`;
  }
  return base;
}

export function formatEntityPath(qid, { slug = '', ordinals = [] } = {}) {
  const cleanQid = String(qid || '').trim().toUpperCase();
  if (!cleanQid) return '/';
  const head = slug ? `${slug}.${cleanQid}` : cleanQid;
  const tail = Array.isArray(ordinals) && ordinals.length > 0
    ? '/' + ordinals.map(o => encodeURIComponent(String(o).trim())).join('/')
    : '';
  return `/${head}${tail}`;
}

export function parseRoute(pathname = '/', search = '') {
  const cleanPath = String(pathname || '/');
  const params = new URLSearchParams(String(search || ''));

  // 1. Legacy /?id=... on root or index.html
  if ((cleanPath === '/' || cleanPath === '/index.html') && params.has('id')) {
    const rawId = (params.get('id') || '').trim();
    const qMatch = rawId.match(/^(?:https?:\/\/www\.wikidata\.org\/entity\/)?(Q\d+)$/i);
    if (qMatch) {
      return { kind: 'entity', rootQid: qMatch[1].toUpperCase(), slug: '', ordinals: [], legacy: true };
    }
    if (rawId) {
      return { kind: 'external', raw: rawId, legacy: true };
    }
  }

  // 2. Search query /?q=...
  if ((cleanPath === '/' || cleanPath === '/index.html') && params.has('q')) {
    return { kind: 'search', query: params.get('q') || '' };
  }

  if (cleanPath === '/' || cleanPath === '/index.html') {
    return { kind: 'home' };
  }

  const segments = cleanPath.split('/').filter(Boolean);
  if (segments.length === 0) return { kind: 'home' };

  const first = segments[0];
  if (RESERVED_TOP_SEGMENTS.has(first.toLowerCase())) {
    return { kind: 'reserved', segment: first };
  }

  // 3. Entity or Partonomy ref: /<slug>.Q123[/ord1/ord2...] or /Q123[/ord1/ord2...]
  let decodedFirst = first;
  try { decodedFirst = decodeURIComponent(first); } catch {}
  const m = decodedFirst.match(/^(?:(.+)\.)?(Q\d+)$/i);
  if (m) {
    const slug = m[1] || '';
    const rootQid = m[2].toUpperCase();
    const ordinals = segments.slice(1).map(s => {
      try { return decodeURIComponent(s).trim(); } catch { return s.trim(); }
    }).filter(Boolean);
    return { kind: 'entity', rootQid, slug, ordinals, legacy: false };
  }

  // 4. Prefixed external URL (prepared for Phase 4b magic resolver)
  if (/^https?:$/i.test(first) || /^https?:\/\//i.test(decodedFirst)) {
    const raw = cleanPath.slice(1) + (search || '');
    return { kind: 'external', raw, legacy: false };
  }

  return { kind: 'unknown', raw: cleanPath.slice(1) + (search || '') };
}

function normalizeOrdinal(ord) {
  if (ord === null || ord === undefined) return '';
  return String(ord).trim().toLowerCase();
}

function collectPartonomyGraph(hierarchyData) {
  const byParent = new Map(); // parentId -> Map<childId, { parentId, parentLabel, childId, childLabel, ordinal }>
  const labels = new Map();
  const roots = new Set();

  const addEdge = (parentId, parentLabel, childId, childLabel, ordinal) => {
    if (!parentId || !childId) return;
    if (parentLabel && !labels.has(parentId)) labels.set(parentId, parentLabel);
    if (childLabel && !labels.has(childId)) labels.set(childId, childLabel);
    if (!byParent.has(parentId)) byParent.set(parentId, new Map());
    const childMap = byParent.get(parentId);
    const prev = childMap.get(childId);
    if (!prev || (!prev.ordinal && ordinal)) {
      childMap.set(childId, {
        parentId,
        parentLabel: parentLabel || labels.get(parentId) || parentId,
        childId,
        childLabel: childLabel || labels.get(childId) || childId,
        ordinal: ordinal !== null && ordinal !== undefined ? String(ordinal).trim() : '',
      });
    }
  };

  for (const tree of (hierarchyData?.structure?.trees || [])) {
    if (tree?.type === 'hierarchy' && Array.isArray(tree.edges)) {
      if (tree.root) roots.add(tree.root);
      for (const e of tree.edges) {
        addEdge(e.parentId || e.from, e.parent || '', e.childId || e.to, e.child || '', e.ordinal);
      }
    } else if (tree?.type === 'flat-collection' && tree.container && Array.isArray(tree.members)) {
      roots.add(tree.container);
      for (const m of tree.members) {
        addEdge(tree.container, tree.containerLabel || '', m.id, m.label || m.title || '', m.ordinal);
      }
    }
  }

  // Also support generic { structure: { edges, nodes } } shape (e.g. unit tests)
  const nodes = hierarchyData?.structure?.nodes || {};
  for (const [id, n] of Object.entries(nodes)) {
    if (n?.label && !labels.has(id)) labels.set(id, n.label);
  }
  for (const e of (hierarchyData?.structure?.edges || [])) {
    addEdge(e.parentId || e.from, e.parent || nodes[e.from]?.label || '', e.childId || e.to, e.child || nodes[e.to]?.label || '', e.ordinal);
  }

  // Also read ancestry labels if available
  for (const a of (hierarchyData?.ancestry || [])) {
    if (a?.id && a?.label && !labels.has(a.id)) labels.set(a.id, a.label);
  }

  // Flatten child maps into sorted arrays
  const flatByParent = new Map();
  for (const [pid, cmap] of byParent.entries()) {
    flatByParent.set(pid, Array.from(cmap.values()));
  }
  return { byParent: flatByParent, labels, roots };
}

/**
 * Resolves a sequence of partonomy ordinal segments starting from `rootQid`
 * against the structure returned by `hierarchy.js` (`exploreHierarchy`).
 */
export function resolvePartonomyPath(hierarchyData, rootQid, ordinals = []) {
  const cleanRoot = String(rootQid || '').toUpperCase();
  if (!Array.isArray(ordinals) || ordinals.length === 0) {
    return { status: 'ok', qid: cleanRoot, resolvedChain: [cleanRoot] };
  }

  const { byParent, labels } = collectPartonomyGraph(hierarchyData);
  let current = cleanRoot;
  const resolvedChain = [cleanRoot];
  const canonicalSegments = [];

  for (const seg of ordinals) {
    const targetOrd = normalizeOrdinal(seg);
    const targetSlug = slugify(seg);
    const qidSegMatch = String(seg || '').match(/^(?:.+\.)?(Q\d+)$/i);
    const children = byParent.get(current) || [];
    // 1. Explicit QID segment (e.g. my-hero-academia-vigilantes.Q131534559)
    // 2. Exact P1545 ordinal match
    // 3. Fallback to slugified child label match
    let matches = qidSegMatch
      ? children.filter(e => e.childId.toUpperCase() === qidSegMatch[1].toUpperCase())
      : [];
    if (matches.length === 0) {
      matches = children.filter(e => e.ordinal && normalizeOrdinal(e.ordinal) === targetOrd);
    }
    if (matches.length === 0 && targetSlug) {
      matches = children.filter(e => slugify(e.childLabel) === targetSlug);
    }

    if (matches.length === 1) {
      const m = matches[0];
      current = m.childId;
      resolvedChain.push(current);
      // Disambiguate colliding unordered sibling slugs with .Q<id>
      const baseSlug = slugify(m.childLabel);
      const slugCollides = !m.ordinal && baseSlug && children.filter(c => !c.ordinal && slugify(c.childLabel) === baseSlug).length > 1;
      canonicalSegments.push(m.ordinal || (slugCollides ? `${baseSlug}.${m.childId}` : baseSlug) || seg);
      continue;
    }

    if (matches.length > 1) {
      return {
        status: 'ambiguous',
        parentQid: current,
        parentLabel: labels.get(current) || current,
        segment: seg,
        candidates: matches.map(e => ({
          qid: e.childId,
          label: e.childLabel || labels.get(e.childId) || e.childId,
          ordinal: e.ordinal,
        })),
        resolvedChain,
      };
    }

    return {
      status: 'missing',
      parentQid: current,
      parentLabel: labels.get(current) || current,
      segment: seg,
      children: children.map(e => ({
        qid: e.childId,
        label: e.childLabel || labels.get(e.childId) || e.childId,
        ordinal: e.ordinal,
      })),
      resolvedChain,
    };
  }

  return {
    status: 'ok',
    qid: current,
    rootLabel: labels.get(cleanRoot) || '',
    resolvedChain,
    canonicalSegments,
  };
}

/**
 * Computes all valid ancestor -> ... -> targetQid partonomy ordinal refs from `hierarchyData`
 * by walking upward from `targetQid` along incoming edges that have a non-empty ordinal.
 * Works even when a higher franchise root has no ordinal (e.g. Big Bang Theory franchise -> show -> s1 -> e17).
 * Returns refs sorted deepest-chain-first (e.g. show/1/17 before season/17).
 */
export function computePartonomyRefs(hierarchyData, targetQid) {
  const target = String(targetQid || '').toUpperCase();
  const { byParent, labels } = collectPartonomyGraph(hierarchyData);
  if (byParent.size === 0) return [];

  // Build reverse index: childId -> [{ parentId, parentLabel, segment }]
  // Uses P1545 ordinal when available, falling back to slugified child label (with .Q<id> if colliding siblings share that slug).
  const byChild = new Map();
  for (const [pid, kids] of byParent.entries()) {
    const slugCounts = new Map();
    for (const e of kids) {
      if (!e.ordinal) {
        const s = slugify(e.childLabel);
        if (s) slugCounts.set(s, (slugCounts.get(s) || 0) + 1);
      }
    }
    for (const e of kids) {
      const baseSlug = slugify(e.childLabel);
      const seg = e.ordinal || (baseSlug ? (slugCounts.get(baseSlug) > 1 ? `${baseSlug}.${e.childId}` : baseSlug) : '');
      if (!seg) continue;
      if (!byChild.has(e.childId)) byChild.set(e.childId, []);
      byChild.get(e.childId).push({
        parentId: pid,
        parentLabel: e.parentLabel || labels.get(pid) || pid,
        segment: seg,
      });
    }
  }

  const results = [];
  const seenPaths = new Set();

  function walkUp(currId, revSegments, visited) {
    if (revSegments.length >= 6) return;
    const parents = byChild.get(currId) || [];
    for (const p of parents) {
      if (visited.has(p.parentId)) continue;
      const nextRev = [...revSegments, p.segment];
      const ordinals = [...nextRev].reverse();
      const rootLabel = p.parentLabel || labels.get(p.parentId) || '';
      const rootSlug = buildEntitySlug(rootLabel);
      const path = formatEntityPath(p.parentId, { slug: rootSlug, ordinals });
      if (!seenPaths.has(path)) {
        seenPaths.add(path);
        results.push({
          rootQid: p.parentId,
          rootLabel: rootLabel || p.parentId,
          rootSlug,
          ordinals,
          path,
        });
      }
      visited.add(p.parentId);
      walkUp(p.parentId, nextRev, visited);
      visited.delete(p.parentId);
    }
  }

  walkUp(target, [], new Set([target]));
  // Sort most-specific (closest parent, fewest hops) -> least-specific (highest ancestor)
  results.sort((a, b) => a.ordinals.length - b.ordinals.length || a.path.localeCompare(b.path));
  return results;
}
