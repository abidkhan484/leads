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
