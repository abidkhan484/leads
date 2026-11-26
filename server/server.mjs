#!/usr/bin/env node
// Local dashboard for reddit-leads. Loopback only, zero dependencies.
//   node server/server.mjs [--port 4317]
import { createServer } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { join, dirname, resolve, sep, extname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import {
  listProjects,
  loadProject,
  saveProject,
  queryPosts,
  updatePost,
  updatePosts,
  applyPatch,
  loadPosts,
  listActivity,
  listNotifications,
  markNotificationsRead,
  upsertFetched,
  dataDir,
} from '../lib/store.mjs';
import { manualPost, normalizeRedditUrl } from '../lib/discover.mjs';
import { loadWorkspaceSettings, saveWorkspaceSettings, validateWorkspacePatch } from '../lib/settings.mjs';
import {
  summarizeCommunities,
  communityLeads,
  isQualified,
  cleanCommunity,
  COMMUNITY_RE,
} from '../lib/communities.mjs';
import { createRunControl, handleRunRoutes } from './runs.mjs';
import { parseInboxQuery, listInbox } from '../lib/inbox.mjs';
import {
  ORIGINS,
  normalizeKeywords,
  keywordPhrases,
  localSuggestions,
  previewTargeting,
  redditSearchUrl,
} from '../lib/keywords.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const APP_ROOT = resolve(HERE, '..');
const PUBLIC_DIR = join(HERE, 'public');
const HOST = '127.0.0.1';
const DEFAULT_PORT = 4317;
const BODY_LIMIT = 256 * 1024;
const POST_TEXT_LIMIT = 100_000;
const LOG_TAIL = 8 * 1024;

const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;
const POST_ID_RE = /^(t3_)?[a-z0-9]{1,20}$/i;
const STATUSES = ['new', 'pending', 'replied', 'rejected', 'archived'];
const JOB_STEPS = new Set(['fetch', 'score', 'suggest']);

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
};

// ---------- config validation (PUT /api/projects/:slug) ----------
const isStr = (max) => (v) => typeof v === 'string' && v.length <= max;
const isStrList = (v) =>
  Array.isArray(v) && v.length <= 500 && v.every((s) => typeof s === 'string' && s.length <= 200);
const isInt = (min, max) => (v) => Number.isInteger(v) && v >= min && v <= max;
const oneOf =
  (...xs) =>
  (v) =>
    xs.includes(v);

const isKeywordList = (v) =>
  Array.isArray(v) &&
  v.length <= 500 &&
  v.every(
    (k) =>
      (typeof k === 'string' && k.length <= 200) ||
      (k &&
        typeof k === 'object' &&
        !Array.isArray(k) &&
        Object.keys(k).every((f) => ['phrase', 'enabled', 'origin'].includes(f)) &&
        typeof k.phrase === 'string' &&
        k.phrase.length <= 200 &&
        (k.enabled === undefined || typeof k.enabled === 'boolean') &&
        (k.origin === undefined || ORIGINS.includes(k.origin))),
  );
const isSuggestions = (v) =>
  v === null ||
  (v &&
    typeof v === 'object' &&
    !Array.isArray(v) &&
    Object.keys(v).every((f) => ['keywords', 'intentQueries', 'generatedAt'].includes(f)) &&
    (v.keywords === undefined || isKeywordList(v.keywords)) &&
    (v.intentQueries === undefined ||
      (Array.isArray(v.intentQueries) &&
        v.intentQueries.length <= 50 &&
        v.intentQueries.every(
          (q) => q && typeof q === 'object' && typeof q.query === 'string' && q.query.length <= 200,
        ))) &&
    (v.generatedAt === undefined || isStr(40)(v.generatedAt)));

const CONFIG_FIELDS = {
  name: isStr(200),
  url: isStr(2000),
  description: isStr(5000),
  keywords: isKeywordList,
  negativeKeywords: isStrList,
  intentQueries: isStrList,
  keywordSuggestions: isSuggestions,
  subreddits: isStrList,
  unmonitored: isStrList,
  competitors: isStrList,
  maxAgeDays: isInt(1, 365),
  minScoreForDraft: isInt(0, 100),
  verified: (v) => typeof v === 'boolean',
};
const REPLY_STYLE_FIELDS = {
  tone: isStr(100),
  formality: isStr(100),
  maxChars: isInt(50, 10000),
  mentionProduct: oneOf('never', 'when-relevant', 'always'),
  disclose: (v) => typeof v === 'boolean',
  emojis: (v) => typeof v === 'boolean',
  cta: oneOf('none', 'soft'),
};

