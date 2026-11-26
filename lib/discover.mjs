// Discovery: finding candidate Reddit thread URLs through search source adapters, then
// validating, merging (by thread id, recording every source that found a thread) and
// prefiltering them. Reddit itself is never contacted here.
//
// Search source adapter shape (lib/sources/*.mjs), registered in SOURCES below:
//   {
//     name: 'duckduckgo',          // recorded in post.sources[] and Activity
//     direct: true,                // part of the default "all direct sources" set
//     batchSize: 1,                // queries per search() call
//     minIntervalMs: 2000,         // pacing between calls, on the injected clock
//     configured(env) -> true | 'reason'   // e.g. 'BRAVE_API_KEY not set' -> "not configured"
//     async search(queries, {fetch, ask, clock, log, cfg, env})
//       -> [{url, title, snippet, postedDate?, query?}]   // query: index into `queries`
//       throws SourceBlockedError (403/429/challenge) -> source skipped for the rest of the Run
//       throws anything else -> that call is recorded as an error; the source continues
//   }
// Each query is {q, text, community, keywords}: `q` is the full query with a site: scope
// (site:reddit.com or site:reddit.com/r/<community>), `text` the bare terms, `community`
// the subreddit or null. Candidates are untrusted data; every URL is validated here.
import { prefilter, matchKeywords } from './reddit.mjs';
import { monitoredSubreddits } from './communities.mjs';
import { SourceBlockedError } from './sources/common.mjs';
import { duckduckgo } from './sources/duckduckgo.mjs';
import { claude } from './sources/claude.mjs';
import { redditsearch } from './sources/redditsearch.mjs';
import { brave } from './sources/brave.mjs';
import { google } from './sources/google.mjs';

export { SourceBlockedError };
export const SOURCES = { duckduckgo, claude, brave, google, redditsearch };
const KEYWORDS_PER_SUB_QUERY = 3;

