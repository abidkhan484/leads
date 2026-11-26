// Dashboard server tests. No network beyond loopback, no claude calls.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { request } from 'node:http';

const root = mkdtempSync(join(tmpdir(), 'leads-server-'));
const now = Math.floor(Date.now() / 1000);

const cfg = {
  slug: 'demo',
  name: 'Demo',
  url: 'https://example.com',
  description: 'Test project',
  keywords: ['announcement bar'],
  negativeKeywords: [],
  subreddits: ['shopify', 'ecommerce'],
  competitors: [],
  maxAgeDays: 7,
  minScoreForDraft: 70,
  replyStyle: {
    tone: 'helpful',
    formality: 'casual',
    maxChars: 400,
    mentionProduct: 'when-relevant',
    disclose: true,
    emojis: false,
    cta: 'none',
  },
};
const base = (id, extra) => ({
  id,
  subreddit: 'shopify',
  title: `Post ${id}`,
  body: 'body',
  author: 'u',
  url: `https://www.reddit.com/r/shopify/comments/${id}/x/`,
  createdUtc: now - 3600,
  numComments: 1,
  redditScore: 1,
  matchedKeywords: ['announcement bar'],
  source: 'search',
  fetchedAt: new Date().toISOString(),
  intent: null,
  draft: null,
  status: 'new',
  statusAt: new Date().toISOString(),
  notes: '',
  ...extra,
});
const posts = {
  t3_aaa: base('t3_aaa', { intent: { score: 90, category: 'seeking-recommendation', reason: 'asks for app' } }),
  t3_bbb: base('t3_bbb', {
    subreddit: 'ecommerce',
    createdUtc: now - 10 * 86400,
    intent: { score: 55, category: 'general-discussion', reason: 'meh' },
    status: 'pending',
  }),
  t3_ccc: base('t3_ccc', { title: '<img src=x onerror=alert(1)>', status: 'archived' }),
};

let server, port, app;

before(async () => {
  mkdirSync(join(root, 'config', 'projects'), { recursive: true });
  mkdirSync(join(root, 'data', 'demo'), { recursive: true });
  writeFileSync(join(root, 'config', 'projects', 'demo.json'), JSON.stringify(cfg));
  writeFileSync(join(root, 'data', 'demo', 'posts.json'), JSON.stringify({ posts }));
  // fake CLI for job tests: echoes its args, no network
  writeFileSync(
    join(root, 'fake-leads.mjs'),
    'console.log("ran", process.argv.slice(2).join(" ")); console.error("warn line");\n',
  );
  process.env.LEADS_ROOT = root;
  app = await import('../server/server.mjs');
  server = await app.startServer({
    port: 0,
    binPath: join(root, 'fake-leads.mjs'),
    loadAi: async () => ({ draftReply: async (c, p) => ({ text: `Fresh draft for ${p.id} (${c.slug})` }) }),
  });
  port = server.address().port;
});

after(async () => {
  server?.closeAllConnections?.();
  await new Promise((r) => (server ? server.close(r) : r()));
  rmSync(root, { recursive: true, force: true });
});

function call(method, path, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : typeof body === 'string' ? body : JSON.stringify(body);
    const req = request(
      {
        host: '127.0.0.1',
        port,
        method,
        path,
        headers: {
          ...(data != null ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } : {}),
          ...headers,
        },
      },
      (res) => {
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
      },
    );
    req.on('error', reject);
    if (data != null) req.write(data);
    req.end();
  });
}

test('lists projects and loads config', async () => {
  const r = await call('GET', '/api/projects');
  assert.equal(r.status, 200);
  assert.deepEqual(r.json.projects, [{ slug: 'demo', name: 'Demo' }]);
  const c = await call('GET', '/api/projects/demo');
  assert.equal(c.json.slug, 'demo');
  assert.deepEqual(c.json.subreddits, ['shopify', 'ecommerce']);
});

test('lists posts sorted by score with counts and subreddits', async () => {
  const r = await call('GET', '/api/projects/demo/posts?status=all');
  assert.equal(r.status, 200);
  assert.deepEqual(
    r.json.posts.map((p) => p.id),
    ['t3_aaa', 't3_bbb', 't3_ccc'],
  );
  assert.equal(r.json.counts.new, 1);
  assert.equal(r.json.counts.pending, 1);
  assert.equal(r.json.counts.archived, 1);
  assert.equal(r.json.counts.total, 3);
  assert.deepEqual(r.json.subreddits, ['ecommerce', 'shopify']);
});

