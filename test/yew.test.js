// test/yew.test.js
// Run: deno test --allow-net --allow-read test/yew.test.js

import { getConfig } from '../site/js/yew/config.js';
import { createTransport } from '../site/js/yew/transport.js';
import { createSparqlClient } from '../site/js/yew/sparql.js';
import { createHierarchyService } from '../site/js/yew/hierarchy.js';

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
