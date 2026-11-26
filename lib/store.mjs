// Config + post store. Plain JSON files, atomic writes. No dependencies.
import {
  readFileSync,
  openSync,
  writeSync,
  fsyncSync,
  closeSync,
  renameSync,
  mkdirSync,
  existsSync,
  readdirSync,
  appendFileSync,
  writeFileSync,
} from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { withLockSync } from './lock.mjs';
import { normalizeKeywords } from './keywords.mjs';

export const ROOT = process.env.LEADS_ROOT || join(dirname(fileURLToPath(import.meta.url)), '..');
const CONFIG_DIR = () => join(ROOT, 'config', 'projects');
const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;

function assertSlug(slug) {
  if (!SLUG_RE.test(slug || '')) throw new Error(`invalid project slug: ${slug}`);
}

function readJson(path, fallback) {
  if (!existsSync(path)) return fallback;
  return JSON.parse(readFileSync(path, 'utf8'));
}

function writeJsonAtomic(path, value) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  const fd = openSync(tmp, 'w');
  try {
    writeSync(fd, JSON.stringify(value, null, 2) + '\n');
    fsyncSync(fd); // data on disk before the rename makes it visible
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, path);
}

// Exclusive cross-process lock around every read-modify-write of a project's posts.json,
// so a dashboard PATCH and a CLI score/draft job can't overwrite each other's changes.
const postsPath = (slug) => join(dataDir(slug), 'posts.json');
function lockPosts(slug, fn) {
  mkdirSync(dataDir(slug), { recursive: true });
  return withLockSync(`${postsPath(slug)}.lock`, fn, { staleMs: 10_000, retryMs: 20 });
}

export function dataDir(slug) {
  assertSlug(slug);
  return join(ROOT, 'data', slug);
}

export const DEFAULT_REPLY_STYLE = {
  tone: 'helpful',
  formality: 'casual',
  maxChars: 400,
  mentionProduct: 'when-relevant',
  disclose: true,
  emojis: false,
  cta: 'none',
};

export function defaultProject(slug, url = '') {
  assertSlug(slug);
  return {
    slug,
    name: slug,
    url,
    description: '',
    keywords: [],
    negativeKeywords: [],
    subreddits: [],
    competitors: [],
    maxAgeDays: 7,
    minScoreForDraft: 70,
    replyStyle: { ...DEFAULT_REPLY_STYLE },
  };
}

export function listProjects() {
  if (!existsSync(CONFIG_DIR())) return [];
  return readdirSync(CONFIG_DIR())
    .filter((f) => f.endsWith('.json'))
    .map((f) => f.slice(0, -5))
    .sort();
}

export function loadProject(slug) {
  assertSlug(slug);
  const cfg = readJson(join(CONFIG_DIR(), `${slug}.json`), null);
  if (!cfg) throw new Error(`no project config: config/projects/${slug}.json`);
  return {
    ...defaultProject(slug),
    ...cfg,
    keywords: normalizeKeywords(cfg.keywords), // old string lists read as enabled manual keywords
    replyStyle: { ...DEFAULT_REPLY_STYLE, ...(cfg.replyStyle || {}) },
  };
}

// Keywords are always written as {phrase, enabled, origin} (migrates old string lists).
export function saveProject(cfg) {
  assertSlug(cfg.slug);
  if (Array.isArray(cfg.keywords)) cfg = { ...cfg, keywords: normalizeKeywords(cfg.keywords) };
  writeJsonAtomic(join(CONFIG_DIR(), `${cfg.slug}.json`), cfg);
  return cfg;
}

export function loadPosts(slug) {
  const store = readJson(postsPath(slug), { posts: {} });
  store.posts ||= {};
  return store;
}

export function savePosts(slug, store) {
  lockPosts(slug, () => writeJsonAtomic(postsPath(slug), store));
}

// Locked read-modify-write: fn(store) mutates the store in place; its return value is
// passed through. The store is written once, after fn returns (not written if fn throws).
export function updatePosts(slug, fn) {
  return lockPosts(slug, () => {
    const store = loadPosts(slug);
    const out = fn(store);
    writeJsonAtomic(postsPath(slug), store);
    return out;
  });
}

