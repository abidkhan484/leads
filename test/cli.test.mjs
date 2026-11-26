import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const ROOT = mkdtempSync(join(tmpdir(), 'leads-cli-test-'));
process.env.LEADS_ROOT = ROOT;
process.env.LEADS_TEMP_SOFT = '1000';
delete process.env.REDDIT_CLIENT_ID;
delete process.env.REDDIT_CLIENT_SECRET;
after(() => rmSync(ROOT, { recursive: true, force: true }));

const store = await import('../lib/store.mjs');
const ai = await import('../lib/ai.mjs');
const { main, htmlToText, mergeAnalysis } = await import('../bin/leads.mjs');

const nowSec = () => Math.floor(Date.now() / 1000);
const child = (id, title, over = {}) => ({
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
    ...over,
  },
});
const listing = (...c) => ({ data: { children: c } });

function makeIo() {
  const out = [],
    err = [];
  const client = {
    get: async (path) => {
      if (path.includes('/about.json'))
        return { data: { display_name: 'shopify', subscribers: 1000, active_user_count: 10, over18: false } };
      return listing(
        child('aaa', 'Best announcement bar app?'),
        child('bbb', 'Announcement bar app vs theme code'),
        child('ccc', 'unrelated'),
      );
    },
  };
  return { io: { log: (m) => out.push(m), err: (m) => err.push(m), client }, out, err };
}

const envelope = (result) => JSON.stringify({ type: 'result', is_error: false, result });

// Fake claude: answers by inspecting the prompt.
const defaultFake = async ({ input }) => {
  if (input.includes('PRODUCT_PAGE_TEXT')) {
    return envelope(
      JSON.stringify({
        description: 'Bars for Shopify.',
        keywords: ['announcement bar app', 'Existing KW'],
        subreddits: ['r/shopify'],
        competitors: ['Hextom'],
        negativeKeywords: ['hiring'],
      }),
    );
  }
  if (input.includes('buying intent')) {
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
        })),
      }),
    );
  }
  return envelope(JSON.stringify({ text: 'Try a lightweight bar app. Disclosure: I work on Demo.' }));
};
ai.setRunner(defaultFake);

test('htmlToText strips scripts/tags, keeps title + meta, caps length', () => {
  const t = htmlToText(
    '<html><head><title>Flexi &amp; Bar</title><meta name="description" content="Top bars"><script>evil()</script><style>x{}</style></head><body><p>Hello&nbsp;world</p><div>Second</div></body></html>',
  );
  assert.match(t, /^Flexi & Bar\nTop bars/);
  assert.match(t, /Hello world\nSecond/);
  assert.ok(!t.includes('evil'));
  assert.equal(htmlToText('<p>' + 'a'.repeat(20000) + '</p>').length, 15000);
});

test('mergeAnalysis keeps user entries and description, reports additions', () => {
  const { cfg, changes } = mergeAnalysis(
    { description: 'Mine', keywords: ['existing kw'], subreddits: [], competitors: [], negativeKeywords: [] },
    {
      description: 'Theirs',
      keywords: ['Existing KW', 'new kw'],
      subreddits: ['shopify'],
      competitors: [],
      negativeKeywords: [],
    },
  );
  assert.equal(cfg.description, 'Mine');
  assert.deepEqual(cfg.keywords, [
    { phrase: 'existing kw', enabled: true, origin: 'manual' },
    { phrase: 'new kw', enabled: true, origin: 'seed' },
  ]);
  assert.deepEqual(cfg.subreddits, ['shopify']);
  assert.ok(changes.some((c) => c.startsWith('keywords: + new kw')));
});

test('help and usage errors', async () => {
  const { io, out } = makeIo();
  assert.equal(await main(['help'], io), 0);
  assert.match(out[0], /Usage:/);
  await assert.rejects(main(['nope'], io), /unknown command/);
  await assert.rejects(main(['fetch'], io), /missing <slug>/);
  await assert.rejects(main(['fetch', 'ghost'], io), /no project config/);
});

