/* js/search.js */

function getQueryParams() {
  return new URLSearchParams(window.location.search);
}

function enableEnterSubmit(inputId, buttonId) {
  document.getElementById(inputId).addEventListener("keydown", function(e) {
    if (e.key === "Enter") {
      e.preventDefault();
      e.stopPropagation();
      document.getElementById(buttonId).click();
      this.blur();
    }
  });
}
enableEnterSubmit("searchInput", "searchButton");

// Mapping for creative type priority: lower numbers are higher priority.
// Note these priorities only apply to per-page result rendering, overall paginated search results are still in main result order
const creativeTypePriority = {
  // movies and tv
  "Q11424":      1, // film – sequence of images that give the impression of movement, stored on film stock
  "Q24856":      2, // film series – collection of related films in succession
  "Q117467246":  3, // animated television series – TV series done in the animation medium
  "Q202866":     4, // animated film – film for the cinema, television or computer screen that is made by using drawings, stop motion or computer animation
  "Q5398426":    5, // television series – connected set of television program episodes under the same title
  "Q1259759":    6, // miniseries – TV shows or series that have a predetermined number of episodes
  "Q24862":      7, // short film – any film not long enough to be considered a feature film
  "Q506240":     8, // television film – film format that is broadcast and distributed specifically for television networks.
  "Q1261214":    9, // television special – type of television program
  "Q21191270":  10, // television series episode – single installment of a television series

  // other media
  "Q58483083":  21, // dramatico-musical work – opera, musical play or show, revue or pantomime for which music has been specially written; for ballet use "choreographic work" (Q58483088)
  "Q7725634":   22, // literary work – written work read for enjoyment or edification
  "Q1279564":   23, // short story collection – book containing several short stories by a single author
  "Q1004":      24, // comics – creative work in which images and text convey information such as narratives
  "Q7889":      25, // video game – electronic game with user interface and visual feedback
  "Q47461344":  26, // written work – any work expressed in writing, such as inscriptions, manuscripts, documents or maps

  // music
  "Q482994":    41, // album – grouping of album releases by an artist usually released at the same time with the same title and tracks but in different formats for consumption (digital, CD, LP)
  "Q105543609": 42, // musical work/composition – Wikidata metaclass; legal concept of uniquely identifiable piece or work of music, either vocal or instrumental; NOT applicable to recordings, broadcasts, or individual publications of music in printed or digital form or on physical media
  "Q55850593":  43, // music track with vocals – track on a music release that features vocals
};

const searchLimit = 20;
let currentSearchTerm = "";
let searchSeq = 0;

function paintSearchThumb(qid, url, seq) {
  if (seq !== searchSeq || !url) return;
  const el = document.querySelector(`#searchResults .search-thumb[data-thumb-qid="${qid}"]`);
  if (!el || el.querySelector('img')) return;
  const img = document.createElement('img');
  img.loading = 'lazy';
  img.decoding = 'async';
  img.alt = '';
  img.addEventListener('load', () => img.classList.add('loaded'), { once: true });
  img.addEventListener('error', () => {
    img.remove();
    el.classList.add('no-thumb');
  }, { once: true });
  img.src = url;
  el.appendChild(img);
}

async function hydrateSearchThumbs(qids, seq) {
  if (!qids.length) return;
  const missing = [];
  // 1. Instant local yewSwrCache hits (includes client-side TVDB posters for visited items)
  if (window.yew?.coverArt?.getCachedCoverUrl) {
    const cached = await Promise.all(qids.map(async (q) => [q, await window.yew.coverArt.getCachedCoverUrl(q)]));
    if (seq !== searchSeq) return;
    for (const [q, url] of cached) {
      if (url) paintSearchThumb(q, url, seq);
      else missing.push(q);
    }
  } else {
    missing.push(...qids);
  }
  if (!missing.length) return;

  // 2. Single batched Cloudflare Edge-cached request for public enwiki/Commons thumbnails
  try {
    const edgeBase = window.yew?.getConfig?.().edgeApiBase || '/api/yew';
    const res = await fetch(`${edgeBase}/covers?ids=${encodeURIComponent(missing.join(','))}`);
    if (seq !== searchSeq) return;
    if (res.ok) {
      const data = await res.json();
      const covers = data?.covers || {};
      for (const q of missing) {
        if (covers[q]?.url) {
          paintSearchThumb(q, covers[q].url, seq);
        } else {
          document.querySelector(`#searchResults .search-thumb[data-thumb-qid="${q}"]`)?.classList.add('no-thumb');
        }
      }
      return;
    }
  } catch {}
  for (const q of missing) {
    document.querySelector(`#searchResults .search-thumb[data-thumb-qid="${q}"]`)?.classList.add('no-thumb');
  }
}

