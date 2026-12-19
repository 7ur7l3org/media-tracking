# ueue — ACP Gemini Working Notes

In-place evolution of `media-tracking` (`mattress` branch). Reference prototypes live in `scratch-prototyping/` (including `u3ue` submodule).

## North Star (broad strokes)
- **Client-first, zero-trust `ueue`**: user git repo + tokens stay in browser by default; keep data/render modules DOM-free and actions clean so authenticated SSR / No-JS stays possible later without rewrites.
- **Public `yew` vs. user `ueue` split**: public entity/hierarchy/art/search data has zero user state.
- **Swappable, versioned seams**: carve one clean ES-module seam at a time (`v1` legacy fallback vs. `v2` new impl via config / `?v.*` URL params) so `ueue.7ur.it` never breaks.
- **No framework bloat**: zero build step, native ES modules, independent async page slots.
- **High-priority mission — upstream Wikidata contribution**: make it frictionless to contribute missing media info (descriptions, seasons/episodes, partonomy links, authority IDs) back to Wikidata off-site (pre-filled Wikidata create/edit links, QuickStatements, gap surfacing against IMDB/TVDB/MAL) for the good of Wikidata.

## Real-world bug genres (from `readme`)
1. **SPARQL & rendering fragility**: `descriptions.en` null crash (`Q131329005`), 26–60s WDQS hangs/503s blocking the entire page (`Q28856068`, `Q50650165`, `Q120382889`), no progress/timing visibility, duped series (`Q662`).
2. **Git sync & multi-tab corruption**: `lightning-fs` mutex timeouts, concurrent sync races creating orphan `mistress-session-*` branches (`422 no history in common`), CORS proxy `429`s, logout not nuking local repo, JSON parse errors overwriting repo with empty init.
3. **Search & UX friction**: slow/poor `wikibase:mwapi` search (quotes, typos, ranking), spacebar toggling `<details>`, `/index.html` polluting omnibox history, missing cover art & series descriptions.
4. **Auth & zero-trust transport**: PAT login UX, messy `localStorage` tokens, plaintext CORS proxy (`ueue-cors-proxy.7ur.workers.dev`) vs. Wisp/Epoxy TLS-in-WASM.

---

## Phased Task Board

### Phase 1 — Responsiveness, availability & first clean seams (done locally, ready to test/commit)
- [x] Fix `entity.descriptions.en` null crash in `site/js/rendering.js` (`Q131329005`)
- [x] Add layered `site/js/yew/config.js` (defaults → `localStorage` → `?v.*` URL params) + `site/js/yew/transport.js` (`fetch` seam)
- [x] Extract pure, DOM-free `site/js/yew/sparql.js` (portable `rdfs:label`, failover `query-next` → `qlever.dev` → `query.wikidata.org`, 60s unhealthy cooldown, timing/status metadata)
- [x] Extract `site/js/yew/hierarchy.js` (uses `sparql.js` + IndexedDB SWR cache + single-query `getP527Roots` + edge deduplication) alongside `v1` (`series.js`) toggle (`?v.hierarchy=v1|v2`)
- [x] Decouple `site/js/rendering.js` into independent async slots (header + local user tracking paint immediately; properties & hierarchy load non-blocking with status/retry/v1-v2 toggle)
- [x] Verify against test QIDs (`Q23558`, `Q4174738`, `Q886`, `Q462`, `Q131329005`, `Q28856068`, `Q662`) from Termux via Deno
- [x] Add `mul` label fallback + 5xx retry backoff in `site/js/yew/sparql.js` & `hierarchy.js`
- [x] Add mobile Debug HUD (`site/js/yew/debug-hud.js`: slot timings, endpoint health, Nuke Cache, Eruda on-load toggle)
- [x] Add single-page `site/test.html` (inline data checks + sequential/on-demand iframe preview) + `test/yew.test.js` (`deno test`)
- [x] Client SWR awareness UX (`cached X ago · checking live…` → `live · up to date` / `live · updated!` / `refresh failed`) + `qid`/`cold` telemetry + `dev-server.py` (`no-store` + `/__telemetry`)
- [x] Commit & deploy Phase 1 (client SWR + telemetry) to `mattress` & `mistress` (`ueue.7ur.it`)