// ---------------------------------------------------------------------------
// Reddit thread URLs
// ---------------------------------------------------------------------------
const REDDIT_HOST_RE = /^(?:(?:www|old|new|np|m|sh)\.)?reddit\.com$/i;
const THREAD_PATH_RE = /^\/r\/([A-Za-z0-9_]{2,21})\/comments\/([A-Za-z0-9]{1,12})(?:\/([^/?#]*))?/;

// -> { url, id: 't3_<id>', subreddit, slug } for a Reddit thread URL, else null.
export function normalizeRedditUrl(raw) {
  let s = String(raw ?? '').trim();
  if (!s || s.length > 2000) return null;
  if (/^(?:(?:www|old|new|np|m)\.)?reddit\.com\//i.test(s)) s = `https://${s}`;
  let u;
  try {
    u = new URL(s);
  } catch {
    return null;
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
  if (u.username || u.password || (u.port && u.port !== '443' && u.port !== '80')) return null;
  if (!REDDIT_HOST_RE.test(u.hostname)) return null;
  const m = u.pathname.match(THREAD_PATH_RE);
  if (!m) return null;
  const subreddit = m[1];
  const id = m[2].toLowerCase();
  const slug = (m[3] || '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 120);
  return {
    url: `https://www.reddit.com/r/${subreddit}/comments/${id}/${slug ? `${slug}/` : ''}`,
    id: `t3_${id}`,
    subreddit,
    slug,
  };
}

export const titleFromSlug = (slug) =>
  String(slug || '')
    .replace(/[_-]+/g, ' ')
    .trim();

// Search engines decorate titles: "Best bar app? : r/shopify", "... - Reddit", "r/shopify on Reddit: ...".
export function cleanTitle(t) {
  return String(t ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^r\/[A-Za-z0-9_]+ on reddit:\s*/i, '')
    .replace(/\s*[:|\-–]\s*r\/[A-Za-z0-9_]+\s*$/i, '')
    .replace(/\s*[|\-–]\s*reddit\s*$/i, '')
    .slice(0, 300);
}

// "2026-11-17", ISO datetimes, or "3 days ago". Unknown / implausible -> null.
export function parsePostedDate(v, nowSec = Date.now() / 1000) {
  if (v == null || v === '') return null;
  const s = String(v).trim().toLowerCase();
  let t = null;
  const rel = s.match(/^(\d{1,4})\s*(minute|min|hour|hr|day|week|month|year)s?\s+ago$/);
  if (rel) {
    const unit = {
      minute: 60,
      min: 60,
      hour: 3600,
      hr: 3600,
      day: 86400,
      week: 604800,
      month: 2592000,
      year: 31536000,
    }[rel[2]];
    t = nowSec - Number(rel[1]) * unit;
  } else if (/^\d{4}-\d{2}-\d{2}/.test(s)) {
    const ms = Date.parse(s.length === 10 ? `${s}T12:00:00Z` : s.toUpperCase());
    if (Number.isFinite(ms)) t = ms / 1000;
  }
  if (t == null || t > nowSec + 86400 || t < Date.UTC(2005, 5, 1) / 1000) return null;
  return Math.floor(t);
}

// ---------------------------------------------------------------------------
// Queries
// ---------------------------------------------------------------------------
const cleanSub = (s) =>
  String(s)
    .trim()
    .replace(/^\/?r\//i, '')
    .replace(/\/+$/, '');
const quote = (kw) => `"${String(kw).replace(/"/g, '').trim()}"`;

// Keywords may be strings or {phrase, enabled}; only enabled ones are used.
export function enabledKeywords(cfg) {
  return (cfg.keywords || [])
    .map((k) => (k && typeof k === 'object' ? (k.enabled === false ? '' : k.phrase) : k))
    .map((k) => String(k ?? '').trim())
    .filter(Boolean);
}

// Communities may be strings or {name, monitoring}. One rule (lib/communities.mjs
// monitoredSubreddits): skip {monitoring:false} and names in cfg.unmonitored.
export function monitoredCommunities(cfg) {
  return monitoredSubreddits(cfg)
    .map(cleanSub)
    .filter((s) => /^[A-Za-z0-9_]{2,21}$/.test(s));
}

const scoped = (text, community, keywords) => ({
  q: `site:reddit.com${community ? `/r/${community}` : ''} ${text}`,
  text,
  community,
  keywords,
});

// -> { queries: [{q, text, community, keywords}], skipped }. No cap unless maxQueries is given.
// The Product's saved intentQueries are used when present (each site-wide and per Community);
// otherwise queries are built from enabled keywords: per-Community OR-groups, interleaved
// with site-wide per-keyword queries.
export function buildQueries(cfg, { maxQueries = Infinity } = {}) {
  const subs = monitoredCommunities(cfg);
  const intents = (cfg.intentQueries || [])
    .map((x) => String((x && typeof x === 'object' ? (x.query ?? x.q) : x) ?? '').trim())
    .filter(Boolean);
  const perSub = [];
  const global = [];
  if (intents.length) {
    for (const iq of intents) {
      if (/\bsite:/i.test(iq)) {
        global.push({ q: iq, text: iq, community: null, keywords: [] });
        continue;
      }
      global.push(scoped(iq, null, []));
      for (const sub of subs) perSub.push(scoped(iq, sub, []));
    }
  } else {
    const keywords = enabledKeywords(cfg);
    for (const sub of subs) {
      for (let i = 0; i < keywords.length; i += KEYWORDS_PER_SUB_QUERY) {
        const group = keywords.slice(i, i + KEYWORDS_PER_SUB_QUERY);
        const terms = group.length > 1 ? `(${group.map(quote).join(' OR ')})` : quote(group[0]);
        perSub.push(scoped(terms, sub, group));
      }
    }
    for (const kw of keywords) global.push(scoped(quote(kw), null, [kw]));
  }
  const out = [];
  const seen = new Set();
  for (let i = 0; i < Math.max(perSub.length, global.length); i++)
    for (const x of [perSub[i], global[i]]) if (x && !seen.has(x.q) && seen.add(x.q)) out.push(x);
  const limit = Number.isFinite(maxQueries) && maxQueries >= 0 ? maxQueries : Infinity;
  return { queries: out.slice(0, limit), skipped: Math.max(0, out.length - limit) };
}

// ---------------------------------------------------------------------------
// Sources
// ---------------------------------------------------------------------------
export const DIRECT_SOURCES = () =>
  Object.values(SOURCES)
    .filter((s) => s.direct)
    .map((s) => s.name);

// 'direct' (default) -> every direct adapter; 'websearch' is the old name of 'claude'.
export function resolveSources(spec = 'direct') {
  const list = Array.isArray(spec) ? spec : String(spec).split(',');
  const names = list.flatMap((s) => (s === 'direct' ? DIRECT_SOURCES() : [s === 'websearch' ? 'claude' : s]));
  for (const n of names) if (!SOURCES[n]) throw new Error(`unknown search source: ${n}`);
  return [...new Set(names)];
}

// Candidate -> raw post record, or null when the URL is not a Reddit thread.
function toPost(c, query, source, { fetchedAt, nowSec }) {
  const n = c && typeof c === 'object' ? normalizeRedditUrl(c.url) : null;
  if (!n) return null;
  return {
    id: n.id,
    subreddit: n.subreddit,
    title: cleanTitle(c.title) || titleFromSlug(n.slug) || '(untitled)',
    body: String(c.snippet ?? '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 2000),
    author: '',
    url: n.url,
    createdUtc: parsePostedDate(c.postedDate, nowSec),
    numComments: null,
    redditScore: null,
    matchedKeywords: [],
    source: 'websearch', // snippet-quality record (see ai.isSnippetOnly)
    sources: [source],
    fetchedAt,
    _queryKeywords: query ? (query.keywords.length ? query.keywords : [query.text]) : [],
  };
}

// Same thread found twice: keep the longer snippet, any known date, union of sources/keywords.
function mergeInto(prev, p) {
  if ((p.body || '').length > (prev.body || '').length) prev.body = p.body;
  prev.createdUtc ??= p.createdUtc;
  prev.sources = [...new Set([...(prev.sources || []), ...(p.sources || [])])];
  if (prev._queryKeywords && p._queryKeywords)
    prev._queryKeywords = [...new Set([...prev._queryKeywords, ...p._queryKeywords])];
  if (prev.matchedKeywords && p.matchedKeywords)
    prev.matchedKeywords = [...new Set([...prev.matchedKeywords, ...p.matchedKeywords])];
}

const realClock = { now: () => Date.now(), sleep: (ms) => new Promise((r) => setTimeout(r, ms)) };

// ---------------------------------------------------------------------------
// Discovery for a Product
// ---------------------------------------------------------------------------
// discover(cfg, {sources, fetch, ask, clock, log, env, nowSec, maxQueries, state, save, onPosts})
//   sources:  'direct' (default), a name, or a list of names
//   state:    a plain object kept by the caller (the Run's step slot). Per source it records
//             finished queries, status ('ok' | 'blocked' | 'not-configured') and counts, so a
//             resumed Discovery skips the queries it already finished. save() persists it.
//   onPosts:  called with each batch of validated, prefiltered posts (store them there).
// -> { posts, seen, requests, errors, rejected, queries, sources: {name: summary} }
export async function discover(
  cfg,
  {
    sources = 'direct',
    fetch = globalThis.fetch,
    ask,
    clock = realClock,
    log = () => {},
    env = process.env,
    nowSec,
    maxQueries,
    state = {},
    save = () => {},
    onPosts = () => {},
  } = {},
) {
  const names = resolveSources(sources);
  const { queries, skipped } = buildQueries(cfg, { maxQueries });
  if (!queries.length)
    throw new Error(`project ${cfg.slug} has no keywords or intent queries; run "analyze" or edit the config`);
  if (skipped) log(`  ${skipped} more quer${skipped === 1 ? 'y' : 'ies'} skipped (--max-queries ${maxQueries})`);
  const pfCfg = { ...cfg, keywords: enabledKeywords(cfg) };
  const fetchedAt = new Date(clock.now()).toISOString();
  const all = new Map();
  const errors = [];
  let requests = 0;
  let failed = 0;
  let rejected = 0;
  state.sources ||= {};
  const seenIds = new Set(state.seenIds || []);

  for (const name of names) {
    const src = SOURCES[name];
    const st = (state.sources[name] ||= { status: 'ok', done: [], queries: 0, found: 0, errors: 0 });
    if (st.status === 'blocked') {
      log(`  ${name}: blocked earlier in this Run (${st.reason}); skipped`);
      continue;
    }
    const conf = src.configured(env);
    if (conf !== true) {
      Object.assign(st, { status: 'not-configured', reason: typeof conf === 'string' ? conf : 'not configured' });
      log(`  ${name}: not configured (${st.reason}); skipped`);
      save();
      continue;
    }
    const done = new Set(st.done);
    const todo = queries.filter((x) => !done.has(x.q));
    if (todo.length < queries.length) log(`  ${name}: ${queries.length - todo.length} quer(ies) already done`);
    const size = Math.max(1, src.batchSize || 1);
    let last = null;
    for (let i = 0; i < todo.length; i += size) {
      const batch = todo.slice(i, i + size);
      const label = `${name} ${Math.floor(i / size) + 1}/${Math.ceil(todo.length / size)}`;
      if (last != null && src.minIntervalMs) {
        const wait = last + src.minIntervalMs - clock.now();
        if (wait > 0) await clock.sleep(wait);
      }
      last = clock.now();
      requests++;
      let cands;
      try {
        cands = await src.search(batch, { fetch, ask, clock, log, cfg, env });
        if (!Array.isArray(cands)) throw new Error('adapter returned no result list');
      } catch (e) {
        if (e instanceof SourceBlockedError || e?.blocked) {
          Object.assign(st, { status: 'blocked', reason: e.message });
          errors.push(`${name} blocked: ${e.message}; skipped for the rest of this Run`);
          log(`  ${label}: BLOCKED (${e.message}); skipping ${name} for the rest of this Run`);
          save();
          break;
        }
        failed++;
        st.errors++;
        errors.push(`${label}: ${e.message}`);
        log(`  ${label}: ERROR ${e.message}`);
        save();
        continue;
      }
      const byId = new Map();
      let bad = 0;
      for (const c of cands) {
        const qi = size === 1 ? 0 : c?.query;
        const p = toPost(c, batch[qi], name, { fetchedAt, nowSec });
        if (!p) {
          bad++;
          continue;
        }
        const prev = byId.get(p.id);
        if (prev) mergeInto(prev, p);
        else byId.set(p.id, p);
      }
      rejected += bad;
      for (const id of byId.keys()) seenIds.add(id);
      const posts = prefilter([...byId.values()], pfCfg, nowSec);
      for (const p of posts) {
        const prev = all.get(p.id);
        if (prev) mergeInto(prev, p);
        else all.set(p.id, { ...p });
      }
      if (posts.length) await onPosts(posts);
      st.done.push(...batch.map((x) => x.q));
      st.queries += batch.length;
      st.found += byId.size;
      state.seenIds = [...seenIds];
      save();
      log(
        `  ${label}: ${byId.size} Reddit thread(s), ${posts.length} passed the prefilter${bad ? `, ${bad} invalid/non-Reddit dropped` : ''}`,
      );
    }
  }
  const summary = Object.fromEntries(
    names.map((n) => {
      const { done, ...rest } = state.sources[n] || {};
      return [n, { ...rest, queries: rest.queries ?? 0, of: queries.length }];
    }),
  );
  return {
    posts: [...all.values()],
    seen: seenIds.size,
    requests,
    failed,
    errors,
    rejected,
    queries: queries.map((x) => x.q),
    sources: summary,
  };
}

// ---------------------------------------------------------------------------
// Manual import (CLI `import`, dashboard "Add post")
// ---------------------------------------------------------------------------
// -> post record for upsertFetched. `existing` (the stored post, if any) keeps its
// title/source/date unless the caller supplies better ones.
export function manualPost(url, { text, title, cfg, existing } = {}) {
  const n = normalizeRedditUrl(url);
  if (!n)
    throw new Error(
      `not a Reddit thread URL (expected https://www.reddit.com/r/<sub>/comments/<id>/...): ${String(url).slice(0, 200)}`,
    );
  const body = text != null && String(text).trim() ? String(text).trim() : undefined;
  const t = title != null && String(title).trim() ? cleanTitle(title) : undefined;
  const post = {
    id: n.id,
    subreddit: n.subreddit,
    url: n.url,
    title: t ?? (existing ? undefined : titleFromSlug(n.slug) || '(untitled)'),
    body,
    bodyEdited: body !== undefined,
    source: existing ? undefined : 'manual',
    fetchedAt: existing ? undefined : new Date().toISOString(),
  };
  if (cfg) {
    const matched = matchKeywords(
      `${post.title ?? existing?.title ?? ''}\n${body ?? existing?.body ?? ''}`,
      cfg.keywords,
    );
    if (matched.length) post.matchedKeywords = matched;
  }
  if (!existing && !post.matchedKeywords) post.matchedKeywords = [];
  return post;
}
