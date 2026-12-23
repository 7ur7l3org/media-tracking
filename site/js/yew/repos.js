// site/js/yew/repos.js
// Pure, DOM-free multi-content-repo manifest normalization, recursive DAG resolver,
// and unified tracking roll-up builder. Safe to run in browser, Worker, or Deno tests.

export const DEFAULT_TRACKING_FILE = 'ueue-media-tracking.json';
export const MAX_DAG_DEPTH = 6;

export function normalizeRepoUrl(rawUrl) {
  const s = String(rawUrl || '').trim();
  if (!s) return '';
  try {
    const u = new URL(s);
    const cleanPath = u.pathname.replace(/\/+$/, '').replace(/\.git$/i, '');
    return `${u.protocol}//${u.host}${cleanPath}`;
  } catch {
    return s.replace(/\/+$/, '').replace(/\.git$/i, '');
  }
}

export function canonicalRepoKey(rawUrl) {
  return normalizeRepoUrl(rawUrl).toLowerCase();
}

export function parseRepoUrl(rawUrl) {
  const url = normalizeRepoUrl(rawUrl);
  if (!url) throw new Error('Empty repository URL');
  const u = new URL(url);
  const parts = u.pathname.split('/').filter(Boolean);
  if (parts.length < 2) throw new Error(`Invalid repository URL: ${rawUrl}`);
  const owner = parts[0];
  const repo = parts[1];
  const slug = `${owner}__${repo}`.replace(/[^a-zA-Z0-9._-]/g, '_');
  return { host: u.host.toLowerCase(), owner, repo, slug, url };
}

export function normalizeImportEntry(entry, { inheritedMode = 'rw', depth = 0, importedBy = 'root' } = {}) {
  if (!entry) return null;
  const rawObj = typeof entry === 'string' ? { url: entry } : entry;
  if (!rawObj.url || rawObj.enabled === false) return null;
  const parsed = parseRepoUrl(rawObj.url);
  const effectiveMode = (inheritedMode === 'ro' || rawObj.mode === 'ro') ? 'ro' : 'rw';
  return {
    url: parsed.url,
    key: canonicalRepoKey(parsed.url),
    host: parsed.host,
    owner: parsed.owner,
    repo: parsed.repo,
    slug: parsed.slug,
    branch: typeof rawObj.branch === 'string' ? rawObj.branch.trim() : '',
    label: typeof rawObj.label === 'string' ? rawObj.label.trim() : parsed.repo,
    mode: effectiveMode,
    file: (typeof rawObj.file === 'string' && rawObj.file.trim()) ? rawObj.file.trim() : DEFAULT_TRACKING_FILE,
    authorName: typeof rawObj.authorName === 'string' ? rawObj.authorName.trim() : '',
    enabled: true,
    depth,
    importedBy,
  };
}

/**
 * Resolves a recursive repository import DAG starting from `rootImports`.
 *
 * @param {object} opts
 * @param {Array} opts.rootImports - Root `imports` array from account settings ueue-config.json
 * @param {(repoDesc: object) => Promise<object|null>} opts.readRepoConfig - Reads a repo's ueue-config.json (if any)
 * @param {string} [opts.rootKey] - Optional canonical URL key of the root settings repo (prevents self-import cycles)
 * @param {number} [opts.maxDepth=6]
 * @returns {Promise<{ repos: Array<object>, edges: Array<{from:string,to:string}>, cycles: Array<{from:string,to:string}> }>}
 */
export async function resolveRepoDag({ rootImports = [], readRepoConfig, rootKey = '', maxDepth = MAX_DAG_DEPTH, concurrency = 6 } = {}) {
  const visited = new Set();
  if (rootKey) visited.add(rootKey.toLowerCase());

  const repos = [];
  const edges = [];
  const cycles = [];
  const queue = [];

  for (const raw of (Array.isArray(rootImports) ? rootImports : [])) {
    let desc;
    try { desc = normalizeImportEntry(raw, { inheritedMode: 'rw', depth: 0, importedBy: 'root' }); } catch { continue; }
    if (!desc) continue;
    if (visited.has(desc.key)) {
      cycles.push({ from: 'root', to: desc.url });
      continue;
    }
    visited.add(desc.key);
    edges.push({ from: 'root', to: desc.url });
    repos.push(desc);
    queue.push(desc);
  }

  const maxConc = Math.max(1, Number(concurrency) || 6);

  while (queue.length > 0) {
    // Drain the entire current BFS level and fetch/read all repos at this depth in parallel (bounded concurrency),
    // then process their child imports in deterministic BFS order.
    const level = queue.splice(0, queue.length);
    const results = new Array(level.length).fill(null);

    if (typeof readRepoConfig === 'function') {
      let nextIdx = 0;
      const workerCount = Math.min(maxConc, level.length);
      await Promise.all(Array.from({ length: workerCount }, async () => {
        while (nextIdx < level.length) {
          const idx = nextIdx++;
          const current = level[idx];
          if (current.depth >= maxDepth) continue;
          try {
            results[idx] = await readRepoConfig(current);
          } catch {
            results[idx] = null;
          }
        }
      }));
    }

    for (let i = 0; i < level.length; i++) {
      const current = level[i];
      if (current.depth >= maxDepth) continue;
      const childCfg = results[i];
      const childImports = Array.isArray(childCfg?.imports) ? childCfg.imports : [];
      for (const raw of childImports) {
        let child;
        try {
          child = normalizeImportEntry(raw, {
            inheritedMode: current.mode,
            depth: current.depth + 1,
            importedBy: current.url,
          });
        } catch {
          continue;
        }
        if (!child) continue;
        if (visited.has(child.key)) {
          cycles.push({ from: current.url, to: child.url });
          continue;
        }
        visited.add(child.key);
        edges.push({ from: current.url, to: child.url });
        repos.push(child);
        queue.push(child);
      }
    }
  }

  return { repos, edges, cycles };
}

