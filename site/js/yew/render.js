// site/js/yew/render.js
// Single source of truth for public entity HTML rendering.
// Pure, DOM-free ES module shared 1:1 by both browser (rendering.js) and Edge SSR (ssr.js).

import {
  buildEntitySlug,
  formatEntityPath,
} from './router.js';

export function escHtml(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const CREATIVE_PRIORITY = [
  'P31', 'P136', 'P57', 'P50', 'P170', 'P58', 'P577', 'P2047',
  'P495', 'P364', 'P161', 'P179', 'P361', 'P166',
];
const AUTHORITY_PRIORITY = [
  'P345', 'P4947', 'P4983', 'P12196', 'P4835', 'P6127', 'P1258',
  'P1712', 'P2969', 'P4086', 'P4087', 'P1733', 'P436', 'P434', 'P214', 'P244',
];

function sortByPriority(arr, prio) {
  return arr.sort((a, b) => {
    const ia = prio.indexOf(a.prop);
    const ib = prio.indexOf(b.prop);
    if (ia !== -1 && ib !== -1) return ia - ib;
    if (ia !== -1) return -1;
    if (ib !== -1) return 1;
    return 0;
  });
}

/**
 * Renders the top entity hero banner (#entityHero).
 * Shared 1:1 between browser (rendering.js) and Edge SSR (ssr.js).
 */
export function renderEntityHeroHtml({
  qid,
  label,
  description = '',
  aliases = [],
  canonicalPath,
  cover = null,
  isSsr = false,
} = {}) {
  const coverUrl = cover?.url || '';
  const bgUrl = cover?.backgroundUrl || coverUrl;
  const hasCoverCls = coverUrl ? (cover?.backgroundUrl ? ' has-cover' : ' has-cover poster-only-bg') : '';
  const bgStyle = bgUrl ? ` style="background-image:url('${escHtml(bgUrl)}')"` : '';

  const posterInner = coverUrl
    ? `<div class="entity-hero-poster-wrap"><a href="${escHtml(cover.fullUrl || coverUrl)}" target="_blank" rel="noopener" title="Cover art (${escHtml(cover.source || 'cover')})"><img class="entity-hero-poster" src="${escHtml(coverUrl)}" alt="${escHtml(label)}" loading="eager"></a></div>`
    : `<div class="poster-placeholder">${isSsr ? `<span>${escHtml(qid)}</span>` : '…'}</div>`;

  const artBadge = cover?.source
    ? `<a class="hero-art-source" href="${escHtml(bgUrl || coverUrl)}" target="_blank" rel="noopener" title="Open raw cover art (${escHtml(cover.source)})">art: ${escHtml(cover.source)} ↗</a>`
    : '';

  return `<div id="entityHero" class="entity-hero${hasCoverCls}"${isSsr ? ' data-ssr="1"' : ''}>
    <div id="entityHeroBg" class="entity-hero-bg"${bgStyle}></div>
    <div class="entity-hero-inner">
      <div id="coverArtSlot" class="entity-hero-poster-slot">${posterInner}</div>
      <div class="entity-hero-text">
        <span class="qid-badge">
          <a href="https://www.wikidata.org/wiki/${escHtml(qid)}" target="_blank" rel="noopener">${escHtml(qid)}</a>
          <span>·</span>
          <a class="qid-ext" href="https://www.wikidata.org/wiki/${escHtml(qid)}" target="_blank" rel="noopener">wikidata</a>
          <span class="sqid-link"><span>·</span> <a class="qid-ext" href="https://sqid.toolforge.org/#/view?id=${escHtml(qid)}" target="_blank" rel="noopener">sqid</a></span>
        </span>
        <h1><a href="${escHtml(canonicalPath)}">${escHtml(label)}</a></h1>
        ${description ? `<p class="entity-hero-desc">${escHtml(description)}</p>` : ''}
        ${aliases?.length ? `<p class="entity-hero-aliases">also known as: ${aliases.map(escHtml).join(', ')}</p>` : ''}
      </div>
    </div>
    ${artBadge}
  </div>`;
}

/**
 * Renders the right-aligned Refs bar (#entityRefsBar).
 * Interactive mode uses the clickable chevron toggle + copy buttons; No-JS uses pure HTML <details>.
 */
export function renderRefsBarInnerHtml({
  allRefs = [],
  origin = 'https://ueue.7ur.it',
  interactive = true,
} = {}) {
  if (!allRefs.length) return '';
  const activeItem = allRefs.find(x => x.active) || allRefs[0];
  const others = allRefs.filter(x => !x.active);

  const renderRefGroup = (item, withAt = false) => {
    const copyBtn = interactive
      ? `<button type="button" class="ref-copy-btn" onclick="event.preventDefault();event.stopPropagation();window.copyPropVal(this, '${escHtml(origin + item.path)}')" title="Copy URL" aria-label="Copy URL">⎘</button>`
      : '';
    return `<span class="ref-group">${withAt ? '<span class="ref-at">@</span> ' : ''}<a class="ref-pill${item.active ? ' active' : ''}" href="${escHtml(item.path)}" title="${escHtml(item.title || '')}">${escHtml(item.path)}</a>${copyBtn}</span>`;
  };

  if (others.length === 0) {
    return renderRefGroup(activeItem, true);
  }

  if (!interactive) {
    const otherRows = allRefs
      .filter(x => x.path !== activeItem.path)
      .map(item => `<div class="refs-expanded-row">${renderRefGroup(item, false)}</div>`)
      .join('');
    return `<details class="refs-nojs-details"><summary class="refs-inline-single"><span class="refs-chevron-btn">▸</span>${renderRefGroup(activeItem, true)}</summary>${otherRows}</details>`;
  }

  const collapsedHtml = `<div class="refs-inline-single"><button type="button" class="refs-chevron-btn" data-refs-toggle title="Show all ${allRefs.length} refs" aria-label="Expand refs">▸</button>${renderRefGroup(activeItem, true)}</div>`;
  const expandedHtml = allRefs.map((item, idx) =>
    `<div class="refs-expanded-row">${idx === 0 ? `<button type="button" class="refs-chevron-btn" data-refs-toggle title="Collapse refs" aria-label="Collapse refs">▾</button>` : ''}${renderRefGroup(item, idx === 0)}</div>`
  ).join('');

  return `<div class="refs-view-collapsed">${collapsedHtml}</div><div class="refs-view-expanded">${expandedHtml}</div>`;
}

/**
 * Renders the categorized Properties sections (Creative work / Authority control / Other)
 * using Wikidata property-closure (Q18618644 / Q18614948).
 * Shared 1:1 between browser (rendering.js) and Edge SSR (ssr.js).
 */
export function renderPropertySectionsHtml({
  propertyRows = [],
  propDefinitions = {},
  closureMapping = {},
  itemLabels = {},
  interactive = true,
  expandMode = '', // '' | 'all' | 'none'
  expandToggleHref = '',
} = {}) {
  const grouped = { creative: [], authority: [], misc: [] };
  for (const row of propertyRows) {
    const closure = closureMapping[row.prop] || [];
    let group = 'misc';
    if (closure.includes('Q18614948')) {
      group = 'authority';
    } else if (closure.includes('Q18618644')) {
      group = 'creative';
    }
    grouped[group].push(row);
  }

  sortByPriority(grouped.creative, CREATIVE_PRIORITY);
  sortByPriority(grouped.authority, AUTHORITY_PRIORITY);

  const expandAllBtn = interactive
    ? `<button type="button" class="btn-ghost" onclick="toggleDetails('propertiesContainer', this)">expand all</button>`
    : (expandToggleHref
        ? `<a class="btn-ghost" href="${escHtml(expandToggleHref)}" rel="nofollow">${expandMode === 'all' ? 'collapse all' : 'expand all'}</a>`
        : '');

  let html = `<div id="propertiesContainer" class="properties-sections">
      <div class="properties-toolbar">
        <span class="section-label">Properties</span>
        ${expandAllBtn}
      </div>`;

  function renderGroup(groupId, groupTitle, refQid, defaultOpen = false, previewLimit = 0) {
    if (!grouped[groupId] || grouped[groupId].length === 0) return '';
    const rows = grouped[groupId];
    const count = rows.length;
    const hasMore = previewLimit > 0 && count > previewLimit;
    const refLinks = refQid
      ? `<sup class="id-sup"><a href="https://www.wikidata.org/wiki/${refQid}" target="_blank" rel="noopener">${refQid}</a><span class="sqid-link">·<a href="https://sqid.toolforge.org/#/view?id=${refQid}" target="_blank" rel="noopener">sqid</a></span></sup>`
      : '';

    const renderRow = (row) => {
      const propDef = propDefinitions[row.prop];
      const humanName = propDef ? propDef.label : row.prop;
      const propSup = `<sup class="id-sup"><a href="https://www.wikidata.org/wiki/Property:${row.prop}" target="_blank" rel="noopener">${row.prop}</a><span class="sqid-link">·<a href="https://sqid.toolforge.org/#/view?id=${row.prop}" target="_blank" rel="noopener">sqid</a></span></sup>`;
      let cellContent = '';
      const plainParts = [];
      for (const val of row.values) {
        if (val.type === 'wikidata') {
          const itemLabel = itemLabels[val.qid] || val.qid;
          const itemSup = `<sup class="id-sup"><a href="https://www.wikidata.org/wiki/${val.qid}" target="_blank" rel="noopener">${val.qid}</a><span class="sqid-link">·<a href="https://sqid.toolforge.org/#/view?id=${val.qid}" target="_blank" rel="noopener">sqid</a></span></sup>`;
          const itemSlug = buildEntitySlug(itemLabel) || '';
          const itemHref = formatEntityPath(val.qid, { slug: itemSlug });
          cellContent += `<a href="${escHtml(itemHref)}">${escHtml(itemLabel)}</a>${itemSup}, `;
          plainParts.push(itemLabel);
        } else {
          const disp = val.isHtml ? String(val.display || '') : escHtml(val.display || '');
          if (val.hyperlink) {
            cellContent += `<a href="${escHtml(val.hyperlink)}" target="_blank" rel="noopener">${disp}</a>, `;
          } else {
            cellContent += `${disp}, `;
          }
          plainParts.push(String(val.display || '').replace(/<[^>]+>/g, '').trim());
        }
      }
      cellContent = cellContent.replace(/, $/, '');

      let copyBtn = '';
      if (interactive) {
        const copyVal = escHtml(plainParts.filter(Boolean).join(', '));
        if (copyVal) {
          copyBtn = `<button type="button" class="prop-copy-btn" data-copy="${copyVal}" title="Copy value" aria-label="Copy value" onclick="copyPropVal(this)"><svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg></button>`;
        }
      }
      return `<tr><td><a href="https://www.wikidata.org/wiki/Property:${row.prop}" target="_blank" rel="noopener" style="color:inherit;">${escHtml(humanName)}</a>${propSup}</td><td><div class="prop-val-wrap"><span class="prop-val-text">${cellContent}</span>${copyBtn}</div></td></tr>`;
    };

    const headRows = hasMore ? rows.slice(0, previewLimit) : rows;
    const extraRows = hasMore ? rows.slice(previewLimit) : [];
    const hiddenCount = extraRows.length;

    const isOpen = expandMode === 'all' ? true : (expandMode === 'none' ? false : defaultOpen);
    let sec = `<div class="prop-section prop-section-${groupId}">
        <details class="group-details is-expanded"${isOpen ? ' open' : ''}>
          <summary>
            <span class="summary-left">
              <span class="section-label">${escHtml(groupTitle)}</span>
              <span class="section-count">${count}</span>${refLinks}
            </span>
            <span class="chevron">▼</span>
          </summary>
          <table>${headRows.map(renderRow).join('')}</table>`;
    if (hasMore) {
      sec += `<details class="prop-more-details"${expandMode === 'all' ? ' open' : ''}>
        <summary class="show-more-btn"><span class="show-more-open">Show all ${count} properties (+${hiddenCount}) ↓</span><span class="show-more-close">Show fewer ↑</span></summary>
        <table>${extraRows.map(renderRow).join('')}</table>
      </details>`;
    }
    sec += `</details></div>`;
    return sec;
  }

  html += renderGroup('creative', 'Creative work', 'Q18618644', true, 6);
  html += renderGroup('authority', 'Authority control', 'Q18614948', true, 5);
  html += renderGroup('misc', 'Other', null, false, 0);
  html += `</div>`;
  return html;
}

/**
 * Renders the Partonomy / Series section (#seriesSlot inner HTML) using pure native HTML <details>.
 */
export function renderVersionColophonHtml({ time = '', fingerprint = '', commit = '' } = {}) {
  const commitHtml = commit
    ? `commit: <a href="https://github.com/7ur7l3org/media-tracking/tree/${escHtml(commit)}" target="_blank" rel="noopener" style="color:inherit;text-decoration:underline;text-underline-offset:2px;">${escHtml(commit)}</a>`
    : '';
  return [
    time ? `version: ${escHtml(time)}` : '',
    fingerprint ? `sha: ${escHtml(fingerprint)}` : '',
    commitHtml,
  ].filter(Boolean).join(' · ');
}

export function renderStandalonePartonomyHtml(metaBarHtml = '') {
  const pLink = (pid, text) =>
    `<a href="https://www.wikidata.org/wiki/Property:${pid}" target="_blank" rel="noopener">${text}</a>`;
  return `<div id="seriesContainer" class="series-sections">
    <div class="series-toolbar"><span class="section-label">Series / Sequencing / Parts</span></div>
    <p class="small-id partonomy-empty-note">Standalone on Wikidata (no ${pLink('P527', 'parts')}, ${pLink('P361', 'part of')}/${pLink('P179', 'series')}, or ${pLink('P155', 'follows')}/${pLink('P156', 'followed by')})</p>
    ${metaBarHtml}
  </div>`;
}

export function renderPartonomyHtml({ qid, hierarchy } = {}) {
  const trees = Array.isArray(hierarchy?.structure?.trees) ? hierarchy.structure.trees : [];
  const parts = [];
  for (const tree of trees) {
    if (tree.type === 'hierarchy' && Array.isArray(tree.edges) && tree.edges.length > 0) {
      const byParent = new Map();
      let rootLabel = tree.root;
      for (const e of tree.edges) {
        if (e.parentId === tree.root && e.parent) rootLabel = e.parent;
        if (!byParent.has(e.parentId)) byParent.set(e.parentId, []);
        byParent.get(e.parentId).push(e);
      }
      const ordVal = (v) => (v == null || v === '' || isNaN(Number(v))) ? Infinity : Number(v);
      let budget = 250;
      const renderBranch = (pid, visited = new Set(), depth = 0) => {
        if (depth > 4 || visited.has(pid) || budget <= 0) return '';
        const kids = byParent.get(pid);
        if (!kids || kids.length === 0) return '';
        const nextVisited = new Set(visited);
        nextVisited.add(pid);
        const sorted = [...kids].sort((a, b) => ordVal(a.ordinal) - ordVal(b.ordinal));
        let out = '<ul class="parts-tree">';
        for (const c of sorted) {
          if (budget <= 0) { out += '<li class="small-id">…</li>'; break; }
          budget--;
          const isCur = c.childId === qid;
          const ord = c.ordinal ? `<span class="part-num">${escHtml(c.ordinal)}.</span>` : '';
          const href = formatEntityPath(c.childId, { slug: buildEntitySlug(c.child || c.childId) });
          const link = `<a href="${escHtml(href)}">${escHtml(c.child || c.childId)}</a>`;
          const sub = renderBranch(c.childId, nextVisited, depth + 1);
          if (sub) {
            const open = isCur || sub.includes('current-entry') ? ' open' : '';
            out += `<li><details class="parts-tree"${open}><summary><span class="tree-caret">▸</span><span class="parts-row-title">${ord}<span class="part-label">${isCur ? '<strong class="current-entry">' : ''}${link}${isCur ? '</strong>' : ''}</span></span></summary><div class="tree-children">${sub}</div></details></li>`;
          } else {
            out += `<li class="parts-row"><span class="parts-row-title">${ord}<span class="part-label">${isCur ? '<strong class="current-entry">' : ''}${link}${isCur ? '</strong>' : ''}</span></span></li>`;
          }
        }
        out += '</ul>';
        return out;
      };
      const rootHref = formatEntityPath(tree.root, { slug: buildEntitySlug(rootLabel) });
      const body = renderBranch(tree.root);
      if (body) {
        parts.push(`<div class="prop-section">
          <details class="series-details" open>
            <summary><span class="summary-left">Partonomy : <a href="${escHtml(rootHref)}">${escHtml(rootLabel)}</a></span><span class="chevron">▼</span></summary>
            <div class="series-body">${body}</div>
          </details>
        </div>`);
      }
    } else if (tree.type === 'flat-collection' && Array.isArray(tree.members) && tree.members.length > 0) {
      const cHref = formatEntityPath(tree.container, { slug: buildEntitySlug(tree.containerLabel || tree.container) });
      const lis = tree.members.slice(0, 120).map(m => {
        const isCur = m.id === qid;
        const ord = m.ordinal ? `${escHtml(m.ordinal)}. ` : '';
        const href = formatEntityPath(m.id, { slug: buildEntitySlug(m.label || m.id) });
        return `<li>${isCur ? '<strong class="current-entry">' : ''}${ord}<a href="${escHtml(href)}">${escHtml(m.label || m.id)}</a>${isCur ? '</strong>' : ''}</li>`;
      }).join('');
      parts.push(`<div class="prop-section">
        <details class="series-details" open>
          <summary><span class="summary-left">Part of : <a href="${escHtml(cHref)}">${escHtml(tree.containerLabel || tree.container)}</a></span><span class="chevron">▼</span></summary>
          <div class="series-body"><div class="flat-collection"><ul>${lis}</ul></div></div>
        </details>
      </div>`);
    }
  }
  // Direct sequence links (P155 follows / P156 followed by)
  const seq = hierarchy?.sequence || {};
  const seqLines = [];
  if (seq.previous?.id) {
    const pHref = formatEntityPath(seq.previous.id, { slug: buildEntitySlug(seq.previous.label || seq.previous.id) });
    seqLines.push(`<p class="seq-line"><strong>Follows:</strong> <a href="${escHtml(pHref)}">${escHtml(seq.previous.label || seq.previous.id)}</a></p>`);
  }
  if (seq.next?.id) {
    const nHref = formatEntityPath(seq.next.id, { slug: buildEntitySlug(seq.next.label || seq.next.id) });
    seqLines.push(`<p class="seq-line"><strong>Followed by:</strong> <a href="${escHtml(nHref)}">${escHtml(seq.next.label || seq.next.id)}</a></p>`);
  }
  if (seqLines.length > 0 && parts.length === 0) {
    parts.push(`<div class="prop-section">
      <details class="series-details" open>
        <summary><span class="summary-left">Series &amp; Sequencing</span><span class="chevron">▼</span></summary>
        <div class="series-body">${seqLines.join('')}</div>
      </details>
    </div>`);
  } else if (seqLines.length > 0 && parts.length > 0) {
    parts.push(`<div class="prop-section"><div class="series-body">${seqLines.join('')}</div></div>`);
  }

  if (parts.length === 0) {
    return renderStandalonePartonomyHtml();
  }
  return parts.join('');
}
