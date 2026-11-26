// Communities: fit status, 30-day series, monitoring toggle, add/remove API. No network, no claude.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { request } from 'node:http';
import { fitStatus, dailySeries, monitoredSubreddits } from '../lib/communities.mjs';

const DAY = 86400000;
const NOW = Date.parse('2026-11-26T12:00:00Z');
const at = (daysAgo, now = NOW) => new Date(now - daysAgo * DAY).toISOString();
const lead = (id, sub, score, daysAgo = 0, now = NOW) => ({
  id,
  subreddit: sub,
  title: `Lead ${id}`,
  url: `https://www.reddit.com/r/${sub}/comments/${id.slice(3)}/x/`,
  fetchedAt: at(daysAgo, now),
  intent: score == null ? null : { score, category: 'c', reason: 'r' },
  status: 'new',
});

test('fit status thresholds', () => {
  assert.equal(fitStatus([]), 'exploring');
  assert.equal(fitStatus([lead('t3_a', 's', 70)]), 'review');
  assert.equal(fitStatus([lead('t3_a', 's', 70), lead('t3_b', 's', 69)]), 'review');
  assert.equal(fitStatus([lead('t3_a', 's', null), lead('t3_b', 's', 10)]), 'review');
  assert.equal(fitStatus([lead('t3_a', 's', 70), lead('t3_b', 's', 95)]), 'promising');
});

test('30-day series counts Leads discovered per day, oldest first', () => {
  const s = dailySeries(
    [lead('t3_a', 's', 1, 0), lead('t3_b', 's', 1, 0), lead('t3_c', 's', 1, 29), lead('t3_d', 's', 1, 30)],
    NOW,
  );
  assert.equal(s.length, 30);
  assert.equal(s[29].count, 2);
  assert.equal(s[29].date, '2026-11-26');
  assert.equal(s[0].date, '2026-10-28');
  assert.equal(s[0].count, 1);
  assert.equal(
    s.reduce((n, d) => n + d.count, 0),
    3,
    'day 30 is outside the window',
  );
});

test('monitoredSubreddits skips unmonitored, case-insensitive; Discovery respects it', async () => {
  // imported late: lib/store.mjs reads LEADS_ROOT at load time
  const { buildQueries } = await import('../lib/discover.mjs');
  const cfg = {
    keywords: ['bar'],
    subreddits: ['shopify', 'r/ecommerce', 'Smallbusiness'],
    unmonitored: ['ECOMMERCE'],
  };
  assert.deepEqual(monitoredSubreddits(cfg), ['shopify', 'Smallbusiness']);
  assert.deepEqual(monitoredSubreddits({ subreddits: ['a1'] }), ['a1']);
  const qs = buildQueries(cfg)
    .queries.map((q) => q.q)
    .join('\n');
  assert.match(qs, /r\/shopify/);
  assert.doesNotMatch(qs, /ecommerce/i);
});

// ---------- API ----------
const root = mkdtempSync(join(tmpdir(), 'leads-communities-'));
let server, port;
const cfgPath = join(root, 'config', 'projects', 'alpha.json');

before(async () => {
  mkdirSync(join(root, 'config', 'projects'), { recursive: true });
  mkdirSync(join(root, 'data', 'alpha'), { recursive: true });
  writeFileSync(
    cfgPath,
    JSON.stringify({
      slug: 'alpha',
      name: 'Alpha',
      url: '',
      keywords: [],
      subreddits: ['shopify', 'ecommerce', 'quiet'],
    }),
  );
  const now = Date.now();
  const posts = {};
  for (const p of [
    lead('t3_a1', 'shopify', 90, 1, now),
    lead('t3_a2', 'Shopify', 70, 2, now),
    lead('t3_a3', 'shopify', 20, 40, now),
    lead('t3_b1', 'ecommerce', 60, 3, now),
  ])
    posts[p.id] = p;
  writeFileSync(join(root, 'data', 'alpha', 'posts.json'), JSON.stringify({ posts }));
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

function call(method, path, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const h = { ...headers };
    const data = body !== undefined ? JSON.stringify(body) : undefined;
    if (data !== undefined) {
      h['content-type'] = 'application/json';
      h['content-length'] = Buffer.byteLength(data);
    }
    const req = request({ host: '127.0.0.1', port, method, path, headers: h }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        let json = null;
        try {
          json = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        } catch {
          /* not json */
        }
        resolve({ status: res.statusCode, json });
      });
    });
    req.on('error', reject);
    req.end(data);
  });
}
const cfg = () => JSON.parse(readFileSync(cfgPath, 'utf8'));

