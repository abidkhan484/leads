// Reddit search source adapter: canned search.json, no network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.LEADS_TEMP_SOFT = '1000';
process.env.LEADS_ROOT = mkdtempSync(join(tmpdir(), 'leads-redditsearch-test-'));
delete process.env.REDDIT_SESSION;
const d = await import('../lib/discover.mjs');
const { redditsearch, searchUrl } = await import('../lib/sources/redditsearch.mjs');

const NOW = 1_763_500_000;
const SECRET = 'sekrit-cookie-value-123';
const env = { REDDIT_SESSION: SECRET };
const cfg = {
  slug: 'demo',
  keywords: ['announcement bar app'],
  negativeKeywords: [],
  subreddits: ['shopify'],
  maxAgeDays: 7,
};

function fakeClock(start = 1_000_000) {
  const c = { t: start, slept: [] };
  c.now = () => c.t;
  c.sleep = async (ms) => {
    c.slept.push(ms);
    c.t += ms;
  };
  return c;
}

const child = (id, sub = 'shopify') => ({
  kind: 't3',
  data: {
    permalink: `/r/${sub}/comments/${id}/need_announcement_bar_app/`,
    title: `Need an announcement bar app ${id}`,
    selftext: 'x'.repeat(800),
    created_utc: NOW - 3600,
  },
});
const listing = (children, after = null) => ({ kind: 'Listing', data: { after, children } });

function jsonFetch(handler) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url: String(url), init });
    const r = await handler(String(url), calls.length);
    const { status = 200, body, headers = { 'content-type': 'application/json' } } = r;
    return {
      status,
      ok: status >= 200 && status < 300,
      headers: new Headers(headers),
      json: async () => (typeof body === 'string' ? JSON.parse(body) : body),
      text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
    };
  };
  fn.calls = calls;
  return fn;
}

test('searchUrl: community-scoped and site-wide, sort=new, t=month, limit=100, after', () => {
  assert.equal(
    searchUrl({ text: 'a b', community: 'shopify' }),
    'https://www.reddit.com/r/shopify/search.json?q=a%20b&restrict_sr=1&sort=new&t=month&limit=100',
  );
  assert.equal(
    searchUrl({ text: 'a', community: null }, 't3_x'),
    'https://www.reddit.com/search.json?q=a&sort=new&t=month&limit=100&after=t3_x',
  );
});

test('redditsearch: follows after across pages, cookie sent, 3 s pacing, Leads merged with source', async () => {
  const fetch = jsonFetch((url) => {
    if (url.includes('after=p2')) return { body: listing([child('c3')]) };
    if (url.includes('/r/shopify/')) return { body: listing([child('c1'), child('c2')], 'p2') };
    return { body: listing([child('c1')]) };
  });
  const clock = fakeClock();
  const logs = [];
  const r = await d.discover(cfg, {
    sources: ['redditsearch'],
    fetch,
    clock,
    env,
    nowSec: NOW,
    log: (m) => logs.push(String(m)),
  });
  assert.equal(fetch.calls.length, 3, 'subreddit query paged twice + site-wide query');
  assert.match(fetch.calls[0].url, /\/r\/shopify\/search\.json\?q=.*&restrict_sr=1&sort=new&t=month&limit=100$/);
  assert.match(fetch.calls[1].url, /after=p2$/);
  assert.match(fetch.calls[2].url, /^https:\/\/www\.reddit\.com\/search\.json\?/);
  for (const c of fetch.calls) assert.equal(c.init.headers.Cookie, `reddit_session=${SECRET}`);
  assert.ok(clock.slept.length >= 1, 'paced');
  assert.ok(
    clock.slept.every((ms) => ms >= 3000),
    'requests at least 3 s apart',
  );
  assert.deepEqual(r.posts.map((p) => p.id).sort(), ['t3_c1', 't3_c2', 't3_c3']);
  for (const p of r.posts) assert.deepEqual(p.sources, ['redditsearch']);
  assert.equal(r.sources.redditsearch.status, 'ok');
  assert.ok(!logs.join('\n').includes(SECRET), 'cookie never logged');
});

test('redditsearch maps children: permalink URL, snippet cut to 500, postedDate', async () => {
  const fetch = jsonFetch(() => ({ body: listing([child('c1')]) }));
  const out = await redditsearch.search([{ q: 'x', text: 'x', community: null, keywords: [] }], {
    fetch,
    clock: fakeClock(),
    env,
  });
  assert.equal(out[0].snippet.length, 500);
  assert.equal(out[0].url, 'https://www.reddit.com/r/shopify/comments/c1/need_announcement_bar_app/');
  assert.ok(out[0].postedDate);
});

test('redditsearch without REDDIT_SESSION: not configured, no request, Run continues', async () => {
  assert.equal(redditsearch.configured({}), 'REDDIT_SESSION not set');
  const fetch = jsonFetch(() => assert.fail('no request'));
  const r = await d.discover(cfg, { sources: ['redditsearch'], fetch, clock: fakeClock(), env: {}, nowSec: NOW });
  assert.equal(r.sources.redditsearch.status, 'not-configured');
  assert.equal(fetch.calls.length, 0);
});

for (const [label, res] of [
  ['401', { status: 401, body: '{}' }],
  ['403', { status: 403, body: '{}' }],
  ['429', { status: 429, body: '{}' }],
  ['challenge page', { status: 200, body: '<html>challenge</html>', headers: { 'content-type': 'text/html' } }],
  ['login redirect', { status: 302, body: '', headers: { location: 'https://www.reddit.com/login/' } }],
]) {
  test(`redditsearch ${label} = blocked: recorded, skipped, cookie not in logs or errors`, async () => {
    const fetch = jsonFetch(() => res);
    const logs = [];
    const r = await d.discover(cfg, {
      sources: ['redditsearch'],
      fetch,
      clock: fakeClock(),
      env,
      nowSec: NOW,
      log: (m) => logs.push(String(m)),
    });
    assert.equal(fetch.calls.length, 1, 'no further requests after a block');
    assert.equal(r.sources.redditsearch.status, 'blocked');
    assert.match(r.errors.join('\n'), /redditsearch blocked/);
    const all = logs.join('\n') + r.errors.join('\n') + JSON.stringify(r);
    assert.ok(!all.includes(SECRET), 'cookie never logged');
  });
}
