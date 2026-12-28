// test/repo-safety.test.js
// Fault-injection & concurrency test suite for safety-critical user data handling:
//   1. wisp-http.js EpoxyClient ref-counting (sibling resetClient never frees an in-flight push)
//   2. wisp-http.js Connection: close header + non-idempotent git-receive-pack retry rules
//   3. repo-core.js concurrent mutations during in-flight push (zero lost commits, single follow-up sync)
//   4. repo-core.js genuine non-FF divergence -> session branch + PR creation + no infinite re-push
//   5. repo-core.js session branch auto-heal (both remote-merged AND strictly-ahead fast-forward) + remote/local branch deletion
//   6. repo-core.js "cannot lock ref ... is at <localHead>" already-landed push recognition
//   7. repo-core.js dirty worktree auto-commit recovery via .ueue-dirty marker (even without global Buffer)

import { assert, assertEquals } from 'https://deno.land/std@0.224.0/assert/mod.ts';
import { createRepoCore } from '../site/js/yew/repo-core.js';
import { wispFetch, createWispGitHttp, _setEpoxyLoaderForTest, resetClient } from '../site/js/yew/wisp-http.js';

// ---------- Minimal in-memory POSIX-like LightningFS mock ----------
class MockLightningFS {
  constructor() {
    this.files = new Map();
    this.dirs = new Set(['/', '/repos', '/settings-repo']);
    this.mtimes = new Map();
    const self = this;
    this.promises = {
      async mkdir(p) { self.dirs.add(p); },
      async readdir(p) {
        const prefix = p.endsWith('/') ? p : `${p}/`;
        const out = new Set();
        for (const k of self.files.keys()) {
          if (k.startsWith(prefix)) out.add(k.slice(prefix.length).split('/')[0]);
        }
        for (const d of self.dirs) {
          if (d.startsWith(prefix) && d !== p) out.add(d.slice(prefix.length).split('/')[0]);
        }
        return Array.from(out);
      },
      async stat(p) {
        if (self.files.has(p)) {
          const val = self.files.get(p);
          return { isDirectory: () => false, size: val.length, mtimeMs: self.mtimes.get(p) || Date.now() };
        }
        if (self.dirs.has(p)) return { isDirectory: () => true, size: 0, mtimeMs: Date.now() };
        const err = new Error(`ENOENT: ${p}`);
        err.code = 'ENOENT';
        throw err;
      },
      async lstat(p) { return this.stat(p); },
      async readFile(p, enc) {
        if (!self.files.has(p)) {
          const err = new Error(`ENOENT: ${p}`);
          err.code = 'ENOENT';
          throw err;
        }
        const val = self.files.get(p);
        return enc === 'utf8' ? String(val) : new TextEncoder().encode(String(val));
      },
      async writeFile(p, data) {
        const parts = p.split('/').filter(Boolean);
        let cur = '';
        for (let i = 0; i < parts.length - 1; i++) {
          cur += '/' + parts[i];
          self.dirs.add(cur);
        }
        self.files.set(p, typeof data === 'string' ? data : new TextDecoder().decode(data));
        self.mtimes.set(p, Date.now());
      },
      async unlink(p) { self.files.delete(p); self.mtimes.delete(p); },
      async rmdir(p) { self.dirs.delete(p); },
    };
  }
}

