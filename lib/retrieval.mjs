// Retrieval: read each found thread's full post and top comments from www.reddit.com with
// the user's session cookie (REDDIT_SESSION, read from the environment only and never logged).
// Strictly read-only GETs. Any sign of a refusal (401, 403, a challenge/HTML page, a redirect
// to login, a 429) stops Retrieval for the Run with no workaround; unfetched Leads stay
// pending and are retried in the next Run. Reddit text is untrusted data, only mapped here.
import * as store from './store.mjs';
import { USER_AGENT, RedditBlockedError, SUB_RE } from './reddit.mjs';

export const MIN_INTERVAL_MS = 3000;
export const COOL_EVERY = 10;
export const MAX_COMMENTS = 20;
const WWW = 'https://www.reddit.com';
const ID_RE = /^[a-z0-9]{1,12}$/i;

export const threadUrl = (sub, id) => `${WWW}/r/${sub}/comments/${id}/.json?limit=50&depth=2&sort=top`;

// Paced cookie client. get(sub, id) -> parsed JSON; throws RedditBlockedError on refusal.
export function createRetriever({ fetch: fetchImpl = globalThis.fetch, clock, session, cool }) {
  let lastAt = -Infinity;
  let waitUntil = 0; // from x-ratelimit-reset when remaining runs out
  let n = 0;
  const headers = {
    'User-Agent': USER_AGENT,
    Accept: 'application/json',
    Cookie: `reddit_session=${session}`,
  };
  async function get(sub, id) {
    if (!SUB_RE.test(sub) || !ID_RE.test(id)) throw new Error(`invalid thread r/${sub} ${id}`);
    return getUrl(threadUrl(sub, id), `r/${sub}/comments/${id}`);
  }
  // Any www.reddit.com JSON URL, same pacing and block detection. `where` labels errors.
  async function getUrl(url, where) {
    if (n > 0 && n % COOL_EVERY === 0 && cool) await cool();
    const wait = Math.max(lastAt + MIN_INTERVAL_MS - clock.now(), waitUntil - clock.now(), 0);
    if (wait > 0) await clock.sleep(wait);
    lastAt = clock.now();
    n++;
    let res;
    try {
      res = await fetchImpl(url, { method: 'GET', headers, redirect: 'manual' });
    } catch (e) {
      throw new Error(`request failed for ${where}: ${e.message}`, { cause: e });
    }
    const h = (k) => res.headers?.get?.(k) ?? null;
    const remaining = Number(h('x-ratelimit-remaining'));
    const reset = Number(h('x-ratelimit-reset'));
    if (h('x-ratelimit-remaining') != null && Number.isFinite(remaining) && remaining < 1 && Number.isFinite(reset))
      waitUntil = clock.now() + (reset + 1) * 1000;
    const ct = h('content-type') || '';
    if (res.status === 401 || res.status === 403)
      throw new RedditBlockedError(`Reddit refused ${where} (HTTP ${res.status}): session expired or blocked`, {
        status: res.status,
      });
    if (res.status === 429)
      throw new RedditBlockedError(`Reddit rate-limited ${where} (HTTP 429)`, { status: 429, kind: 'rate-limited' });
    if (res.status >= 300 && res.status < 400) {
      const loc = h('location') || '';
      if (/login|account|register/i.test(loc) || !loc)
        throw new RedditBlockedError(`Reddit redirected ${where} to a login page`, { status: res.status });
      throw Object.assign(new Error(`Reddit redirected ${where} (HTTP ${res.status})`), { status: res.status });
    }
    if (!res.ok) throw Object.assign(new Error(`reddit HTTP ${res.status} for ${where}`), { status: res.status });
    if (ct && !/json/i.test(ct))
      throw new RedditBlockedError(`Reddit answered ${where} with ${ct.split(';')[0]} (a challenge or block page)`, {
        status: res.status,
      });
    try {
      return await res.json();
    } catch {
      throw new RedditBlockedError(`Reddit answered ${where} with something that is not JSON (a challenge page)`, {
        status: res.status,
      });
    }
  }
  return { get, getUrl };
}

// Thread .json ([post listing, comment listing]) -> {post, comments}. null when not a thread.
export function parseThread(json) {
  const d = Array.isArray(json) ? json[0]?.data?.children?.find((c) => c?.kind === 't3')?.data : null;
  if (!d) return null;
  const flat = [];
  const walk = (children, depth) => {
    for (const c of children || []) {
      if (c?.kind !== 't1' || !c.data) continue;
      const x = c.data;
      flat.push({
        id: x.name || `t1_${x.id}`,
        author: x.author ?? '',
        score: Number(x.score) || 0,
        body: x.body ?? '',
        createdUtc: Math.floor(Number(x.created_utc) || 0),
        depth,
      });
      if (depth < 1 && x.replies?.data?.children) walk(x.replies.data.children, depth + 1);
    }
  };
  walk(json[1]?.data?.children, 0);
  const comments = flat.sort((a, b) => b.score - a.score).slice(0, MAX_COMMENTS);
  return {
    post: {
      body: d.selftext ?? '',
      author: d.author ?? '',
      createdUtc: Math.floor(Number(d.created_utc) || 0),
      redditScore: Number(d.score) || 0,
      numComments: Number(d.num_comments) || 0,
      removed:
        Boolean(d.removed_by_category) ||
        d.selftext === '[removed]' ||
        d.selftext === '[deleted]' ||
        d.author === '[deleted]',
      stickied: Boolean(d.stickied),
    },
    comments,
  };
}

