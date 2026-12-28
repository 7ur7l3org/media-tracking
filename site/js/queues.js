/* js/queues.js */
// Renders:
//   - /queues                              -> Overview grid of all distinct (repo, queue) cards
//   - /queues/<owner>/<repo>/<queue-name>  -> Dedicated per-queue page (sort, filter, covers, quick actions)
//   - /queues/<queue-name> or ?queue=...   -> Direct match or multi-repo disambiguation

document.addEventListener('DOMContentLoaded', () => {
  const VALID_SORTS = new Set(['votes', 'recent', 'oldest', 'title']);
  const VALID_VIEWS = new Set(['cards', 'list']);
  const VALID_SIZES = new Set(['s', 'm', 'l']);
  const QUEUE_VIEW_KEY = 'ueue.queueView';
  const QUEUE_SIZE_KEY = 'ueue.queueSize';

  // In-memory per-QID P136 genre map + session ontology tree (no localStorage persistence, no server cache of private QIDs)
  const itemGenresMap = new Map(); // qid -> string[] (direct P136 genre QIDs)
  const genreLabelsMap = new Map(); // genreQid -> string
  let genreOntologyNodes = null; // Array<[id, label, parentId, ...]>
  let genreOntologyPromise = null;
  let genreFetchInFlight = null;

  function slugifyQidParam(qid, label) {
    const slug = String(label || '')
      .normalize('NFKD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 64);
    return (slug && slug !== qid.toLowerCase()) ? `${slug}.${qid}` : qid;
  }

  async function ensureGenreOntology() {
    if (Array.isArray(genreOntologyNodes)) return genreOntologyNodes;
    if (genreOntologyPromise) return genreOntologyPromise;
    genreOntologyPromise = (async () => {
      try {
        const res = await fetch('/api/yew/home?section=ontology-tree&axis=genre');
        if (!res.ok) return [];
        const data = await res.json();
        genreOntologyNodes = Array.isArray(data?.nodes) ? data.nodes : [];
        for (const n of genreOntologyNodes) {
          if (n?.[0] && n?.[1] && !genreLabelsMap.has(n[0])) genreLabelsMap.set(n[0], n[1]);
        }
        return genreOntologyNodes;
      } catch {
        return [];
      } finally {
        genreOntologyPromise = null;
      }
    })();
    return genreOntologyPromise;
  }

  async function fetchMissingItemGenres(qids) {
    const missing = Array.from(new Set(qids.filter(q => /^Q\d+$/.test(q) && !itemGenresMap.has(q))));
    if (missing.length === 0) return false;
    if (!window.yew?.sparql?.select) {
      await new Promise((resolve) => {
        if (window.yew?.sparql?.select) return resolve();
        window.addEventListener('ueue:yewReady', () => resolve(), { once: true });
      });
    }
    const sparql = window.yew?.sparql;
    if (!sparql?.select) return false;

    const t0 = Date.now();
    const CHUNK = 150;
    const chunks = [];
    for (let i = 0; i < missing.length; i += CHUNK) chunks.push(missing.slice(i, i + CHUNK));

    window.yew?.debug?.recordSlot?.('genres', { status: 'loading', detail: `${missing.length} qids (${chunks.length} batch)` });
    const results = await Promise.all(chunks.map(async (batch) => {
      const vals = batch.map(q => `wd:${q}`).join(' ');
      const q = `SELECT ?item ?g ?gLabel WHERE {\n  VALUES ?item { ${vals} }\n  ?item wdt:P136 ?g .\n  ?g rdfs:label ?gLabel .\n  FILTER(LANG(?gLabel) = "en")\n}`;
      try {
        return await sparql.select(q);
      } catch {
        return { bindings: [] };
      }
    }));

    const foundByItem = new Map();
    for (const qid of missing) foundByItem.set(qid, new Set());
    for (const r of results) {
      for (const b of (r?.bindings || [])) {
        const qid = b.item?.value?.split('/').pop() || '';
        const gid = b.g?.value?.split('/').pop() || '';
        const lbl = b.gLabel?.value || '';
        if (!/^Q\d+$/.test(qid) || !/^Q\d+$/.test(gid)) continue;
        if (!foundByItem.has(qid)) foundByItem.set(qid, new Set());
        foundByItem.get(qid).add(gid);
        if (lbl) genreLabelsMap.set(gid, lbl);
      }
    }
    for (const [qid, set] of foundByItem.entries()) {
      itemGenresMap.set(qid, Array.from(set));
    }
    const dt = Date.now() - t0;
    window.yew?.debug?.logOp?.(`GENRES fetched ${missing.length} qids (${chunks.length} batch) in ${dt}ms`);
    window.yew?.debug?.recordSlot?.('genres', { status: 'ok', durationMs: dt, detail: `${missing.length} qids` });
    return true;
  }

  function buildQueueGenreTree(items, ontologyNodes) {
    const parentOf = new Map();
    const labelOf = new Map(genreLabelsMap);
    for (const n of (ontologyNodes || [])) {
      const id = n?.[0];
      const label = n?.[1];
      const parentId = n?.[2] || '';
      if (!id) continue;
      if (label) labelOf.set(id, label);
      if (parentId && parentId !== id) parentOf.set(id, parentId);
    }

    const nodeItems = new Map(); // genreQid -> Set<itemQid>
    const itemAllGenres = new Map(); // itemQid -> Set<genreQid> (direct + ancestors)
    const addNodeItem = (gid, qid) => {
      if (!nodeItems.has(gid)) nodeItems.set(gid, new Set());
      nodeItems.get(gid).add(qid);
    };

    for (const it of items) {
      if (!it.isQid) continue;
      const direct = itemGenresMap.get(it.qid) || [];
      const allSet = new Set();
      const countInTree = it.consumedCount === 0;
      for (const g of direct) {
        let cur = g;
        const seen = new Set();
        while (cur && !seen.has(cur)) {
          seen.add(cur);
          allSet.add(cur);
          if (countInTree) addNodeItem(cur, it.qid);
          cur = parentOf.get(cur) || '';
        }
      }
      itemAllGenres.set(it.qid, allSet);
    }

    const byId = new Map();
    for (const [gid, set] of nodeItems.entries()) {
      if (set.size === 0) continue;
      byId.set(gid, {
        id: gid,
        label: labelOf.get(gid) || gid,
        parentId: parentOf.get(gid) || '',
        count: set.size,
        children: [],
      });
    }

    const roots = [];
    for (const node of byId.values()) {
      if (node.parentId && byId.has(node.parentId)) {
        byId.get(node.parentId).children.push(node);
      } else {
        roots.push(node);
      }
    }

    const sortNodes = (arr) => {
      arr.sort((a, b) => (b.count - a.count) || a.label.localeCompare(b.label));
      for (const n of arr) sortNodes(n.children);
    };
    sortNodes(roots);

    return { roots, byId, nodeItems, itemAllGenres };
  }

  function readGenresFromUrl() {
    const sp = new URLSearchParams(location.search || '');
    const out = new Set();
    for (const raw of sp.getAll('genre')) {
      for (const part of raw.split(',')) {
        const m = part.trim().match(/(?:^|\.)(Q\d+)$/i);
        if (m) out.add(m[1].toUpperCase());
      }
    }
    return out;
  }

  function syncGenresToUrl(genreSet) {
    try {
      const u = new URL(location.href);
      u.searchParams.delete('genre');
      const list = Array.from(genreSet).sort();
      for (const qid of list) {
        u.searchParams.append('genre', slugifyQidParam(qid, genreLabelsMap.get(qid) || ''));
      }
      const next = `${u.pathname}${u.search}${u.hash}`;
      if (next !== `${location.pathname}${location.search}${location.hash}`) {
        history.pushState(null, '', next);
      }
    } catch {}
  }

  function readFilterFromUrl() {
    return (new URLSearchParams(location.search || '').get('q') || '').trim();
  }

  function syncFilterToUrl(q) {
    try {
      const u = new URL(location.href);
      const clean = String(q || '').trim();
      if (clean) u.searchParams.set('q', clean);
      else u.searchParams.delete('q');
      const next = `${u.pathname}${u.search}${u.hash}`;
      if (next !== `${location.pathname}${location.search}${location.hash}`) {
        history.replaceState(null, '', next);
      }
    } catch {}
  }

  function readStoredView() {
    try {
      const fromUrl = (new URLSearchParams(location.search || '').get('view') || '').toLowerCase();
      if (VALID_VIEWS.has(fromUrl)) return fromUrl;
      const v = (localStorage.getItem(QUEUE_VIEW_KEY) || '').toLowerCase();
      return VALID_VIEWS.has(v) ? v : 'cards';
    } catch { return 'cards'; }
  }
  function readStoredSize() {
    try {
      const fromUrl = (new URLSearchParams(location.search || '').get('size') || '').toLowerCase();
      if (VALID_SIZES.has(fromUrl)) return fromUrl;
      const s = (localStorage.getItem(QUEUE_SIZE_KEY) || '').toLowerCase();
      return VALID_SIZES.has(s) ? s : 'm';
    } catch { return 'm'; }
  }
  function saveStoredPref(key, val) {
    try { localStorage.setItem(key, val); } catch {}
  }
  function syncViewToUrl(view, size) {
    try {
      const u = new URL(location.href);
      if (view && view !== 'cards') u.searchParams.set('view', view);
      else u.searchParams.delete('view');
      if (view === 'cards' && size && size !== 'm') u.searchParams.set('size', size);
      else u.searchParams.delete('size');
      const next = `${u.pathname}${u.search}${u.hash}`;
      if (next !== `${location.pathname}${location.search}${location.hash}`) {
        history.pushState(null, '', next);
      }
    } catch {}
  }

  function readSortFromUrl() {
    const raw = (new URLSearchParams(location.search || '').get('sort') || '').toLowerCase();
    return VALID_SORTS.has(raw) ? raw : 'votes';
  }
  function syncSortToUrl(sort) {
    try {
      const u = new URL(location.href);
      if (sort && sort !== 'votes') u.searchParams.set('sort', sort);
      else u.searchParams.delete('sort');
      const next = `${u.pathname}${u.search}${u.hash}`;
      if (next !== `${location.pathname}${location.search}${location.hash}`) {
        history.pushState(null, '', next);
      }
    } catch {}
  }

  let currentSort = readSortFromUrl(); // 'votes' | 'recent' | 'oldest' | 'title'
  let currentView = readStoredView();  // 'cards' | 'list'
  let currentSize = readStoredSize();  // 's' | 'm' | 'l'
  let currentGenres = readGenresFromUrl(); // Set<Qid>
  let genreDetailsOpen = false;
  let expandedGenreNodes = new Set();
  let genreSearchText = '';
  let currentFilter = readFilterFromUrl();
  let lastRenderToken = 0;
  let lastDataSignature = '';

  function escapeHtml(s) {
    return String(s || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function formatDate(d) {
    if (!d || isNaN(d.getTime()) || d.getTime() === 0) return '';
    return d.toLocaleDateString('en-CA');
  }

  function formatFullDate(d) {
    if (!d || isNaN(d.getTime()) || d.getTime() === 0) return '';
    return `${d.toLocaleDateString('en-CA')} ${d.toLocaleTimeString('en-US', { hour12: true, timeZoneName: 'shortGeneric' })}`;
  }

  function fmtAgo(ms) {
    if (!ms) return '';
    const sec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
    if (sec < 60) return 'just now';
    const min = Math.floor(sec / 60);
    if (min < 60) return `${min}m ago`;
    const hr = Math.floor(min / 60);
    if (hr < 24) return `${hr}h ago`;
    const days = Math.floor(hr / 24);
    if (days < 30) return `${days}d ago`;
    return formatDate(new Date(ms));
  }

  function getQueueRoute() {
    if (window.yew?.router?.parseQueueRoute) {
      return window.yew.router.parseQueueRoute(location.pathname, location.search);
    }
    const sp = new URLSearchParams(location.search || '');
    const q = (sp.get('queue') || '').trim();
    if (q) return { kind: 'queue', owner: '', repo: '', repoSlug: sp.get('repo') || '', queueName: q, legacy: true };
    const clean = (location.pathname || '/queues').replace(/\/+$/, '');
    if (clean.startsWith('/queues/')) {
      const segs = clean.slice('/queues/'.length).split('/').filter(Boolean).map(s => { try { return decodeURIComponent(s); } catch { return s; } });
      if (segs.length >= 3) return { kind: 'queue', owner: segs[0], repo: segs[1], repoSlug: `${segs[0]}__${segs[1]}`, queueName: segs.slice(2).join('/'), legacy: false };
      if (segs.length === 1) return { kind: 'queue', owner: '', repo: '', repoSlug: sp.get('repo') || '', queueName: segs[0], legacy: false };
    }
    return { kind: 'queues-index', repoSlug: sp.get('repo') || '' };
  }

  function buildQueueHref(bucket) {
    const path = window.yew?.router?.formatQueuePath
      ? window.yew.router.formatQueuePath({ owner: bucket.owner, repo: bucket.repo, queueName: bucket.queueName })
      : `/queues/${encodeURIComponent(bucket.owner)}/${encodeURIComponent(bucket.repo)}/${encodeURIComponent(bucket.queueName)}`;
    return `${path}${location.search || ''}${location.hash || ''}`;
  }

  function buildIndexHref() {
    return `/queues${location.search || ''}${location.hash || ''}`;
  }

  function isSessionWritable() {
    const session = window.yew?.session?.getActiveSession?.();
    if (session) return Boolean(session.writable);
    return !window.currentLogin?.readOnlyShare;
  }

  /**
   * Groups all queues distinctly by (repoSlug, queueName).
   * Preserves empty declared queues as well as all voted items.
   */
  function buildDistinctQueues(data) {
    const reposMeta = Array.isArray(data?.meta?.repos) ? data.meta.repos : [];
    const mounted = window.gitSync?.getMountedRepos?.() || [];
    const repoInfoBySlug = new Map();

    for (const r of mounted) {
      if (!r?.slug) continue;
      repoInfoBySlug.set(r.slug, {
        slug: r.slug,
        owner: r.owner || r.slug.split('__')[0] || '',
        repo: r.repo || r.slug.split('__').slice(1).join('__') || r.slug,
        label: r.label || r.repo || r.slug,
        mode: r.mode || 'rw',
        url: r.url || '',
      });
    }
    for (const r of reposMeta) {
      if (!r?.slug) continue;
      const existing = repoInfoBySlug.get(r.slug) || {};
      const parts = r.slug.split('__');
      repoInfoBySlug.set(r.slug, {
        slug: r.slug,
        owner: existing.owner || r.owner || parts[0] || '',
        repo: existing.repo || r.repo || parts.slice(1).join('__') || r.slug,
        label: existing.label || r.label || parts.slice(1).join('__') || r.slug,
        mode: existing.mode || r.mode || 'rw',
        url: existing.url || r.url || (parts.length >= 2 ? `https://github.com/${parts[0]}/${parts.slice(1).join('__')}` : ''),
      });
    }

    const bucketMap = new Map();
    const ensureBucket = (repoSlug, queueName) => {
      const key = `${repoSlug}::${queueName}`;
      if (!bucketMap.has(key)) {
        const info = repoInfoBySlug.get(repoSlug) || (() => {
          const parts = String(repoSlug || '').split('__');
          return {
            slug: repoSlug,
            owner: parts[0] || '',
            repo: parts.slice(1).join('__') || repoSlug,
            label: parts.slice(1).join('__') || repoSlug,
            mode: 'ro',
            url: parts.length >= 2 ? `https://github.com/${parts[0]}/${parts.slice(1).join('__')}` : '',
          };
        })();
        bucketMap.set(key, {
          key,
          repoSlug: info.slug,
          owner: info.owner,
          repo: info.repo,
          repoLabel: info.label,
          repoMode: info.mode,
          repoUrl: info.url,
          queueName,
          items: [],
          totalVotes: 0,
          unconsumedCount: 0,
          consumedCount: 0,
          latestVoteMs: 0,
        });
      }
      return bucketMap.get(key);
    };

    // Seed declared queues from queueOwners so even empty queues appear
    const queueOwners = data?.meta?.queueOwners || {};
    for (const [qName, slugs] of Object.entries(queueOwners)) {
      if (!Array.isArray(slugs)) continue;
      for (const slug of slugs) {
        if (slug) ensureBucket(slug, qName);
      }
    }

    // Collect items per (repoSlug, queueName)
    const media = data?.media || {};
    for (const [entityKey, entry] of Object.entries(media)) {
      const qv = entry?.['queue-votes'];
      if (!qv || typeof qv !== 'object') continue;
      const qid = entityKey.split('/').pop();
      const isQid = /^Q\d+$/.test(qid);
      const title = (entry.meta && entry.meta.title) || entityKey;
      const description = (entry.meta && entry.meta.description) || '';
      const slug = isQid ? (window.yew?.router?.buildEntitySlug?.(title) || '') : '';
      const href = isQid
        ? (window.yew?.router?.formatEntityPath ? window.yew.router.formatEntityPath(qid, { slug }) : `/${qid}`)
        : entityKey;

      const consumptions = Array.isArray(entry.consumptions) ? entry.consumptions : [];
      let lastConsumedMs = 0;
      for (const c of consumptions) {
        const t = new Date(c?.when).getTime();
        if (!isNaN(t) && t > lastConsumedMs) lastConsumedMs = t;
      }

      for (const [qName, allVotes] of Object.entries(qv)) {
        if (!Array.isArray(allVotes) || allVotes.length === 0) continue;
        // Partition votes by source repoSlug
        const byRepo = new Map();
        for (const v of allVotes) {
          const rSlug = v._repo || reposMeta[0]?.slug || mounted[0]?.slug || 'default';
          if (!byRepo.has(rSlug)) byRepo.set(rSlug, []);
          byRepo.get(rSlug).push(v);
        }
        for (const [rSlug, votes] of byRepo.entries()) {
          const bucket = ensureBucket(rSlug, qName);
          let latestMs = 0;
          let earliestMs = Infinity;
          for (const v of votes) {
            const t = new Date(v?.when).getTime();
            if (!isNaN(t)) {
              if (t > latestMs) latestMs = t;
              if (t < earliestMs) earliestMs = t;
            }
          }
          if (earliestMs === Infinity) earliestMs = 0;
          const item = {
            entityKey,
            qid,
            isQid,
            title,
            description,
            href,
            votes,
            voteCount: votes.length,
            latestVoteMs: latestMs,
            earliestVoteMs: earliestMs,
            consumedCount: consumptions.length,
            lastConsumedMs,
          };
          bucket.items.push(item);
          bucket.totalVotes += votes.length;
          if (consumptions.length > 0) bucket.consumedCount++;
          else bucket.unconsumedCount++;
          if (latestMs > bucket.latestVoteMs) bucket.latestVoteMs = latestMs;
        }
      }
    }

    const buckets = Array.from(bucketMap.values());
    buckets.sort((a, b) => (b.latestVoteMs - a.latestVoteMs) || a.queueName.localeCompare(b.queueName));
    return buckets;
  }

  function sortItems(items, mode) {
    const arr = [...items];
    if (mode === 'recent') {
      arr.sort((a, b) => (b.latestVoteMs - a.latestVoteMs) || (b.voteCount - a.voteCount) || a.title.localeCompare(b.title));
    } else if (mode === 'oldest') {
      arr.sort((a, b) => (a.earliestVoteMs - b.earliestVoteMs) || a.title.localeCompare(b.title));
    } else if (mode === 'title') {
      arr.sort((a, b) => a.title.localeCompare(b.title));
    } else {
      // 'votes' (default): most votes first, tie-broken by most recently voted
      arr.sort((a, b) => (b.voteCount - a.voteCount) || (b.latestVoteMs - a.latestVoteMs) || a.title.localeCompare(b.title));
    }
    return arr;
  }

  function filterItems(items, query) {
    const q = String(query || '').trim().toLowerCase();
    if (!q) return items;
    return items.filter((it) => {
      if (it.title.toLowerCase().includes(q)) return true;
      if (it.description.toLowerCase().includes(q)) return true;
      if (it.qid.toLowerCase().includes(q)) return true;
      return it.votes.some(v => String(v.note || '').toLowerCase().includes(q) || String(v.by || '').toLowerCase().includes(q));
    });
  }

  function hydrateCovers(container, renderToken) {
    window.yew?.coverArt?.hydrateCoverSlots?.(container, {
      shouldContinue: () => renderToken === lastRenderToken,
    });
  }

  function renderIndex(display, buckets, renderToken) {
    document.title = 'Queues - ueue🫵 - Wikidata Media Tracker';
    const distinctRepos = new Set(buckets.map(b => b.repoSlug));
    const showRepoBadge = distinctRepos.size > 1;
    const totalUnconsumed = buckets.reduce((s, b) => s + b.unconsumedCount, 0);

    if (buckets.length === 0) {
      display.innerHTML = `
        <div class="queue-header-bar">
          <div>
            <h1 class="queue-page-title">Queues</h1>
            <p class="small-id" style="margin:0.25rem 0 0;">No queues found yet.</p>
          </div>
        </div>`;
      return;
    }

    const previewQids = [];
    const cardsHtml = buckets.map((b) => {
      const topUnconsumed = sortItems(b.items.filter(it => it.consumedCount === 0), 'votes').slice(0, 4);
      const previewItems = topUnconsumed.length > 0 ? topUnconsumed : sortItems(b.items, 'votes').slice(0, 4);
      previewItems.forEach(it => { if (it.isQid) previewQids.push(it.qid); });
      const href = buildQueueHref(b);
      const ago = fmtAgo(b.latestVoteMs);
      const repoTag = b.owner && b.repo ? `${b.owner}/${b.repo}` : b.repoLabel;
      const thumbsHtml = previewItems.length > 0
        ? `<div class="queue-card-thumbs">${previewItems.map((it) => {
            const cachedUrl = window.yew?.coverArt?.getMemoryCachedCover?.(it.qid)?.url;
            return `<span class="queue-mini-thumb${cachedUrl ? ' has-img' : ''}" data-cover-qid="${escapeHtml(it.qid)}" title="${escapeHtml(it.title)}">${cachedUrl ? `<img src="${escapeHtml(cachedUrl)}" alt="" loading="lazy" decoding="async">` : ''}</span>`;
          }).join('')}</div>`
        : '';
      const previewTitles = previewItems.length > 0
        ? `<div class="queue-card-preview small-id">${previewItems.map(it => escapeHtml(it.title)).join(' · ')}</div>`
        : '<div class="queue-card-preview small-id">Empty queue</div>';

      return `
        <a class="queue-card" href="${escapeHtml(href)}">
          <div class="queue-card-top">
            <span class="queue-card-name">${escapeHtml(b.queueName)}</span>
            <span class="small-id">${b.unconsumedCount} to go${b.consumedCount ? ` · ${b.consumedCount} done` : ''}</span>
          </div>
          <div class="queue-card-meta small-id">
            <span>${escapeHtml(showRepoBadge ? repoTag : (b.repoLabel || repoTag))}${b.repoMode === 'ro' ? ' · RO' : ''}</span>
            ${ago ? `<span>· ${escapeHtml(ago)}</span>` : ''}
          </div>
          ${thumbsHtml}
          ${previewTitles}
        </a>`;
    }).join('');

    display.innerHTML = `
      <div class="queue-header-bar">
        <div>
          <h1 class="queue-page-title">Queues</h1>
          <div class="small-id">${buckets.length} queue${buckets.length === 1 ? '' : 's'} · ${totalUnconsumed} unconsumed item${totalUnconsumed === 1 ? '' : 's'}</div>
        </div>
      </div>
      <div class="queue-index-grid">${cardsHtml}</div>`;

    hydrateCovers(display, renderToken);
  }

  function renderItemRow(item, bucket, writable, myLogin) {
    const voteDetails = item.votes
      .slice()
      .sort((a, b) => new Date(b.when) - new Date(a.when))
      .map((v) => {
        const parts = [formatFullDate(new Date(v.when))];
        if (v.by && (!myLogin || String(v.by).toLowerCase() !== myLogin)) parts.push(`@${v.by}`);
        if (v.note) parts.push(`"${v.note}"`);
        return parts.filter(Boolean).join(' · ');
      });
    const latestNote = item.votes.slice().reverse().find(v => v.note)?.note || '';
    const latestBy = item.votes.slice().reverse().find(v => v.by && (!myLogin || String(v.by).toLowerCase() !== myLogin))?.by || '';
    const ago = fmtAgo(item.latestVoteMs);
    const titleLink = item.isQid
      ? `<a class="queue-item-title" href="${escapeHtml(item.href)}">${escapeHtml(item.title)}</a> <span class="small-id">${escapeHtml(item.qid)}</span>`
      : `<a class="queue-item-title" href="${escapeHtml(item.href)}" target="_blank" rel="noopener">${escapeHtml(item.title)}</a>`;
    const consumedBadge = item.consumedCount > 0
      ? `<span class="queue-consumed-pill" title="Last consumed ${escapeHtml(formatDate(new Date(item.lastConsumedMs)))}">✓ consumed${item.consumedCount > 1 ? ` ×${item.consumedCount}` : ''}</span>`
      : '';
    const actionsHtml = (writable && item.isQid)
      ? `<div class="queue-quick-actions">
           <button type="button" class="btn-ghost queue-act-btn" data-act="vote" data-qid="${escapeHtml(item.qid)}" title="Add +1 vote to ${escapeHtml(bucket.queueName)}">+1</button>
           <button type="button" class="btn-ghost queue-act-btn" data-act="consume" data-qid="${escapeHtml(item.qid)}" title="Log consumption">✓</button>
         </div>`
      : '';

    const cachedThumbUrl = window.yew?.coverArt?.getMemoryCachedCover?.(item.qid)?.url;
    const directGenres = (itemGenresMap.get(item.qid) || [])
      .map(g => genreLabelsMap.get(g) || '')
      .filter(Boolean)
      .slice(0, 3);
    return `
      <div class="queue-item-card${item.consumedCount > 0 ? ' is-consumed' : ''}">
        <a class="queue-item-thumb${cachedThumbUrl ? ' has-img' : ''}" href="${escapeHtml(item.href)}" data-cover-qid="${escapeHtml(item.qid)}" aria-hidden="true" tabindex="-1">${cachedThumbUrl ? `<img src="${escapeHtml(cachedThumbUrl)}" alt="" loading="lazy" decoding="async">` : ''}</a>
        <div class="queue-item-body">
          <div class="queue-item-head">
            <div class="queue-item-title-wrap">${titleLink} ${consumedBadge}</div>
            <div class="queue-item-right">
              <span class="queue-vote-pill" title="${escapeHtml(voteDetails.join('\n'))}">×${item.voteCount}</span>
              ${actionsHtml}
            </div>
          </div>
          ${item.description ? `<div class="queue-item-desc small-id">${escapeHtml(item.description)}</div>` : ''}
          ${directGenres.length ? `<div class="queue-item-genres small-id">${escapeHtml(directGenres.join(', '))}</div>` : ''}
          <div class="queue-item-meta small-id">
            ${ago ? `<span title="${escapeHtml(voteDetails[0] || '')}">voted ${escapeHtml(ago)}</span>` : ''}
            ${latestBy ? `<span class="by-badge">@${escapeHtml(latestBy)}</span>` : ''}
            ${latestNote ? `<span class="queue-item-note">“${escapeHtml(latestNote)}”</span>` : ''}
          </div>
        </div>
      </div>`;
  }

  function renderGenreTreeRows(nodes) {
    if (!nodes || nodes.length === 0) return '';
    return nodes.map((n) => {
      const checked = currentGenres.has(n.id) ? ' checked' : '';
      const kidCnt = n.children.length;
      const canExpand = kidCnt > 0;
      const isOpen = canExpand && expandedGenreNodes.has(n.id);
      const expBtn = canExpand
        ? `<button type="button" class="home-ont-exp${isOpen ? ' is-open' : ''}" data-genre-exp="${escapeHtml(n.id)}" title="Expand ${kidCnt} direct sub-genres of ${escapeHtml(n.label)}">${isOpen ? '▾' : '▸'} ${kidCnt}</button>`
        : `<span class="home-ont-leaf">·</span>`;
      const kidsHtml = canExpand
        ? `<div class="home-ont-kids"${isOpen ? '' : ' hidden'}>${isOpen ? renderGenreTreeRows(n.children) : ''}</div>`
        : '';
      return `<div class="home-ont-row" data-ont-node="${escapeHtml(n.id)}">
        <div class="home-ont-row-head">
          ${expBtn}
          <label class="home-facet-check"><input type="checkbox" value="${escapeHtml(n.id)}"${checked} data-genre-check="${escapeHtml(n.id)}"><span>${escapeHtml(n.label)} <span class="home-ont-tot" title="${n.count} item${n.count === 1 ? '' : 's'} in this queue">${n.count}</span></span></label>
        </div>
        ${kidsHtml}
      </div>`;
    }).join('');
  }

  function renderSingleQueue(display, bucket, renderToken) {
    const repoTag = bucket.owner && bucket.repo ? `${bucket.owner}/${bucket.repo}` : bucket.repoLabel;
    document.title = `${bucket.queueName} - Queues - ueue🫵`;
    const writable = isSessionWritable() && bucket.repoMode !== 'ro';
    const myLogin = (window.currentLogin?.user?.login || '').toLowerCase();

    const qidsInBucket = bucket.items.filter(it => it.isQid).map(it => it.qid);
    const missingGenresCount = qidsInBucket.filter(q => !itemGenresMap.has(q)).length;
    const genreTree = buildQueueGenreTree(bucket.items, genreOntologyNodes || []);

    // Kick off async genre tree + P136 fetch if ontology or any QID genres are missing
    if ((genreOntologyNodes === null || missingGenresCount > 0) && !genreFetchInFlight) {
      genreFetchInFlight = Promise.all([
        ensureGenreOntology(),
        fetchMissingItemGenres(qidsInBucket),
      ]).then(([, fetched]) => {
        genreFetchInFlight = null;
        if (renderToken === lastRenderToken && (fetched || genreOntologyNodes !== null)) {
          renderSingleQueue(display, bucket, ++lastRenderToken);
        }
      }).catch(() => {
        genreFetchInFlight = null;
      });
    }

    // Auto-expand ancestors of any genres pre-selected via URL
    for (const sel of currentGenres) {
      let cur = genreTree.byId.get(sel)?.parentId || '';
      const seen = new Set();
      while (cur && !seen.has(cur)) {
        seen.add(cur);
        expandedGenreNodes.add(cur);
        cur = genreTree.byId.get(cur)?.parentId || '';
      }
    }

    function buildActiveGenreNote() {
      const activeLabels = Array.from(currentGenres).map(g => genreTree.byId.get(g)?.label || genreLabelsMap.get(g) || g);
      return activeLabels.length
        ? ` · ${activeLabels.length <= 3 ? activeLabels.join(', ') : `${activeLabels.slice(0, 3).join(', ')} +${activeLabels.length - 3}`}`
        : '';
    }

    function buildItemsHtml() {
      let filtered = filterItems(bucket.items, currentFilter);
      if (currentGenres.size > 0) {
        filtered = filtered.filter((it) => {
          const gSet = genreTree.itemAllGenres.get(it.qid);
          if (!gSet || gSet.size === 0) return false;
          for (const sel of currentGenres) {
            if (gSet.has(sel)) return true;
          }
          return false;
        });
      }
      const unconsumed = sortItems(filtered.filter(it => it.consumedCount === 0), currentSort);
      const consumed = sortItems(filtered.filter(it => it.consumedCount > 0), currentSort);
      const listViewClasses = `queue-item-list queue-view-${currentView} queue-size-${currentSize}`;
      const unconsumedHtml = unconsumed.length > 0
        ? `<div class="${listViewClasses}">${unconsumed.map(it => renderItemRow(it, bucket, writable, myLogin)).join('')}</div>`
        : `<p class="small-id">${(currentFilter || currentGenres.size > 0) ? 'No matching unconsumed items.' : 'All caught up — no unconsumed items in this queue!'}</p>`;
      const consumedHtml = consumed.length > 0
        ? `<details class="queue-consumed-section">
             <summary class="small-id" style="cursor:pointer;padding:0.5rem 0;">Completed / Consumed (${consumed.length})</summary>
             <div class="${listViewClasses}">${consumed.map(it => renderItemRow(it, bucket, writable, myLogin)).join('')}</div>
           </details>`
        : '';
      return `${unconsumedHtml}${consumedHtml}`;
    }

    function bindItemActions(scopeEl) {
      scopeEl.querySelectorAll('.queue-act-btn').forEach((btn) => {
        btn.addEventListener('click', async () => {
          const act = btn.getAttribute('data-act');
          const qid = btn.getAttribute('data-qid');
          if (!qid) return;
          btn.disabled = true;
          try {
            if (act === 'vote' && typeof window.addNewQueueVote === 'function') {
              await window.addNewQueueVote(qid, bucket.queueName, '', bucket.repoSlug);
            } else if (act === 'consume' && typeof window.addNewConsumption === 'function') {
              await window.addNewConsumption(qid, '', bucket.repoSlug);
            }
          } catch (err) {
            console.error('Queue quick action failed:', err);
            btn.disabled = false;
          }
        });
      });
    }

    function refreshItemsInPlace() {
      const wrap = document.getElementById('queueItemsWrap');
      if (!wrap) return;
      const tok = ++lastRenderToken;
      wrap.innerHTML = buildItemsHtml();
      bindItemActions(wrap);
      hydrateCovers(wrap, tok);
      const noteEl = display.querySelector('#queueGenreDetails .home-facets-active-note');
      if (noteEl) noteEl.textContent = buildActiveGenreNote();
    }

    // Exact homepage-style collapsible ontology filter tree, pruned strictly to genres in this queue
    const activeNote = buildActiveGenreNote();

    let genreBarHtml = '';
    if (genreTree.roots.length > 0) {
      genreBarHtml = `
        <div class="home-ont-filters-wrap" style="margin:0.35rem 0 0.85rem;">
          <details class="home-facets-details" id="queueGenreDetails"${genreDetailsOpen ? ' open' : ''}>
            <summary class="home-facets-summary">
              <span>filter by genre<span class="home-facets-active-note">${escapeHtml(activeNote)}</span></span>
              <span class="chevron">▼</span>
            </summary>
            <div class="home-facets-form">
              <div class="home-ont-search-row">
                <input type="text" id="queueGenreSearch" class="home-ont-search-input" placeholder="Search genres in this queue (e.g. horror, comedy, Q200092)…" value="${escapeHtml(genreSearchText)}" autocomplete="off">
                <div class="home-ont-search-results" id="queueGenreResults" hidden></div>
              </div>
              <div class="home-facets-actions">
                <span class="small-id">0 checked = all · tap row to expand · ${genreTree.roots.length} roots (${genreTree.byId.size} total)</span>
                <button type="button" class="home-facet-action-btn" data-genre-clear="1">clear</button>
              </div>
              <div class="home-ont-tree" id="queueGenreTree">${renderGenreTreeRows(genreTree.roots)}</div>
            </div>
          </details>
        </div>`;
    } else if (missingGenresCount > 0 || genreOntologyNodes === null) {
      genreBarHtml = `
        <div class="home-ont-filters-wrap" style="margin:0.35rem 0 0.85rem;">
          <details class="home-facets-details">
            <summary class="home-facets-summary">
              <span>filter by genre<span class="home-facets-active-note"> · loading…</span></span>
              <span class="chevron">▼</span>
            </summary>
          </details>
        </div>`;
    }

    const sortBtns = [
      ['votes', 'Most votes'],
      ['recent', 'Recent'],
      ['oldest', 'Oldest'],
      ['title', 'A–Z'],
    ].map(([k, lbl]) =>
      `<button type="button" class="repo-filter-btn${currentSort === k ? ' active' : ''}" data-queue-sort="${k}">${lbl}</button>`
    ).join('');

    const viewBtns = [
      ['cards', 'Cards'],
      ['list', 'List'],
    ].map(([v, lbl]) =>
      `<button type="button" class="repo-filter-btn${currentView === v ? ' active' : ''}" data-queue-view="${v}">${lbl}</button>`
    ).join('');

    const sizeBtns = [
      ['s', 'S'],
      ['m', 'M'],
      ['l', 'L'],
    ].map(([s, lbl]) =>
      `<button type="button" class="repo-filter-btn${currentSize === s ? ' active' : ''}" data-queue-size="${s}" title="${lbl} cards">${lbl}</button>`
    ).join('');

    display.innerHTML = `
      <div class="queue-breadcrumb small-id">
        <a href="${escapeHtml(buildIndexHref())}">← All Queues</a>
      </div>
      <div class="queue-header-bar">
        <div>
          <h1 class="queue-page-title">${escapeHtml(bucket.queueName)}</h1>
          <div class="small-id" style="display:flex;gap:0.5rem;flex-wrap:wrap;align-items:center;">
            ${bucket.repoUrl
              ? `<a href="${escapeHtml(bucket.repoUrl)}" target="_blank" rel="noopener">${escapeHtml(repoTag)}</a>`
              : `<span>${escapeHtml(repoTag)}</span>`}
            ${bucket.repoMode === 'ro' ? '<span class="repo-badge repo-badge-ro">RO</span>' : ''}
            <span>· ${bucket.unconsumedCount} remaining${bucket.consumedCount ? ` · ${bucket.consumedCount} consumed` : ''} · ${bucket.totalVotes} vote${bucket.totalVotes === 1 ? '' : 's'}</span>
          </div>
        </div>
      </div>

      <div class="queue-controls">
        <div class="queue-sort-group">${sortBtns}</div>
        <div class="queue-view-controls">
          <div class="queue-view-group">${viewBtns}</div>
          <div class="queue-size-group" style="${currentView === 'cards' ? '' : 'display:none;'}">${sizeBtns}</div>
        </div>
        <input type="search" id="queueFilterInput" class="queue-filter-input" placeholder="Filter queue…" value="${escapeHtml(currentFilter)}">
      </div>

      ${genreBarHtml}

      <div id="queueItemsWrap">${buildItemsHtml()}</div>`;

    const genreDetailsEl = document.getElementById('queueGenreDetails');
    if (genreDetailsEl) {
      genreDetailsEl.addEventListener('toggle', () => {
        genreDetailsOpen = genreDetailsEl.open;
      });
    }

    const treeEl = document.getElementById('queueGenreTree');
    function toggleExpandNodeInPlace(gid) {
      if (!treeEl || !gid) return;
      const node = genreTree.byId.get(gid);
      if (!node || node.children.length === 0) return;
      const row = treeEl.querySelector(`[data-ont-node="${gid}"]`);
      if (!row) return;
      const expBtn = row.querySelector(`:scope > .home-ont-row-head > [data-genre-exp="${gid}"]`);
      const kidsEl = row.querySelector(':scope > .home-ont-kids');
      if (!kidsEl) return;
      const willOpen = !expandedGenreNodes.has(gid);
      if (willOpen) {
        expandedGenreNodes.add(gid);
        if (!kidsEl.innerHTML.trim()) kidsEl.innerHTML = renderGenreTreeRows(node.children);
        kidsEl.hidden = false;
        if (expBtn) {
          expBtn.classList.add('is-open');
          expBtn.textContent = `▾ ${node.children.length}`;
        }
      } else {
        expandedGenreNodes.delete(gid);
        kidsEl.hidden = true;
        if (expBtn) {
          expBtn.classList.remove('is-open');
          expBtn.textContent = `▸ ${node.children.length}`;
        }
      }
    }

    if (treeEl) {
      treeEl.addEventListener('change', (e) => {
        const cb = e.target.closest('input[data-genre-check]');
        if (!cb) return;
        const gid = cb.getAttribute('data-genre-check');
        if (!gid) return;
        if (cb.checked) currentGenres.add(gid);
        else currentGenres.delete(gid);
        syncGenresToUrl(currentGenres);
        refreshItemsInPlace();
      });

      treeEl.addEventListener('click', (e) => {
        const expBtn = e.target.closest('[data-genre-exp]');
        if (expBtn) {
          e.preventDefault();
          e.stopPropagation();
          toggleExpandNodeInPlace(expBtn.getAttribute('data-genre-exp'));
          return;
        }
        const head = e.target.closest('.home-ont-row-head');
        if (head && !e.target.closest('label, input, button')) {
          const btn = head.querySelector('[data-genre-exp]');
          if (btn) toggleExpandNodeInPlace(btn.getAttribute('data-genre-exp'));
        }
      });
    }

    const genreSearchInput = document.getElementById('queueGenreSearch');
    const genreResultsEl = document.getElementById('queueGenreResults');
    function updateGenreSearchDropdown() {
      if (!genreResultsEl) return;
      const q = genreSearchText.trim().toLowerCase();
      if (!q) {
        genreResultsEl.hidden = true;
        genreResultsEl.innerHTML = '';
        return;
      }
      const searchHits = Array.from(genreTree.byId.values())
        .filter(n => n.label.toLowerCase().includes(q) || n.id.toLowerCase() === q)
        .sort((a, b) => (b.count - a.count) || a.label.localeCompare(b.label))
        .slice(0, 25);
      genreResultsEl.innerHTML = searchHits.length > 0
        ? searchHits.map((n) => {
            const parentLbl = n.parentId && genreTree.byId.get(n.parentId)?.label;
            const crumb = parentLbl ? `${parentLbl} › ` : '';
            const subTxt = n.children.length ? ` · ${n.children.length} sub` : '';
            return `<button type="button" class="home-ont-pick" data-genre-pick="${escapeHtml(n.id)}"><strong>${escapeHtml(n.label)}</strong> <span class="home-ont-tot">${n.count}</span> <span class="small-id">${escapeHtml(crumb)}${escapeHtml(n.id)}${escapeHtml(subTxt)}</span></button>`;
          }).join('')
        : `<div class="small-id" style="padding:0.35rem 0.5rem;">No matching genres in this queue.</div>`;
      genreResultsEl.hidden = false;
    }

    if (genreSearchInput) {
      genreSearchInput.addEventListener('input', (e) => {
        genreSearchText = e.target.value || '';
        updateGenreSearchDropdown();
      });
    }

    if (genreResultsEl) {
      genreResultsEl.addEventListener('click', (e) => {
        const pickBtn = e.target.closest('[data-genre-pick]');
        if (!pickBtn) return;
        const gid = pickBtn.getAttribute('data-genre-pick');
        if (!gid) return;
        currentGenres.add(gid);
        // Expand ancestor chain top-down in-place so the picked node is visible & checked
        const chain = [];
        let cur = genreTree.byId.get(gid)?.parentId || '';
        const seen = new Set();
        while (cur && !seen.has(cur)) {
          seen.add(cur);
          chain.unshift(cur);
          cur = genreTree.byId.get(cur)?.parentId || '';
        }
        for (const ancId of chain) {
          if (!expandedGenreNodes.has(ancId)) toggleExpandNodeInPlace(ancId);
        }
        const cb = treeEl?.querySelector(`input[data-genre-check="${gid}"]`);
        if (cb) {
          cb.checked = true;
          cb.closest('.home-ont-row')?.scrollIntoView?.({ block: 'nearest' });
        }
        genreSearchText = '';
        if (genreSearchInput) genreSearchInput.value = '';
        updateGenreSearchDropdown();
        syncGenresToUrl(currentGenres);
        refreshItemsInPlace();
      });
    }

    display.querySelector('[data-genre-clear]')?.addEventListener('click', () => {
      currentGenres.clear();
      treeEl?.querySelectorAll('input[data-genre-check]:checked').forEach(cb => { cb.checked = false; });
      syncGenresToUrl(currentGenres);
      refreshItemsInPlace();
    });

    function applyQueueViewClasses() {
      display.querySelectorAll('.queue-item-list').forEach((el) => {
        el.classList.remove('queue-view-cards', 'queue-view-list', 'queue-size-s', 'queue-size-m', 'queue-size-l');
        el.classList.add(`queue-view-${currentView}`, `queue-size-${currentSize}`);
      });
      display.querySelectorAll('[data-queue-view]').forEach((b) => {
        b.classList.toggle('active', b.getAttribute('data-queue-view') === currentView);
      });
      display.querySelectorAll('[data-queue-size]').forEach((b) => {
        b.classList.toggle('active', b.getAttribute('data-queue-size') === currentSize);
      });
      const sizeGroup = display.querySelector('.queue-size-group');
      if (sizeGroup) sizeGroup.style.display = currentView === 'cards' ? '' : 'none';
    }

    display.querySelectorAll('[data-queue-view]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const v = btn.getAttribute('data-queue-view');
        if (!VALID_VIEWS.has(v)) return;
        currentView = v;
        saveStoredPref(QUEUE_VIEW_KEY, currentView);
        syncViewToUrl(currentView, currentSize);
        applyQueueViewClasses();
      });
    });

    display.querySelectorAll('[data-queue-size]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const s = btn.getAttribute('data-queue-size');
        if (!VALID_SIZES.has(s)) return;
        currentSize = s;
        saveStoredPref(QUEUE_SIZE_KEY, currentSize);
        syncViewToUrl(currentView, currentSize);
        applyQueueViewClasses();
      });
    });

    display.querySelectorAll('[data-queue-sort]').forEach((btn) => {
      btn.addEventListener('click', () => {
        currentSort = btn.getAttribute('data-queue-sort') || 'votes';
        syncSortToUrl(currentSort);
        display.querySelectorAll('[data-queue-sort]').forEach((b) => {
          b.classList.toggle('active', b.getAttribute('data-queue-sort') === currentSort);
        });
        refreshItemsInPlace();
      });
    });

    const filterInput = document.getElementById('queueFilterInput');
    if (filterInput) {
      filterInput.addEventListener('input', (e) => {
        currentFilter = e.target.value || '';
        syncFilterToUrl(currentFilter);
        refreshItemsInPlace();
      });
    }

    const itemsWrap = document.getElementById('queueItemsWrap');
    if (itemsWrap) {
      bindItemActions(itemsWrap);
      hydrateCovers(itemsWrap, renderToken);
    }
  }

  function renderDisambiguation(display, queueName, matches, renderToken) {
    document.title = `${queueName} - Queues - ueue🫵`;
    const cards = matches.map((b) => {
      const repoTag = b.owner && b.repo ? `${b.owner}/${b.repo}` : b.repoLabel;
      return `
        <a class="queue-card" href="${escapeHtml(buildQueueHref(b))}">
          <div class="queue-card-top">
            <span class="queue-card-name">${escapeHtml(b.queueName)}</span>
            <span class="small-id">${b.unconsumedCount} to go</span>
          </div>
          <div class="queue-card-meta small-id">${escapeHtml(repoTag)}${b.repoMode === 'ro' ? ' · RO' : ''}</div>
        </a>`;
    }).join('');
    display.innerHTML = `
      <div class="queue-breadcrumb small-id"><a href="${escapeHtml(buildIndexHref())}">← All Queues</a></div>
      <div class="queue-header-bar">
        <div>
          <h1 class="queue-page-title">${escapeHtml(queueName)}</h1>
          <div class="small-id">Multiple repositories have a queue named <strong>${escapeHtml(queueName)}</strong> — choose one:</div>
        </div>
      </div>
      <div class="queue-index-grid">${cards}</div>`;
  }

  function renderQueues({ force = false } = {}) {
    const display = document.getElementById('queuesDisplay');
    if (!display) return;
    const renderToken = ++lastRenderToken;

    loadBackendData().then((data) => {
      if (renderToken !== lastRenderToken) return;
      const buckets = buildDistinctQueues(data);
      const route = getQueueRoute();
      const sig = JSON.stringify([
        route.kind,
        route.repoSlug,
        route.queueName,
        buckets.map(b => [b.key, b.totalVotes, b.unconsumedCount, b.consumedCount, b.latestVoteMs]),
      ]);
      if (!force && sig === lastDataSignature) return;
      lastDataSignature = sig;

      if (route.kind === 'queue' && route.queueName) {
        let match = null;
        if (route.repoSlug) {
          const targetSlug = route.repoSlug.toLowerCase();
          match = buckets.find(
            b => b.repoSlug.toLowerCase() === targetSlug && b.queueName.toLowerCase() === route.queueName.toLowerCase()
          );
        }
        if (match) {
          const tR0 = Date.now();
          renderSingleQueue(display, match, renderToken);
          window.yew?.debug?.logOp?.(`QUEUES render(queue=${match.queueName}, items=${match.items.length}, ${Date.now() - tR0}ms)`);
          window.yew?.debug?.recordSlot?.('queues', { status: 'ok', durationMs: Date.now() - tR0, detail: `${match.queueName} · ${match.items.length} items` });
          return;
        }
        const byName = buckets.filter(b => b.queueName.toLowerCase() === route.queueName.toLowerCase());
        if (byName.length === 1) {
          const tR0 = Date.now();
          renderSingleQueue(display, byName[0], renderToken);
          window.yew?.debug?.logOp?.(`QUEUES render(queue=${byName[0].queueName}, items=${byName[0].items.length}, ${Date.now() - tR0}ms)`);
          window.yew?.debug?.recordSlot?.('queues', { status: 'ok', durationMs: Date.now() - tR0, detail: `${byName[0].queueName} · ${byName[0].items.length} items` });
          return;
        }
        if (byName.length > 1) {
          renderDisambiguation(display, route.queueName, byName, renderToken);
          window.yew?.debug?.logOp?.(`QUEUES render(disambig=${route.queueName}, matches=${byName.length})`);
          return;
        }
        // Not found (may still be syncing on first load)
        const syncedOnce = (window.gitSync?.getMountedRepos?.() || []).length > 0;
        display.innerHTML = `
          <div class="queue-breadcrumb small-id"><a href="${escapeHtml(buildIndexHref())}">← All Queues</a></div>
          <div class="queue-header-bar">
            <div>
              <h1 class="queue-page-title">${escapeHtml(route.queueName)}</h1>
              <p class="small-id">${syncedOnce ? 'Queue not found in mounted repositories.' : 'Loading queue data…'}</p>
            </div>
          </div>`;
        return;
      }

      const tR0 = Date.now();
      renderIndex(display, buckets, renderToken);
      window.yew?.debug?.logOp?.(`QUEUES render(index, queues=${buckets.length}, ${Date.now() - tR0}ms)`);
      window.yew?.debug?.recordSlot?.('queues', { status: 'ok', durationMs: Date.now() - tR0, detail: `${buckets.length} queues` });
    }).catch((err) => {
      console.error(err);
      display.innerHTML = '<p class="small-id">Error loading queues.</p>';
    });
  }

  renderQueues({ force: true });
  document.addEventListener('backendUpdated', () => renderQueues());
  window.addEventListener('popstate', () => {
    currentSort = readSortFromUrl();
    currentView = readStoredView();
    currentSize = readStoredSize();
    currentGenres = readGenresFromUrl();
    currentFilter = readFilterFromUrl();
    renderQueues({ force: true });
  });

  // Unified page-load sync via yew/boot.js
  (async () => {
    if (!window.yew?.boot) {
      await new Promise((resolve) => {
        if (window.yew?.boot) return resolve();
        window.addEventListener('ueue:yewReady', () => resolve(), { once: true });
      });
    }
    await window.yew.boot.syncOnPageLoad();
  })();
});