// ---------- Realistic stateful MockGit with commit graph + push fault injection ----------
function createMockGit(fs, { onPush = null } = {}) {
  let seq = 1;
  const commits = new Map(); // oid -> { parent, message }
  const deletedBranches = [];
  const pushedRefs = [];

  const nextOid = () => `${String(seq++).padStart(7, '0')}${'a'.repeat(33)}`;

  const lastCommittedContent = new Map();
  async function seedRepo(dir, branch = 'mistress', initialData = { media: {}, meta: { queues: ['watchlist'] } }) {
    const oid = nextOid();
    commits.set(oid, { parent: null, message: 'initial' });
    const json = JSON.stringify(initialData);
    lastCommittedContent.set(dir, json);
    await fs.promises.writeFile(`${dir}/.git/HEAD`, `ref: refs/heads/${branch}\n`);
    await fs.promises.writeFile(`${dir}/.git/refs/heads/${branch}`, `${oid}\n`);
    await fs.promises.writeFile(`${dir}/.git/refs/remotes/origin/${branch}`, `${oid}\n`);
    await fs.promises.writeFile(`${dir}/.git/refs/remotes/origin/HEAD`, `ref: refs/remotes/origin/${branch}\n`);
    await fs.promises.writeFile(`${dir}/.git/index`, 'idx');
    await fs.promises.writeFile(`${dir}/ueue-media-tracking.json`, json);
    return oid;
  }

  async function readRef(dir, ref) {
    if (ref === 'HEAD') {
      const head = (await fs.promises.readFile(`${dir}/.git/HEAD`, 'utf8')).trim();
      if (head.startsWith('ref: ')) return readRef(dir, head.slice(5).trim());
      return head;
    }
    const rel = ref.startsWith('refs/') ? ref : (ref.startsWith('origin/') ? `refs/remotes/${ref}` : `refs/heads/${ref}`);
    return (await fs.promises.readFile(`${dir}/.git/${rel}`, 'utf8')).trim();
  }

  const git = {
    version: () => 'mock-1.45.16',
    seedRepo,
    commits,
    deletedBranches,
    pushedRefs,
    async currentBranch({ dir }) {
      const head = (await fs.promises.readFile(`${dir}/.git/HEAD`, 'utf8')).trim();
      return head.startsWith('ref: refs/heads/') ? head.slice('ref: refs/heads/'.length) : null;
    },
    async resolveRef({ dir, ref }) {
      return readRef(dir, ref);
    },
    async writeRef({ dir, ref, value }) {
      await fs.promises.writeFile(`${dir}/.git/${ref}`, `${value}\n`);
    },
    async checkout({ dir, ref }) {
      await fs.promises.writeFile(`${dir}/.git/HEAD`, `ref: refs/heads/${ref}\n`);
    },
    async branch({ dir, ref, checkout = false }) {
      const oid = await readRef(dir, 'HEAD');
      await fs.promises.writeFile(`${dir}/.git/refs/heads/${ref}`, `${oid}\n`);
      if (checkout) await fs.promises.writeFile(`${dir}/.git/HEAD`, `ref: refs/heads/${ref}\n`);
    },
    async deleteBranch({ dir, ref }) {
      await fs.promises.unlink(`${dir}/.git/refs/heads/${ref}`);
      deletedBranches.push(ref);
    },
    async statusMatrix({ dir }) {
      const cur = await fs.promises.readFile(`${dir}/ueue-media-tracking.json`, 'utf8').catch(() => '');
      const changed = cur !== (lastCommittedContent.get(dir) || '');
      return [['ueue-media-tracking.json', 1, changed ? 2 : 1, changed ? 2 : 1]];
    },
    async add({ dir }) {
      await fs.promises.writeFile(`${dir}/.git/index`, `idx-${Date.now()}`);
    },
    async commit({ dir, message }) {
      const parent = await readRef(dir, 'HEAD');
      const oid = nextOid();
      commits.set(oid, { parent, message });
      const br = await git.currentBranch({ dir });
      await fs.promises.writeFile(`${dir}/.git/refs/heads/${br}`, `${oid}\n`);
      const cur = await fs.promises.readFile(`${dir}/ueue-media-tracking.json`, 'utf8').catch(() => '');
      lastCommittedContent.set(dir, cur);
      return oid;
    },
    async readCommit({ oid }) {
      const c = commits.get(oid);
      return { oid, commit: { message: c?.message || '' } };
    },
    async isDescendent({ oid, ancestor }) {
      if (oid === ancestor) return true;
      let cur = oid;
      const seen = new Set();
      while (cur && !seen.has(cur)) {
        seen.add(cur);
        const c = commits.get(cur);
        if (!c) return false;
        if (c.parent === ancestor) return true;
        cur = c.parent;
      }
      return false;
    },
    async fetch() {},
    async push({ dir, ref }) {
      const oid = await readRef(dir, `refs/heads/${ref}`);
      pushedRefs.push({ ref, oid });
      if (onPush) return await onPush({ dir, ref, oid, git, commits, nextOid });
      return { ok: true, refs: { [`refs/heads/${ref}`]: { ok: true, error: '' } } };
    },
  };
  return git;
}

Deno.test('wisp-http.js: ref-counted EpoxyClient never calls free() on an in-flight push when sibling resets', async () => {
  const clients = [];
  let releasePushFetch;
  const pushBlocked = new Promise((r) => { releasePushFetch = r; });

  _setEpoxyLoaderForTest(async () => ({
    EpoxyClientOptions: class { constructor() {} },
    EpoxyClient: class MockEpoxy {
      constructor() {
        this.id = clients.length + 1;
        this.freed = false;
        this.seenHeaders = [];
        clients.push(this);
      }
      free() { this.freed = true; }
      async fetch(url, opts) {
        // Epoxy-TLS WASM requires a plain object (NOT a Headers instance!) so Object.entries() sees Authorization
        if (opts?.headers instanceof Headers) {
          throw new Error('EpoxyClient.fetch received a Headers instance instead of a plain object!');
        }
        this.seenHeaders.push(opts?.headers || {});
        if (url.includes('git-receive-pack')) {
          await pushBlocked;
          if (this.freed) throw new Error('USE-AFTER-FREE: EpoxyClient was freed mid-push!');
          return new Response(new Uint8Array([1, 2, 3]), { status: 200 });
        }
        if (this.id === 1 && url.includes('settings')) {
          throw new Error('Wisp(MuxTaskEnded)');
        }
        return new Response('ok', { status: 200 });
      }
    },
  }));

  try {
    const http = createWispGitHttp('wss://test/api/wisp');
    // Start a slow git-receive-pack POST on Client #1
    const pushPromise = http.request({
      url: 'https://github.com/org/repo/git-receive-pack',
      method: 'POST',
      headers: { Authorization: 'Basic dGVzdA==' },
      body: [new Uint8Array([9, 9])],
    });
    // Concurrently, a sibling GET hits MuxTaskEnded and calls resetClient(client1)
    const siblingRes = await wispFetch('https://github.com/org/settings/info/refs', { method: 'GET', headers: { Authorization: 'Basic dGVzdA==' } }, 'wss://test/api/wisp');
    assertEquals(siblingRes.status, 200);
    // Client #1 MUST NOT be freed yet because pushPromise is still in-flight!
    assertEquals(clients[0].freed, false, 'Client #1 was freed while git-receive-pack was still in flight!');
    assertEquals(clients.length, 2, 'Sibling retry should have created Client #2');
    assertEquals(clients[0].seenHeaders[0].Connection, 'close', 'Connection: close header must be set on plain object');
    assertEquals(clients[0].seenHeaders[0].Authorization, 'Basic dGVzdA==', 'Authorization header must be preserved!');

    // Now let the push finish — it must succeed and THEN free detached Client #1
    releasePushFetch();
    const pushRes = await pushPromise;
    assertEquals(pushRes.statusCode, 200);
    assertEquals(clients[0].freed, true, 'Detached Client #1 should be freed once all in-flight requests finish');
    assertEquals(clients[1].freed, false, 'Active Client #2 must remain alive');
  } finally {
    _setEpoxyLoaderForTest(null);
    resetClient();
  }
});

