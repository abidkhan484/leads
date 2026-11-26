// Remote fetch plumbing: probe, fetch --export, import-export. No network, no claude.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir, hostname } from 'node:os';

const ROOT = mkdtempSync(join(tmpdir(), 'leads-remote-test-'));
process.env.LEADS_ROOT = ROOT;
process.env.LEADS_TEMP_SOFT = '1000';
process.env.LEADS_CLAUDE_BIN = join(ROOT, 'no-such-claude'); // like a machine without claude installed
delete process.env.REDDIT_CLIENT_ID;
delete process.env.REDDIT_CLIENT_SECRET;
delete process.env.REDDIT_SESSION;
after(() => rmSync(ROOT, { recursive: true, force: true }));

const store = await import('../lib/store.mjs');
const ai = await import('../lib/ai.mjs');
const reddit = await import('../lib/reddit.mjs');
const { EXPORT_FORMAT, EXPORT_FIELDS, validateExport } = await import('../lib/export.mjs');
const { main } = await import('../bin/leads.mjs');

// Any claude call in these tests is a bug: the fetch-only path must not need claude.
ai.setRunner(async () => {
  throw new Error('claude must not be called on the fetch path');
});

const nowSec = () => Math.floor(Date.now() / 1000);
const child = (id, title, over = {}) => ({
  kind: 't3',
  data: {
    id,
    name: `t3_${id}`,
    subreddit: 'shopify',
    title,
    selftext: 'body',
    author: 'u',
    permalink: `/r/shopify/comments/${id}/x/`,
    created_utc: nowSec() - 3600,
    num_comments: 3,
    score: 5,
    stickied: false,
    ...over,
  },
});
const listing = (...c) => ({ kind: 'Listing', data: { children: c } });

function makeIo(over = {}) {
  const out = [],
    err = [];
  const paths = [];
  const client = {
    get: async (p) => {
      paths.push(p);
      return listing(child('aaa', 'Best announcement bar app?'), child('bbb', 'unrelated'));
    },
  };
  return { io: { log: (m) => out.push(m), err: (m) => err.push(m), client, ...over }, out, err, paths };
}

store.saveProject({
  ...store.defaultProject('demo', 'https://example.com'),
  keywords: ['announcement bar app'],
  subreddits: ['shopify'],
});
store.saveProject({
  ...store.defaultProject('other', 'https://example.org'),
  keywords: ['x'],
  subreddits: ['shopify'],
});
const postsFile = (slug) => join(ROOT, 'data', slug, 'posts.json');

