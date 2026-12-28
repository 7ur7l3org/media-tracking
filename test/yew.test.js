// test/yew.test.js
// Run: deno test --allow-net --allow-read test/yew.test.js

import { getConfig } from '../site/js/yew/config.js';
import { createTransport } from '../site/js/yew/transport.js';
import { createSparqlClient } from '../site/js/yew/sparql.js';
import { createHierarchyService } from '../site/js/yew/hierarchy.js';
import { resolveRepoDag, mergeContentRepos } from '../site/js/yew/repos.js';
import { parseRoute, buildEntitySlug, formatEntityPath, resolvePartonomyPath, computePartonomyRefs } from '../site/js/yew/router.js';

function assert(cond, msg) {
  if (!cond) throw new Error(`Assertion failed: ${msg}`);
}

Deno.test('config layering respects URL overrides', () => {
  const cfg = getConfig('?v.hierarchy=v1&sparql=wdqs');
  assert(cfg.versions.hierarchy === 'v1', 'expected hierarchy v1');
  assert(cfg.sparqlEndpoints[0].id === 'wdqs', 'expected wdqs first');
});

Deno.test('sparql failover skips broken endpoint and tracks health', async () => {
  const mockTransport = async (url) => {
    if (url.startsWith('https://broken.example')) throw new Error('boom');
    return new Response(JSON.stringify({ boolean: true }), { status: 200 });
  };
  const sparql = createSparqlClient({
    endpoints: [
      { id: 'broken', url: 'https://broken.example/sparql', timeoutMs: 500 },
      { id: 'good', url: 'https://good.example/sparql', timeoutMs: 500 },
    ],
    transport: mockTransport,
  });
  const res = await sparql.ask('ASK { wd:Q23558 wdt:P527 ?x . }');
  assert(res.boolean === true, 'expected true');
  assert(res.meta.endpoint === 'good', 'expected failover to good');
  const health = sparql.getHealth();
  assert(health[0].coolingMs > 0, 'broken endpoint should be cooling down');
  assert(health[1].last?.ok === true, 'good endpoint should be healthy');
});

Deno.test('hierarchy service deduplicates edges and uses SWR cache', async () => {
  const store = new Map();
  const cache = {
    async get(k) { return store.get(k) || null; },
    async set(k, data) { store.set(k, { fresh: true, stale: false, ageMs: 0, data }); },
  };
  const transport = createTransport({
    defaultHeaders: { 'User-Agent': 'ueue-test/0.1 (https://github.com/7ur7l3org/media-tracking)' },
  });
  const sparql = createSparqlClient({ transport });
  const svc = createHierarchyService({ sparql, cache });

  const h1 = await svc.exploreHierarchy('Q4174738');
  assert(h1._meta.source === 'live', 'first call should be live');
  assert(h1.ancestry.length >= 1, 'House episode should have ancestry');
  assert(h1.structure.trees.length >= 1, 'House episode should have tree');

  const h2 = await svc.exploreHierarchy('Q4174738');
  assert(h2._meta.source === 'cache-fresh', 'second call should hit fresh cache');

  // Another episode in the same House tree (Q4174748 Autopsy) should immediately hit shared-tree cache!
  const hSibling = await svc.exploreHierarchy('Q4174748');
  assert(hSibling._meta.cold === false, 'sibling episode should not be cold');
  assert(hSibling._meta.endpoints.includes('shared-tree'), 'sibling episode should hit shared-tree cache');
  assert(hSibling.structure.trees.length >= 1, 'sibling episode should immediately have full tree');
});

Deno.test('regression QIDs resolve cleanly (Q131329005, Q28856068, Q662)', async () => {
  const transport = createTransport({
    defaultHeaders: { 'User-Agent': 'ueue-test/0.1 (https://github.com/7ur7l3org/media-tracking)' },
  });
  const sparql = createSparqlClient({ transport });
  const svc = createHierarchyService({ sparql });

  for (const qid of ['Q131329005', 'Q28856068', 'Q662']) {
    const h = await svc.exploreHierarchy(qid);
    assert(h.entity === qid, `entity mismatch for ${qid}`);
    assert(Array.isArray(h.structure.trees), `trees missing for ${qid}`);
  }
});

Deno.test('resolveRepoDag walks recursive imports, stops cycles, and clamps ro mode', async () => {
  const configs = {
    'https://github.com/7ur7l3org/ueue-tracking-content-7ur': {
      imports: [
        { url: 'https://github.com/7ur7l3org/ueue-trakt-import-7ur', mode: 'ro', label: 'trakt' },
      ],
    },
    'https://github.com/7ur7l3org/ueue-trakt-import-7ur': {
      imports: [
        // Attempt to escalate back to rw from inside an ro repo — must stay clamped to ro!
        { url: 'https://github.com/community/public-lists', mode: 'rw', label: 'community' },
        // Cycle back to root content repo — must be skipped!
        { url: 'https://github.com/7ur7l3org/ueue-tracking-content-7ur', mode: 'rw' },
      ],
    },
    'https://github.com/community/public-lists': {
      imports: [],
    },
  };

  const dag = await resolveRepoDag({
    rootImports: [{ url: 'https://github.com/7ur7l3org/ueue-tracking-content-7ur', mode: 'rw', label: 'personal' }],
    readRepoConfig: async (r) => configs[r.url] || null,
  });

  assert(dag.repos.length === 3, `expected 3 repos, got ${dag.repos.length}`);
  assert(dag.repos[0].label === 'personal' && dag.repos[0].mode === 'rw', 'personal should be rw');
  assert(dag.repos[1].label === 'trakt' && dag.repos[1].mode === 'ro' && dag.repos[1].depth === 1, 'trakt should be ro depth 1');
  assert(dag.repos[2].label === 'community' && dag.repos[2].mode === 'ro' && dag.repos[2].depth === 2, 'transitive child of ro must be clamped to ro');
  assert(dag.cycles.length === 1, `expected 1 cycle detected, got ${dag.cycles.length}`);
});