test('filters by status list, minScore, subreddit and age', async () => {
  let r = await call('GET', '/api/projects/demo/posts?status=new,pending');
  assert.deepEqual(
    r.json.posts.map((p) => p.id),
    ['t3_aaa', 't3_bbb'],
  );
  r = await call('GET', '/api/projects/demo/posts?status=all&minScore=60');
  assert.deepEqual(
    r.json.posts.map((p) => p.id),
    ['t3_aaa'],
  );
  r = await call('GET', '/api/projects/demo/posts?status=all&subreddit=ecommerce');
  assert.deepEqual(
    r.json.posts.map((p) => p.id),
    ['t3_bbb'],
  );
  r = await call('GET', '/api/projects/demo/posts?status=all&sinceDays=7');
  assert.deepEqual(r.json.posts.map((p) => p.id).sort(), ['t3_aaa', 't3_ccc']);
  r = await call('GET', '/api/projects/demo/posts?status=bogus');
  assert.equal(r.status, 400);
});

test('PATCH status, notes and draft', async () => {
  let r = await call('PATCH', '/api/projects/demo/posts/t3_aaa', { status: 'replied', notes: 'posted from main acct' });
  assert.equal(r.status, 200);
  assert.equal(r.json.status, 'replied');
  assert.equal(r.json.notes, 'posted from main acct');
  r = await call('PATCH', '/api/projects/demo/posts/t3_aaa', { draft: { text: 'my edited reply' } });
  assert.equal(r.status, 200);
  assert.equal(r.json.draft.text, 'my edited reply');
  assert.equal(r.json.draft.edited, true);
  const stored = JSON.parse(readFileSync(join(root, 'data', 'demo', 'posts.json'), 'utf8')).posts.t3_aaa;
  assert.equal(stored.status, 'replied');
  assert.equal(stored.draft.text, 'my edited reply');
  // validation
  assert.equal((await call('PATCH', '/api/projects/demo/posts/t3_aaa', { status: 'deleted' })).status, 400);
  assert.equal((await call('PATCH', '/api/projects/demo/posts/t3_aaa', { intent: { score: 100 } })).status, 400);
  assert.equal((await call('PATCH', '/api/projects/demo/posts/t3_aaa', { draft: 'x' })).status, 400);
  assert.equal((await call('PATCH', '/api/projects/demo/posts/t3_zzz', { status: 'pending' })).status, 404);
  assert.equal((await call('PATCH', '/api/projects/demo/posts/t3_aaa', '{nope')).status, 400);
  assert.equal(
    (
      await call('PATCH', '/api/projects/demo/posts/t3_aaa', 'status=replied', {
        'content-type': 'application/x-www-form-urlencoded',
      })
    ).status,
    415,
  );
});

test('regenerate draft uses injected lib/ai draftReply', async () => {
  const r = await call('POST', '/api/projects/demo/posts/t3_bbb/draft', {});
  assert.equal(r.status, 200);
  assert.equal(r.json.draft.text, 'Fresh draft for t3_bbb (demo)');
  assert.equal(r.json.draft.edited, false);
});

test('bad slug and bad post id give 400; unknown project 404', async () => {
  assert.equal((await call('GET', '/api/projects/Bad_Slug!')).status, 400);
  assert.equal((await call('GET', '/api/projects/nope')).status, 404);
  assert.equal((await call('PATCH', '/api/projects/demo/posts/t3_a.b', { status: 'new' })).status, 400);
});

test('static files served; path traversal gives 404', async () => {
  const idx = await call('GET', '/');
  assert.equal(idx.status, 200);
  assert.match(idx.headers['content-type'], /text\/html/);
  assert.match(idx.headers['content-security-policy'], /default-src 'self'/);
  for (const p of [
    '/../lib/store.mjs',
    '/%2e%2e/lib/store.mjs',
    '/..%2flib%2fstore.mjs',
    '/%2e%2e%2f%2e%2e%2fetc%2fpasswd',
    '/../../config/projects/demo.json',
    '/nope.js',
  ]) {
    const r = await call('GET', p);
    assert.equal(r.status, 404, p);
    assert.doesNotMatch(r.text, /export function/);
  }
});

test('non-loopback Host header rejected', async () => {
  const r = await call('GET', '/api/projects', undefined, { host: 'evil.example:4317' });
  assert.equal(r.status, 403);
});

