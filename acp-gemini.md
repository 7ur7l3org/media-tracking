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
- [x] Pluggable `coverArt` async slot (optional client-side TVDB v4 + `enwiki` / other `*wiki` `pageimages` + Commons `P18`/`P154` + 2-hop parent fallback `P4908`/`P179`/`P361`) + *Drive My Car*-inspired obsidian-gold hero/backdrop editorial UI
- [x] Quick UX polish: spacebar `<details>` fix, MediaWiki Search API pagination fix, 2-step delete guard, Reddit-style clickable tree gutters, tabular sequence numbers, `null`-ordinal sorting, masked PAT
- [ ] **Artwork gallery & favorite picker:** Browse all available posters/backdrops (TVDB artworks + Wikipedia/Commons) in a lightweight gallery modal/drawer and remember the user's favored poster & backdrop per QID (in `localStorage` + synced `config.json` / `ueue-media-tracking.json`)
- [ ] Clean `yew` (logged-out) vs. `ueue` (logged-in) UI separation + series descriptions + copy buttons + strip remaining `/index.html` links

### Phase 3 — Git sync reliability, data recovery, auth & zero-trust transport
- [ ] **HIGH PRIO DATA RECOVERY:** Audit `7ur7l3org/tracking-repo` git history for any clobbered/lost `ueue-media-tracking.json` consumptions/votes & merge/recover cleanly
- [x] Serialize git sync operations via promise queue (`withGitLock` + `commitAndSync`) — next: offline reconciliation + multi-tab lock (`navigator.locks`)
- [ ] Never nuke/re-init repo on JSON syntax error; nuke local repo cleanly on logout; add "reset to mistress" button
- [ ] Repo-backed `config.json` + synced private API tokens (TVDB/TMDB/etc.) + private extension/plugin loading
- [ ] Explore proper GitHub App / Device Flow auth + Wisp/Epoxy TLS-in-WASM transport (eliminating plaintext CORS proxy)
- [ ] Test non-GitHub Git remotes (Codeberg / Forgejo / self-hosted) behind a clean `GitHostAdapter` seam (free private-repo branch protection!)

### Phase 4 — Search, Upstream Wikidata Contribution & Optional SSR
- [ ] **Explore Wikimedia Vector Search API + Wikibase GraphQL API** (semantic/typo-tolerant search without Google API keys + cleaner entity graph fetches)
- [ ] Pluggable `search` seam (`v1` mwapi vs. `v2` Wikidata Vector Search / Google/Serper / direct MediaWiki API) + search regression suite (`selfie`, `spy game`, `dr stone`, `"nathan for you"`, `"chasing secrets"`, `i am sam`, `seinfelt`, `monagatari`, etc.)
- [ ] Upstream Wikidata contribution helpers (pre-filled create/edit links, QuickStatements, gap surfacing)
- [ ] Evaluate utility of `[reasonator]` / `[scholia]` links alongside `[sqid][wikidata]`
- [ ] Reuse pure `site/js/yew/` modules in Cloudflare Worker for public SSR / SEO / Discord OpenGraph previews