Deno.test('mergeContentRepos combines rw + ro repos with provenance and queue ownership', () => {
  const rPersonal = { slug: '7ur7l3org__personal', url: 'https://github.com/7ur7l3org/personal', label: 'personal', mode: 'rw' };
  const rTrakt = { slug: '7ur7l3org__trakt', url: 'https://github.com/7ur7l3org/trakt', label: 'trakt', mode: 'ro' };
  const docPersonal = {
    meta: { queues: ['watchlist', 'equeue'] },
    media: {
      'http://www.wikidata.org/entity/Q1': {
        meta: { title: 'Test Film', description: '2025 film' },
        consumptions: [{ when: '2026-01-02T00:00:00.000Z', note: 'rewatch', by: '7ur7l3' }],
        'queue-votes': { watchlist: [{ when: '2026-01-01T00:00:00.000Z', note: 'p', by: '7ur7l3' }] },
      },
    },
  };
  const docTrakt = {
    meta: { queues: ['watchlist', 'trakt-unresolved'] },
    media: {
      'http://www.wikidata.org/entity/Q1': {
        meta: { title: 'Test Film', description: '' },
        consumptions: [{ when: '2020-05-01T00:00:00.000Z', note: 'imported from trakt' }],
        'queue-votes': { watchlist: [{ when: '2019-01-01T00:00:00.000Z', note: 'old trakt' }] },
      },
    },
  };

  const merged = mergeContentRepos([
    { repo: rPersonal, doc: docPersonal },
    { repo: rTrakt, doc: docTrakt },
  ]);

  const item = merged.media['http://www.wikidata.org/entity/Q1'];
  assert(item.consumptions.length === 2, 'expected 2 merged consumptions');
  assert(item.consumptions[0]._repo === rTrakt.slug && item.consumptions[0]._repoMode === 'ro', 'oldest consumption should be trakt ro');
  assert(item.consumptions[1]._repo === rPersonal.slug && item.consumptions[1].by === '7ur7l3', 'newest consumption should be personal rw');
  assert(item['queue-votes'].watchlist.length === 2, 'expected 2 merged watchlist votes');
  assert(merged.meta.queueOwners.watchlist.length === 2, 'watchlist owned by both repos');
  assert(merged.meta.queueOwners.equeue.length === 1 && merged.meta.queueOwners.equeue[0] === rPersonal.slug, 'equeue owned only by personal');
  assert(merged.meta.repos.length === 2, 'expected 2 repo stat entries');
});

Deno.test('router parses flat, partonomy, legacy, and slugified paths cleanly', () => {
  const r1 = parseRoute('/modern-family-2009.Q16756/1/1');
  assert(r1.kind === 'entity' && r1.rootQid === 'Q16756' && r1.slug === 'modern-family-2009', 'expected root Q16756');
  assert(r1.ordinals.length === 2 && r1.ordinals[0] === '1' && r1.ordinals[1] === '1', 'expected ordinals 1/1');

  const r2 = parseRoute('/', '?id=Q7194362');
  assert(r2.kind === 'entity' && r2.rootQid === 'Q7194362' && r2.legacy === true, 'expected legacy entity');

  const r3 = parseRoute('/Q16756/0/1a');
  assert(r3.kind === 'entity' && r3.rootQid === 'Q16756' && r3.ordinals[0] === '0' && r3.ordinals[1] === '1a', 'expected string ordinals');

  assert(buildEntitySlug('Drive My Car', '2021') === 'drive-my-car-2021', 'expected slug with year');
  assert(buildEntitySlug('2001: A Space Odyssey', '1968') === '2001-a-space-odyssey-1968', 'expected diacritic/colon slug');
  assert(formatEntityPath('Q16756', { slug: 'modern-family-2009', ordinals: ['1', '2'] }) === '/modern-family-2009.Q16756/1/2', 'expected formatted partonomy path');
});