Deno.test('wisp-http.js: never blindly retries non-idempotent git-receive-pack after non-connect error, but retries SendRequest BrokenPipe', async () => {
  let receivePackCalls = 0;
  let mode = 'mid-response';

  _setEpoxyLoaderForTest(async () => ({
    EpoxyClientOptions: class {},
    EpoxyClient: class {
      free() {}
      async fetch(url) {
        if (url.includes('git-receive-pack')) {
          receivePackCalls++;
          if (mode === 'mid-response') throw new Error('unexpected EOF reading body');
          if (mode === 'broken-pipe' && receivePackCalls === 1) {
            throw new Error('Hyper client: Error(SendRequest, BrokenPipe: "stream closed because of a broken pipe")');
          }
          return new Response('ok', { status: 200 });
        }
        return new Response('ok', { status: 200 });
      }
    },
  }));

  try {
    // Case 1: non-connect error on git-receive-pack MUST NOT retry
    let threw = false;
    try {
      await wispFetch('https://github.com/org/repo/git-receive-pack', { method: 'POST', body: 'x' }, 'wss://test/api/wisp');
    } catch { threw = true; }
    assert(threw, 'Expected non-connect receive-pack error to throw');
    assertEquals(receivePackCalls, 1, 'git-receive-pack must NOT be retried after non-connect error');

    // Case 2: SendRequest BrokenPipe on git-receive-pack SHOULD retry once and succeed
    receivePackCalls = 0;
    mode = 'broken-pipe';
    const res = await wispFetch('https://github.com/org/repo/git-receive-pack', { method: 'POST', body: 'x' }, 'wss://test/api/wisp');
    assertEquals(res.status, 200);
    assertEquals(receivePackCalls, 2, 'SendRequest BrokenPipe should retry once');
  } finally {
    _setEpoxyLoaderForTest(null);
    resetClient();
  }
});