test('probe CLI prints status, rate limit, post count, verdict; exit 0 / 1', async () => {
  const headers = new Map([
    ['content-type', 'application/json'],
    ['x-ratelimit-remaining', '99'],
    ['x-ratelimit-used', '1'],
    ['x-ratelimit-reset', '300'],
  ]);
  let calls = 0;
  const ok = makeIo({
    fetch: async () => {
      calls++;
      return {
        status: 200,
        ok: true,
        headers: { get: (k) => headers.get(k) ?? null },
        json: async () => listing(child('a', 't'), child('b', 't')),
      };
    },
  });
  assert.equal(await main(['probe'], ok.io), 0);
  assert.equal(calls, 1);
  const text = ok.out.join('\n');
  assert.match(text, /HTTP status: 200/);
  assert.match(text, /remaining=99 used=1 reset=300s/);
  assert.match(text, /Posts:\s+2/);
  assert.match(text, /Verdict:\s+Reddit reachable from this network/);

  const blocked = makeIo({
    fetch: async () => ({
      status: 403,
      ok: false,
      headers: { get: (k) => (k === 'content-type' ? 'text/html' : null) },
    }),
  });
  assert.equal(await main(['probe', '--sub', 'ecommerce'], blocked.io), 1);
  assert.match(blocked.out.join('\n'), /Verdict:\s+blocked \(403\) — this network can't be used/);
  assert.match(blocked.out.join('\n'), /r\/ecommerce\/new\.json\?limit=2&raw_json=1/);
});

test('fetch --export --no-store writes a portable file and leaves the store alone (no claude needed)', async () => {
  const { io, out, paths } = makeIo();
  const file = join(ROOT, 'out dir', 'nested', 'demo export.json'); // spaces + missing dirs
  await main(['fetch', 'demo', '--export', file, '--no-store'], io);
  assert.ok(paths.length > 0, 'used the Reddit client (source defaults to reddit with --export)');
  assert.ok(!existsSync(postsFile('demo')), 'local store not touched');
  const ex = JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(ex.format, EXPORT_FORMAT);
  assert.equal(ex.project, 'demo');
  assert.equal(ex.host, hostname());
  assert.ok(Number.isFinite(Date.parse(ex.exportedAt)));
  assert.deepEqual(
    ex.posts.map((p) => p.id),
    ['t3_aaa'],
  );
  assert.deepEqual(Object.keys(ex.posts[0]).sort(), [...EXPORT_FIELDS].sort());
  assert.ok(out.some((l) => /Exported 1 post\(s\)/.test(l)));
  assert.doesNotThrow(() => validateExport(ex), 'own exports always validate');
});

test('fetch --export without --no-store also stores; --no-store alone is a usage error', async () => {
  const { io } = makeIo();
  const file = join(ROOT, 'both.json');
  await main(['fetch', 'demo', '--export', file], io);
  assert.ok(existsSync(file));
  assert.ok(store.loadPosts('demo').posts.t3_aaa);
  await assert.rejects(main(['fetch', 'demo', '--no-store'], makeIo().io), /--no-store needs --export/);
});

test('fetch stops the whole run on a block and writes no export', async () => {
  const { io, paths } = makeIo();
  io.client = {
    get: async (p) => {
      paths.push(p);
      throw new reddit.RedditBlockedError('Reddit refused the request (HTTP 403) for /r/shopify/new.json', {
        status: 403,
      });
    },
  };
  const file = join(ROOT, 'blocked.json');
  await assert.rejects(
    main(['fetch', 'demo', '--export', file, '--no-store'], io),
    (e) => /Stopped after 1 request/.test(e.message) && /REMOTE-FETCH\.md/.test(e.message),
  );
  assert.equal(paths.length, 1);
  assert.ok(!existsSync(file));
});

function exportFile(name, posts, over = {}) {
  const file = join(ROOT, name);
  writeFileSync(
    file,
    JSON.stringify({
      format: EXPORT_FORMAT,
      project: 'demo',
      exportedAt: '2026-11-19T10:00:00.000Z',
      host: 'laptop',
      posts,
      ...over,
    }),
  );
  return file;
}
const goodPost = (id, over = {}) => ({
  id: `t3_${id}`,
  subreddit: 'shopify',
  title: `Need an announcement bar app ${id}`,
  body: 'text',
  author: 'u',
  url: `https://www.reddit.com/r/shopify/comments/${id}/need/`,
  createdUtc: nowSec() - 60,
  numComments: 1,
  redditScore: 2,
  matchedKeywords: ['announcement bar app'],
  source: 'subreddit-new',
  fetchedAt: '2026-11-19T10:00:00.000Z',
  ...over,
});

test('import-export merges posts and never touches intent/draft/status/notes', async () => {
  const { io, out } = makeIo();
  await main(['import-export', exportFile('e1.json', [goodPost('imp1'), goodPost('imp2')])], io);
  assert.ok(out.some((l) => /Imported 2 post\(s\) from laptop .*: 2 added, 0 updated/.test(l)));
  store.updatePost('demo', 't3_imp1', {
    status: 'replied',
    notes: 'mine',
    intent: { score: 90, category: 'pain-point', reason: 'r' },
    draft: { text: 'd', edited: true },
  });

  const again = makeIo();
  // A hostile export can't smuggle in state: extra fields are dropped.
  const sneaky = goodPost('imp1', {
    title: 'updated title',
    intent: { score: 0 },
    draft: null,
    status: 'rejected',
    notes: '',
    bodyEdited: true,
  });
  await main(['import-export', exportFile('e2.json', [sneaky])], again.io);
  assert.ok(again.out.some((l) => /0 added, 1 updated/.test(l)));
  const p = store.loadPosts('demo').posts.t3_imp1;
  assert.equal(p.title, 'updated title');
  assert.equal(p.status, 'replied');
  assert.equal(p.notes, 'mine');
  assert.equal(p.intent.score, 90);
  assert.equal(p.draft.text, 'd');
  assert.equal(p.bodyEdited, false);
});

test('import-export validates format and every post; a bad file imports nothing', async () => {
  const before = JSON.stringify(store.loadPosts('demo'));
  const bad = [
    [exportFile('b1.json', [goodPost('ok1')], { format: 'something/2' }), /unsupported format/],
    [exportFile('b2.json', [goodPost('ok2'), goodPost('x', { id: 'abc' })]), /bad id/],
    [
      exportFile('b3.json', [goodPost('ok3', { url: 'https://evil.example/r/shopify/comments/ok3/x/' })]),
      /not a Reddit thread URL/,
    ],
    [
      exportFile('b4.json', [goodPost('ok4', { url: 'https://www.reddit.com/r/shopify/comments/zzz/x/' })]),
      /points to t3_zzz/,
    ],
    [exportFile('b5.json', [goodPost('ok5', { subreddit: 'ecommerce' })]), /does not match the url/],
    [exportFile('b6.json', [goodPost('ok6', { source: 'hacked' })]), /bad source/],
    [exportFile('b7.json', 'nope'), /posts must be a list/],
    [exportFile('b8.json', [goodPost('ok8')], { project: '../etc' }), /bad project slug/],
  ];
  for (const [file, re] of bad) await assert.rejects(main(['import-export', file], makeIo().io), re);
  const notJson = join(ROOT, 'b9.json');
  writeFileSync(notJson, '{oops');
  await assert.rejects(main(['import-export', notJson], makeIo().io), /not valid JSON/);
  await assert.rejects(main(['import-export', join(ROOT, 'missing.json')], makeIo().io), /no such file/);
  await assert.rejects(main(['import-export'], makeIo().io), /usage/);
  assert.equal(JSON.stringify(store.loadPosts('demo')), before, 'nothing stored');
});

test('import-export --project imports into another existing project; unknown project fails', async () => {
  const { io, out } = makeIo();
  await main(['import-export', exportFile('p1.json', [goodPost('pp1')]), '--project', 'other'], io);
  assert.ok(out.some((l) => /importing into "other"/.test(l)));
  assert.ok(store.loadPosts('other').posts.t3_pp1);
  await assert.rejects(
    main(['import-export', exportFile('p2.json', [goodPost('pp2')]), '--project', 'nope'], makeIo().io),
    /no project config/,
  );
});

test('round trip: export on one "machine", import on another, then score works as usual', async () => {
  const { io } = makeIo();
  const file = join(ROOT, 'rt.json');
  await main(['fetch', 'demo', '--export', file, '--no-store'], io);
  rmSync(join(ROOT, 'data', 'other'), { recursive: true, force: true });
  await main(['import-export', file, '--project', 'other'], makeIo().io);
  const p = store.loadPosts('other').posts.t3_aaa;
  assert.equal(p.status, 'new');
  assert.equal(p.intent, null);
  assert.equal(p.url, 'https://www.reddit.com/r/shopify/comments/aaa/x/');
});

// Fake www.reddit.com thread endpoint for Retrieval (cookie GETs).
const threadFetch = (calls) => async (url) => {
  calls.push(url);
  const id = /comments\/([a-z0-9]+)\//.exec(url)[1];
  const post = child(id, 'Best announcement bar app?', { selftext: `full body ${id}`, score: 42, num_comments: 7 });
  const comment = {
    kind: 't1',
    data: { name: `t1_c${id}`, author: 'helper', score: 9, body: 'try X', created_utc: nowSec() - 100 },
  };
  return {
    status: 200,
    ok: true,
    headers: { get: (k) => (k === 'content-type' ? 'application/json' : null) },
    json: async () => [listing(post), listing(comment)],
  };
};
const fakeClock = { now: () => Date.parse('2026-11-20T08:00:00.000Z'), sleep: async () => {} };

test('fetch --export --no-store with REDDIT_SESSION exports full body, comments and retrieval (no claude, no store)', async () => {
  rmSync(join(ROOT, 'data', 'demo'), { recursive: true, force: true });
  const calls = [];
  const { io } = makeIo({ fetch: threadFetch(calls), clock: fakeClock, env: { REDDIT_SESSION: 'cookie' } });
  const file = join(ROOT, 'retrieved.json');
  await main(['fetch', 'demo', '--export', file, '--no-store'], io);
  assert.equal(calls.length, 1);
  assert.ok(!existsSync(postsFile('demo')), 'local store not touched');
  const ex = JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(ex.format, 'reddit-leads-export/2');
  const p = ex.posts[0];
  assert.equal(p.body, 'full body aaa');
  assert.equal(p.redditScore, 42);
  assert.equal(p.comments[0].body, 'try X');
  assert.deepEqual(p.retrieval, { status: 'full', at: '2026-11-20T08:00:00.000Z' });
  assert.doesNotThrow(() => validateExport(ex));
});

test('round trip of v2 fields; full retrieval upgrades a snippet Lead but keeps status, notes, draft, pasted body', async () => {
  const extras = {
    comments: [{ id: 't1_x', author: 'a', score: 3, body: 'c', createdUtc: 1, depth: 0 }],
    retrieval: { status: 'full', at: '2026-11-20T08:00:00.000Z' },
    removed: false,
    stickied: false,
    sources: ['websearch', 'subreddit-new'],
    fit: { relevance: 30, intent: 20, freshness: 10, evidence: 5 },
    summary: 'wants a bar app',
    competitor: 'Hextom',
    mentions: ['Hextom'],
  };
  const { buildExport } = await import('../lib/export.mjs');
  const ex = buildExport('demo', [goodPost('rt2', extras)]);
  assert.equal(ex.format, 'reddit-leads-export/2');
  const back = validateExport(JSON.parse(JSON.stringify(ex)));
  for (const [k, v] of Object.entries(extras)) assert.deepEqual(back.posts[0][k], v, k);

  store.upsertFetched('demo', [
    goodPost('up1', { body: 'snippet', source: 'websearch' }),
    goodPost('up2', { body: 'snippet', source: 'websearch' }),
  ]);
  store.updatePost('demo', 't3_up1', { status: 'replied', notes: 'mine', draft: { text: 'd' }, body: 'pasted' });
  const { io, out } = makeIo();
  const v2 = exportFile('v2.json', [
    goodPost('up1', { body: 'full', source: 'websearch', ...extras }),
    goodPost('up2', { body: 'full', source: 'websearch', ...extras }),
  ]);
  await main(['import-export', v2], io);
  assert.ok(out.some((l) => /2 upgraded to full retrieval/.test(l)));
  const { posts } = store.loadPosts('demo');
  assert.equal(posts.t3_up1.body, 'pasted');
  assert.equal(posts.t3_up1.status, 'replied');
  assert.equal(posts.t3_up1.notes, 'mine');
  assert.equal(posts.t3_up1.draft.text, 'd');
  assert.equal(posts.t3_up2.body, 'full');
  for (const p of [posts.t3_up1, posts.t3_up2]) {
    assert.equal(p.retrieval.status, 'full');
    assert.deepEqual(p.comments, extras.comments);
    assert.deepEqual(p.fit, extras.fit);
    assert.equal(p.summary, 'wants a bar app');
    assert.deepEqual(p.mentions, ['Hextom']);
  }

  // A later snippet-only import never downgrades the retrieved body.
  const snip = exportFile('v2b.json', [goodPost('up2', { body: 'snip2', source: 'websearch' })]);
  await main(['import-export', snip], makeIo().io);
  assert.equal(store.loadPosts('demo').posts.t3_up2.body, 'full');

  const bad = exportFile('v2c.json', [goodPost('bad1', { fit: { relevance: 99 } })]);
  await assert.rejects(main(['import-export', bad], makeIo().io), /fit\.relevance/);
});

test('import-export still accepts a version 1 file', async () => {
  const { io, out } = makeIo();
  await main(['import-export', exportFile('v1.json', [goodPost('old1')], { format: 'reddit-leads-export/1' })], io);
  assert.ok(out.some((l) => /1 added/.test(l)));
  const p = store.loadPosts('demo').posts.t3_old1;
  assert.equal(p.status, 'new');
  assert.equal(p.retrieval, undefined);
});
