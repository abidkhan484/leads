// Run pipeline seam: fake fetch, Claude runner, clock and temperature reader. No network.
import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const ROOT = mkdtempSync(join(tmpdir(), 'leads-run-test-'));
process.env.LEADS_ROOT = ROOT;
process.env.LEADS_CLAUDE_LOCK = join(ROOT, 'data', '.claude.lock');
delete process.env.REDDIT_CLIENT_ID;
delete process.env.REDDIT_CLIENT_SECRET;
after(() => rmSync(ROOT, { recursive: true, force: true }));

const store = await import('../lib/store.mjs');
const { run, runStatePath, runLockPath, RunInProgressError } = await import('../lib/run.mjs');

const nowSec = () => Math.floor(Date.now() / 1000);
const child = (id, title) => ({
  kind: 't3',
  data: {
    id,
    name: `t3_${id}`,
    subreddit: 'shopify',
    title,
    selftext: '',
    author: 'u',
    permalink: `/r/shopify/comments/${id}/x/`,
    created_utc: nowSec() - 3600,
    num_comments: 3,
    score: 5,
    stickied: false,
  },
});

// Fake fetch: every Reddit listing request returns the same three posts.
function fakeFetch({ extra = 0 } = {}) {
  const calls = [];
  const fn = async (url) => {
    calls.push(String(url));
    const body = {
      data: {
        children: [
          child('aaa', 'Best announcement bar app?'),
          child('bbb', 'Announcement bar app vs theme code'),
          child('ccc', 'unrelated'),
          ...Array.from({ length: extra }, (_, i) => child(`x${i}`, `Need an announcement bar app ${i}`)),
        ],
      },
    };
    return {
      ok: true,
      status: 200,
      headers: { get: (h) => (h.toLowerCase() === 'content-type' ? 'application/json' : null) },
      json: async () => body,
    };
  };
  fn.calls = calls;
  return fn;
}

const envelope = (result) => JSON.stringify({ type: 'result', is_error: false, result });

// Fake claude runner: answers by prompt kind; records each prompt kind.
function fakeClaude({ failScoreCall = 0, onCall } = {}) {
  const calls = [];
  let scoreCalls = 0;
  const fn = async ({ input }) => {
    if (onCall) await onCall(input);
    if (input.includes('buying intent')) {
      calls.push('score');
      if (++scoreCalls === failScoreCall) throw new Error('claude exited 1: boom');
      const ids = [...input.matchAll(/REDDIT_POST id=(t3_\w+)/g)].map((m) => m[1]);
      return envelope(
        JSON.stringify({
          results: ids.map((id) => ({
            id,
            ...(id === 't3_aaa'
              ? { relevance: 40, intent: 30, evidence: 2 }
              : { relevance: 25, intent: 10, evidence: 0 }),
            freshness: 0, // overridden: the post date is known (1h old = 20)
            category: 'seeking-recommendation',
            reason: `reason ${id}`,
            summary: `summary ${id}`,
          })),
        }),
      );
    }
    calls.push('draft');
    return envelope(JSON.stringify({ text: 'Try a lightweight bar app. Disclosure: I work on Demo.' }));
  };
  fn.calls = calls;
  return fn;
}

function fakeClock(start = Date.UTC(2026, 10, 26, 9, 0, 0)) {
  const c = { t: start, slept: [] };
  c.now = () => c.t;
  c.sleep = async (ms) => {
    c.slept.push(ms);
    c.t += ms;
  };
  return c;
}

const cool = () => 40;
const quiet = { log: () => {}, err: () => {} };

function makeProduct(slug) {
  store.saveProject({
    ...store.defaultProject(slug, 'https://example.com'),
    name: 'Demo',
    keywords: ['announcement bar app'],
    subreddits: ['shopify'],
  });
}

let n = 0;
let slug;
beforeEach(() => {
  slug = `p${++n}`;
  makeProduct(slug);
});