Deno.test('router resolves partonomy paths, computes alt refs, and handles ambiguous/missing ordinals', () => {
  const hierarchy = {
    structure: {
      trees: [
        {
          type: 'hierarchy',
          root: 'Q16756',
          edges: [
            { parentId: 'Q16756', parent: 'Modern Family', childId: 'Q31388', child: 'Modern Family, season 1', ordinal: '1' },
            { parentId: 'Q31388', parent: 'Modern Family, season 1', childId: 'Q7194362', child: 'Pilot', ordinal: '1' },
            { parentId: 'Q31388', parent: 'Modern Family, season 1', childId: 'Q7194363', child: 'The Bicycle Thief', ordinal: '2' },
            { parentId: 'Q31388', parent: 'Modern Family, season 1', childId: 'Q999', child: 'Dup Ep 2', ordinal: '2' },
          ],
        },
      ],
    },
  };

  const ok = resolvePartonomyPath(hierarchy, 'Q16756', ['1', '1']);
  assert(ok.status === 'ok' && ok.qid === 'Q7194362' && ok.rootLabel === 'Modern Family', 'expected Q7194362');

  const amb = resolvePartonomyPath(hierarchy, 'Q16756', ['1', '2']);
  assert(amb.status === 'ambiguous' && amb.candidates.length === 2, 'expected ambiguous ordinal 2');

  const miss = resolvePartonomyPath(hierarchy, 'Q16756', ['1', '99']);
  assert(miss.status === 'missing' && miss.parentQid === 'Q31388' && miss.children.length === 3, 'expected missing ordinal 99 under Q31388');

  const refs = computePartonomyRefs(hierarchy, 'Q7194362');
  assert(
    refs.length === 2 &&
    refs[0].path === '/modern-family-season-1.Q31388/1' &&
    refs[1].path === '/modern-family.Q16756/1/1',
    `unexpected refs: ${JSON.stringify(refs)}`
  );

  // Slug fallback for unordered edge + automatic upgrade to ordinal when ordinal exists
  const bySlug = resolvePartonomyPath(hierarchy, 'Q16756', ['modern-family-season-1', 'pilot']);
  assert(
    bySlug.status === 'ok' &&
    bySlug.qid === 'Q7194362' &&
    bySlug.canonicalSegments[0] === '1' &&
    bySlug.canonicalSegments[1] === '1',
    `expected slug fallback + upgrade to 1/1, got ${JSON.stringify(bySlug)}`
  );

  // Colliding unordered siblings disambiguated by ~<type> -> ~<year> -> .Q<id>
  const mha = {
    structure: {
      trees: [{
        type: 'hierarchy',
        root: 'Q104918088',
        edges: [
          { parentId: 'Q104918088', parent: 'My Hero Academia', childId: 'Q106091435', child: 'My Hero Academia: Vigilantes', ordinal: null },
          { parentId: 'Q104918088', parent: 'My Hero Academia', childId: 'Q131534559', child: 'My Hero Academia: Vigilantes', ordinal: null },
        ],
      }],
    },
  };
  const dMap = {
    Q106091435: { type: 'manga series', typeSlug: 'manga-series', year: '2016' },
    Q131534559: { type: 'anime television series', typeSlug: 'anime-television-series', year: '2025' },
  };
  const mhaRefs = computePartonomyRefs(mha, 'Q131534559', dMap);
  assert(
    mhaRefs.length === 1 && mhaRefs[0].path === '/my-hero-academia.Q104918088/my-hero-academia-vigilantes~anime-television-series',
    `unexpected mhaRefs: ${JSON.stringify(mhaRefs)}`
  );
  const resAnime = resolvePartonomyPath(mha, 'Q104918088', ['my-hero-academia-vigilantes~anime'], dMap);
  assert(
    resAnime.status === 'ok' && resAnime.qid === 'Q131534559' && resAnime.canonicalSegments[0] === 'my-hero-academia-vigilantes~anime-television-series',
    `expected ~anime prefix resolution, got ${JSON.stringify(resAnime)}`
  );
});


import {
  normalizeMagicInput,
  classifyMagicQuery,
  extractCandidateIds,
  buildScore,
  tokenize,
} from '../site/js/yew/magic.js';

Deno.test('magic resolver normalizes inputs, classifies URLs/IDs safely, and scores hits', () => {
  // Collapsed double-slash fix
  assert(
    normalizeMagicInput('https:/www.imdb.com/title/tt0168366') === 'https://www.imdb.com/title/tt0168366',
    'should restore collapsed https://'
  );

  // Query classification
  const cUrl = classifyMagicQuery('https://www.imdb.com/title/tt0168366');
  assert(cUrl.shouldRun && cUrl.skipTextSearch && cUrl.reason === 'url', `bad url class: ${JSON.stringify(cUrl)}`);

  const cBareUrl = classifyMagicQuery('imdb.com/title/tt0168366');
  assert(cBareUrl.shouldRun && cBareUrl.skipTextSearch, `bad bare url class: ${JSON.stringify(cBareUrl)}`);

  const cId = classifyMagicQuery('tt0168366');
  assert(cId.shouldRun && !cId.skipTextSearch && cId.reason === 'id', `bad id class: ${JSON.stringify(cId)}`);

  const cYear = classifyMagicQuery('1984');
  assert(!cYear.shouldRun, 'plain 4-digit year should not auto-trigger magic');

  const cTitle = classifyMagicQuery('good will hunting');
  assert(!cTitle.shouldRun, 'normal title should not auto-trigger magic');

  // Candidate extraction & scoring
  const cands = extractCandidateIds('https://myanimelist.net/anime.php?id=48736');
  assert(cands.includes('48736'), `expected 48736 in ${JSON.stringify(cands)}`);

  const inTok = tokenize('https://myanimelist.net/anime.php?id=48736');
  const sMal = buildScore({ itemLabel: 'My Dress-Up Darling, season 1', propertyLabel: 'MyAnimeList anime ID' }, inTok);
  const sOther = buildScore({ itemLabel: 'Some Random Village', propertyLabel: 'GeoNames ID' }, inTok);
  assert(sMal.total > sOther.total, `expected MAL score (${sMal.total}) > other (${sOther.total})`);

  // /magic/... route parsing
  const rMagic = parseRoute('/magic/tt0168366', '');
  assert(rMagic.kind === 'magic' && rMagic.raw === 'tt0168366', `bad /magic route: ${JSON.stringify(rMagic)}`);
});