/**
 * Merges multiple content repositories' tracking JSON documents into a single
 * unified read-only roll-up structure, preserving source repo provenance (`_repo`,
 * `_repoLabel`, `_repoMode`, `_rawIndex`) on every consumption & queue vote.
 *
 * @param {Array<{ repo: object, doc: object }>} repoDocs
 */
export function mergeContentRepos(repoDocs = []) {
  const media = {};
  const queueSet = new Set();
  const queueOwners = {}; // queueName -> Set<repoSlug>
  const repoStats = [];

  for (const item of repoDocs) {
    const repo = item?.repo;
    const doc = item?.doc;
    if (!repo || !doc || typeof doc !== 'object') continue;

    const slug = repo.slug;
    const badgeLabel = typeof repo.label === 'string' ? repo.label : (repo.repo || slug);
    const displayLabel = badgeLabel || repo.repo || slug;
    const mode = repo.mode === 'ro' ? 'ro' : 'rw';

    let itemCount = 0;
    let consumptionCount = 0;
    let voteCount = 0;

    // 1. Declared queues in meta.queues
    const declaredQueues = Array.isArray(doc.meta?.queues) ? doc.meta.queues : [];
    for (const qName of declaredQueues) {
      if (!qName) continue;
      queueSet.add(qName);
      if (!queueOwners[qName]) queueOwners[qName] = new Set();
      queueOwners[qName].add(slug);
    }

    // 2. Media records
    const srcMedia = (doc.media && typeof doc.media === 'object') ? doc.media : {};
    for (const [key, rec] of Object.entries(srcMedia)) {
      if (!rec || typeof rec !== 'object') continue;
      itemCount++;
      if (!media[key]) {
        media[key] = {
          meta: {
            title: rec.meta?.title || '',
            description: rec.meta?.description || '',
          },
          notes: rec.notes || '',
          consumptions: [],
          'queue-votes': {},
        };
      } else {
        if (!media[key].meta.title && rec.meta?.title) media[key].meta.title = rec.meta.title;
        if (!media[key].meta.description && rec.meta?.description) media[key].meta.description = rec.meta.description;
        if (rec.notes) {
          media[key].notes = media[key].notes ? `${media[key].notes}\n[${displayLabel}] ${rec.notes}` : rec.notes;
        }
      }

      if (Array.isArray(rec.consumptions)) {
        rec.consumptions.forEach((c, idx) => {
          if (!c || typeof c !== 'object') return;
          consumptionCount++;
          media[key].consumptions.push({
            ...c,
            _repo: slug,
            _repoLabel: badgeLabel,
            _repoMode: mode,
            _rawIndex: idx,
          });
        });
      }

      const qVotes = rec['queue-votes'];
      if (qVotes && typeof qVotes === 'object') {
        for (const [qName, arr] of Object.entries(qVotes)) {
          if (!Array.isArray(arr) || arr.length === 0) continue;
          queueSet.add(qName);
          if (!queueOwners[qName]) queueOwners[qName] = new Set();
          queueOwners[qName].add(slug);
          if (!media[key]['queue-votes'][qName]) {
            media[key]['queue-votes'][qName] = [];
          }
          arr.forEach((v, idx) => {
            if (!v || typeof v !== 'object') return;
            voteCount++;
            media[key]['queue-votes'][qName].push({
              ...v,
              _repo: slug,
              _repoLabel: badgeLabel,
              _repoMode: mode,
              _rawIndex: idx,
              _queueName: qName,
            });
          });
        }
      }
    }

    repoStats.push({
      slug,
      url: repo.url,
      label: displayLabel,
      mode,
      branch: repo.branch || '',
      file: repo.file || DEFAULT_TRACKING_FILE,
      authorName: repo.authorName || '',
      depth: repo.depth || 0,
      importedBy: repo.importedBy || 'root',
      itemCount,
      consumptionCount,
      voteCount,
    });
  }

  // Sort merged consumptions & queue votes chronologically (oldest -> newest) for deterministic display
  for (const rec of Object.values(media)) {
    if (rec.consumptions.length > 1) {
      rec.consumptions.sort((a, b) => String(a.when || '').localeCompare(String(b.when || '')));
    }
    for (const arr of Object.values(rec['queue-votes'])) {
      if (arr.length > 1) {
        arr.sort((a, b) => String(a.when || '').localeCompare(String(b.when || '')));
      }
    }
  }

  const queueOwnersObj = {};
  for (const [q, set] of Object.entries(queueOwners)) {
    queueOwnersObj[q] = Array.from(set);
  }

  return {
    media,
    meta: {
      queues: Array.from(queueSet),
      queueOwners: queueOwnersObj,
      repos: repoStats,
    },
  };
}