test('init -> analyze merges brand analysis into config', async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    text: async () => '<title>Demo</title><p>We make announcement bars for Shopify stores.</p>',
  });
  try {
    store.saveProject({ ...store.defaultProject('pre', 'https://example.com'), keywords: ['existing kw'] });
    const { io, out } = makeIo();
    await main(['analyze', 'pre'], io);
    const pre = store.loadProject('pre');
    assert.deepEqual(pre.keywords, [
      { phrase: 'existing kw', enabled: true, origin: 'manual' },
      { phrase: 'announcement bar app', enabled: true, origin: 'seed' },
    ]);
    assert.ok(out.some((l) => /keywords: \+ announcement bar app/.test(l)));

    await main(['init', 'demo', 'https://www.example.com'], makeIo().io);
    const cfg = store.loadProject('demo');
    assert.equal(cfg.name, 'example.com');
    assert.equal(cfg.description, 'Bars for Shopify.');
    assert.deepEqual(cfg.subreddits, ['shopify']);
    await assert.rejects(main(['init', 'demo', 'https://example.com'], makeIo().io), /already exists/);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('daily: fetch -> score -> draft -> digest', async () => {
  const { io } = makeIo();
  await main(['daily', 'demo', '--source', 'reddit'], io);
  const posts = store.loadPosts('demo').posts;
  assert.deepEqual(Object.keys(posts).sort(), ['t3_aaa', 't3_bbb']);
  assert.equal(posts.t3_aaa.intent.score, 92);
  assert.match(posts.t3_aaa.draft.text, /Disclosure/);
  assert.equal(posts.t3_bbb.draft, null, 'below minScoreForDraft');
  const digests = readdirSync(join(store.dataDir('demo'), 'digests'));
  assert.equal(digests.length, 1);
  assert.match(digests[0], /^\d{4}-\d{2}-\d{2}\.md$/);
  const md = readFileSync(join(store.dataDir('demo'), 'digests', digests[0]), 'utf8');
  assert.ok(md.indexOf('[92]') < md.indexOf('[55]'), 'sorted by score');
  assert.match(md, /reason t3_aaa/);
  assert.match(md, /https:\/\/www\.reddit\.com\/r\/shopify\/comments\/aaa\/x\//);
  assert.match(md, /> Try a lightweight bar app/);

  // a second fetch must not clobber AI/user state
  store.updatePost('demo', 't3_aaa', { status: 'replied', notes: 'done' });
  await main(['fetch', 'demo', '--source', 'reddit'], io);
  const again = store.loadPosts('demo').posts.t3_aaa;
  assert.equal(again.status, 'replied');
  assert.equal(again.intent.score, 92);
});

test('score --limit and draft --min', async () => {
  store.upsertFetched('demo', [
    { id: 't3_new1', subreddit: 'shopify', title: 't', body: '', createdUtc: nowSec(), url: 'u' },
  ]);
  const { io } = makeIo();
  await main(['score', 'demo', '--limit', '0'], io);
  assert.equal(store.loadPosts('demo').posts.t3_new1.intent, null);
  await main(['score', 'demo'], io);
  assert.equal(store.loadPosts('demo').posts.t3_new1.intent.score, 55);
  await main(['draft', 'demo', '--min', '50', '--limit', '1'], io);
  const drafted = Object.values(store.loadPosts('demo').posts).filter((p) => p.draft).length;
  assert.equal(drafted, 2);
  await assert.rejects(main(['score', 'demo', '--limit', 'x'], io), /non-negative integer/);
});

test('fetch exits with an error when every Reddit request fails', async () => {
  const { io, err } = makeIo();
  io.client = {
    get: async () => {
      throw new Error('reddit HTTP 403 for /x');
    },
  };
  await assert.rejects(main(['fetch', 'demo', '--source', 'reddit'], io), /all \d+ Reddit requests failed/);
  assert.ok(err.some((l) => /hint: .*403/.test(l)) || process.env.REDDIT_CLIENT_ID);
});

test('subreddits writes data/<slug>/subreddits.json and prints a table', async () => {
  const { io, out } = makeIo();
  await main(['subreddits', 'demo'], io);
  const saved = JSON.parse(readFileSync(join(store.dataDir('demo'), 'subreddits.json'), 'utf8'));
  assert.equal(saved.subreddits[0].subscribers, 1000);
  assert.ok(out.some((l) => /r\/shopify\s+1,000/.test(l)));
  assert.ok(existsSync(join(ROOT, 'config', 'projects', 'demo.json')));
});

test('pickSource: every direct source by default; --source picks one', async () => {
  const { pickSource } = await import('../bin/leads.mjs');
  assert.equal(pickSource({}), 'direct');
  assert.equal(pickSource({ source: 'duckduckgo' }), 'duckduckgo');
  assert.equal(pickSource({ source: 'claude' }), 'claude');
  assert.equal(pickSource({ source: 'websearch' }), 'claude', 'old name');
  assert.equal(pickSource({ source: 'reddit' }), 'reddit');
  assert.throws(() => pickSource({ source: 'rss' }), /--source must be one of/);
});

test('fetch defaults to DuckDuckGo with no claude call and stores the Leads with their source', async () => {
  const urls = [];
  const html =
    '<div class="result"><a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fwww.reddit.com%2Fr%2Fshopify%2Fcomments%2Fdd1%2Fannouncement_bar_app%2F&amp;rut=x">Announcement bar app? : r/shopify</a>' +
    '<a class="result__snippet" href="#">Which <b>announcement bar app</b> is best?</a></div>';
  const { io } = makeIo();
  io.fetch = async (url) => {
    urls.push(String(url));
    return { status: 200, ok: true, text: async () => html };
  };
  let claudeCalls = 0;
  ai.setRunner(async () => {
    claudeCalls++;
    return envelope('[]');
  });
  try {
    await main(['fetch', 'demo', '--max-queries', '1'], io);
  } finally {
    ai.setRunner(defaultFake);
  }
  assert.equal(claudeCalls, 0);
  assert.equal(urls.length, 1);
  assert.ok(urls[0].startsWith('https://html.duckduckgo.com/html/?q=site%3Areddit.com'));
  const p = store.loadPosts('demo').posts.t3_dd1;
  assert.deepEqual(p.sources, ['duckduckgo']);
  assert.equal(p.title, 'Announcement bar app?');
  assert.equal(p.body, 'Which announcement bar app is best?');
});

test('fetch --source claude uses claude WebSearch only and stores websearch posts', async () => {
  const seen = [];
  ai.setRunner(async (req) => {
    seen.push(req);
    return envelope(
      JSON.stringify([
        {
          url: 'https://www.reddit.com/r/shopify/comments/ws1/need_announcement_bar_app/',
          title: 'Need an announcement bar app',
          snippet: 'Which announcement bar app is best?',
          query: 1,
        },
        { url: 'https://example.com/not-reddit', title: 'x', snippet: 'announcement bar app' },
      ]),
    );
  });
  try {
    const { io, out, err } = makeIo();
    await main(['fetch', 'demo', '--source', 'claude', '--bogus', 'x'], io);
    assert.ok(err.some((l) => /unknown option --bogus/.test(l)));
    assert.ok(seen.length >= 1);
    assert.equal(seen[0].args[seen[0].args.indexOf('--tools') + 1], 'WebSearch');
    const p = store.loadPosts('demo').posts.t3_ws1;
    assert.equal(p.source, 'websearch');
    assert.equal(p.createdUtc, null);
    assert.equal(p.body, 'Which announcement bar app is best?');
    assert.ok(out.some((l) => /\(claude, \d+s\)/.test(l)));
  } finally {
    ai.setRunner(defaultFake);
  }
});

test('import: single URL with --text, file of URLs with bad lines', async () => {
  const { writeFileSync } = await import('node:fs');
  const { io, out, err } = makeIo();
  await main(
    [
      'import',
      'demo',
      'https://www.reddit.com/r/shopify/comments/man1/best_bar/',
      '--text',
      'Full pasted post about an announcement bar app',
    ],
    io,
  );
  let p = store.loadPosts('demo').posts.t3_man1;
  assert.equal(p.source, 'manual');
  assert.equal(p.title, 'best bar');
  assert.equal(p.bodyEdited, true);
  assert.deepEqual(p.matchedKeywords, ['announcement bar app']);
  const file = join(ROOT, 'urls.txt');
  writeFileSync(
    file,
    '# my list\nhttps://www.reddit.com/r/shopify/comments/man2/x/\n\nhttps://evil.example/r/a/comments/b/\nwww.reddit.com/r/ecommerce/comments/man3/y/ some note\n',
  );
  await main(['import', 'demo', file], io);
  assert.ok(store.loadPosts('demo').posts.t3_man2);
  assert.equal(store.loadPosts('demo').posts.t3_man3.subreddit, 'ecommerce');
  assert.ok(err.some((l) => /1 line\(s\) skipped/.test(l)));
  assert.ok(out.some((l) => /Imported 2 thread\(s\): 2 new/.test(l)));
  await assert.rejects(main(['import', 'demo', file, '--text', 'x'], io), /exactly one URL/);
  await assert.rejects(main(['import', 'demo', 'https://example.com/x'], io), /no valid Reddit thread URLs/);
  // re-import keeps title, body
  await main(['import', 'demo', 'https://www.reddit.com/r/shopify/comments/man1/other_slug/'], io);
  p = store.loadPosts('demo').posts.t3_man1;
  assert.equal(p.title, 'best bar');
  assert.match(p.body, /Full pasted post/);
});

test('localDate uses the local calendar date', async () => {
  const { localDate } = await import('../bin/leads.mjs');
  assert.equal(localDate(new Date(2026, 0, 2, 23, 59)), '2026-01-02');
});