import { buildHeadTags, renderSsrBody, formatSnapshotTimestamp } from '../site/js/yew/ssr.js';
import { extractFormatterRules, resolveFormatterUrl } from '../site/js/yew/render.js';

Deno.test('P1630 formatter resolver skips deprecated ranks and prefers P8460 regex-matched direct URLs', () => {
  const imdbRules = extractFormatterRules([
    { rank: 'preferred', mainsnak: { datavalue: { value: 'https://wikidata-externalid-url.toolforge.org/?p=345&id=$1' } } },
    { rank: 'normal', mainsnak: { datavalue: { value: 'https://www.imdb.com/title/$1/' } }, qualifiers: { P8460: [{ datavalue: { value: 'tt\\d{7,8}' } }] } },
    { rank: 'normal', mainsnak: { datavalue: { value: 'https://www.imdb.com/name/$1/' } }, qualifiers: { P8460: [{ datavalue: { value: 'nm\\d{7,8}' } }] } },
    { rank: 'deprecated', mainsnak: { datavalue: { value: 'https://www.imdb.com/old/$1/' } }, qualifiers: { P8460: [{ datavalue: { value: 'tt\\d{7,8}' } }] } },
  ]);
  assert(resolveFormatterUrl(imdbRules, 'tt0119217') === 'https://www.imdb.com/title/tt0119217/', 'should resolve IMDb title directly');
  assert(resolveFormatterUrl(imdbRules, 'nm0000354') === 'https://www.imdb.com/name/nm0000354/', 'should resolve IMDb name directly');
  assert(resolveFormatterUrl(imdbRules, 'zz9999999') === 'https://wikidata-externalid-url.toolforge.org/?p=345&id=zz9999999', 'should fallback to preferred toolforge');

  const viafRules = extractFormatterRules([
    { rank: 'deprecated', mainsnak: { datavalue: { value: 'http://viaf.org/viaf/$1' } } },
    { rank: 'preferred', mainsnak: { datavalue: { value: 'https://viaf.org/en/viaf/$1' } } },
  ]);
  assert(resolveFormatterUrl(viafRules, '12345') === 'https://viaf.org/en/viaf/12345', 'should skip deprecated VIAF');
});

Deno.test('ssr.js generates canonical, OpenGraph, JSON-LD, and No-JS HTML cleanly', () => {
  const bundle = {
    status: 'ok',
    qid: 'Q107107865',
    label: 'Drive My Car',
    description: '2021 film directed by Ryusuke Hamaguchi',
    aliases: ['Doraibu Mai Kā'],
    year: '2021',
    canonicalSlug: 'drive-my-car-2021',
    canonicalPath: '/drive-my-car-2021.Q107107865',
    cover: { url: 'https://upload.wikimedia.org/example.jpg', source: 'wikipedia', sourceUrl: 'https://en.wikipedia.org/wiki/Drive_My_Car_(film)' },
    propertyRows: [
      { prop: 'P57', values: [{ type: 'wikidata', qid: 'Q11558301', display: 'Q11558301', hyperlink: 'Q11558301' }] },
      { prop: 'P136', values: [{ type: 'wikidata', qid: 'Q130232', display: 'Q130232', hyperlink: 'Q130232' }] },
      { prop: 'P345', values: [{ type: 'text', display: 'tt14039582', hyperlink: 'https://www.imdb.com/title/tt14039582/' }] },
    ],
    propDefinitions: {
      P57: { label: 'director', formatter: null },
      P136: { label: 'genre', formatter: null },
      P345: { label: 'IMDb ID', formatter: 'https://www.imdb.com/title/$1/' },
    },
    closureMapping: {
      P57: ['Q18618644'],
      P136: ['Q18618644'],
      P345: ['Q18614948'],
    },
    itemLabels: {
      Q11558301: 'Ryusuke Hamaguchi',
      Q130232: 'drama film',
    },
    sameAs: ['https://www.wikidata.org/entity/Q107107865', 'https://www.imdb.com/title/tt14039582/'],
    schemaType: 'Movie',
    ogType: 'video.movie',
    hierarchy: null,
    fetchedAt: Date.UTC(2026, 11, 19, 21, 48),
  };

  const head = buildHeadTags(bundle, { origin: 'https://ueue.7ur.it', currentPath: '/drive-my-car-2021.Q107107865' });
  assert(head.title === 'Drive My Car (2021) — ueue🫵', `bad title: ${head.title}`);
  assert(head.canonicalUrl === 'https://ueue.7ur.it/drive-my-car-2021.Q107107865', `bad canonical: ${head.canonicalUrl}`);
  assert(head.headHtml.includes('property="og:image"'), 'missing og:image');
  assert(head.headHtml.includes('og:site_name" content="ueue🫵"'), 'missing ueue emoji site_name');
  assert(head.headHtml.includes('twitter:card" content="summary"'), 'portrait poster should use compact summary card');
  assert(head.headHtml.includes('application/ld+json'), 'missing json-ld');
  assert(head.jsonLd['@type'] === 'Movie' && head.jsonLd.director?.[0]?.name === 'Ryusuke Hamaguchi', 'bad json-ld director');

  const body = renderSsrBody(bundle, { currentPath: '/drive-my-car-2021.Q107107865', cachedAgeMs: 120000, preserveParams: '?nojs=1', timeZone: 'UTC' });
  assert(body.heroHtml.includes('data-ssr="1"') && body.heroHtml.includes('Drive My Car'), 'missing SSR hero');
  assert(body.infoHtml.includes('Creative work') && body.infoHtml.includes('Authority control'), 'missing shared property-closure groups');
  assert(body.infoHtml.includes('Ryusuke Hamaguchi'), 'missing SSR info');
  assert(body.footerHtml.includes('fetched 2026-12-19 9:48:00 PM UTC') && body.footerHtml.includes('nojs=1&amp;refresh=1'), 'missing SSR footer freshness/preserved nojs');
  assert(formatSnapshotTimestamp(Date.UTC(2026, 11, 19, 21, 48, 15), 'UTC') === '2026-12-19 9:48:15 PM UTC', 'bad UTC timestamp');
});