test('a Run discovers, scores, drafts, writes a digest and one Activity entry', async () => {
  const fetch = fakeFetch();
  const claude = fakeClaude();
  const clock = fakeClock();
  const res = await run({
    products: slug,
    trigger: 'daily',
    source: 'reddit',
    fetch,
    claude,
    clock,
    temp: cool,
    ...quiet,
  });
  assert.equal(res.length, 1);
  assert.equal(res[0].ok, true);
  const posts = store.loadPosts(slug).posts;
  assert.deepEqual(Object.keys(posts).sort(), ['t3_aaa', 't3_bbb']);
  assert.equal(posts.t3_aaa.intent.score, 92);
  assert.match(posts.t3_aaa.draft.text, /Disclosure/);
  assert.equal(posts.t3_bbb.draft, null);
  assert.ok(existsSync(join(store.dataDir(slug), 'digests', '2026-11-26.md')));
  assert.ok(fetch.calls.length > 0 && fetch.calls.every((u) => u.startsWith('https://www.reddit.com/')));

  const act = store.listActivity(slug);
  assert.equal(act.length, 1);
  const a = act[0];
  assert.equal(a.trigger, 'daily');
  assert.equal(a.status, 'ok');
  assert.equal(a.startedAt, '2026-11-26T09:00:00.000Z');
  assert.ok(a.endedAt >= a.startedAt);
  assert.equal(a.resumed, false);
  assert.deepEqual(
    { seen: a.counts.seen, added: a.counts.added, scored: a.counts.scored, drafted: a.counts.drafted },
    { seen: 3, added: 2, scored: 2, drafted: 1 },
  );
  assert.deepEqual(a.errors, []);
  assert.ok(!existsSync(runStatePath(slug)), 'state file removed after a complete Run');
  assert.ok(!existsSync(runLockPath()), 'Run lock released');
});

test('a second concurrent Run is refused with a clear message', async () => {
  let release;
  const gate = new Promise((r) => (release = r));
  let entered;
  const inside = new Promise((r) => (entered = r));
  const claude = fakeClaude({
    onCall: async () => {
      entered();
      await gate;
    },
  });
  const first = run({
    products: slug,
    source: 'reddit',
    fetch: fakeFetch(),
    claude,
    clock: fakeClock(),
    temp: cool,
    ...quiet,
  });
  await inside;
  await assert.rejects(
    run({
      products: slug,
      source: 'reddit',
      fetch: fakeFetch(),
      claude: fakeClaude(),
      clock: fakeClock(),
      temp: cool,
      ...quiet,
    }),
    (e) => e instanceof RunInProgressError && /already in progress/.test(e.message),
  );
  release();
  await first;
  assert.equal(store.listActivity(slug).length, 1, 'the refused Run writes no Activity');
});

test('a stale Run lock from a dead process does not block a new Run', async () => {
  mkdirSync(join(ROOT, 'data'), { recursive: true });
  writeFileSync(runLockPath(), '999999999');
  const res = await run({
    products: slug,
    source: 'reddit',
    fetch: fakeFetch(),
    claude: fakeClaude(),
    clock: fakeClock(),
    temp: cool,
    ...quiet,
  });
  assert.equal(res[0].ok, true);
});

test('an interrupted Run resumes without redoing completed steps', async () => {
  // 12 Leads = two scoring batches; the second batch's claude call fails.
  const fetch1 = fakeFetch({ extra: 10 });
  const claude1 = fakeClaude({ failScoreCall: 2 });
  await assert.rejects(
    run({ products: slug, source: 'reddit', fetch: fetch1, claude: claude1, clock: fakeClock(), temp: cool, ...quiet }),
    /boom/,
  );
  const state = JSON.parse(readFileSync(runStatePath(slug), 'utf8'));
  assert.equal(state.steps.discovery.status, 'done');
  assert.notEqual(state.steps.scoring?.status, 'done');
  assert.equal(state.steps.scoring.scoredIds.length, 10, 'first batch recorded');
  const [failed] = store.listActivity(slug);
  assert.equal(failed.status, 'failed');
  assert.match(failed.errors.join('\n'), /boom/);
  assert.equal(failed.counts.scored, 10);

  const fetch2 = fakeFetch({ extra: 10 });
  const claude2 = fakeClaude();
  const res = await run({
    products: slug,
    source: 'reddit',
    fetch: fetch2,
    claude: claude2,
    clock: fakeClock(),
    temp: cool,
    ...quiet,
  });
  assert.equal(res[0].ok, true);
  assert.equal(fetch2.calls.length, 0, 'Discovery not repeated');
  assert.equal(claude2.calls.filter((c) => c === 'score').length, 1, 'only the unscored batch is scored');
  const posts = Object.values(store.loadPosts(slug).posts);
  assert.equal(posts.length, 12);
  assert.ok(posts.every((p) => p.intent));
  assert.match(store.loadPosts(slug).posts.t3_aaa.draft.text, /Disclosure/);
  const act = store.listActivity(slug);
  assert.equal(act.length, 2);
  assert.equal(act[1].status, 'ok');
  assert.equal(act[1].resumed, true);
  assert.equal(act[1].runId, failed.runId);
  assert.equal(act[1].counts.scored, 2);
  assert.ok(!existsSync(runStatePath(slug)));
});

