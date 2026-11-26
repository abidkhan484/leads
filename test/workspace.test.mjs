// Workspace summary API tests. Loopback only, no claude calls.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { request } from 'node:http';

const root = mkdtempSync(join(tmpdir(), 'leads-workspace-'));
const now = Math.floor(Date.now() / 1000);

const project = (slug, name) => ({ slug, name, url: 'https://example.com', keywords: [], subreddits: [] });
const lead = (id, extra) => ({
  id,
  subreddit: 'shopify',
  title: `Lead ${id}`,
  body: 'body',
  url: `https://www.reddit.com/r/shopify/comments/${id.slice(3)}/x/`,
  createdUtc: now - 3600,
  fetchedAt: new Date().toISOString(),
  intent: null,
  draft: null,
  status: 'new',
  notes: '',
  ...extra,
});
const score = (n) => ({ score: n, category: 'seeking-recommendation', reason: 'r' });
const draft = { text: 'hi', generatedAt: new Date().toISOString(), edited: false };

const alpha = {
  t3_a1: lead('t3_a1', { intent: score(95), draft }), // open, high, draft waiting
  t3_a2: lead('t3_a2', { intent: score(70), status: 'pending' }), // open, high (at threshold)
  t3_a3: lead('t3_a3', { intent: score(69) }), // open, not high
  t3_a4: lead('t3_a4', { intent: score(99), status: 'replied', draft }), // replied: draft not waiting
  t3_a5: lead('t3_a5', { intent: score(90), status: 'rejected' }),
  t3_a6: lead('t3_a6', { intent: score(85), status: 'archived' }),
};
const beta = {
  t3_b1: lead('t3_b1', { intent: score(80), status: 'pending', draft }), // open, high, draft
  t3_b2: lead('t3_b2', {}), // open, unscored
  t3_b3: lead('t3_b3', { intent: score(60), status: 'replied' }),
};

let server, port;

before(async () => {
  mkdirSync(join(root, 'config', 'projects'), { recursive: true });
  for (const [slug, name, posts] of [
    ['alpha', 'Alpha', alpha],
    ['beta', 'Beta', beta],
  ]) {
    mkdirSync(join(root, 'data', slug), { recursive: true });
    writeFileSync(join(root, 'config', 'projects', `${slug}.json`), JSON.stringify(project(slug, name)));
    writeFileSync(join(root, 'data', slug, 'posts.json'), JSON.stringify({ posts }));
  }
  process.env.LEADS_ROOT = root;
  const app = await import('../server/server.mjs');
  server = await app.startServer({ port: 0 });
  port = server.address().port;
});

after(async () => {
  server?.closeAllConnections?.();
  await new Promise((r) => (server ? server.close(r) : r()));
  rmSync(root, { recursive: true, force: true });
});

function call(method, path, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, method, path, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try {
          json = JSON.parse(text);
        } catch {
          /* not json */
        }
        resolve({ status: res.statusCode, json });
      });
    });
    req.on('error', reject);
    req.end();
  });
}

test('summary counts Leads across all Products', async () => {
  const r = await call('GET', '/api/workspace/summary');
  assert.equal(r.status, 200);
  assert.equal(r.json.threshold, 70);
  assert.equal(r.json.product, null);
  assert.deepEqual(r.json.totals, { leads: 9, open: 5, highIntentOpen: 3, draftsWaiting: 2, replied: 2 });
  const bySlug = Object.fromEntries(r.json.products.map((p) => [p.slug, p]));
  assert.deepEqual(Object.keys(bySlug).sort(), ['alpha', 'beta']);
  assert.equal(bySlug.alpha.name, 'Alpha');
  assert.equal(bySlug.alpha.open, 3);
  assert.equal(bySlug.alpha.highIntentOpen, 2);
  assert.equal(bySlug.beta.open, 2);
  assert.equal(bySlug.beta.draftsWaiting, 1);
  assert.equal(r.json.lastRun, null, 'no Activity file yet: lastRun is null');
});

test('top open Leads: open only, highest Fit score first, with Product', async () => {
  const r = await call('GET', '/api/workspace/summary');
  const ids = r.json.topLeads.map((l) => l.id);
  assert.deepEqual(ids.slice(0, 4), ['t3_a1', 't3_b1', 't3_a2', 't3_a3']);
  assert.ok(!ids.includes('t3_a4') && !ids.includes('t3_a5') && !ids.includes('t3_a6'));
  assert.equal(r.json.topLeads[0].product, 'alpha');
  assert.equal(r.json.topLeads[0].score, 95);
  assert.equal(r.json.topLeads[0].hasDraft, true);
});

test('product filter and threshold override', async () => {
  let r = await call('GET', '/api/workspace/summary?product=beta');
  assert.equal(r.status, 200);
  assert.equal(r.json.product, 'beta');
  assert.deepEqual(r.json.totals, { leads: 3, open: 2, highIntentOpen: 1, draftsWaiting: 1, replied: 1 });
  assert.equal(r.json.products.length, 2, 'per-Product list always covers the Workspace');
  r = await call('GET', '/api/workspace/summary?threshold=90');
  assert.equal(r.json.totals.highIntentOpen, 1);
  assert.equal((await call('GET', '/api/workspace/summary?product=nope')).status, 404);
  assert.equal((await call('GET', '/api/workspace/summary?product=..x')).status, 400);
  assert.equal((await call('GET', '/api/workspace/summary?threshold=abc')).status, 400);
});

test('workspace settings file sets the high-intent threshold', async () => {
  writeFileSync(join(root, 'config', 'workspace.json'), JSON.stringify({ highIntentThreshold: 80 }));
  try {
    const r = await call('GET', '/api/workspace/summary');
    assert.equal(r.json.threshold, 80);
    assert.equal(r.json.totals.highIntentOpen, 2);
  } finally {
    rmSync(join(root, 'config', 'workspace.json'));
  }
});

test('lastRun is the newest Activity entry across Products; bad lines ignored', async () => {
  writeFileSync(
    join(root, 'data', 'alpha', 'activity.jsonl'),
    [
      JSON.stringify({
        type: 'run',
        startedAt: '2026-11-20T09:00:00Z',
        endedAt: '2026-11-20T09:10:00Z',
        outcome: 'ok',
      }),
      'not json',
      '',
    ].join('\n'),
  );
  writeFileSync(
    join(root, 'data', 'beta', 'activity.json'),
    JSON.stringify([{ type: 'run', startedAt: '2026-11-25T09:00:00Z', outcome: 'blocked' }]),
  );
  try {
    const r = await call('GET', '/api/workspace/summary');
    assert.equal(r.json.lastRun.product, 'beta');
    assert.equal(r.json.lastRun.outcome, 'blocked');
  } finally {
    rmSync(join(root, 'data', 'alpha', 'activity.jsonl'));
    rmSync(join(root, 'data', 'beta', 'activity.json'));
  }
});

test('summary is GET only; loopback and CSRF checks still apply', async () => {
  assert.equal((await call('POST', '/api/workspace/summary', { origin: 'http://evil.example' })).status, 403);
  assert.equal((await call('POST', '/api/workspace/summary', { 'content-type': 'application/json' })).status, 405);
  assert.equal((await call('GET', '/api/workspace/summary', { host: 'evil.example' })).status, 403);
});

test('posts listing supports the Drafted filter used by Overview links', async () => {
  const r = await call('GET', '/api/projects/alpha/posts?status=new,pending&drafted=1');
  assert.deepEqual(
    r.json.posts.map((p) => p.id),
    ['t3_a1'],
  );
});