import { renderHomeHtml, resolveCalendarWindow } from '../site/js/yew/home.js';

Deno.test('home.js renders Releases calendar windows, Trending (creative/all), Newly Added, and Random links', () => {
  const wMonth = resolveCalendarWindow('month', '2026-11');
  assert(wMonth.label === 'Nov 2026' && wMonth.startIso === '2026-11-01' && wMonth.endIso === '2026-11-30' && wMonth.prevVal === '2026-10', `bad month win: ${JSON.stringify(wMonth)}`);
  const wQ = resolveCalendarWindow('quarter', '2026-Q2');
  assert(wQ.label === 'Q2 2026' && wQ.startIso === '2026-04-01' && wQ.endIso === '2026-06-30' && wQ.prevVal === '2026-Q1', `bad quarter win: ${JSON.stringify(wQ)}`);
  const wY = resolveCalendarWindow('year', '2024');
  assert(wY.label === '2024' && wY.startIso === '2024-01-01' && wY.endIso === '2024-12-31' && wY.prevVal === '2023', `bad year win: ${JSON.stringify(wY)}`);
  const bundle = {
    recentlyReleased: [{ qid: 'Q124714245', label: 'Dune: Part Three', path: '/dune-part-three-2026.Q124714245', date: '2026-12-18', type: 'film', thumbUrl: '' }],
    trending: {
      date: '2026-12-19',
      creative: [{ qid: 'Q60834962', label: 'Dune', path: '/dune.Q60834962', views: 87598, viewsText: '87.6k', type: 'film', thumbUrl: '' }],
      all: [{ qid: 'Q5', label: 'Human', path: '/human.Q5', views: 200000, viewsText: '200.0k', type: '', thumbUrl: '' }],
    },
    newlyAdded: {
      creative: [{ qid: 'Q142850001', label: 'Brand New Film', description: '2026 film', type: 'film', path: '/brand-new-film.Q142850001' }],
      all: [{ qid: 'Q142850624', label: 'New Item', description: 'test', path: '/new-item.Q142850624' }],
    },
    fetchedAt: Date.UTC(2026, 11, 20, 12, 0, 0),
  };
  const hCreative = renderHomeHtml(bundle, { trendingScope: 'creative', timeZone: 'UTC' });
  assert(hCreative.mainHtml.includes('/random?scope=creative') && hCreative.mainHtml.includes('Dune: Part Three'), 'missing random or recent');
  assert(hCreative.mainHtml.includes('data-toggle-pane="trending:creative">') && hCreative.mainHtml.includes('data-toggle-pane="trending:all" hidden>'), 'should show creative trending and hide all by default');
  const hAll = renderHomeHtml(bundle, { trendingScope: 'all', timeZone: 'UTC' });
  assert(hAll.mainHtml.includes('data-toggle-pane="trending:all">') && hAll.mainHtml.includes('data-toggle-pane="trending:creative" hidden>'), 'should show all trending when scope=all');
});

import { createCoverProbeCache } from '../functions/lib/cover-dead.js';
import { resolveCoversBatch } from '../site/js/yew/cover-art.js';

