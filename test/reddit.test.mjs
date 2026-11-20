import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createClient,
  mapListing,
  prefilter,
  matchKeywords,
  fetchForProject,
  subredditStats,
  orQueries,
  USER_AGENT,
} from '../lib/reddit.mjs';

const NOW = 1_763_500_000;

export function child(over = {}) {
  const id = over.id || Math.random().toString(36).slice(2, 8);
  return {
    kind: 't3',
    data: {
      name: `t3_${id}`,
      subreddit: 'shopify',
      title: 'Looking for an announcement bar app',
      selftext: 'Which app do you recommend?',
      author: 'merchant1',
      permalink: `/r/shopify/comments/${id}/looking/`,
      created_utc: NOW - 3600,
      num_comments: 4,
      score: 12,
      stickied: false,
      removed_by_category: null,
      ...over,
      id,
    },
  };
}
export const listing = (children) => ({ kind: 'Listing', data: { children } });

function fakeResponse(status, body, headers = {}) {
  const h = new Map(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v)]));
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: { get: (k) => h.get(k.toLowerCase()) ?? null },
    json: async () => body,
  };
}

const cfg = {
  slug: 'demo',
  name: 'Demo',
  keywords: ['announcement bar app', 'free shipping bar'],
  negativeKeywords: ['[for hire]', 'hiring'],
  subreddits: ['shopify'],
  maxAgeDays: 7,
};

test('mapListing maps children to the SPEC post shape', () => {
  const [p] = mapListing(listing([child({ id: 'abc123' })]), 'subreddit-new', '2026-11-19T00:00:00Z');
  assert.equal(p.id, 't3_abc123');
  assert.equal(p.url, 'https://www.reddit.com/r/shopify/comments/abc123/looking/');
  assert.equal(p.body, 'Which app do you recommend?');
  assert.equal(p.createdUtc, NOW - 3600);
  assert.equal(p.numComments, 4);
  assert.equal(p.redditScore, 12);
  assert.equal(p.source, 'subreddit-new');
  assert.deepEqual(p.matchedKeywords, []);
});

test('matchKeywords: case-insensitive phrase or all words', () => {
  assert.deepEqual(matchKeywords('Best ANNOUNCEMENT BAR APP?', ['announcement bar app']), ['announcement bar app']);
  assert.deepEqual(matchKeywords('need a bar for free shipping', ['free shipping bar']), ['free shipping bar']);
  assert.deepEqual(matchKeywords('shipping is slow', ['free shipping bar']), []);
});

test('prefilter drops old, negative, removed, stickied, non-matching posts', () => {
  const posts = mapListing(
    listing([
      child({ id: 'ok' }),
      child({ id: 'old', created_utc: NOW - 8 * 86400 }),
      child({ id: 'neg', title: '[For Hire] announcement bar app dev' }),
      child({ id: 'rem', removed_by_category: 'moderator' }),
      child({ id: 'del', selftext: '[deleted]' }),
      child({ id: 'sticky', stickied: true }),
      child({ id: 'nomatch', title: 'How do I do taxes', selftext: 'help' }),
    ]),
    'search',
  );
  const out = prefilter(posts, cfg, NOW);
  assert.deepEqual(
    out.map((p) => p.id),
    ['t3_ok'],
  );
  assert.deepEqual(out[0].matchedKeywords, ['announcement bar app']);
  assert.ok(!('_stickied' in out[0]) && !('_removed' in out[0]));
});

test('client: GET only, UA header, >=2s pacing, 429 backoff with retry-after', async () => {
  let clock = 0;
  const sleeps = [];
  const calls = [];
  const responses = [
    fakeResponse(429, {}, { 'retry-after': 7 }),
    fakeResponse(200, { ok: 1 }),
    fakeResponse(200, { ok: 2 }),
  ];
  const client = createClient({
    clientId: '',
    clientSecret: '',
    now: () => clock,
    sleep: async (ms) => {
      sleeps.push(ms);
      clock += ms;
    },
    fetch: async (url, init) => {
      calls.push({ url, init });
      return responses.shift();
    },
  });
  assert.deepEqual(await client.get('/r/shopify/new.json?limit=100'), { ok: 1 });
  assert.deepEqual(await client.get('/r/shopify/about.json'), { ok: 2 });
  assert.equal(calls.length, 3);
  for (const c of calls) {
    assert.equal(c.init.method, 'GET');
    assert.equal(c.init.headers['User-Agent'], USER_AGENT);
    assert.ok(c.url.startsWith('https://www.reddit.com/'));
  }
  assert.ok(sleeps.includes(7000), 'honours retry-after');
  assert.ok(sleeps.filter((ms) => ms >= 2000).length >= 2, 'paces requests');
});

