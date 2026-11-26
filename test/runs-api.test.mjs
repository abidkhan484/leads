// Run API tests: Retrieve now, Run status, refusals and Activity. The Run is faked; no claude, no network.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { request } from 'node:http';
import { spawn } from 'node:child_process';

const root = mkdtempSync(join(tmpdir(), 'leads-runs-'));
const lockPath = join(root, 'data', '.run.lock');
let server, port;
let temp = 40;
let paused = false;
let calls = [];
let gate; // {promise, open}

function newGate() {
  let open;
  const promise = new Promise((r) => (open = r));
  return { promise, open };
}

const cfg = (slug, name) => ({ slug, name, url: 'https://example.com', keywords: [], subreddits: [] });

before(async () => {
  mkdirSync(join(root, 'config', 'projects'), { recursive: true });
  for (const [slug, name] of [
    ['alpha', 'Alpha'],
    ['beta', 'Beta'],
  ]) {
    mkdirSync(join(root, 'data', slug), { recursive: true });
    writeFileSync(join(root, 'config', 'projects', `${slug}.json`), JSON.stringify(cfg(slug, name)));
  }
  writeFileSync(
    join(root, 'data', 'alpha', 'activity.jsonl'),
    [
      { runId: 'r1', product: 'alpha', trigger: 'daily', startedAt: '2026-11-20T09:00:00.000Z', status: 'ok' },
      'not json',
      {
        runId: 'r3',
        product: 'alpha',
        trigger: 'manual',
        startedAt: '2026-11-22T09:00:00.000Z',
        status: 'ok',
        counts: { retrieved: 0, retrievalNote: 'Retrieval not configured' },
      },
    ]
      .map((x) => (typeof x === 'string' ? x : JSON.stringify(x)))
      .join('\n') + '\n',
  );
  writeFileSync(
    join(root, 'data', 'beta', 'activity.jsonl'),
    JSON.stringify({ runId: 'r2', product: 'beta', trigger: 'daily', startedAt: '2026-11-21T09:00:00.000Z' }) + '\n',
  );
  process.env.LEADS_ROOT = root;
  process.env.LEADS_RUN_LOCK = lockPath;
  const app = await import('../server/server.mjs');
  const { STATE_VERSION } = await import('../lib/run.mjs');
  server = await app.startServer({
    port: 0,
    runs: {
      readTemp: () => temp,
      tempLimit: 75,
      loadSettings: () => ({ paused }),
      runFn: async (opts) => {
        calls.push(opts);
        // what the real Run writes while it works
        writeFileSync(lockPath, String(process.pid));
        writeFileSync(
          join(root, 'data', 'alpha', 'run-state.json'),
          JSON.stringify({
            version: STATE_VERSION,
            runId: 'live',
            startedAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
            steps: {
              discovery: { status: 'done' },
              retrieval: { status: 'done' },
              scoring: { status: 'running', scoredIds: ['a', 'b'] },
            },
          }),
        );
        opts.log('== alpha ==');
        await gate.promise;
        unlinkSync(join(root, 'data', 'alpha', 'run-state.json'));
        unlinkSync(lockPath);
        return [{ slug: 'alpha', ok: true }];
      },
    },
  });
  port = server.address().port;
});

beforeEach(() => {
  temp = 40;
  paused = false;
  calls = [];
  gate = newGate();
});

after(async () => {
  server?.closeAllConnections?.();
  await new Promise((r) => (server ? server.close(r) : r()));
  rmSync(root, { recursive: true, force: true });
});

function call(method, path, body) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : JSON.stringify(body);
    const req = request(
      {
        host: '127.0.0.1',
        port,
        method,
        path,
        headers: data != null ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } : {},
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          resolve({ status: res.statusCode, json: text ? JSON.parse(text) : null });
        });
      },
    );
    req.on('error', reject);
    if (data != null) req.write(data);
    req.end();
  });
}