Deno.test('cover-probe KV cache: single KV read + <=1 KV write, enforces subrequest budget, and inherits parent on 404', async () => {
  const kv = new Map();
  let kvGets = 0;
  let kvPuts = 0;
  const store = {
    async getJson(k) { kvGets++; return { value: kv.has(k) ? JSON.parse(kv.get(k)) : null }; },
    async putJson(k, v) { kvPuts++; kv.set(k, JSON.stringify(v)); },
  };
  let headCalls = 0;
  const mockHead = async (url) => {
    headCalls++;
    if (url.includes('tt43329993')) return { status: 404, ok: false };
    return { status: 200, ok: true };
  };

  // Request 1: budget=2 probes tt43329993 (404) + tt11041332 (200), defers tt99999999 (budget reached)
  const pc1 = await createCoverProbeCache(store, { maxProbes: 2, headCheck: mockHead });
  const fetchJson = async (url) => {
    if (url.includes('Q106830311')) {
      return { entities: { Q106830311: { id: 'Q106830311', labels: { en: { value: 'Yellowjackets' } }, claims: { P345: [{ mainsnak: { datavalue: { value: 'tt11041332' } } }] }, sitelinks: {} } } };
    }
    return { query: { pages: {} } };
  };
  const ep = {
    id: 'Q143060156',
    claims: {
      P345: [{ mainsnak: { datavalue: { value: 'tt43329993' } } }],
      P179: [{ mainsnak: { datavalue: { value: { 'entity-type': 'item', id: 'Q106830311' } } } }],
    },
    sitelinks: {},
  };
  const covers = await resolveCoversBatch({ Q143060156: ep }, { fetchJson, deadUrls: pc1.deadUrls, probeUrl: pc1.probeUrl });
  assert(covers.Q143060156?.url?.includes('tt11041332') && covers.Q143060156?.inherited === true, `expected inherited parent cover: ${JSON.stringify(covers)}`);
  // Third distinct URL hits budget -> deferred (optimistic true, no 3rd HEAD)
  const thirdOk = await pc1.probeUrl('https://live.metahub.space/poster/medium/tt99999999/img');
  assert(thirdOk === true, 'deferred probe should pass through optimistically');
  assert(pc1.stats().probed === 2 && pc1.stats().deferred === 1, `unexpected stats: ${JSON.stringify(pc1.stats())}`);
  await pc1.flush();
  assert(kvPuts === 1, `expected 1 KV write, got ${kvPuts}`);

  // Request 2: warm KV hit -> 0 HEAD requests for already-probed URLs, probes the previously deferred 3rd URL!
  headCalls = 0;
  const pc2 = await createCoverProbeCache(store, { maxProbes: 2, headCheck: mockHead });
  assert(await pc2.probeUrl('https://live.metahub.space/poster/medium/tt43329993/img') === false, 'cached 404 should return false with 0 HEAD');
  assert(await pc2.probeUrl('https://live.metahub.space/poster/medium/tt11041332/img') === true, 'cached 200 should return true with 0 HEAD');
  assert(headCalls === 0, `expected 0 HEAD calls on cached URLs, got ${headCalls}`);
  assert(await pc2.probeUrl('https://live.metahub.space/poster/medium/tt99999999/img') === true, 'deferred URL should now be probed');
  assert(headCalls === 1, `expected 1 HEAD call for newly probed URL, got ${headCalls}`);

  // Per-unit upstream cache: wd/wp/tv persist across requests, partial batches only fetch misses,
  // and recordDeadCoverUrls ONLY flips url[u].ok=0 without evicting wd/wp/tv!
  const { createUpstreamCache, recordDeadCoverUrls } = await import('../functions/lib/upstream-cache.js');
  const kv2 = new Map();
  const store2 = {
    async getJson(k) { return { value: kv2.has(k) ? JSON.parse(kv2.get(k)) : null, tier: kv2.has(k) ? 'L1' : 'MISS' }; },
    async putJson(k, v) { kv2.set(k, JSON.stringify(v)); return { l1Ok: true, kvOk: true }; },
  };
  let wpCalls = [];
  let headCalls2 = [];
  const fetchJson2 = async (url) => {
    if (url.includes('wikipedia.org')) {
      wpCalls.push(url);
      const titles = decodeURIComponent(url.split('titles=')[1] || '').split('|');
      const pages = {};
      titles.forEach((t, idx) => {
        pages[String(idx + 1)] = {
          title: t,
          thumbnail: { source: `https://upload.wikimedia.org/wikipedia/en/thumb/${t}_thumb.jpg` },
          original: { source: `https://upload.wikimedia.org/wikipedia/en/${t}_orig.jpg` },
        };
      });
      return { query: { pages } };
    }
    return {};
  };
  const head2 = async (u) => { headCalls2.push(u); return { status: 200, ok: true }; };
  const q1 = {
    id: 'Q1001',
    claims: {
      P345: [{ mainsnak: { datavalue: { value: 'tt1001' } } }],
      P18: [{ mainsnak: { datavalue: { value: 'Q1001_commons.jpg' } } }],
    },
    sitelinks: { enwiki: { title: 'Movie_One' } },
  };
  const q2 = {
    id: 'Q1002',
    claims: {},
    sitelinks: { enwiki: { title: 'Movie_Two' } },
  };

  // Call 1: Q1001 cold -> stores wd[Q1001], wp[en:Movie_One], url[metahub poster & bg]
  const uc1 = await createUpstreamCache(store2, { maxProbes: 10, headCheck: head2 });
  uc1.setWd('Q1001', q1);
  const res1 = await resolveCoversBatch({ Q1001: uc1.getWd('Q1001') }, { fetchJson: fetchJson2, upstreamCache: uc1, includeBackdrop: true });
  assert(res1.Q1001?.url === 'https://live.metahub.space/poster/medium/tt1001/img', `expected metahub poster: ${JSON.stringify(res1)}`);
  assert(res1.Q1001?.fullUrl === 'https://live.metahub.space/poster/large/tt1001/img', `expected fullUrl: ${JSON.stringify(res1)}`);
  assert(res1.Q1001?.backgroundUrl === 'https://live.metahub.space/background/medium/tt1001/img', `expected backgroundUrl: ${JSON.stringify(res1)}`);
  await uc1.flush();

  // Call 2: Q1001 warm -> 0 Wikipedia calls, 0 HEAD calls!
  wpCalls = []; headCalls2 = [];
  const uc2 = await createUpstreamCache(store2, { maxProbes: 10, headCheck: head2 });
  const res2 = await resolveCoversBatch({ Q1001: uc2.getWd('Q1001') }, { fetchJson: fetchJson2, upstreamCache: uc2, includeBackdrop: true });
  assert(res2.Q1001?.url === 'https://live.metahub.space/poster/medium/tt1001/img', 'warm hit should return exact same cover');
  assert(wpCalls.length === 0 && headCalls2.length === 0, `expected 0 upstream calls on warm cache, got wp=${wpCalls.length}, head=${headCalls2.length}`);

  // Call 3: Partial batch [Q1001 (warm), Q1002 (cold)] -> Wikipedia ONLY requested for Movie_Two!
  wpCalls = [];
  uc2.setWd('Q1002', q2);
  const res3 = await resolveCoversBatch({ Q1001: uc2.getWd('Q1001'), Q1002: uc2.getWd('Q1002') }, { fetchJson: fetchJson2, upstreamCache: uc2 });
  assert(wpCalls.length === 1 && wpCalls[0].includes('Movie_Two') && !wpCalls[0].includes('Movie_One'), `expected Wikipedia batch ONLY for Movie_Two, got ${JSON.stringify(wpCalls)}`);
  assert(res3.Q1002?.fullUrl === 'https://upload.wikimedia.org/wikipedia/en/Movie_Two_orig.jpg', `expected wiki fullUrl preserved: ${JSON.stringify(res3.Q1002)}`);
  await uc2.flush();

  // Call 4: Mark Q1001's Metahub poster dead -> NEVER evicts wd[Q1001] or wp[en:Movie_One], immediately serves Wikipedia with 0 upstream calls!
  await recordDeadCoverUrls(store2, ['https://live.metahub.space/poster/medium/tt1001/img']);
  wpCalls = []; headCalls2 = [];
  const uc3 = await createUpstreamCache(store2, { maxProbes: 10, headCheck: head2 });
  assert(uc3.getWd('Q1001') !== null, 'wd[Q1001] must NOT be evicted when a URL dies');
  const res4 = await resolveCoversBatch({ Q1001: uc3.getWd('Q1001') }, { fetchJson: fetchJson2, upstreamCache: uc3 });
  assert(res4.Q1001?.url === 'https://upload.wikimedia.org/wikipedia/en/thumb/Movie_One_thumb.jpg', `expected instant fallback to cached enwiki: ${JSON.stringify(res4.Q1001)}`);
  assert(wpCalls.length === 0 && headCalls2.length === 0, `expected 0 upstream calls on dead-URL fallback, got wp=${wpCalls.length}, head=${headCalls2.length}`);
});

