// Portable export files: Discovery (and Retrieval) on one machine, score and draft on another.
// Version 2 holds the SPEC "fetch" fields of each post plus, when present, the Retrieval
// (comments, retrieval) and the AI extras (fit, summary, competitor, mentions) and sources.
// Version 1 files (fetch fields only) still import. Importing never touches intent / draft /
// status / notes, nor a body the user pasted (see mergeImport).
// An export file is untrusted input: every post is validated before anything is stored.
import { hostname } from 'node:os';
import { normalizeRedditUrl } from './discover.mjs';
import { SUB_RE } from './reddit.mjs';
import * as store from './store.mjs';

export const EXPORT_FORMAT = 'reddit-leads-export/2';
export const ACCEPTED_FORMATS = new Set(['reddit-leads-export/1', EXPORT_FORMAT]);
export const EXPORT_FIELDS = [
  'id',
  'subreddit',
  'title',
  'body',
  'author',
  'url',
  'createdUtc',
  'numComments',
  'redditScore',
  'matchedKeywords',
  'source',
  'fetchedAt',
];
// Optional version-2 fields, copied only when the post has them.
export const EXTRA_FIELDS = [
  'comments',
  'retrieval',
  'removed',
  'stickied',
  'sources',
  'fit',
  'summary',
  'competitor',
  'mentions',
];
const SOURCES = new Set(['subreddit-new', 'search', 'websearch', 'manual']);
const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;
const ID_RE = /^t3_[a-z0-9]{1,12}$/;
export const MAX_POSTS = 20_000;
export const MAX_FILE_BYTES = 64 * 1024 * 1024;

export function buildExport(project, posts, { now = new Date(), host = hostname() } = {}) {
  return {
    format: EXPORT_FORMAT,
    project,
    exportedAt: now.toISOString(),
    host,
    posts: posts.map((p) => ({
      ...Object.fromEntries(EXPORT_FIELDS.map((k) => [k, p[k] ?? null])),
      ...Object.fromEntries(EXTRA_FIELDS.filter((k) => p[k] != null).map((k) => [k, p[k]])),
    })),
  };
}

const isStr = (v, max) => typeof v === 'string' && v.length <= max;
const isStrOrNull = (v, max) => v == null || isStr(v, max);
const isIntOrNull = (v) => v == null || Number.isSafeInteger(v);

const isStrList = (v, n, max) => Array.isArray(v) && v.length <= n && v.every((x) => isStr(x, max));
const isIso = (v) => typeof v === 'string' && Number.isFinite(Date.parse(v));
const RETRIEVAL_STATUSES = new Set(['full', 'blocked', 'pending']);
const FIT_MAX = { relevance: 40, intent: 30, freshness: 20, evidence: 10 };

function validateComment(c, i) {
  if (!c || typeof c !== 'object' || Array.isArray(c)) throw new Error(`comments[${i}] is not an object`);
  if (!isStr(c.id, 40) || !isStr(c.author ?? '', 100) || !isStr(c.body ?? '', 20_000))
    throw new Error(`comments[${i}] has a bad id, author or body`);
  if (!Number.isSafeInteger(c.score ?? 0) || !Number.isSafeInteger(c.createdUtc ?? 0) || ![0, 1].includes(c.depth ?? 0))
    throw new Error(`comments[${i}] has a bad score, createdUtc or depth`);
  return {
    id: c.id,
    author: c.author ?? '',
    score: c.score ?? 0,
    body: c.body ?? '',
    createdUtc: c.createdUtc ?? 0,
    depth: c.depth ?? 0,
  };
}