test('PUT config: known fields saved, unknown fields rejected', async () => {
  let r = await call('PUT', '/api/projects/demo', {
    keywords: ['sticky bar', ' sticky bar ', 'promo bar'],
    replyStyle: { maxChars: 300 },
  });
  assert.equal(r.status, 200);
  const kws = [
    { phrase: 'sticky bar', enabled: true, origin: 'manual' },
    { phrase: 'promo bar', enabled: true, origin: 'manual' },
  ];
  assert.deepEqual(r.json.keywords, kws);
  assert.equal(r.json.replyStyle.maxChars, 300);
  assert.equal(r.json.replyStyle.tone, 'helpful');
  r = await call('PUT', '/api/projects/demo', { keywords: ['x'], evil: true });
  assert.equal(r.status, 400);
  assert.match(r.json.error, /unknown config field: evil/);
  r = await call('PUT', '/api/projects/demo', { replyStyle: { bypassRules: true } });
  assert.equal(r.status, 400);
  r = await call('PUT', '/api/projects/demo', { slug: 'other' });
  assert.equal(r.status, 400);
  const saved = JSON.parse(readFileSync(join(root, 'config', 'projects', 'demo.json'), 'utf8'));
  assert.equal(saved.evil, undefined);
  assert.deepEqual(saved.keywords, kws);
});

test('body over 256 KB rejected', async () => {
  const r = await call('PUT', '/api/projects/demo', { description: 'x'.repeat(300 * 1024) });
  assert.equal(r.status, 413);
});

test('fetch job runs CLI, one at a time, log tail via /api/jobs/:id', async () => {
  const r = await call('POST', '/api/projects/demo/fetch', {});
  assert.equal(r.status, 202);
  assert.equal(r.json.status, 'running');
  const busy = await call('POST', '/api/projects/demo/score', {});
  assert.equal(busy.status, 409);
  let job;
  for (let i = 0; i < 100; i++) {
    job = (await call('GET', `/api/jobs/${r.json.id}`)).json;
    if (job.status !== 'running') break;
    await new Promise((res) => setTimeout(res, 50));
  }
  assert.equal(job.status, 'done');
  assert.match(job.log, /ran fetch demo/);
  assert.match(job.log, /warn line/);
  assert.equal((await call('GET', '/api/jobs/00000000-0000-0000-0000-000000000000')).status, 404);
  assert.equal((await call('GET', '/api/jobs/../x')).status, 404);
});

test('CSRF: every non-GET needs application/json and a loopback Origin (when sent)', async () => {
  // form-style POST without a body used to start a job
  let r = await call('POST', '/api/projects/demo/fetch', undefined, {
    'content-type': 'application/x-www-form-urlencoded',
  });
  assert.equal(r.status, 415);
  r = await call('POST', '/api/projects/demo/score');
  assert.equal(r.status, 415);
  r = await call('POST', '/api/projects/demo/posts/t3_bbb/draft', {}, { origin: 'https://evil.example' });
  assert.equal(r.status, 403);
  r = await call('PATCH', '/api/projects/demo/posts/t3_bbb', { notes: 'x' }, { origin: 'null' });
  assert.equal(r.status, 403);
  r = await call('PATCH', '/api/projects/demo/posts/t3_bbb', { notes: 'x' }, { origin: 'http://127.0.0.1:1' });
  assert.equal(r.status, 403, 'other local port');
  r = await call(
    'PATCH',
    '/api/projects/demo/posts/t3_bbb',
    { notes: 'same-origin' },
    { origin: `http://127.0.0.1:${port}` },
  );
  assert.equal(r.status, 200);
  r = await call(
    'PATCH',
    '/api/projects/demo/posts/t3_bbb',
    { notes: 'localhost' },
    { origin: `http://localhost:${port}` },
  );
  assert.equal(r.status, 200);
});

test('POST /posts adds a manual post; PATCH body replaces the snippet', async () => {
  let r = await call('POST', '/api/projects/demo/posts', {
    url: 'https://www.reddit.com/r/shopify/comments/new1/need_announcement_bar/',
    text: 'Full text here',
  });
  assert.equal(r.status, 201);
  assert.equal(r.json.id, 't3_new1');
  assert.equal(r.json.source, 'manual');
  assert.equal(r.json.body, 'Full text here');
  assert.equal(r.json.bodyEdited, true);
  assert.ok(Array.isArray(r.json.matchedKeywords)); // config keywords were changed by the PUT test
  r = await call('POST', '/api/projects/demo/posts', { url: 'https://www.reddit.com/r/shopify/comments/new1/x/' });
  assert.equal(r.status, 200, 'existing post');
  assert.equal(r.json.body, 'Full text here');
  assert.equal(
    (await call('POST', '/api/projects/demo/posts', { url: 'https://evil.example/r/a/comments/b/' })).status,
    400,
  );
  assert.equal(
    (await call('POST', '/api/projects/demo/posts', { url: 'https://www.reddit.com/r/a/comments/b/', evil: 1 })).status,
    400,
  );
  assert.equal((await call('POST', '/api/projects/demo/posts', { url: 5 })).status, 400);

  r = await call('PATCH', '/api/projects/demo/posts/t3_ccc', { body: 'Pasted full thread text' });
  assert.equal(r.status, 200);
  assert.equal(r.json.body, 'Pasted full thread text');
  assert.equal(r.json.bodyEdited, true);
  assert.equal((await call('PATCH', '/api/projects/demo/posts/t3_ccc', { body: 5 })).status, 400);
});

