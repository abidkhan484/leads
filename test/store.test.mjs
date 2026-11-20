// Store locking + merge rules. No network.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, existsSync, utimesSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = mkdtempSync(join(tmpdir(), 'leads-store-test-'));
process.env.LEADS_ROOT = ROOT;
after(() => rmSync(ROOT, { recursive: true, force: true }));

const store = await import('../lib/store.mjs');
const { withLockSync, withLock } = await import('../lib/lock.mjs');
const STORE_URL = new URL('../lib/store.mjs', import.meta.url).href;

const now = () => Math.floor(Date.now() / 1000);
const rec = (id, over = {}) => ({
  id,
  subreddit: 'shopify',
  title: `t ${id}`,
  body: 'full body',
  url: 'u',
  createdUtc: now(),
  source: 'search',
  ...over,
});

test('withLockSync: exclusive, removes stale and dead-owner locks', () => {
  const lock = join(ROOT, 'x.lock');
  assert.equal(
    withLockSync(lock, () => {
      assert.ok(existsSync(lock));
      return 42;
    }),
    42,
  );
  assert.ok(!existsSync(lock), 'released');
  // held by a live process (our parent), fresh: times out
  writeFileSync(lock, String(process.ppid));
  assert.throws(() => withLockSync(lock, () => 1, { timeoutMs: 100 }), /timed out/);
  // stale by age (mtime > staleMs)
  const old = Date.now() / 1000 - 60;
  utimesSync(lock, old, old);
  assert.equal(
    withLockSync(lock, () => 'ok', { staleMs: 10_000 }),
    'ok',
  );
  // owner pid is dead
  writeFileSync(lock, '999999999');
  assert.equal(
    withLockSync(lock, () => 'ok2'),
    'ok2',
  );
});

test('withLock (async) waits for the holder to release', async () => {
  const lock = join(ROOT, 'y.lock');
  const order = [];
  writeFileSync(lock, String(process.ppid));
  setTimeout(() => {
    order.push('released');
    rmSync(lock);
  }, 150);
  await withLock(
    lock,
    async () => {
      order.push('ran');
    },
    { retryMs: 20 },
  );
  assert.deepEqual(order, ['released', 'ran']);
});

test('updatePosts: one write, fn result passed through, nothing written when fn throws', () => {
  store.upsertFetched('s1', [rec('t3_a'), rec('t3_b')]);
  const n = store.updatePosts('s1', (s) => {
    for (const p of Object.values(s.posts)) p.notes = 'x';
    return 2;
  });
  assert.equal(n, 2);
  assert.ok(Object.values(store.loadPosts('s1').posts).every((p) => p.notes === 'x'));
  assert.throws(
    () =>
      store.updatePosts('s1', (s) => {
        s.posts.t3_a.notes = 'lost';
        throw new Error('boom');
      }),
    /boom/,
  );
  assert.equal(store.loadPosts('s1').posts.t3_a.notes, 'x');
  assert.ok(!existsSync(join(store.dataDir('s1'), 'posts.json.lock')));
});

test('no lost updates between processes doing read-modify-write', async () => {
  const ids = Array.from({ length: 40 }, (_, i) => `t3_p${i}`);
  store.upsertFetched(
    'race',
    ids.map((id) => rec(id)),
  );
  const worker = (half) =>
    new Promise((resolve, reject) => {
      const code = `const s = await import(${JSON.stringify(STORE_URL)});
      const ids = ${JSON.stringify(ids)}.filter((_, i) => i % 2 === ${half});
      for (const id of ids) s.updatePost('race', id, { notes: 'w${half}' });`;
      const c = spawn(process.execPath, ['--input-type=module', '-e', code], {
        env: { ...process.env, LEADS_ROOT: ROOT },
        stdio: ['ignore', 'ignore', 'pipe'],
      });
      let err = '';
      c.stderr.on('data', (d) => {
        err += d;
      });
      c.on('close', (code2) => (code2 === 0 ? resolve() : reject(new Error(err))));
    });
  await Promise.all([worker(0), worker(1)]);
  const posts = store.loadPosts('race').posts;
  ids.forEach((id, i) => assert.equal(posts[id].notes, `w${i % 2}`, id));
});

test('upsertFetched: keeps pasted bodies, known dates and API text; manual body wins', () => {
  store.upsertFetched('m', [rec('t3_api'), rec('t3_ws', { source: 'websearch', body: 'snippet', createdUtc: null })]);
  store.updatePost('m', 't3_ws', { body: 'the full pasted post' });
  let p = store.loadPosts('m').posts;
  assert.equal(p.t3_ws.bodyEdited, true);
  assert.equal(p.t3_api.bodyEdited, false);
  // a later web search finds both again
  store.upsertFetched('m', [
    rec('t3_api', { source: 'websearch', body: 'short snippet', title: 'search title', createdUtc: null }),
    rec('t3_ws', { source: 'websearch', body: 'snippet again', createdUtc: null }),
  ]);
  p = store.loadPosts('m').posts;
  assert.equal(p.t3_api.body, 'full body', 'snippet never replaces API text');
  assert.equal(p.t3_api.source, 'search');
  assert.ok(p.t3_api.createdUtc > 0, 'null never replaces a known date');
  assert.equal(p.t3_ws.body, 'the full pasted post');
  // a manual import with text replaces the body
  store.upsertFetched('m', [{ id: 't3_ws', body: 'manual text', bodyEdited: true }]);
  assert.equal(store.loadPosts('m').posts.t3_ws.body, 'manual text');
});

test('queryPosts sinceDays falls back to fetchedAt for posts with unknown date', () => {
  store.upsertFetched('q', [
    rec('t3_new', { createdUtc: null }),
    rec('t3_old', { createdUtc: null, fetchedAt: '2020-01-01T00:00:00Z' }),
  ]);
  assert.deepEqual(
    store.queryPosts('q', { sinceDays: 7 }).map((p) => p.id),
    ['t3_new'],
  );
});

test('writes are atomic files (valid JSON, no temp left behind)', () => {
  store.updatePost('q', 't3_new', { notes: 'n' });
  const raw = readFileSync(join(store.dataDir('q'), 'posts.json'), 'utf8');
  assert.equal(JSON.parse(raw).posts.t3_new.notes, 'n');
  assert.ok(!existsSync(join(store.dataDir('q'), `posts.json.${process.pid}.tmp`)));
  assert.ok(fileURLToPath(STORE_URL).endsWith('store.mjs'));
});
