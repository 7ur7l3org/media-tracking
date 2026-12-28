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

/**
 * Extracts non-deprecated P1630 (formatter URL) rules from a Wikidata property's claims,
 * preserving rank ('preferred' | 'normal') and any P8460 regex qualifiers.
 */
export function extractFormatterRules(p1630Claims) {
  if (!Array.isArray(p1630Claims)) return [];
  const rules = [];
  for (const c of p1630Claims) {
    if (c?.rank === 'deprecated') continue;
    const url = c?.mainsnak?.datavalue?.value;
    if (typeof url !== 'string' || !url.includes('$1')) continue;
    const regexes = [];
    for (const q of (c?.qualifiers?.P8460 || [])) {
      const rv = q?.datavalue?.value;
      if (typeof rv === 'string' && rv.trim()) regexes.push(rv.trim());
    }
    rules.push({
      url,
      rank: c.rank === 'preferred' ? 'preferred' : 'normal',
      regexes,
    });
  }
  return rules;
}

/**
 * Resolves the best direct formatter URL for a property value:
 * 1) First non-deprecated P1630 whose P8460 regex matches value (direct URLs beat toolforge, preferred beats normal)
 * 2) Otherwise preferred non-deprecated P1630, else first normal non-deprecated P1630
 */
export function resolveFormatterUrl(rules, value) {
  if (!Array.isArray(rules) || rules.length === 0 || value == null) return null;
  const valStr = String(value);
  const isToolforge = (u) => /wikidata-externalid-url\.toolforge\.org/i.test(u);

  const matched = [];
  for (const r of rules) {
    if (!r.regexes?.length) continue;
    for (const pat of r.regexes) {
      try {
        if (new RegExp(`^(?:${pat})$`).test(valStr)) {
          matched.push(r);
          break;
        }
      } catch {}
    }
  }
  if (matched.length) {
    matched.sort((a, b) => {
      const tf = Number(isToolforge(a.url)) - Number(isToolforge(b.url));
      if (tf !== 0) return tf;
      return (b.rank === 'preferred' ? 1 : 0) - (a.rank === 'preferred' ? 1 : 0);
    });
    return matched[0].url.replace('$1', valStr);
  }

  const preferred = rules.find(r => r.rank === 'preferred');
  const chosen = preferred || rules[0];
  return chosen ? chosen.url.replace('$1', valStr) : null;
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

export function renderCoverArtSlotHtml(cover, label, qid, { isSsr = false } = {}) {
  const thumbUrl = cover?.thumbUrl || cover?.url || '';
  const fullUrl = cover?.fullUrl || thumbUrl;
  if (thumbUrl) {
    return `<div class="entity-hero-poster-wrap"><a href="${escHtml(fullUrl)}" target="_blank" rel="noopener" title="Cover art (${escHtml(cover?.source || 'cover')})"><img class="entity-hero-poster" src="${escHtml(thumbUrl)}" alt="${escHtml(label)}" loading="eager"></a></div>`;
  }
  return `<div class="poster-placeholder">${isSsr ? 'no art' : '…'}</div>`;
}

export function renderArtBadgeHtml(cover) {
  const rawSrc = String(cover?.source || '');
  if (!rawSrc) return '';
  const bgUrl = cover?.backgroundUrl || cover?.thumbUrl || cover?.url || '';
  if (!bgUrl) return '';
  const prettySrc = rawSrc.startsWith('tvdb') ? 'tvdb'
    : rawSrc.includes('wiki') ? 'wikipedia'
    : rawSrc.includes('commons') ? 'wikimedia'
    : rawSrc.replace(/\s*\(.*\)/, '');
  if (!prettySrc) return '';

  const viaMatch = rawSrc.match(/\(via\s+(?:(parent|grandparent|ancestor(?:\s*×\d+)?)\s+)?(Q\d+)\)/i);
  const viaQid = cover?.viaQid || viaMatch?.[2] || '';
  const viaRel = cover?.viaRel || viaMatch?.[1] || (/parent/i.test(rawSrc) ? 'parent' : '');
  const viaLabel = cover?.viaLabel || '';
  const slugPart = viaLabel
    ? viaLabel.toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
    : '';
  const parentHref = cover?.viaPath || (viaQid ? (slugPart ? `/${slugPart}.${viaQid}` : `/${viaQid}`) : '');
  const viaDisplay = parentHref ? parentHref.replace(/^\//, '') : (viaLabel || viaQid);

  const topLine = `<a href="${escHtml(bgUrl)}" target="_blank" rel="noopener" title="Open raw cover art (${escHtml(rawSrc)})">art: ${escHtml(prettySrc)} ↗</a>`;
  const parentLine = (viaRel && viaQid)
    ? `<a href="${escHtml(parentHref)}" title="Inherited cover art from ${escHtml(viaLabel || viaQid)} (${escHtml(viaQid)})">(from ${escHtml(viaRel)} ${escHtml(viaDisplay)})</a>`
    : '';
  return `<span class="hero-art-source">${topLine}${parentLine}</span>`;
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
  dateBadge = null,
  canonicalPath,
  cover = null,
  isSsr = false,
} = {}) {
  const coverUrl = cover?.thumbUrl || cover?.url || '';
  const bgUrl = cover?.backgroundUrl || coverUrl;
  const hasCoverCls = bgUrl ? (cover?.backgroundUrl ? ' has-cover' : ' has-cover poster-only-bg') : '';
  const bgStyle = bgUrl ? ` style="background-image:url('${escHtml(bgUrl)}')"` : '';
  const posterInner = renderCoverArtSlotHtml(cover, label, qid, { isSsr });
  const artBadge = renderArtBadgeHtml(cover);

  return `<div id="entityHero" class="entity-hero${hasCoverCls}" data-qid="${escHtml(qid)}"${isSsr ? ' data-ssr="1"' : ''}>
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
        <h1><a href="${escHtml(canonicalPath)}">${escHtml(label)}</a>${dateBadge?.text ? `<span class="hero-year" title="${escHtml(dateBadge.title || '')}">${escHtml(dateBadge.text)}</span>` : ''}</h1>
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
      : `<span class="ref-copy-btn" style="visibility:hidden;pointer-events:none;" aria-hidden="true">⎘</span>`;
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
export function sitelinkToUrl(site, title, existingUrl = '') {
  if (existingUrl && /^https?:\/\//i.test(existingUrl)) return existingUrl;
  const s = String(site || '').trim();
  const t = encodeURIComponent(String(title || '').replace(/ /g, '_'));
  if (!s || !t) return '';
  if (s === 'commonswiki') return `https://commons.wikimedia.org/wiki/${t}`;
  if (s === 'specieswiki') return `https://species.wikimedia.org/wiki/${t}`;
  if (s === 'wikidatawiki') return `https://www.wikidata.org/wiki/${t}`;
  if (s === 'metawiki') return `https://meta.wikimedia.org/wiki/${t}`;
  const projects = [
    ['wikiquote', 'wikiquote.org'],
    ['wikisource', 'wikisource.org'],
    ['wikivoyage', 'wikivoyage.org'],
    ['wiktionary', 'wiktionary.org'],
    ['wikibooks', 'wikibooks.org'],
    ['wikinews', 'wikinews.org'],
    ['wikiversity', 'wikiversity.org'],
    ['wiki', 'wikipedia.org'],
  ];
  for (const [suffix, domain] of projects) {
    if (s.endsWith(suffix) && s.length > suffix.length) {
      const lang = s.slice(0, -suffix.length).replace(/_/g, '-');
      return `https://${lang}.${domain}/wiki/${t}`;
    }
  }
  return '';
}

function classifySitelinkProject(site) {
  const s = String(site || '');
  if (s === 'commonswiki') return { project: 'Wikimedia Commons', projectUrl: 'https://commons.wikimedia.org/', lang: 'commons', rank: 1 };
  if (s === 'specieswiki') return { project: 'Wikispecies', projectUrl: 'https://species.wikimedia.org/', lang: 'species', rank: 5 };
  if (s === 'metawiki') return { project: 'Meta-Wiki', projectUrl: 'https://meta.wikimedia.org/', lang: 'meta', rank: 6 };
  if (s.endsWith('wikiquote')) return { project: 'Wikiquote', projectUrl: 'https://www.wikiquote.org/', lang: s.slice(0, -9).replace(/_/g, '-'), rank: 2 };
  if (s.endsWith('wikisource')) return { project: 'Wikisource', projectUrl: 'https://wikisource.org/', lang: s.slice(0, -10).replace(/_/g, '-'), rank: 3 };
  if (s.endsWith('wikivoyage')) return { project: 'Wikivoyage', projectUrl: 'https://www.wikivoyage.org/', lang: s.slice(0, -10).replace(/_/g, '-'), rank: 4 };
  if (s.endsWith('wiktionary')) return { project: 'Wiktionary', projectUrl: 'https://www.wiktionary.org/', lang: s.slice(0, -10).replace(/_/g, '-'), rank: 4 };
  if (s.endsWith('wikibooks')) return { project: 'Wikibooks', projectUrl: 'https://www.wikibooks.org/', lang: s.slice(0, -9).replace(/_/g, '-'), rank: 4 };
  if (s.endsWith('wikinews')) return { project: 'Wikinews', projectUrl: 'https://www.wikinews.org/', lang: s.slice(0, -8).replace(/_/g, '-'), rank: 4 };
  if (s.endsWith('wikiversity')) return { project: 'Wikiversity', projectUrl: 'https://www.wikiversity.org/', lang: s.slice(0, -11).replace(/_/g, '-'), rank: 4 };
  if (s.endsWith('wiki')) return { project: 'Wikipedia', projectUrl: 'https://www.wikipedia.org/', lang: s.slice(0, -4).replace(/_/g, '-'), rank: 0 };
  return { project: 'Wikimedia', projectUrl: 'https://www.wikimedia.org/', lang: s, rank: 9 };
}

export function renderPropertySectionsHtml({
  propertyRows = [],
  propDefinitions = {},
  closureMapping = {},
  itemLabels = {},
  sitelinks = {},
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
          cellContent += `<a href="${escHtml(itemHref)}" rel="nofollow">${escHtml(itemLabel)}</a>${itemSup}, `;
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

  // Sitelinks group (after Other): collapsed by default like Other, with clickable project keys
  const slEntries = Object.values(sitelinks || {}).filter(sl => sl && sl.site && sl.title);
  if (slEntries.length > 0) {
    const byProject = new Map();
    for (const sl of slEntries) {
      const { project, projectUrl, lang, rank } = classifySitelinkProject(sl.site);
      const url = sitelinkToUrl(sl.site, sl.title, sl.url);
      if (!url) continue;
      if (!byProject.has(project)) byProject.set(project, { project, projectUrl, rank, items: [] });
      byProject.get(project).items.push({ lang, title: sl.title, url, isEn: lang === 'en' });
    }
    const projectGroups = Array.from(byProject.values()).sort((a, b) => a.rank - b.rank || a.project.localeCompare(b.project));
    if (projectGroups.length > 0) {
      const isSlOpen = expandMode === 'all';
      const rowsHtml = projectGroups.map(pg => {
        pg.items.sort((a, b) => (b.isEn ? 1 : 0) - (a.isEn ? 1 : 0) || a.lang.localeCompare(b.lang));
        const linksHtml = pg.items.map(it =>
          `<a href="${escHtml(it.url)}" target="_blank" rel="noopener"><span class="small-id">${escHtml(it.lang)}:</span> ${escHtml(it.title)}</a>`
        ).join(', ');
        return `<tr><td><a href="${escHtml(pg.projectUrl)}" target="_blank" rel="noopener" style="color:inherit;">${escHtml(pg.project)}</a> <span class="small-id">(${pg.items.length})</span></td><td><div class="prop-val-wrap"><span class="prop-val-text">${linksHtml}</span></div></td></tr>`;
      }).join('');
      html += `<div class="prop-section prop-section-sitelinks">
        <details class="group-details is-expanded"${isSlOpen ? ' open' : ''}>
          <summary>
            <span class="summary-left">
              <span class="section-label">Sitelinks</span>
              <span class="section-count">${slEntries.length}</span>
            </span>
            <span class="chevron">▼</span>
          </summary>
          <table>${rowsHtml}</table>
        </details>
      </div>`;
    }
  }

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
    <div class="properties-toolbar"><span class="section-label">Series / Sequencing / Parts${metaBarHtml}</span></div>
    <p class="small-id partonomy-empty-note">Standalone on Wikidata (no ${pLink('P527', 'parts')}, ${pLink('P361', 'part of')}/${pLink('P179', 'series')}, or ${pLink('P155', 'follows')}/${pLink('P156', 'followed by')})</p>
  </div>`;
}

/**
 * Unified Partonomy / Series / Sequencing renderer (#seriesSlot).
 * Shared 1:1 between browser (rendering.js) and Edge SSR (ssr.js).
 */
export function renderPartonomyHtml({
  qid,
  hierarchy,
  metaBarHtml = '',
  interactive = false,
  canLogConsumption = false,
  expandMode = '',
  expandToggleHref = '',
  statsByQid = null,
  aggByQid = null,
  rootLabels = null,
} = {}) {
  const trees = Array.isArray(hierarchy?.structure?.trees) ? hierarchy.structure.trees : [];
  const seq = hierarchy?.sequence || {};
  const hasSeq = Boolean(seq.previous?.id || seq.next?.id);

  if (trees.length === 0 && !hasSeq) {
    return renderStandalonePartonomyHtml(metaBarHtml);
  }

  // Build single deduplicated parent -> unique children Map across all hierarchy trees
  const byParent = new Map();
  const labelMap = new Map();
  if (rootLabels && typeof rootLabels === 'object') {
    for (const [k, v] of Object.entries(rootLabels)) {
      if (k && v) labelMap.set(k, v);
    }
  }
  for (const tree of trees) {
    if (tree.type === 'hierarchy' && Array.isArray(tree.edges)) {
      for (const e of tree.edges) {
        if (e.parentId && e.parent && !labelMap.has(e.parentId)) labelMap.set(e.parentId, e.parent);
        if (e.childId && e.child && !labelMap.has(e.childId)) labelMap.set(e.childId, e.child);
        let childMap = byParent.get(e.parentId);
        if (!childMap) { childMap = new Map(); byParent.set(e.parentId, childMap); }
        const prev = childMap.get(e.childId);
        if (!prev || (!prev.ordinal && e.ordinal)) {
          childMap.set(e.childId, e);
        }
      }
    } else if (tree.type === 'flat-collection' && tree.container && tree.containerLabel) {
      if (!labelMap.has(tree.container)) labelMap.set(tree.container, tree.containerLabel);
    }
  }

  const ordVal = (v) => (v == null || v === '' || isNaN(Number(v))) ? Infinity : Number(v);
  const qSupHtml = (id) =>
    `<sup class="id-sup"><a href="https://www.wikidata.org/wiki/${escHtml(id)}" target="_blank" rel="noopener">${escHtml(id)}</a><span class="sqid-link">·<a href="https://sqid.toolforge.org/#/view?id=${escHtml(id)}" target="_blank" rel="noopener">sqid</a></span></sup>`;

  const renderGutter = () => interactive
    ? `<button type="button" class="tree-gutter" title="Collapse" aria-label="Collapse branch" onclick="this.closest('details').open = false"></button>`
    : `<span class="tree-gutter" aria-hidden="true"></span>`;

  const leafCountCache = new Map();
  const countLeafDescendants = (rootId) => {
    if (leafCountCache.has(rootId)) return leafCountCache.get(rootId);
    const seen = new Set([rootId]);
    const leaves = new Set();
    const stack = [rootId];
    while (stack.length > 0) {
      const cur = stack.pop();
      const kids = byParent.get(cur);
      if (!kids || kids.size === 0) {
        if (cur !== rootId) leaves.add(cur);
        // Also check flat-collection members under cur
        for (const t of trees) {
          if (t.type === 'flat-collection' && t.container === cur) {
            for (const m of (t.members || [])) if (m.id) leaves.add(m.id);
          }
        }
        continue;
      }
      for (const child of kids.values()) {
        if (!child.childId || seen.has(child.childId)) continue;
        seen.add(child.childId);
        const gkids = byParent.get(child.childId);
        if (!gkids || gkids.size === 0) leaves.add(child.childId);
        else stack.push(child.childId);
      }
    }
    const n = leaves.size;
    leafCountCache.set(rootId, n);
    return n;
  };

  const renderAggBadge = (id, prefix = '') => {
    const agg = aggByQid?.[id];
    if (agg && agg.total > 0) {
      const pct = ((agg.consumed / agg.total) * 100).toFixed(1);
      return `<span class="consumption-agg">${prefix}${agg.consumed}/${agg.total} (${pct}%)</span>`;
    }
    const total = countLeafDescendants(id);
    if (total > 0) {
      return `<span class="consumption-agg">${total}${prefix ? ' parts' : ''}</span>`;
    }
    return '';
  };

  // Determine which enclosing roots to render
  const parentRoots = [];
  const seenRoots = new Set();
  const addRoot = (id) => {
    if (id && !seenRoots.has(id)) { seenRoots.add(id); parentRoots.push(id); }
  };

  for (const tree of trees) {
    if (tree.type === 'hierarchy' && Array.isArray(tree.edges) && tree.edges.some(e => e.childId === qid)) {
      addRoot(tree.root);
    }
  }
  if (parentRoots.length === 0) {
    for (const tree of trees) {
      if (tree.type === 'hierarchy' && Array.isArray(tree.edges) && tree.edges.some(e => e.parentId === qid)) {
        addRoot(qid);
        break;
      }
    }
  }
  if (parentRoots.length === 0) {
    for (const tree of trees) {
      if (tree.type === 'flat-collection' && Array.isArray(tree.members) && (tree.container === qid || tree.members.some(m => m.id === qid))) {
        addRoot(tree.container);
        break;
      }
    }
  }

  const disambig = hierarchy?.structure?.disambig || {};
  const entityHref = (id, lbl) => formatEntityPath(id, { slug: buildEntitySlug(lbl, disambig?.[id]?.year || '') });
  const renderLogBtn = (id, lbl) => (interactive && canLogConsumption && id)
    ? `<button type="button" class="part-log-btn" data-part-log-qid="${escHtml(id)}" data-part-log-label="${escHtml(lbl)}" title="Add consumption for ${escHtml(lbl)}" aria-label="Add consumption for ${escHtml(lbl)}">+</button>`
    : '';

  const renderBranch = (pid, visited, budget, depth) => {
    if (depth > 10 || visited.has(pid) || budget.remaining <= 0) return '';
    const nextVisited = new Set(visited);
    nextVisited.add(pid);
    let html = '';

    const childMap = byParent.get(pid);
    if (childMap && childMap.size > 0 && budget.remaining > 0) {
      const children = Array.from(childMap.values()).sort((a, b) => ordVal(a.ordinal) - ordVal(b.ordinal));
      const anyOrdinal = children.some(c => c.ordinal);
      const anyHasKids = children.some(c => !nextVisited.has(c.childId) && byParent.get(c.childId)?.size > 0);
      let omittedHere = 0;
      html += '<ul class="parts-tree">';
      for (const child of children) {
        if (nextVisited.has(child.childId)) continue;
        if (budget.remaining <= 0) { omittedHere++; continue; }
        budget.remaining--;

        const isCurrent = child.childId === qid;
        const ordinal = child.ordinal
          ? `<span class="part-num">${escHtml(child.ordinal)}.</span>`
          : (anyOrdinal ? '<span class="part-num">·</span>' : '');
        const cLabel = child.child || child.childId;
        const cHref = entityHref(child.childId, cLabel);
        const mainLink = `<a href="${escHtml(cHref)}">${escHtml(cLabel)}</a>${qSupHtml(child.childId)}`;
        const titleHtml = `${ordinal}<span class="part-label">${isCurrent ? '<strong class="current-entry">' : ''}${mainLink}${isCurrent ? '</strong>' : ''}</span>`;
        const statsHtml = statsByQid?.[child.childId] || '';

        const childHtml = renderBranch(child.childId, nextVisited, budget, depth + 1);
        const logBtn = renderLogBtn(child.childId, cLabel);
        if (childHtml) {
          const openAttr = expandMode === 'all'
            ? ' open'
            : (expandMode === 'none' ? '' : ((isCurrent || childHtml.includes('current-entry')) ? ' open' : ''));
          const aggText = renderAggBadge(child.childId);
          const rightSide = (statsHtml || aggText || logBtn) ? `<span class="parts-row-badges">${statsHtml}${aggText}${logBtn}</span>` : '';
          html += `<details class="parts-tree"${openAttr}>
            <summary><span class="tree-caret">▸</span><span class="parts-row-title">${titleHtml}</span>${rightSide}</summary>
            <div class="tree-children">
              ${renderGutter()}
              ${childHtml}
            </div>
          </details>`;
        } else {
          const caretSpacer = anyHasKids ? '<span class="tree-caret tree-caret-spacer" aria-hidden="true">▸</span>' : '';
          const rightSide = (statsHtml || logBtn) ? `<span class="parts-row-badges">${statsHtml}${logBtn}</span>` : '';
          html += `<li class="parts-row">${caretSpacer}<span class="parts-row-title">${titleHtml}</span>${rightSide}</li>`;
        }
      }
      if (omittedHere > 0) {
        html += `<li class="parts-row"><span class="small-id">… ${omittedHere} more parts omitted for performance</span></li>`;
      }
      html += '</ul>';
    }

    for (const tree of trees) {
      if (budget.remaining <= 0) break;
      if (tree.type === 'flat-collection' && (tree.container === pid || (depth === 0 && tree.members?.some(m => m.id === pid)))) {
        html += '<div class="flat-collection"><ul>';
        let omittedFlat = 0;
        for (const m of (tree.members || [])) {
          if (budget.remaining <= 0) { omittedFlat++; continue; }
          budget.remaining--;
          const isCurrent = m.id === qid;
          const mLabel = m.label || m.title || m.id;
          const ord = m.ordinal ? `${escHtml(m.ordinal)}. ` : '';
          const mHref = entityHref(m.id, mLabel);
          const mStats = statsByQid?.[m.id] || '';
          const mLogBtn = renderLogBtn(m.id, mLabel);
          const mRight = (mStats || mLogBtn) ? ` <span class="parts-row-badges">${mStats}${mLogBtn}</span>` : '';
          html += `<li class="parts-row"><span class="parts-row-title">${isCurrent ? '<strong class="current-entry">' : ''}${ord}<a href="${escHtml(mHref)}">${escHtml(mLabel)}</a>${isCurrent ? '</strong>' : ''}</span>${mRight}</li>`;
        }
        if (omittedFlat > 0) {
          html += `<li class="small-id">… ${omittedFlat} more items omitted for performance</li>`;
        }
        html += '</ul></div>';
      }
    }
    return html;
  };

  let directSeqHtml = '';
  if (seq.previous?.id) {
    const pLabel = seq.previous.label || seq.previous.id;
    const pHref = entityHref(seq.previous.id, pLabel);
    directSeqHtml += `<p>Follows: <a href="${escHtml(pHref)}">${escHtml(pLabel)}</a>${qSupHtml(seq.previous.id)}</p>`;
  }
  if (seq.next?.id) {
    const nLabel = seq.next.label || seq.next.id;
    const nHref = entityHref(seq.next.id, nLabel);
    directSeqHtml += `<p>Followed by: <a href="${escHtml(nHref)}">${escHtml(nLabel)}</a>${qSupHtml(seq.next.id)}</p>`;
  }

  const p179Sup = `<sup class="id-sup"><a href="https://www.wikidata.org/wiki/Property:P179" target="_blank" rel="noopener">P179</a><span class="sqid-link">·<a href="https://sqid.toolforge.org/#/view?id=P179" target="_blank" rel="noopener">sqid</a></span></sup>`;
  const seriesOpenAttr = expandMode === 'none' ? '' : ' open';
  const sections = [];

  if (parentRoots.length > 0) {
    for (const rootId of parentRoots) {
      const rLabel = labelMap.get(rootId) || rootId;
      const rHref = entityHref(rootId, rLabel);
      const leftText = `Part of the series${p179Sup}`;
      const rightText = `<a href="${escHtml(rHref)}">${escHtml(rLabel)}</a>${qSupHtml(rootId)}`;
      const aggText = renderAggBadge(rootId, 'consumed ');
      const summaryText = `<span class="summary-left">${leftText} : ${rightText}</span>${aggText}`;
      const budget = { remaining: 600 };
      const bodyHtml = renderBranch(rootId, new Set(), budget, 0);
      sections.push(`<div class="prop-section">
        <details class="series-details"${seriesOpenAttr}>
          <summary>${summaryText}<span class="chevron">▼</span></summary>
          <div class="series-body">${bodyHtml}${directSeqHtml}</div>
        </details>
      </div>`);
    }
  } else if (directSeqHtml) {
    sections.push(`<div class="prop-section">
      <details class="series-details"${seriesOpenAttr}>
        <summary><span class="summary-left">Sequencing</span><span class="chevron">▼</span></summary>
        <div class="series-body">${directSeqHtml}</div>
      </details>
    </div>`);
  }

  const toggleBtn = interactive
    ? `<button type="button" class="btn-ghost" onclick="toggleDetails('seriesContainer', this)">collapse all</button>`
    : (expandToggleHref
        ? `<a class="btn-ghost" href="${escHtml(expandToggleHref)}" rel="nofollow">${expandMode === 'none' ? 'expand all' : 'collapse all'}</a>`
        : '');

  return `<div id="seriesContainer" class="series-sections">
    <div class="properties-toolbar">
      <span class="section-label">Series / Sequencing / Parts${metaBarHtml}</span>
      ${toggleBtn}
    </div>
    ${sections.join('')}
  </div>`;
}