Deno.test('router parses and formats repo-scoped per-queue routes cleanly', async () => {
  const { parseQueueRoute, formatQueuePath } = await import('../site/js/yew/router.js');

  const idx = parseQueueRoute('/queues', '');
  assert(idx.kind === 'queues-index', `expected queues-index: ${JSON.stringify(idx)}`);

  const scoped = parseQueueRoute('/queues/7ur7l3org/ueue-tracking-content-7ur/equeue', '');
  assert(
    scoped.kind === 'queue' && scoped.owner === '7ur7l3org' && scoped.repo === 'ueue-tracking-content-7ur' &&
    scoped.repoSlug === '7ur7l3org__ueue-tracking-content-7ur' && scoped.queueName === 'equeue',
    `bad scoped queue route: ${JSON.stringify(scoped)}`
  );

  const formatted = formatQueuePath({ owner: '7ur7l3org', repo: 'ueue-tracking-content-7ur', queueName: 'watch later' });
  assert(formatted === '/queues/7ur7l3org/ueue-tracking-content-7ur/watch%20later', `bad formatQueuePath: ${formatted}`);

  const legacy = parseQueueRoute('/queues.html', '?queue=equeue&repo=7ur7l3org__ueue-tracking-content-7ur');
  assert(legacy.kind === 'queue' && legacy.legacy === true && legacy.queueName === 'equeue' && legacy.repoSlug === '7ur7l3org__ueue-tracking-content-7ur', `bad legacy queue route: ${JSON.stringify(legacy)}`);
});