function performSearch(term, cont) {
  if (!term) return;
  // Expand the search section (push a lightweight history entry once so mobile Back collapses it)
  const det = document.getElementById("searchDetails");
  const wasOpen = Boolean(det?.open);
  if (det) det.setAttribute("open", "");
  if (!wasOpen && !history.state?.ueueSearchOpen) {
    try {
      history.pushState({ ...(history.state || {}), ueueSearchOpen: true }, "", location.href);
    } catch {}
  }
  currentSearchTerm = term;
  const mySeq = ++searchSeq;
  const offset = Math.max(0, Number(cont) || 0);
  const limit = searchLimit;

  // Call Wikidata's MediaWiki Search API directly (faster, real sroffset + totalhits, no Blazegraph dependency)
  const url = "https://www.wikidata.org/w/api.php?action=query&list=search&srnamespace=0" +
    "&srsearch=" + encodeURIComponent(term) +
    "&srlimit=" + limit +
    "&sroffset=" + offset +
    "&format=json&origin=*";
  document.getElementById('searchResults').innerHTML = "<p>Loading search results...</p>";

  let totalHits = null;

  persistentCachedJSONFetch(url)
    .then(data => {
      totalHits = data?.query?.searchinfo?.totalhits ?? null;
      const items = data?.query?.search || [];
      if (items.length === 0) {
        document.getElementById('searchResults').innerHTML = "<p>No results found.</p>";
        const prevBtn = offset > 0
          ? `<button type="button" id="searchPrevBtn">Previous</button>`
          : `<button type="button" disabled>Previous</button>`;
        document.getElementById('paginationControls').innerHTML = `${prevBtn} <button type="button" disabled>Next</button>`;
        document.getElementById('searchPrevBtn')?.addEventListener('click', () => performSearch(term, Math.max(0, offset - limit)));
        document.getElementById('pageInfo').innerHTML = totalHits != null ? `<span>0 results (${totalHits} total)</span>` : '';
        return null;
      }
      // Extract QIDs from search results
      const qids = items.map(it => it.title).filter(t => /^Q\d+$/.test(t));
      
      // Now fetch labels/descriptions and claims (for P31) using the Wikidata API.
      return Promise.all([
        fetchWikidataEntities(qids),
        fetchEntitiesClaims(qids)
      ]).then(([entities, claimsData]) => {
        // Build search results with computed priority and P31 claims.
        const searchResults = qids.map(qid => {
          const ent = entities[qid] || {};
          let priority = Infinity;
          const p31 = [];
          if (claimsData[qid] && claimsData[qid].claims && claimsData[qid].claims.P31) {
            claimsData[qid].claims.P31.forEach(claim => {
              if (
                claim.mainsnak &&
                claim.mainsnak.datavalue &&
                claim.mainsnak.datavalue.value &&
                claim.mainsnak.datavalue.value.id
              ) {
                const typeId = claim.mainsnak.datavalue.value.id;
                p31.push(typeId);
                if (creativeTypePriority[typeId] && creativeTypePriority[typeId] < priority) {
                  priority = creativeTypePriority[typeId];
                }
              }
            });
          }
          const isCreative = p31.some(typeId => creativeTypePriority.hasOwnProperty(typeId));
          return {
            id: qid,
            label: ent.label || qid,
            description: ent.description || "",
            priority: priority,
            p31: p31,
            isCreative: isCreative
          };
        });
        // Sort results by priority (lower value comes first)
        searchResults.sort((a, b) => a.priority - b.priority);
        return searchResults;
      });
    })
    .then(searchResults => {
      if (!searchResults) return { searchResults: [], p31Labels: {} };
      // Gather all P31 IDs from search results.
      const allP31IDs = new Set();
      searchResults.forEach(item => {
        item.p31.forEach(pid => allP31IDs.add(pid));
      });
      return (allP31IDs.size > 0 ? fetchWikidataItemLabels(Array.from(allP31IDs)) : Promise.resolve({}))
        .then(p31Labels => {
          return { searchResults, p31Labels };
        });
    })
    .then(({ searchResults, p31Labels }) => {
      if (!searchResults || searchResults.length === 0) return;
      let html = "<ul>";
      searchResults.forEach(item => {
        // Render P31 claims (instance of) concisely.
        let p31Html = "";
        if (item.p31 && item.p31.length > 0) {
          const renderedTypes = item.p31.map(pid => {
            const label = p31Labels[pid] || pid;
            return `<a href="https://www.wikidata.org/wiki/${pid}" target="_blank">${label}</a>`;
          });
          p31Html = " [" + renderedTypes.join(", ") + "]";
        }
        // Bold the item label if it is one of the known creative types.
        const labelHtml = item.isCreative ? `<strong>${item.label}</strong>` : item.label;
        html += `<li class="search-result-item">
                    <a class="search-thumb" href="index.html?id=${item.id}" data-thumb-qid="${item.id}" tabindex="-1" aria-hidden="true"></a>
                    <span>
                      <a href="index.html?id=${item.id}">${labelHtml} <span class="small-id">(${item.id})</span></a>
                      <span class="extra-link">
                        <span class="sqid-link">[<a href="https://sqid.toolforge.org/#/view?id=${item.id}" target="_blank">sqid</a>]</span>
                        [<a href="https://www.wikidata.org/wiki/${item.id}" target="_blank">wikidata</a>]
                      </span>
                      – ${item.description || ""}${p31Html}
                    </span>
                 </li>`;
      });
      html += "</ul>";
      if (mySeq !== searchSeq) return;
      document.getElementById('searchResults').innerHTML = html;
      hydrateSearchThumbs(searchResults.map(r => r.id), mySeq);
      
      const prevDisabled = offset <= 0 ? "disabled" : "";
      const nextDisabled = (searchResults.length < limit || (totalHits != null && offset + searchResults.length >= totalHits)) ? "disabled" : "";
      document.getElementById('paginationControls').innerHTML =
        `<button type="button" id="searchPrevBtn" ${prevDisabled}>Previous</button> ` +
        `<button type="button" id="searchNextBtn" ${nextDisabled}>Next</button>`;
      document.getElementById('searchPrevBtn')?.addEventListener('click', () => performSearch(term, Math.max(0, offset - limit)));
      document.getElementById('searchNextBtn')?.addEventListener('click', () => performSearch(term, offset + limit));
      
      const start = offset + 1;
      const end = offset + searchResults.length;
      const ofTotal = totalHits != null ? ` of ${totalHits}` : "";
      document.getElementById('pageInfo').innerHTML = `<span>Results ${start}–${end}${ofTotal}</span>`;
    })
    .catch(error => {
      document.getElementById('searchResults').innerHTML = "<p>Error searching data.</p>";
      console.error("Search error:", error);
    });
}

