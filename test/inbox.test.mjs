// Lead inbox API tests: cross-Product listing and the review tick. Loopback only, no claude.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { request } from 'node:http';

const root = mkdtempSync(join(tmpdir(), 'leads-inbox-'));
const now = Date.now();
const iso = (hoursAgo) => new Date(now - hoursAgo * 3600_000).toISOString();

const lead = (id, extra) => ({
  id,
  subreddit: 'shopify',
  title: `Lead ${id}`,
  body: 'plain body',
  author: 'someone',
  url: `https://www.reddit.com/r/shopify/comments/${id.slice(3)}/x/`,
  createdUtc: null,
  fetchedAt: iso(2),
  numComments: 0,
  redditScore: 0,
  matchedKeywords: [],
  intent: null,
  draft: null,
  status: 'new',
  notes: '',
  ...extra,
});
const score = (n) => ({ score: n, category: 'seeking-recommendation', reason: 'r' });
const draft = { text: 'hi', generatedAt: iso(1), edited: false };

const alpha = {
  t3_a1: lead('t3_a1', { intent: score(95), draft, matchedKeywords: ['upsell app'], numComments: 12 }),
  t3_a2: lead('t3_a2', {
    intent: score(40),
    subreddit: 'ecommerce',
    fetchedAt: iso(72),
    author: 'zed',
    competitor: 'Klaviyo',
  }),
  t3_a3: lead('t3_a3', { intent: score(88), status: 'replied', fetchedAt: iso(1), draft, mentions: ['Smile'] }),
  t3_a4: lead('t3_a4', { intent: score(80), status: 'archived' }),
  t3_a5: lead('t3_a5', { intent: score(75), status: 'rejected', draft }),
};
const beta = {
  t3_b1: lead('t3_b1', {
    intent: score(70),
    status: 'pending',
    title: 'Need a loyalty widget',
    redditScore: 30,
    draft,
  }),
  t3_b3: lead('t3_b3', { intent: score(60), status: 'archived', draft, mentions: ['Gratify'] }),
  t3_b2: lead('t3_b2', {
    body: 'looking for a Gratify alternative',
    fetchedAt: iso(1),
    discoveredAt: iso(30),
    competitor: 'Smile',
    mentions: ['Gratify', 'Smile', ''],
  }),
};