test('list Communities with status, counts and series', async () => {
  const r = await call('GET', '/api/projects/alpha/communities');
  assert.equal(r.status, 200);
  const by = Object.fromEntries(r.json.communities.map((c) => [c.name, c]));
  assert.deepEqual(Object.keys(by), ['shopify', 'ecommerce', 'quiet']);
  assert.equal(by.shopify.status, 'promising');
  assert.equal(by.shopify.leads, 3);
  assert.equal(by.shopify.qualified, 2);
  assert.equal(by.shopify.monitored, true);
  assert.equal(by.shopify.series.length, 30);
  assert.equal(
    by.shopify.series.reduce((n, d) => n + d.count, 0),
    2,
  );
  assert.equal(by.ecommerce.status, 'review');
  assert.equal(by.quiet.status, 'exploring');
  assert.equal(by.shopify.redditUrl, 'https://www.reddit.com/r/shopify/');
});

test('detail lists qualified discussions (70+) with links', async () => {
  const r = await call('GET', '/api/projects/alpha/communities/shopify');
  assert.equal(r.status, 200);
  assert.deepEqual(
    r.json.discussions.map((d) => d.id),
    ['t3_a1', 't3_a2'],
  );
  assert.match(r.json.discussions[0].url, /^https:\/\/www\.reddit\.com\/r\/shopify\//);
  assert.equal((await call('GET', '/api/projects/alpha/communities/nope_sub')).status, 404);
  assert.equal((await call('GET', '/api/projects/alpha/communities/bad!name')).status, 400);
});

test('add, toggle monitoring and remove a Community', async () => {
  let r = await call('POST', '/api/projects/alpha/communities', { name: 'r/SaaS' });
  assert.equal(r.status, 201);
  assert.ok(cfg().subreddits.includes('SaaS'));
  assert.equal((await call('POST', '/api/projects/alpha/communities', { name: 'saas' })).status, 409);
  assert.equal((await call('POST', '/api/projects/alpha/communities', { name: 'x' })).status, 400);
  assert.equal((await call('POST', '/api/projects/alpha/communities', { name: 'ok_name', extra: 1 })).status, 400);

  r = await call('PATCH', '/api/projects/alpha/communities/saas', { monitored: false });
  assert.equal(r.status, 200);
  assert.deepEqual(cfg().unmonitored, ['SaaS']);
  assert.ok(cfg().subreddits.every((s) => typeof s === 'string'));
  r = await call('GET', '/api/projects/alpha/communities');
  assert.equal(r.json.communities.find((c) => c.name === 'SaaS').monitored, false);
  assert.equal((await call('PATCH', '/api/projects/alpha/communities/saas', { monitored: 'no' })).status, 400);
  await call('PATCH', '/api/projects/alpha/communities/SaaS', { monitored: true });
  assert.deepEqual(cfg().unmonitored, []);

  await call('PATCH', '/api/projects/alpha/communities/SaaS', { monitored: false });
  r = await call('DELETE', '/api/projects/alpha/communities/saas', {});
  assert.equal(r.status, 200);
  assert.ok(!cfg().subreddits.includes('SaaS'));
  assert.deepEqual(cfg().unmonitored, [], 'removing also clears the unmonitored entry');
  assert.equal((await call('DELETE', '/api/projects/alpha/communities/saas', {})).status, 404);
});

test('writes pass the CSRF checks', async () => {
  assert.equal(
    (await call('POST', '/api/projects/alpha/communities', { name: 'evil' }, { origin: 'http://evil.example' })).status,
    403,
  );
  assert.equal((await call('DELETE', '/api/projects/alpha/communities/shopify')).status, 415);
  assert.ok(cfg().subreddits.includes('shopify'));
});

test('monitoredSubreddits also skips {monitoring:false} entries', () => {
  const cfg = { subreddits: ['a1', { name: 'b2', monitoring: false }, { name: 'c3' }, 'd4'], unmonitored: ['d4'] };
  assert.deepEqual(monitoredSubreddits(cfg), ['a1', 'c3']);
});