// Fields a fetch may refresh; user/AI state (intent, draft, status, notes) is never touched.
// A refresh never replaces a known value with null, and never replaces a body the user
// pasted (bodyEdited) with a fetched one. A web-search snippet never replaces the full
// text of a post that came from the Reddit API.
const FETCH_FIELDS = [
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
  'sources',
  'fetchedAt',
];
const API_SOURCES = new Set(['subreddit-new', 'search']);

export function upsertFetched(slug, fetched) {
  return updatePosts(slug, (store) => {
    let added = 0,
      updated = 0;
    const now = new Date().toISOString();
    for (const p of fetched) {
      if (!p?.id) continue;
      const existing = store.posts[p.id];
      if (existing) {
        const snippetOverFull = p.source === 'websearch' && API_SOURCES.has(existing.source);
        for (const k of FETCH_FIELDS) {
          if (p[k] == null) continue;
          if (k === 'sources') {
            // every search source that ever found this thread
            existing.sources = [...new Set([...(existing.sources || []), ...p.sources])];
            continue;
          }
          if (k === 'body' && existing.bodyEdited && !p.bodyEdited) continue;
          if (snippetOverFull && (k === 'body' || k === 'title' || k === 'source')) continue;
          existing[k] = p[k];
        }
        if (p.bodyEdited && p.body != null) existing.bodyEdited = true;
        updated++;
      } else {
        store.posts[p.id] = {
          ...Object.fromEntries(FETCH_FIELDS.map((k) => [k, p[k] ?? null])),
          id: p.id,
          fetchedAt: p.fetchedAt || now,
          bodyEdited: Boolean(p.bodyEdited),
          intent: null,
          draft: null,
          status: 'new',
          statusAt: now,
          notes: '',
        };
        added++;
      }
    }
    return { added, updated };
  });
}

const STATUSES = new Set(['new', 'pending', 'replied', 'rejected', 'archived']);

// Applies a patch to one post object (in place). Shared by updatePost and batch writers.
export function applyPatch(post, patch) {
  if (patch.status !== undefined) {
    if (!STATUSES.has(patch.status)) throw new Error(`invalid status: ${patch.status}`);
    post.status = patch.status;
    post.statusAt = new Date().toISOString();
  }
  if (patch.notes !== undefined) post.notes = String(patch.notes);
  if (patch.intent !== undefined) post.intent = patch.intent;
  if (patch.draft !== undefined) post.draft = patch.draft;
  if (patch.body !== undefined) {
    post.body = String(patch.body);
    post.bodyEdited = true;
  }
  return post;
}

export function updatePost(slug, id, patch) {
  return updatePosts(slug, (store) => {
    const post = store.posts[id];
    if (!post) throw new Error(`no post ${id} in ${slug}`);
    return applyPatch(post, patch);
  });
}

export function queryPosts(slug, q = {}) {
  const { minScore, status, subreddit, sinceDays, scored, hasDraft, sort = 'score' } = q;
  const cutoff = sinceDays ? Date.now() / 1000 - Number(sinceDays) * 86400 : null;
  let list = Object.values(loadPosts(slug).posts).filter((p) => {
    if (minScore != null && (p.intent?.score ?? -1) < Number(minScore)) return false;
    if (status && status !== 'all' && p.status !== status) return false;
    if (subreddit && p.subreddit?.toLowerCase() !== String(subreddit).toLowerCase()) return false;
    // Unknown post date (web-search/manual posts): fall back to when we first saw it.
    if (cutoff && (p.createdUtc || Date.parse(p.fetchedAt) / 1000 || 0) < cutoff) return false;
    if (scored === true && !p.intent) return false;
    if (scored === false && p.intent) return false;
    if (hasDraft === true && !p.draft) return false;
    if (hasDraft === false && p.draft) return false;
    return true;
  });
  const byNew = (a, b) => (b.createdUtc ?? 0) - (a.createdUtc ?? 0);
  list.sort(sort === 'new' ? byNew : (a, b) => (b.intent?.score ?? -1) - (a.intent?.score ?? -1) || byNew(a, b));
  return list;
}