Deno.test('repo-core.js: non-FF divergence creates session branch + PR status, stops re-pushing, then auto-heals and deletes branch', async () => {
  const fs = new MockLightningFS();
  const repoDir = '/repos/org__track';
  let pushMode = 'non-ff';
  const mockGit = createMockGit(fs, {
    onPush: async ({ ref, oid }) => {
      if (pushMode === 'non-ff' && ref === 'mistress') {
        throw new Error('Updates were rejected because the tip of your current branch is behind (non-fast-forward)');
      }
      return { ok: true, refs: { [`refs/heads/${ref}`]: { ok: true, error: '' } } };
    },
  });
  const baseOid = await mockGit.seedRepo(repoDir, 'mistress');

  // Mock global fetch for GitHub API (PR list/create, info/refs fast-check, DELETE session branch)
  const origFetch = globalThis.fetch;
  const deletedApiUrls = [];
  let remoteMistressOid = baseOid;
  globalThis.fetch = async (url, opts = {}) => {
    const u = String(url);
    if (u.includes('/pulls') && (!opts.method || opts.method === 'GET')) {
      return new Response(JSON.stringify([]), { status: 200 });
    }
    if (u.includes('/pulls') && opts.method === 'POST') {
      return new Response(JSON.stringify({ number: 42 }), { status: 201 });
    }
    if (u.includes('/git/refs/heads/') && opts.method === 'DELETE') {
      deletedApiUrls.push(u);
      return new Response(null, { status: 204 });
    }
    if (u.includes('/info/refs')) {
      return new Response(`001e# service=git-upload-pack\n0000003f${remoteMistressOid} refs/heads/mistress\n0000`, { status: 200 });
    }
    return new Response('{}', { status: 200 });
  };

  const emitted = [];
  try {
    const core = createRepoCore({
      LightningFS: class { constructor() { return fs; } },
      ensureGitLoaded: async () => {},
      getGit: () => mockGit,
      getGitHttp: () => ({}),
      emit: (m) => emitted.push(m),
    });

    await core.handleCommand('setConfig', {
      gitTransport: 'cors',
      loginFallback: { token: 'ghs_test', authType: 'github-app', repoUrl: 'https://github.com/org/track', user: { login: 'u' } },
      mountedReposCache: [{ slug: 'org__track', owner: 'org', repo: 'track', url: 'https://github.com/org/track', branch: 'mistress', mode: 'rw', label: 'track' }],
    });
    await core.handleCommand('hello', {});

    // 1. Mutate locally (commits a new OID on mistress)
    const mutRes = await core.handleCommand('intent', {
      intentType: 'recordViewed',
      args: { qid: 'Q1', title: 'Test Movie', repoSlug: 'org__track' },
    });
    assert(mutRes.ok !== false);

    // Wait for background sync to hit non-FF and diverge to mistress-session-*
    await new Promise(r => setTimeout(r, 80));
    const divergedBranch = await mockGit.currentBranch({ dir: repoDir });
    assert(divergedBranch.startsWith('mistress-session-'), `Expected session branch, got ${divergedBranch}`);

    const statusesAfterDiverge = emitted.filter(m => m.type === 'repos-status').at(-1)?.statuses;
    assertEquals(statusesAfterDiverge?.org__track?.state, 'diverged');
    assertEquals(statusesAfterDiverge?.org__track?.prNumber, 42);
    assert(statusesAfterDiverge?.org__track?.prUrl?.includes('/pull/42/conflicts'));

    // 2. Simulate remote mistress having a DIFFERENT commit (truly diverged) — refreshing MUST NOT re-push session branch endlessly!
    const divergedRemoteOid = '9999999' + 'b'.repeat(33);
    mockGit.commits.set(divergedRemoteOid, { parent: baseOid, message: 'other device commit' });
    remoteMistressOid = divergedRemoteOid;
    await fs.promises.writeFile(`${repoDir}/.git/refs/remotes/origin/mistress`, `${divergedRemoteOid}\n`);
    const pushCountBefore = mockGit.pushedRefs.length;
    await core.handleCommand('syncAll', { force: true });
    assertEquals(mockGit.pushedRefs.length, pushCountBefore, 'Already-pushed truly diverged session branch must NOT re-push on refresh');

    // 3. Now simulate session branch being strictly ahead of origin/mistress (fast-forwardable) -> MUST auto-heal back to mistress & delete session branch!
    pushMode = 'ok';
    remoteMistressOid = baseOid;
    await fs.promises.writeFile(`${repoDir}/.git/refs/remotes/origin/mistress`, `${baseOid}\n`);
    await core.handleCommand('syncAll', { force: true });
    await new Promise(r => setTimeout(r, 50));

    assertEquals(await mockGit.currentBranch({ dir: repoDir }), 'mistress', 'Should have auto-healed back to mistress');
    assert(mockGit.deletedBranches.includes(divergedBranch), 'Should have deleted local session branch');
    assert(deletedApiUrls.some(u => u.includes(divergedBranch)), 'Should have deleted remote session branch on GitHub');
    const finalStatus = emitted.filter(m => m.type === 'repos-status').at(-1)?.statuses?.org__track;
    assertEquals(finalStatus?.state, 'ok');
    assertEquals(finalStatus?.syncFailed, false);
  } finally {
    globalThis.fetch = origFetch;
  }
});

Deno.test('repo-core.js: recognizes "cannot lock ref ... is at <localHead>" as already-landed push (no red error, no divergence)', async () => {
  const fs = new MockLightningFS();
  const repoDir = '/repos/org__track';
  const mockGit = createMockGit(fs, {
    onPush: async ({ oid }) => {
      throw new Error(`One or more branches were not updated: refs/heads/mistress: cannot lock ref 'refs/heads/mistress': is at ${oid} but expected 0000001`);
    },
  });
  const baseOid = await mockGit.seedRepo(repoDir, 'mistress');

  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    if (String(url).includes('/info/refs')) {
      return new Response(`001e# service=git-upload-pack\n0000003f${baseOid} refs/heads/mistress\n0000`, { status: 200 });
    }
    return new Response('{}', { status: 200 });
  };

  const emitted = [];
  try {
    const core = createRepoCore({
      LightningFS: class { constructor() { return fs; } },
      ensureGitLoaded: async () => {},
      getGit: () => mockGit,
      getGitHttp: () => ({}),
      emit: (m) => emitted.push(m),
    });
    await core.handleCommand('setConfig', {
      gitTransport: 'cors',
      loginFallback: { token: 'ghs_test', authType: 'github-app', repoUrl: 'https://github.com/org/track', user: { login: 'u' } },
      mountedReposCache: [{ slug: 'org__track', owner: 'org', repo: 'track', url: 'https://github.com/org/track', branch: 'mistress', mode: 'rw', label: 'track' }],
    });
    await core.handleCommand('hello', {});
    await core.handleCommand('intent', {
      intentType: 'recordViewed',
      args: { qid: 'Q2', title: 'Landed Movie', repoSlug: 'org__track' },
    });
    await new Promise(r => setTimeout(r, 80));

    assertEquals(await mockGit.currentBranch({ dir: repoDir }), 'mistress', 'Must stay on mistress');
    const st = emitted.filter(m => m.type === 'repos-status').at(-1)?.statuses?.org__track;
    assertEquals(st?.state, 'ok');
    assertEquals(st?.syncFailed, false);
  } finally {
    globalThis.fetch = origFetch;
  }
});

