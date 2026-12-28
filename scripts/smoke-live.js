// scripts/smoke-live.js
// Live production smoke test: verifies /api/wisp binary WebSocket roundtrip (blocked + github.com:443),
// Home SSR, Entity SSR, and /api/yew/home. Run: deno run --allow-net scripts/smoke-live.js [origin]

const origin = (Deno.args[0] || 'https://ueue.7ur.it').replace(/\/+$/, '');
const wsOrigin = origin.replace(/^http/, 'ws');

async function testWisp() {
  const t0 = Date.now();
  return await new Promise((resolve, reject) => {
    const ws = new WebSocket(`${wsOrigin}/api/wisp`);
    ws.binaryType = 'arraybuffer';
    let gotBlocked = false;
    let gotGithub = false;
    const timer = setTimeout(() => {
      try { ws.close(); } catch {}
      reject(new Error(`Wisp timeout (gotBlocked=${gotBlocked}, gotGithub=${gotGithub})`));
    }, 6000);

    ws.onerror = (e) => { clearTimeout(timer); reject(new Error(`Wisp WS error: ${e?.message || 'unknown'}`)); };
    ws.onmessage = (e) => {
      if (!(e.data instanceof ArrayBuffer) || e.data.byteLength < 5) return;
      const u = new Uint8Array(e.data);
      const sid = new DataView(e.data).getUint32(1, true);
      if (u[0] === 3 && sid === 0) {
        // Stream 1: blocked host -> expect CLOSE_BLOCKED (0x43)
        const h1 = new TextEncoder().encode('example.com');
        const b1 = new ArrayBuffer(8 + h1.length);
        const v1 = new DataView(b1);
        v1.setUint8(0, 1); v1.setUint32(1, 1, true); v1.setUint8(5, 1); v1.setUint16(6, 443, true);
        new Uint8Array(b1, 8).set(h1);
        ws.send(b1);
        // Stream 2: github.com:443 -> expect TCP reply/close
        const h2 = new TextEncoder().encode('github.com');
        const b2 = new ArrayBuffer(8 + h2.length);
        const v2 = new DataView(b2);
        v2.setUint8(0, 1); v2.setUint32(1, 2, true); v2.setUint8(5, 1); v2.setUint16(6, 443, true);
        new Uint8Array(b2, 8).set(h2);
        ws.send(b2);
        const d2 = new TextEncoder().encode('GET / HTTP/1.0\r\n\r\n');
        const db2 = new ArrayBuffer(5 + d2.length);
        const dv2 = new DataView(db2);
        dv2.setUint8(0, 2); dv2.setUint32(1, 2, true);
        new Uint8Array(db2, 5).set(d2);
        ws.send(db2);
      }
      if (sid === 1 && u[0] === 4 && u[5] === 0x43) gotBlocked = true;
      if (sid === 2 && (u[0] === 2 || u[0] === 4)) gotGithub = true;
      if (gotBlocked && gotGithub) {
        clearTimeout(timer);
        try { ws.close(); } catch {}
        resolve(Date.now() - t0);
      }
    };
  });
}

async function checkHtml(path, mustContain) {
  const t0 = Date.now();
  const res = await fetch(`${origin}${path}`);
  if (!res.ok) throw new Error(`${path} HTTP ${res.status}`);
  const txt = await res.text();
  for (const needle of mustContain) {
    if (!txt.includes(needle)) throw new Error(`${path} missing "${needle}"`);
  }
  return Date.now() - t0;
}

async function checkHomeCovers() {
  const t0 = Date.now();
  const res = await fetch(`${origin}/`);
  if (!res.ok) throw new Error(`/ HTTP ${res.status}`);
  const html = await res.text();
  const relSection = html.split('data-home-section="released"')[1]?.split('data-home-section="trending"')[0] || '';
  const relCards = [...relSection.matchAll(/<a class="home-card"[^>]*>[\s\S]*?<\/a>/g)];
  const relWithImg = relCards.filter(m => /<img /.test(m[0])).length;
  if (relCards.length < 10) throw new Error(`All Releases rendered only ${relCards.length} cards`);
  if (relWithImg < Math.floor(relCards.length * 0.4)) {
    throw new Error(`All Releases cover failure: only ${relWithImg}/${relCards.length} cards have <img>`);
  }
  return `${Date.now() - t0}ms (${relWithImg}/${relCards.length} released cards have covers)`;
}

const checks = [
  ['Wisp binary WS roundtrip (/api/wisp)', () => testWisp()],
  ['Home SSR (/)', () => checkHtml('/', ['data-home-section="released"', 'data-home-section="trending"'])],
  ['Home SSR covers (/)', () => checkHomeCovers()],
  ['Entity SSR (/les-miserables-2012.Q28234)', () => checkHtml('/les-miserables-2012.Q28234', ['data-qid="Q28234"', 'id="propertiesSlot"', 'id="seriesSlot"'])],
  ['Per-queue route (/queues/7ur7l3org/ueue-tracking-content-7ur/equeue)', () => checkHtml('/queues/7ur7l3org/ueue-tracking-content-7ur/equeue', ['id="queuesDisplay"', '/js/queues.js'])],
  ['Build info (/build-info.json)', () => checkHtml('/build-info.json', ['"fingerprint"', '"commit"'])],
];

let failed = 0;
for (const [name, fn] of checks) {
  try {
    const res = await fn();
    console.log(`PASS ${name} (${typeof res === 'number' ? res + 'ms' : res})`);
  } catch (err) {
    failed++;
    console.error(`FAIL ${name}: ${err?.message || err}`);
  }
}
Deno.exit(failed ? 1 : 0);