test('waits while the CPU is at or above 75 °C before each Claude call', async () => {
  const clock = fakeClock();
  const readings = [80, 75, 74.9];
  const events = [];
  const temp = () => {
    const t = readings.length ? readings.shift() : 40;
    events.push(`temp ${t}`);
    return t;
  };
  const claude = fakeClaude({ onCall: async () => events.push('claude') });
  await run({ products: slug, source: 'reddit', fetch: fakeFetch(), claude, clock, temp, ...quiet });
  assert.deepEqual(events.slice(0, 4), ['temp 80', 'temp 75', 'temp 74.9', 'claude']);
  assert.equal(clock.slept.filter((ms) => ms === 15000).length, 2, 'two 15 s cool-down waits on the fake clock');
  for (const [i, e] of events.entries()) if (e === 'claude') assert.match(events[i - 1], /^temp /);
});

test('products: "all" runs every Product, one Activity entry each', async () => {
  const other = `p${++n}`;
  makeProduct(other);
  const res = await run({
    products: 'all',
    source: 'reddit',
    fetch: fakeFetch(),
    claude: fakeClaude(),
    clock: fakeClock(),
    temp: cool,
    ...quiet,
  });
  assert.ok(res.length >= 2 && res.every((r) => r.ok));
  for (const s of [slug, other]) assert.equal(store.listActivity(s).at(-1).trigger, 'manual');
});

test('a Run stores fit, summary and mentions, and scores and drafts every Lead (no caps)', async () => {
  store.saveProject({ ...store.loadProject(slug), competitors: ['Hextom'], minScoreForDraft: 50 });
  // An old Lead scored before fit existed: still loads, is drafted and shows in the digest.
  store.upsertFetched(slug, [
    {
      id: 't3_old',
      subreddit: 'shopify',
      title: 'Old lead',
      body: '',
      url: 'https://www.reddit.com/r/shopify/comments/old/x/',
      createdUtc: nowSec() - 3600,
    },
  ]);
  store.updatePosts(slug, (s) => {
    s.posts.t3_old.intent = { score: 80, category: 'pain-point', reason: 'old', scoredAt: '2026-01-01T00:00:00Z' };
  });
  const claude = fakeClaude();
  const res = await run({
    products: slug,
    source: 'reddit',
    fetch: fakeFetch({ extra: 120 }),
    claude,
    clock: fakeClock(),
    temp: cool,
    ...quiet,
  });
  assert.equal(res[0].ok, true);
  const posts = store.loadPosts(slug).posts;
  assert.equal(Object.keys(posts).length, 123);
  assert.equal(claude.calls.filter((c) => c === 'score').length, 13, '122 new Leads in batches of 10');
  assert.ok(
    Object.values(posts).every((p) => p.intent && p.draft),
    'all scored and drafted',
  );
  const a = posts.t3_aaa;
  assert.deepEqual(a.fit, { relevance: 40, intent: 30, freshness: 20, evidence: 2 });
  assert.equal(a.intent.score, 92);
  assert.equal(a.summary, 'summary t3_aaa');
  assert.equal(posts.t3_old.fit, undefined);
  assert.equal(store.listActivity(slug).at(-1).counts.drafted, 123);
  const digest = readFileSync(res[0].digest, 'utf8');
  assert.match(digest, /\[80\] Old lead/);
});