let server, port;
before(async () => {
  mkdirSync(join(root, 'config', 'projects'), { recursive: true });
  for (const [slug, posts] of [
    ['alpha', alpha],
    ['beta', beta],
  ]) {
    mkdirSync(join(root, 'data', slug), { recursive: true });
    writeFileSync(
      join(root, 'config', 'projects', `${slug}.json`),
      JSON.stringify({ slug, name: slug.toUpperCase(), url: 'https://example.com', keywords: [], subreddits: [] }),
    );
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

function call(method, path, body) {
  return new Promise((resolve, reject) => {
    const headers = { origin: `http://127.0.0.1:${port}` };
    const data = body === undefined ? undefined : JSON.stringify(body);
    if (data) headers['content-type'] = 'application/json';
    const req = request({ host: '127.0.0.1', port, method, path, headers }, (res) => {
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
const ids = async (qs) => {
  const r = await call('GET', `/api/leads${qs}`);
  assert.equal(r.status, 200, JSON.stringify(r.json));
  return r.json.leads.map((l) => l.id);
};

test('All: every Product, not archived, highest Fit score first, Product attached', async () => {
  const r = await call('GET', '/api/leads');
  assert.deepEqual(
    r.json.leads.map((l) => l.id),
    ['t3_a1', 't3_a3', 't3_a5', 't3_b1', 't3_a2', 't3_b2'],
  );
  assert.equal(r.json.leads[0].product, 'alpha');
  assert.equal(r.json.leads[0].productName, 'ALPHA');
  assert.equal(r.json.threshold, 70);
  assert.ok(r.json.communities.includes('ecommerce'));
  assert.ok(r.json.keywords.includes('upsell app'));
});

test('one Product', async () => {
  assert.deepEqual(await ids('?product=beta'), ['t3_b1', 't3_b2']);
  assert.equal((await call('GET', '/api/leads?product=nope')).status, 404);
});

test('Today: open Leads discovered in the last 24 h; replied never shows as new', async () => {
  assert.deepEqual(await ids('?tab=today'), ['t3_a1', 't3_b1']);
});

test('Best: open Leads at or above the high-intent threshold', async () => {
  assert.deepEqual(await ids('?tab=best'), ['t3_a1', 't3_b1']);
});

test('Archived tab', async () => {
  assert.deepEqual(await ids('?tab=archived'), ['t3_a4', 't3_b3']);
});

test('search across title, body, subreddit and author', async () => {
  assert.deepEqual(await ids('?q=loyalty'), ['t3_b1']);
  assert.deepEqual(await ids('?q=gratify'), ['t3_b2']);
  assert.deepEqual(await ids('?q=ECOMMERCE'), ['t3_a2']);
  assert.deepEqual(await ids('?q=zed'), ['t3_a2']);
});

test('chips: Community, keyword, Status, minimum comments, minimum score', async () => {
  assert.deepEqual(await ids('?community=ecommerce'), ['t3_a2']);
  assert.deepEqual(await ids('?keyword=upsell%20app'), ['t3_a1']);
  assert.deepEqual(await ids('?status=pending'), ['t3_b1']);
  assert.deepEqual(await ids('?status=replied,rejected'), ['t3_a3', 't3_a5']);
  assert.deepEqual(await ids('?minComments=10'), ['t3_a1']);
  assert.deepEqual(await ids('?minScore=80'), ['t3_a1', 't3_a3']);
  assert.deepEqual(await ids('?minRedditScore=20'), ['t3_b1']);
  assert.equal((await call('GET', '/api/leads?status=bogus')).status, 400);
  assert.equal((await call('GET', '/api/leads?minScore=abc')).status, 400);
  assert.equal((await call('GET', '/api/leads?tab=weird')).status, 400);
});

test('Drafted filter', async () => {
  assert.deepEqual(await ids('?drafted=1'), ['t3_a1', 't3_a3', 't3_a5', 't3_b1']);
  assert.ok(!(await ids('?drafted=0')).includes('t3_a1'));
});

test('review tick sets and clears reviewedAt', async () => {
  let r = await call('PUT', '/api/projects/alpha/posts/t3_a1/review', { reviewed: true });
  assert.equal(r.status, 200);
  assert.ok(Date.parse(r.json.reviewedAt));
  const saved = JSON.parse(readFileSync(join(root, 'data', 'alpha', 'posts.json'), 'utf8'));
  assert.equal(saved.posts.t3_a1.reviewedAt, r.json.reviewedAt);
  r = await call('PUT', '/api/projects/alpha/posts/t3_a1/review', { reviewed: false });
  assert.equal(r.json.reviewedAt, null);
  assert.equal((await call('PUT', '/api/projects/alpha/posts/t3_zz/review', { reviewed: true })).status, 404);
  assert.equal((await call('PUT', '/api/projects/alpha/posts/t3_a1/review', { reviewed: 'y' })).status, 400);
});

test('Reply queue: drafted Leads not replied, rejected or archived, by Fit score', async () => {
  assert.deepEqual(await ids('?view=replies'), ['t3_a1', 't3_b1']);
  assert.deepEqual(await ids('?view=replies&status=archived'), []);
  assert.deepEqual(await ids('?view=replies&product=beta'), ['t3_b1']);
  assert.equal((await call('GET', '/api/leads?view=bogus')).status, 400);
});

test('Mentions: Leads with a competitor or mentions, with the names found', async () => {
  const r = await call('GET', '/api/leads?view=mentions');
  assert.equal(r.status, 200);
  assert.deepEqual(
    r.json.leads.map((l) => l.id),
    ['t3_a3', 't3_a2', 't3_b2'],
  );
  assert.deepEqual(r.json.mentions, ['Gratify', 'Klaviyo', 'Smile']);
  assert.deepEqual(await ids('?view=mentions&tab=archived'), ['t3_b3']);
});

test('Mentions name filter is case-insensitive and matches competitor or mentions', async () => {
  assert.deepEqual(await ids('?view=mentions&mention=smile'), ['t3_a3', 't3_b2']);
  assert.deepEqual(await ids('?view=mentions&mention=KLAVIYO'), ['t3_a2']);
  assert.deepEqual(await ids('?view=mentions&mention=gratify'), ['t3_b2']);
  assert.deepEqual(await ids('?view=mentions&mention=nobody'), []);
  // The names list does not shrink with the filter, so the chips stay.
  const r = await call('GET', '/api/leads?view=mentions&mention=smile');
  assert.deepEqual(r.json.mentions, ['Gratify', 'Klaviyo', 'Smile']);
  assert.equal((await call('GET', `/api/leads?view=mentions&mention=${'x'.repeat(201)}`)).status, 400);
});
