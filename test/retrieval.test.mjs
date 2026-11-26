// Retrieval with the session cookie: injected fetch and fake clock, no network.
import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const ROOT = mkdtempSync(join(tmpdir(), 'leads-retrieval-test-'));
process.env.LEADS_ROOT = ROOT;
delete process.env.REDDIT_SESSION;
after(() => rmSync(ROOT, { recursive: true, force: true }));

const store = await import('../lib/store.mjs');
const { retrievePending, retrievalStep, parseThread, MIN_INTERVAL_MS } = await import('../lib/retrieval.mjs');

const SESSION = 'secret-cookie-value';
let n = 0;
let slug;
beforeEach(() => {
  slug = `p${++n}`;
  const lead = (id, extra = {}) => ({
    id: `t3_${id}`,
    subreddit: 'shopify',
    title: `title ${id}`,
    body: 'snippet',
    url: `https://www.reddit.com/r/shopify/comments/${id}/x/`,
    source: 'websearch',
    ...extra,
  });
  store.upsertFetched(slug, [lead('aaa'), lead('bbb'), lead('ccc')]);
});

const fakeClock = () => {
  let t = 1_800_000_000_000;
  const sleeps = [];
  return { now: () => t, sleep: async (ms) => (sleeps.push(ms), (t += ms)), sleeps };
};

const thread = (id) => [
  {
    data: {
      children: [
        {
          kind: 't3',
          data: {
            id,
            name: `t3_${id}`,
            selftext: `full body ${id}`,
            author: 'op',
            created_utc: 1_700_000_000,
            score: 12,
            num_comments: 30,
            stickied: false,
          },
        },
      ],
    },
  },
  {
    data: {
      children: [
        ...Array.from({ length: 25 }, (_, i) => ({
          kind: 't1',
          data: {
            id: `c${i}`,
            author: `a${i}`,
            score: i,
            body: `comment ${i}`,
            created_utc: 1_700_000_100,
            replies:
              i === 0
                ? {
                    data: {
                      children: [
                        { kind: 't1', data: { id: 'r0', author: 'x', score: 100, body: 'reply', created_utc: 1 } },
                      ],
                    },
                  }
                : '',
          },
        })),
        { kind: 'more', data: {} },
      ],
    },
  },
];

const res = (status, body, headers = {}) => {
  const h = { 'content-type': 'application/json; charset=UTF-8', ...headers };
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (k) => h[k.toLowerCase()] ?? null },
    json: async () => (typeof body === 'string' ? JSON.parse(body) : body),
  };
};

function fakeFetch(answer = (id) => res(200, thread(id))) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url, init });
    const id = url.match(/comments\/(\w+)\//)[1];
    return answer(id, calls.length);
  };
  fn.calls = calls;
  return fn;
}

test('parseThread: post metadata and top 20 comments over 2 levels', () => {
  const t = parseThread(thread('aaa'));
  assert.equal(t.post.body, 'full body aaa');
  assert.equal(t.comments.length, 20);
  assert.deepEqual(t.comments[0], { id: 't1_r0', author: 'x', score: 100, body: 'reply', createdUtc: 1, depth: 1 });
  assert.equal(t.comments[1].score, 24);
  assert.equal(parseThread({}), null);
});

test('canned thread JSON fills post, comments and metadata; user fields kept', async () => {
  store.updatePosts(slug, (s) => {
    Object.assign(s.posts.t3_bbb, { status: 'pending', notes: 'mine', draft: { text: 'd' }, intent: { score: 5 } });
    Object.assign(s.posts.t3_ccc, { body: 'pasted', bodyEdited: true });
  });
  const fetch = fakeFetch();
  const clock = fakeClock();
  const logs = [];
  const r = await retrievePending(slug, { fetch, clock, session: SESSION, log: (m) => logs.push(m) });
  assert.equal(r.retrieved, 3);
  const p = store.loadPosts(slug).posts;
  assert.equal(p.t3_aaa.body, 'full body aaa');
  assert.equal(p.t3_aaa.author, 'op');
  assert.equal(p.t3_aaa.createdUtc, 1_700_000_000);
  assert.equal(p.t3_aaa.redditScore, 12);
  assert.equal(p.t3_aaa.numComments, 30);
  assert.equal(p.t3_aaa.removed, false);
  assert.equal(p.t3_aaa.stickied, false);
  assert.equal(p.t3_aaa.comments.length, 20);
  assert.equal(p.t3_aaa.retrieval.status, 'full');
  assert.equal(p.t3_bbb.status, 'pending');
  assert.equal(p.t3_bbb.notes, 'mine');
  assert.deepEqual(p.t3_bbb.draft, { text: 'd' });
  assert.deepEqual(p.t3_bbb.intent, { score: 5 });
  assert.equal(p.t3_ccc.body, 'pasted');

  const c = fetch.calls[0];
  assert.match(c.url, /^https:\/\/www\.reddit\.com\/r\/shopify\/comments\/\w+\/\.json\?limit=50&depth=2&sort=top$/);
  assert.equal(c.init.method, 'GET');
  assert.equal(c.init.headers.Cookie, `reddit_session=${SESSION}`);
  assert.ok(!logs.join('\n').includes(SESSION), 'cookie never logged');

  // A second pass fetches nothing: all are full.
  const again = await retrievePending(slug, { fetch, clock, session: SESSION });
  assert.equal(again.retrieved, 0);
  assert.equal(fetch.calls.length, 3);
});