// ---------------------------------------------------------------------------
// Activity: append-only per-Product log of Runs (one JSON object per line),
// written under the store lock so it never interleaves with posts.json writes.
// ---------------------------------------------------------------------------
const activityPath = (slug) => join(dataDir(slug), 'activity.jsonl');

export function appendActivity(slug, entry) {
  lockPosts(slug, () => appendFileSync(activityPath(slug), JSON.stringify(entry) + '\n'));
  return entry;
}

// Oldest first. Unparseable lines (e.g. a torn final line) are skipped.
export function listActivity(slug) {
  if (!existsSync(activityPath(slug))) return [];
  const out = [];
  for (const line of readFileSync(activityPath(slug), 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line));
    } catch {
      /* skip */
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Notifications: append-only per-Product file (data/<slug>/notifications.jsonl) of
// {id, leadId, product, title, score, createdAt, read}. Each notified Lead gets
// `notifiedAt`, so a Lead notifies at most once across Runs.
// ---------------------------------------------------------------------------
const notificationsPath = (slug) => join(dataDir(slug), 'notifications.jsonl');

function readJsonl(path) {
  if (!existsSync(path)) return [];
  const out = [];
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line));
    } catch {
      /* skip torn line */
    }
  }
  return out;
}

// Notifies each of `leadIds` whose intent.score >= threshold and that has no notifiedAt yet.
// One locked step: marks the Leads and appends the entries. Returns the new entries.
export function notifyLeads(slug, leadIds, { threshold, now = Date.now() } = {}) {
  return lockPosts(slug, () => {
    const store = loadPosts(slug);
    const createdAt = new Date(now).toISOString();
    const added = [];
    for (const id of new Set(leadIds)) {
      const p = store.posts[id];
      if (!p || p.notifiedAt || !(p.intent?.score >= threshold)) continue;
      p.notifiedAt = createdAt;
      added.push({
        id: `${slug}:${id}`,
        leadId: id,
        product: slug,
        title: String(p.title ?? ''),
        score: p.intent.score,
        createdAt,
        read: false,
      });
    }
    if (added.length) {
      writeJsonAtomic(postsPath(slug), store);
      appendFileSync(notificationsPath(slug), added.map((n) => JSON.stringify(n) + '\n').join(''));
    }
    return added;
  });
}

// Oldest first. Unparseable lines are skipped.
export function listNotifications(slug) {
  return readJsonl(notificationsPath(slug));
}

// Marks one notification (by id) or all (id omitted) read. Returns how many changed.
export function markNotificationsRead(slug, id) {
  return lockPosts(slug, () => {
    const p = notificationsPath(slug);
    const all = readJsonl(p);
    let n = 0;
    for (const e of all)
      if (!e.read && (id === undefined || e.id === id)) {
        e.read = true;
        n++;
      }
    if (n) {
      const tmp = `${p}.${process.pid}.tmp`;
      writeFileSync(tmp, all.map((e) => JSON.stringify(e) + '\n').join(''));
      renameSync(tmp, p);
    }
    return n;
  });
}

// Retention: drop Activity entries and notifications (data/<slug>/notifications.jsonl, if
// present) older than cutoffMs (epoch ms), under the store lock. Lines without a readable
// timestamp are kept. Returns how many lines were removed per file.
const entryTime = (e) => Date.parse(e?.endedAt || e?.startedAt || e?.at || e?.createdAt || '');

export function pruneOlderThan(slug, cutoffMs) {
  const removed = { activity: 0, notifications: 0 };
  const files = { activity: activityPath(slug), notifications: join(dataDir(slug), 'notifications.jsonl') };
  lockPosts(slug, () => {
    for (const [k, p] of Object.entries(files)) {
      if (!existsSync(p)) continue;
      const lines = readFileSync(p, 'utf8')
        .split('\n')
        .filter((l) => l.trim());
      const keep = lines.filter((l) => {
        let t;
        try {
          t = entryTime(JSON.parse(l));
        } catch {
          return true;
        }
        return !(t < cutoffMs);
      });
      removed[k] = lines.length - keep.length;
      if (removed[k]) {
        const tmp = `${p}.${process.pid}.tmp`;
        writeFileSync(tmp, keep.map((l) => l + '\n').join(''));
        renameSync(tmp, p);
      }
    }
  });
  return removed;
}