### Phase 1b — Cloudflare Worker SWR + Prod Telemetry (in progress)
- [x] Cloudflare Pages Functions edge SWR cache (`functions/api/yew/hierarchy.js` + `property-closure.js`) with edge-HIT → live `?refresh=1` convergence & Settings toggle
- [ ] Prod telemetry collector endpoint (track cold-load frequency & latency in practice)
- [ ] Optional CF edge SWR for `properties` / `wbgetentities` if cold properties loads stay sluggish

### Phase 2 — Cover Art & UI Polish (tagged `acp-hub-gemini-phase-2-editorial-ui-cover-art`)
- [x] Pluggable `coverArt` async slot (optional client-side TVDB v4 + `enwiki` / other `*wiki` `pageimages` + Commons `P18`/`P154` + 2-hop parent fallback `P4908`/`P179`/`P361`) + *Drive My Car*-inspired obsidian-gold hero/backdrop editorial UI + watercolor warm-paper light hero
- [x] Quick UX polish: spacebar `<details>` fix, MediaWiki Search API pagination fix, 2-step delete guard, Reddit-style clickable tree gutters, tabular sequence numbers, `null`-ordinal sorting, masked PAT, unified header + asymmetric fading hairline search bar, Back-button search collapse, O(1) `renderPartsTree` + cycle guard + 1200-node budget (`Q19756`), clickable `art: <source>` corner badge, natural `table-layout: auto` property columns (`Q20687830`), unobtrusive copy buttons on all property values, surgical in-place tracking refresh
- [x] Clean `yew` (logged-out) vs. `ueue` (logged-in) UI separation (zero-flash `data-logged-in`, hides nav & tracking UI when logged out)
- [ ] **Artwork gallery & favorite picker:** Browse all available posters/backdrops (TVDB artworks + Wikipedia/Commons) in a lightweight gallery modal/drawer and remember the user's favored poster & backdrop per QID (in `ueue-config.json` -> `favoriteArt`)
- [ ] **Random / "I'm Feeling Lucky" button:** Jump to a random item — both an unscoped random Wikidata item and one scoped to `instance of` creative work / media (whatever Wikidata superset covers everything we normally track here)
- [ ] Series descriptions + strip remaining `/index.html` links

### Phase 3a — Zero-Trust Transport, GitHub App Auth, Account Settings & Edge Search Covers (tagged `acp-hub-gemini-phase-3a-wisp-github-app-settings` at `fc6fddc`)
- [x] Zero-trust Wisp v1 relay (`functions/api/wisp.js`) + browser WASM Epoxy-TLS (`site/js/yew/wisp-http.js`) for end-to-end encrypted `isomorphic-git` sync (eliminating plaintext CORS proxy)
- [x] Zero-trust GitHub App Device Flow (`ueue-media-tracker`, `Iv23lil2EblYR4yQVQdg`) with 6-month sliding auto-refresh, authorized repo discovery dropdowns, and `+ new private repo ↗` links; pre-filled Fine-Grained PAT template link for manual PATs
- [x] Dedicated `site/settings.html` + user icon nav (`👤`) + private `ueue-account-settings-7ur` (`ueue-config.json` + synced `tvdb-covers.json` cache) with persisted dirty flag, explicit Save & Push / Discard & Pull, live git ops streaming, and commit SHA + relative age
- [x] Batched Cloudflare Edge-cached `/api/yew/covers` + local `yewSwrCache` + progressive client-side TVDB v4 search result thumbnails (`object-fit: contain`) + 2-line editorial search cards (year, runtime, seasons/episodes, type, tracking pill)
- [x] Never nuke/re-init repo on JSON syntax error (`backend.js`); wipe local `/repo` & `/settings-repo` cleanly on logout; live upstream deploy detection (`deploying…` → `↻ Reload`)