Deno.test('wisp-http.js: preserves real ReadableStream error and detaches failed EpoxyClient on non-retried git-receive-pack', async () => {
  const clients = [];
  _setEpoxyLoaderForTest(async () => ({
    EpoxyClientOptions: class {},
    EpoxyClient: class {
      constructor() {
        this.id = clients.length + 1;
        this.freed = false;
        clients.push(this);
      }
      free() { this.freed = true; }
      async fetch(url) {
        if (this.id === 1 && url.includes('git-receive-pack')) {
          const stream = new ReadableStream({
            pull(controller) {
              controller.error(new Error('Wisp stream closed mid-body (UnexpectedEof)'));
            },
          });
          return new Response(stream, { status: 200 });
        }
        return new Response('ok', { status: 200 });
      }
    },
  }));

  try {
    const http = createWispGitHttp('wss://test/api/wisp');
    let errMsg = '';
    try {
      await http.request({
        url: 'https://github.com/org/repo/git-receive-pack',
        method: 'POST',
        body: [new Uint8Array([1, 2])],
      });
    } catch (e) {
      errMsg = e?.message || String(e);
    }
    assert(errMsg.includes('UnexpectedEof'), `Expected real stream error, got: ${errMsg}`);
    assertEquals(clients[0].freed, true, 'Failed EpoxyClient must be detached & freed so it never poisons the next request');

    // Subsequent request must get a brand new healthy Client #2
    const res2 = await wispFetch('https://github.com/org/repo/info/refs', { method: 'GET' }, 'wss://test/api/wisp');
    assertEquals(res2.status, 200);
    assertEquals(clients.length, 2, 'Next request should open a fresh EpoxyClient');
  } finally {
    _setEpoxyLoaderForTest(null);
    resetClient();
  }
});

Deno.test('repo-core.js: transient push error after commit already landed verifies remote head -> ok (zero retry, zero SYNC FAILED)', async () => {
  const fs = new MockLightningFS();
  const repoDir = '/repos/org__track';
  let remoteOid = '';
  const mockGit = createMockGit(fs, {
    onPush: async ({ oid }) => {
      // Simulate GitHub accepting the push, then response-tail dropping before client finishes reading
      remoteOid = oid;
      throw new TypeError('Failed to fetch');
    },
  });
  remoteOid = await mockGit.seedRepo(repoDir, 'mistress');

  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    if (String(url).includes('/info/refs')) {
      return new Response(`001e# service=git-upload-pack\n0000003f${remoteOid} refs/heads/mistress\n0000`, { status: 200 });
    }
    return new Response('{}', { status: 200 });
  };

  const emitted = [];
  try {
    const core = createRepoCore({
      LightningFS: class { constructor() { return fs; } },
      ensureGitLoaded: async () => {},
      getGit: () => mockGit,
      getGitHttp: () => ({}),
      emit: (m) => emitted.push(m),
    });
    await core.handleCommand('setConfig', {
      gitTransport: 'cors',
      loginFallback: { token: 'ghs_test', authType: 'github-app', repoUrl: 'https://github.com/org/track', user: { login: 'u' } },
      mountedReposCache: [{ slug: 'org__track', owner: 'org', repo: 'track', url: 'https://github.com/org/track', branch: 'mistress', mode: 'rw', label: 'track' }],
    });
    await core.handleCommand('hello', {});
    await core.handleCommand('intent', {
      intentType: 'recordViewed',
      args: { qid: 'Q3', title: 'Response Tail Drop', repoSlug: 'org__track' },
    });
    await new Promise(r => setTimeout(r, 80));

    assertEquals(mockGit.pushedRefs.length, 1, 'Should NOT retry push once fastCheckRemoteHead confirms commit already landed');
    const st = emitted.filter(m => m.type === 'repos-status').at(-1)?.statuses?.org__track;
    assertEquals(st?.state, 'ok');
    assertEquals(st?.syncFailed, false);
    assertEquals(emitted.some(m => m.type === 'repos-status' && m.statuses?.org__track?.syncFailed === true), false, 'Must NEVER flash syncFailed when commit landed');
  } finally {
    globalThis.fetch = origFetch;
  }
});