test('scoring detects competitor and Product mentions in code', async () => {
  store.saveProject({ ...store.loadProject(slug), competitors: ['Hextom'] });
  store.upsertFetched(slug, [
    {
      id: 't3_cmp',
      subreddit: 'shopify',
      title: 'Hextom any good?',
      body: 'Hextomania',
      url: 'https://www.reddit.com/r/shopify/comments/cmp/x/',
      createdUtc: nowSec() - 3600,
    },
  ]);
  store.updatePosts(slug, (s) => {
    s.posts.t3_cmp.comments = [{ body: 'Demo is nice', score: 3 }]; // as Retrieval will store them
  });
  const { scorePending } = await import('../lib/run.mjs');
  const claude = fakeClaude();
  await scorePending(slug, store.loadProject(slug), { aiOpts: { runner: claude, cool: async () => {} } });
  const p = store.loadPosts(slug).posts.t3_cmp;
  assert.equal(p.competitor, 'Hextom');
  assert.deepEqual(p.mentions, ['Demo', 'Hextom']);
});

// ---------------------------------------------------------------------------
// Direct Discovery (DuckDuckGo HTML) through the Run. Canned HTML, no network.
// ---------------------------------------------------------------------------
const ddgPage = (...ids) =>
  `<html><body>${ids
    .map(
      (id) =>
        `<div class="result"><a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=${encodeURIComponent(
          `https://www.reddit.com/r/shopify/comments/${id}/announcement_bar_app/`,
        )}&amp;rut=x">Best announcement bar app ${id}?</a><a class="result__snippet" href="#">Looking for an announcement bar app</a></div>`,
    )
    .join(
      '',
    )}<div class="result"><a class="result__a" href="https://example.com/r/shopify/comments/off1/x/">announcement bar app</a></div></body></html>`;

function ddgFetch(handler = () => ({ body: ddgPage('aaa', 'bbb') })) {
  const calls = [];
  const fn = async (url) => {
    calls.push(String(url));
    const { status = 200, body = '' } = await handler(String(url), calls.length);
    return { status, ok: status === 200, text: async () => body };
  };
  fn.calls = calls;
  return fn;
}

test('default Run: DuckDuckGo Discovery stores Leads with sources, no Claude call for Discovery', async () => {
  const fetch = ddgFetch();
  const inputs = [];
  const claude = fakeClaude({ onCall: (input) => inputs.push(input) });
  const clock = fakeClock();
  const res = await run({ products: slug, fetch, claude, clock, temp: cool, ...quiet });
  assert.equal(res[0].ok, true);
  assert.equal(fetch.calls.length, 2, 'every query (1 Community group + 1 site-wide)');
  assert.ok(fetch.calls.every((u) => u.startsWith('https://html.duckduckgo.com/html/?q=')));
  assert.ok(clock.slept.includes(2000), 'paced on the injected clock');
  assert.ok(inputs.length > 0 && inputs.every((i) => !/WebSearch/.test(i)), 'Claude only scores and drafts');
  const posts = store.loadPosts(slug).posts;
  assert.deepEqual(Object.keys(posts).sort(), ['t3_aaa', 't3_bbb'], 'off-site URL rejected');
  assert.deepEqual(posts.t3_aaa.sources, ['duckduckgo']);
  assert.equal(posts.t3_aaa.source, 'websearch');
  const [a] = store.listActivity(slug);
  assert.equal(a.source, 'direct');
  assert.equal(a.counts.added, 2);
  assert.equal(a.counts.sources.duckduckgo.status, 'ok');
  assert.equal(a.counts.sources.duckduckgo.queries, 2);
});

test('a blocked source is recorded in Activity and the Run continues', async () => {
  store.upsertFetched(slug, [
    { id: 't3_old', subreddit: 'shopify', title: 'announcement bar app?', body: '', url: 'u', createdUtc: null },
  ]);
  const fetch = ddgFetch(() => ({ status: 403, body: 'Forbidden' }));
  const claude = fakeClaude();
  const res = await run({ products: slug, fetch, claude, clock: fakeClock(), temp: cool, ...quiet });
  assert.equal(res[0].ok, true);
  assert.equal(fetch.calls.length, 1, 'skipped for the rest of the Run');
  const [a] = store.listActivity(slug);
  assert.equal(a.status, 'ok');
  assert.equal(a.counts.sources.duckduckgo.status, 'blocked');
  assert.match(a.counts.sources.duckduckgo.reason, /403/);
  assert.match(a.errors.join('\n'), /duckduckgo blocked/);
  assert.equal(a.counts.scored, 1, 'scoring still ran');
});

test('a thread found by two sources is stored once with both sources', async () => {
  const fetch = ddgFetch(() => ({ body: ddgPage('aaa') }));
  const base = fakeClaude();
  const searches = [];
  const claude = async (req) => {
    if (req.input.includes('WebSearch')) {
      searches.push(req);
      return envelope(
        JSON.stringify([
          {
            url: 'https://www.reddit.com/r/shopify/comments/aaa/x/',
            title: 'Best announcement bar app?',
            snippet: 's',
            query: 1,
          },
          {
            url: 'https://www.reddit.com/r/shopify/comments/bbb/x/',
            title: 'announcement bar app vs code',
            snippet: 's',
            query: 1,
          },
        ]),
      );
    }
    return base(req);
  };
  const res = await run({
    products: slug,
    source: 'duckduckgo,claude',
    fetch,
    claude,
    clock: fakeClock(),
    temp: cool,
    ...quiet,
  });
  assert.equal(res[0].ok, true);
  assert.equal(searches.length, 1);
  const posts = store.loadPosts(slug).posts;
  assert.deepEqual(Object.keys(posts).sort(), ['t3_aaa', 't3_bbb']);
  assert.deepEqual(posts.t3_aaa.sources, ['duckduckgo', 'claude']);
  assert.deepEqual(posts.t3_bbb.sources, ['claude']);
});

test('an interrupted Discovery resumes without re-running the queries it finished', async () => {
  const clock = fakeClock();
  clock.sleep = async () => {
    throw new Error('power cut');
  };
  const fetch1 = ddgFetch();
  await assert.rejects(
    run({ products: slug, fetch: fetch1, claude: fakeClaude(), clock, temp: cool, ...quiet }),
    /power cut/,
  );
  assert.equal(fetch1.calls.length, 1);
  const state = JSON.parse(readFileSync(runStatePath(slug), 'utf8'));
  assert.equal(state.steps.discovery.sources.duckduckgo.done.length, 1);

  const fetch2 = ddgFetch();
  const res = await run({
    products: slug,
    fetch: fetch2,
    claude: fakeClaude(),
    clock: fakeClock(),
    temp: cool,
    ...quiet,
  });
  assert.equal(res[0].ok, true);
  assert.equal(fetch2.calls.length, 1, 'only the unfinished query');
  assert.notEqual(fetch2.calls[0], fetch1.calls[0]);
  const act = store.listActivity(slug);
  assert.equal(act.at(-1).resumed, true);
  assert.equal(act.at(-1).counts.added, 2, 'counts carried over from before the interruption');
});

test('a Run notifies only new Leads at or above highIntentThreshold, never twice', async () => {
  const opts = { products: slug, source: 'reddit', claude: fakeClaude(), clock: fakeClock(), temp: cool, ...quiet };
  await run({ ...opts, fetch: fakeFetch() });
  let notes = store.listNotifications(slug);
  assert.equal(notes.length, 1, 'only t3_aaa (92) is at or above 70; t3_bbb is not');
  const { leadId, product, score, read, title } = notes[0];
  assert.deepEqual(
    { leadId, product, score, read, title },
    { leadId: 't3_aaa', product: slug, score: 92, read: false, title: 'Best announcement bar app?' },
  );
  assert.ok(notes[0].id && notes[0].createdAt);
  assert.ok(store.loadPosts(slug).posts.t3_aaa.notifiedAt);
  assert.equal(store.listActivity(slug)[0].counts.notified, 1);

  // Clear the score so the next Run re-scores t3_aaa: it must not notify again.
  store.updatePosts(slug, (s) => {
    s.posts.t3_aaa.intent = null;
  });
  await run({ ...opts, fetch: fakeFetch() });
  assert.equal(store.loadPosts(slug).posts.t3_aaa.intent.score, 92, 're-scored');
  notes = store.listNotifications(slug);
  assert.equal(notes.length, 1, 'no duplicate notification across Runs');
});
