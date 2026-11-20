// Portable export files: fetch on one machine (where Reddit is reachable), score and draft
// on another. An export holds only the SPEC "fetch" fields of each post; importing it goes
// through store.upsertFetched, which never touches intent / draft / status / notes.
// An export file is untrusted input: every post is validated before anything is stored.
import { hostname } from 'node:os';
import { normalizeRedditUrl } from './discover.mjs';
import { SUB_RE } from './reddit.mjs';

export const EXPORT_FORMAT = 'reddit-leads-export/1';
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
    posts: posts.map((p) => Object.fromEntries(EXPORT_FIELDS.map((k) => [k, p[k] ?? null]))),
  };
}

const isStr = (v, max) => typeof v === 'string' && v.length <= max;
const isStrOrNull = (v, max) => v == null || isStr(v, max);
const isIntOrNull = (v) => v == null || Number.isSafeInteger(v);

// One post -> clean post (only EXPORT_FIELDS, canonical URL) or throws with the reason.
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
  };
}

// Whole file -> { project, exportedAt, host, posts } or throws listing what is wrong.
// All-or-nothing: one bad post rejects the file, so a damaged export never half-imports.
export function validateExport(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj))
    throw new Error('not an export file (expected a JSON object)');
  if (obj.format !== EXPORT_FORMAT)
    throw new Error(`unsupported format ${JSON.stringify(obj.format)} (expected ${EXPORT_FORMAT})`);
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
    project: obj.project,
    exportedAt: obj.exportedAt,
    host: typeof obj.host === 'string' ? obj.host.slice(0, 200) : '',
    posts: [...byId.values()],
  };
}