### Phase 3b — Data Recovery, Offline Sync & Multi-Content Repos (tagged `acp-hub-gemini-phase-3b-multi-repo-dag`)
- [x] **HIGH PRIO DATA RECOVERY:** Audited all 2,880 commits / 6 branches / 44 PRs of `7ur7l3org/ueue-tracking-content-7ur` & restored all 15 clobbered consumptions + 12 clobbered/orphaned queue votes (`45688b0`)
- [x] **Clobber-proof local sync:** `navigator.locks` cross-tab exclusive lock + `BroadcastChannel` live multi-tab sync + atomic `mutateBackend()` read-modify-write (never commits stale per-tab RAM!); preserves classic git diverged session branches + PRs on remote divergence
- [x] **Multi-content-repo primitives + recursive DAG `imports` + formal JSON Schemas (`site/schemas/`):** Uniform `ueue-config.json` manifest with recursive `imports` (cycle-safe DAG, `ro` clamping), per-repo LightningFS + lock + classic diverged-branch sync, unified in-memory roll-up with targeted writes, `by` contributor attribution (self-hidden, collaborator-shown), 1-click Settings mount picker & blank-label badge hiding, MRU queue ordering, and repo filter pills
- [ ] **Clean Trakt archive repo (`ueue-trakt-import-7ur`):** Seeded with legacy `media-tracking.json` (`7074fdb`) for multi-repo testing; revisit past Trakt converter iterations/TODOs (`trakt-to-json/readme`) once raw export is pulled from `gopi` (or fresh GDPR export) — fix episode→show QID fallback, watchlist note formatting, `trakt://` season URL bug, and handle Trakt release-dated consumptions (unknown earlier watch date → prefer recorded date + note about unknown earlier watch date)
- [ ] **Item-level `notes` editor on content page** (edit/save the existing `record.notes` field directly on entity pages, alongside per-vote/per-consumption notes)
- [ ] **Pretty Consumptions & Queue Votes pages + auto-closing queue votes by consumptions:** Statistics, cute visual polish, repo/contributor filtering, and review past notes on auto-closing queue votes via consumptions
- [ ] Private extension/plugin loading from `ueue-account-settings-7ur/extensions/*.js` via Blob dynamic `import()` (reusing recursive `imports`)
- [ ] Optional swap to an off-the-shelf Wisp relay deployment (e.g. `MercuryWorkshop/wisp-server-workers`)
- [ ] Non-GitHub Git remotes (Codeberg / Forgejo / GitLab + per-repo token overrides) behind a clean `GitHostAdapter` seam

### Phase 4 — URL Design, Search/GraphQL, Non-Wikidata Keys & Upstream Wikidata
- [x] **URL design (Phase 4a — Clean URLs, Partonomy Refs & collapsible Refs bar, tagged `acp-hub-gemini-phase-4a-clean-urls-partonomy-refs`):**
  - **Resolved design decisions:** Two-primitive model with zero hardcoded source namespaces (`/imdb`, `/tvdb`, etc. rejected — only Wikidata QIDs + universal magic resolver). Root-level `/<slug>.Q<id>` and partonomy `/<slug>.Q<id>/<ord>/<ord>` (only root carries human slug + year; episode/season title stays in `<title>` so ordinal stays right at the end for 1-tap incrementing). Unordered edges fall back to slugified child title (auto-upgrading to `P1545` ordinal when present; `.Q<id>` collision fallback + Wikipedia-style disambiguation banner). Git-ref semantics: URL bar preserves whichever ref you opened; `<link rel="canonical">` and tracking storage always use canonical QID; legacy `/?id=Q…` and bare `/Q…` normalize via `replaceState`; Partonomy tree links directly to canonical `/<slug>.Q<id>`; collapsible `▸ @ /...` Refs bar right under hero (strict most→least specific order). (`/wd/` namespace & virtual missing-QID nodes kept in back of mind for later.)
  - [x] Colliding unordered sibling slugs disambiguated via `~<type>` → `~<year>` → `~<type>~<year>` → `.Q<id>`, enriched & cached directly inside the Cloudflare Edge + IDB hierarchy payload (`structure.disambig`).
  - [ ] **Formal versioned Partonomy Schema / Reference Spec + API:** Concrete, well-defined, versioned spec & API documentation explaining what the `ueue`/`yew` partonomy model actually is (roots, `P527` vs `P179`/`P361` flat-collections, ordinal/slug/disambiguator ref resolution rules, versioning, and external API usage).
  - [ ] *Consider dedicated Partonomy URL/API resolver mechanism:* Look into representing/resolving partonomy refs via an explicit URL/API resolver (like how external ID / IMDb resolvers redirect through a thin middleman service) instead of keeping all partonomy resolution implicit inside the site — worth evaluating if the partonomy algorithm & versioning get complex.
  - [ ] *Future partonomy consideration (punted):* Bridging orphan `P179`/`P361` flat-collection items (e.g. *Battle Trial Arc* `Q142448139`) upward through their container (`Q63686324`) into a broader enclosing `P527` franchise tree (`Q104918088`) — held off to avoid cross-property graph/perf blowup and asymmetric top-down resolution.