test('client: x-ratelimit-remaining 0 delays the next request until reset', async () => {
  let clock = 0;
  const sleeps = [];
  const client = createClient({
    clientId: '',
    clientSecret: '',
    now: () => clock,
    sleep: async (ms) => {
      sleeps.push(ms);
      clock += ms;
    },
    fetch: async () => fakeResponse(200, {}, { 'x-ratelimit-remaining': 0, 'x-ratelimit-reset': 30 }),
  });
  await client.get('/a.json');
  await client.get('/b.json');
  assert.ok(sleeps.some((ms) => ms >= 30000));
});

test('client: OAuth app-only token then GET to oauth.reddit.com', async () => {
  const calls = [];
  const client = createClient({
    clientId: 'id',
    clientSecret: 'secret',
    sleep: async () => {},
    fetch: async (url, init) => {
      calls.push({ url, init });
      if (url.includes('access_token')) return fakeResponse(200, { access_token: 'tok', expires_in: 3600 });
      return fakeResponse(200, { ok: true });
    },
  });
  await client.get('/r/shopify/new.json?limit=100');
  assert.equal(calls[0].init.method, 'POST');
  assert.match(calls[0].url, /\/api\/v1\/access_token$/);
  assert.equal(calls[1].url, 'https://oauth.reddit.com/r/shopify/new?limit=100');
  assert.equal(calls[1].init.method, 'GET');
  assert.equal(calls[1].init.headers.Authorization, 'Bearer tok');
});

test('fetchForProject dedupes, prefers subreddit-new, prefilters', async () => {
  const paths = [];
  const client = {
    get: async (path) => {
      paths.push(path);
      if (path.startsWith('/r/shopify/new.json'))
        return listing([child({ id: 'a' }), child({ id: 'b', title: 'tax question', selftext: '' })]);
      return listing([
        child({ id: 'a' }),
        child({ id: 'c', subreddit: 'ecommerce', title: 'free shipping bar ideas' }),
      ]);
    },
  };
  const r = await fetchForProject(cfg, { client, nowSec: NOW });
  assert.deepEqual(r.posts.map((p) => p.id).sort(), ['t3_a', 't3_c']);
  assert.equal(r.posts.find((p) => p.id === 't3_a').source, 'subreddit-new');
  assert.equal(r.posts.find((p) => p.id === 't3_c').source, 'search');
  assert.ok(paths.some((p) => p.includes('restrict_sr=1')));
  assert.equal(paths.filter((p) => p.startsWith('/search.json')).length, 2);
  assert.deepEqual(r.errors, []);
});

test('fetchForProject records errors without aborting', async () => {
  const client = {
    get: async (p) => {
      if (p.includes('/new.json')) throw new Error('HTTP 403');
      return listing([child({ id: 'x' })]);
    },
  };
  const r = await fetchForProject(cfg, { client, nowSec: NOW });
  assert.equal(r.errors.length, 1);
  assert.equal(r.posts.length, 1);
});

test('orQueries groups keywords under a length cap', () => {
  const qs = orQueries(['a b', 'c', 'd'], 12);
  assert.deepEqual(qs, ['"a b" OR "c"', '"d"']);
});

test('subredditStats computes posts/day and avg comments', () => {
  const about = { data: { display_name: 'shopify', subscribers: 300000, active_user_count: 500, over18: false } };
  const l = listing([
    child({ created_utc: NOW, num_comments: 2 }),
    child({ created_utc: NOW - 86400, num_comments: 4 }),
    child({ created_utc: NOW - 2 * 86400, num_comments: 6 }),
  ]);
  const s = subredditStats('shopify', about, l);
  assert.deepEqual(s, {
    subreddit: 'shopify',
    subscribers: 300000,
    activeUsers: 500,
    over18: false,
    postsPerDay: 1,
    avgComments: 4,
    sampleSize: 3,
  });
});