test('requests are >= 3 s apart, x-ratelimit honoured, cool every 10', async () => {
  store.upsertFetched(
    slug,
    Array.from({ length: 10 }, (_, i) => ({ id: `t3_z${i}`, subreddit: 'shopify', title: 't', source: 'websearch' })),
  );
  const clock = fakeClock();
  const times = [];
  let cools = 0;
  const fetch = fakeFetch((id, k) => {
    times.push(clock.now());
    return res(200, thread(id), k === 2 ? { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '20' } : {});
  });
  await retrievePending(slug, { fetch, clock, session: SESSION, cool: async () => cools++ });
  assert.equal(times.length, 13);
  for (let i = 1; i < times.length; i++) assert.ok(times[i] - times[i - 1] >= MIN_INTERVAL_MS);
  assert.ok(times[2] - times[1] >= 21_000, 'waits for x-ratelimit-reset');
  assert.equal(cools, 1);
});

for (const [name, answer] of [
  ['403', () => res(403, '')],
  ['401', () => res(401, '')],
  ['challenge page', () => res(200, '<html>', { 'content-type': 'text/html' })],
  ['login redirect', () => res(302, '', { location: 'https://www.reddit.com/login/?dest=x' })],
]) {
  test(`${name} stops Retrieval, snippets kept, retried next Run`, async () => {
    const fetch = fakeFetch((id, k) => (k === 2 ? answer() : res(200, thread(id))));
    const clock = fakeClock();
    const r = await retrievePending(slug, { fetch, clock, session: SESSION });
    assert.equal(fetch.calls.length, 2, 'stops at the refusal');
    assert.equal(r.retrieved, 1);
    assert.ok(r.blocked && !r.blocked.includes(SESSION));
    const p = Object.values(store.loadPosts(slug).posts);
    const blocked = p.filter((x) => x.retrieval?.status === 'blocked');
    assert.equal(blocked.length, 1);
    assert.equal(blocked[0].body, 'snippet');
    assert.ok(blocked[0].retrieval.error);
    assert.equal(p.filter((x) => !x.retrieval).length, 1);

    const next = await retrievePending(slug, { fetch: fakeFetch(), clock, session: SESSION });
    assert.equal(next.retrieved, 2);
  });
}

test('run step: not configured is noted, nothing marked; done ids are skipped on resume', async () => {
  const ctx = {
    slug,
    fetch: fakeFetch(),
    clock: fakeClock(),
    aiOpts: {},
    log: () => {},
    errors: [],
    save: () => {},
  };
  const out = await retrievalStep(ctx, {});
  assert.deepEqual(out, { retrieved: 0, retrievalNote: 'Retrieval not configured' });
  assert.equal(ctx.fetch.calls.length, 0);
  assert.ok(Object.values(store.loadPosts(slug).posts).every((p) => !p.retrieval));

  process.env.REDDIT_SESSION = SESSION;
  try {
    const st = { doneIds: ['t3_aaa'] };
    const r = await retrievalStep(ctx, st);
    assert.equal(r.retrieved, 2);
    assert.ok(!ctx.fetch.calls.some((c) => c.url.includes('/aaa/')));
    assert.deepEqual(st.doneIds.sort(), ['t3_aaa', 't3_bbb', 't3_ccc']);
  } finally {
    delete process.env.REDDIT_SESSION;
  }
});