test('notifications: listed across Products newest first; mark one read, then all', async () => {
  const note = (product, leadId, createdAt) => ({
    id: `${product}:${leadId}`,
    leadId,
    product,
    title: `T ${leadId}`,
    score: 80,
    createdAt,
    read: false,
  });
  writeFileSync(
    join(root, 'data', 'alpha', 'notifications.jsonl'),
    [note('alpha', 't3_a1', '2026-11-20T09:00:00.000Z'), note('alpha', 't3_a2', '2026-11-22T09:00:00.000Z')]
      .map((n) => JSON.stringify(n) + '\n')
      .join(''),
  );
  writeFileSync(
    join(root, 'data', 'beta', 'notifications.jsonl'),
    JSON.stringify(note('beta', 't3_b1', '2026-11-21T09:00:00.000Z')) + '\n',
  );
  let r = await call('GET', '/api/notifications');
  assert.equal(r.status, 200);
  assert.deepEqual(
    r.json.notifications.map((n) => n.id),
    ['alpha:t3_a2', 'beta:t3_b1', 'alpha:t3_a1'],
  );
  assert.equal(r.json.unread, 3);

  r = await call('POST', '/api/notifications/read', { id: 'beta:t3_b1' });
  assert.equal(r.status, 200);
  assert.equal(r.json.unread, 2);
  assert.equal(r.json.notifications.find((n) => n.id === 'beta:t3_b1').read, true);

  assert.equal((await call('POST', '/api/notifications/read', { id: 'beta:nope' })).status, 404);
  assert.equal((await call('POST', '/api/notifications/read', { id: 42 })).status, 400);

  r = await call('POST', '/api/notifications/read-all', {});
  assert.equal(r.status, 200);
  assert.equal(r.json.unread, 0);
  assert.equal((await call('GET', '/api/notifications')).json.unread, 0, 'persisted');
});

test('status is idle when no Run is going', async () => {
  const r = await call('GET', '/api/runs/status');
  assert.equal(r.status, 200);
  assert.equal(r.json.running, false);
  assert.equal(r.json.step, null);
});

test('starts a manual Run for one Product, reports progress, refuses a second one', async () => {
  const r = await call('POST', '/api/runs', { product: 'alpha' });
  assert.equal(r.status, 202);
  assert.equal(r.json.running, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].products, 'alpha');
  assert.equal(calls[0].trigger, 'manual');

  const s = await call('GET', '/api/runs/status');
  assert.equal(s.json.running, true);
  assert.equal(s.json.product, 'alpha');
  assert.equal(s.json.step, 'scoring');
  assert.equal(s.json.counts.scored, 2);
  assert.deepEqual(s.json.log, ['== alpha ==']);

  const again = await call('POST', '/api/runs', {});
  assert.equal(again.status, 409);
  assert.equal(again.json.reason, 'running');
  assert.match(again.json.error, /already/);

  gate.open();
  await server.runControl.idle();
  const done = await call('GET', '/api/runs/status');
  assert.equal(done.json.running, false);
  assert.equal(done.json.last.status, 'ok');
});

test('starts a Run for all Products', async () => {
  const r = await call('POST', '/api/runs', {});
  assert.equal(r.status, 202);
  assert.equal(calls[0].products, 'all');
  gate.open();
  await server.runControl.idle();
});

test('refuses while another process holds the Run lock', async () => {
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 10000)']);
  try {
    writeFileSync(lockPath, String(child.pid));
    const r = await call('POST', '/api/runs', {});
    assert.equal(r.status, 409);
    assert.equal(r.json.reason, 'running');
    const s = await call('GET', '/api/runs/status');
    assert.equal(s.json.running, true);
    assert.equal(s.json.external, true);
    assert.equal(calls.length, 0);
  } finally {
    child.kill();
    unlinkSync(lockPath);
  }
});

test('refuses when the CPU is at or above 75 °C', async () => {
  temp = 75;
  const r = await call('POST', '/api/runs', {});
  assert.equal(r.status, 409);
  assert.equal(r.json.reason, 'hot');
  assert.match(r.json.error, /75/);
  assert.equal(calls.length, 0);
});

test('refuses when paused', async () => {
  paused = true;
  const r = await call('POST', '/api/runs', {});
  assert.equal(r.status, 409);
  assert.equal(r.json.reason, 'paused');
  assert.equal(calls.length, 0);
});

test('rejects an unknown or invalid Product', async () => {
  assert.equal((await call('POST', '/api/runs', { product: 'nope' })).status, 404);
  assert.equal((await call('POST', '/api/runs', { product: '../x' })).status, 400);
  assert.equal(calls.length, 0);
});

test('lists Activity newest first, across Products or for one', async () => {
  let r = await call('GET', '/api/runs');
  assert.equal(r.status, 200);
  assert.deepEqual(
    r.json.runs.map((a) => a.runId),
    ['r3', 'r2', 'r1'],
  );
  assert.equal(r.json.runs[0].counts.retrievalNote, 'Retrieval not configured');
  r = await call('GET', '/api/runs?product=beta');
  assert.deepEqual(
    r.json.runs.map((a) => a.runId),
    ['r2'],
  );
  r = await call('GET', '/api/runs?limit=1');
  assert.deepEqual(
    r.json.runs.map((a) => a.runId),
    ['r3'],
  );
  assert.equal((await call('GET', '/api/runs?limit=0')).status, 400);
});