// Version-2 extras -> clean copies of the ones present; throws on a malformed one.
function validateExtras(p) {
  const out = {};
  if (p.comments != null) {
    if (!Array.isArray(p.comments) || p.comments.length > 200) throw new Error('comments must be a list (<= 200)');
    out.comments = p.comments.map(validateComment);
  }
  if (p.retrieval != null) {
    const r = p.retrieval;
    if (!r || typeof r !== 'object' || !RETRIEVAL_STATUSES.has(r.status) || !isIso(r.at))
      throw new Error('retrieval must be {status: full|blocked|pending, at: ISO date}');
    if (!isStrOrNull(r.error, 1000)) throw new Error('retrieval.error must be a short string');
    out.retrieval = { status: r.status, at: new Date(Date.parse(r.at)).toISOString() };
    if (r.error) out.retrieval.error = r.error;
  }
  for (const k of ['removed', 'stickied']) {
    if (p[k] == null) continue;
    if (typeof p[k] !== 'boolean') throw new Error(`${k} must be true or false`);
    out[k] = p[k];
  }
  if (p.sources != null) {
    if (!isStrList(p.sources, 50, 300)) throw new Error('sources must be a list of short strings');
    out.sources = [...p.sources];
  }
  if (p.fit != null) {
    const f = p.fit;
    if (!f || typeof f !== 'object' || Array.isArray(f)) throw new Error('fit must be an object');
    out.fit = {};
    for (const [k, max] of Object.entries(FIT_MAX)) {
      if (!Number.isSafeInteger(f[k]) || f[k] < 0 || f[k] > max) throw new Error(`fit.${k} must be 0..${max}`);
      out.fit[k] = f[k];
    }
  }
  if (p.summary != null) {
    if (!isStr(p.summary, 500)) throw new Error('summary must be a short string');
    out.summary = p.summary;
  }
  if (p.competitor != null) {
    if (!isStr(p.competitor, 200)) throw new Error('competitor must be a short string');
    out.competitor = p.competitor;
  }
  if (p.mentions != null) {
    if (!isStrList(p.mentions, 100, 400)) throw new Error('mentions must be a list of short strings');
    out.mentions = [...p.mentions];
  }
  return out;
}

// One post -> clean post (EXPORT_FIELDS + valid extras, canonical URL) or throws the reason.
// v1 files carry no extras, so the same check serves both versions.
export function validatePost(p) {
  if (!p || typeof p !== 'object' || Array.isArray(p)) throw new Error('not an object');
  if (typeof p.id !== 'string' || !ID_RE.test(p.id))
    throw new Error(`bad id ${JSON.stringify(p.id)} (want t3_<base36>)`);
  const u = normalizeRedditUrl(p.url);
  if (!u) throw new Error('url is not a Reddit thread URL');
  if (u.id !== p.id) throw new Error(`url points to ${u.id}, not ${p.id}`);
  if (typeof p.subreddit !== 'string' || !SUB_RE.test(p.subreddit))
    throw new Error(`bad subreddit ${JSON.stringify(p.subreddit)}`);
  if (p.subreddit.toLowerCase() !== u.subreddit.toLowerCase())
    throw new Error(`subreddit ${p.subreddit} does not match the url (r/${u.subreddit})`);
  if (!isStrOrNull(p.title, 1000)) throw new Error('title must be a string (<= 1000 chars)');
  if (!isStrOrNull(p.body, 60_000)) throw new Error('body must be a string (<= 60000 chars) or null');
  if (!isStrOrNull(p.author, 100)) throw new Error('author must be a short string or null');
  if (!isIntOrNull(p.createdUtc) || p.createdUtc < 0)
    throw new Error('createdUtc must be a non-negative integer or null');
  if (!isIntOrNull(p.numComments) || !isIntOrNull(p.redditScore))
    throw new Error('numComments/redditScore must be integers or null');
  if (
    p.matchedKeywords != null &&
    !(
      Array.isArray(p.matchedKeywords) &&
      p.matchedKeywords.length <= 200 &&
      p.matchedKeywords.every((k) => isStr(k, 300))
    )
  )
    throw new Error('matchedKeywords must be a list of strings');
  if (!SOURCES.has(p.source)) throw new Error(`bad source ${JSON.stringify(p.source)}`);
  if (typeof p.fetchedAt !== 'string' || !Number.isFinite(Date.parse(p.fetchedAt)))
    throw new Error('fetchedAt must be an ISO date');
  return {
    id: p.id,
    subreddit: p.subreddit,
    title: p.title ?? null,
    body: p.body ?? null,
    author: p.author ?? null,
    url: u.url,
    createdUtc: p.createdUtc ?? null,
    numComments: p.numComments ?? null,
    redditScore: p.redditScore ?? null,
    matchedKeywords: p.matchedKeywords ?? [],
    source: p.source,
    fetchedAt: new Date(Date.parse(p.fetchedAt)).toISOString(),
    ...validateExtras(p),
  };
}

