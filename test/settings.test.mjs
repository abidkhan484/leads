// Product profile, Workspace settings, config status and export API tests. No network, no claude.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { request } from 'node:http';

const root = mkdtempSync(join(tmpdir(), 'leads-settings-'));
const SECRETS = {
  REDDIT_SESSION: 'sess-SECRET-1234',
  BRAVE_API_KEY: 'brave-SECRET-5678',
  GOOGLE_CSE_KEY: 'gkey-SECRET-9012',
};
let server, port, settings;

before(async () => {
  mkdirSync(join(root, 'config', 'projects'), { recursive: true });
  for (const slug of ['alpha', 'beta']) {
    mkdirSync(join(root, 'data', slug), { recursive: true });
    writeFileSync(
      join(root, 'config', 'projects', `${slug}.json`),
      JSON.stringify({
        slug,
        name: slug.toUpperCase(),
        url: 'https://example.com',
        maxAgeDays: 7,
        minScoreForDraft: 70,
      }),
    );
    writeFileSync(
      join(root, 'data', slug, 'posts.json'),
      JSON.stringify({ posts: { [`t3_${slug}1`]: { id: `t3_${slug}1`, title: 'Need a tool', status: 'new' } } }),
    );
  }
  writeFileSync(join(root, 'data', 'alpha', 'activity.jsonl'), JSON.stringify({ type: 'run', outcome: 'ok' }) + '\n');
  process.env.LEADS_ROOT = root;
  Object.assign(process.env, SECRETS);
  delete process.env.GOOGLE_CSE_ID;
  settings = await import('../lib/settings.mjs');
  const app = await import('../server/server.mjs');
  server = await app.startServer({ port: 0 });
  port = server.address().port;
});

after(async () => {
  server?.closeAllConnections?.();
  await new Promise((r) => (server ? server.close(r) : r()));
  for (const k of Object.keys(SECRETS)) delete process.env[k];
  rmSync(root, { recursive: true, force: true });
});

function call(method, path, body) {
  return new Promise((resolve, reject) => {
    const data = body !== undefined ? JSON.stringify(body) : undefined;
    const headers = data ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } : {};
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
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on('error', reject);
    req.end(data);
  });
}

test('settings module: defaults when no file, validated save', () => {
  assert.deepEqual(settings.loadWorkspaceSettings(), settings.DEFAULT_WORKSPACE_SETTINGS);
  assert.deepEqual(settings.DEFAULT_WORKSPACE_SETTINGS, {
    highIntentThreshold: 70,
    retentionDays: 30,
    paused: false,
    dailyTime: '09:00',
    timezone: 'Asia/Dhaka',
  });
  assert.throws(() => settings.saveWorkspaceSettings({ retentionDays: 6 }), /retentionDays/);
  assert.equal(existsSync(join(root, 'config', 'workspace.json')), false);
  const s = settings.saveWorkspaceSettings({ paused: true });
  assert.equal(s.paused, true);
  assert.equal(s.retentionDays, 30);
  assert.equal(settings.loadWorkspaceSettings().paused, true);
  settings.saveWorkspaceSettings({ paused: false });
});

test('settings module: a broken or partly invalid file falls back to defaults per field', () => {
  const p = join(root, 'config', 'workspace.json');
  writeFileSync(p, '{not json');
  assert.deepEqual(settings.loadWorkspaceSettings(), settings.DEFAULT_WORKSPACE_SETTINGS);
  writeFileSync(p, JSON.stringify({ retentionDays: 500, highIntentThreshold: 85 }));
  const s = settings.loadWorkspaceSettings();
  assert.equal(s.retentionDays, 30);
  assert.equal(s.highIntentThreshold, 85);
  rmSync(p);
});

test('GET /api/workspace/settings returns Workspace fields and per-Product thresholds', async () => {
  const r = await call('GET', '/api/workspace/settings');
  assert.equal(r.status, 200);
  assert.equal(r.json.workspace.highIntentThreshold, 70);
  assert.deepEqual(r.json.products, [
    { slug: 'alpha', name: 'ALPHA', minScoreForDraft: 70, maxAgeDays: 7 },
    { slug: 'beta', name: 'BETA', minScoreForDraft: 70, maxAgeDays: 7 },
  ]);
});