document.getElementById('searchButton').addEventListener('click', function(e) {
  e.preventDefault();
  e.stopPropagation();
  const inp = document.getElementById('searchInput');
  const q = inp ? inp.value.trim() : '';
  if (!q) {
    inp?.focus();
    return;
  }
  performSearch(q, 0);
});

document.getElementById('searchClearButton')?.addEventListener('click', function(e) {
  e.preventDefault();
  e.stopPropagation();
  const inp = document.getElementById('searchInput');
  if (inp) {
    inp.value = '';
    inp.focus();
  }
});

document.getElementById('searchCloseButton')?.addEventListener('click', function(e) {
  e.preventDefault();
  e.stopPropagation();
  const det = document.getElementById('searchDetails');
  if (det) {
    det.open = false;
    det.removeAttribute('open');
  }
  document.getElementById('searchInput')?.blur();
  if (history.state?.ueueSearchOpen) {
    try { history.back(); } catch {}
  }
});

// Keep #searchInput always editable without clicks or spacebar toggling <details>
const _searchSummaryEl = document.querySelector('#searchDetails > summary');
if (_searchSummaryEl) {
  _searchSummaryEl.addEventListener('click', (e) => {
    const det = document.getElementById('searchDetails');
    if (det && !det.open) {
      e.preventDefault();
      document.getElementById('searchInput')?.focus();
    }
  });
}
const _searchInputEl = document.getElementById('searchInput');
if (_searchInputEl) {
  _searchInputEl.addEventListener('click', (e) => e.stopPropagation());
  _searchInputEl.addEventListener('keyup', (e) => {
    if (e.key === ' ') e.preventDefault();
  });
}