// Writes a retrieved thread into one Lead. User/AI fields (status, notes, draft, intent) are
// untouched, and a body the user pasted (bodyEdited) is kept.
function applyThread(slug, id, { post, comments }, at) {
  store.updatePosts(slug, (s) => {
    const cur = s.posts[id];
    if (!cur) return;
    for (const [k, v] of Object.entries(post)) {
      if (k === 'body' && cur.bodyEdited) continue;
      cur[k] = v;
    }
    cur.comments = comments;
    cur.retrieval = { status: 'full', at };
  });
}

function markBlocked(slug, id, error, at) {
  store.updatePosts(slug, (s) => {
    if (s.posts[id]) s.posts[id].retrieval = { status: 'blocked', at, error };
  });
}

// Retrieves every Lead not yet fully retrieved (no cap).
// -> {retrieved, blocked: string|null, configured, errors[]}
export async function retrievePending(
  slug,
  { fetch, clock, session = process.env.REDDIT_SESSION, cool, log = () => {}, doneIds = [], onDone } = {},
) {
  if (!session) {
    log('Retrieval not configured (REDDIT_SESSION not set); Leads stay snippet-only.');
    return { retrieved: 0, blocked: null, configured: false, errors: [] };
  }
  const done = new Set(doneIds);
  const todo = store.queryPosts(slug, { sort: 'new' }).filter((p) => p.retrieval?.status !== 'full' && !done.has(p.id));
  const errors = [];
  if (!todo.length) return { retrieved: 0, blocked: null, configured: true, errors };
  log(`Retrieving ${todo.length} thread(s) from Reddit (>= ${MIN_INTERVAL_MS / 1000}s apart) ...`);
  const client = createRetriever({ fetch, clock, session, cool });
  let retrieved = 0;
  for (const p of todo) {
    const id = String(p.id).replace(/^t3_/, '');
    const at = () => new Date(clock.now()).toISOString();
    try {
      const t = parseThread(await client.get(p.subreddit, id));
      if (!t) throw new Error(`r/${p.subreddit}/comments/${id} is not a thread`);
      applyThread(slug, p.id, t, at());
      retrieved++;
      if (onDone) onDone(p.id);
    } catch (e) {
      if (e.blocked) {
        markBlocked(slug, p.id, e.message, at());
        log(`Retrieval stopped: ${e.message}`);
        return { retrieved, blocked: e.message, configured: true, errors };
      }
      errors.push(`retrieval ${p.id}: ${e.message}`);
    }
  }
  log(`Retrieved ${retrieved}/${todo.length}.`);
  return { retrieved, blocked: null, configured: true, errors };
}

// Retrieval without a store (remote fetch with --no-store): retrieves each post in the list
// that is not fully retrieved and returns new post objects. Same pacing and stop-on-block.
// -> {posts, retrieved, blocked: string|null, configured, errors[]}
export async function retrieveList(
  posts,
  { fetch, clock, session = process.env.REDDIT_SESSION, cool, log = () => {} } = {},
) {
  const out = posts.map((p) => ({ ...p }));
  if (!session) {
    log('Retrieval not configured (REDDIT_SESSION not set); Leads stay snippet-only.');
    return { posts: out, retrieved: 0, blocked: null, configured: false, errors: [] };
  }
  const todo = out.filter((p) => p.retrieval?.status !== 'full');
  const errors = [];
  if (todo.length) log(`Retrieving ${todo.length} thread(s) from Reddit (>= ${MIN_INTERVAL_MS / 1000}s apart) ...`);
  const client = createRetriever({ fetch, clock, session, cool });
  let retrieved = 0;
  for (const p of todo) {
    const id = String(p.id).replace(/^t3_/, '');
    const at = new Date(clock.now()).toISOString();
    try {
      const t = parseThread(await client.get(p.subreddit, id));
      if (!t) throw new Error(`r/${p.subreddit}/comments/${id} is not a thread`);
      Object.assign(p, t.post, { comments: t.comments, retrieval: { status: 'full', at } });
      retrieved++;
    } catch (e) {
      if (e.blocked) {
        p.retrieval = { status: 'blocked', at, error: e.message };
        log(`Retrieval stopped: ${e.message}`);
        return { posts: out, retrieved, blocked: e.message, configured: true, errors };
      }
      errors.push(`retrieval ${p.id}: ${e.message}`);
    }
  }
  if (todo.length) log(`Retrieved ${retrieved}/${todo.length}.`);
  return { posts: out, retrieved, blocked: null, configured: true, errors };
}

// Run step: progress (done ids) in its state slot; a block is recorded, never fatal.
export async function retrievalStep(ctx, st) {
  st.doneIds ||= [];
  const r = await retrievePending(ctx.slug, {
    fetch: ctx.fetch,
    clock: ctx.clock,
    cool: ctx.aiOpts?.cool,
    log: ctx.log,
    doneIds: st.doneIds,
    onDone: (id) => {
      st.doneIds.push(id);
      ctx.save();
    },
  });
  ctx.errors.push(...r.errors);
  if (r.blocked) ctx.errors.push(`retrieval blocked: ${r.blocked}`);
  // Activity notes (not errors): why Retrieval did nothing or stopped.
  if (!r.configured) return { retrieved: 0, retrievalNote: 'Retrieval not configured' };
  if (r.blocked) return { retrieved: r.retrieved, retrievalNote: `Retrieval blocked: ${r.blocked}` };
  return { retrieved: r.retrieved };
}
