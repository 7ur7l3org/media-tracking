# ueue — ACP Gemini Roadmap & Working Notes

In-place evolution of `media-tracking` (`mattress` = dev, `mistress` = prod at `https://ueue.7ur.it/`). Reference prototypes live in `scratch-prototyping/`.

## North Star
- **Client-first, zero-trust `ueue`:** User git repos & tokens stay in browser by default; keep data/render modules pure & DOM-free (`site/js/yew/`) so public Edge SSR / No-JS / embeds reuse the exact same logic with zero user state.
- **Public `yew` vs. user `ueue` split:** Public entity/hierarchy/art/search data has zero user state and can be edge-cached & SSR'd cleanly for everyone.
- **No framework bloat:** Zero build step, native ES modules, independent async page slots.
- **High-priority mission — upstream Wikidata contribution:** Make it frictionless to contribute missing media info (descriptions, seasons/episodes, partonomy links, authority IDs, `P8966` URL patterns) back to Wikidata for the good of the ecosystem.

---

## Completed Foundations (Tagged)
- **Phase 1 & 1b (core):** `sparql.js` failover (`query-next` → `qlever.dev` → `query.wikidata.org`), `hierarchy.js` v2/v3, async slots, IDB + Cloudflare Edge SWR, Debug HUD, `deno test`.
- **Phase 2 (`acp-hub-gemini-phase-2-editorial-ui-cover-art`):** Obsidian-gold & warm-paper editorial hero, TVDB/Wiki/Commons cover art, `yew` vs `ueue` UI split, copy buttons, natural columns.
- **Phase 3a (`acp-hub-gemini-phase-3a-wisp-github-app-settings`):** Zero-trust Wisp v1 relay + WASM Epoxy-TLS, GitHub App Device Flow, `settings.html` + private `ueue-account-settings-7ur`, Edge search covers.
- **Phase 3b (`acp-hub-gemini-phase-3b-multi-repo-dag`):** Clobbered data audit & recovery, clobber-proof `navigator.locks` + `BroadcastChannel` sync, multi-content-repo DAG `imports`, JSON Schemas, `ueue-trakt-import-7ur` seed.
- **Phase 4a (`acp-hub-gemini-phase-4a-clean-urls-partonomy-refs`):** Clean Git-ref URLs (`/<slug>.Q<id>` & partonomy `/<root>/<ord>`), cached `~<type>` disambiguation, collapsible `▸ @ /...` Refs bar.
- **Phase 4b (`acp-hub-gemini-phase-4b-magic-resolver-unified-search`):** Universal URL/ID resolver on `/` & unified multi-provider Search, Edge SWR `/api/yew/magic` + HTTP redirect unwrapping, `#magic-from=` provenance whisper.
- **`SEO-1` (`acp-hub-gemini-seo-1-edge-ssr-nojs-embeds`):** Portable host-agnostic `site/js/yew/ssr.js` + single-source-of-truth `site/js/yew/render.js` (Hero, Cover Art, Refs bar, `property-closure` Properties, Partonomy with leaf counts & conditional caret alignment, Version Colophon), thin `functions/_middleware.js` + `site/_routes.json` + `site/robots.txt`, OpenGraph/JSON-LD embeds, `301` canonicals, full No-JS Search (`/?q=`), `?nojs=1` preview, local-TZ colophon, zero-jump Back-button scroll restore, and built-in Embed & SSR Inspector (`test.html`).
- **`SEO-1b` (`acp-hub-gemini-seo-1b-embeds-jsonld-googlebot` + streaming/racing/TVDB polish):** Googlebot JS-hydration SSR preservation (never clobber SSR DOM on `robots.txt`/network failure), direct `upload.wikimedia.org` URLs for Commons art, single-query unlimited-depth `P31 → P279* → P1709` Schema.org JSON-LD + Cloudflare edge cache, rank- & `P8460`-aware `P1630` formatter resolver (direct IMDb URLs over Toolforge + skip deprecated VIAF), pre-paint `localStorage` TVDB cover upgrade + 240ms overlay crossfade, 3-stage progressive HTML streaming on cold SSR misses (`<head>` + Hero in ~67ms → `#propertiesSlot` → `#seriesSlot` + footer), and true JS-vs-stream racing (`async=false` ordered script boot in Flush 1 + `MutationObserver` slot deduplication).

---

## Active Backlog (Stable IDs, Reprioritizable)