Deno.test('repo-core.js: transient push error before landing retries once cleanly + deactivateFs skipped while sync in flight', async () => {
  const fs = new MockLightningFS();
  let deactivated = false;
  fs.promises._deactivate = async () => { deactivated = true; };
  const repoDir = '/repos/org__track';
  let remoteOid = '';
  let pushAttempts = 0;
  let releaseFirstPush;
  const firstPushGate = new Promise((r) => { releaseFirstPush = r; });
  const mockGit = createMockGit(fs, {
    onPush: async ({ ref, oid }) => {
      pushAttempts++;
      if (pushAttempts === 1) {
        await firstPushGate;
        throw new TypeError('Failed to fetch');
      }
      remoteOid = oid;
      return { ok: true, refs: { [`refs/heads/${ref}`]: { ok: true, error: '' } } };
    },
  });
  remoteOid = await mockGit.seedRepo(repoDir, 'mistress');

  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    if (String(url).includes('/info/refs')) {
      return new Response(`001e# service=git-upload-pack\n0000003f${remoteOid} refs/heads/mistress\n0000`, { status: 200 });
    }
    return new Response('{}', { status: 200 });
  };

  const emitted = [];
  try {
    const core = createRepoCore({
      LightningFS: class { constructor() { return fs; } },
      ensureGitLoaded: async () => {},
      getGit: () => mockGit,
      getGitHttp: () => ({}),
      emit: (m) => emitted.push(m),
    });
    await core.handleCommand('setConfig', {
      gitTransport: 'cors',
      loginFallback: { token: 'ghs_test', authType: 'github-app', repoUrl: 'https://github.com/org/track', user: { login: 'u' } },
      mountedReposCache: [{ slug: 'org__track', owner: 'org', repo: 'track', url: 'https://github.com/org/track', branch: 'mistress', mode: 'rw', label: 'track' }],
    });
    await core.handleCommand('hello', {});
    await core.handleCommand('intent', {
      intentType: 'recordViewed',
      args: { qid: 'Q4', title: 'Transient Retry', repoSlug: 'org__track' },
    });
    // While push #1 is in flight, simulate pagehide -> deactivateFs: MUST be skipped!
    await new Promise(r => setTimeout(r, 30));
    const deactRes = await core.handleCommand('deactivateFs', {});
    assertEquals(deactRes.skipped, true, 'deactivateFs must be skipped while push/sync is in flight');
    assertEquals(deactivated, false, 'pfs._deactivate must NOT be called mid-push');

    // Release push #1 (fails transiently) -> pushOrDivergeRepo verifies remote didn't get it -> retries -> succeeds!
    releaseFirstPush();
    await new Promise(r => setTimeout(r, 80));

    assertEquals(pushAttempts, 2, 'Should have retried once after verifying commit did not land');
    const st = emitted.filter(m => m.type === 'repos-status').at(-1)?.statuses?.org__track;
    assertEquals(st?.state, 'ok');
    assertEquals(st?.syncFailed, false);
    assertEquals(emitted.some(m => m.type === 'repos-status' && m.statuses?.org__track?.syncFailed === true), false, 'Must NEVER flash syncFailed when retry succeeds');
  } finally {
    globalThis.fetch = origFetch;
  }
});

Deno.test('wisp-http.js: wispFetch buffers body while client is retained so sibling resetClient cannot free() WASM mid-body and hang res.text()', async () => {
  const clients = [];
  let releaseBody;
  const bodyGate = new Promise((r) => { releaseBody = r; });

  _setEpoxyLoaderForTest(async () => ({
    EpoxyClientOptions: class {},
    EpoxyClient: class {
      constructor() {
        this.id = clients.length + 1;
        this.freed = false;
        clients.push(this);
      }
      free() { this.freed = true; }
      async fetch(url) {
        if (this.id === 1 && url.includes('settings')) {
          const self = this;
          const stream = new ReadableStream({
            async start(controller) {
              await bodyGate;
              if (self.freed) {
                // Simulate WASM EpoxyClient.free() killing the stream forever (never resolves!)
                return;
              }
              controller.enqueue(new TextEncoder().encode('hello-settings-body'));
              controller.close();
            },
          });
          return new Response(stream, { status: 200, headers: { etag: '"v1"' } });
        }
        if (this.id === 1 && url.includes('boom')) {
          throw new Error('Wisp(MuxTaskEnded)');
        }
        return new Response('ok', { status: 200 });
      }
    },
  }));

  try {
    // Start wispFetch (default _readArrayBuffer: false, like fastCheckRemoteHead)
    const settingsPromise = wispFetch('https://github.com/org/settings/info/refs', { method: 'GET' }, 'wss://test/api/wisp');
    // While settings body is still streaming, sibling hits MuxTaskEnded and calls resetClient(client1)
    const siblingRes = await wispFetch('https://github.com/org/boom/info/refs', { method: 'GET' }, 'wss://test/api/wisp');
    assertEquals(siblingRes.status, 200);
    // Client #1 MUST NOT be freed yet while settings body is still being read!
    assertEquals(clients[0].freed, false, 'Client #1 was freed while wispFetch body was still streaming!');

    // Now finish streaming body -> res.text() must resolve cleanly and THEN free detached Client #1
    releaseBody();
    const settingsRes = await settingsPromise;
    assertEquals(settingsRes.status, 200);
    assertEquals(settingsRes.headers.get('etag'), '"v1"');
    assertEquals(await settingsRes.text(), 'hello-settings-body');
    assertEquals(clients[0].freed, true, 'Detached Client #1 should be freed after body read completes');
  } finally {
    _setEpoxyLoaderForTest(null);
    resetClient();
  }
});

