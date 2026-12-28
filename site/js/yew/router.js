// site/js/yew/router.js
// Pure, DOM-free URL parser, slug builder, and partonomy ordinal ref resolver.
// Supports Git-ref-style confluence:
//   - Flat canonical entity:  /modern-family-2009.Q16756
//   - Partonomy ordinal ref:  /modern-family-2009.Q16756/1/1
//   - Legacy query param:     /?id=Q16756 (normalized via replaceState)

const RESERVED_TOP_SEGMENTS = new Set([
  'index.html',
  'queues.html',
  'queues',
  'consumptions.html',
  'consumptions',
  'settings.html',
  'settings',
  'test.html',
  'test',
  'random',
  'api',
  'js',
  'external',
  'schemas',
  'build-info.json',
  'styles.css',
  'opensearch.xml',
  'robots.txt',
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

function parseWdDate(claimArr) {
  if (!Array.isArray(claimArr) || !claimArr.length) return null;
  const t = claimArr[0]?.mainsnak?.datavalue?.value?.time;
  if (typeof t !== 'string') return null;
  const m = t.match(/^[+-]?(\d{4})-(\d{2})-(\d{2})/);
  if (!m) return null;
  const [, y, mo, d] = m;
  const full = (mo !== '00' && d !== '00') ? `${y}-${mo}-${d}` : (mo !== '00' ? `${y}-${mo}` : y);
  return { year: y, full };
}

/**
 * Extracts a concise Hero year/range badge + Wikidata property provenance tooltip:
 *  - P577 (publication date) -> "2021"
 *  - P580 (start time) only  -> "2022–"
 *  - P580 + P582 (end time)  -> "2004–2012" (or "2004" if same year)
 */
export function extractEntityDateBadge(entity) {
  const claims = entity?.claims;
  if (!claims) return null;
  const pub = parseWdDate(claims.P577);
  if (pub) {
    return { text: pub.year, title: `publication date (P577): ${pub.full}`, prop: 'P577' };
  }
  const start = parseWdDate(claims.P580);
  if (start) {
    const end = parseWdDate(claims.P582);
    if (end) {
      const text = start.year === end.year ? start.year : `${start.year}–${end.year}`;
      return { text, title: `start time (P580): ${start.full} · end time (P582): ${end.full}`, prop: 'P580' };
    }
    return { text: `${start.year}–`, title: `start time (P580): ${start.full}`, prop: 'P580' };
  }
  return null;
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

export function formatQueuePath({ owner = '', repo = '', queueName = '' } = {}) {
  const q = String(queueName || '').trim();
  if (!q) return '/queues';
  const o = String(owner || '').trim();
  const r = String(repo || '').trim();
  if (o && r) {
    return `/queues/${encodeURIComponent(o)}/${encodeURIComponent(r)}/${encodeURIComponent(q)}`;
  }
  return `/queues/${encodeURIComponent(q)}`;
}

export function parseQueueRoute(pathname = '/queues', search = '') {
  const cleanPath = String(pathname || '/queues').replace(/\/+$/, '') || '/';
  const params = new URLSearchParams(String(search || ''));
  const safeDecode = (s) => { try { return decodeURIComponent(s); } catch { return s; } };

  if (cleanPath === '/queues' || cleanPath === '/queues.html') {
    const q = (params.get('queue') || '').trim();
    const repo = (params.get('repo') || '').trim();
    if (q) {
      return { kind: 'queue', owner: '', repo: '', repoSlug: repo, queueName: q, legacy: true };
    }
    return { kind: 'queues-index', repoSlug: repo };
  }

  if (cleanPath.startsWith('/queues/')) {
    const segs = cleanPath.slice('/queues/'.length).split('/').filter(Boolean).map(safeDecode);
    if (segs.length >= 3) {
      const [owner, repo, ...rest] = segs;
      const queueName = rest.join('/');
      return { kind: 'queue', owner, repo, repoSlug: `${owner}__${repo}`, queueName, legacy: false };
    }
    if (segs.length === 1) {
      const repo = (params.get('repo') || '').trim();
      return { kind: 'queue', owner: '', repo: '', repoSlug: repo, queueName: segs[0], legacy: false };
    }
  }
  return { kind: 'queues-index', repoSlug: '' };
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

  // 2. Search query /?q=... or /?magic=...
  if ((cleanPath === '/' || cleanPath === '/index.html') && params.has('q')) {
    return { kind: 'search', query: params.get('q') || '' };
  }
  if ((cleanPath === '/' || cleanPath === '/index.html') && params.has('magic')) {
    return { kind: 'magic', raw: (params.get('magic') || '').trim() };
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

  // 4. Explicit /magic/<anything> route
  if (first.toLowerCase() === 'magic') {
    const rest = cleanPath.replace(/^\/magic\/?/i, '') + (search || '');
    let decoded = rest;
    try { decoded = decodeURIComponent(rest); } catch {}
    return { kind: 'magic', raw: decoded.trim() };
  }

  // 5. Prefixed external URL (e.g. /https://www.imdb.com/title/tt0168366 or /https:/...)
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

const _disambigCache = new Map(); // qid -> { type, typeSlug, year }

export function findCollidingSiblingQids(hierarchyData) {
  const { byParent } = collectPartonomyGraph(hierarchyData);
  const colliding = new Set();
  for (const kids of byParent.values()) {
    const groups = new Map();
    for (const e of kids) {
      if (e.ordinal) continue;
      const s = slugify(e.childLabel);
      if (!s) continue;
      if (!groups.has(s)) groups.set(s, []);
      groups.get(s).push(e.childId);
    }
    for (const ids of groups.values()) {
      if (ids.length > 1) ids.forEach(id => colliding.add(id));
    }
  }
  return Array.from(colliding);
}

export async function fetchDisambigMap(qids = [], fetchFn = (typeof fetch === 'function' ? fetch : null)) {
  const out = {};
  const missing = [];
  for (const q of (Array.isArray(qids) ? qids : [])) {
    if (!q) continue;
    if (_disambigCache.has(q)) out[q] = _disambigCache.get(q);
    else missing.push(q);
  }
  if (missing.length === 0 || !fetchFn) return out;

  try {
    const batch = missing.slice(0, 50);
    const r1 = await fetchFn(
      `https://www.wikidata.org/w/api.php?action=wbgetentities&ids=${batch.join('|')}&props=claims&format=json&origin=*`
    );
    if (!r1.ok) return out;
    const d1 = await r1.json();
    const p31ByQid = new Map();
    const yearByQid = new Map();
    const allP31s = new Set();
    for (const q of batch) {
      const ent = d1?.entities?.[q];
      if (!ent) continue;
      const p31 = ent.claims?.P31?.[0]?.mainsnak?.datavalue?.value?.id || '';
      if (p31) {
        p31ByQid.set(q, p31);
        allP31s.add(p31);
      }
      yearByQid.set(q, extractEntityYear(ent));
    }
    const p31Labels = {};
    if (allP31s.size > 0) {
      const r2 = await fetchFn(
        `https://www.wikidata.org/w/api.php?action=wbgetentities&ids=${Array.from(allP31s).join('|')}&props=labels&languages=en|mul&format=json&origin=*`
      );
      if (r2.ok) {
        const d2 = await r2.json();
        for (const p of allP31s) {
          const e = d2?.entities?.[p];
          p31Labels[p] = e?.labels?.en?.value || e?.labels?.mul?.value || '';
        }
      }
    }
    for (const q of batch) {
      const p31 = p31ByQid.get(q) || '';
      const type = p31 ? (p31Labels[p31] || '') : '';
      const info = { type, typeSlug: slugify(type), year: yearByQid.get(q) || '' };
      _disambigCache.set(q, info);
      out[q] = info;
    }
  } catch {}
  return out;
}

function pickDisambiguatedSegment(edge, collidingSiblings, disambigMap = {}) {
  const baseSlug = slugify(edge.childLabel);
  if (edge.ordinal) return edge.ordinal;
  if (!baseSlug) return edge.childId;
  if (!collidingSiblings || collidingSiblings.length <= 1) return baseSlug;

  const info = disambigMap?.[edge.childId];
  const siblingInfos = collidingSiblings.map(c => ({ id: c.childId, info: disambigMap?.[c.childId] || {} }));

  // 1. Try ~<typeSlug> if unique among colliding siblings
  if (info?.typeSlug) {
    const sameType = siblingInfos.filter(s => s.info.typeSlug === info.typeSlug);
    if (sameType.length === 1) return `${baseSlug}~${info.typeSlug}`;
  }
  // 2. Try ~<year> if unique among colliding siblings
  if (info?.year) {
    const sameYear = siblingInfos.filter(s => s.info.year === info.year);
    if (sameYear.length === 1) return `${baseSlug}~${info.year}`;
  }
  // 3. Try ~<typeSlug>~<year> if unique
  if (info?.typeSlug && info?.year) {
    const sameBoth = siblingInfos.filter(s => s.info.typeSlug === info.typeSlug && s.info.year === info.year);
    if (sameBoth.length === 1) return `${baseSlug}~${info.typeSlug}~${info.year}`;
  }
  // 4. Last resort: .Q<id>
  return `${baseSlug}.${edge.childId}`;
}

/**
 * Resolves a sequence of partonomy ordinal/slug segments starting from `rootQid`
 * against the structure returned by `hierarchy.js` (`exploreHierarchy`).
 */
export function resolvePartonomyPath(hierarchyData, rootQid, ordinals = [], disambigMap = {}) {
  const cleanRoot = String(rootQid || '').toUpperCase();
  if (!Array.isArray(ordinals) || ordinals.length === 0) {
    return { status: 'ok', qid: cleanRoot, resolvedChain: [cleanRoot] };
  }

  const { byParent, labels } = collectPartonomyGraph(hierarchyData);
  let current = cleanRoot;
  const resolvedChain = [cleanRoot];
  const canonicalSegments = [];

  for (const seg of ordinals) {
    const rawSeg = String(seg || '').trim();
    const targetOrd = normalizeOrdinal(rawSeg);
    const qidSegMatch = rawSeg.match(/^(?:.+\.)?(Q\d+)$/i);
    const tildeParts = rawSeg.split('~').map(s => slugify(s)).filter(Boolean);
    const baseTargetSlug = tildeParts[0] || slugify(rawSeg);
    const hints = tildeParts.slice(1);
    const children = byParent.get(current) || [];

    // 1. Explicit QID segment (e.g. my-hero-academia-vigilantes.Q131534559)
    // 2. Exact P1545 ordinal match
    // 3. Slugified child label match (+ optional ~<type> / ~<year> disambiguator hints)
    let matches = qidSegMatch
      ? children.filter(e => e.childId.toUpperCase() === qidSegMatch[1].toUpperCase())
      : [];
    if (matches.length === 0) {
      matches = children.filter(e => e.ordinal && normalizeOrdinal(e.ordinal) === targetOrd);
    }
    if (matches.length === 0 && baseTargetSlug) {
      let slugMatches = children.filter(e => slugify(e.childLabel) === baseTargetSlug);
      if (slugMatches.length > 0 && hints.length > 0) {
        const filtered = slugMatches.filter(e => {
          const info = disambigMap?.[e.childId] || {};
          return hints.every(h =>
            (info.year && info.year === h) ||
            (info.typeSlug && (info.typeSlug === h || info.typeSlug.startsWith(h)))
          );
        });
        if (filtered.length > 0) slugMatches = filtered;
      }
      matches = slugMatches;
    }

    if (matches.length === 1) {
      const m = matches[0];
      current = m.childId;
      resolvedChain.push(current);
      const baseSlug = slugify(m.childLabel);
      const collidingSibs = !m.ordinal && baseSlug
        ? children.filter(c => !c.ordinal && slugify(c.childLabel) === baseSlug)
        : [];
      canonicalSegments.push(pickDisambiguatedSegment(m, collidingSibs, disambigMap));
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
 * Computes all valid ancestor -> ... -> targetQid partonomy refs from `hierarchyData`
 * by walking upward from `targetQid` along incoming edges.
 * Uses P1545 ordinal when available; unordered edges use slugified title with
 * `~<type>` -> `~<year>` -> `.Q<id>` disambiguation on sibling collision.
 */
export function computePartonomyRefs(hierarchyData, targetQid, disambigMap = {}) {
  const target = String(targetQid || '').toUpperCase();
  const { byParent, labels } = collectPartonomyGraph(hierarchyData);
  if (byParent.size === 0) return [];

  const byChild = new Map();
  for (const [pid, kids] of byParent.entries()) {
    const slugGroups = new Map();
    for (const e of kids) {
      if (!e.ordinal) {
        const s = slugify(e.childLabel);
        if (s) {
          if (!slugGroups.has(s)) slugGroups.set(s, []);
          slugGroups.get(s).push(e);
        }
      }
    }
    for (const e of kids) {
      const baseSlug = slugify(e.childLabel);
      const collidingSibs = !e.ordinal && baseSlug ? (slugGroups.get(baseSlug) || []) : [];
      const seg = pickDisambiguatedSegment(e, collidingSibs, disambigMap);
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
      const rootYear = hierarchyData?.structure?.disambig?.[p.parentId]?.year || disambigMap?.[p.parentId]?.year || '';
      const rootSlug = buildEntitySlug(rootLabel, rootYear);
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