test('PUT /api/workspace/settings persists Workspace fields and writes per-Product fields to each Product', async () => {
  const r = await call('PUT', '/api/workspace/settings', {
    workspace: { highIntentThreshold: 80, retentionDays: 14, paused: true, dailyTime: '07:30', timezone: 'UTC' },
    products: { alpha: { minScoreForDraft: 60, maxAgeDays: 3 } },
  });
  assert.equal(r.status, 200);
  assert.equal(r.json.workspace.retentionDays, 14);
  const file = JSON.parse(readFileSync(join(root, 'config', 'workspace.json'), 'utf8'));
  assert.deepEqual(file, {
    highIntentThreshold: 80,
    retentionDays: 14,
    paused: true,
    dailyTime: '07:30',
    timezone: 'UTC',
  });
  assert.equal(JSON.parse(readFileSync(join(root, 'config', 'projects', 'alpha.json'), 'utf8')).minScoreForDraft, 60);
  assert.equal(JSON.parse(readFileSync(join(root, 'config', 'projects', 'beta.json'), 'utf8')).maxAgeDays, 7);
  assert.equal((await call('GET', '/api/workspace/summary')).json.threshold, 80);
  rmSync(join(root, 'config', 'workspace.json'));
  await call('PUT', '/api/workspace/settings', { products: { alpha: { minScoreForDraft: 70, maxAgeDays: 7 } } });
});

test('PUT /api/workspace/settings validates every field and writes nothing on error', async () => {
  const bad = [
    { workspace: { highIntentThreshold: 101 } },
    { workspace: { retentionDays: 91 } },
    { workspace: { retentionDays: 6 } },
    { workspace: { retentionDays: 10.5 } },
    { workspace: { paused: 'yes' } },
    { workspace: { dailyTime: '24:00' } },
    { workspace: { dailyTime: '9:00' } },
    { workspace: { timezone: 'Mars/Olympus' } },
    { workspace: { bogus: 1 } },
    { products: { alpha: { minScoreForDraft: -1 } } },
    { products: { alpha: { maxAgeDays: 0 } } },
    { products: { alpha: { name: 'x' } } },
    { products: { nope: { maxAgeDays: 3 } } },
    { products: { '..x': { maxAgeDays: 3 } } },
    { other: 1 },
    [],
  ];
  for (const body of bad) {
    const r = await call('PUT', '/api/workspace/settings', body);
    assert.ok([400, 404].includes(r.status), JSON.stringify(body));
  }
  // valid Workspace field plus an invalid Product field: nothing saved
  const r = await call('PUT', '/api/workspace/settings', {
    workspace: { paused: true },
    products: { alpha: { maxAgeDays: 0 } },
  });
  assert.equal(r.status, 400);
  assert.equal(existsSync(join(root, 'config', 'workspace.json')), false);
});

test('Product profile accepts a verified flag and rejects non-booleans', async () => {
  let r = await call('PUT', '/api/projects/alpha', { verified: false, competitors: ['Foo'] });
  assert.equal(r.status, 200);
  assert.equal(r.json.verified, false);
  r = await call('PUT', '/api/projects/alpha', { verified: 'no' });
  assert.equal(r.status, 400);
  await call('PUT', '/api/projects/alpha', { verified: true });
});

test('config status reports booleans only and never the values', async () => {
  const r = await call('GET', '/api/workspace/config-status');
  assert.equal(r.status, 200);
  assert.deepEqual(r.json, { REDDIT_SESSION: true, BRAVE_API_KEY: true, GOOGLE_CSE_KEY: true, GOOGLE_CSE_ID: false });
  for (const v of Object.values(SECRETS)) assert.ok(!r.text.includes(v));
});

test('Workspace export: configs, Leads and Activity, as a download, without secrets', async () => {
  const r = await call('GET', '/api/workspace/export');
  assert.equal(r.status, 200);
  assert.match(r.headers['content-disposition'], /attachment; filename="reddit-leads-workspace-.*\.json"/);
  assert.equal(r.json.kind, 'reddit-leads-workspace');
  assert.equal(r.json.workspace.highIntentThreshold, 70);
  const alpha = r.json.products.find((p) => p.slug === 'alpha');
  assert.equal(alpha.config.name, 'ALPHA');
  assert.ok(alpha.leads.t3_alpha1);
  assert.deepEqual(alpha.activity, [{ type: 'run', outcome: 'ok' }]);
  assert.deepEqual(r.json.products.find((p) => p.slug === 'beta').activity, []);
  for (const v of Object.values(SECRETS)) assert.ok(!r.text.includes(v));
  assert.ok(!/REDDIT_SESSION|BRAVE_API_KEY|GOOGLE_CSE/.test(r.text));
});

test('new routes enforce methods', async () => {
  assert.equal((await call('POST', '/api/workspace/config-status', {})).status, 405);
  assert.equal((await call('POST', '/api/workspace/export', {})).status, 405);
  assert.equal((await call('DELETE', '/api/workspace/settings', {})).status, 405);
});