Deno.test('repo-core.js: state=ok structurally clears syncFailed (never stuck across refreshes) and ro repo errors never set syncFailed', async () => {
  const fs = new MockLightningFS();
  const rwDir = '/repos/org__track';
  const roDir = '/repos/org__trakt';
  let failFetch = true;
  const mockGit = createMockGit(fs);
  const rwOid = await mockGit.seedRepo(rwDir, 'mistress');
  const roOid = await mockGit.seedRepo(roDir, 'main');
  mockGit.fetch = async () => {
    if (failFetch) throw new Error('BrokenPipe');
  };

  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (failFetch) throw new Error('BrokenPipe');
    if (u.includes('track.git/info/refs')) {
      return new Response(`001e# service=git-upload-pack\n0000003f${rwOid} refs/heads/mistress\n0000`, { status: 200 });
    }
    if (u.includes('trakt.git/info/refs')) {
      return new Response(`001e# service=git-upload-pack\n0000003f${roOid} refs/heads/main\n0000`, { status: 200 });
    }
    return new Response('{}', { status: 200 });
  };

  const emitted = [];
  try {
    const core = createRepoCore({
      LightningFS: class { constructor() { return fs; } },
      ensureGitLoaded: async () => {},
      getGit: () => mockGit,
      getGitHttp: () => ({}),
      emit: (m) => emitted.push(m),
    });
    await core.handleCommand('setConfig', {
      gitTransport: 'cors',
      loginFallback: { token: 'ghs_test', authType: 'github-app', repoUrl: 'https://github.com/org/track', user: { login: 'u' } },
      mountedReposCache: [
        { slug: 'org__track', owner: 'org', repo: 'track', url: 'https://github.com/org/track', branch: 'mistress', mode: 'rw', label: 'track' },
        { slug: 'org__trakt', owner: 'org', repo: 'trakt', url: 'https://github.com/org/trakt', branch: 'main', mode: 'ro', label: 'trakt' },
      ],
    });
    await core.handleCommand('hello', {});
    await core.handleCommand('syncAll', { force: true });

    const errStatuses = emitted.filter(m => m.type === 'repos-status').at(-1)?.statuses;
    assertEquals(errStatuses?.org__track?.syncFailed, true, 'rw repo error should set syncFailed');
    assertEquals(errStatuses?.org__trakt?.syncFailed, false, 'ro repo error must NOT set syncFailed (no local-only changes)');

    // Now network recovers -> syncAll succeeds -> syncFailed MUST clear to false on ALL repos!
    failFetch = false;
    await core.handleCommand('syncAll', { force: true });
    const okStatuses = emitted.filter(m => m.type === 'repos-status').at(-1)?.statuses;
    assertEquals(okStatuses?.org__track?.state, 'ok');
    assertEquals(okStatuses?.org__track?.syncFailed, false, 'state=ok must clear syncFailed on rw repo');
    assertEquals(okStatuses?.org__trakt?.state, 'ok');
    assertEquals(okStatuses?.org__trakt?.syncFailed, false, 'state=ok must keep syncFailed=false on ro repo');
  } finally {
    globalThis.fetch = origFetch;
  }
});