### Now (Active Focus)
- [ ] **`WD-1` — Upstream Wikidata Contribution, Data Completeness & 3rd-Party Site Plugs (VERY HIGH PRIO):** Make upstreaming missing entities/seasons/episodes effortless so `ueue` stays fresh instead of outdated (e.g. *American Dad!* missing latest-season episodes on Wikidata makes tracking a hard sell!). Surface gaps directly from TVDB / TMDB / Wikipedia / IMDb / MAL right inside entity & series partonomy views, with 1-click pre-filled Wikidata create/edit links, QuickStatements batch creation for missing episodes/seasons, and upstreaming missing poster & background artwork directly into Wikimedia (Commons / Wikipedia / Wikidata `P18`/`P154`) MAL-style.
- [ ] **`SEO-2` — Licensing + Google Search Console Indexing & Sitemap:** Decide & add `LICENSE` (e.g. AGPLv3 vs MIT/Apache-2.0 + Wikidata CC0 attribution `NOTICE`) before public indexing; verify `ueue.7ur.it` in Google Search Console (Cloudflare DNS TXT), optional `sitemap.xml`, and inspect initial URLs so `"drive my car ueue"` indexes.

### Next (High Priority)
- [ ] **`DISC-1` — "Most Popular / Highest-Rated" by Any Type or Genre (HIGH PRIO):** Answer the inverse of All Releases (e.g. *"most popular / highest-rated disaster films"* or *"top gothic novels"*). Combine the full rolled-up Type & Genre `P279` trees with ranking signals: (a) open Wikidata/Wikipedia popularity (`wikibase:sitelinks` count for all-time cultural prominence + Wikimedia pageviews for current popularity), and (b) investigate joining external ratings via Wikidata IDs (e.g. IMDb public `title.ratings.tsv.gz` via `P345`, TMDB/MAL/OpenLibrary/MusicBrainz where available).
- [ ] **`SHARE-1` — Public Watch & Queue Share Pages:** Public read-only share pages for any public GitHub tracking repo (e.g. `/@<owner>/<repo>` + `/queues` & `/consumptions`) fetched directly from GitHub with zero server DB — full SSR + Discord/OG embeds, supports selective public vs private multi-repo split, and 1-click `+ Mount read-only` follow for logged-in `ueue` users.
- [ ] **`SRCH-1` — Multi-Provider Search (Wikibase GraphQL + Wikimedia Vector Search + Google `site:wikidata.org`):** Pluggable search provider seam (`mwapi` + Vector Search + Google/Serper `site:wikidata.org` + resolver) + Wikibase GraphQL entity/graph fetches + search regression suite (`selfie`, `spy game`, `dr stone`, `"nathan for you"`, `"chasing secrets"`, `i am sam`, `seinfelt`, `monagatari`, etc.).
- [ ] **`TRACK-1` — Pretty Consumptions & Queue Votes Pages + Stats + Auto-Closing Votes:** Visual polish, cute statistics, repo/contributor filtering, and review past notes on auto-closing queue votes via consumptions.
- [ ] **`HOME-1` — Public Home Page Iteration (Step 2, WIP):** Streaming cold-load `/` with durable KV upstream caching + All Releases (`feed/month/quarter/year`, month dividers, `batch 25/50/100/250`, lazy-expanding full Wikidata `P279` trees for both type/medium and genre with top axis-aware search) + vertical Trending timeline (`Dec 2026 (to date)` + `Nov 2026`, cumulative dedup badges, pluggable `views / breakout / hot / reddit` ranking algorithms with inline scores) + Newly Added live SSE firehose. Next ideas to explore: **card descriptions & quick previews** (e.g. corner info/preview trigger or hover/tap popover on home cards), reverse-dedup ("anchor in starting month + still going strong"), optional Google Trends RSS strip, and keyless public cover-art fallbacks (Open Library, Cover Art Archive, Steam CDN, Openverse).
- [x] **`WD-4` — Sitelinks Section on Entity Pages:** Shipped inside Properties (after Other) with smart auto-open on sparse entities (`<= 6` sitelinks or `<= 2` properties) and 1:1 SSR/No-JS/JS parity via `render.js`.