test('regenerate: draftBusy is claimed before loading lib/ai (no double claude call)', async () => {
  let calls = 0;
  const s2 = await app.startServer({
    port: 0,
    binPath: join(root, 'fake-leads.mjs'),
    loadAi: async () => {
      await new Promise((r) => setTimeout(r, 30));
      return {
        draftReply: async () => {
          calls++;
          await new Promise((r) => setTimeout(r, 50));
          return { text: 'ok' };
        },
      };
    },
  });
  const p2 = s2.address().port;
  const post2 = (path) =>
    new Promise((resolve, reject) => {
      const req = request(
        {
          host: '127.0.0.1',
          port: p2,
          method: 'POST',
          path,
          headers: { 'content-type': 'application/json', 'content-length': 2 },
        },
        (res) => {
          res.resume();
          res.on('end', () => resolve(res.statusCode));
        },
      );
      req.on('error', reject);
      req.end('{}');
    });
  try {
    const codes = await Promise.all([
      post2('/api/projects/demo/posts/t3_aaa/draft'),
      post2('/api/projects/demo/posts/t3_bbb/draft'),
    ]);
    assert.deepEqual(codes.sort(), [200, 409]);
    assert.equal(calls, 1);
  } finally {
    s2.closeAllConnections?.();
    await new Promise((r) => s2.close(r));
  }
});

test('Keywords page API: object keywords, intentQueries, suggestions, preview + Reddit links, suggest job', async () => {
  let r = await call('PUT', '/api/projects/demo', {
    keywords: [{ phrase: 'post', enabled: true, origin: 'seed' }, { phrase: 'off one', enabled: false }, 'body'],
    negativeKeywords: ['hiring'],
    intentQueries: [' need an announcement bar ', 'need an announcement bar'],
  });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.deepEqual(r.json.keywords[2], { phrase: 'body', enabled: true, origin: 'manual' });
  assert.deepEqual(r.json.intentQueries, ['need an announcement bar']);
  for (const bad of [
    { keywords: [{ phrase: 'x', origin: 'alien' }] },
    { keywords: [{ phrase: 1 }] },
    { keywords: [{ phrase: 'x', extra: 1 }] },
  ])
    assert.equal((await call('PUT', '/api/projects/demo', bad)).status, 400, JSON.stringify(bad));

  r = await call('POST', '/api/projects/demo/keywords/preview', {
    keywords: [{ phrase: 'post', enabled: true }],
    negativeKeywords: [],
  });
  assert.equal(r.status, 200);
  assert.ok(r.json.count >= 2, 'saved Lead titles contain "post" (rejected ones excluded)');
  assert.equal(r.json.leads.length, Math.min(3, r.json.count));
  assert.match(r.json.links.post, /^https:\/\/www\.reddit\.com\/search\/\?q=/);
  assert.match(decodeURIComponent(r.json.links.post), /"post" \(subreddit:shopify OR subreddit:ecommerce\)/);
  r = await call('POST', '/api/projects/demo/keywords/preview', { keywords: [{ phrase: 'post', enabled: false }] });
  assert.equal(r.json.count, 0);
  assert.equal((await call('POST', '/api/projects/demo/keywords/preview', { keywords: 'x' })).status, 400);

  r = await call('GET', '/api/projects/demo/keywords/suggestions');
  assert.equal(r.status, 200);
  assert.ok(Array.isArray(r.json.local));
  assert.equal(r.json.claude, null);
  r = await call('PUT', '/api/projects/demo', {
    keywordSuggestions: { keywords: [{ phrase: 'sticky' }], intentQueries: [{ query: 'q1' }] },
  });
  assert.equal(r.status, 200);
  assert.deepEqual(r.json.keywordSuggestions, {
    keywords: [{ phrase: 'sticky', enabled: true, origin: 'suggested' }],
    intentQueries: [{ query: 'q1', origin: 'suggested' }],
  });
  r = await call('PUT', '/api/projects/demo', { keywordSuggestions: null });
  assert.equal(r.json.keywordSuggestions, null);

  const job = await call('POST', '/api/projects/demo/suggest', {});
  assert.equal(job.status, 202);
  assert.equal(job.json.step, 'suggest');
  let j;
  for (let i = 0; i < 100; i++) {
    j = (await call('GET', `/api/jobs/${job.json.id}`)).json;
    if (j.status !== 'running') break;
    await new Promise((res) => setTimeout(res, 50));
  }
  assert.match(j.log, /ran suggest demo/);
});