// Whole file -> { project, exportedAt, host, posts } or throws listing what is wrong.
// All-or-nothing: one bad post rejects the file, so a damaged export never half-imports.
export function validateExport(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj))
    throw new Error('not an export file (expected a JSON object)');
  if (!ACCEPTED_FORMATS.has(obj.format))
    throw new Error(
      `unsupported format ${JSON.stringify(obj.format)} (expected one of ${[...ACCEPTED_FORMATS].join(', ')})`,
    );
  if (typeof obj.project !== 'string' || !SLUG_RE.test(obj.project))
    throw new Error(`bad project slug ${JSON.stringify(obj.project)}`);
  if (typeof obj.exportedAt !== 'string' || !Number.isFinite(Date.parse(obj.exportedAt)))
    throw new Error('exportedAt must be an ISO date');
  if (!Array.isArray(obj.posts)) throw new Error('posts must be a list');
  if (obj.posts.length > MAX_POSTS) throw new Error(`too many posts (${obj.posts.length} > ${MAX_POSTS})`);
  const errors = [];
  const byId = new Map();
  obj.posts.forEach((p, i) => {
    try {
      const clean = validatePost(p);
      byId.set(clean.id, clean);
    } catch (e) {
      errors.push(`posts[${i}]: ${e.message}`);
    }
  });
  if (errors.length) {
    const shown = errors.slice(0, 10).join('\n  ');
    throw new Error(
      `${errors.length} invalid post(s); nothing imported:\n  ${shown}${errors.length > 10 ? `\n  ... and ${errors.length - 10} more` : ''}`,
    );
  }
  return {
    format: obj.format,
    project: obj.project,
    exportedAt: obj.exportedAt,
    host: typeof obj.host === 'string' ? obj.host.slice(0, 200) : '',
    posts: [...byId.values()],
  };
}

// Merges a validated export into a Product's Leads. Fetch fields go through
// store.upsertFetched (status, notes, draft, intent and a pasted body are never touched).
// Then the extras: a full Retrieval upgrades a Lead that is not yet fully retrieved (body
// kept when the user pasted it); a snippet never replaces a retrieved body; fit, summary,
// competitor and mentions fill only Leads that have none yet; sources are unioned.
export function mergeImport(slug, posts) {
  const existing = store.loadPosts(slug).posts;
  const fetched = posts.map((p) => {
    const cur = existing[p.id];
    if (cur?.retrieval?.status === 'full' && p.retrieval?.status !== 'full') {
      const { body: _b, title: _t, ...rest } = p;
      return rest;
    }
    return p;
  });
  const { added, updated } = store.upsertFetched(slug, fetched);
  let retrieved = 0;
  store.updatePosts(slug, (s) => {
    for (const p of posts) {
      const cur = s.posts[p.id];
      if (!cur) continue;
      if (p.retrieval?.status === 'full' && cur.retrieval?.status !== 'full') {
        if (p.comments) cur.comments = p.comments;
        cur.retrieval = p.retrieval;
        for (const k of ['removed', 'stickied']) if (p[k] != null) cur[k] = p[k];
        retrieved++;
      } else if (p.retrieval && !cur.retrieval) cur.retrieval = p.retrieval;
      for (const k of ['fit', 'summary', 'competitor', 'mentions']) if (p[k] != null && cur[k] == null) cur[k] = p[k];
      if (p.sources?.length) cur.sources = [...new Set([...(cur.sources || []), ...p.sources])];
    }
  });
  return { added, updated, retrieved };
}