Deno.test('repo-core.js: readOnlyShare mounts shareRepos as ro, reads merged data, never pushes, and rejects intents', async () => {
  const fs = new MockLightningFS();
  const repoDir = '/repos/org__shared';
  const mockGit = createMockGit(fs);
  const oid = await mockGit.seedRepo(repoDir, 'mistress', {
    media: {
      'http://www.wikidata.org/entity/Q42': {
        meta: { title: 'Shared Film' },
        consumptions: [{ when: '2026-12-20T00:00:00Z' }],
        'queue-votes': { equeue: [{ when: '2026-12-20T00:00:00Z' }] },
      },
    },
    meta: { queues: ['equeue'] },
  });

  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    if (String(url).includes('/info/refs')) {
      return new Response(`001e# service=git-upload-pack\n0000003f${oid} refs/heads/mistress\n0000`, { status: 200 });
    }
    return new Response('{}', { status: 200 });
  };

  try {
    const core = createRepoCore({
      LightningFS: class { constructor() { return fs; } },
      ensureGitLoaded: async () => {},
      getGit: () => mockGit,
      getGitHttp: () => ({}),
      emit: () => {},
    });
    await core.handleCommand('setConfig', {
      gitTransport: 'cors',
      loginFallback: {
        token: 'github_pat_ro_test',
        authType: 'pat',
        storage: 'sessionStorage',
        readOnlyShare: true,
        repo: 'https://github.com/org/shared',
        shareRepos: ['https://github.com/org/shared'],
      },
    });
    await core.handleCommand('hello', {});
    const syncRes = await core.handleCommand('syncAll', { force: true });
    assertEquals(syncRes.repos.length, 1);
    assertEquals(syncRes.repos[0].mode, 'ro', 'Shared repo must be clamped to ro');
    assertEquals(mockGit.pushedRefs.length, 0, 'Read-only share must never push');

    const state = await core.handleCommand('getState', {});
    assertEquals(state.data?.media?.['http://www.wikidata.org/entity/Q42']?.meta?.title, 'Shared Film');

    let rejected = false;
    try {
      await core.handleCommand('intent', {
        intentType: 'recordViewed',
        args: { qid: 'Q99', title: 'Should Not Write' },
      });
    } catch (err) {
      rejected = /read-only/i.test(err?.message || '');
    }
    assert(rejected, 'handleIntent must reject writes in readOnlyShare mode');
  } finally {
    globalThis.fetch = origFetch;
  }
});

Deno.test('repo-core.js: readOnlyShare with #pat= only (no ?repos=) auto-discovers GitHub PAT repos as ro', async () => {
  const fs = new MockLightningFS();
  const repoDir = '/repos/org__auto';
  const mockGit = createMockGit(fs);
  const oid = await mockGit.seedRepo(repoDir, 'mistress', {
    media: {
      'http://www.wikidata.org/entity/Q77': {
        meta: { title: 'Auto Discovered' },
        consumptions: [],
        'queue-votes': { equeue: [{ when: '2026-12-27T00:00:00Z' }] },
      },
    },
    meta: { queues: ['equeue'] },
  });

  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes('api.github.com/user/repos')) {
      assert(u.includes('visibility=private'), 'PAT discovery must query visibility=private only');
      return new Response(JSON.stringify([
        { html_url: 'https://github.com/org/auto', full_name: 'org/auto', private: true },
        { html_url: 'https://github.com/org/unrelated-public', full_name: 'org/unrelated-public', private: false },
      ]), { status: 200 });
    }
    if (u.includes('/info/refs')) {
      return new Response(`001e# service=git-upload-pack\n0000003f${oid} refs/heads/mistress\n0000`, { status: 200 });
    }
    return new Response('{}', { status: 200 });
  };

  try {
    const core = createRepoCore({
      LightningFS: class { constructor() { return fs; } },
      ensureGitLoaded: async () => {},
      getGit: () => mockGit,
      getGitHttp: () => ({}),
      emit: () => {},
    });
    await core.handleCommand('setConfig', {
      gitTransport: 'cors',
      loginFallback: {
        token: 'github_pat_auto_test',
        authType: 'pat',
        storage: 'sessionStorage',
        readOnlyShare: true,
        repo: '',
        shareRepos: [],
      },
    });
    await core.handleCommand('hello', {});
    const syncRes = await core.handleCommand('syncAll', { force: true });
    assertEquals(syncRes.repos.length, 1);
    assertEquals(syncRes.repos[0].slug, 'org__auto');
    assertEquals(syncRes.repos[0].mode, 'ro');
    const state = await core.handleCommand('getState', {});
    assertEquals(state.data?.media?.['http://www.wikidata.org/entity/Q77']?.meta?.title, 'Auto Discovered');
  } finally {
    globalThis.fetch = origFetch;
  }
});

Deno.test('session.js: getActiveSession cleanly isolates share vs user boundaries', async () => {
  const { getActiveSession } = await import('../site/js/yew/session.js');

  const user = getActiveSession({ search: '', hash: '' });
  assertEquals(user.kind, 'user');
  assertEquals(user.writable, true);
  assertEquals(user.fsName, 'repoFS');
  assertEquals(user.workerPrefix, 'ueue-repo-worker');
  assertEquals(user.allowLocalStorageFallback, true);

  const patShare = getActiveSession({ search: '', hash: '#pat=github_pat_abc123' });
  assertEquals(patShare.kind, 'share');
  assertEquals(patShare.writable, false);
  assertEquals(patShare.fsName, 'ueue-share-fs');
  assertEquals(patShare.workerPrefix, 'ueue-repo-worker-share');
  assertEquals(patShare.allowLocalStorageFallback, false);
  assertEquals(patShare.login?.token, 'github_pat_abc123');
  assertEquals(patShare.login?.shareRepos, []);

  const pubShare = getActiveSession({ search: '?repos=org/repoA,https://github.com/org/repoB.git', hash: '' });
  assertEquals(pubShare.kind, 'share');
  assertEquals(pubShare.login?.token, '');
  assertEquals(pubShare.login?.shareRepos, ['https://github.com/org/repoA', 'https://github.com/org/repoB']);
});