test('matchKeywords / hasNegative: whole words and phrases, punctuation stripped', async () => {
  const { hasNegative } = await import('../lib/reddit.mjs');
  assert.deepEqual(matchKeywords('Any good apple apps?', ['app']), [], '"app" must not match "apple"/"apps"');
  assert.deepEqual(matchKeywords('Best announcement-bar app!', ['announcement bar app']), ['announcement bar app']);
  assert.deepEqual(
    matchKeywords('Need an app... (for my announcement bar)', ['announcement bar app']),
    ['announcement bar app'],
    'all words, any order',
  );
  assert.deepEqual(matchKeywords('the bar is free; shipping costs', ['free shipping bar']), ['free shipping bar']);
  assert.deepEqual(matchKeywords('barfree shippingx', ['free shipping bar']), []);
  assert.equal(hasNegative('We are rehiring staff', ['hiring']), false);
  assert.equal(hasNegative('[HIRING] dev wanted', ['hiring']), true);
  assert.equal(hasNegative('[For Hire] Shopify dev', ['[for hire]']), true);
  assert.equal(hasNegative('for the hire purchase', ['[for hire]']), false);
});

test('prefilter keeps posts with unknown createdUtc and uses query keywords as fallback', () => {
  const base = {
    id: 't3_w',
    title: 'Thoughts?',
    body: 'snippet without the words',
    createdUtc: null,
    source: 'websearch',
  };
  assert.deepEqual(prefilter([base], cfg, NOW), [], 'no keyword match and no query keywords');
  const out = prefilter([{ ...base, _queryKeywords: ['free shipping bar'] }], cfg, NOW);
  assert.equal(out.length, 1);
  assert.deepEqual(out[0].matchedKeywords, ['free shipping bar']);
  assert.ok(!('_queryKeywords' in out[0]));
  assert.equal(out[0].createdUtc, null);
});

// ---------------------------------------------------------------------------
// Stop-on-block (no evasion) and the one-request probe
// ---------------------------------------------------------------------------
const { RedditBlockedError, probe, analyzeSubreddits } = await import('../lib/reddit.mjs');

function countingClient(responses, extra = {}) {
  const calls = [];
  const client = createClient({
    clientId: '',
    clientSecret: '',
    sleep: async () => {},
    fetch: async (url, init) => {
      calls.push({ url, init });
      const r = responses.shift();
      if (!r) throw new Error('unexpected extra request');
      return r;
    },
    ...extra,
  });
  return { client, calls };
}

test('client: HTTP 403 (HTML block page) throws RedditBlockedError after ONE request, no retry', async () => {
  const res = fakeResponse(403, null, { 'content-type': 'text/html; charset=utf-8' });
  res.json = async () => {
    throw new Error('should not parse html');
  };
  const { client, calls } = countingClient([res]);
  await assert.rejects(
    client.get('/r/shopify/new.json'),
    (e) => e instanceof RedditBlockedError && e.blocked && e.status === 403,
  );
  assert.equal(calls.length, 1);
  assert.equal(calls[0].init.headers['User-Agent'], USER_AGENT, 'honest UA only');
  assert.deepEqual(Object.keys(calls[0].init.headers).sort(), ['Accept', 'User-Agent'], 'no browser-like headers');
});

test('client: a 200 HTML/challenge page or unparseable body counts as blocked', async () => {
  const { client } = countingClient([fakeResponse(200, null, { 'content-type': 'text/html' })]);
  await assert.rejects(client.get('/r/shopify/new.json'), (e) => e.blocked === true);
  const bad = fakeResponse(200, null);
  bad.json = async () => {
    throw new SyntaxError('Unexpected token <');
  };
  const { client: c2 } = countingClient([bad]);
  await assert.rejects(c2.get('/r/shopify/new.json'), (e) => e.blocked === true);
});

test('client: 403 for a private subreddit (JSON reason) is a normal per-URL error', async () => {
  const { client } = countingClient([
    fakeResponse(403, { reason: 'private', message: 'Forbidden', error: 403 }, { 'content-type': 'application/json' }),
  ]);
  await assert.rejects(
    client.get('/r/secret/new.json'),
    (e) => !e.blocked && e.status === 403 && /private/.test(e.message),
  );
});