- [x] **Magic / Universal Resolver (Phase 4b — tagged `acp-hub-gemini-phase-4b-magic-resolver-unified-search`):** `/https://...`, `/magic/...`, and bare ID routing with `#magic-from=` right-aligned provenance whisper + unified multi-provider Search (Magic + `mwapi`, visible QIDs, uniform source pills, auto-open on unique hit, `/?q=` browser history, mobile share-sheet `"<title> <url>"` splitting) + Cloudflare Edge SWR `/api/yew/magic` (with HTTP 301/302 redirect unwrapping) + unresolved external-URL summary cards.
  - [ ] *Deferred — Upstream `P8966` contribution helper:* When Magic falls back from `p8966-url` to `candidate-id` (e.g. `myanimelist.net/anime.php?id=62542` missing a `P8966` pattern on `P4086`), surface a direct link/helper to add the missing `P8966` URL match pattern upstream on Wikidata.
- [ ] **HIGH PRIO — Search & Discovery (Wikibase GraphQL + Wikimedia Vector Search + Google `site:wikidata.org` search):** Pluggable multi-provider `search` seam (`mwapi` + Vector Search + Google/Serper `site:wikidata.org` + Magic) + Wikibase GraphQL entity/graph fetches + search regression suite (`selfie`, `spy game`, `dr stone`, `"nathan for you"`, `"chasing secrets"`, `i am sam`, `seinfelt`, `monagatari`, etc.).
- [ ] **HIGH PRIO — SEO & Google Search indexing:** Get `ueue.7ur.it` entity pages indexed cleanly in Google Search (Cloudflare Worker SSR / OpenGraph / JSON-LD / `<link rel="canonical">` / sitemaps / Search Console).
- [ ] **Upstream Wikidata contribution & 3rd-party site plugs** (pre-filled create/edit links, QuickStatements, gap surfacing against TVDB/IMDb/MAL; check updated Wikidata community guidance/standards on season & episode item granularity and notability sentiment).
- [ ] *Deferred — Non-Wikidata keys & full external-entity pages* (arbitrary external URI tracking/editing pages; lower priority than 3rd-party plugs supporting Wikidata upstreaming).
- [ ] Reuse pure `site/js/yew/` modules in Cloudflare Worker for public SSR / SEO / Discord OpenGraph previews

### Phase 5 — Home Page, Discovery Feeds, Backlinks & Ontology (later prio)
- [ ] **Rich Home Page & Feeds:** Netflix-style browsable rows + Wikipedia/Wikidata-news-style "latest relevant on Wikidata" + popularity/trending signals (Google Trends-style "what people are into right now") + Random / "I'm Feeling Lucky" button (unscoped + creative-work/media superset).
- [ ] **Followable Categories, Genres & Creators → Personal Feed:** Follow types, genres, directors, screenwriters, studios, etc. to populate a personal discovery feed on `/`.
- [ ] **Entity Backlinks ("Other works by …") & Always-Visible Wikidata Ecosystem Links:** Surface `sqid`, `Reasonator`, `Scholia`, and Wikibase GraphQL / API links cleanly on entity pages; add backlinks on directors/screenwriters/creators/genres (either inline on entity pages or in an "others by" view) to browse other works by the people behind what you're watching (and follow them into your feed).
- [ ] **Ontology & Knowledge Graph Landscape Research:** Deepen understanding of genres/types/creative-work ontology on Wikidata, and survey recent ontology & knowledge-graph tech developments in academia and OSS.

### Future / Companion Ideas
- [ ] **Split `equeue` into its own shared content repo** (later, not now — migrate `equeue` votes out of `ueue-tracking-content-7ur` into a dedicated shared repo so Eli/collaborators can mount & vote directly)
- [ ] **Auto-ingest into `equeue` from Instagram DMs:** Separate companion pipeline to detect shared movie/show reels/clips in Instagram messages and resolve them to Wikidata QIDs (via comment scraping, reverse image/frame lookup, audio/Content ID or copyright attribution metadata) and commit queue votes directly to the shared `equeue` content repo.