Deno.test('architecture guard: page scripts in site/js/*.js must never bypass cover-art.js with bespoke cover fetches', async () => {
  const forbidden = [
    { re: /\bresolveCoversBatch\b/, why: 'call yew.coverArt.hydrateCoverSlots() instead of resolveCoversBatch directly' },
    { re: /\/api\/yew\/covers\b|\$\{edgeBase\}\/covers\b/, why: 'call yew.coverArt.hydrateCoverSlots() instead of fetching /api/yew/covers directly' },
    { re: /covers\.openlibrary\.org|live\.metahub\.space|coverartarchive\.org/, why: 'cover provider URLs belong exclusively in site/js/yew/cover-art.js' },
    { re: /\bfallbackUrl\b|\bfallbackThumbUrl\b/, why: 'no fallbackUrl logic — single resolved cover URL per QID' },
  ];
  const violations = [];
  for await (const entry of Deno.readDir(new URL('../site/js', import.meta.url))) {
    if (!entry.isFile || !entry.name.endsWith('.js')) continue;
    const text = await Deno.readTextFile(new URL(`../site/js/${entry.name}`, import.meta.url));
    for (const rule of forbidden) {
      if (rule.re.test(text)) {
        violations.push(`site/js/${entry.name}: ${rule.why}`);
      }
    }
  }
  const coverArtSrc = await Deno.readTextFile(new URL('../site/js/yew/cover-art.js', import.meta.url));
  if (/remaining\.length\s*>\s*1/.test(coverArtSrc)) {
    violations.push('site/js/yew/cover-art.js: no N-based (remaining.length > 1) branching');
  }
  const upstreamCacheSrc = await Deno.readTextFile(new URL('../functions/lib/upstream-cache.js', import.meta.url));
  if (/\bsetQidCover\b|\bgetQidCover\b/.test(upstreamCacheSrc)) {
    violations.push('functions/lib/upstream-cache.js: must cache raw upstream units only (no derived single-URL QID blobs)');
  }
  const noTimeoutFiles = [
    '../site/js/yew/transport.js',
    '../site/js/yew/cover-art.js',
    '../site/js/yew/tvdb-covers.js',
    '../site/js/yew/home.js',
    '../site/js/yew/ssr.js',
    '../site/js/yew/sparql.js',
    '../site/js/yew/hierarchy.js',
    '../site/js/yew/magic.js',
    '../functions/lib/upstream-cache.js',
    '../functions/api/yew/covers.js',
    '../functions/api/yew/home.js',
    '../functions/api/yew/magic.js',
    '../functions/_middleware.js',
  ];
  for (const rel of noTimeoutFiles) {
    const src = await Deno.readTextFile(new URL(rel, import.meta.url));
    if (/AbortSignal\.timeout\b|setTimeout\s*\([^)]*abort/i.test(src)) {
      violations.push(`${rel}: NO fetch timeouts allowed anywhere`);
    }
  }
  assert(violations.length === 0, `Cover-art / caching invariant violated:\n  - ${violations.join('\n  - ')}`);
});

Deno.test('architecture guard: every local JS/CSS tag in site/*.html must have ?v= and every site/js/**/*.js must be in build-info.json', async () => {
  const violations = [];
  const buildInfo = JSON.parse(await Deno.readTextFile(new URL('../site/build-info.json', import.meta.url)));
  const stampedSet = new Set(buildInfo.files || []);

  // 1. Every JS file under site/js/ must be fingerprinted in build-info.json
  const walkJs = async (dirUrl, prefix) => {
    for await (const e of Deno.readDir(dirUrl)) {
      if (e.isDirectory) {
        await walkJs(new URL(`${e.name}/`, dirUrl), `${prefix}/${e.name}`);
      } else if (e.isFile && e.name.endsWith('.js')) {
        const rel = `${prefix}/${e.name}`;
        if (!stampedSet.has(rel)) violations.push(`site/${rel} missing from site/build-info.json files`);
      }
    }
  };
  await walkJs(new URL('../site/js/', import.meta.url), 'js');
  if (!stampedSet.has('styles.css')) violations.push('site/styles.css missing from site/build-info.json files');

  // 2. Every local <script src="..."> and <link href="..."> in site/*.html must have ?v=<sha>
  for await (const e of Deno.readDir(new URL('../site', import.meta.url))) {
    if (!e.isFile || !e.name.endsWith('.html')) continue;
    const html = await Deno.readTextFile(new URL(`../site/${e.name}`, import.meta.url));
    for (const m of html.matchAll(/<script\b[^>]*\bsrc=["'](\/?js\/[^"']+\.js(?:\?[^"']*)?)["']/gi)) {
      if (!/\?v=[A-Za-z0-9_-]+$/.test(m[1])) {
        violations.push(`site/${e.name}: unversioned script src="${m[1]}" (run scripts/stamp-build-info.js)`);
      }
    }
    for (const m of html.matchAll(/<link\b[^>]*\bhref=["'](\/?styles\.css(?:\?[^"']*)?)["']/gi)) {
      if (!/\?v=[A-Za-z0-9_-]+$/.test(m[1])) {
        violations.push(`site/${e.name}: unversioned stylesheet href="${m[1]}" (run scripts/stamp-build-info.js)`);
      }
    }
  }
  assert(violations.length === 0, `Asset cache-busting guard failed:\n  - ${violations.join('\n  - ')}`);
});