### Research / Simmering (Pull Early to Inform Future Builds)
- [ ] **`RES-1` — Wikidata Season & Episode Granularity Standards:** Survey updated Wikidata community guidance, WikiProject Television/Anime standards, and notability sentiment around season & episode QIDs.
- [ ] **`RES-2` — Ontology & Knowledge Graph Landscape:** Deepen creative-work/genre ontology on Wikidata (`creative-work-ontology.js`) and survey recent ontology & KG tech developments in academia and OSS.
- [ ] **`RES-3` — Consumption-Based Recommendations & Public Shareable Recommendation Pages:** Explore ideas for suggestions based on consumption history and public shareable recommendation pages viewable without signing in.
- [ ] **`RES-4` — Formal Versioned Partonomy Spec & Resolver API:** Concrete, well-defined, versioned Partonomy Schema/Reference + API, evaluate a dedicated middleman Partonomy URL/API resolver vs. implicit site logic, and consider including release dates/years in partonomy (for chronological sorting of unordered siblings & subtle display without clutter).

### Later
- [ ] **`EXT-1` — Private Extensions & Templating + Item-Level `notes`:** Load user extensions from `ueue-account-settings-7ur/extensions/*.js` via Blob dynamic `import()` (reusing recursive `imports`) + clever templating, THEN build item-level `record.notes` editor on content pages on top of it.
- [ ] **`HOME-2` — Full Discovery Feeds & Entity Backlinks ("Other works by …"):** Netflix-style browsable rows, Wikipedia/Wikidata-news "latest relevant on Wikidata", Google Trends-style popularity signals, backlinks on directors/screenwriters/cast/genres/studios, **direct links from genre/type entity pages into filtered Home feeds** (`/?relGenre=Q…` / `/?relClass=Q…` for a clean `content → genre/type → other releases` discovery loop), and **Follow** buttons on any creator/genre/category to populate personal Home feeds.
- [ ] **`WD-2` — Always-Visible Wikidata Ecosystem Links:** Cleanly surface `sqid`, `Reasonator`, `Scholia`, and Wikibase GraphQL / API links on entity pages.
- [ ] **`WD-3` — Upstream `P8966` Missing-Pattern Helper:** When URL resolution falls back from `p8966-url` to `candidate-id` (e.g. `P4086` missing `anime.php?id=`), surface a direct link to add the missing `P8966` pattern upstream on Wikidata.
- [ ] **`UI-1` — Artwork Gallery, Favorite Picker & Public Banner/Backdrop Art:** Browse all available posters/backdrops (TVDB + Wikipedia/Commons) in a lightweight gallery, save preferred poster/backdrop per QID (`ueue-config.json` -> `favoriteArt`), and investigate public banner/backdrop art sources that don't require a TVDB key (instead of only blurring the poster for logged-out / No-JS / non-TVDB views).
- [ ] **`UI-2` — Rename "Magic" Resolver:** Pick a less magical, clearer name for the universal URL/ID resolver longer term.
- [ ] **`UI-3` — Series Descriptions & Polish:** Surface series descriptions cleanly; strip any remaining legacy `/index.html` links.

### Parked / Infra / Companion Projects
- [ ] **`TRAKT-1` — Clean Trakt Re-Conversion (`ueue-trakt-import-7ur`):** Revisit `trakt-to-json/readme` once raw GDPR export is pulled from `gopi` (or fresh export) — fix episode→show QID fallback, watchlist notes, `trakt://` season URL bug, and release-dated consumptions (unknown earlier watch date → prefer recorded date + note).
- [ ] **`EXT-2` — Full External-Entity Pages (Non-Wikidata Keys):** Arbitrary external URI tracking/editing pages (lower priority than 3rd-party plugs supporting Wikidata upstreaming).
- [ ] **`PART-2` — Cross-Property Orphan Bridging (Punted):** Bridging orphan `P179`/`P361` flat-collection items upward through their container into enclosing `P527` franchise trees (held off for graph/perf & asymmetry reasons).
- [ ] **`INFRA-1` — Prod Telemetry & Optional Edge SWR for `wbgetentities`:** Track cold-load frequency & latency in prod; optional edge SWR for entity properties if cold loads stay sluggish.
- [ ] **`INFRA-2` — Non-GitHub Git Remotes & Off-the-Shelf Wisp Relay:** Codeberg/Forgejo/GitLab + per-repo token overrides behind `GitHostAdapter`; optional swap to `MercuryWorkshop/wisp-server-workers`.
- [ ] **`COMP-1` — Split `equeue` into Its Own Shared Content Repo:** Migrate `equeue` votes out of `ueue-tracking-content-7ur` into a dedicated shared repo for direct collaborator mounting/voting.
- [ ] **`COMP-2` — Instagram DM → `equeue` Auto-Ingest:** Companion pipeline detecting shared movie/show reels/clips in IG DMs and resolving to Wikidata QIDs (comment scraping, reverse image/frame lookup, audio/Content ID/copyright metadata) to commit queue votes.
