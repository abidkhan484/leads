import { monitoredSubreddits } from './communities.mjs';
// Read-only Reddit client. GET requests only (plus the OAuth token exchange when app
// credentials are configured). Never posts, comments, votes or messages.
// Reddit content is untrusted data: we only map and filter it here.

export const USER_AGENT = 'reddit-leads/0.1 (personal research tool)';
const WWW = 'https://www.reddit.com';
const OAUTH = 'https://oauth.reddit.com';
const TOKEN_URL = 'https://www.reddit.com/api/v1/access_token';

const realSleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Thrown when Reddit refuses this network (HTTP 403, an HTML block/challenge page instead of
// JSON) or keeps rate-limiting after the backoff retries. Callers must STOP the whole run:
// no further URLs, no retries, nothing rotated or disguised.
export class RedditBlockedError extends Error {
  constructor(message, { status = null, kind = 'blocked' } = {}) {
    super(message);
    this.name = 'RedditBlockedError';
    this.blocked = true;
    this.status = status;
    this.kind = kind; // 'blocked' | 'rate-limited'
  }
}

// A 403 with a JSON reason like this is about one subreddit, not about our network.
const SUBREDDIT_403_REASONS = new Set(['private', 'quarantined', 'gold_only', 'banned']);
const isHtmlish = (ct) => Boolean(ct) && !/json/i.test(ct);

// ---------------------------------------------------------------------------
// HTTP client with rate limiting, x-ratelimit-* handling and 429 backoff.
// ---------------------------------------------------------------------------
export function createClient({
  fetch: fetchImpl = globalThis.fetch,
  sleep = realSleep,
  now = () => Date.now(),
  clientId = process.env.REDDIT_CLIENT_ID,
  clientSecret = process.env.REDDIT_CLIENT_SECRET,
  minIntervalMs,
  maxRetries = 3,
  log = () => {},
} = {}) {
  const oauth = Boolean(clientId && clientSecret);
  const interval = minIntervalMs ?? (oauth ? 1000 : 2000);
  let lastAt = 0;
  let blockedUntil = 0; // from x-ratelimit-reset when remaining hits 0
  let token = null; // { value, expiresAt }

  async function pace() {
    const wait = Math.max(lastAt + interval - now(), blockedUntil - now(), 0);
    if (wait > 0) await sleep(wait);
    lastAt = now();
  }

  function noteRateHeaders(res) {
    const remaining = Number(res.headers?.get?.('x-ratelimit-remaining'));
    const reset = Number(res.headers?.get?.('x-ratelimit-reset'));
    if (Number.isFinite(remaining) && remaining < 1 && Number.isFinite(reset)) {
      blockedUntil = now() + (reset + 1) * 1000;
      log(`[reddit] rate limit exhausted, waiting ${reset + 1}s`);
    }
  }

  async function getToken() {
    if (token && token.expiresAt > now() + 60_000) return token.value;
    await pace();
    // The only non-GET request in this module: app-only OAuth token exchange.
    const res = await fetchImpl(TOKEN_URL, {
      method: 'POST',
      headers: {
        'User-Agent': USER_AGENT,
        Authorization: 'Basic ' + Buffer.from(`${clientId}:${clientSecret}`).toString('base64'),
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: 'grant_type=client_credentials',
    });
    if (!res.ok) throw new Error(`reddit oauth token request failed: HTTP ${res.status}`);
    const j = await res.json();
    if (!j.access_token) throw new Error('reddit oauth: no access_token in response');
    token = { value: j.access_token, expiresAt: now() + (Number(j.expires_in) || 3600) * 1000 };
    return token.value;
  }

  // path like "/r/shopify/new.json?limit=100" -> parsed JSON
  async function get(path) {
    if (!path.startsWith('/')) throw new Error(`reddit path must start with /: ${path}`);
    let attempt = 0;
    for (;;) {
      const headers = { 'User-Agent': USER_AGENT, Accept: 'application/json' };
      let url = WWW + path;
      if (oauth) {
        headers.Authorization = `Bearer ${await getToken()}`;
        url = OAUTH + path.replace(/\.json(?=\?|$)/, '');
      }
      await pace();
      let res;
      try {
        res = await fetchImpl(url, { method: 'GET', headers, redirect: 'follow' });
      } catch (e) {
        if (attempt++ >= maxRetries) throw new Error(`reddit request failed: ${e.message}`, { cause: e });
        await sleep(2000 * 2 ** attempt);
        continue;
      }
      noteRateHeaders(res);
      if (res.status === 429 || res.status >= 500) {
        if (attempt++ >= maxRetries) {
          const msg = `reddit HTTP ${res.status} for ${path} (gave up after ${maxRetries} retries)`;
          if (res.status === 429)
            throw new RedditBlockedError(`${msg}: Reddit keeps rate-limiting this network`, {
              status: 429,
              kind: 'rate-limited',
            });
          throw new Error(msg);
        }
        const ra = Number(res.headers?.get?.('retry-after'));
        const wait = Number.isFinite(ra) && ra > 0 ? ra * 1000 : 5000 * 2 ** (attempt - 1);
        log(`[reddit] HTTP ${res.status}, backing off ${Math.round(wait / 1000)}s`);
        await sleep(wait);
        continue;
      }
      if (res.status === 401 && oauth && attempt++ < 1) {
        token = null;
        continue;
      }
      const ct = res.headers?.get?.('content-type') || '';
      if (res.status === 403) {
        // A private/quarantined subreddit answers 403 with a small JSON reason; anything else
        // (Reddit's HTML "blocked by network security" page, an empty 403) means this network
        // is refused. Never retried.
        let reason = null;
        if (!isHtmlish(ct)) {
          try {
            reason = (await res.json())?.reason ?? null;
          } catch {
            /* not JSON */
          }
        }
        if (SUBREDDIT_403_REASONS.has(reason)) {
          throw Object.assign(new Error(`reddit HTTP 403 for ${path} (${reason} subreddit)`), { status: 403 });
        }
        throw new RedditBlockedError(`Reddit refused the request (HTTP 403) for ${path}: this network is blocked`, {
          status: 403,
        });
      }
      if (!res.ok) {
        const err = new Error(`reddit HTTP ${res.status} for ${path}`);
        err.status = res.status;
        throw err;
      }
      // A 200 that is not JSON is a block/login/challenge page, not data.
      if (isHtmlish(ct)) {
        throw new RedditBlockedError(
          `Reddit answered ${path} with ${ct.split(';')[0]} instead of JSON (a block or challenge page)`,
          { status: res.status },
        );
      }
      try {
        return await res.json();
      } catch {
        throw new RedditBlockedError(
          `Reddit answered ${path} with something that is not JSON (a block or challenge page)`,
          { status: res.status },
        );
      }
    }
  }

  return { get, oauth };
}

let defaultClient = null;
export function getDefaultClient() {
  return (defaultClient ||= createClient({ log: (m) => console.error(m) }));
}
export function setDefaultClient(c) {
  defaultClient = c;
}

// ---------------------------------------------------------------------------
// Mapping + prefilter
// ---------------------------------------------------------------------------
export function mapPost(d, source, fetchedAt = new Date().toISOString()) {
  return {
    id: d.name || `t3_${d.id}`,
    subreddit: d.subreddit,
    title: d.title ?? '',
    body: d.selftext ?? '',
    author: d.author ?? '',
    url: d.permalink ? `https://www.reddit.com${d.permalink}` : d.url,
    createdUtc: Math.floor(Number(d.created_utc) || 0),
    numComments: d.num_comments ?? 0,
    redditScore: d.score ?? 0,
    matchedKeywords: [],
    source,
    fetchedAt,
    // transient fields used by the prefilter; stripped before storing
    _stickied: Boolean(d.stickied),
    _removed:
      Boolean(d.removed_by_category) ||
      d.selftext === '[removed]' ||
      d.selftext === '[deleted]' ||
      d.author === '[deleted]' ||
      d.title === '[deleted by user]',
  };
}

export function mapListing(json, source, fetchedAt) {
  const children = json?.data?.children || [];
  return children.filter((c) => c?.kind === 't3' && c.data).map((c) => mapPost(c.data, source, fetchedAt));
}

// Lower-case, punctuation -> space, collapsed: "[For Hire] app's" -> "for hire app s".
// Letters/digits of any script count as word characters, plus $ % + # (prices, "c++", "c#").
export const normText = (s) =>
  String(s ?? '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}$%+#]+/gu, ' ')
    .trim();

// Whole-word phrase match: "app" does not match "apple", "hiring" does not match "rehiring".
const hasPhrase = (paddedText, phrase) => Boolean(phrase) && paddedText.includes(` ${phrase} `);

// Keywords may be strings or {phrase, enabled}; disabled ones never match.
const phraseOf = (k) => String((k && typeof k === 'object' ? (k.enabled === false ? '' : k.phrase) : k) ?? '').trim();

// A keyword matches if the whole phrase appears, or (multi-word) every word of it appears as a whole word.
// Returns the matched phrases (strings).
export function matchKeywords(text, keywords) {
  const t = ` ${normText(text)} `;
  const words = new Set(t.split(' ').filter(Boolean));
  const out = [];
  for (const kw of (keywords || []).map(phraseOf)) {
    const k = normText(kw);
    if (!k) continue;
    if (hasPhrase(t, k)) {
      out.push(kw);
      continue;
    }
    const kt = k.split(' ');
    if (kt.length > 1 && kt.every((w) => words.has(w))) out.push(kw);
  }
  return out;
}

// Negative keywords: whole-word phrase match only (no all-words fallback).
export function hasNegative(text, negativeKeywords) {
  const t = ` ${normText(text)} `;
  return (negativeKeywords || []).some((n) => hasPhrase(t, normText(n)));
}

// Returns storable posts (transient fields stripped) that pass the SPEC prefilter.
// Posts with an unknown date (createdUtc null/0, e.g. web-search results) skip the age
// check instead of being dropped. `_queryKeywords` (web search) are the keywords of the
// query that found the post; they count as matches when the short snippet itself
// doesn't contain a keyword.
export function prefilter(posts, cfg, nowSec = Date.now() / 1000) {
  const maxAge = (Number(cfg.maxAgeDays) || 7) * 86400;
  const out = [];
  for (const p of posts) {
    if (p._stickied || p._removed) continue;
    if (p.createdUtc && nowSec - p.createdUtc > maxAge) continue;
    const text = `${p.title ?? ''}\n${p.body ?? ''}`;
    if (hasNegative(text, cfg.negativeKeywords)) continue;
    let matched = matchKeywords(text, cfg.keywords);
    if (!matched.length && p._queryKeywords?.length) matched = p._queryKeywords;
    if (!matched.length) continue;
    const { _stickied, _removed, _queryKeywords, ...clean } = p;
    out.push({ ...clean, matchedKeywords: matched });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Fetch plan for a project
// ---------------------------------------------------------------------------
const cleanSub = (s) =>
  String(s)
    .trim()
    .replace(/^\/?r\//i, '')
    .replace(/\/+$/, '');
const timeWindow = (days) => (days <= 1 ? 'day' : days <= 7 ? 'week' : days <= 31 ? 'month' : 'year');

// Group keywords into OR-queries no longer than ~400 chars.
export function orQueries(keywords, maxLen = 400) {
  const out = [];
  let cur = [];
  for (const kw of keywords) {
    const term = `"${String(kw).replace(/"/g, '')}"`;
    const next = [...cur, term].join(' OR ');
    if (cur.length && next.length > maxLen) {
      out.push(cur.join(' OR '));
      cur = [term];
    } else cur.push(term);
  }
  if (cur.length) out.push(cur.join(' OR '));
  return out;
}

export async function fetchForProject(cfg, { client = getDefaultClient(), log = () => {}, nowSec } = {}) {
  const subs = monitoredSubreddits(cfg).map(cleanSub).filter(Boolean);
  const keywords = (cfg.keywords || []).map(phraseOf).filter(Boolean);
  if (!keywords.length) throw new Error(`project ${cfg.slug} has no keywords; run "analyze" or edit the config`);
  const t = timeWindow(Number(cfg.maxAgeDays) || 7);
  const fetchedAt = new Date().toISOString();
  const raw = [];
  const errors = [];
  let requests = 0;

  async function pull(path, source, label) {
    requests++;
    try {
      const j = await client.get(path);
      const posts = mapListing(j, source, fetchedAt);
      log(`  ${label}: ${posts.length} posts`);
      raw.push(...posts);
    } catch (e) {
      if (e.blocked) {
        // Stop the whole run: no further URLs, no retries.
        log(`  ${label}: STOPPED ${e.message}`);
        throw new RedditBlockedError(
          `${e.message}. Stopped after ${requests} request(s); no further requests were made.`,
          { status: e.status, kind: e.kind },
        );
      }
      errors.push(`${label}: ${e.message}`);
      log(`  ${label}: ERROR ${e.message}`);
    }
  }

  for (const sub of subs) {
    await pull(`/r/${encodeURIComponent(sub)}/new.json?limit=100&raw_json=1`, 'subreddit-new', `r/${sub} new`);
    for (const q of orQueries(keywords)) {
      await pull(
        `/r/${encodeURIComponent(sub)}/search.json?q=${encodeURIComponent(q)}&restrict_sr=1&sort=new&t=${t}&limit=100&raw_json=1`,
        'search',
        `r/${sub} search`,
      );
    }
  }
  for (const kw of keywords) {
    await pull(
      `/search.json?q=${encodeURIComponent(kw)}&sort=new&t=${t}&limit=100&raw_json=1`,
      'search',
      `search "${kw}"`,
    );
  }

  // Dedupe: a post seen in a subreddit's /new keeps source "subreddit-new".
  const byId = new Map();
  for (const p of raw) {
    const prev = byId.get(p.id);
    if (!prev || (prev.source !== 'subreddit-new' && p.source === 'subreddit-new')) byId.set(p.id, p);
  }
  const posts = prefilter([...byId.values()], cfg, nowSec);
  return { posts, seen: byId.size, requests, errors };
}

// ---------------------------------------------------------------------------
// Subreddit analysis
// ---------------------------------------------------------------------------
export function subredditStats(name, about, listing) {
  const a = about?.data || {};
  const posts = mapListing(listing, 'subreddit-new');
  const times = posts
    .map((p) => p.createdUtc)
    .filter(Boolean)
    .sort((x, y) => x - y);
  let postsPerDay = null;
  if (times.length >= 2) {
    const spanDays = (times.at(-1) - times[0]) / 86400;
    postsPerDay = spanDays > 0 ? +((times.length - 1) / spanDays).toFixed(1) : null;
  }
  const avgComments = posts.length
    ? +(posts.reduce((s, p) => s + (p.numComments || 0), 0) / posts.length).toFixed(1)
    : null;
  return {
    subreddit: a.display_name || name,
    subscribers: a.subscribers ?? null,
    activeUsers: a.active_user_count ?? a.accounts_active ?? null,
    over18: Boolean(a.over18),
    postsPerDay,
    avgComments,
    sampleSize: posts.length,
  };
}

export async function analyzeSubreddits(cfg, { client = getDefaultClient(), log = () => {} } = {}) {
  const out = [];
  for (const sub of (cfg.subreddits || []).map(cleanSub).filter(Boolean)) {
    try {
      const about = await client.get(`/r/${encodeURIComponent(sub)}/about.json?raw_json=1`);
      const listing = await client.get(`/r/${encodeURIComponent(sub)}/new.json?limit=100&raw_json=1`);
      out.push(subredditStats(sub, about, listing));
      log(`  r/${sub}: ok`);
    } catch (e) {
      if (e.blocked) throw e; // stop: this network is refused
      out.push({ subreddit: sub, error: e.message });
      log(`  r/${sub}: ERROR ${e.message}`);
    }
  }
  return { analyzedAt: new Date().toISOString(), subreddits: out };
}

// ---------------------------------------------------------------------------
// Reachability probe: exactly ONE anonymous GET, no retries, no redirects followed.
// ---------------------------------------------------------------------------
export const SUB_RE = /^[A-Za-z0-9_]{2,21}$/;

export async function probe({ sub = 'shopify', fetch: fetchImpl = globalThis.fetch, timeoutMs = 20_000 } = {}) {
  sub = String(sub)
    .trim()
    .replace(/^\/?r\//i, '');
  if (!SUB_RE.test(sub)) throw new Error(`invalid subreddit name: ${sub}`);
  const url = `${WWW}/r/${sub}/new.json?limit=2&raw_json=1`;
  const out = {
    url,
    status: null,
    rateLimit: { remaining: null, used: null, reset: null },
    posts: null,
    reachable: false,
    verdict: '',
    detail: '',
  };
  let res;
  try {
    res = await fetchImpl(url, {
      method: 'GET',
      headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' },
      redirect: 'manual', // one request only; a redirect is reported, never followed
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    out.verdict = "request failed: no answer from Reddit (check this machine's internet connection)";
    out.detail = e.message;
    return out;
  }
  out.status = res.status;
  for (const k of ['remaining', 'used', 'reset']) out.rateLimit[k] = res.headers?.get?.(`x-ratelimit-${k}`) ?? null;
  const ct = res.headers?.get?.('content-type') || '';
  if (res.status === 403) {
    out.verdict = "blocked (403) — this network can't be used";
  } else if (res.status === 429) {
    out.verdict = 'rate limited (429) — this network is being throttled; wait a few hours before probing again';
  } else if (res.status >= 300 && res.status < 400) {
    out.verdict = `blocked (redirected, HTTP ${res.status}) — this network can't be used`;
    out.detail = `Location: ${res.headers?.get?.('location') ?? '(none)'}`;
  } else if (!res.ok) {
    out.verdict = `unexpected HTTP ${res.status} — not usable right now`;
  } else if (isHtmlish(ct)) {
    out.verdict = "blocked (block/challenge page instead of JSON) — this network can't be used";
    out.detail = `content-type: ${ct}`;
  } else {
    let j = null;
    try {
      j = await res.json();
    } catch {
      /* not JSON */
    }
    if (j?.kind !== 'Listing' && !Array.isArray(j?.data?.children)) {
      out.verdict = "blocked (answer was not a Reddit listing) — this network can't be used";
    } else {
      out.posts = (j.data.children || []).length;
      out.reachable = true;
      out.verdict = 'Reddit reachable from this network';
    }
  }
  return out;
}