test('client: 429 that never clears backs off, then stops as rate-limited', async () => {
  const sleeps = [];
  const { client, calls } = countingClient(
    [429, 429, 429, 429].map((s) => fakeResponse(s, {})),
    {
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    },
  );
  await assert.rejects(client.get('/r/shopify/new.json'), (e) => e.blocked && e.kind === 'rate-limited');
  assert.equal(calls.length, 4, '1 try + 3 retries');
  assert.ok(sleeps.filter((ms) => ms >= 5000).length >= 3, 'exponential backoff');
});

test('fetchForProject STOPS the whole run on the first blocked response', async () => {
  const paths = [];
  const client = {
    get: async (p) => {
      paths.push(p);
      throw new RedditBlockedError('Reddit refused the request (HTTP 403)', { status: 403 });
    },
  };
  await assert.rejects(
    fetchForProject(cfg, { client, nowSec: NOW }),
    (e) => e.blocked && /Stopped after 1 request\(s\); no further requests were made/.test(e.message),
  );
  assert.equal(paths.length, 1, 'no other URLs tried');
});

test('fetchForProject with a real client: 403 stops after exactly one HTTP request', async () => {
  const { client, calls } = countingClient([
    fakeResponse(403, null, { 'content-type': 'text/html' }),
    fakeResponse(200, listing([])),
  ]);
  await assert.rejects(fetchForProject(cfg, { client, nowSec: NOW }), (e) => e.blocked);
  assert.equal(calls.length, 1);
});

test('analyzeSubreddits stops on a blocked response', async () => {
  const paths = [];
  const client = {
    get: async (p) => {
      paths.push(p);
      throw new RedditBlockedError('blocked', { status: 403 });
    },
  };
  await assert.rejects(analyzeSubreddits({ subreddits: ['a1', 'b2'] }, { client }), (e) => e.blocked);
  assert.equal(paths.length, 1);
});

function probeFetch(res) {
  const calls = [];
  return {
    calls,
    fetch: async (url, init) => {
      calls.push({ url, init });
      if (res instanceof Error) throw res;
      return res;
    },
  };
}

test('probe: one GET, reports status, rate-limit headers, post count, reachable', async () => {
  const f = probeFetch(
    fakeResponse(200, listing([child(), child()]), {
      'content-type': 'application/json; charset=UTF-8',
      'x-ratelimit-remaining': '99.0',
      'x-ratelimit-used': '1',
      'x-ratelimit-reset': '412',
    }),
  );
  const r = await probe({ sub: 'r/shopify', fetch: f.fetch });
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].url, 'https://www.reddit.com/r/shopify/new.json?limit=2&raw_json=1');
  assert.equal(f.calls[0].init.method, 'GET');
  assert.equal(f.calls[0].init.redirect, 'manual');
  assert.equal(f.calls[0].init.headers['User-Agent'], USER_AGENT);
  assert.deepEqual(r.rateLimit, { remaining: '99.0', used: '1', reset: '412' });
  assert.equal(r.status, 200);
  assert.equal(r.posts, 2);
  assert.equal(r.reachable, true);
  assert.equal(r.verdict, 'Reddit reachable from this network');
});

test('probe: 403, HTML page, redirect, 429 and network errors are not reachable', async () => {
  const cases = [
    [fakeResponse(403, null, { 'content-type': 'text/html' }), /^blocked \(403\) — this network can't be used$/],
    [fakeResponse(200, null, { 'content-type': 'text/html' }), /^blocked \(block\/challenge page/],
    [fakeResponse(302, null, { location: 'https://www.reddit.com/login' }), /^blocked \(redirected, HTTP 302\)/],
    [fakeResponse(429, null), /^rate limited \(429\)/],
    [new TypeError('fetch failed'), /^request failed/],
  ];
  for (const [res, re] of cases) {
    const f = probeFetch(res);
    const r = await probe({ fetch: f.fetch });
    assert.equal(f.calls.length, 1);
    assert.equal(r.reachable, false);
    assert.match(r.verdict, re);
  }
  await assert.rejects(
    probe({
      sub: '../x',
      fetch: async () => {
        throw new Error('must not fetch');
      },
    }),
    /invalid subreddit/,
  );
});