function validateConfigPatch(slug, body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw httpError(400, 'body must be a JSON object');
  const out = {};
  for (const [k, v] of Object.entries(body)) {
    if (k === 'slug') {
      if (v !== slug) throw httpError(400, 'slug cannot be changed');
      continue;
    }
    if (k === 'replyStyle') {
      if (!v || typeof v !== 'object' || Array.isArray(v)) throw httpError(400, 'replyStyle must be an object');
      const rs = {};
      for (const [rk, rv] of Object.entries(v)) {
        if (!(rk in REPLY_STYLE_FIELDS)) throw httpError(400, `unknown replyStyle field: ${rk}`);
        if (!REPLY_STYLE_FIELDS[rk](rv)) throw httpError(400, `invalid value for replyStyle.${rk}`);
        rs[rk] = rv;
      }
      out.replyStyle = rs;
      continue;
    }
    if (!(k in CONFIG_FIELDS)) throw httpError(400, `unknown config field: ${k}`);
    if (!CONFIG_FIELDS[k](v)) throw httpError(400, `invalid value for ${k}`);
    if (k === 'keywords') out[k] = normalizeKeywords(v);
    else if (k === 'keywordSuggestions')
      out[k] = v && {
        keywords: normalizeKeywords(v.keywords || [], 'suggested'),
        intentQueries: (v.intentQueries || []).map((q) => ({ query: q.query.trim(), origin: 'suggested' })),
        ...(v.generatedAt ? { generatedAt: v.generatedAt } : {}),
      };
    else out[k] = Array.isArray(v) ? [...new Set(v.map((s) => s.trim()).filter(Boolean))] : v;
  }
  if (out.subreddits) out.subreddits = out.subreddits.map((s) => s.replace(/^\/?r\//i, ''));
  return out;
}

// ---------- helpers ----------
function httpError(status, message) {
  return Object.assign(new Error(message), { status });
}

function sendJson(res, status, value) {
  const body = JSON.stringify(value);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(body);
}

// CSRF guard for every non-GET request, whether or not the route reads a body:
// a browser sends Origin on cross-site requests, and a cross-site form/no-cors fetch
// cannot set content-type: application/json without a CORS preflight (which we never allow).
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);
function checkUnsafeRequest(req) {
  const origin = req.headers.origin;
  if (origin !== undefined) {
    let ok = false;
    try {
      const o = new URL(origin);
      ok = o.protocol === 'http:' && LOOPBACK_HOSTS.has(o.hostname) && Number(o.port || 80) === req.socket.localPort;
    } catch {
      /* "null" or garbage */
    }
    if (!ok) throw httpError(403, 'cross-origin request refused');
  }
  const ct = String(req.headers['content-type'] || '').toLowerCase();
  if (!ct.startsWith('application/json')) throw httpError(415, 'content-type must be application/json');
}

function readJsonBody(req) {
  return new Promise((resolveBody, reject) => {
    const len = Number(req.headers['content-length'] || 0);
    if (len > BODY_LIMIT) {
      reject(httpError(413, 'body too large'));
      req.resume();
      return;
    }
    let size = 0;
    const chunks = [];
    let done = false;
    req.on('data', (c) => {
      if (done) return;
      size += c.length;
      if (size > BODY_LIMIT) {
        done = true;
        reject(httpError(413, 'body too large'));
        req.resume();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (done) return;
      done = true;
      const text = Buffer.concat(chunks).toString('utf8');
      if (!text) return resolveBody({});
      try {
        resolveBody(JSON.parse(text));
      } catch {
        reject(httpError(400, 'invalid JSON'));
      }
    });
    req.on('error', (e) => {
      if (!done) {
        done = true;
        reject(e);
      }
    });
  });
}

function allNotifications() {
  const all = listProjects().flatMap((slug) => listNotifications(slug));
  all.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  return { notifications: all, unread: all.filter((n) => !n.read).length };
}

async function notificationRoutes(req, res, parts) {
  const m = req.method;
  if (parts.length === 2) {
    if (m !== 'GET') throw httpError(405, 'method not allowed');
    return sendJson(res, 200, allNotifications());
  }
  if (parts.length === 3 && parts[2] === 'read-all') {
    if (m !== 'POST') throw httpError(405, 'method not allowed');
    for (const slug of listProjects()) markNotificationsRead(slug);
    return sendJson(res, 200, allNotifications());
  }
  if (parts.length === 3 && parts[2] === 'read') {
    if (m !== 'POST') throw httpError(405, 'method not allowed');
    const { id } = (await readJsonBody(req)) || {};
    if (typeof id !== 'string' || id.length > 300 || !id.includes(':')) throw httpError(400, 'invalid id');
    const slug = requireSlug(id.slice(0, id.indexOf(':')));
    if (!markNotificationsRead(slug, id) && !listNotifications(slug).some((n) => n.id === id))
      throw httpError(404, 'no such notification');
    return sendJson(res, 200, allNotifications());
  }
  throw httpError(404, 'not found');
}

function requireSlug(slug) {
  if (!SLUG_RE.test(slug)) throw httpError(400, 'invalid project slug');
  if (!listProjects().includes(slug)) throw httpError(404, 'no such project');
  return slug;
}

function requirePostId(id) {
  if (!POST_ID_RE.test(id)) throw httpError(400, 'invalid post id');
  return id;
}

function statusCounts(slug) {
  const counts = Object.fromEntries(STATUSES.map((s) => [s, 0]));
  let total = 0;
  for (const p of Object.values(loadPosts(slug).posts)) {
    counts[p.status] = (counts[p.status] || 0) + 1;
    total++;
  }
  return { ...counts, total };
}

function subredditList(slug, cfg) {
  const set = new Set((cfg.subreddits || []).map((s) => s.toLowerCase()));
  for (const p of Object.values(loadPosts(slug).posts)) if (p.subreddit) set.add(String(p.subreddit).toLowerCase());
  return [...set].sort();
}

// ---------- Communities ----------
function requireCommunityName(raw) {
  const name = cleanCommunity(raw);
  if (!COMMUNITY_RE.test(name)) throw httpError(400, 'invalid Community name (2-21 letters, digits or _)');
  return name;
}

const sameName = (a, b) => cleanCommunity(a).toLowerCase() === cleanCommunity(b).toLowerCase();

function findCommunity(cfg, name) {
  const found = (cfg.subreddits || []).map(cleanCommunity).find((s) => sameName(s, name));
  if (!found) throw httpError(404, 'no such Community');
  return found;
}

function communityDetail(slug, cfg, name) {
  const posts = Object.values(loadPosts(slug).posts);
  const summary = summarizeCommunities({ ...cfg, subreddits: [name] }, posts)[0];
  const discussions = communityLeads(posts, name)
    .filter(isQualified)
    .sort((a, b) => b.intent.score - a.intent.score || (b.createdUtc ?? 0) - (a.createdUtc ?? 0))
    .map((p) => ({
      id: p.id,
      title: p.title,
      url: p.url,
      score: p.intent.score,
      status: p.status,
      createdUtc: p.createdUtc ?? null,
      fetchedAt: p.fetchedAt ?? null,
    }));
  return { ...summary, discussions };
}

async function communitiesRoute(req, res, slug, nameRaw) {
  const m = req.method;
  if (nameRaw === undefined) {
    if (m === 'GET') {
      const cfg = loadProject(slug);
      return sendJson(res, 200, {
        communities: summarizeCommunities(cfg, Object.values(loadPosts(slug).posts)),
      });
    }
    if (m !== 'POST') throw httpError(405, 'method not allowed');
    const body = await readJsonBody(req);
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw httpError(400, 'body must be a JSON object');
    for (const k of Object.keys(body)) if (k !== 'name') throw httpError(400, `unknown field: ${k}`);
    if (typeof body.name !== 'string') throw httpError(400, 'name must be a string');
    const name = requireCommunityName(body.name);
    const cfg = loadProject(slug);
    if ((cfg.subreddits || []).some((s) => sameName(s, name))) throw httpError(409, 'Community already added');
    if ((cfg.subreddits || []).length >= 500) throw httpError(400, 'too many Communities');
    saveProject({ ...cfg, subreddits: [...(cfg.subreddits || []), name] });
    return sendJson(res, 201, communityDetail(slug, loadProject(slug), name));
  }
  if (!['GET', 'PATCH', 'DELETE'].includes(m)) throw httpError(405, 'method not allowed');
  // read the body before any lookup can fail, so error replies never cut off an unread upload
  const body = m === 'GET' ? null : await readJsonBody(req);
  const want = requireCommunityName(nameRaw);
  const cfg = loadProject(slug);
  const name = findCommunity(cfg, want);
  if (m === 'GET') return sendJson(res, 200, communityDetail(slug, cfg, name));
  if (m === 'PATCH') {
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw httpError(400, 'body must be a JSON object');
    for (const k of Object.keys(body)) if (k !== 'monitored') throw httpError(400, `unknown field: ${k}`);
    if (typeof body.monitored !== 'boolean') throw httpError(400, 'monitored must be true or false');
    const unmonitored = (cfg.unmonitored || []).filter((s) => !sameName(s, name));
    if (!body.monitored) unmonitored.push(name);
    saveProject({ ...cfg, unmonitored });
    return sendJson(res, 200, communityDetail(slug, loadProject(slug), name));
  }
  if (m === 'DELETE') {
    if (body && (typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length))
      throw httpError(400, 'DELETE takes an empty JSON body');
    saveProject({
      ...cfg,
      subreddits: (cfg.subreddits || []).filter((s) => !sameName(s, name)),
      unmonitored: (cfg.unmonitored || []).filter((s) => !sameName(s, name)),
    });
    return sendJson(res, 200, { removed: name });
  }
}

// ---------- Workspace summary (Overview) ----------
const OPEN_STATUSES = new Set(['new', 'pending']);
const TOP_LEADS = 8;

function readJsonQuiet(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return null;
  }
}

const highIntentThreshold = () => loadWorkspaceSettings().highIntentThreshold;

// ---------- Workspace settings, config status, export ----------
const PER_PRODUCT_SETTINGS = ['minScoreForDraft', 'maxAgeDays'];
// Names only. Values are never read into a response or a log line.
const SECRET_ENV = ['REDDIT_SESSION', 'BRAVE_API_KEY', 'GOOGLE_CSE_KEY', 'GOOGLE_CSE_ID'];

function productSettings() {
  return listProjects().flatMap((slug) => {
    try {
      const c = loadProject(slug);
      return [
        { slug, name: c.name || slug, minScoreForDraft: c.minScoreForDraft ?? 70, maxAgeDays: c.maxAgeDays ?? 7 },
      ];
    } catch {
      return [];
    }
  });
}

// Validate the whole body before writing anything.
function applyWorkspaceSettings(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw httpError(400, 'body must be a JSON object');
  for (const k of Object.keys(body))
    if (k !== 'workspace' && k !== 'products') throw httpError(400, `unknown field: ${k}`);
  let ws = null;
  if (body.workspace !== undefined) {
    try {
      ws = validateWorkspacePatch(body.workspace);
    } catch (e) {
      throw httpError(400, e.message);
    }
  }
  const updates = [];
  if (body.products !== undefined) {
    const ps = body.products;
    if (!ps || typeof ps !== 'object' || Array.isArray(ps)) throw httpError(400, 'products must be an object');
    const known = new Set(listProjects());
    for (const [slug, patch] of Object.entries(ps)) {
      requireSlug(slug);
      if (!known.has(slug)) throw httpError(404, `no such Product: ${slug}`);
      if (!patch || typeof patch !== 'object' || Array.isArray(patch))
        throw httpError(400, `products.${slug} must be an object`);
      for (const k of Object.keys(patch))
        if (!PER_PRODUCT_SETTINGS.includes(k)) throw httpError(400, `unknown Product setting: ${k}`);
      updates.push([slug, validateConfigPatch(slug, patch)]);
    }
  }
  if (ws) saveWorkspaceSettings(ws);
  for (const [slug, patch] of updates) saveProject({ ...loadProject(slug), ...patch, slug });
}

function configStatus() {
  return Object.fromEntries(SECRET_ENV.map((k) => [k, Boolean(process.env[k])]));
}

function workspaceExport() {
  const products = listProjects().map((slug) => {
    let config = null;
    try {
      config = loadProject(slug);
    } catch {
      /* broken config: export Leads anyway */
    }
    let activity = [];
    try {
      activity = listActivity(slug);
    } catch {
      /* unreadable */
    }
    return { slug, config, leads: loadPosts(slug).posts, activity };
  });
  const out = {
    kind: 'reddit-leads-workspace',
    version: 1,
    exportedAt: new Date().toISOString(),
    workspace: loadWorkspaceSettings(),
    products,
  };
  // Belt and braces: configs never hold secrets, but strip any secret-named key if one appears.
  return JSON.parse(JSON.stringify(out, (k, v) => (SECRET_ENV.includes(k) ? undefined : v)));
}

const runTime = (e) => Date.parse(e?.endedAt || e?.startedAt || e?.at || '') || 0;

// Activity is written by the Run pipeline (separate ticket). Tolerate its absence and
// either an append-only activity.jsonl or an activity.json array / { entries }.
function lastActivity(slug) {
  const dir = dataDir(slug);
  const entries = [];
  const jsonl = join(dir, 'activity.jsonl');
  if (existsSync(jsonl)) {
    try {
      for (const line of readFileSync(jsonl, 'utf8').split('\n')) {
        if (!line.trim()) continue;
        try {
          entries.push(JSON.parse(line));
        } catch {
          /* skip a torn line */
        }
      }
    } catch {
      /* unreadable */
    }
  }
  const json = readJsonQuiet(join(dir, 'activity.json'));
  if (Array.isArray(json)) entries.push(...json);
  else if (Array.isArray(json?.entries)) entries.push(...json.entries);
  let best = null;
  for (const e of entries) {
    if (!e || typeof e !== 'object' || (e.type && e.type !== 'run')) continue;
    if (!best || runTime(e) >= runTime(best)) best = e;
  }
  return best;
}

function workspaceSummary({ product = null, threshold }) {
  const totals = { leads: 0, open: 0, highIntentOpen: 0, draftsWaiting: 0, replied: 0 };
  const products = [];
  let top = [];
  let lastRun = null;
  for (const slug of listProjects()) {
    let name = slug;
    try {
      name = loadProject(slug).name || slug;
    } catch {
      /* broken config: still count its Leads */
    }
    const c = { slug, name, leads: 0, open: 0, highIntentOpen: 0, draftsWaiting: 0, replied: 0 };
    for (const p of Object.values(loadPosts(slug).posts)) {
      const open = OPEN_STATUSES.has(p.status);
      const score = p.intent?.score ?? null;
      c.leads++;
      if (open) c.open++;
      if (open && score != null && score >= threshold) c.highIntentOpen++;
      if (open && p.draft) c.draftsWaiting++;
      if (p.status === 'replied') c.replied++;
      if (open && (!product || product === slug))
        top.push({
          product: slug,
          productName: name,
          id: p.id,
          title: p.title,
          subreddit: p.subreddit,
          url: p.url,
          createdUtc: p.createdUtc ?? null,
          score,
          status: p.status,
          hasDraft: Boolean(p.draft),
        });
    }
    products.push(c);
    if (!product || product === slug) {
      for (const k of Object.keys(totals)) totals[k] += c[k];
      const run = lastActivity(slug);
      if (run && (!lastRun || runTime(run) >= runTime(lastRun))) lastRun = { ...run, product: slug };
    }
    top.sort((a, b) => (b.score ?? -1) - (a.score ?? -1) || (b.createdUtc ?? 0) - (a.createdUtc ?? 0));
    top = top.slice(0, TOP_LEADS);
  }
  return { product, threshold, totals, products, topLeads: top, lastRun };
}

// ---------- Lead inbox (ticket 08) ----------
//   GET /api/leads?product&view&mention&tab&q&community&keyword&status&minComments&minScore&minRedditScore&drafted
//   PUT /api/projects/:slug/posts/:id/review  { reviewed: boolean }  -> sets/clears reviewedAt
// Returns undefined when the route is not an inbox route.
async function inboxApi(req, res, parts, url) {
  const m = req.method;
  if (parts[1] === 'leads' && parts.length === 2) {
    if (m !== 'GET') throw httpError(405, 'method not allowed');
    const q = url.searchParams;
    const query = parseInboxQuery(q);
    const only = q.get('product') ? requireSlug(q.get('product')) : null;
    const slugs = only ? [only] : listProjects();
    const products = slugs.map((slug) => {
      let name = slug;
      try {
        name = loadProject(slug).name || slug;
      } catch (e) {
        if (only) throw e;
      }
      return { slug, name, posts: loadPosts(slug).posts };
    });
    const threshold = highIntentThreshold();
    return sendJson(res, 200, { threshold, ...listInbox(products, query, { threshold }) });
  }
  if (parts[1] === 'projects' && parts.length === 6 && parts[3] === 'posts' && parts[5] === 'review') {
    const slug = requireSlug(parts[2]);
    const id = requirePostId(parts[4]);
    if (m !== 'PUT') throw httpError(405, 'method not allowed');
    const body = await readJsonBody(req);
    if (!body || typeof body !== 'object' || Array.isArray(body) || typeof body.reviewed !== 'boolean')
      throw httpError(400, 'body must be { reviewed: boolean }');
    loadProject(slug);
    const post = updatePosts(slug, (s) => {
      const p = s.posts[id];
      if (!p) throw httpError(404, 'no such post');
      p.reviewedAt = body.reviewed ? new Date().toISOString() : null;
      return p;
    });
    return sendJson(res, 200, post);
  }
  return undefined;
}

// ---------- Keywords page ----------
//   GET  /api/projects/:slug/keywords/suggestions -> { local, claude }   (local: mined from saved Leads)
//   POST /api/projects/:slug/keywords/preview { keywords, negativeKeywords }
//        -> { count, leads (first 3), links: { phrase: Reddit search URL } }  (draft targeting, not saved)
async function keywordsRoute(req, res, slug, action) {
  const cfg = loadProject(slug);
  if (action === 'suggestions') {
    if (req.method !== 'GET') throw httpError(405, 'method not allowed');
    const posts = loadPosts(slug).posts;
    return sendJson(res, 200, { local: localSuggestions(cfg, posts), claude: cfg.keywordSuggestions || null });
  }
  if (action === 'preview') {
    if (req.method !== 'POST') throw httpError(405, 'method not allowed');
    const body = await readJsonBody(req);
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw httpError(400, 'body must be a JSON object');
    const keywords = body.keywords ?? cfg.keywords;
    const negativeKeywords = body.negativeKeywords ?? cfg.negativeKeywords;
    if (!isKeywordList(keywords)) throw httpError(400, 'invalid keywords');
    if (!isStrList(negativeKeywords)) throw httpError(400, 'invalid negativeKeywords');
    const draft = { ...cfg, keywords: normalizeKeywords(keywords), negativeKeywords };
    const links = Object.fromEntries(
      keywordPhrases(draft.keywords, { all: true }).map((k) => [k, redditSearchUrl(k, draft)]),
    );
    return sendJson(res, 200, { ...previewTargeting(draft, loadPosts(slug).posts), links });
  }
  throw httpError(404, 'not found');
}

// ---------- app ----------
export function createApp({
  binPath = join(APP_ROOT, 'bin', 'leads.mjs'),
  loadAi = () => import('../lib/ai.mjs'),
  runs = {}, // Run control options (runFn, readTemp, tempLimit, loadSettings); see server/runs.mjs
} = {}) {
  const runControl = createRunControl(runs);
  const jobs = new Map(); // id -> job record
  let runningJob = null; // one CLI job at a time, globally
  let draftBusy = false; // one claude draft at a time (heat)

  function publicJob(j) {
    const { child, ...rest } = j;
    return rest;
  }

  function startJob(step, slug) {
    if (runningJob)
      throw Object.assign(httpError(409, `a job is already running (${runningJob.step} ${runningJob.slug})`), {
        job: publicJob(runningJob),
      });
    if (draftBusy) throw httpError(409, 'a draft is being generated; try again shortly');
    if (!existsSync(binPath)) throw httpError(501, 'bin/leads.mjs is not available yet');
    const job = {
      id: randomUUID(),
      step,
      slug,
      status: 'running',
      exitCode: null,
      startedAt: new Date().toISOString(),
      endedAt: null,
      log: '',
    };
    const append = (chunk) => {
      job.log = (job.log + chunk.toString('utf8')).slice(-LOG_TAIL);
    };
    const child = spawn(process.execPath, [binPath, step, slug], {
      cwd: APP_ROOT,
      env: process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    job.child = child;
    child.stdout.on('data', append);
    child.stderr.on('data', append);
    const finish = (code, err) => {
      if (job.status !== 'running') return;
      job.status = code === 0 ? 'done' : 'failed';
      job.exitCode = code;
      job.endedAt = new Date().toISOString();
      if (err) append(`\n[server] ${err.message}\n`);
      delete job.child;
      if (runningJob === job) runningJob = null;
    };
    child.on('error', (e) => finish(-1, e));
    child.on('close', (code) => finish(code ?? -1));
    jobs.set(job.id, job);
    runningJob = job;
    // keep memory bounded
    if (jobs.size > 50)
      for (const id of [...jobs.keys()].slice(0, jobs.size - 50)) if (jobs.get(id) !== runningJob) jobs.delete(id);
    return job;
  }

  async function regenerateDraft(slug, id) {
    if (draftBusy) throw httpError(409, 'a draft is already being generated');
    if (runningJob) throw httpError(409, `a job is running (${runningJob.step}); try again when it finishes`);
    const store = loadPosts(slug);
    const post = store.posts[id];
    if (!post) throw httpError(404, 'no such post');
    draftBusy = true; // claimed before any await so two requests can't both pass the check
    try {
      let ai;
      try {
        ai = await loadAi();
      } catch (e) {
        if (e?.code === 'ERR_MODULE_NOT_FOUND')
          throw httpError(501, 'lib/ai.mjs is not available yet; cannot regenerate drafts');
        throw httpError(500, `could not load lib/ai.mjs: ${e.message}`);
      }
      if (typeof ai?.draftReply !== 'function')
        throw httpError(501, 'lib/ai.mjs does not export draftReply(cfg, post)');
      const cfg = loadProject(slug);
      const out = await ai.draftReply(cfg, post);
      const text = typeof out === 'string' ? out : out?.text;
      if (typeof text !== 'string' || !text.trim()) throw httpError(502, 'draftReply returned no text');
      return updatePost(slug, id, { draft: { text, generatedAt: new Date().toISOString(), edited: false } });
    } finally {
      draftBusy = false;
    }
  }

  async function api(req, res, parts, url) {
    const m = req.method;
    if (await handleRunRoutes(runControl, req, res, parts, url, { sendJson, readJsonBody })) return;
    // /api/notifications (GET: every Product, newest first), .../read {id}, .../read-all
    if (parts[1] === 'notifications') return notificationRoutes(req, res, parts);
    // /api/workspace/summary
    if (parts[1] === 'workspace' && parts[2] === 'summary' && parts.length === 3) {
      if (m !== 'GET') throw httpError(405, 'method not allowed');
      const q = url.searchParams;
      const product = q.get('product') ? requireSlug(q.get('product')) : null;
      const t = q.get('threshold');
      if (t && (!/^\d{1,3}$/.test(t) || Number(t) > 100)) throw httpError(400, 'invalid threshold');
      return sendJson(res, 200, workspaceSummary({ product, threshold: t ? Number(t) : highIntentThreshold() }));
    }
    if (parts[1] === 'workspace' && parts[2] === 'settings' && parts.length === 3) {
      if (m === 'PUT') applyWorkspaceSettings(await readJsonBody(req));
      else if (m !== 'GET') throw httpError(405, 'method not allowed');
      return sendJson(res, 200, { workspace: loadWorkspaceSettings(), products: productSettings() });
    }
    if (parts[1] === 'workspace' && parts[2] === 'config-status' && parts.length === 3) {
      if (m !== 'GET') throw httpError(405, 'method not allowed');
      return sendJson(res, 200, configStatus());
    }
    if (parts[1] === 'workspace' && parts[2] === 'export' && parts.length === 3) {
      if (m !== 'GET') throw httpError(405, 'method not allowed');
      const day = new Date().toISOString().slice(0, 10);
      res.setHeader('content-disposition', `attachment; filename="reddit-leads-workspace-${day}.json"`);
      return sendJson(res, 200, workspaceExport());
    }
    // ===== Lead inbox (ticket 08): cross-Product listing and the review tick =====
    const inboxOut = await inboxApi(req, res, parts, url);
    if (inboxOut !== undefined) return inboxOut;
    // ===== end Lead inbox =====
    // /api/projects
    if (parts[1] === 'projects' && parts.length === 2) {
      if (m !== 'GET') throw httpError(405, 'method not allowed');
      const projects = listProjects().map((slug) => {
        try {
          const c = loadProject(slug);
          return { slug, name: c.name || slug };
        } catch {
          return { slug, name: slug, error: true };
        }
      });
      return sendJson(res, 200, { projects });
    }
    if (parts[1] === 'projects' && parts.length >= 3) {
      const slug = requireSlug(parts[2]);
      if (parts.length === 3) {
        if (m === 'GET') return sendJson(res, 200, loadProject(slug));
        if (m === 'PUT') {
          const patch = validateConfigPatch(slug, await readJsonBody(req));
          const cur = loadProject(slug);
          const next = { ...cur, ...patch, slug, replyStyle: { ...cur.replyStyle, ...(patch.replyStyle || {}) } };
          saveProject(next);
          return sendJson(res, 200, next);
        }
        throw httpError(405, 'method not allowed');
      }
      if (parts[3] === 'keywords' && parts.length === 5) return keywordsRoute(req, res, slug, parts[4]);
      if (parts[3] === 'communities' && parts.length <= 5) return communitiesRoute(req, res, slug, parts[4]);
      if (parts.length === 4 && parts[3] === 'posts' && m === 'POST') {
        // Add a post by hand: { url, text?, title? } -> source "manual"
        const body = await readJsonBody(req);
        if (!body || typeof body !== 'object' || Array.isArray(body))
          throw httpError(400, 'body must be a JSON object');
        for (const k of Object.keys(body))
          if (!['url', 'text', 'title'].includes(k)) throw httpError(400, `unknown field: ${k}`);
        if (typeof body.url !== 'string' || body.url.length > 2000) throw httpError(400, 'url must be a string');
        if (body.text !== undefined && (typeof body.text !== 'string' || body.text.length > POST_TEXT_LIMIT))
          throw httpError(400, 'invalid text');
        if (body.title !== undefined && (typeof body.title !== 'string' || body.title.length > 300))
          throw httpError(400, 'invalid title');
        const n = normalizeRedditUrl(body.url);
        if (!n) throw httpError(400, 'not a Reddit thread URL (https://www.reddit.com/r/<sub>/comments/<id>/...)');
        const existing = loadPosts(slug).posts[n.id];
        const rec = manualPost(body.url, { text: body.text, title: body.title, cfg: loadProject(slug), existing });
        const { added } = upsertFetched(slug, [rec]);
        return sendJson(res, added ? 201 : 200, loadPosts(slug).posts[n.id]);
      }
      if (parts.length === 4 && parts[3] === 'posts') {
        if (m !== 'GET') throw httpError(405, 'method not allowed');
        const q = url.searchParams;
        const cfg = loadProject(slug);
        const minScore = q.get('minScore');
        const sinceDays = q.get('sinceDays');
        const subreddit = q.get('subreddit');
        const sort = q.get('sort') === 'new' ? 'new' : 'score';
        const drafted = q.get('drafted');
        if (drafted && !/^[01]$/.test(drafted)) throw httpError(400, 'invalid drafted');
        if (minScore && !/^\d{1,3}$/.test(minScore)) throw httpError(400, 'invalid minScore');
        if (sinceDays && !/^\d{1,4}$/.test(sinceDays)) throw httpError(400, 'invalid sinceDays');
        // status: comma-separated list, "all", or empty (= all)
        const rawStatus = (q.get('status') || 'all')
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean);
        const wantAll = rawStatus.length === 0 || rawStatus.includes('all');
        for (const s of rawStatus)
          if (s !== 'all' && !STATUSES.includes(s)) throw httpError(400, `invalid status: ${s}`);
        const statusSet = new Set(rawStatus);
        let posts = queryPosts(slug, {
          minScore: minScore ? Number(minScore) : undefined,
          sinceDays: sinceDays && sinceDays !== '0' ? Number(sinceDays) : undefined,
          subreddit: subreddit || undefined,
          status: !wantAll && statusSet.size === 1 ? rawStatus[0] : undefined,
          hasDraft: drafted ? drafted === '1' : undefined,
          sort,
        });
        if (!wantAll && statusSet.size > 1) posts = posts.filter((p) => statusSet.has(p.status));
        return sendJson(res, 200, { posts, counts: statusCounts(slug), subreddits: subredditList(slug, cfg) });
      }
      if (parts.length === 5 && parts[3] === 'posts') {
        const id = requirePostId(parts[4]);
        if (m !== 'PATCH') throw httpError(405, 'method not allowed');
        const body = await readJsonBody(req);
        if (!body || typeof body !== 'object' || Array.isArray(body))
          throw httpError(400, 'body must be a JSON object');
        const patch = {};
        for (const k of Object.keys(body))
          if (!['status', 'notes', 'draft', 'body'].includes(k)) throw httpError(400, `unknown field: ${k}`);
        if (body.status !== undefined) {
          if (!STATUSES.includes(body.status)) throw httpError(400, 'invalid status');
          patch.status = body.status;
        }
        if (body.notes !== undefined) {
          if (typeof body.notes !== 'string' || body.notes.length > 20000) throw httpError(400, 'invalid notes');
          patch.notes = body.notes;
        }
        if (body.body !== undefined) {
          // the user pasted the full post text (replaces a search snippet)
          if (typeof body.body !== 'string' || body.body.length > POST_TEXT_LIMIT) throw httpError(400, 'invalid body');
          patch.body = body.body;
        }
        if (body.draft !== undefined) {
          const d = body.draft;
          if (
            !d ||
            typeof d !== 'object' ||
            Object.keys(d).some((k) => k !== 'text') ||
            typeof d.text !== 'string' ||
            d.text.length > 20000
          ) {
            throw httpError(400, 'draft must be { text: string }');
          }
        }
        if (!Object.keys(patch).length && body.draft === undefined) throw httpError(400, 'nothing to update');
        // one locked read-modify-write, so a concurrent CLI score/draft job can't lose this edit
        return sendJson(
          res,
          200,
          updatePosts(slug, (s) => {
            const post = s.posts[id];
            if (!post) throw httpError(404, 'no such post');
            if (body.draft !== undefined) {
              patch.draft = {
                ...(post.draft || { generatedAt: null }),
                text: body.draft.text,
                edited: true,
                editedAt: new Date().toISOString(),
              };
            }
            return applyPatch(post, patch);
          }),
        );
      }
      if (parts.length === 6 && parts[3] === 'posts' && parts[5] === 'draft') {
        const id = requirePostId(parts[4]);
        if (m !== 'POST') throw httpError(405, 'method not allowed');
        return sendJson(res, 200, await regenerateDraft(slug, id));
      }
      if (parts.length === 4 && JOB_STEPS.has(parts[3])) {
        if (m !== 'POST') throw httpError(405, 'method not allowed');
        const job = startJob(parts[3], slug);
        return sendJson(res, 202, publicJob(job));
      }
    }
    if (parts[1] === 'jobs') {
      if (m !== 'GET') throw httpError(405, 'method not allowed');
      if (parts.length === 2)
        return sendJson(res, 200, {
          running: runningJob ? publicJob(runningJob) : null,
          jobs: [...jobs.values()].map(publicJob).reverse(),
        });
      if (parts.length === 3) {
        if (!/^[0-9a-f-]{36}$/.test(parts[2])) throw httpError(400, 'invalid job id');
        const job = jobs.get(parts[2]);
        if (!job) throw httpError(404, 'no such job');
        return sendJson(res, 200, publicJob(job));
      }
    }
    throw httpError(404, 'not found');
  }

  async function serveStatic(req, res, pathname) {
    if (req.method !== 'GET' && req.method !== 'HEAD') throw httpError(405, 'method not allowed');
    let rel;
    try {
      rel = decodeURIComponent(pathname);
    } catch {
      throw httpError(404, 'not found');
    }
    if (rel === '/' || rel === '') rel = '/index.html';
    if (rel.includes('\0') || rel.includes('\\')) throw httpError(404, 'not found');
    const file = resolve(PUBLIC_DIR, '.' + rel);
    if (!file.startsWith(PUBLIC_DIR + sep)) throw httpError(404, 'not found');
    let st;
    try {
      st = await stat(file);
    } catch {
      throw httpError(404, 'not found');
    }
    if (!st.isFile()) throw httpError(404, 'not found');
    const body = await readFile(file);
    res.writeHead(200, {
      'content-type': MIME[extname(file)] || 'application/octet-stream',
      'cache-control': 'no-cache',
    });
    res.end(req.method === 'HEAD' ? undefined : body);
  }

  const server = createServer(async (req, res) => {
    res.setHeader('x-content-type-options', 'nosniff');
    res.setHeader('referrer-policy', 'no-referrer');
    res.setHeader('x-frame-options', 'DENY');
    res.setHeader(
      'content-security-policy',
      "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
    );
    try {
      // DNS-rebinding guard: only accept loopback Host headers.
      const host = String(req.headers.host || '').replace(/:\d+$/, '');
      if (!['127.0.0.1', 'localhost', '[::1]'].includes(host)) throw httpError(403, 'forbidden host');
      // Raw path check before URL normalisation swallows "..".
      const rawPath = (req.url || '/').split('?')[0];
      if (/(^|\/)\.\.(\/|$)/.test(rawPath) || /%2e%2e/i.test(rawPath) || /%2f|%5c/i.test(rawPath))
        throw httpError(404, 'not found');
      if (req.method !== 'GET' && req.method !== 'HEAD') checkUnsafeRequest(req);
      const url = new URL(req.url || '/', `http://${HOST}`);
      const parts = url.pathname.split('/').filter(Boolean);
      if (parts[0] === 'api') return await api(req, res, parts, url);
      return await serveStatic(req, res, url.pathname);
    } catch (e) {
      const status =
        e.status ||
        (/invalid project slug|invalid status/.test(e.message)
          ? 400
          : /no project config|no post/.test(e.message)
            ? 404
            : 500);
      if (status === 500) console.error('[server]', e);
      if (!res.headersSent)
        sendJson(res, status, {
          error: status === 500 ? 'internal error' : e.message,
          ...(e.job ? { job: e.job } : {}),
        });
      else res.end();
    }
  });

  server.on('close', () => {
    if (runningJob?.child) runningJob.child.kill('SIGTERM');
  });
  server.runControl = runControl;
  return server;
}

export function startServer({ port = DEFAULT_PORT, ...opts } = {}) {
  const server = createApp(opts);
  return new Promise((resolveStart, reject) => {
    server.once('error', reject);
    server.listen(port, HOST, () => resolveStart(server));
  });
}

function parsePort(argv) {
  const i = argv.indexOf('--port');
  const raw = i >= 0 ? argv[i + 1] : argv.find((a) => a.startsWith('--port='))?.slice(7);
  if (raw === undefined) return DEFAULT_PORT;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0 || n > 65535) {
    console.error(`invalid --port: ${raw}`);
    process.exit(2);
  }
  return n;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const server = await startServer({ port: parsePort(process.argv.slice(2)) });
  const { port } = server.address();
  console.log(`reddit-leads dashboard on http://${HOST}:${port}`);
  const stop = () => {
    server.close();
    server.closeAllConnections?.();
    process.exit(0);
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}
